'use strict';

const { CODE_IS_REAL, verdictText, wordsFor } = require('./messages');

// Turns ledger facts into what a buyer sees. The printed QR can be copied, so on its own it never earns "genuine".
function forScan(unit) {
    const words = wordsFor(unit.batch.unit);
    if (unit.recalledBy.length) {
        return { level: 'danger', ...verdictText('recalled', { reasons: unit.recalledBy.map((r) => r.reason).join('; ') }) };
    }
    if (!unit.activated) return { level: 'danger', reason: 'inactive', ...verdictText('inactive', words) };
    if (unit.claim) return { level: 'danger', ...verdictText('opened', { ...words, date: unit.claim.at.slice(0, 10) }) };
    if (unit.producer.status !== 'ACTIVE' || unit.holder.status !== 'ACTIVE') return { level: 'danger', ...verdictText('suspended') };
    if (!unit.onSale) return { level: 'warn', ...verdictText('notOnSale', words) };
    return { level: 'info', ...verdictText('registered', { shop: unit.holder.name, county: unit.holder.county }) };
}

function forClaim(unit, first) {
    const scan = forScan({ ...unit, claim: null });
    if (!first) return forScan(unit);
    if (scan.level === 'info') return { level: 'ok', ...verdictText('genuine') };
    return {
        ...scan,
        detail: CODE_IS_REAL.en + scan.detail,
        sw: { ...scan.sw, detail: CODE_IS_REAL.sw + scan.sw.detail },
    };
}

const forMismatch = () => ({ level: 'danger', ...verdictText('mismatch') });

module.exports = { forScan, forClaim, forMismatch };
