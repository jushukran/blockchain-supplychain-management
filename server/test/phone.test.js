'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Encrypter, generateX25519Identity, identityToRecipient } = require('age-encryption');
const bottleNumber = require('../bottleNumber');
const labelFile = require('../labelFile.mjs');
const labels = require('../labels');
const { createSmsSender, gatewayFromEnv, phoneRoutes } = require('../phone');
const { fakeSmsApi, phone } = require('../scripts/phoneSim');
const { start, gin, activate, stocked } = require('./setup');

const SECRET = 'test-gateway-secret-0123456789abcdef';
const digits = (s) => s.replace(/ /g, '');

async function withGateway(t, options = {}) {
    const api = await fakeSmsApi();
    t.after(api.close);
    const sendSms = createSmsSender({ url: api.url, username: 'sandbox', apiKey: 'none', from: '22384' });
    const s = await start(t, { gateway: { secret: SECRET, sendSms, limit: 1000, ...options } });
    const dial = phone({ base: s.base, secret: SECRET, number: '+254700000001' });
    const text = async (body, id) => {
        assert.equal((await dial.sms(body, id)).status, 200);
        return api.state.sent.at(-1).message;
    };
    // Enters each input in turn and returns the last screen.
    const ussd = async (...inputs) => {
        const session = dial.dial();
        let screen = await session.open();
        for (const input of inputs) screen = await session.enter(input);
        return screen;
    };
    return { ...s, api, dial, text, ussd };
}

const EXPECTED = {
    en: {
        key: '1', prefix: '', registered: /^CON Registered\. Not yet proven genuine.*DUKA Ltd, Nakuru/, genuine: /Genuine\. /, opened: /This bottle was already opened/,
        inactive: /This label was never activated/, recalled: /Recalled\. Do not drink.*Methanol/, wrong: /This code does not match/,
        unknown: /Not on the register/, mistyped: /number is mistyped/, short: /has 18 digits/,
    },
    sw: {
        key: '2', prefix: 'SW ', registered: /^CON Imesajiliwa\. Bado haijathibitishwa.*DUKA Ltd, Nakuru/, genuine: /Halisi\. /, opened: /Chupa hii tayari ilifunguliwa/,
        inactive: /Lebo hii haijawahi kuidhinishwa/, recalled: /Imeondolewa sokoni.*Methanol/, wrong: /Msimbo huu haulingani/,
        unknown: /Haipo kwenye rejista/, mistyped: /imeandikwa vibaya/, short: /una tarakimu 18/,
    },
};
const WRONG = '000000000000000000';
const slip = (number) => `${number.slice(0, 9)}${(Number(number[9]) + 1) % 10}`;

