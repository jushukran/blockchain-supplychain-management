#!/usr/bin/env node
'use strict';

// Checks a batch proof downloaded from Trace, without asking Trace anything: node check-proof.js <proof.json>
// One file with no packages, so it can be read in full before it is trusted.
const crypto = require('node:crypto');
const fs = require('node:fs');

const hash = (name, ...parts) => {
    const h = crypto.createHash(name);
    for (const p of parts) h.update(p);
    return h.digest();
};
const sha256 = (...parts) => hash('sha256', ...parts);

// ---- Timestamp files, in the OpenTimestamps format ----

const MAGIC = Buffer.from('004f70656e54696d657374616d7073000050726f6f6600bf89e2e884e89294', 'hex');
const PENDING = '83dfe30d2ef90c8e';
const BITCOIN = '0588960d73d71901';
const OPS = {
    0x02: (m) => hash('sha1', m), 0x03: (m) => hash('ripemd160', m), 0x08: (m) => sha256(m),
    0xf0: (m, arg) => Buffer.concat([m, arg]), 0xf1: (m, arg) => Buffer.concat([arg, m]),
};

function reader(bytes) {
    let at = 0;
    const take = (n) => {
        if (at + n > bytes.length) throw new Error('The timestamp is cut short');
        at += n;
        return bytes.subarray(at - n, at);
    };
    const number = () => {
        let value = 0;
        for (let shift = 1; ; shift *= 128) {
            const [byte] = take(1);
            value += (byte & 127) * shift;
            if (!Number.isSafeInteger(value)) throw new Error('The timestamp holds a number that is too large');
            if (byte < 128) return value;
        }
    };
    return { take, number, bytes: () => take(number()), done: () => at === bytes.length };
}

// A timestamp is a tree: each step changes the message, and each branch ends in someone's word for the time.
function parseTimestamp(input, message, depth = 0) {
    if (depth > 500) throw new Error('The timestamp is too deep');
    const r = Buffer.isBuffer(input) ? reader(input) : input;
    const node = { message, proofs: [], steps: [] };
    const item = (tag) => {
        if (tag === 0) {
            const kind = r.take(8).toString('hex');
            const payload = reader(r.bytes());
            if (kind === PENDING) node.proofs.push({ kind: 'pending', url: payload.bytes().toString('utf8') });
            else if (kind === BITCOIN) node.proofs.push({ kind: 'bitcoin', height: payload.number() });
            return;
        }
        if (!OPS[tag]) throw new Error('The timestamp uses a step this checker does not know');
        const arg = tag >= 0xf0 ? r.bytes() : null;
        node.steps.push({ tag, arg, next: parseTimestamp(r, OPS[tag](message, arg), depth + 1) });
    };
    let [tag] = r.take(1);
    while (tag === 0xff) {
        item(r.take(1)[0]);
        [tag] = r.take(1);
    }
    item(tag);
    if (depth === 0 && !r.done()) throw new Error('The timestamp has something after its end');
    return node;
}

// The file starts with the fingerprint it is for. One made for other text is refused.
function openTimestampFile(file, text) {
    const start = Buffer.concat([MAGIC, Buffer.from([1, 8]), sha256(text)]);
    if (!file.subarray(0, start.length).equals(start)) throw new Error('The timestamp file belongs to a different statement');
    return parseTimestamp(file.subarray(start.length), sha256(text));
}

function endings(node) {
    return [...node.proofs.map((p) => ({ ...p, node })), ...node.steps.flatMap((s) => endings(s.next))];
}

// ---- Bitcoin ----

const EXPLORERS = ['https://blockstream.info/api', 'https://mempool.space/api'];

// The header is hashed here, and a hash this small takes an enormous amount of work to find, so an explorer can't invent one.
// Two must still agree, because a real block could be served under the wrong height.
async function bitcoinBlock(height, { fetch: get = fetch, explorers = EXPLORERS, zeros = 18 } = {}) {
    const text = async (url) => {
        const res = await get(url, { signal: AbortSignal.timeout(20000) });
        if (!res.ok) throw new Error(`${url} answered ${res.status}`);
        return (await res.text()).trim();
    };
    const found = await Promise.all(explorers.map(async (api) => {
        const id = await text(`${api}/block-height/${height}`);
        if (!/^[0-9a-f]{64}$/.test(id)) throw new Error(`${api} gave no block ${height}`);
        const header = Buffer.from(await text(`${api}/block/${id}/header`), 'hex');
        if (header.length !== 80 || Buffer.from(sha256(sha256(header))).reverse().toString('hex') !== id || !id.startsWith('0'.repeat(zeros))) {
            throw new Error(`${api} gave a false Bitcoin block ${height}`);
        }
        return { id, root: header.subarray(36, 68), at: new Date(header.readUInt32LE(68) * 1000).toISOString() };
    }));
    if (found.some((b) => b.id !== found[0].id)) throw new Error(`The explorers disagree about Bitcoin block ${height}`);
    return found[0];
}

// The earliest Bitcoin block that holds this timestamp, or null while it is still waiting for one.
async function confirm(timestamp, options) {
    const claims = endings(timestamp).filter((p) => p.kind === 'bitcoin').sort((a, b) => a.height - b.height);
    if (!claims.length) return null;
    const [{ height, node }] = claims;
    const block = await bitcoinBlock(height, options);
    if (!block.root.equals(node.message)) throw new Error(`Bitcoin block ${height} does not hold this fingerprint`);
    return { height, at: block.at };
}

