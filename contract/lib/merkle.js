'use strict';

const { createHash } = require('crypto');

const sha = (prefix, ...parts) => {
    const h = createHash('sha256').update(Buffer.from([prefix]));
    for (const p of parts) h.update(p);
    return h.digest();
};

// Leaves and nodes hash under different prefixes so a node can never be passed off as a leaf.
const leafHash = (batchId, serial, secret) => sha(0, `${batchId}|${serial}|${secret}`);
const nodeHash = (left, right) => sha(1, left, right);

function levels(leaves) {
    if (!leaves.length) throw new Error('A Merkle tree needs at least one leaf');
    const out = [leaves];
    while (out[out.length - 1].length > 1) {
        const prev = out[out.length - 1];
        const next = [];
        for (let i = 0; i < prev.length; i += 2) {
            // An unpaired node moves up unchanged; duplicating it would allow two trees with one root.
            next.push(i + 1 < prev.length ? nodeHash(prev[i], prev[i + 1]) : prev[i]);
        }
        out.push(next);
    }
    return out;
}

const rootOf = (tree) => tree[tree.length - 1][0].toString('hex');

function proofFor(tree, index) {
    const proof = [];
    let i = index;
    for (const level of tree.slice(0, -1)) {
        const sibling = i ^ 1;
        if (sibling < level.length) proof.push({ hash: level[sibling].toString('hex'), left: sibling < i });
        i >>= 1;
    }
    return proof;
}

function verifyProof(leaf, proof, root) {
    let node = leaf;
    for (const step of proof) {
        const sibling = Buffer.from(step.hash, 'hex');
        node = step.left ? nodeHash(sibling, node) : nodeHash(node, sibling);
    }
    return node.toString('hex') === root;
}

module.exports = { leafHash, levels, rootOf, proofFor, verifyProof };