for (const [lang, want] of Object.entries(EXPECTED)) {
    test(`USSD gives every answer (${lang})`, async (t) => {
        const s = await withGateway(t);
        await s.http('/batches', { as: 'DISTILLER', body: gin(), expect: 201 });
        const rows = (await s.print()).labels.map((l) => ({ number: digits(l.number), code: digits(l.code) }));
        await activate(s, [1, 2, 3, 4]);
        await s.http('/batches/GIN1/finish', { as: 'LINE', body: {} });
        await s.http('/lots/GIN1/dispatch', { as: 'DISTILLER', body: { to: 'DUKA', quantity: 4 } });
        await s.http('/lots/GIN1/receive', { as: 'DUKA', body: {} });

        assert.match(await s.ussd(), /^CON .*\n1\. English\n2\. Kiswahili$/);
        const scanned = await s.ussd(want.key, rows[0].number);
        assert.match(scanned, want.registered);
        assert.doesNotMatch(scanned, want.genuine);
        assert.match(await s.ussd(want.key, slip(rows[0].number)), new RegExp(`^CON .*${want.mistyped.source}`));
        assert.match(await s.ussd(want.key, rows[0].number, '123'), new RegExp(`^CON .*${want.short.source}`));
        // A wrong code can be retried in the same session, and the earlier inputs are not claimed again.
        const session = s.dial.dial();
        for (const input of [want.key, rows[0].number]) await session.enter(input);
        assert.match(await session.enter(WRONG), new RegExp(`^CON ${want.wrong.source}`));
        assert.match(await session.enter(rows[0].code), new RegExp(`^END ${want.genuine.source}`));
        assert.match(await session.repeat(), new RegExp(`^END ${want.genuine.source}`));
        assert.match(await s.ussd(want.key, rows[0].number), new RegExp(`^END ${want.opened.source}`));
        assert.match(await s.ussd(want.key, rows[4].number), new RegExp(`^END ${want.inactive.source}`));
        assert.match(await s.ussd(want.key, bottleNumber.withCheck(500000000)), new RegExp(`^END ${want.unknown.source}`));
        await s.http('/batches/GIN1/recall', { as: 'OFFICER', body: { reason: 'Methanol' } });
        assert.match(await s.ussd(want.key, rows[1].number), new RegExp(`^(END|CON) ${want.recalled.source}`));
        assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM scans WHERE outcome = 'mismatch'").get().n, 1);
        assert.deepEqual((await s.http('/alerts', { as: 'OFFICER' })).duplicates, []);
    });

    test(`SMS gives every answer (${lang})`, async (t) => {
        const s = await withGateway(t);
        await s.http('/batches', { as: 'DISTILLER', body: gin(), expect: 201 });
        const rows = (await s.print()).labels;
        await activate(s, [1, 2, 3, 4]);
        await s.http('/batches/GIN1/finish', { as: 'LINE', body: {} });
        await s.http('/lots/GIN1/dispatch', { as: 'DISTILLER', body: { to: 'DUKA', quantity: 4 } });
        await s.http('/lots/GIN1/receive', { as: 'DUKA', body: {} });
        const send = (...parts) => s.text(want.prefix + parts.join(' '));

        assert.match(`CON ${await send(rows[0].number)}`, want.registered);
        assert.match(await send(slip(digits(rows[0].number))), want.mistyped);
        assert.match(await send(rows[0].number, '123'), want.short);
        assert.match(await send(rows[0].number, WRONG), want.wrong);
        assert.match(await send(rows[0].number, rows[0].code), want.genuine);
        assert.match(await send(rows[0].number, rows[0].code), want.opened);
        assert.match(await send(rows[4].number, rows[4].code), want.inactive);
        assert.match(await send(bottleNumber.withCheck(500000000)), want.unknown);
        await s.http('/batches/GIN1/recall', { as: 'OFFICER', body: { reason: 'Methanol' } });
        assert.match(await send(rows[1].number, rows[1].code), want.recalled);
        assert.match(await send('hello'), /10/);
        for (const { message, to } of s.api.state.sent) {
            assert.equal(to, '+254700000001');
            assert.ok(message.length <= 306, message);
        }
    });
}

test('a resent SMS gets the same answer, and a failed reply is sent again without a second claim', async (t) => {
    const s = await withGateway(t);
    const [a, b] = (await stocked(s)).labels;
    const both = await Promise.all([1, 2].map(() => s.dial.sms(`${a.number} ${a.code}`, 'same-id')));
    assert.deepEqual(both.map((r) => r.status), [200, 200]);
    assert.equal(s.api.state.sent.length, 1);
    assert.match(s.api.state.sent[0].message, /^Genuine/);
    s.api.state.failNext = true;
    assert.equal((await s.dial.sms(`${b.number} ${b.code}`, 'other-id')).status, 500);
    assert.match(await s.text(`${b.number} ${b.code}`, 'other-id'), /^Genuine/);
    assert.deepEqual((await s.http('/alerts', { as: 'OFFICER' })).duplicates, []);
});

