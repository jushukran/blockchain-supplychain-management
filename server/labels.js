'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const merkle = require('../contract/lib/merkle');

// No 0, O, 1, I or L: people type these codes off a bottle.
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_LENGTH = 12;
const MAX_LABELS = 200000;

function open(file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS label_trees (root TEXT PRIMARY KEY, leaves BLOB NOT NULL);
        CREATE TABLE IF NOT EXISTS label_files (hash TEXT PRIMARY KEY, file BLOB NOT NULL);
        CREATE TABLE IF NOT EXISTS scans (
            id INTEGER PRIMARY KEY, at TEXT NOT NULL, batch_id TEXT NOT NULL, serial INTEGER NOT NULL,
            kind TEXT NOT NULL, outcome TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS scans_unit ON scans (batch_id, serial);
        CREATE TABLE IF NOT EXISTS reports (
            id INTEGER PRIMARY KEY, at TEXT NOT NULL, batch_id TEXT NOT NULL, serial INTEGER NOT NULL,
            place TEXT NOT NULL, note TEXT);
    `);
    return db;
}

const newCode = () => Array.from({ length: CODE_LENGTH }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');
const formatCode = (code) => code.match(/.{4}/g).join('-');
const normaliseCode = (code) => String(code || '').toUpperCase().replace(/[\s-]/g, '');

// The codes go straight into a file only the printer can open. Hashes are all that is kept in the clear.
function create(batchId, count) {
    if (!Number.isInteger(count) || count < 1 || count > MAX_LABELS) {
        throw Object.assign(new Error(`A bottled batch must have 1 to ${MAX_LABELS} bottles`), { status: 400 });
    }
    const codes = Array.from({ length: count }, newCode);
    const leaves = codes.map((code, i) => merkle.leafHash(batchId, i + 1, code));
    return { codes, leaves, root: merkle.rootOf(merkle.levels(leaves)) };
}

// Keyed by root, not batch id, so a failed or competing attempt at the same batch can't replace the real labels.
function save(db, { root, leaves }) {
    db.prepare('INSERT INTO label_trees (root, leaves) VALUES (?, ?)').run(root, Buffer.concat(leaves));
}

function saveFile(db, file) {
    const hash = crypto.createHash('sha256').update(file).digest('hex');
    db.prepare('INSERT INTO label_files (hash, file) VALUES (?, ?)').run(hash, file);
    return hash;
}

function file(db, hash) {
    const row = hash && db.prepare('SELECT file FROM label_files WHERE hash = ?').get(hash);
    return row ? Buffer.from(row.file) : null;
}

function proof(db, root, serial) {
    const row = db.prepare('SELECT leaves FROM label_trees WHERE root = ?').get(root);
    if (!row) return null;
    const blob = Buffer.from(row.leaves);
    const leaves = [];
    for (let i = 0; i < blob.length; i += 32) leaves.push(blob.subarray(i, i + 32));
    if (serial < 1 || serial > leaves.length) return null;
    return merkle.proofFor(merkle.levels(leaves), serial - 1);
}

module.exports = { open, create, save, saveFile, file, proof, formatCode, normaliseCode };
