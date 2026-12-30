'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { PLATFORM } = require('../signin');
const labels = require('../labels');
const { enrolPhone, start, gin, activate, stocked } = require('./setup');

const PASSWORD = 'a long enough password';

// Signs in as anyone, by cookie.
function browser(s) {
    return async (cookie, url, body, expect = 200) => {
        const res = await fetch(`${s.base}/api${url}`, {
            method: body ? 'POST' : 'GET', headers: { Cookie: cookie, ...(body && { 'Content-Type': 'application/json' }) }, body: body && JSON.stringify(body),
        });
        const data = res.headers.get('content-type').includes('json') ? await res.json() : null;
        assert.equal(res.status, expect, `${url}: ${JSON.stringify(data)}`);
        return data;
    };
}
const accept = async (s, link) => {
    const invite = link.split('#invite=')[1];
    const { id, identity } = s.accounts.invited(invite);
    const { token } = await s.accounts.accept(invite, PASSWORD);
    return `trace=${s.ledger.identity(identity).type === 'regulator' ? enrolPhone(s.accounts, id).token : token}`;
};
const platform = (s) => `trace=${enrolPhone(s.accounts, s.accounts.add({ username: 'platform', name: 'Platform', identity: PLATFORM, admin: true })).token}`;

// A second customer, made only through the pages' own routes, with the same ids as the first.
async function second(s) {
    const go = browser(s);
    const boss = platform(s);
    const made = await go(boss, '/workspaces', { id: 'ACME', name: 'Acme Foods', adminName: 'Ada', adminUsername: 'ada' }, 201);
    const owner = await accept(s, made.link);
    const people = {};
    for (const [id, kind] of [['DISTILLER', 'MANUFACTURER'], ['DUKA', 'RETAILER']]) {
        const { link } = await go(owner, '/participants', { id, kind, name: `Acme ${id}`, county: 'Kisumu', adminName: id, adminUsername: `acme-${id}` }, 201);
        people[id] = await accept(s, link);
    }
    const { publicKey } = (await s.ledger.query(s.users[0], 'listParticipants')).find((p) => p.id === 'CHAPA');
    await go(owner, '/participants', { id: 'CHAPA', kind: 'PRINTER', name: 'Acme printer', county: 'Kisumu', publicKey }, 201);
    return { go, boss, owner, ...people };
}

test('a new workspace and its businesses need no hand steps, and share ids with the first without mixing', async (t) => {
    const s = await start(t);
    await stocked(s);
    const a = await second(s);
    assert.deepEqual((await a.go(a.owner, '/me')).workspace, { id: 'ACME', name: 'Acme Foods' });
    assert.deepEqual(await a.go(a.DISTILLER, '/lots'), []);
    await a.go(a.DISTILLER, '/trace/GIN1', undefined, 400);
    await a.go(a.DISTILLER, '/batches', { ...gin(), product: 'Acme gin' }, 201);
    assert.equal((await a.go(a.owner, '/trace/GIN1')).batch.product, 'Acme gin');
    assert.equal((await s.http('/trace/GIN1', { as: 'OFFICER' })).batch.product, 'Gin');
    const line = { username: 'acme-line', name: 'Line', identity: 'ACME/line-DISTILLER' };
    const lineCookie = await accept(s, (await a.go(a.DISTILLER, '/accounts', line, 201)).link);
    await a.go(lineCookie, '/batches/GIN1/activate', { serials: [1, 2, 3, 4, 5] });

    // Old labels have two parts after /v and mean the first workspace. New ones name theirs.
    assert.equal((await s.http('/check/GIN1/1')).product, 'Gin');
    assert.equal((await s.http('/check/ACME/GIN1/1')).product, 'Acme gin');
    await s.http('/check/NOBODY/GIN1/1', { expect: 404 });
    const { labels: sheet } = await s.print();
    assert.match(sheet[0].url, /\/v\/GIN1\/1$/);
    const own = s.db.prepare("SELECT batch_id, first FROM number_blocks WHERE workspace = 'ACME'").all();
    assert.equal(own.length, 1);
    assert.equal(labels.findNumber(s.db, own[0].first).workspace, 'ACME');
    // One workspace's code is no use on the other's bottle of the same batch and number.
    assert.equal((await s.http('/check/ACME/GIN1/1/claim', { body: { code: sheet[0].code } })).verdict.level, 'danger');
    assert.equal((await s.http('/check/GIN1/1/claim', { body: { code: sheet[0].code } })).verdict.level, 'ok');

    const accounts = async (cookie) => (await a.go(cookie, '/accounts')).accounts.map((x) => x.username);
    assert.deepEqual(await accounts(a.owner), ['acme-distiller', 'acme-duka', 'ada']);
    assert.equal(JSON.stringify(await s.http('/accounts', { as: 'OFFICER' })).includes('acme'), false);
    await a.go(a.owner, '/accounts', { username: 'spy', name: 'Spy', identity: 'DISTILLER' }, 400);
    const officer = s.accounts.list().find((x) => x.username === 'officer-boss').id;
    await a.go(a.owner, `/accounts/${officer}/reset`, {}, 404);
});