test('checks are limited per phone, not per gateway, and no phone number is stored', async (t) => {
    const s = await withGateway(t, { limit: 2 });
    const [row] = (await stocked(s)).labels;
    const other = phone({ base: s.base, secret: SECRET, number: '+254700000002' });
    const scan = async (who) => {
        const session = who.dial();
        await session.enter('1');
        return session.enter(digits(row.number));
    };
    for (let i = 0; i < 2; i += 1) assert.match(await scan(s.dial), /^CON Registered/);
    assert.match(await scan(s.dial), /^END Too many tries/);
    assert.match(await scan(other), /^CON Registered/);
    for (let i = 0; i < 4; i += 1) assert.equal((await s.dial.sms('hello')).status, 200);
    assert.equal(s.api.state.sent.length, 2);
    const tables = s.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    for (const { name } of tables) {
        for (const r of s.db.prepare(`SELECT * FROM ${name}`).all()) assert.doesNotMatch(Object.values(r).map(String).join(), /700000001/);
    }
});

test('callbacks need the secret, and the allowed address when one is set', async (t) => {
    const s = await withGateway(t);
    const post = (base, secret) => phone({ base, secret, number: '+254700000001' }).sms('hello');
    assert.equal((await post(s.base, `${SECRET}x`)).status, 404);
    const strict = await withGateway(t, { allowIps: ['192.0.2.1'] });
    assert.equal((await post(strict.base, SECRET)).status, 403);
    const off = await start(t);
    assert.equal((await post(off.base, SECRET)).status, 404);
    assert.throws(() => phoneRoutes({ secret: 'short' }), /at least 32/);
    assert.equal(gatewayFromEnv({}), null);
    assert.throws(() => gatewayFromEnv({ GATEWAY_SECRET: SECRET }), /AT_USERNAME/);
});

test('the check digit catches every single slip and every neighbour swap', () => {
    for (const n of [100000000, 123456789, 999999999, 100004231]) {
        const good = bottleNumber.withCheck(n);
        assert.equal(bottleNumber.parse(good), n);
        for (let i = 0; i < 10; i += 1) {
            for (let d = 0; d < 10; d += 1) {
                const bad = good.slice(0, i) + d + good.slice(i + 1);
                if (bad !== good) assert.equal(bottleNumber.parse(bad), null, bad);
            }
            const swapped = good.slice(0, i) + (good[i + 1] || '') + good[i] + good.slice(i + 2);
            if (swapped !== good) assert.equal(bottleNumber.parse(swapped), null, swapped);
        }
    }
});

test('number blocks never overlap or run past the end, and a failed batch cannot describe the real one', async (t) => {
    const s = await withGateway(t);
    const [row] = (await stocked(s)).labels;
    await s.http('/batches', { as: 'DISTILLER', body: gin(), expect: 400 });
    await s.http('/batches', { as: 'DISTILLER', body: gin('GIN2'), expect: 201 });
    const blocks = s.db.prepare('SELECT first, count FROM number_blocks ORDER BY first').all().map((b) => [b.first, b.count]);
    assert.deepEqual(blocks, [[100000000, 5], [100000005, 5], [100000010, 5]]);
    assert.match(await s.ussd('1', digits(row.number)), /Registered/);
    assert.match(await s.ussd('1', bottleNumber.withCheck(100000005)), /^END Not on the register/);
    s.db.prepare('INSERT INTO number_blocks (first, count, batch_id, root) VALUES (999999990, 5, ?, ?)').run('X', 'x');
    assert.throws(() => labels.reserveNumbers(s.db, '', 'Y', labels.create('Y', 6)), /run out/);
    assert.equal(labels.reserveNumbers(s.db, '', 'Z', labels.create('Z', 5)).at(-1).slice(0, 9), '999999999');
});

test('label files and codes from before bottle numbers still work', async () => {
    const identity = await generateX25519Identity();
    const encrypter = new Encrypter();
    encrypter.addRecipient(await identityToRecipient(identity));
    const old = await encrypter.encrypt('serial,url,scratch_code\n1,http://x/v/GIN1/1,ABCD-EFGH-2345');
    assert.deepEqual((await labelFile.openLabels(old, identity)).rows, [{ serial: 1, number: null, url: 'http://x/v/GIN1/1', code: 'ABCD-EFGH-2345' }]);
    assert.equal(labels.normaliseCode('abcd-efgh 2345'), 'ABCDEFGH2345');
});
