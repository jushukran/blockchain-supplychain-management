'use strict';

// Steps where the receiver acted; in every other step it is the first business named.
const BY_RECEIVER = ['RECEIVED', 'REJECTED', 'CANCELLED'];

// Joins a batch's own history to that of the lots it was made from, back to the start.
// `traces` maps each batch id to its trace.
function buildJourney(id, traces) {
    const steps = new Map();
    const routes = new Map();
    const link = (from, to) => {
        if (from && to && from !== to) routes.set(`${from}>${to}`, [from, to]);
    };
    const visited = new Set();

    function visit(batchId, lots) {
        const { batch, bottling } = traces.get(batchId);
        // Only the date is known. A harvest starts its day; something made from other batches comes after that day's work.
        const produced = `${batch.producedOn}T${batch.inputs.length ? '23:59:59.999' : '00:00:00.000'}Z`;
        const start = lots[0]?.trail[0]?.where?.place;
        for (const lot of lots) {
            let last = null;
            for (const s of lot.trail) {
                const place = s.where?.place;
                link(last, place);
                last = place || last;
                // Splitting a lot copies its history, so the same entry turns up in several lots.
                steps.set(`${s.txId}:${s.action}:${batchId}`, {
                    action: s.action, batchId, product: batch.product, unit: batch.unit, quantity: s.quantity, note: s.note,
                    by: BY_RECEIVER.includes(s.action) ? s.to : s.from, other: BY_RECEIVER.includes(s.action) ? s.from : s.to,
                    at: s.at, work: s.work || null, where: s.where || null,
                    // Work and production are often written down later than they happened.
                    happened: s.work?.endedAt || (s.action === 'PRODUCED' && produced < s.at ? produced : s.at),
                    producedOn: s.action === 'PRODUCED' ? batch.producedOn : null,
                });
            }
        }
        if (bottling?.startedAt && !visited.has(batchId)) {
            steps.set(`bottling:${batchId}`, {
                action: 'BOTTLED', batchId, product: batch.product, unit: batch.unit, quantity: bottling.active.reduce((n, [a, b]) => n + b - a + 1, 0), note: null,
                by: batch.producer, other: null, at: bottling.lastAt, happened: bottling.lastAt, where: bottling.where || null,
                work: { name: batch.unit === 'BOTTLE' ? 'Bottling' : 'Labelling', startedAt: bottling.startedAt, endedAt: bottling.lastAt },
            });
            link(start, bottling.where?.place);
        }
        visited.add(batchId);
        for (const input of batch.inputs) {
            const used = traces.get(input.batchId).lots.find((l) => l.id === input.lotId);
            if (!used) continue;
            link(used.trail.findLast((s) => s.where)?.where.place, start);
            const key = `${input.batchId}/${input.lotId}`;
            if (visited.has(key)) continue;
            visited.add(key);
            visit(input.batchId, [used]);
        }
    }
    visit(id, traces.get(id).lots);
    return {
        steps: [...steps.values()].sort((a, b) => (a.happened === b.happened ? (a.at < b.at ? -1 : 1) : a.happened < b.happened ? -1 : 1)),
        routes: [...routes.values()],
    };
}

module.exports = { buildJourney };