// ---- The ledger's entries ----

// Fabric keeps its valid-or-rejected mark outside the block's own hash, so it is part of the fingerprint here.
const entryDigest = (block, position, code, envelope) => sha256(Buffer.from([0]), `${block}|${position}|${code}|${sha256(envelope).toString('hex')}`);

function climb(leaf, path) {
    return path.reduce((node, step) => {
        const other = Buffer.from(step.hash, 'hex');
        return step.left ? sha256(Buffer.from([1]), other, node) : sha256(Buffer.from([1]), node, other);
    }, leaf).toString('hex');
}

const readStatement = (text) => Object.fromEntries(text.split('\n').filter((l) => l.includes(': ')).map((l) => [l.slice(0, l.indexOf(': ')), l.slice(l.indexOf(': ') + 2)]));

// Just enough of the protobuf format to follow numbered fields down to the ones needed.
function fields(bytes, wanted) {
    const r = reader(bytes);
    const out = [];
    while (!r.done()) {
        const key = r.number();
        const value = { 0: () => r.number(), 1: () => r.take(8), 2: () => r.bytes(), 5: () => r.take(4) }[key & 7];
        if (!value) throw new Error('An entry could not be read');
        const found = value();
        if (key >>> 3 === wanted) out.push(found);
    }
    return out;
}
const follow = (bytes, ...path) => path.reduce((b, n) => fields(b, n)[0], bytes);

function readEntry(envelope) {
    const payload = follow(envelope, 1);
    const [seconds] = fields(follow(payload, 1, 1, 3), 1);
    const [action, ...args] = fields(follow(payload, 2, 1, 2, 1, 1, 1, 3), 1).map((a) => a.toString('utf8'));
    const [first = ''] = args;
    return { action, args, subject: first.startsWith('{') ? String(JSON.parse(first).id ?? '') : first, at: new Date(seconds * 1000).toISOString() };
}

const belongsTo = (batch, subject) => subject === batch || subject.startsWith(`${batch}.`);

async function checkProof(proof, options) {
    if (proof.format !== 'trace-batch-proof-1') throw new Error('This is not a batch proof from Trace');
    const statements = [];
    for (const { text, timestamp } of proof.statements) {
        const bitcoin = await confirm(openTimestampFile(Buffer.from(timestamp, 'base64'), text), options);
        statements.push({ text, says: readStatement(text), bitcoin, hash: sha256(text).toString('hex') });
    }
    const entries = proof.entries.map((e) => {
        const envelope = Buffer.from(e.envelope, 'base64');
        const statement = statements[e.statement];
        if (!statement || climb(entryDigest(e.block, e.position, e.code, envelope), e.path) !== statement.says['entries root']) {
            throw new Error(`Entry ${e.position} of block ${e.block} was changed, or was never fingerprinted`);
        }
        const entry = readEntry(envelope);
        if (!belongsTo(proof.batch, entry.subject)) throw new Error(`Entry ${e.position} of block ${e.block} is about ${entry.subject}, not ${proof.batch}`);
        return { ...entry, block: e.block, accepted: e.code === 0, statement };
    });
    if (!entries.length) throw new Error('The proof holds no entries');
    return { batch: proof.batch, statements, entries };
}

async function main() {
    const [file] = process.argv.slice(2);
    if (!file) throw new Error('usage: node check-proof.js <proof.json>');
    const proof = JSON.parse(fs.readFileSync(file, 'utf8'));
    const { batch, statements, entries } = await checkProof(proof);
    // Quoted, so text inside a proof can't move the cursor and rewrite what the terminal shows.
    const show = (value) => JSON.stringify(String(value));
    console.log(`Batch ${show(batch)}\n`);
    for (const e of entries) console.log(`${e.at}  block ${e.block}  ${show(e.action)}${e.accepted ? '' : '  REJECTED by the ledger'}\n    ${e.args.map(show).join(' ')}`);
    console.log('');
    for (const s of statements) {
        console.log(s.bitcoin ? `Statement of ${show(s.says.day)}: in Bitcoin block ${s.bitcoin.height}, mined ${s.bitcoin.at}`
            : `Statement of ${show(s.says.day)}: NOT in Bitcoin yet. Download the proof again in a few hours`);
        console.log(`    fingerprint ${s.hash}`);
    }
    if (proof.waiting) console.log(`\nThe proof says ${Number(proof.waiting)} newer entries are not fingerprinted yet.`);
    if (proof.leftOut) console.log(`The proof says ${Number(proof.leftOut)} buyer checks were left out, because they contain scratch codes.`);
    const unproven = statements.filter((s) => !s.bitcoin).length;
    console.log(unproven ? '\nNOT FULLY PROVEN: the entries match their statements, but Bitcoin does not hold all of those yet.'
        : '\nPROVEN: every entry above is exactly as it was when Bitcoin recorded its fingerprint.');
    console.log('Compare the fingerprints with the public /proof page, and with any proof you saved before.');
    if (unproven) process.exitCode = 2;
}

if (require.main === module) {
    main().catch((error) => {
        console.error(`FAILED: ${error.message}`);
        process.exitCode = 1;
    });
}

module.exports = { BITCOIN, MAGIC, PENDING, belongsTo, checkProof, confirm, endings, entryDigest, openTimestampFile, parseTimestamp, readStatement, sha256 };
