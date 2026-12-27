'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const TraceContract = require('../../contract/lib/traceContract');
const FakeLedger = require('../../contract/test/fakeLedger');
const labelFile = require('../labelFile.mjs');
const labels = require('../labels');
const { createApp } = require('../app');

const crypto = require('node:crypto');
const { generateX25519Identity, identityToRecipient } = require('age-encryption');

const PUBLIC_URL = 'http://trace.test';

async function start(t, options = {}) {
    const fake = new FakeLedger(new TraceContract());
    const user = (name, type = 'participant') => ({ name, participant: name, type, token: `token-${name}` });
    const users = [user('OFFICER', 'regulator'), user('DISTILLER'), user('DUKA'), { name: 'public', type: 'public', token: 'token-public' }];
    users.push({ name: 'LINE', participant: 'DISTILLER', type: 'line', token: 'token-LINE' });
    const who = (u) => (u.type === 'line'
        ? { msp: 'Org2MSP', attrs: { 'trace.participant': u.participant, 'trace.role': 'line' } } : u.type === 'participant'
        ? { msp: 'Org2MSP', attrs: { 'trace.participant': u.name } }
        : { msp: 'Org1MSP', attrs: { 'trace.role': u.type } });
    const call = async (u, fn, ...args) => {
        try {
            return await fake.call(who(u), fn, ...args.map((a) => (typeof a === 'object' ? JSON.stringify(a) : a)));
        } catch (e) {
            throw Object.assign(e, { status: 400 });
        }
    };
    const ledger = {
        query: call, submit: call,
        publicUser: () => users[3],
        userByToken: (token) => users.find((u) => u.type !== 'public' && u.token === token),
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-'));
    const db = labels.open(path.join(dir, 'test.db'));
    const server = createApp({ ledger, db, publicUrl: PUBLIC_URL, claimLimit: 100, ...options }).listen(0, '127.0.0.1');
    await new Promise((r) => { server.once('listening', r); });
    t.after(() => {
        server.close();
        db.close();
        fs.rmSync(dir, { recursive: true });
    });
    const identity = await generateX25519Identity();
    const publicKey = await identityToRecipient(identity);
    const http = async (url, { as, body, expect = 200 } = {}) => {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api${url}`, {
            method: body ? 'POST' : 'GET',
            headers: { ...(as && { Authorization: `Bearer token-${as}` }), ...(body && { 'Content-Type': 'application/json' }) },
            body: body && JSON.stringify(body),
        });
        const data = res.headers.get('content-type').includes('json') ? await res.json() : new Uint8Array(await res.arrayBuffer());
        assert.equal(res.status, expect, `${url}: ${res.headers.get('content-type').includes('json') ? JSON.stringify(data) : 'file'}`);
        return data;
    };
    for (const [id, kind] of [['DISTILLER', 'MANUFACTURER'], ['DUKA', 'RETAILER'], ['CHAPA', 'PRINTER']]) {
        await http('/participants', { as: 'OFFICER', expect: 201, body: { id, kind, name: `${id} Ltd`, county: 'Nakuru', mspId: 'Org2MSP', licence: 'SECRET-LICENCE', licenceExpires: '2030-01-01', publicKey: kind === 'PRINTER' ? publicKey : undefined } });
    }
    const print = async (id = 'GIN1') => ({ labels: (await labelFile.openLabels(await http(`/batches/${id}/labels`, { as: 'DISTILLER' }), identity)).rows });
    return { http, db, print };
}

const gin = (id = 'GIN1') => ({
    id, category: 'ALCOHOL', unit: 'BOTTLE', quantity: 5, unitVolumeMl: 750, abv: 4000, product: 'Gin', origin: 'Nakuru', producedOn: '2026-12-01', printer: 'CHAPA',
});
const activate = (s, serials, expect = 200, as = 'LINE') => s.http('/batches/GIN1/activate', { as, body: { serials }, expect });
async function stocked(s) {
    await s.http('/batches', { as: 'DISTILLER', body: gin(), expect: 201 });
    await activate(s, [1, 2, 3, 4, 5]);
    await s.http('/lots/GIN1/dispatch', { as: 'DISTILLER', body: { to: 'DUKA', quantity: 5 } });
    await s.http('/lots/GIN1/receive', { as: 'DUKA', body: {} });
    return s.print();
}

test('a bottle goes from registered, to genuine once, to already opened', async (t) => {
    const s = await start(t);
    const made = await stocked(s);
    assert.equal(made.labels.length, 5);
    assert.match(made.labels[0].code, /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
    const code = { code: made.labels[1].code.toLowerCase().replace(/-/g, ' ') };
    assert.equal((await s.http('/check/GIN1/2')).verdict.level, 'info');
    assert.equal((await s.http('/check/GIN1/2/claim', { body: { code: made.labels[2].code } })).verdict.title, 'This code does not match');
    assert.equal((await s.http('/check/GIN1/2/claim', { body: code })).verdict.level, 'ok');
    assert.equal((await s.http('/check/GIN1/2/claim', { body: code })).verdict.title, 'This bottle was already opened');
    assert.equal((await s.http('/check/GIN1/2')).verdict.level, 'danger');
    assert.equal((await s.http('/check/GIN1/3')).verdict.level, 'info');
});

test('a scan alone never says genuine, and a bottle still at the plant is flagged', async (t) => {
    const s = await start(t);
    await s.http('/batches', { as: 'DISTILLER', body: gin(), expect: 201 });
    const made = await s.print();
    await activate(s, [1]);
    assert.equal((await s.http('/check/GIN1/1')).verdict.level, 'warn');
    const r = await s.http('/check/GIN1/1/claim', { body: { code: made.labels[0].code } });
    assert.equal(r.verdict.level, 'warn');
    assert.match(r.verdict.detail, /The code is real, but/);
});

test('recalled stock is never called genuine', async (t) => {
    const s = await start(t);
    const made = await stocked(s);
    await s.http('/batches/GIN1/recall', { as: 'OFFICER', body: { reason: 'Methanol' } });
    assert.match((await s.http('/check/GIN1/1')).verdict.title, /Recalled/);
    assert.match((await s.http('/check/GIN1/1/claim', { body: { code: made.labels[0].code } })).verdict.title, /Recalled/);
});

test('stock made from a recalled ingredient is marked recalled', async (t) => {
    const s = await start(t);
    const spirit = { id: 'SPIRIT', category: 'ALCOHOL', unit: 'MILLILITRE', quantity: 10000, abv: 9600, product: 'Spirit', origin: 'Nakuru', producedOn: '2026-12-01' };
    await s.http('/batches', { as: 'DISTILLER', body: spirit, expect: 201 });
    await s.http('/batches', { as: 'DISTILLER', body: { ...gin(), inputs: [{ lotId: 'SPIRIT', quantity: 5000 }] }, expect: 201 });
    await s.http('/batches', { as: 'DISTILLER', body: gin('GIN2'), expect: 201 });
    await s.http('/batches/SPIRIT/recall', { as: 'OFFICER', body: { reason: 'Methanol' } });
    const lots = await s.http('/lots', { as: 'DISTILLER' });
    assert.deepEqual(lots.map((l) => [l.id, l.recalled]), [['GIN1', true], ['GIN2', false], ['SPIRIT', true]]);
});

test('scratch codes are not stored, and a failed duplicate batch keeps the real labels', async (t) => {
    const s = await start(t);
    const made = await stocked(s);
    await s.http('/batches', { as: 'DISTILLER', body: gin(), expect: 400 });
    assert.equal((await s.http('/check/GIN1/4/claim', { body: { code: made.labels[3].code } })).verdict.level, 'ok');
    const dump = JSON.stringify(['label_trees', 'label_files', 'scans', 'reports'].flatMap((x) => s.db.prepare(`SELECT * FROM ${x}`).all())
        .flatMap((row) => Object.values(row)).map((x) => (x instanceof Uint8Array ? Buffer.from(x).toString('latin1') : x)));
    for (const l of made.labels) assert.equal(dump.includes(l.code) || dump.includes(l.code.replace(/-/g, '')), false);
});

test('the public check hides licence numbers, and private routes need a token', async (t) => {
    const s = await start(t);
    await stocked(s);
    assert.equal(JSON.stringify(await s.http('/check/GIN1/1')).includes('SECRET-LICENCE'), false);
    await s.http('/lots', { expect: 401 });
    await s.http('/lots', { as: 'public', expect: 401 });
    await s.http('/alerts', { as: 'DUKA', expect: 403 });
    await s.http('/participants', { as: 'DUKA', expect: 400, body: { id: 'X1' } });
    await s.http('/nothing', { as: 'DUKA', expect: 404 });
});

test('alerts show fakes, reuse and reports', async (t) => {
    const s = await start(t);
    const made = await stocked(s);
    await s.http('/check/FAKE1/1', { expect: 404 });
    await s.http('/check/GIN1/99', { expect: 404 });
    for (let i = 0; i < 2; i += 1) await s.http('/check/GIN1/1/claim', { body: { code: made.labels[0].code } });
    await s.http('/check/GIN1/1/report', { body: { place: 'Kiosk, Naivasha' }, expect: 201 });
    await s.http('/check/GIN1/1/report', { body: {}, expect: 400 });
    const a = await s.http('/alerts', { as: 'OFFICER' });
    assert.equal(a.duplicates.length, 1);
    assert.equal(a.reports[0].place, 'Kiosk, Naivasha');
    assert.deepEqual(a.suspicious.filter((x) => x.outcome === 'unknown').map((x) => x.batchId).sort(), ['FAKE1', 'GIN1']);
});

test('guessing scratch codes is rate limited', async (t) => {
    const s = await start(t, { claimLimit: 3 });
    await stocked(s);
    for (let i = 0; i < 3; i += 1) await s.http('/check/GIN1/1/claim', { body: { code: 'WRONG' } });
    await s.http('/check/GIN1/1/claim', { body: { code: 'WRONG' }, expect: 429 });
});

test('a stolen label is refused, even with its real scratch code, and the regulator sees it', async (t) => {
    const s = await start(t);
    await s.http('/batches', { as: 'DISTILLER', body: gin(), expect: 201 });
    const made = await s.print();
    await activate(s, [1, 2, 4]);
    const scan = await s.http('/check/GIN1/3');
    assert.deepEqual([scan.verdict.title, scan.canClaim], ['This label was never activated', false]);
    const claimed = await s.http('/check/GIN1/3/claim', { body: { code: made.labels[2].code } });
    assert.equal(claimed.verdict.title, 'This label was never activated');
    const { suspicious } = await s.http('/alerts', { as: 'OFFICER' });
    assert.deepEqual(suspicious.map((x) => [x.serial, x.outcome, x.times]), [[3, 'inactive', 1], [3, 'inactive', 1]]);
});

test('the line sees its open runs, and stock shows what can leave', async (t) => {
    const s = await start(t);
    await s.http('/batches', { as: 'DISTILLER', body: gin(), expect: 201 });
    const ready = async () => (await s.http('/lots', { as: 'DISTILLER' })).map((l) => [l.quantity, l.ready]);
    assert.deepEqual(await ready(), [[5, 0]]);
    await activate(s, [1, 2, 4]);
    assert.deepEqual(await ready(), [[5, 2]]);
    assert.equal((await s.http('/bottling', { as: 'LINE' }))[0].activated, 3);
    await activate(s, [5], 400, 'DISTILLER');
    for (const bad of [[], [6], ['1'], [0]]) await activate(s, bad, 400);
    assert.equal((await s.http('/batches/GIN1/finish', { as: 'LINE', body: {} })).voided, 2);
    assert.deepEqual(await ready(), [[3, 3]]);
    assert.deepEqual(await s.http('/bottling', { as: 'LINE' }), []);
});

test('the office gets a file it cannot read, and only the named printer can open it', async (t) => {
    const s = await start(t);
    const reply = await s.http('/batches', { as: 'DISTILLER', body: gin(), expect: 201 });
    const { labels: rows } = await s.print();
    const file = await s.http('/batches/GIN1/labels', { as: 'DISTILLER' });
    for (const r of rows) {
        assert.equal(JSON.stringify(reply).includes(r.code), false);
        assert.equal(Buffer.from(file).includes(r.code), false);
    }
    await assert.rejects(labelFile.openLabels(file, await generateX25519Identity()));
    for (const as of ['LINE', 'DUKA', 'OFFICER']) await s.http('/batches/GIN1/labels', { as, expect: 404 });
    await s.http('/batches/GIN1/labels', { expect: 401 });
    const hash = crypto.createHash('sha256').update(file).digest('hex');
    assert.equal((await s.http(`/label-file/${hash}`)).quantity, 5);
    await s.http(`/label-file/${'0'.repeat(64)}`, { expect: 404 });
    file[file.length - 1] ^= 1;
    await s.http(`/label-file/${crypto.createHash('sha256').update(file).digest('hex')}`, { expect: 404 });
});

test('a batch cannot name an unlicensed printer or supply its own label hashes', async (t) => {
    const s = await start(t);
    await s.http('/batches', { as: 'DISTILLER', body: { ...gin(), printer: 'DUKA' }, expect: 400 });
    await s.http('/batches', { as: 'DISTILLER', body: { ...gin(), printer: undefined }, expect: 400 });
    const { batch } = await s.http('/batches', { as: 'DISTILLER', body: { ...gin(), labelFile: 'b'.repeat(64), merkleRoot: 'b'.repeat(64) }, expect: 201 });
    assert.notEqual(batch.labelFile, 'b'.repeat(64));
    assert.notEqual(batch.merkleRoot, 'b'.repeat(64));
});

test('a printer key opens only with its passphrase', async () => {
    const { publicKey, keyFile } = await labelFile.createKey('correct horse battery');
    await assert.rejects(labelFile.unlockKey(keyFile, 'wrong horse battery'));
    const identity = await labelFile.unlockKey(keyFile, 'correct horse battery');
    assert.equal(await identityToRecipient(identity), publicKey);
});
