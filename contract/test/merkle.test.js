'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const m = require('../lib/merkle');

test('every leaf proves against the root for even, odd and single-leaf trees', () => {
    for (const n of [1, 2, 3, 5, 8, 13, 100]) {
        const leaves = Array.from({ length: n }, (_, i) => m.leafHash('B1', i + 1, `S${i}`));
        const tree = m.levels(leaves);
        const root = m.rootOf(tree);
        leaves.forEach((leaf, i) => {
            assert.equal(m.verifyProof(leaf, m.proofFor(tree, i), root), true, `leaf ${i} of ${n}`);
            if (n > 1) assert.equal(m.verifyProof(leaf, m.proofFor(tree, (i + 1) % n), root), false);
        });
    }
});

test('a different secret, serial or batch does not prove', () => {
    const tree = m.levels([1, 2, 3].map((s) => m.leafHash('B1', s, `S${s}`)));
    const ok = (b, s, x) => m.verifyProof(m.leafHash(b, s, x), m.proofFor(tree, 1), m.rootOf(tree));
    assert.equal(ok('B1', 2, 'S2'), true);
    assert.equal(ok('B1', 2, 'S3'), false);
    assert.equal(ok('B1', 3, 'S2'), false);
    assert.equal(ok('B2', 2, 'S2'), false);
});
