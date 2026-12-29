'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const presets = require('../public/presets.json');
const { start } = require('./setup');

test('every ready-made template is accepted, and only from the regulator', async (t) => {
    const s = await start(t);
    await s.http('/templates', { as: 'DISTILLER', expect: 400, body: presets[0] });
    for (const p of presets) await s.http('/templates', { as: 'OFFICER', expect: 201, body: p });
    assert.deepEqual((await s.http('/me', { as: 'DUKA' })).templates.map((x) => x.id), ['ALCOHOL', 'PRODUCE', 'CLOTHING', 'COFFEE', 'FOOD', 'MEDICINE']);
});

test('a buyer sees a pack called a product, with its public details only, in both languages', async (t) => {
    const s = await start(t);
    await s.http('/templates', { as: 'OFFICER', expect: 201, body: {
        id: 'HONEY', name: 'Honey', units: ['PACK'], makers: ['MANUFACTURER'], balance: 'NONE',
        fields: [{ key: 'flower', label: 'Flower', labelSw: 'Ua', type: 'TEXT', public: true }, { key: 'cost', label: 'Cost', type: 'NUMBER' }],
    } });
    await s.http('/batches', { as: 'DISTILLER', expect: 201, body: {
        id: 'JAR', category: 'HONEY', unit: 'PACK', quantity: 2, packSize: 500, packUnit: 'GRAM', product: 'Honey', origin: 'Kitui', producedOn: '2026-12-01', printer: 'CHAPA', details: { flower: 'Acacia', cost: 90210 },
    } });
    const dead = (await s.http('/check/JAR/1')).verdict;
    assert.match(dead.detail, /putting it on a finished product\./);
    assert.match(dead.sw.detail, /kuiweka kwenye bidhaa iliyokamilika\./);
    assert.equal((await s.http('/bottling', { as: 'LINE' }))[0].unit, 'PACK');
    await s.http('/batches/JAR/activate', { as: 'LINE', body: { serials: [1, 2] } });
    const [row] = (await s.print('JAR')).labels;
    const claim = () => s.http('/check/JAR/1/claim', { body: { code: row.code } });
    await claim();
    const again = await claim();
    assert.deepEqual([again.verdict.title, again.verdict.sw.title], ['This product was already opened', 'Bidhaa hii tayari ilifunguliwa']);
    assert.deepEqual([again.packSize, again.packUnit, again.details], [500, 'GRAM', [{ label: 'Flower', labelSw: 'Ua', type: 'TEXT', value: 'Acacia' }]]);
    assert.equal(JSON.stringify(again).includes('90210'), false);
});
