'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const TraceContract = require('../lib/traceContract');
const FakeLedger = require('./fakeLedger');
const m = require('../lib/merkle');

// Everyone in one workspace. No name means the original one, whose certificates have no workspace.
const people = (workspace) => {
    const attrs = (more) => ({ ...more, ...(workspace && { 'trace.workspace': workspace }) });
    return {
        owner: { msp: 'Org1MSP', attrs: attrs({ 'trace.role': 'regulator' }) },
        overseer: { msp: 'Org1MSP', attrs: attrs({ 'trace.role': 'overseer' }) },
        buyer: { msp: 'Org1MSP', attrs: attrs({ 'trace.role': 'public' }) },
        as: (id) => ({ msp: 'Org2MSP', attrs: attrs({ 'trace.participant': id }) }),
        line: (id) => ({ msp: 'Org2MSP', attrs: attrs({ 'trace.participant': id, 'trace.role': 'line' }) }),
    };
};
const KINDS = { FARM: 'FARMER', MAKER: 'MANUFACTURER', MOVERS: 'DISTRIBUTOR', DUKA: 'RETAILER', RIVAL: 'FARMER', CHAPA: 'PRINTER' };
const secrets = ['ONE', 'TWO', 'THREE', 'FOUR'];
const tree = m.levels(secrets.map((s, i) => m.leafHash('JAM', i + 1, s)));
const batch = (id, extra) => JSON.stringify({ id, category: 'PRODUCE', unit: 'GRAM', quantity: 1000, product: id, origin: 'Nyeri', producedOn: '2026-12-01', ...extra });

// The same story with the same ids in any workspace: fruit is sold on, made into jam, and the jam goes to a shop.
async function story(l, w, fruit) {
    for (const [id, kind] of Object.entries(KINDS)) {
        await l.call(w.owner, 'registerParticipant', JSON.stringify({ id, kind, name: `${fruit} ${id}`, county: 'Nyeri', mspId: 'Org2MSP', ...(kind === 'PRINTER' && { publicKey: `age1${'q'.repeat(58)}` }) }));
    }
    for (const [who, id] of [['FARM', 'PL-F'], ['MAKER', 'PL-M']]) {
        await l.call(w.as(who), 'registerPlace', JSON.stringify({ id, type: 'FARM', area: 'Nyeri', fingerprint: 'c'.repeat(64) }));
    }
    await l.call(w.as('FARM'), 'createBatch', batch('FRUIT', { product: fruit, where: { place: 'PL-F' } }));
    const move = async (lot, from, to, quantity) => {
        const { id } = await l.call(w.as(from), 'dispatchLot', lot, to, quantity, '');
        return l.call(w.as(to), 'receiveLot', id, '', '');
    };
    await move('FRUIT', 'FARM', 'MAKER', 900);
    await l.call(w.as('MAKER'), 'createBatch', batch('SECRET-SAUCE', { quantity: 100, inputs: [{ lotId: 'FRUIT.1', quantity: 100 }] }));
    await l.call(w.as('MAKER'), 'createBatch', batch('JAM', {
        unit: 'BOTTLE', quantity: 4, unitVolumeMl: 1, merkleRoot: m.rootOf(tree), labelFile: 'a'.repeat(64), printer: 'CHAPA', where: { place: 'PL-M' }, inputs: [{ lotId: 'FRUIT.1', quantity: 800 }],
    }));
    await l.call(w.line('MAKER'), 'activateUnits', 'JAM', '[[1,4]]', '');
    await move('JAM', 'MAKER', 'MOVERS', 3);
    await move('JAM.1', 'MOVERS', 'DUKA', 2);
    await l.call(w.buyer, 'claimUnit', 'JAM', 1, 'ONE', JSON.stringify(m.proofFor(tree, 0)));
    await l.call(w.buyer, 'claimUnit', 'JAM', 1, 'ONE', JSON.stringify(m.proofFor(tree, 0)));
}
async function setup(...names) {
    const l = new FakeLedger(new TraceContract());
    for (const [name, fruit] of names) await story(l, people(name), fruit);
    return l;
}
// Everything each kind of person can read, as text.
async function readings(l, w) {
    const all = [];
    for (const who of [w.owner, w.overseer]) {
        for (const fn of ['listParticipants', 'listPlaces', 'listBatches', 'listDuplicateClaims', 'listTemplates']) all.push(await l.call(who, fn));
        for (const id of ['FRUIT', 'JAM']) all.push(await l.call(who, 'trace', id), await l.call(who, 'journey', id));
    }
    for (const id of ['FARM', 'MAKER', 'MOVERS', 'DUKA']) all.push(await l.call(w.as(id), 'myStock'), await l.call(w.as(id), 'myBatches'), await l.call(w.as(id), 'listParticipants'));
    all.push(await l.call(w.buyer, 'checkUnit', 'JAM', 1), await l.call(w.buyer, 'batchByLabelFile', 'a'.repeat(64)));
    return all;
}