test('alerts, reports and label files stay in their workspace', async (t) => {
    const s = await start(t);
    await stocked(s);
    const a = await second(s);
    await a.go(a.DISTILLER, '/batches', { ...gin(), product: 'Acme gin' }, 201);
    await s.http('/check/ACME/GIN1/1');
    await s.http('/check/ACME/GIN1/1/report', { body: { place: 'Acme street' }, expect: 201 });
    await s.http('/check/GIN1/99', { expect: 404 });
    const theirs = await a.go(a.owner, '/alerts');
    const ours = await s.http('/alerts', { as: 'overseer' });
    assert.deepEqual([theirs.reports.length, theirs.suspicious.map((x) => x.serial)], [1, [1]]);
    assert.deepEqual([ours.reports.length, ours.suspicious.map((x) => x.serial)], [0, [99]]);
    const files = s.db.prepare('SELECT hash, workspace FROM label_files').all();
    const producer = async (ws) => (await s.http(`/label-file/${files.find((f) => f.workspace === ws).hash}`)).producer;
    assert.deepEqual([await producer(''), await producer('ACME')], ['DISTILLER Ltd', 'Acme DISTILLER']);
    await s.http(`/label-file/${'0'.repeat(64)}`, { expect: 404 });
});

test('the platform administrator runs workspaces and sees nothing inside them', async (t) => {
    const s = await start(t);
    const a = await second(s);
    assert.deepEqual((await a.go(a.boss, '/workspaces')).map((w) => [w.id, w.status]), [['', 'ACTIVE'], ['ACME', 'ACTIVE']]);
    assert.equal((await a.go(a.boss, '/me')).type, 'platform');
    for (const url of ['/lots', '/trace/GIN1', '/alerts', '/places', '/chain', '/accounts', '/bottling', '/outline']) await a.go(a.boss, url, undefined, 403);
    for (const url of ['/participants', '/batches', '/templates']) await a.go(a.boss, url, { id: 'X1' }, 403);
    for (const cookie of [a.owner, a.DUKA, s.cookies.OFFICER]) {
        await a.go(cookie, '/workspaces', undefined, 403);
        await a.go(cookie, '/workspaces', { id: 'MORE', name: 'More', adminName: 'M', adminUsername: 'more' }, 403);
        await a.go(cookie, '/workspaces/status', { id: 'ACME', status: 'SUSPENDED' }, 403);
    }
});

test('suspending a workspace stops its people and nobody else, and buyers can still check', async (t) => {
    const s = await start(t);
    await stocked(s);
    const a = await second(s);
    await a.go(a.DISTILLER, '/batches', gin(), 201);
    await a.go(a.boss, '/workspaces/status', { id: 'ACME', status: 'SUSPENDED' });
    for (const cookie of [a.owner, a.DISTILLER]) assert.match((await a.go(cookie, '/me', undefined, 403)).error, /suspended/);
    await a.go(a.DISTILLER, '/batches', gin('GIN2'), 403);
    await s.http('/check/ACME/GIN1/1');
    await s.http('/lots', { as: 'DUKA' });
    await a.go(a.boss, '/workspaces/status', { id: 'ACME', status: 'ACTIVE' });
    await a.go(a.owner, '/me');
    await a.go(a.boss, '/workspaces/status', { id: '', status: 'SUSPENDED' });
    await s.http('/lots', { as: 'DUKA', expect: 403 });
    await a.go(a.boss, '/workspaces/status', { id: 'NOPE', status: 'ACTIVE' }, 404);
    await a.go(a.boss, '/workspaces/status', { id: 'ACME', status: 'SETTING_UP' }, 400);
});

