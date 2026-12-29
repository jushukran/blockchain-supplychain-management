'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const merkle = require('../contract/lib/merkle');
const bottleNumber = require('./bottleNumber');

// Digits only, so each takes one key press on a feature phone. Don't shorten it: every claim puts a neighbouring
// bottle's hash in a ledger transaction, so a network member could work out a short code offline.
const CODE_LENGTH = 18;
const MAX_LABELS = 200000;

function open(file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS label_trees (root TEXT PRIMARY KEY, leaves BLOB NOT NULL);
        CREATE TABLE IF NOT EXISTS label_files (hash TEXT PRIMARY KEY, file BLOB NOT NULL);
        CREATE TABLE IF NOT EXISTS number_blocks (
            first INTEGER PRIMARY KEY, count INTEGER NOT NULL, batch_id TEXT NOT NULL, root TEXT NOT NULL UNIQUE);
        CREATE TABLE IF NOT EXISTS scans (
            id INTEGER PRIMARY KEY, at TEXT NOT NULL, batch_id TEXT NOT NULL, serial INTEGER NOT NULL,
            kind TEXT NOT NULL, outcome TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS scans_unit ON scans (batch_id, serial);
        CREATE TABLE IF NOT EXISTS reports (
            id INTEGER PRIMARY KEY, at TEXT NOT NULL, batch_id TEXT NOT NULL, serial INTEGER NOT NULL,
            place TEXT NOT NULL, note TEXT);
    `);
    // Rows from before workspaces belong to the original one, whose id is empty.
    for (const table of ['label_files', 'number_blocks', 'scans', 'reports']) {
        const known = db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = 'workspace'`).get();
        if (!known) db.exec(`ALTER TABLE ${table} ADD COLUMN workspace TEXT NOT NULL DEFAULT ''`);
    }
    return db;
}

const newCode = () => Array.from({ length: CODE_LENGTH }, () => crypto.randomInt(10)).join('');
const formatCode = (code) => code.match(/.{3}/g).join(' ');
// Labels printed before the digit codes have 12 letters and digits, so letters must stay valid.
const normaliseCode = (code) => String(code || '').toUpperCase().replace(/[\s-]/g, '');

// The codes go straight into a file only the printer can open. Hashes are all that is kept in the clear.
function create(batchId, count) {
    if (!Number.isInteger(count) || count < 1 || count > MAX_LABELS) {
        throw Object.assign(new Error(`A numbered batch must have 1 to ${MAX_LABELS} labels`), { status: 400 });
    }
    const codes = Array.from({ length: count }, newCode);
    const leaves = codes.map((code, i) => merkle.leafHash(batchId, i + 1, code));
    return { codes, leaves, root: merkle.rootOf(merkle.levels(leaves)) };
}

// Keyed by root, not batch id, so a failed or competing attempt at the same batch can't replace the real labels.
function save(db, { root, leaves }) {
    db.prepare('INSERT INTO label_trees (root, leaves) VALUES (?, ?)').run(root, Buffer.concat(leaves));
}

// One statement, so two batches made at once can't share numbers. Blocks are never freed: a printed number must
// not come to mean another bottle, even if its batch never reached the ledger.
function reserveNumbers(db, workspace, batchId, { root, leaves }) {
    const row = db.prepare(`INSERT INTO number_blocks (first, count, batch_id, root, workspace)
        SELECT next, :count, :batchId, :root, :workspace FROM (SELECT COALESCE(MAX(first + count), :start) AS next FROM number_blocks)
        WHERE next + :count - 1 <= :last RETURNING first`)
        .get({ count: leaves.length, workspace, batchId, root, start: bottleNumber.FIRST, last: bottleNumber.LAST });
    if (!row) throw new Error('Bottle numbers have run out');
    return leaves.map((_, i) => bottleNumber.withCheck(row.first + i));
}

function findNumber(db, n) {
    const row = db.prepare('SELECT first, count, batch_id AS batch, root, workspace FROM number_blocks WHERE first <= ? ORDER BY first DESC LIMIT 1').get(n);
    return row && n < row.first + row.count ? { workspace: row.workspace, batch: row.batch, serial: n - row.first + 1, root: row.root } : null;
}

function saveFile(db, workspace, file) {
    const hash = crypto.createHash('sha256').update(file).digest('hex');
    db.prepare('INSERT INTO label_files (hash, file, workspace) VALUES (?, ?, ?)').run(hash, file, workspace);
    return hash;
}

function file(db, hash) {
    const row = hash && db.prepare('SELECT file FROM label_files WHERE hash = ?').get(hash);
    return row ? Buffer.from(row.file) : null;
}

const fileWorkspace = (db, hash) => db.prepare('SELECT workspace FROM label_files WHERE hash = ?').get(hash)?.workspace ?? null;

function proof(db, root, serial) {
    const row = db.prepare('SELECT leaves FROM label_trees WHERE root = ?').get(root);
    if (!row) return null;
    const blob = Buffer.from(row.leaves);
    const leaves = [];
    for (let i = 0; i < blob.length; i += 32) leaves.push(blob.subarray(i, i + 32));
    if (serial < 1 || serial > leaves.length) return null;
    return merkle.proofFor(merkle.levels(leaves), serial - 1);
}

module.exports = { CODE_LENGTH, open, create, save, reserveNumbers, findNumber, saveFile, file, fileWorkspace, proof, formatCode, normaliseCode };
