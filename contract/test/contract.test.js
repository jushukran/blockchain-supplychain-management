'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const TraceContract = require('../lib/traceContract');
const FakeLedger = require('./fakeLedger');
const m = require('../lib/merkle');

const REG = { msp: 'Org1MSP', attrs: { 'trace.role': 'regulator' } };
const as = (id, msp = 'Org2MSP') => ({ msp, attrs: { 'trace.participant': id } });
const line = (id, msp = 'Org2MSP') => ({ msp, attrs: { 'trace.participant': id, 'trace.role': 'line' } });
const PUBLIC = { msp: 'Org1MSP' };

const people = [
    ['WANJIKU', 'FARMER'], ['KIAMBU-COOP', 'COOPERATIVE'], ['MILLER', 'PROCESSOR'], ['DISTILLER', 'MANUFACTURER'],
    ['MOVERS', 'DISTRIBUTOR'], ['DUKA', 'RETAILER'], ['BAR', 'RETAILER'], ['CHAPA', 'PRINTER'],
];
const KEY = `age1${'q'.repeat(58)}`;

async function setup() {
    const l = new FakeLedger(new TraceContract());
    for (const [id, kind] of people) {
        await l.call(REG, 'registerParticipant', JSON.stringify({
            id, kind, name: id, county: 'Kiambu', mspId: 'Org2MSP', licence: 'L-1', licenceExpires: '2027-06-30', ...(kind === 'PRINTER' && { publicKey: KEY }),
        }));
    }
    return l;
}

const produce = (id, extra = {}) => JSON.stringify({
    id, category: 'PRODUCE', unit: 'GRAM', quantity: 100000, product: 'Coffee cherry', origin: 'Kiambu',
    producedOn: '2026-12-01', ...extra,
});
const secrets = (n) => Array.from({ length: n }, (_, i) => `SECRET${i + 1}`);
const treeFor = (id, n) => m.levels(secrets(n).map((s, i) => m.leafHash(id, i + 1, s)));
const bottled = (id, n = 100, extra = {}) => JSON.stringify({
    id, category: 'ALCOHOL', unit: 'BOTTLE', quantity: n, unitVolumeMl: 750, abv: 4000, product: 'Gin', origin: 'Nairobi',
    producedOn: '2026-12-01', merkleRoot: m.rootOf(treeFor(id, n)), printer: 'CHAPA', labelFile: 'a'.repeat(64), ...extra,
});
const spirit = (id, ml, extra = {}) => JSON.stringify({
    id, category: 'ALCOHOL', unit: 'MILLILITRE', quantity: ml, abv: 9600, product: 'Neutral spirit', origin: 'Mumias',
    producedOn: '2026-11-01', ...extra,
});
const claim = (l, id, n, serial, secret) => l.call(PUBLIC, 'claimUnit', id, serial, secret,
    JSON.stringify(m.proofFor(treeFor(id, n), serial - 1)));
// Most tests are about what happens after bottling, so they start from a fully scanned batch.
async function bottle(l, json) {
    const { id, quantity } = JSON.parse(json);
    await l.call(as('DISTILLER'), 'createBatch', json);
    await l.call(line('DISTILLER'), 'activateUnits', id, JSON.stringify([[1, quantity]]));
}
const activate = (l, ...rs) => l.call(line('DISTILLER'), 'activateUnits', 'GIN1', JSON.stringify(rs));
async function move(l, lot, from, to, q) {
    const sent = await l.call(as(from), 'dispatchLot', lot, to, q);
    return l.call(as(to), 'receiveLot', sent.id, '');
}

test('only the regulator registers, and only with its role attribute', async () => {
    const l = await setup();
    const p = JSON.stringify({ id: 'X1' });
    await assert.rejects(l.call(PUBLIC, 'registerParticipant', p), /Only the regulator/);
    await assert.rejects(l.call({ msp: 'Org2MSP', attrs: { 'trace.role': 'regulator' } }, 'registerParticipant', p), /Only the regulator/);
    await assert.rejects(l.call(as('DISTILLER'), 'setParticipantStatus', 'DUKA', 'SUSPENDED', 'x'), /Only the regulator/);
});