test('a workspace that could not be set up leaves its id free, and bad or taken ones are refused', async (t) => {
    let broken = false;
    const s = await start(t, { enrol: async () => { if (broken) throw Object.assign(new Error('no CA'), { status: 503 }); } });
    const go = browser(s);
    const boss = platform(s);
    broken = true;
    const body = { id: 'ACME', name: 'Acme', adminName: 'Ada', adminUsername: 'ada' };
    await go(boss, '/workspaces', body, 503);
    assert.equal(s.accounts.list().some((a) => a.username === 'ada'), false);
    broken = false;
    await go(boss, '/workspaces', body, 201);
    await go(boss, '/workspaces', { ...body, adminUsername: 'ada2' }, 409);
    await go(boss, '/workspaces', { ...body, id: 'OTHER' }, 409);
    for (const id of ['acme', '../X', 'A', 'A/B', '', 'X'.repeat(33), ['ACME']]) await go(boss, '/workspaces', { ...body, id, adminUsername: 'new' }, 400);
    await s.http('/participants', { as: 'OFFICER', expect: 400, body: { id: '../../X', kind: 'FARMER' } });
});

test('an overseer reads everything through the pages and changes nothing', async (t) => {
    const s = await start(t);
    await stocked(s);
    for (const url of ['/alerts', '/trace/GIN1', '/places', '/me']) await s.http(url, { as: 'overseer' });
    await s.http('/accounts', { as: 'overseer', expect: 403 });
    await s.http('/participants', { as: 'overseer', expect: 403, body: { id: 'X1' } });
    const state = JSON.stringify([...s.fake.state]);
    for (const url of ['/batches/GIN1/recall', '/participants/DUKA/status', '/templates', '/batches', '/batches/GIN1/activate', '/batches/GIN1/finish', '/lots/GIN1/dispatch', '/lots/GIN1/receive', '/lots/GIN1/steps']) {
        await s.http(url, { as: 'overseer', expect: 400, body: { ...gin('GIN9'), reason: 'x', status: 'SUSPENDED', serials: [1], to: 'DUKA', name: 'Drying' } });
    }
    assert.equal(JSON.stringify([...s.fake.state]), state);
});

test('a database from before workspaces keeps every row, as the original workspace', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-'));
    t.after(() => fs.rmSync(dir, { recursive: true }));
    const file = path.join(dir, 'old.db');
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE label_files (hash TEXT PRIMARY KEY, file BLOB NOT NULL);
        CREATE TABLE number_blocks (first INTEGER PRIMARY KEY, count INTEGER NOT NULL, batch_id TEXT NOT NULL, root TEXT NOT NULL);
        CREATE TABLE scans (id INTEGER PRIMARY KEY, at TEXT NOT NULL, batch_id TEXT NOT NULL, serial INTEGER NOT NULL, kind TEXT NOT NULL, outcome TEXT NOT NULL);
        CREATE TABLE reports (id INTEGER PRIMARY KEY, at TEXT NOT NULL, batch_id TEXT NOT NULL, serial INTEGER NOT NULL, place TEXT NOT NULL, note TEXT);
        INSERT INTO label_files VALUES ('h', x'00'); INSERT INTO number_blocks VALUES (100000000, 5, 'GIN1', 'r');
        INSERT INTO scans VALUES (1, 'now', 'GIN1', 1, 'SCAN', 'ok'); INSERT INTO reports VALUES (1, 'now', 'GIN1', 1, 'Here', NULL);`);
    old.close();
    for (let i = 0; i < 2; i += 1) {
        const db = labels.open(file);
        for (const table of ['label_files', 'number_blocks', 'scans', 'reports']) assert.deepEqual(db.prepare(`SELECT workspace FROM ${table}`).all().map((r) => r.workspace), ['']);
        assert.deepEqual({ ...labels.findNumber(db, 100000002) }, { workspace: '', batch: 'GIN1', serial: 3, root: 'r' });
        db.close();
    }
});
