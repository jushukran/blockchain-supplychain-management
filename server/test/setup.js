'use strict';

const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const TraceContract = require('../../contract/lib/traceContract');
const FakeLedger = require('../../contract/test/fakeLedger');
const labelFile = require('../labelFile.mjs');
const labels = require('../labels');
const { createAccounts } = require('../accounts');
const { createApp } = require('../app');

const { generateX25519Identity, identityToRecipient } = require('age-encryption');

const PUBLIC_URL = 'http://trace.test';

async function start(t, options = {}) {
    const fake = new FakeLedger(new TraceContract());
    const user = (name, type = 'participant') => ({ name, participant: name, type });
    const users = [user('OFFICER', 'regulator'), user('DISTILLER'), user('DUKA'), { name: 'public', type: 'public' }];
    users.push({ name: 'LINE', participant: 'DISTILLER', type: 'line' });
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
        users: () => users,
        identity: (name) => users.find((u) => u.type !== 'public' && u.name === name),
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
    const accounts = createAccounts(db);
    // Signed in as each identity's administrator, without the cost of a password.
    const cookies = Object.fromEntries(users.filter((u) => u.type !== 'public').map(({ name }) => [
        name, `${options.publicUrl?.startsWith('https:') ? '__Host-trace' : 'trace'}=${accounts.openSession(accounts.add({ username: `${name}-boss`, name, identity: name, admin: name !== 'LINE' }))}`]));
    const http = async (url, { as, body, expect = 200 } = {}) => {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api${url}`, {
            method: body ? 'POST' : 'GET',
            headers: { ...(as && { Cookie: cookies[as] || 'trace=wrong' }), ...(body && { 'Content-Type': 'application/json' }) },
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
    return { http, db, print, accounts, cookies, ledger, fake, base: `http://127.0.0.1:${server.address().port}` };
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

module.exports = { start, gin, activate, stocked };
