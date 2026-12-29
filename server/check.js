'use strict';

const bottleNumber = require('./bottleNumber');
const labels = require('./labels');
const verdict = require('./verdict');
const { publicError } = require('./messages');

// The one path every buyer check takes, whether it arrives from the web page or a phone gateway.
function createChecks({ ledger, db }) {
    const consumer = (workspace) => {
        const user = ledger.publicUser(workspace);
        if (!user) throw workspace ? publicError(404, 'unknown') : publicError(503, 'unavailable');
        return user;
    };
    const record = (kind, { workspace, batch, serial }, outcome) => db
        .prepare('INSERT INTO scans (at, workspace, batch_id, serial, kind, outcome) VALUES (?, ?, ?, ?, ?, ?)')
        .run(new Date().toISOString(), workspace, batch, serial, kind, outcome);

    async function readUnit(kind, id) {
        const user = consumer(id.workspace);
        let unit;
        try {
            unit = await ledger.query(user, 'checkUnit', id.batch, id.serial);
        } catch (e) {
            if (!/does not exist|has only|no numbered/.test(e.message)) throw e;
            record(kind, id, 'unknown');
            throw publicError(404, 'unknown');
        }
        // Numbers reserved for an attempt that never reached the ledger must not describe the real batch of that name.
        if (id.root && id.root !== unit.batch.merkleRoot) {
            record(kind, id, 'unknown');
            throw publicError(404, 'unknown');
        }
        return unit;
    }

    // Turns the printed bottle number into a batch and serial.
    function find(number) {
        const n = bottleNumber.parse(number);
        if (n === null) throw publicError(400, 'badNumber');
        const id = labels.findNumber(db, n);
        if (id) return id;
        throw publicError(404, 'unknown');
    }

    async function scan(id) {
        const unit = await readUnit('SCAN', id);
        const result = verdict.forScan(unit);
        record('SCAN', id, result.reason || result.level);
        return { unit, verdict: result, canClaim: unit.activated && !unit.claim };
    }

    // `unit` is null when the code was wrong, so callers can't describe the bottle to someone guessing.
    async function claim(id, code) {
        const unit = await readUnit('CLAIM', id);
        const proof = labels.proof(db, unit.batch.merkleRoot, id.serial);
        if (!proof) throw publicError(503, 'noLabels');
        let outcome;
        try {
            outcome = await ledger.submit(consumer(id.workspace), 'claimUnit', id.batch, id.serial, labels.normaliseCode(code), proof);
        } catch (e) {
            if (/LABEL_INACTIVE/.test(e.message)) {
                record('CLAIM', id, 'inactive');
                return { unit, verdict: verdict.forScan({ ...unit, activated: false }), canClaim: false };
            }
            if (!/CODE_MISMATCH|Scratch code/.test(e.message)) throw e;
            record('CLAIM', id, 'mismatch');
            return { unit: null, verdict: verdict.forMismatch(), canClaim: true };
        }
        const result = verdict.forClaim({ ...unit, claim: outcome.claim }, outcome.first);
        record('CLAIM', id, outcome.first ? result.level : 'duplicate');
        return { unit, verdict: result, canClaim: false };
    }

    return { find, scan, claim };
}

module.exports = { createChecks };
