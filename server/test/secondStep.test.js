'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAccounts } = require('../accounts');
const labels = require('../labels');
const { base32, codeAt, openKey, unbase32 } = require('../secondStep');
const { PLATFORM } = require('../signin');
const { enrolPhone, start } = require('./setup');

const PASSWORD = 'maize lorry copper lake';
const STEP = 30000;
const stepNow = () => Math.floor(Date.now() / STEP);

// Keeps its cookie between calls, like a browser.
function browser(s, cookie) {
    return async (url, body, expect = 200) => {
        const res = await fetch(`${s.base}/api${url}`, {
            method: body ? 'POST' : 'GET', headers: { ...(cookie && { Cookie: cookie }), ...(body && { 'Content-Type': 'application/json' }) }, body: body && JSON.stringify(body),
        });
        const data = await res.json();
        assert.equal(res.status, expect, `${url}: ${JSON.stringify(data)}`);
        if (res.headers.get('set-cookie')) [cookie] = res.headers.get('set-cookie').split(';');
        return data;
    };
}
async function person(s, username, identity, admin = false) {
    const id = s.accounts.add({ username, name: username, identity, admin });
    await s.accounts.accept(s.accounts.invite(id), PASSWORD);
    return id;
}
const events = (s, id) => s.db.prepare('SELECT event FROM account_events WHERE account_id = ? ORDER BY id').all(id).map((e) => e.event);

function memory(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-'));
    const db = labels.open(path.join(dir, 'a.db'));
    t.after(() => {
        db.close();
        fs.rmSync(dir, { recursive: true });
    });
    const clock = { now: 1800000000000 };
    return { dir, db, clock, accounts: createAccounts(db, () => clock.now, crypto.randomBytes(32)) };
}

