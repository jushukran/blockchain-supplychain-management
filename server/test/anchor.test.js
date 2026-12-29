'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createAnchors } = require('../anchor');
const { envelopes, readBlock } = require('../blocks');
const { createTimestamps } = require('../timestamps');
const { checkProof, sha256 } = require('../../scripts/check-proof');
const { envelope, rawBlock } = require('./rawBlocks');
const { start } = require('./setup');

const SECRET = '206488731949116952';
const user = (workspace = '') => ({ workspace, type: 'regulator' });

// A ledger of raw blocks that a test can rewrite.
function fakeLedger(contents) {
    const raw = [];
    const add = (entries, codes = entries.map(() => 0)) => raw.push(rawBlock(entries, codes, undefined, raw.length, raw.length ? Buffer.from(readBlock(raw.at(-1)).hash, 'hex') : Buffer.alloc(0)));
    contents.forEach((entries) => add(entries));
    return {
        raw, add,
        publicUser: () => user(),
        chainInfo: async () => ({ height: raw.length, hash: readBlock(raw.at(-1)).hash }),
        block: async (_, n) => readBlock(raw[n]),
        envelopes: async (_, n) => envelopes(raw[n]),
    };
}
const story = (quantity = '5') => [
    [envelope(['createBatch', '{"id":"GIN1"}']), envelope(['createBatch', '{"id":"GIN1"}'], 'ACME')],
    [envelope(['dispatchLot', 'GIN1', 'DUKA', quantity]), envelope(['createBatch', '{"id":"GIN10"}']), envelope(['registerParticipant', '{"id":"GIN1","licence":"PRIVATE"}'])],
    [envelope(['receiveLot', 'GIN1.1', '']), envelope(['claimUnit', 'GIN1', '2', SECRET, '[]'])],
];

// Stands in for the timestamp servers and the Bitcoin explorers.
function outside() {
    const world = { down: new Set(), garbage: false, mined: false, wrongRoot: false, disagree: false, asked: [] };
    const headers = new Map();
    const varbytes = (b) => Buffer.concat([Buffer.from([b.length]), b]);
    const pending = (url) => Buffer.concat([Buffer.from('0083dfe30d2ef90c8e', 'hex'), varbytes(varbytes(Buffer.from(url)))]);
    const answer = (body, status = 200) => new Response(body, { status });
    world.fetch = async (address, options = {}) => {
        const url = new URL(address);
        world.asked.push(address);
        if (world.down.has(url.host)) throw new Error(`${url.host} is down`);
        if (url.pathname === '/digest') {
            if (world.garbage) return answer('<html>Welcome</html>');
            const home = url.host.startsWith('a.') ? 'https://alice.btc.calendar.opentimestamps.org' : url.host.startsWith('b.') ? 'https://bob.btc.calendar.opentimestamps.org' : url.origin;
            assert.equal(options.body.length, 32);
            return answer(Buffer.concat([Buffer.from([0xf0]), varbytes(Buffer.from(url.host)), Buffer.from([8]), pending(world.evil ?? home)]));
        }
        if (url.pathname.startsWith('/timestamp/')) {
            if (!world.mined) return answer('Pending', 404);
            const message = Buffer.from(url.pathname.split('/').at(-1), 'hex');
            const root = sha256(message);
            const header = Buffer.alloc(80);
            (world.wrongRoot ? sha256('other') : root).copy(header, 36);
            header.writeUInt32LE(1800000000, 68);
            const id = Buffer.from(sha256(sha256(header))).reverse().toString('hex');
            headers.set(id, header);
            const height = 996 + [...headers.keys()].indexOf(id);
            return answer(Buffer.concat([Buffer.from([8, 0]), Buffer.from('0588960d73d71901', 'hex'), varbytes(Buffer.from([0x80 | (height % 128), height >> 7]))]));
        }
        if (url.pathname.includes('/block-height/')) return answer(world.disagree && url.host === 'mempool.space' ? 'f'.repeat(64) : [...headers.keys()][url.pathname.split('/').at(-1) - 996]);
        return answer((headers.get(url.pathname.split('/').at(-2)) ?? Buffer.alloc(80)).toString('hex'));
    };
    return world;
}