test('workspaces with the same ids for everything never mix, the original one included', async () => {
    const fruits = [[null, 'Mango'], ['ACME', 'Guava'], ['ACME-2', 'Papaya']];
    const l = await setup(...fruits);
    for (const [name, fruit] of fruits) {
        const seen = await readings(l, people(name));
        const text = JSON.stringify(seen);
        assert.ok(text.includes(fruit));
        for (const [, other] of fruits) if (other !== fruit) assert.equal(text.includes(other), false, `${name} saw ${other}`);
        assert.deepEqual([seen[0].length, seen[1].length, seen[2].length, seen[3].length], [6, 2, 3, 1]);
    }
});

test('nothing done in one workspace changes another', async () => {
    const l = await setup([null, 'Mango'], ['ACME', 'Guava']);
    const before = JSON.stringify(await readings(l, people(null)));
    const w = people('ACME');
    await l.call(w.owner, 'recallBatch', 'FRUIT', 'Bad');
    await l.call(w.owner, 'setParticipantStatus', 'DUKA', 'SUSPENDED', 'Late');
    await l.call(w.owner, 'setTemplateStatus', 'PRODUCE', 'RETIRED');
    await l.call(w.as('FARM'), 'closePlace', 'PL-F');
    assert.equal(JSON.stringify(await readings(l, people(null))), before);
    assert.equal((await l.call(w.buyer, 'checkUnit', 'JAM', 1)).recalledBy.length, 1);
    assert.equal((await l.call(people(null).buyer, 'checkUnit', 'JAM', 1)).recalledBy.length, 0);
});

test('a workspace name that could reach into another is refused', async () => {
    const l = await setup(['ACME', 'Guava']);
    for (const name of ['acme', 'ACME/batch', 'A', '../X', 'ACME\u0000']) await assert.rejects(l.call(people(name).owner, 'listBatches'), /Workspace must be/);
    assert.deepEqual(await l.call(people('EMPTY').owner, 'listBatches'), []);
});

test('a business sees only what it made or held, and one it did not looks the same as one that does not exist', async () => {
    const w = people('ACME');
    const l = await setup(['ACME', 'Guava']);
    const sees = async (id, name) => (await l.call(w.as(id), 'trace', name)).lots.map((x) => [x.id, x.holder, x.status, x.trail.length]);
    assert.deepEqual(await sees('MAKER', 'JAM'), [['JAM', 'MAKER', 'HELD', 1], ['JAM.1', 'MOVERS', 'HELD', 3], ['JAM.1.1', 'DUKA', 'HELD', 5]]);
    assert.deepEqual(await sees('DUKA', 'JAM'), [['JAM.1.1', 'DUKA', 'HELD', 5]]);
    // Movers still hold one bottle and handed two on. They see the handover, and no further.
    assert.deepEqual(await sees('MOVERS', 'JAM'), [['JAM.1', 'MOVERS', 'HELD', 3], ['JAM.1.1', null, 'PASSED_ON', 5]]);
    const missing = async (id, name) => l.call(w.as(id), 'trace', name).then(() => 'seen', (e) => e.message.replace(name, '?'));
    const none = await missing('RIVAL', 'NO-SUCH');
    assert.match(none, /You have not made or held/);
    for (const [id, name] of [['RIVAL', 'FRUIT'], ['RIVAL', 'JAM'], ['DUKA', 'FRUIT'], ['FARM', 'JAM'], ['DUKA', 'SECRET-SAUCE']]) assert.equal(await missing(id, name), none);
    await assert.rejects(l.call(w.as('RIVAL'), 'journey', 'JAM'), /You have not made or held/);
    for (const fn of ['listBatches', 'listDuplicateClaims']) await assert.rejects(l.call(w.as('MAKER'), fn), /owner or an overseer/);
    assert.deepEqual((await l.call(w.as('FARM'), 'listPlaces')).map((p) => p.id), ['PL-F']);
    assert.deepEqual([await l.call(w.as('RIVAL'), 'myStock'), await l.call(w.as('RIVAL'), 'myBatches')], [[], []]);
});

