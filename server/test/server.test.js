'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { generateX25519Identity, identityToRecipient } = require('age-encryption');
const labelFile = require('../labelFile.mjs');
const { createLimit, phoneKey } = require('../limits');
const { start, gin, activate, stocked } = require('./setup');

test('a bottle goes from registered, to genuine once, to already opened', async (t) => {
    const s = await start(t);
    const made = await stocked(s);
    assert.equal(made.labels.length, 5);
    assert.match(made.labels[0].code, /^\d{3}( \d{3}){5}$/);
    const code = { code: made.labels[1].code.replace(/ /g, '-') };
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
    for (const l of made.labels) assert.equal(dump.includes(l.code) || dump.includes(l.code.replace(/ /g, '')), false);
});

test('the public check hides licence numbers, and private routes need a token', async (t) => {
    const s = await start(t);
    await stocked(s);
    assert.equal(JSON.stringify(await s.http('/check/GIN1/1')).includes('SECRET-LICENCE'), false);
    await s.http('/lots', { expect: 401 });
    await s.http('/lots', { as: 'public', expect: 401 });
    await s.http('/alerts', { as: 'DUKA', expect: 403 });
    await s.http('/participants', { as: 'DUKA', expect: 403, body: { id: 'X1' } });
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

test('every verdict comes in English and Swahili', async (t) => {
    const s = await start(t);
    await s.http('/batches', { as: 'DISTILLER', body: gin(), expect: 201 });
    const { labels: rows } = await s.print();
    await activate(s, [1, 2, 3, 4]);
    const scan = (n) => s.http(`/check/GIN1/${n}`);
    const claim = (n, code = rows[n - 1].code) => s.http(`/check/GIN1/${n}/claim`, { body: { code } });
    const titles = ({ verdict: v }) => [v.title, v.sw.title];
    const early = await claim(1);
    assert.match(early.verdict.detail, /^The code is real, but: No shop/);
    assert.match(early.verdict.sw.detail, /^Msimbo ni wa kweli, lakini: Hakuna duka/);
    await s.http('/batches/GIN1/finish', { as: 'LINE', body: {} });
    await s.http('/lots/GIN1/dispatch', { as: 'DISTILLER', body: { to: 'DUKA', quantity: 4 } });
    await s.http('/lots/GIN1/receive', { as: 'DUKA', body: {} });
    assert.match((await scan(2)).verdict.sw.detail, /DUKA Ltd, Nakuru/);
    assert.deepEqual(titles(await claim(2, 'WRONG')), ['This code does not match', 'Msimbo huu haulingani']);
    assert.deepEqual(titles(await claim(2)), ['Genuine', 'Halisi']);
    assert.deepEqual(titles(await claim(2)), ['This bottle was already opened', 'Chupa hii tayari ilifunguliwa']);
    assert.deepEqual(titles(await claim(5)), ['This label was never activated', 'Lebo hii haijawahi kuidhinishwa']);
    const missing = await s.http('/check/FAKE1/1', { expect: 404 });
    assert.deepEqual([missing.error, missing.sw], ['This code is not on the register', 'Msimbo huu haupo kwenye rejista']);
    await s.http('/batches/GIN1/recall', { as: 'OFFICER', body: { reason: 'Methanol' } });
    const recalled = await claim(3);
    assert.deepEqual(titles(recalled), ['Recalled. Do not drink or eat this', 'Imeondolewa sokoni. Usiinywe wala kuila']);
    assert.match(recalled.verdict.sw.detail, /Methanol/);
});

test('a wrong code says nothing about the bottle', async (t) => {
    const s = await start(t);
    await stocked(s);
    assert.deepEqual(Object.keys(await s.http('/check/GIN1/1/claim', { body: { code: 'WRONG' } })).sort(), ['canClaim', 'verdict']);
});

test('phone limits count each number once however it is written, without keeping it', () => {
    const limit = createLimit(2, 60000);
    const same = ['+254700000001', '0700000001', '254 700 000 001'].map(phoneKey);
    assert.equal(new Set(same).size, 1);
    assert.match(same[0], /^[0-9a-f]{64}$/);
    limit(same[0]);
    limit(same[1]);
    assert.throws(() => limit(same[2]), { status: 429 });
    limit(phoneKey('+254700000002'));
    assert.equal(phoneKey(undefined), phoneKey(''));
});