function setUp(t, contents = story()) {
    t.mock.method(console, 'error', () => {});
    t.mock.method(console, 'log', () => {});
    const world = outside();
    const ledger = fakeLedger(contents);
    const db = new DatabaseSync(':memory:');
    const clock = { now: new Date('2026-12-29T09:00:00Z') };
    const make = () => createAnchors({ db, ledger, timestamps: createTimestamps({ fetch: world.fetch, zeros: 0 }), now: () => clock.now });
    return { world, ledger, db, clock, make, anchors: make(), later: (hours) => { clock.now = new Date(clock.now.getTime() + hours * 3600000); }, check: (proof) => checkProof(proof, { fetch: world.fetch, zeros: 0 }) };
}

test('a fingerprint is made once a day in Nairobi, waits for Bitcoin, and then proves a batch', async (t) => {
    const s = setUp(t);
    await s.anchors.run();
    await s.anchors.run();
    assert.deepEqual(s.anchors.published().days.map((d) => [d.day, d.height, d.bitcoinBlock]), [['2026-12-29', 3, null]]);
    assert.equal((await s.check(await s.anchors.proof(user(), 'GIN1'))).statements[0].bitcoin, null);
    s.world.mined = true;
    await s.anchors.run();
    assert.equal(s.anchors.published().days[0].bitcoinBlock, 996);
    assert.equal(s.anchors.problem(), null);

    // 21:30 UTC is already the next day in Nairobi.
    s.ledger.add([envelope(['recallBatch', 'GIN1', 'Bad seal'])], [11]);
    assert.equal((await s.anchors.proof(user(), 'GIN1')).waiting, 1);
    s.clock.now = new Date('2026-12-29T21:30:00Z');
    await s.anchors.run();
    const proof = await s.anchors.proof(user(), 'GIN1');
    const { entries, statements } = await s.check(proof);
    assert.deepEqual(entries.map((e) => [e.action, e.subject, e.block, e.accepted]),
        [['createBatch', 'GIN1', 0, true], ['dispatchLot', 'GIN1', 1, true], ['receiveLot', 'GIN1.1', 2, true], ['recallBatch', 'GIN1', 3, false]]);
    assert.deepEqual(statements.map((x) => x.says.day), ['2026-12-29', '2026-12-30']);
    assert.equal(statements[1].says['previous statement'], statements[0].hash);
    assert.deepEqual([proof.leftOut, proof.waiting], [1, 0]);

    // A quiet day still gets one, so a gap always means the server was off.
    s.later(24);
    await s.anchors.run();
    assert.equal(s.anchors.published().days.length, 3);
    assert.match(s.anchors.file('2026-12-31').statement, /new entries: 0\n.*\nentries root: none/);
});

test('a proof holds no scratch code, no licence and nothing about other batches or workspaces', async (t) => {
    const s = setUp(t);
    await s.anchors.run();
    const proof = await s.anchors.proof(user(), 'GIN1');
    const inside = proof.entries.map((e) => Buffer.from(e.envelope, 'base64').toString('latin1')).join() + JSON.stringify(proof);
    assert.equal(new RegExp(`${SECRET}|PRIVATE|GIN10|ACME`).test(inside), false);
    assert.equal((await s.anchors.proof(user('ACME'), 'GIN1')).entries.length, 1);
    assert.equal((await s.anchors.proof(user('OTHER'), 'GIN1')).entries.length, 0);
});

test('a changed proof is refused', async (t) => {
    const s = setUp(t);
    s.world.mined = true;
    await s.anchors.run();
    const good = await s.anchors.proof(user(), 'GIN1');
    const refuse = async (change, message) => {
        const bad = structuredClone(good);
        change(bad);
        await assert.rejects(s.check(bad), message);
    };
    await s.check(good);
    await refuse((p) => { p.entries[1].envelope = Buffer.from(envelope(['dispatchLot', 'GIN1', 'DUKA', '6'])).toString('base64'); }, /was changed/);
    await refuse((p) => { p.entries[1].code = 11; }, /was changed/);
    await refuse((p) => { p.entries[1].block = 0; }, /was changed/);
    await refuse((p) => { p.batch = 'GIN2'; }, /is about GIN1, not GIN2/);
    await refuse((p) => { p.statements[0].text = p.statements[0].text.replace('12-29', '12-28'); }, /different statement/);
    await refuse((p) => { p.entries = []; }, /no entries/);
    await refuse((p) => { p.statements[0].timestamp = p.statements[0].timestamp.slice(0, -8); }, /cut short|after its end/);
    // The real rule on how much work a Bitcoin block takes, which these made-up blocks don't meet.
    await assert.rejects(checkProof(good, { fetch: s.world.fetch }), /false Bitcoin block/);
});

