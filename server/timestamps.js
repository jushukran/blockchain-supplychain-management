'use strict';

// Asks the free OpenTimestamps servers to put a fingerprint into Bitcoin. They see the fingerprint and nothing else.
const { BITCOIN, MAGIC, PENDING, confirm, endings, openTimestampFile, parseTimestamp, sha256 } = require('../scripts/check-proof');

const SUBMIT_TO = ['https://a.pool.opentimestamps.org', 'https://b.pool.opentimestamps.org', 'https://finney.calendar.eternitywall.com'];
// A reply names the server to ask later. Only these are asked, so a false reply can't point this server at another address.
const COLLECT_FROM = ['https://alice.btc.calendar.opentimestamps.org', 'https://bob.btc.calendar.opentimestamps.org', 'https://finney.calendar.eternitywall.com'];
const ENOUGH = 2;
const MAX_REPLY = 10000;
const ACCEPT = { Accept: 'application/vnd.opentimestamps.v1' };

function number(value) {
    const out = [];
    let left = value;
    while (left > 127) {
        out.push((left % 128) | 128);
        left = Math.floor(left / 128);
    }
    return Buffer.from([...out, left]);
}
const sized = (bytes) => Buffer.concat([number(bytes.length), bytes]);

function serialize(node) {
    const items = [
        ...node.proofs.map((p) => Buffer.concat([Buffer.from([0]), Buffer.from(p.kind === 'bitcoin' ? BITCOIN : PENDING, 'hex'),
            sized(p.kind === 'bitcoin' ? number(p.height) : sized(Buffer.from(p.url)))])),
        ...node.steps.map((s) => Buffer.concat([Buffer.from([s.tag]), s.arg ? sized(s.arg) : Buffer.alloc(0), serialize(s.next)])),
    ];
    return Buffer.concat(items.flatMap((item, i) => (i < items.length - 1 ? [Buffer.from([0xff]), item] : [item])));
}

function join(node, other) {
    node.proofs.push(...other.proofs);
    node.steps.push(...other.steps);
}

const fileOf = (text, timestamp) => Buffer.concat([MAGIC, Buffer.from([1, 8]), sha256(text), serialize(timestamp)]);

function createTimestamps({ fetch: get = fetch, submitTo = SUBMIT_TO, collectFrom = COLLECT_FROM, ...bitcoin } = {}) {
    async function ask(url, message, options = {}) {
        const res = await get(url, { ...options, headers: { ...ACCEPT, ...options.headers }, redirect: 'error', signal: AbortSignal.timeout(20000) });
        if (!res.ok) throw Object.assign(new Error(`${url} answered ${res.status}`), { status: res.status });
        const reply = Buffer.from(await res.arrayBuffer());
        if (reply.length > MAX_REPLY) throw new Error(`${url} sent too much`);
        return parseTimestamp(reply, message);
    }
    return {
        // Returns the timestamp file, once enough servers have promised to include the fingerprint.
        async stamp(text) {
            const message = sha256(text);
            const replies = await Promise.allSettled(submitTo.map((server) => ask(`${server}/digest`, message, {
                method: 'POST', body: message, headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            })));
            const failed = replies.filter((r) => r.status === 'rejected').map((r) => r.reason.message);
            if (failed.length) console.error('Timestamp servers that did not accept the fingerprint:', failed.join('; '));
            const good = replies.filter((r) => r.status === 'fulfilled').map((r) => r.value);
            if (good.length < ENOUGH) throw new Error(`Only ${good.length} of ${submitTo.length} timestamp servers accepted the fingerprint: ${failed.join('; ')}`);
            const all = { message, proofs: [], steps: [] };
            good.forEach((reply) => join(all, reply));
            return fileOf(text, all);
        },
        // Returns { file, height, at } once Bitcoin holds the fingerprint, or null while it is waiting.
        async collect(text, file) {
            const timestamp = openTimestampFile(file, text);
            const problems = [];
            for (const p of endings(timestamp).filter((e) => e.kind === 'pending' && collectFrom.includes(e.url))) {
                try {
                    const more = await ask(`${p.url}/timestamp/${p.node.message.toString('hex')}`, p.node.message);
                    const found = await confirm(more, { fetch: get, ...bitcoin });
                    if (!found) continue;
                    p.node.proofs = p.node.proofs.filter((x) => x.url !== p.url);
                    join(p.node, more);
                    return { file: fileOf(text, timestamp), ...found };
                } catch (error) {
                    // 404 means it is not in a block yet.
                    if (error.status !== 404) problems.push(error.message);
                }
            }
            if (problems.length) throw new Error(problems.join('; '));
            return null;
        },
    };
}

module.exports = { createTimestamps };