test('codes match the RFC 6238 examples', () => {
    const secret = Buffer.from('12345678901234567890');
    for (const [seconds, code] of [[59, '287082'], [1111111109, '081804'], [1111111111, '050471'], [1234567890, '005924'], [2000000000, '279037'], [20000000000, '353130']]) {
        assert.equal(codeAt(secret, Math.floor(seconds / 30)), code);
    }
    assert.equal(base32(secret), 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    assert.deepEqual(unbase32(base32(secret)), secret);
});

test('a code works once, one step either side of now, and never again', (t) => {
    const { accounts, clock } = memory(t);
    const id = accounts.add({ username: 'achieng', name: 'A', identity: 'DUKA' });
    const { secret } = enrolPhone(accounts, id, clock.now);
    const at = (offset) => codeAt(secret, Math.floor(clock.now / STEP) + offset);
    const refused = (code, why) => assert.throws(() => accounts.secondStep.prove(id, code), why);
    refused(at(0), /already used/);
    clock.now += 10 * STEP;
    for (const code of [at(-2), at(2), '', undefined, 123456, '12345', 'abcdef', { length: 6 }]) refused(code, /wrong/);
    accounts.secondStep.prove(id, at(-1));
    accounts.secondStep.prove(id, at(0));
    refused(at(0), /already used/);
    refused(at(-1), /already used/);
    accounts.secondStep.prove(id, ` ${at(1).slice(0, 3)} ${at(1).slice(3)}`);
    refused(at(0), /already used/);
});

test('a recovery code works once, for its own account only', (t) => {
    const { accounts, clock } = memory(t);
    const [a, b] = ['achieng', 'baraka'].map((username) => accounts.add({ username, name: username, identity: 'DUKA' }));
    const { codes } = enrolPhone(accounts, a, clock.now);
    enrolPhone(accounts, b, clock.now);
    assert.equal(new Set(codes).size, 10);
    assert.throws(() => accounts.secondStep.prove(b, codes[0]), /wrong/);
    accounts.secondStep.prove(a, codes[0]);
    assert.equal(accounts.secondStep.left(a), 9);
    assert.throws(() => accounts.secondStep.prove(a, codes[0]), /wrong/);
    accounts.secondStep.prove(a, codes[1].replace(/-/g, ''));
});

test('an owner must set up a second step, and until then can do nothing else', async (t) => {
    const s = await start(t);
    const id = await person(s, 'mkuu', 'OFFICER', true);
    const go = browser(s);
    assert.deepEqual(await go('/auth/signin', { username: 'mkuu', password: PASSWORD }), { ok: true, next: 'setup' });
    for (const url of ['/me', '/accounts', '/auth/second-step']) await go(url, undefined, 401);
    await go('/auth/password', { current: PASSWORD, password: 'something else entirely' }, 401);
    await go('/auth/code', { code: '000000' }, 400);
    const { key, qr, link } = await go('/auth/setup', {});
    assert.match(qr, /^data:image\/png/);
    assert.ok(link.includes(key.replace(/ /g, '')));
    const secret = unbase32(key);
    await go('/auth/setup/confirm', { code: codeAt(secret, stepNow() - 5) }, 400);
    await go('/me', undefined, 401);
    const { codes } = await go('/auth/setup/confirm', { code: codeAt(secret, stepNow()) });
    assert.equal(codes.length, 10);
    assert.equal((await go('/me')).account.username, 'mkuu');
    assert.deepEqual(await go('/auth/second-step'), { on: true, needed: true, left: 10, closed: null });
    assert.match((await go('/auth/second-step/off', { current: PASSWORD, code: codes[0] }, 400)).error, /Your role needs/);
    assert.deepEqual(events(s, id).filter((e) => e !== 'request').slice(-3), ['password accepted', 'code refused', 'second step on']);

    const later = browser(s);
    assert.equal((await later('/auth/signin', { username: 'mkuu', password: PASSWORD })).next, 'code');
    await later('/me', undefined, 401);
    // A stolen password must not be able to replace the second step.
    await later('/auth/setup', {}, 401);
    await later('/auth/setup/confirm', { code: codes[0] }, 401);
    await later('/auth/code', { code: '000000' }, 400);
    await later('/auth/code', { code: codes[0] });
    await later('/me');
    assert.deepEqual(events(s, id).slice(-3), ['code refused', 'recovery code used', 'signed in']);
});

test('the platform administrator needs one too, and a session from before the rule is ended', async (t) => {
    const s = await start(t);
    const boss = await person(s, 'platform', PLATFORM, true);
    assert.equal((await browser(s)('/auth/signin', { username: 'platform', password: PASSWORD })).next, 'setup');
    const old = s.accounts.openSession(boss, s.accounts.get(boss).password);
    assert.match((await browser(s, `trace=${old}`)('/workspaces', undefined, 401)).error, /set up your second step/);
});

test('an invite or a password reset does not skip the code', async (t) => {
    const s = await start(t);
    const id = await person(s, 'achieng', 'DUKA');
    const { secret, token } = enrolPhone(s.accounts, id);
    const { link } = await s.http(`/accounts/${id}/reset`, { as: 'DUKA', body: {} });
    await browser(s, `trace=${token}`)('/me', undefined, 401);
    const go = browser(s);
    assert.equal((await go('/auth/accept', { token: link.split('#invite=')[1], password: PASSWORD })).next, 'code');
    await go('/me', undefined, 401);
    await go('/auth/code', { code: codeAt(secret, stepNow() + 1) });
    await go('/me');
    const owner = s.accounts.add({ username: 'mkuu', name: 'M', identity: 'OFFICER', admin: true });
    assert.equal((await browser(s)('/auth/accept', { token: s.accounts.invite(owner), password: PASSWORD })).next, 'setup');
});

test('others may turn it on, move it and turn it off, with their password and a code', async (t) => {
    const s = await start(t);
    const id = await person(s, 'achieng', 'DUKA');
    const go = browser(s);
    assert.deepEqual(await go('/auth/signin', { username: 'achieng', password: PASSWORD }), { ok: true });
    const elsewhere = s.accounts.openSession(id, s.accounts.get(id).password);
    assert.match((await go('/auth/second-step', { current: 'wrong' }, 400)).error, /password is wrong/);
    await go('/auth/second-step/confirm', { code: '000000' }, 400);
    const first = unbase32((await go('/auth/second-step', { current: PASSWORD })).key);
    assert.equal((await go('/auth/second-step')).on, false);
    const { codes } = await go('/auth/second-step/confirm', { code: codeAt(first, stepNow()) });
    await browser(s, `trace=${elsewhere}`)('/me', undefined, 401);

    await go('/auth/second-step', { current: PASSWORD }, 400);
    await go('/auth/second-step', { current: 'wrong', code: codes[0] }, 400);
    assert.equal(s.accounts.secondStep.left(id), 10);
    const second = unbase32((await go('/auth/second-step', { current: PASSWORD, code: codes[0] })).key);
    // Until the new phone is proved, the old one still works.
    s.accounts.secondStep.prove(id, codeAt(first, stepNow() + 1));
    const { codes: fresh } = await go('/auth/second-step/confirm', { code: codeAt(second, stepNow()) });
    assert.throws(() => s.accounts.secondStep.prove(id, codes[1]), /wrong/);

    await go('/auth/second-step/off', { current: PASSWORD, code: '000000' }, 400);
    await go('/auth/second-step/off', { current: 'wrong', code: fresh[0] }, 400);
    await go('/auth/second-step/off', { current: PASSWORD, code: fresh[0] });
    assert.deepEqual(await browser(s)('/auth/signin', { username: 'achieng', password: PASSWORD }), { ok: true });
    const seen = events(s, id);
    for (const event of ['second step on', 'second step replaced', 'second step off']) assert.ok(seen.includes(event), event);
});

test('whoever manages a sign-in can reset its second step, and nobody else', async (t) => {
    const s = await start(t);
    const id = await person(s, 'achieng', 'DUKA');
    await s.http(`/accounts/${id}/reset-code`, { as: 'DUKA', body: {}, expect: 400 });
    const { token } = enrolPhone(s.accounts, id);
    const row = async () => (await s.http('/accounts', { as: 'DUKA' })).accounts.find((a) => a.id === id);
    assert.equal((await row()).secondStep, true);
    for (const as of ['DISTILLER', 'OFFICER']) await s.http(`/accounts/${id}/reset-code`, { as, body: {}, expect: 404 });
    await s.http(`/accounts/${id}/reset-code`, { as: 'DUKA', body: {} });
    assert.equal((await row()).secondStep, false);
    await browser(s, `trace=${token}`)('/me', undefined, 401);
    const boss = s.accounts.list().find((a) => a.username === 'duka-boss').id;
    assert.ok(s.db.prepare("SELECT 1 FROM account_events WHERE event = 'second step reset' AND account_id = ? AND actor_id = ?").get(id, boss));
    // An owner who is reset has to set it up again.
    const owner = await person(s, 'mkuu', 'OFFICER', true);
    enrolPhone(s.accounts, owner);
    await s.http(`/accounts/${owner}/reset-code`, { as: 'OFFICER', body: {} });
    assert.equal((await browser(s)('/auth/signin', { username: 'mkuu', password: PASSWORD })).next, 'setup');
    const self = s.accounts.list().find((a) => a.username === 'officer-boss').id;
    await s.http(`/accounts/${self}/reset-code`, { as: 'OFFICER', body: {}, expect: 400 });
});

test('guessing codes is limited for each account', async (t) => {
    const s = await start(t);
    const { secret } = enrolPhone(s.accounts, await person(s, 'achieng', 'DUKA'));
    enrolPhone(s.accounts, await person(s, 'baraka', 'DUKA'));
    const go = browser(s);
    await go('/auth/signin', { username: 'achieng', password: PASSWORD });
    for (let i = 0; i < 10; i += 1) await go('/auth/code', { code: 'abcdef' }, 400);
    // A new sign-in does not bring new tries, and by now even the right code is refused.
    const again = browser(s);
    await again('/auth/signin', { username: 'achieng', password: PASSWORD });
    await again('/auth/code', { code: codeAt(secret, stepNow() + 1) }, 429);
    const other = browser(s);
    await other('/auth/signin', { username: 'baraka', password: PASSWORD });
    await other('/auth/code', { code: 'abcdef' }, 400);
});

test('the pass between password and code runs out, and ends with a sign-out or a reset', async (t) => {
    const { accounts, clock } = memory(t);
    const id = accounts.add({ username: 'achieng', name: 'A', identity: 'DUKA' });
    await accounts.accept(accounts.invite(id), PASSWORD);
    const { codes } = enrolPhone(accounts, id, clock.now);
    const pass = async () => (await accounts.signIn('achieng', PASSWORD)).token;
    const late = await pass();
    clock.now += 15 * 60000;
    assert.throws(() => accounts.enterCode(late, codes[0]), /took too long/);
    for (const end of [(token) => accounts.signOut(token), () => accounts.setDisabled(id, true)]) {
        const token = await pass();
        assert.equal(accounts.bySession(token), null);
        end(token);
        assert.throws(() => accounts.enterCode(token, codes[0]), /took too long/);
    }
    assert.equal(accounts.secondStep.left(id), 10);
});

test('the database alone gives away no secret or recovery code, and a swapped row is refused', (t) => {
    const { db, accounts, clock } = memory(t);
    const [a, b] = ['achieng', 'baraka'].map((username) => accounts.add({ username, name: username, identity: 'DUKA' }));
    const { secret, codes } = enrolPhone(accounts, a, clock.now);
    enrolPhone(accounts, b, clock.now);
    const dump = JSON.stringify(['second_steps', 'recovery_codes', 'account_events'].map((x) => db.prepare(`SELECT * FROM ${x}`).all()));
    for (const given of [base32(secret), secret.toString('base64'), secret.toString('hex'), codes[0], codes[0].replace(/-/g, '')]) assert.equal(dump.includes(given), false);
    accounts.secondStep.checkKey();
    assert.throws(() => createAccounts(db, () => clock.now, crypto.randomBytes(32)).secondStep.checkKey(), /doesn't match/);
    db.prepare('UPDATE second_steps SET secret = (SELECT secret FROM second_steps WHERE account_id = ?) WHERE account_id = ?').run(a, b);
    assert.throws(() => accounts.secondStep.checkKey(), /doesn't match/);
});

test('the key is made once, for its owner only, and never replaced while it is needed', (t) => {
    const { dir, db, accounts, clock } = memory(t);
    const file = path.join(dir, 'signin-key');
    const key = openKey(file, db);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(openKey(file, db), key);
    enrolPhone(accounts, accounts.add({ username: 'achieng', name: 'A', identity: 'DUKA' }), clock.now);
    fs.rmSync(file);
    assert.throws(() => openKey(file, db), /is missing/);
    assert.equal(fs.existsSync(file), false);
    fs.writeFileSync(file, 'short');
    assert.throws(() => openKey(file, db), /damaged/);
});

test('a demo keeps the rule but changes no second step', async (t) => {
    const s = await start(t, { setupClosed: 'Not in this demo' });
    await person(s, 'mkuu', 'OFFICER', true);
    assert.equal((await browser(s)('/auth/signin', { username: 'mkuu', password: PASSWORD }, 403)).error, 'Not in this demo');
    const id = await person(s, 'achieng', 'DUKA');
    const go = browser(s);
    await go('/auth/signin', { username: 'achieng', password: PASSWORD });
    await go('/me');
    await go('/auth/second-step', { current: PASSWORD }, 403);
    enrolPhone(s.accounts, id);
    await s.http(`/accounts/${id}/reset-code`, { as: 'DUKA', body: {}, expect: 403 });
    assert.equal((await browser(s)('/auth/signin', { username: 'achieng', password: PASSWORD })).next, 'code');
});