test('any change to old history is caught, and nothing more is published', async (t) => {
    const changes = {
        'an entry changed and the chain rebuilt around it': (raw) => { const other = fakeLedger(story('6')).raw; raw.splice(0, raw.length, ...other); },
        'an accepted entry marked as rejected': (raw) => { raw[1] = rawBlock(envelopes(raw[1]), [11, 0, 0], undefined, 1, Buffer.from(readBlock(raw[0]).hash, 'hex')); },
        'the last block dropped': (raw) => { raw.pop(); },
        'one block changed on its own': (raw) => { raw[1] = rawBlock([envelope(['createBatch', '{"id":"X1"}'])], [0], undefined, 1, Buffer.from(readBlock(raw[0]).hash, 'hex')); },
    };
    for (const [name, change] of Object.entries(changes)) {
        const s = setUp(t);
        await s.anchors.run();
        change(s.ledger.raw);
        s.later(24);
        await s.anchors.run();
        assert.equal(s.anchors.published().broken, true, name);
        assert.equal(s.anchors.published().days.length, 1, name);
        assert.match(s.anchors.problem(), /no longer matches|shorter|neighbours/, name);
        // A restart on the same day notices too.
        s.later(-24);
        const again = s.make();
        await again.run();
        assert.equal(again.published().broken, true, name);
    }
    const s = setUp(t);
    await s.anchors.run();
    s.db.exec("UPDATE anchors SET statement = replace(statement, 'total: 3', 'total: 2')");
    s.later(24);
    await s.anchors.run();
    assert.equal(s.anchors.published().broken, true, 'a stored statement edited');
});

test('servers that fail are survived, reported and tried again', async (t) => {
    const s = setUp(t);
    s.world.down = new Set(['a.pool.opentimestamps.org', 'b.pool.opentimestamps.org']);
    await s.anchors.run();
    assert.equal(s.anchors.published().days.length, 0);
    assert.match(s.anchors.problem(), /Only 1 of 3/);
    s.world.down.delete('b.pool.opentimestamps.org');
    s.world.garbage = true;
    await s.anchors.run();
    assert.match(s.anchors.problem(), /Only 0 of 3/);
    s.world.garbage = false;
    await s.anchors.run();
    assert.deepEqual([s.anchors.published().days.length, s.anchors.problem()], [1, null]);

    s.world.mined = true;
    s.world.wrongRoot = true;
    await s.anchors.run();
    assert.match(s.anchors.problem(), /does not hold this fingerprint/);
    s.world.wrongRoot = false;
    s.world.disagree = true;
    await s.anchors.run();
    assert.match(s.anchors.problem(), /false Bitcoin block|disagree/);
    assert.equal(s.anchors.published().days[0].bitcoinBlock, null);
    s.world.mined = false;
    await s.anchors.run();
    assert.equal(s.anchors.problem(), null);
    s.later(37);
    assert.match(s.anchors.problem(), /36 hours/);
});

test('a false reply cannot send this server to another address', async (t) => {
    const s = setUp(t);
    s.world.evil = 'http://169.254.169.254';
    await s.anchors.run();
    assert.equal(s.world.asked.some((u) => u.includes('169.254')), false);
});

test('only an owner or overseer downloads a batch proof, and anyone sees the fingerprints', async (t) => {
    const s = setUp(t);
    await s.anchors.run();
    const app = await start(t, { anchors: s.anchors });
    assert.equal((await app.http('/batches/gin1/proof', { as: 'OFFICER' })).entries.length, 3);
    assert.equal((await app.http('/batches/GIN1/proof', { as: 'overseer' })).entries.length, 3);
    await app.http('/batches/GIN1/proof', { as: 'DISTILLER', expect: 403 });
    await app.http('/batches/GIN1/proof', { as: 'LINE', expect: 403 });
    await app.http('/batches/GIN1/proof', { expect: 401 });
    await app.http('/batches/NOPE1/proof', { as: 'OFFICER', expect: 404 });
    const { days, broken, on } = await app.http('/fingerprints');
    assert.deepEqual([days.length, broken, on], [1, false, true]);
    assert.match(Buffer.from(await app.http('/fingerprints/2026-12-29/statement')).toString(), /^Trace ledger fingerprint/);
    assert.equal(Buffer.from(await app.http('/fingerprints/2026-12-29/timestamp')).subarray(1, 15).toString(), 'OpenTimestamps');
    await app.http('/fingerprints/2026-12-28/statement', { expect: 404 });
    await app.http('/fingerprints/2026-12-29/other', { expect: 404 });
    await app.http('/workspaces/fingerprint', { as: 'OFFICER', expect: 403 });
});
