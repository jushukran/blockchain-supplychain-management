'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const labels = require('../labels');
const { createAccounts } = require('../accounts');
const { start } = require('./setup');

const PASSWORD = 'maize lorry copper lake';
const HOUR = 3600000;

// Speaks to the sign-in routes and hands back the raw reply, cookies included.
const caller = (s) => async (url, { body = {}, cookie, type = 'application/json' } = {}) => {
    const res = await fetch(`${s.base}/api${url}`, {
        method: 'POST', headers: { 'Content-Type': type, ...(cookie && { Cookie: cookie }) }, body: JSON.stringify(body),
    });
    return { status: res.status, set: res.headers.get('set-cookie'), cookie: res.headers.get('set-cookie')?.split(';')[0], data: await res.json() };
};
const tokenIn = ({ link }) => link.split('#invite=')[1];
const me = (s, cookie) => fetch(`${s.base}/api/me`, { headers: { Cookie: cookie } });

function memory(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-'));
    const db = labels.open(path.join(dir, 'a.db'));
    t.after(() => {
        db.close();
        fs.rmSync(dir, { recursive: true });
    });
    const clock = { now: Date.now() };
    return { db, clock, accounts: createAccounts(db, () => clock.now) };
}

test('an invited person chooses a password, once, and signs in as their business', async (t) => {
    const s = await start(t);
    const call = caller(s);
    const token = tokenIn(await s.http('/accounts', { as: 'DUKA', expect: 201, body: { username: 'Achieng', name: 'Achieng O', identity: 'DUKA' } }));
    assert.deepEqual((await call('/auth/invite', { body: { token } })).data, { username: 'achieng', name: 'Achieng O' });
    for (const bad of ['short', 'achieng-achieng', undefined]) assert.equal((await call('/auth/accept', { body: { token, password: bad } })).status, 400);
    const accepted = await call('/auth/accept', { body: { token, password: PASSWORD } });
    assert.match(accepted.set, /HttpOnly/);
    assert.match(accepted.set, /SameSite=Strict/);
    assert.equal((await call('/auth/accept', { body: { token, password: PASSWORD } })).status, 400);
    const { cookie } = await call('/auth/signin', { body: { username: ' ACHIENG ', password: PASSWORD } });
    const mine = await (await me(s, cookie)).json();
    assert.deepEqual([mine.participant.id, mine.account], ['DUKA', { username: 'achieng', name: 'Achieng O', admin: false }]);
    await call('/auth/signout', { cookie });
    assert.equal((await me(s, cookie)).status, 401);
    assert.equal((await me(s, accepted.cookie)).status, 200);
});

test('a wrong username and a wrong password look the same, and guessing is limited', async (t) => {
    const s = await start(t);
    const call = caller(s);
    await s.accounts.accept(s.accounts.invite(s.accounts.add({ username: 'achieng', name: 'A', identity: 'DUKA' })), PASSWORD);
    const replies = [];
    for (const body of [{ username: 'achieng', password: 'wrong' }, { username: 'nobody', password: PASSWORD }, { username: 'achieng' }, {}, { username: 'duka-boss', password: '' }]) {
        const { status, data } = await call('/auth/signin', { body });
        replies.push([status, data.error]);
    }
    assert.equal(new Set(replies.map(String)).size, 1);
    assert.equal(replies[0][0], 401);
    const rest = await Promise.all(Array.from({ length: 26 }, () => call('/auth/signin', { body: { username: 'achieng', password: 'wrong' } })));
    assert.deepEqual([...new Set(rest.map((r) => r.status))].sort(), [401, 429]);
});

test('each administrator manages only their own people', async (t) => {
    const s = await start(t);
    const invite = (as, body, expect = 201) => s.http('/accounts', { as, expect, body: { name: 'Someone', ...body } });
    await invite('DUKA', { username: 'spy1', identity: 'DISTILLER' }, 400);
    await invite('DUKA', { username: 'spy2', identity: 'OFFICER' }, 400);
    await invite('DUKA', { username: 'spy3', identity: 'public' }, 400);
    await invite('DISTILLER', { username: 'packer', identity: 'LINE', admin: true });
    await invite('DISTILLER', { username: 'clerk', identity: 'DISTILLER' });
    await invite('DISTILLER', { username: 'clerk', identity: 'DISTILLER' }, 409);
    await invite('OFFICER', { username: 'packer2', identity: 'LINE' }, 400);
    await invite('OFFICER', { username: 'owner', identity: 'DISTILLER' });
    const names = async (as) => (await s.http('/accounts', { as })).accounts.map((a) => [a.username, a.admin]);
    assert.deepEqual(await names('DISTILLER'), [['clerk', false], ['distiller-boss', true], ['owner', true], ['line-boss', false], ['packer', false]]);
    assert.deepEqual(await names('OFFICER'), [['distiller-boss', true], ['owner', true], ['duka-boss', true], ['officer-boss', true], ['overseer-boss', false]]);
    await invite('OFFICER', { username: 'auditor', identity: 'overseer', admin: true });
    assert.equal(s.accounts.list().find((a) => a.username === 'auditor').admin, 0);
    s.db.prepare("DELETE FROM accounts WHERE username = 'auditor'").run();
    await s.http('/accounts', { as: 'LINE', expect: 403 });
    const clerk = s.accounts.list().find((a) => a.username === 'clerk').id;
    const cookie = `trace=${(await s.accounts.accept(s.accounts.invite(clerk), PASSWORD)).token}`;
    const call = caller(s);
    assert.equal((await call('/accounts', { cookie, body: { username: 'more', name: 'M', identity: 'DISTILLER' } })).status, 403);
    for (const as of ['DUKA', 'OFFICER']) for (const action of ['off', 'on', 'reset']) await s.http(`/accounts/${clerk}/${action}`, { as, body: {}, expect: 404 });
    const self = s.accounts.list().find((a) => a.username === 'distiller-boss').id;
    await s.http(`/accounts/${self}/off`, { as: 'DISTILLER', body: {}, expect: 400 });
    await s.http(`/accounts/${clerk}/off`, { as: 'DISTILLER', body: {} });
    assert.equal((await me(s, cookie)).status, 401);
    assert.equal((await call('/auth/signin', { body: { username: 'clerk', password: PASSWORD } })).status, 401);
    await s.http(`/accounts/${clerk}/reset`, { as: 'DISTILLER', body: {}, expect: 400 });
    await s.http(`/accounts/${clerk}/on`, { as: 'DISTILLER', body: {} });
    assert.equal((await call('/auth/signin', { body: { username: 'clerk', password: PASSWORD } })).status, 200);
});

