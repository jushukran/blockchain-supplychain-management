'use strict';

// Turns ledger facts into what a buyer sees. The printed QR can be copied, so on its own it never earns "genuine".
function forScan(unit) {
    if (unit.recalledBy.length) {
        return { level: 'danger', title: 'Recalled. Do not drink or eat this', detail: unit.recalledBy.map((r) => r.reason).join('; ') };
    }
    if (!unit.activated) {
        return { level: 'danger', reason: 'inactive', title: 'This label was never activated', detail: 'The maker has not confirmed putting it on a filled bottle. It may be stolen or spoiled. Do not buy it.' };
    }
    if (unit.claim) {
        return { level: 'danger', title: 'This bottle was already opened', detail: `Its scratch code was used on ${unit.claim.at.slice(0, 10)}. If yours was sealed, it may be a refill or a copy.` };
    }
    if (unit.producer.status !== 'ACTIVE' || unit.holder.status !== 'ACTIVE') {
        return { level: 'danger', title: 'A business that handled this is suspended', detail: 'Do not buy it until the regulator clears it.' };
    }
    if (!unit.onSale) {
        return { level: 'warn', title: 'This bottle should not be on sale yet', detail: 'No shop has confirmed receiving it.' };
    }
    return { level: 'info', title: 'Registered. Not yet proven genuine', detail: `It should be on sale at ${unit.holder.name}, ${unit.holder.county}. After buying, scratch the panel and enter the code.` };
}

function forClaim(unit, first) {
    const scan = forScan({ ...unit, claim: null });
    if (!first) return forScan(unit);
    if (scan.level === 'info') return { level: 'ok', title: 'Genuine', detail: 'This is the first time this code has been used. It will not work again.' };
    return { ...scan, detail: `The code is real, but: ${scan.detail}` };
}

module.exports = { forScan, forClaim };
