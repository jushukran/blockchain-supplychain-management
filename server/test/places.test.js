'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { metresBetween } = require('../places');
const { start, gin, activate } = require('./setup');

const NYERI = { lat: -0.42461, lng: 36.95143 };
const add = (s, as, extra = {}, expect = 201) => s.http('/places', { as, expect, body: { name: 'Home yard', type: 'PLANT', area: 'Nyeri, Kenya', ...NYERI, ...extra } });

test('distances are right north, south, east and west', () => {
    assert.ok(Math.abs(metresBetween({ lat: 0, lng: 0 }, { lat: 0, lng: 1 }) - 111195) < 50);
    assert.ok(Math.abs(metresBetween({ lat: 0.5, lng: 36 }, { lat: -0.5, lng: 36 }) - 111195) < 50);
    // Nairobi to Mombasa is about 440 km.
    assert.ok(Math.abs(metresBetween({ lat: -1.2921, lng: 36.8219 }, { lat: -4.0435, lng: 39.6682 }) - 440000) < 5000);
    assert.ok(Math.abs(metresBetween({ lat: 0, lng: 179.5 }, { lat: 0, lng: -179.5 }) - 111195) < 50);
});

test('a name and exact pin reach only its owner and those who see everything, and never the ledger', async (t) => {
    const s = await start(t);
    const place = await add(s, 'DISTILLER');
    await s.http('/batches', { as: 'DISTILLER', expect: 201, body: { ...gin(), place: place.id } });
    await s.http('/trace/GIN1', { as: 'DUKA', expect: 400 });
    await activate(s, [1, 2]);
    await s.http('/lots/GIN1/dispatch', { as: 'DISTILLER', body: { to: 'DUKA', quantity: 2 } });
    const seen = async (as) => (await s.http('/trace/GIN1', { as })).journey.places[0];
    assert.deepEqual([(await seen('DISTILLER')).name, (await seen('OFFICER')).lat, (await seen('overseer')).name], ['Home yard', NYERI.lat, 'Home yard']);
    const other = await seen('DUKA');
    assert.deepEqual([other.lat, other.lng, other.name, other.exact, other.area], [-0.4, 37, undefined, false, 'Nyeri, Kenya']);
    assert.deepEqual(await s.http('/places', { as: 'DUKA' }), []);
    for (const secret of ['Home yard', '0.42461', '36.95143']) {
        assert.equal([...s.fake.state.values()].some((x) => x.toString().includes(secret)), false);
        assert.equal(JSON.stringify(await s.http('/trace/GIN1', { as: 'DUKA' })).includes(secret), false);
    }
});

test('a pin changed in the database after registering is flagged', async (t) => {
    const s = await start(t);
    const place = await add(s, 'DISTILLER');
    assert.equal(place.altered, false);
    s.db.prepare('UPDATE places SET lat = 1 WHERE id = ?').run(place.id);
    assert.equal((await s.http('/places', { as: 'DISTILLER' }))[0].altered, true);
});

test('a phone nearby, far away, vague or missing is recorded as such, and a client cannot claim it', async (t) => {
    const s = await start(t);
    const place = await add(s, 'DISTILLER');
    await s.http('/batches', { as: 'DISTILLER', expect: 201, body: { ...gin(), place: place.id, where: { place: place.id, located: 'NEAR' } } });
    const at = '2026-12-20T08:00:00.000Z';
    for (const [position, located] of [
        [{ ...NYERI, accuracy: 20 }, 'NEAR'], [{ lat: -1.2921, lng: 36.8219, accuracy: 20 }, 'FAR'], [{ ...NYERI, accuracy: 9000 }, null], [undefined, null], [{ lat: 'x' }, null],
    ]) {
        const lot = await s.http('/lots/GIN1/steps', { as: 'DISTILLER', expect: 201, body: { name: 'Storage', startedAt: at, endedAt: at, place: place.id, position, located: 'NEAR' } });
        assert.equal(lot.trail.at(-1).where.located, located);
        assert.equal(lot.trail[0].where.located, null);
    }
    await s.http('/lots/GIN1/steps', { as: 'DISTILLER', expect: 400, body: { name: 'Storage', startedAt: at, endedAt: at } });
    for (const bad of [{ lat: 91 }, { lng: 'x' }, { name: ' ' }, { type: 'MOON' }]) await add(s, 'DISTILLER', bad, 400);
    await add(s, 'LINE', {}, 400);
});

test('a journey runs through ingredients, bottling and the shop, in the order things happened', async (t) => {
    const s = await start(t);
    const still = (await add(s, 'DISTILLER')).id;
    const plant = (await add(s, 'DISTILLER', { lat: -1.5, lng: 37.2 })).id;
    const shop = (await add(s, 'DUKA', { lat: -0.1, lng: 34.75, type: 'SHOP' })).id;
    const spirit = { id: 'SPIRIT', category: 'ALCOHOL', unit: 'MILLILITRE', quantity: 10000, abv: 9600, product: 'Spirit', origin: 'Nakuru', producedOn: '2026-11-01', place: still };
    await s.http('/batches', { as: 'DISTILLER', body: spirit, expect: 201 });
    await s.http('/lots/SPIRIT/steps', { as: 'DISTILLER', expect: 201, body: { name: 'Distilling', startedAt: '2026-11-02T08:00:00.000Z', endedAt: '2026-11-03T08:00:00.000Z', place: still } });
    await s.http('/batches', { as: 'DISTILLER', body: { ...gin(), inputs: [{ lotId: 'SPIRIT', quantity: 5000 }], place: plant }, expect: 201 });
    await s.http('/batches/GIN1/activate', { as: 'LINE', body: { serials: [1, 2, 3, 4, 5], place: plant } });
    for (const quantity of [2, 3]) {
        const sent = await s.http('/lots/GIN1/dispatch', { as: 'DISTILLER', body: { to: 'DUKA', quantity, place: plant } });
        await s.http(`/lots/${sent.id}/receive`, { as: 'DUKA', body: { place: shop } });
    }
    const { journey } = await s.http('/trace/GIN1', { as: 'OFFICER' });
    assert.deepEqual(journey.steps.map((x) => x.work?.name || x.action),
        ['PRODUCED', 'Distilling', 'PRODUCED', 'USED', 'Bottling', 'DISPATCHED', 'RECEIVED', 'DISPATCHED', 'RECEIVED']);
    assert.deepEqual(journey.steps.at(-1).by, 'DUKA');
    assert.deepEqual(journey.routes.map((r) => r.join('>')).sort(), [`${still}>${plant}`, `${plant}>${shop}`].sort());
    assert.equal(journey.places.length, 3);
    const lines = await s.http('/outline?west=33&east=42&south=-5&north=5', { as: 'DUKA' });
    assert.ok(lines.length > 3 && lines.length < 60);
    const [x, y] = lines.find((l) => l.name === 'Kenya').label;
    assert.ok(Math.abs(x - 37.9) < 0.5 && Math.abs(y - 0.5) < 0.5);
    await s.http('/outline', { as: 'DUKA', expect: 400 });
});