test('another site cannot use a cookie, and old access tokens are dead', async (t) => {
    const s = await start(t);
    const call = caller(s);
    for (const type of ['text/plain', 'application/x-www-form-urlencoded']) {
        assert.equal((await call('/batches/GIN1/finish', { cookie: s.cookies.LINE, type })).status, 415);
        assert.equal((await call('/auth/signin', { type })).status, 415);
    }
    const res = await fetch(`${s.base}/api/me`, { headers: { Authorization: 'Bearer token-OFFICER' } });
    assert.equal(res.status, 401);
    const secure = await start(t, { publicUrl: 'https://trace.test' });
    const token = secure.accounts.invite(secure.accounts.add({ username: 'achieng', name: 'A', identity: 'DUKA' }));
    assert.match((await caller(secure)('/auth/accept', { body: { token, password: PASSWORD } })).set, /^__Host-trace=.*; Secure/);
});

test('changing or resetting a password ends every other session', async (t) => {
    const s = await start(t);
    const call = caller(s);
    const id = s.accounts.add({ username: 'achieng', name: 'A', identity: 'DUKA' });
    const first = `trace=${(await s.accounts.accept(s.accounts.invite(id), PASSWORD)).token}`;
    assert.equal((await call('/auth/password', { cookie: first, body: { current: 'wrong', password: `${PASSWORD} two` } })).status, 400);
    const { cookie } = await call('/auth/password', { cookie: first, body: { current: PASSWORD, password: `${PASSWORD} two` } });
    assert.deepEqual([(await me(s, first)).status, (await me(s, cookie)).status], [401, 200]);
    await s.http(`/accounts/${id}/reset`, { as: 'DUKA', body: {} });
    assert.equal((await me(s, cookie)).status, 401);
    assert.equal((await call('/auth/signin', { body: { username: 'achieng', password: `${PASSWORD} two` } })).status, 401);
});

test('the server records which person acted, and stores no password or token', async (t) => {
    const s = await start(t);
    const token = s.accounts.invite(s.accounts.add({ username: 'achieng', name: 'A', identity: 'DUKA' }));
    const { token: session } = await s.accounts.accept(token, PASSWORD);
    await s.http('/lots/GIN1/receive', { as: 'DUKA', body: {}, expect: 400 });
    const boss = s.accounts.list().find((a) => a.username === 'duka-boss').id;
    assert.ok(s.db.prepare('SELECT 1 FROM account_events WHERE actor_id = ? AND detail = ?').get(boss, 'POST /lots/GIN1/receive'));
    const dump = JSON.stringify(['accounts', 'sessions', 'account_events'].map((x) => s.db.prepare(`SELECT * FROM ${x}`).all()));
    for (const secret of [PASSWORD, token, session]) assert.equal(dump.includes(secret), false);
});

test('sessions end after 2 idle hours or 12 in all, and invites after 3 days', async (t) => {
    const { accounts, clock } = memory(t);
    const id = accounts.add({ username: 'achieng', name: 'A', identity: 'DUKA' });
    const idle = accounts.openSession(id);
    clock.now += 2 * HOUR;
    assert.equal(accounts.bySession(idle), null);
    const busy = accounts.openSession(id);
    for (let i = 0; i < 11; i += 1) {
        clock.now += HOUR;
        assert.ok(accounts.bySession(busy));
    }
    clock.now += HOUR;
    assert.equal(accounts.bySession(busy), null);
    const token = accounts.invite(id);
    clock.now += 72 * HOUR;
    await assert.rejects(accounts.accept(token, PASSWORD), /expired/);
});

test('one invite opened twice at the same moment sets one password', async (t) => {
    const { accounts } = memory(t);
    const token = accounts.invite(accounts.add({ username: 'achieng', name: 'A', identity: 'DUKA' }));
    const both = await Promise.allSettled([accounts.accept(token, PASSWORD), accounts.accept(token, `${PASSWORD} two`)]);
    assert.deepEqual(both.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
});