test('another organisation cannot impersonate a participant', async () => {
    const l = await setup();
    await assert.rejects(l.call(as('DISTILLER', 'Org1MSP'), 'createBatch', bottled('GIN1')), /not registered under Org1MSP/);
    await assert.rejects(l.call({ msp: 'Org2MSP' }, 'createBatch', bottled('GIN1')), /not linked/);
});

test('alcohol needs a manufacturer and a label root', async () => {
    const l = await setup();
    await assert.rejects(l.call(as('WANJIKU'), 'createBatch', bottled('GIN1')), /licensed manufacturer/);
    await assert.rejects(l.call(as('DUKA'), 'createBatch', produce('P1')), /retailer can't/);
    await assert.rejects(l.call(as('DISTILLER'), 'createBatch', bottled('GIN1', 10, { merkleRoot: 'abc' })), /Merkle root/);
});

test('suspended and expired participants are blocked', async () => {
    const l = await setup();
    await bottle(l, bottled('GIN1'));
    await l.call(REG, 'setParticipantStatus', 'MOVERS', 'SUSPENDED', 'Selling fakes');
    await assert.rejects(l.call(as('DISTILLER'), 'dispatchLot', 'GIN1', 'MOVERS', 5), /suspended/);
    await l.call(REG, 'renewLicence', 'DISTILLER', 'L-2', '2026-12-26');
    await assert.rejects(l.call(as('DISTILLER'), 'dispatchLot', 'GIN1', 'DUKA', 5), /expired/);
    await l.call(REG, 'renewLicence', 'DISTILLER', 'L-2', '2026-12-27');
    await l.call(as('DISTILLER'), 'dispatchLot', 'GIN1', 'DUKA', 5);
});

test('custody changes only when the receiver confirms', async () => {
    const l = await setup();
    await bottle(l, bottled('GIN1'));
    await assert.rejects(l.call(as('DUKA'), 'dispatchLot', 'GIN1', 'BAR', 5), /not held by DUKA/);
    const sent = await l.call(as('DISTILLER'), 'dispatchLot', 'GIN1', 'MOVERS', 100);
    assert.equal(sent.holder, 'DISTILLER');
    await assert.rejects(l.call(as('DUKA'), 'receiveLot', 'GIN1', ''), /not on its way/);
    await assert.rejects(l.call(as('DISTILLER'), 'dispatchLot', 'GIN1', 'DUKA', 1), /in transit/);
    const got = await l.call(as('MOVERS'), 'receiveLot', 'GIN1', '');
    assert.equal(got.holder, 'MOVERS');
    await assert.rejects(l.call(as('MOVERS'), 'receiveLot', 'GIN1', ''), /not on its way/);
    assert.deepEqual((await l.call(PUBLIC, 'listLots', 'DISTILLER')), []);
    assert.equal((await l.call(PUBLIC, 'listLots', 'MOVERS')).length, 1);
});

test('reject returns goods, and cancel frees goods sent to a suspended receiver', async () => {
    const l = await setup();
    await bottle(l, bottled('GIN1'));
    await l.call(as('DISTILLER'), 'dispatchLot', 'GIN1', 'DUKA', 100);
    assert.equal((await l.call(as('DUKA'), 'rejectLot', 'GIN1', 'Seals broken')).holder, 'DISTILLER');
    await l.call(as('DISTILLER'), 'dispatchLot', 'GIN1', 'DUKA', 100);
    await l.call(REG, 'setParticipantStatus', 'DUKA', 'SUSPENDED', 'x');
    await assert.rejects(l.call(as('MOVERS'), 'cancelDispatch', 'GIN1', 'x'), /not on its way from MOVERS/);
    const back = await l.call(as('DISTILLER'), 'cancelDispatch', 'GIN1', 'Suspended');
    assert.deepEqual([back.holder, back.status, back.recipient], ['DISTILLER', 'HELD', null]);
    assert.deepEqual(await l.call(PUBLIC, 'listLots', 'DUKA'), []);
});

test('splits cover every bottle exactly once', async () => {
    const l = await setup();
    await bottle(l, bottled('GIN1'));
    await move(l, 'GIN1', 'DISTILLER', 'MOVERS', 60);
    await move(l, 'GIN1.1', 'MOVERS', 'DUKA', 10);
    await move(l, 'GIN1.1', 'MOVERS', 'BAR', 20);
    const { lots } = await l.call(PUBLIC, 'trace', 'GIN1');
    const covered = lots.flatMap((x) => {
        assert.equal(x.to - x.from + 1, x.quantity);
        return Array.from({ length: x.quantity }, (_, i) => x.from + i);
    }).sort((a, b) => a - b);
    assert.deepEqual(covered, Array.from({ length: 100 }, (_, i) => i + 1));
    const where = async (n) => (await l.call(PUBLIC, 'checkUnit', 'GIN1', n)).holder.id;
    assert.deepEqual([await where(1), await where(10), await where(11), await where(30), await where(31), await where(61)],
        ['DUKA', 'DUKA', 'BAR', 'BAR', 'MOVERS', 'DISTILLER']);
    await assert.rejects(l.call(as('MOVERS'), 'dispatchLot', 'GIN1.1', 'DUKA', 31), /only 30 left/);
});

test('a batch named like a split cannot overwrite it', async () => {
    const l = await setup();
    await bottle(l, bottled('GIN1'));
    await assert.rejects(l.call(as('DISTILLER'), 'createBatch', bottled('GIN1')), /already exists/);
    await assert.rejects(l.call(as('DISTILLER'), 'createBatch', bottled('GIN1.1')), /Batch id must be/);
});

test('produce cannot grow between input and output', async () => {
    const l = await setup();
    await l.call(as('WANJIKU'), 'createBatch', produce('CHERRY'));
    await move(l, 'CHERRY', 'WANJIKU', 'MILLER', 80000);
    const beans = (q, inputs) => produce('BEANS', { quantity: q, inputs });
    const input = { lotId: 'CHERRY.1', quantity: 80000 };
    await assert.rejects(l.call(as('MILLER'), 'createBatch', beans(80001, [input])), /larger than its ingredients/);
    await assert.rejects(l.call(as('MILLER'), 'createBatch', beans(90000, [input, input])), /listed twice/);
    await assert.rejects(l.call(as('MILLER'), 'createBatch', beans(1, [{ lotId: 'CHERRY', quantity: 1 }])), /not held by MILLER/);
    await l.call(as('MILLER'), 'createBatch', beans(16000, [input]));
    await assert.rejects(l.call(as('MILLER'), 'dispatchLot', 'CHERRY.1', 'DUKA', 1), /consumed/);
});

test('alcohol is balanced on pure alcohol, at the exact limit', async () => {
    const l = await setup();
    await l.call(as('DISTILLER'), 'createBatch', spirit('SPIRIT', 12500));
    // 12,500 ml at 96% is 12,000 ml of pure alcohol; a 750 ml bottle at 40% holds 300 ml, so 40 bottles is the limit.
    const inputs = [{ lotId: 'SPIRIT', quantity: 12500 }];
    await assert.rejects(l.call(as('DISTILLER'), 'createBatch', bottled('GIN1', 41, { inputs })), /more pure alcohol/);
    await bottle(l, bottled('GIN1', 40, { inputs }));
});

test('recalling an ingredient reaches the finished bottles', async () => {
    const l = await setup();
    await l.call(as('DISTILLER'), 'createBatch', spirit('SPIRIT', 100000));
    await bottle(l, bottled('GIN1', 40, { inputs: [{ lotId: 'SPIRIT', quantity: 50000 }] }));
    await assert.rejects(l.call(as('DUKA'), 'recallBatch', 'SPIRIT', 'x'), /Only the producer or the regulator/);
    await l.call(REG, 'recallBatch', 'SPIRIT', 'Methanol found');
    assert.deepEqual((await l.call(PUBLIC, 'checkUnit', 'GIN1', 1)).recalledBy.map((r) => [r.id, r.reason]), [['SPIRIT', 'Methanol found']]);
    await assert.rejects(l.call(as('DISTILLER'), 'dispatchLot', 'GIN1', 'DUKA', 5), /recall of SPIRIT/);
    await assert.rejects(l.call(as('DISTILLER'), 'createBatch', bottled('GIN2', 5, { inputs: [{ lotId: 'SPIRIT', quantity: 50000 }] })), /recall of SPIRIT/);
});

test('a bottle can be opened as genuine once', async () => {
    const l = await setup();
    await bottle(l, bottled('GIN1'));
    await assert.rejects(claim(l, 'GIN1', 100, 7, 'SECRET8'), /CODE_MISMATCH/);
    assert.equal((await l.call(PUBLIC, 'checkUnit', 'GIN1', 7)).claim, null);
    assert.equal((await claim(l, 'GIN1', 100, 7, 'SECRET7')).first, true);
    const again = await claim(l, 'GIN1', 100, 7, 'SECRET7');
    assert.equal(again.first, false);
    assert.equal(l.lastEvents[0].name, 'DuplicateClaim');
    assert.equal((await claim(l, 'GIN1', 100, 8, 'SECRET8')).first, true);
    assert.deepEqual((await l.call(REG, 'listDuplicateClaims')).map((d) => [d.batchId, d.serial]), [['GIN1', 7]]);
    await assert.rejects(l.call(PUBLIC, 'checkUnit', 'GIN1', 101), /only 100 bottles/);
});

test('onSale is true only for goods a retailer has received', async () => {
    const l = await setup();
    await bottle(l, bottled('GIN1'));
    const onSale = async () => (await l.call(PUBLIC, 'checkUnit', 'GIN1', 1)).onSale;
    assert.equal(await onSale(), false);
    await l.call(as('DISTILLER'), 'dispatchLot', 'GIN1', 'DUKA', 10);
    assert.equal(await onSale(), false);
    await l.call(as('DUKA'), 'receiveLot', 'GIN1.1', '');
    assert.equal(await onSale(), true);
});

test('labels are dead until the line scans them', async () => {
    const l = await setup();
    await l.call(as('DISTILLER'), 'createBatch', bottled('GIN1'));
    assert.equal((await l.call(PUBLIC, 'checkUnit', 'GIN1', 7)).activated, false);
    await assert.rejects(claim(l, 'GIN1', 100, 7, 'SECRET7'), /LABEL_INACTIVE/);
    await assert.rejects(l.call(as('DISTILLER'), 'dispatchLot', 'GIN1', 'DUKA', 1), /Only 0 bottles/);
    await activate(l, [7, 7]);
    assert.equal((await l.call(PUBLIC, 'checkUnit', 'GIN1', 7)).activated, true);
    await assert.rejects(claim(l, 'GIN1', 100, 8, 'SECRET8'), /LABEL_INACTIVE/);
    assert.equal((await claim(l, 'GIN1', 100, 7, 'SECRET7')).first, true);
});

test('the office cannot activate, and the line cannot do anything else', async () => {
    const l = await setup();
    await l.call(as('DISTILLER'), 'createBatch', bottled('GIN1'));
    const all = JSON.stringify([[1, 100]]);
    await assert.rejects(l.call(as('DISTILLER'), 'activateUnits', 'GIN1', all), /Only the bottling line/);
    await assert.rejects(l.call(as('DISTILLER'), 'finishBottling', 'GIN1'), /Only the bottling line/);
    await assert.rejects(l.call(REG, 'activateUnits', 'GIN1', all), /not linked/);
    await assert.rejects(l.call(line('MILLER'), 'activateUnits', 'GIN1', all), /not made by MILLER/);
    await assert.rejects(l.call(line('DISTILLER', 'Org1MSP'), 'activateUnits', 'GIN1', all), /not registered under Org1MSP/);
    await assert.rejects(l.call(line('DISTILLER'), 'createBatch', bottled('GIN2')), /line login can't/);
    await activate(l, [1, 100]);
    await assert.rejects(l.call(line('DISTILLER'), 'dispatchLot', 'GIN1', 'DUKA', 5), /line login can't/);
    await assert.rejects(l.call(line('DISTILLER'), 'recallBatch', 'GIN1', 'x'), /line login can't/);
});

test('only scanned bottles leave, and finishing kills the rest for good', async () => {
    const l = await setup();
    await l.call(as('DISTILLER'), 'createBatch', bottled('GIN1', 10));
    await activate(l, [1, 3], [5, 8]);
    await assert.rejects(l.call(as('DISTILLER'), 'dispatchLot', 'GIN1', 'DUKA', 4), /Only 3 bottles from number 1/);
    await move(l, 'GIN1', 'DISTILLER', 'DUKA', 2);
    const done = await l.call(line('DISTILLER'), 'finishBottling', 'GIN1');
    assert.equal(done.voided, 3);
    await assert.rejects(activate(l, [4, 4]), /is finished/);
    await assert.rejects(l.call(line('DISTILLER'), 'finishBottling', 'GIN1'), /is finished/);
    // Left at the plant: 3, 5, 6, 7, 8. Three good bottles reach number 6, stepping over the dead 4.
    const sent = await move(l, 'GIN1', 'DISTILLER', 'BAR', 3);
    assert.deepEqual([sent.from, sent.to, sent.quantity], [3, 6, 3]);
    const rest = await move(l, 'GIN1', 'DISTILLER', 'BAR', 2);
    assert.deepEqual([rest.id, rest.from, rest.to, rest.quantity], ['GIN1', 7, 10, 2]);
    await assert.rejects(claim(l, 'GIN1', 10, 4, 'SECRET4'), /LABEL_INACTIVE/);
    const onward = await move(l, 'GIN1.2', 'BAR', 'DUKA', 2);
    assert.deepEqual([onward.from, onward.to], [3, 5]);
});

test('finishing with nothing scanned empties the lot', async () => {
    const l = await setup();
    await l.call(as('DISTILLER'), 'createBatch', bottled('GIN1'));
    assert.equal((await l.call(line('DISTILLER'), 'finishBottling', 'GIN1')).voided, 100);
    assert.deepEqual(await l.call(PUBLIC, 'listLots', 'DISTILLER'), []);
});

test('activation refuses bad numbers, recalled batches and bulk stock', async () => {
    const l = await setup();
    await l.call(as('DISTILLER'), 'createBatch', bottled('GIN1'));
    for (const bad of [[], [[0, 5]], [[1, 101]], [[5, 4]], [[1]], ['1'], [[1.5, 2]]]) await assert.rejects(activate(l, ...bad), JSON.stringify(bad));
    await l.call(as('DISTILLER'), 'createBatch', spirit('SPIRIT', 1000));
    await assert.rejects(l.call(line('DISTILLER'), 'activateUnits', 'SPIRIT', '[[1,2]]'), /no numbered bottles/);
    await l.call(REG, 'recallBatch', 'GIN1', 'x');
    await assert.rejects(activate(l, [1, 5]), /recall of GIN1/);
});

test('bottled batches need a licensed, active printer and the label file hash', async () => {
    const l = await setup();
    const make = (extra) => l.call(as('DISTILLER'), 'createBatch', bottled('GIN1', 10, extra));
    await assert.rejects(make({ printer: undefined }), /Participant id/);
    await assert.rejects(make({ printer: 'NOBODY' }), /does not exist/);
    await assert.rejects(make({ printer: 'DISTILLER' }), /not a licensed label printer/);
    await assert.rejects(make({ labelFile: 'x' }), /encrypted label file/);
    await l.call(REG, 'setParticipantStatus', 'CHAPA', 'SUSPENDED', 'Leaked codes');
    await assert.rejects(make({}), /CHAPA is suspended/);
    await l.call(REG, 'setParticipantStatus', 'CHAPA', 'ACTIVE', 'Cleared');
    const batch = await make({});
    assert.deepEqual([batch.printer, batch.labelFile], ['CHAPA', 'a'.repeat(64)]);
});

test('only the regulator can record a printer key, and printers never hold stock', async () => {
    const l = await setup();
    const printer = (publicKey) => JSON.stringify({ id: 'EVIL', kind: 'PRINTER', name: 'E', county: 'X', mspId: 'Org2MSP', licence: 'L', licenceExpires: '2027-01-01', publicKey });
    await assert.rejects(l.call(as('DISTILLER'), 'registerParticipant', printer(KEY)), /Only the regulator/);
    for (const bad of [undefined, 'age1short', KEY.toUpperCase(), `AGE-SECRET-KEY-1${'Q'.repeat(58)}`]) {
        await assert.rejects(l.call(REG, 'registerParticipant', printer(bad)), /needs its public key/);
    }
    await bottle(l, bottled('GIN1'));
    await assert.rejects(l.call(as('DISTILLER'), 'dispatchLot', 'GIN1', 'CHAPA', 5), /can't receive stock/);
    await assert.rejects(l.call(as('CHAPA'), 'createBatch', produce('P1')), /printer can't/);
});
