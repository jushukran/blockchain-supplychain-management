'use strict';

// Sorted, non-overlapping, inclusive ranges: [[1, 40], [43, 50]]. A clean run of any size is one entry.

function merge(ranges) {
    const out = [];
    for (const [from, to] of [...ranges].sort((a, b) => a[0] - b[0])) {
        const last = out[out.length - 1];
        if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
        else out.push([from, to]);
    }
    return out;
}

const fromNumbers = (numbers) => merge(numbers.map((n) => [n, n]));
const has = (ranges, n) => ranges.some(([from, to]) => n >= from && n <= to);
const countWithin = (ranges, low, high) => ranges
    .reduce((sum, [from, to]) => sum + Math.max(0, Math.min(to, high) - Math.max(from, low) + 1), 0);

// The number at which `count` covered numbers have been passed, starting from `low`; null if there are too few.
function reach(ranges, low, count) {
    let left = count;
    for (const [from, to] of ranges) {
        const start = Math.max(from, low);
        if (start > to) continue;
        if (to - start + 1 >= left) return start + left - 1;
        left -= to - start + 1;
    }
    return null;
}

// Bottles that can leave now. During a run, a gap may still be filled, so nothing past the first gap can go.
function ready(activation, lot) {
    if (activation.finishedAt) return countWithin(activation.active, lot.from, lot.to);
    const run = activation.active.find(([from, to]) => lot.from >= from && lot.from <= to);
    return run ? Math.min(run[1], lot.to) - lot.from + 1 : 0;
}

module.exports = { merge, fromNumbers, has, countWithin, reach, ready };
