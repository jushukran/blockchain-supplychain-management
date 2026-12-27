'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const r = require('../lib/ranges');

test('merge joins overlapping and touching ranges and keeps gaps', () => {
    assert.deepEqual(r.merge([[5, 6], [1, 2], [3, 3], [6, 9], [11, 11]]), [[1, 3], [5, 9], [11, 11]]);
    assert.deepEqual(r.fromNumbers([3, 1, 2, 2, 7]), [[1, 3], [7, 7]]);
});

test('counting and reaching agree with counting one by one', () => {
    const ranges = [[2, 4], [6, 6], [9, 12]];
    const members = [2, 3, 4, 6, 9, 10, 11, 12];
    for (let low = 1; low <= 13; low += 1) {
        const after = members.filter((n) => n >= low);
        for (let high = low; high <= 13; high += 1) assert.equal(r.countWithin(ranges, low, high), after.filter((n) => n <= high).length);
        for (let k = 1; k <= 9; k += 1) assert.equal(r.reach(ranges, low, k), after[k - 1] ?? null, `from ${low}, ${k}`);
        assert.equal(r.has(ranges, low), members.includes(low));
    }
});
