'use strict';

// Drives the real API against the real Fabric network. Each run uses new batch ids, so it can be repeated.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { enrol } = require('../enrol');
const ledger = require('../ledger');
const { PLATFORM } = require('../signin');
const labelFile = require('../labelFile.mjs');
const labels = require('../labels');
const { createAccounts } = require('../accounts');
const { createApp } = require('../app');
const { createSmsSender } = require('../phone');
const { codeAt, unbase32 } = require('../secondStep');
const { fakeSmsApi, phone } = require('./phoneSim');

const run = Date.now().toString(36).toUpperCase();
const cookies = {};
const [D, M, R, F, C, REG] = ['TWIGA-DISTILLERS', 'BARABARA-MOVERS', 'MAMA-ATIENO', 'WANJIKU-FARM', 'MLIMA-COOP', 'kra-officer'];
const LINE = 'line-TWIGA-DISTILLERS';
const wallet = path.join(__dirname, '..', '..', 'network', 'wallet', 'CHAPA-PRINTERS');
let identity;
let base;
let smsApi;
const GATEWAY_SECRET = crypto.randomBytes(24).toString('hex');
let failed = 0;

async function http(url, { as, body, expect = 200 } = {}) {
    const res = await fetch(`${base}/api${url}`, {
        method: body ? 'POST' : 'GET',
        headers: { ...(as && { Cookie: cookies[as] }), 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
    });
    const data = await res.json();
    if (expect !== null) assert.equal(res.status, expect, `${url}: ${JSON.stringify(data)}`);
    return data;
}
// Follows a one-time link, as the person it was sent to would. An owner also sets up the second step, like anyone else.
async function join(name, { link }) {
    const post = async (url, body) => {
        const res = await fetch(`${base}/api/auth${url}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookies[name] && { Cookie: cookies[name] }) }, body: JSON.stringify(body),
        });
        assert.equal(res.status, 200, url);
        const cookie = res.headers.get('set-cookie');
        if (cookie) [cookies[name]] = cookie.split(';');
        return res.json();
    };
    const { next } = await post('/accept', { token: link.split('#invite=')[1], password: crypto.randomBytes(12).toString('hex') });
    if (next !== 'setup') return;
    const { key } = await post('/setup', {});
    await post('/setup/confirm', { code: codeAt(unbase32(key), Math.floor(Date.now() / 30000)) });
}
async function check(name, work) {
    const t = Date.now();
    try {
        await work();
        console.log(`ok   ${name} (${Date.now() - t} ms)`);
    } catch (error) {
        failed += 1;
        console.log(`FAIL ${name}\n${error.stack}`);
    }
}
// Does what the print shop does: fetch the locked file, check it against the ledger, open it with the printer's key.
async function printed(made) {
    const res = await fetch(`${base}/api/batches/${made.batch.id}/labels`, { headers: { Cookie: cookies[D] } });
    const file = new Uint8Array(await res.arrayBuffer());
    const hash = crypto.createHash('sha256').update(file).digest('hex');
    assert.equal((await http(`/label-file/${hash}`)).id, made.batch.id);
    return (await labelFile.openLabels(file, identity)).rows;
}
const move = async (lot, from, to, quantity) => {
    const sent = await http(`/lots/${lot}/dispatch`, { as: from, body: { to, quantity } });
    return http(`/lots/${sent.id}/receive`, { as: to, body: {} });
};
const activate = (id, first, last, expect = 200, as = LINE) => http(`/batches/${id}/activate`, {
    as, expect, body: { serials: Array.from({ length: last - first + 1 }, (_, i) => first + i) },
});
const claim = (id, l) => http(`/check/${id}/${l.serial}/claim`, { body: { code: l.code } });

const bottles = (id, quantity, inputs) => ({
    id, category: 'ALCOHOL', unit: 'BOTTLE', quantity, unitVolumeMl: 750, abv: 4000, product: 'Twiga Dry Gin', origin: 'Machakos plant', producedOn: '2026-12-20', printer: 'CHAPA-PRINTERS', inputs,
});

// The flows share no batches, so they run together: Fabric cuts a block every two seconds, and waiting in turn is slow.
const flows = [
    async function balanceAndRecall() {
        const spirit = `SPIRIT-${run}`;
        const gin = `GIN-${run}`;
        await check('spirit is bottled within its alcohol balance', async () => {
            await http('/batches', { as: D, expect: 201, body: { id: spirit, category: 'ALCOHOL', unit: 'MILLILITRE', quantity: 12500, abv: 9600, product: 'Neutral spirit', origin: 'Machakos plant', producedOn: '2026-12-01' } });
            const inputs = [{ lotId: spirit, quantity: 12500 }];
            assert.match((await http('/batches', { as: D, expect: 400, body: bottles(gin, 41, inputs) })).error, /more pure alcohol/);
            await http('/batches', { as: D, expect: 201, body: bottles(gin, 40, inputs) });
        });
        await check('recalling the spirit warns buyers of the gin', async () => {
            await http(`/batches/${spirit}/recall`, { as: REG, body: { reason: 'Demo: methanol found' } });
            assert.match((await http(`/check/${gin}/2`)).verdict.title, /Recalled/);
            assert.match((await http(`/lots/${gin}/dispatch`, { as: D, expect: 400, body: { to: R, quantity: 1 } })).error, /recall/);
        });
    },

    async function custody() {
        const id = `MOVE-${run}`;
        await check('custody needs the receiver, and splits track bottle numbers', async () => {
            await http('/batches', { as: D, expect: 201, body: bottles(id, 40) });
            await activate(id, 1, 40);
            const sent = await http(`/lots/${id}/dispatch`, { as: D, body: { to: M, quantity: 30 } });
            assert.match((await http(`/lots/${sent.id}/receive`, { as: R, expect: 400, body: {} })).error, /not on its way/);
            await http(`/lots/${sent.id}/receive`, { as: M, body: {} });
            await move(sent.id, M, R, 10);
            assert.equal((await http(`/check/${id}/10`)).seller.name, 'Mama Atieno Wines & Spirits');
            assert.equal((await http(`/check/${id}/11`)).verdict.level, 'warn');
        });
    },

    async function claims() {
        const id = `CLAIM-${run}`;
        let rows;
        await check('labels are issued and stocked', async () => {
            rows = await printed(await http('/batches', { as: D, expect: 201, body: bottles(id, 10) }));
            await activate(id, 1, 10);
            await move(id, D, R, 10);
        });
        await Promise.all([
            check('genuine once, then flagged', async () => {
                assert.equal((await claim(id, rows[0])).verdict.level, 'ok');
                assert.equal((await claim(id, rows[0])).verdict.title, 'This bottle was already opened');
                assert.equal((await claim(id, { serial: 2, code: rows[2].code })).verdict.title, 'This code does not match');
            }),
            check('two buyers claiming one code at the same moment: exactly one is genuine', async () => {
                const both = await Promise.all([claim(id, rows[4]), claim(id, rows[4])]);
                assert.deepEqual(both.map((r) => r.verdict.level).sort(), ['danger', 'ok']);
            }),
        ]);
        await check('the owner sees both reused codes', async () => {
            const { duplicates } = await http('/alerts', { as: REG });
            assert.deepEqual(duplicates.filter((d) => d.batchId === id).map((d) => d.serial).sort(), [1, 5]);
        });
    },

    async function activation() {
        const id = `LINE-${run}`;
        await check('stolen labels stay dead, and only the line can activate', async () => {
            const made = await http('/batches', { as: D, expect: 201, body: bottles(id, 10) });
            const rows = await printed(made);
            assert.equal(JSON.stringify(made).includes(rows[0].code), false);
            assert.match((await activate(id, 1, 10, 400, D)).error, /Only the bottling or packing line/);
            assert.match((await http(`/lots/${id}/dispatch`, { as: D, expect: 400, body: { to: R, quantity: 1 } })).error, /Only 0/);
            await Promise.all([activate(id, 1, 3), activate(id, 5, 8)]);
            assert.equal((await claim(id, rows[8])).verdict.title, 'This label was never activated');
            assert.equal((await http(`/batches/${id}/finish`, { as: LINE, body: {} })).voided, 3);
            const sent = await move(id, D, R, 7);
            assert.equal(sent.quantity, 7);
            assert.equal((await claim(id, rows[7])).verdict.level, 'ok');
            assert.match((await activate(id, 9, 9, 400)).error, /is finished/);
        });
    },

    async function phones() {
        const id = `PHONE-${run}`;
        await check('a feature phone gets genuine once by USSD, then a warning by SMS in Swahili', async () => {
            const [row] = await printed(await http('/batches', { as: D, expect: 201, body: bottles(id, 2) }));
            await activate(id, 1, 2);
            await move(id, D, R, 2);
            const me = phone({ base, secret: GATEWAY_SECRET, number: '+254700000001' });
            const session = me.dial();
            for (const input of ['1', row.number.replace(/ /g, '')]) await session.enter(input);
            const started = Date.now();
            assert.match(await session.enter(row.code.replace(/ /g, '')), /^END Genuine/);
            console.log(`     the USSD claim took ${Date.now() - started} ms`);
            assert.match(await session.repeat(), /^END Genuine/);
            assert.equal((await me.sms(`SW ${row.number} ${row.code}`)).status, 200);
            assert.match(smsApi.state.sent[0].message, /^Chupa hii tayari ilifunguliwa/);
        });
    },

    async function produce() {
        const cherry = `CHERRY-${run}`;
        const beans = `BEANS-${run}`;
        const make = (as, id, quantity, inputs, expect = 201) => http('/batches', { as, expect, body: { id, category: 'PRODUCE', unit: 'GRAM', quantity, product: 'Coffee', origin: 'Nyeri', producedOn: '2026-12-10', inputs } });
        await check('farm produce keeps its origin and cannot grow', async () => {
            await make(F, cherry, 100000);
            const farm = await http('/places', { as: F, expect: 201, body: { name: `Yard ${run}`, type: 'FARM', area: 'Nyeri, Kenya', lat: -0.42461, lng: 36.95143 } });
            const at = '2026-12-12T08:00:00.000Z';
            await http(`/lots/${cherry}/steps`, { as: F, expect: 201, body: { name: 'Drying', startedAt: at, endedAt: at, place: farm.id, position: { lat: -0.42461, lng: 36.95143, accuracy: 10 } } });
            await move(cherry, F, C, 100000);
            assert.match((await make(C, beans, 100001, [{ lotId: cherry, quantity: 100000 }], 400)).error, /larger than/);
            await make(C, beans, 18000, [{ lotId: cherry, quantity: 100000 }]);
            const found = await http(`/trace/${beans}`, { as: C });
            assert.deepEqual(found.ancestors.map((a) => a.producer), [F]);
            const drying = found.journey.steps.find((s) => s.work);
            assert.deepEqual([drying.work.name, drying.where.located, found.journey.places[0].lat], ['Drying', 'NEAR', -0.4]);
            await http(`/places/${farm.id}/close`, { as: F, body: {} });
        });
    },

    async function templates() {
        const id = `TEA-${run}`;
        const beans = `LEAF-${run}`;
        await check('a new product type works end to end, numbered packs and required steps included', async () => {
            await http('/templates', { as: REG, expect: 201, body: {
                id, name: `Tea ${run}`, units: ['GRAM', 'PACK'], makers: ['FARMER'], balance: 'AMOUNT', steps: ['Withering'], requiredSteps: ['Tasting'],
                fields: [{ key: 'grade', label: 'Grade', type: 'CHOICE', options: ['BP1', 'PF1'], required: true, public: true }, { key: 'cost', label: 'Cost', type: 'NUMBER' }],
            } });
            const body = { id: beans, category: id, unit: 'GRAM', quantity: 1000, product: 'Tea', origin: 'Kericho', producedOn: '2026-12-20', details: { grade: 'BP1', cost: 777123 } };
            assert.match((await http('/batches', { as: F, expect: 400, body: { ...body, details: { grade: 'X' } } })).error, /Grade must be one of/);
            const packs = `BOX-${run}`;
            const made = await http('/batches', { as: F, expect: 201, body: { ...body, id: packs, unit: 'PACK', quantity: 4, packSize: 250, packUnit: 'GRAM', printer: 'CHAPA-PRINTERS' } });
            assert.equal(made.batch.templateVersion, 1);
            const seen = await http(`/check/${packs}/1`);
            assert.deepEqual([seen.verdict.title, seen.details], ['This label was never activated', [{ label: 'Grade', labelSw: null, type: 'CHOICE', value: 'BP1' }]]);
            assert.match((await http(`/lots/${packs}/dispatch`, { as: F, expect: 400, body: { to: R, quantity: 1 } })).error, /before sending it out: Tasting/);
            await http(`/templates/${id}/status`, { as: REG, body: { status: 'RETIRED' } });
            assert.match((await http('/batches', { as: F, expect: 400, body })).error, /is retired/);
        });
    },

    async function workspaces() {
        const id = `SAME-${run}`;
        // As long as an id may be, because it ends up in a certificate's name.
        const farm = `FARM-${run}-`.padEnd(48, 'X');
        const batch = (product) => ({ id, category: 'PRODUCE', unit: 'GRAM', quantity: 1000, product, origin: 'Nyeri', producedOn: '2026-12-20' });
        await check('a new workspace and business work with no hand steps, and share a batch id without mixing', async () => {
            await join('E2E-boss', await http('/workspaces', { as: PLATFORM, expect: 201, body: { id: 'E2E', name: 'Test workspace', adminName: 'Boss', adminUsername: 'e2e-boss' } }));
            await join('E2E-farm', await http('/participants', { as: 'E2E-boss', expect: 201, body: { id: farm, kind: 'FARMER', name: 'Farm', county: 'Nyeri', adminName: 'Farmer', adminUsername: 'e2e-farm' } }));
            await Promise.all([http('/batches', { as: F, expect: 201, body: batch('Ours') }), http('/batches', { as: 'E2E-farm', expect: 201, body: batch('Theirs') })]);
            for (const [as, product] of [[F, 'Ours'], [REG, 'Ours'], ['E2E-farm', 'Theirs'], ['E2E-boss', 'Theirs']]) assert.equal((await http(`/trace/${id}`, { as })).batch.product, product);
            assert.equal(JSON.stringify(await http('/me', { as: REG })).includes(farm), false);
            await http(`/batches/${id}/recall`, { as: 'E2E-boss', body: { reason: 'Test' } });
            assert.equal((await http(`/trace/${id}`, { as: F })).batch.status, 'ACTIVE');
        });
        await check('the chain names records only to their own workspace', async () => {
            const entries = async (as) => (await http('/chain', { as })).blocks.flatMap((b) => b.transactions).filter((x) => x.subject === farm).length;
            assert.deepEqual([await entries(REG), await entries('E2E-boss') > 0], [0, true]);
            assert.ok((await http('/chain', { as: REG })).blocks.some((b) => b.transactions.some((x) => x.elsewhere)));
        });
        await check('businesses that never held a batch cannot look it up, and an overseer can look but not touch', async () => {
            assert.match((await http(`/trace/${id}`, { as: M, expect: 400 })).error, /not made or held/);
            assert.equal((await http(`/trace/${id}`, { as: 'overseer' })).batch.product, 'Ours');
            assert.match((await http(`/batches/${id}/recall`, { as: 'overseer', expect: 400, body: { reason: 'x' } })).error, /not linked/);
        });
    },

    async function refusals() {
        await check('the ledger refuses a farmer making alcohol or acting as the owner', async () => {
            assert.match((await http('/batches', { as: F, expect: 400, body: { id: `BREW-${run}`, category: 'ALCOHOL', unit: 'MILLILITRE', quantity: 5 } })).error, /licensed manufacturer/);
            assert.match((await http(`/participants/${D}/status`, { as: F, expect: 400, body: { status: 'SUSPENDED', reason: 'x' } })).error, /Only the workspace owner/);
        });
    },
];

async function main() {
    identity = await labelFile.unlockKey(fs.readFileSync(path.join(wallet, 'printer-key.age')), fs.readFileSync(path.join(wallet, 'passphrase.txt'), 'utf8'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-e2e-'));
    const db = labels.open(path.join(dir, 'e2e.db'));
    smsApi = await fakeSmsApi();
    const gateway = { secret: GATEWAY_SECRET, sendSms: createSmsSender({ url: smsApi.url, username: 'sandbox', apiKey: 'none' }) };
    const server = createApp({ ledger, enrol, db, publicUrl: 'http://localhost', signInKey: crypto.randomBytes(32), claimLimit: 1000, gateway }).listen(0, '127.0.0.1');
    await new Promise((r) => { server.once('listening', r); });
    base = `http://127.0.0.1:${server.address().port}`;
    const accounts = createAccounts(db);
    for (const name of [D, M, R, F, C, REG, LINE, 'overseer', PLATFORM]) {
        const username = name.replace('*', '').toLowerCase();
        await join(name, { link: `#invite=${accounts.invite(accounts.add({ username, name, identity: name, admin: name === PLATFORM }))}` });
    }
    await Promise.all(flows.map((flow) => flow()));
    fs.rmSync(dir, { recursive: true });
    console.log(failed ? `${failed} failed` : 'all passed');
    process.exit(failed ? 1 : 0);
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