test('a shop sees the history behind its jam, but not what else was made from the fruit', async () => {
    const w = people('ACME');
    const l = await setup(['ACME', 'Guava']);
    const { visits, places } = await l.call(w.as('DUKA'), 'journey', 'JAM');
    assert.deepEqual(visits.map((x) => [x.batch.id, x.usedIn, x.lots.map((lot) => lot.trail.map((s) => s.action).join(' '))]), [
        ['JAM', null, ['PRODUCED DISPATCHED RECEIVED DISPATCHED RECEIVED']], ['FRUIT', 'JAM', ['PRODUCED DISPATCHED RECEIVED USED']]]);
    assert.deepEqual(places.map((p) => p.id), ['PL-F', 'PL-M']);
    assert.equal(JSON.stringify(visits).includes('SECRET-SAUCE'), false);
    const traced = await l.call(w.as('DUKA'), 'trace', 'JAM');
    assert.deepEqual(Object.keys(traced.ancestors[0]).sort(), ['id', 'producer', 'product', 'status', 'unit']);
});

test('a buyer of the rest of a lot does not learn what the seller made from the first part', async () => {
    const w = people('ACME');
    const l = await setup(['ACME', 'Guava']);
    await l.call(w.as('FARM'), 'createBatch', batch('FARM-BLEND', { quantity: 10, inputs: [{ lotId: 'FRUIT', quantity: 10 }] }));
    const { id } = await l.call(w.as('FARM'), 'dispatchLot', 'FRUIT', 'DUKA', 90, '');
    const seen = async (who) => JSON.stringify([await l.call(w.as(who), 'trace', 'FRUIT'), await l.call(w.as(who), 'journey', 'FRUIT'), await l.call(w.as(who), 'myStock')]);
    assert.equal((await seen('DUKA')).includes('FARM-BLEND'), false);
    await l.call(w.as('DUKA'), 'receiveLot', id, '', '');
    assert.equal((await seen('DUKA')).includes('FARM-BLEND'), false);
    assert.equal((await seen('FARM')).includes('FARM-BLEND'), true);
});

test('an overseer reads what the owner reads and writes nothing', async () => {
    const w = people('ACME');
    const l = await setup(['ACME', 'Guava']);
    for (const [fn, ...args] of [['listParticipants'], ['listPlaces'], ['listBatches'], ['listDuplicateClaims'], ['trace', 'JAM'], ['journey', 'JAM']]) {
        assert.deepEqual(await l.call(w.overseer, fn, ...args), await l.call(w.owner, fn, ...args));
    }
    const state = JSON.stringify([...l.state]);
    const reads = ['listParticipants', 'listPlaces', 'listTemplates', 'myStock', 'myBatches', 'listBatches', 'trace', 'journey', 'batchByLabelFile', 'checkUnit', 'listDuplicateClaims'];
    // Taken from the contract itself, so a function added later is covered too.
    const own = Object.getOwnPropertyNames(TraceContract.prototype).filter((n) => n !== 'constructor' && !n.startsWith('_') && !reads.includes(n));
    assert.equal(own.length, 17);
    for (const fn of own) await assert.rejects(l.call(w.overseer, fn, 'JAM', '{}', '{}', '[]', ''), /Only the|not linked/, fn);
    assert.equal(JSON.stringify([...l.state]), state);
    // The role counts only from the MSP that issues it.
    await assert.rejects(l.call({ ...w.overseer, msp: 'Org2MSP' }, 'listBatches'), /owner or an overseer/);
});

test('only owners see licences, and a business can have none', async () => {
    const w = people('ACME');
    const l = await setup(['ACME', 'Guava']);
    await l.call(w.owner, 'registerParticipant', JSON.stringify({ id: 'PAPER', kind: 'FARMER', name: 'P', county: 'X', mspId: 'Org2MSP', licence: 'L-9', licenceExpires: '2026-12-01' }));
    assert.equal(JSON.stringify(await l.call(w.as('FARM'), 'listParticipants')).includes('L-9'), false);
    assert.equal(JSON.stringify(await l.call(w.owner, 'listParticipants')).includes('L-9'), true);
    await assert.rejects(l.call(w.as('PAPER'), 'createBatch', batch('X1')), /licence has expired/);
    await l.call(w.as('RIVAL'), 'createBatch', batch('X1'));
});
