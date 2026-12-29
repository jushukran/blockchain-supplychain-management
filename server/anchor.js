'use strict';

const { levels, proofFor, rootOf } = require('../contract/lib/merkle');
const { belongsTo, openTimestampFile, readStatement, sha256 } = require('../scripts/check-proof');

const HOUR = 3600000;
const LATE = 36 * HOUR;
const READ_AT_ONCE = 20;
// Everything that can be done to a batch, except a buyer's claim: that entry holds the scratch code.
const PROVABLE = ['createBatch', 'recordStep', 'activateUnits', 'finishBottling', 'dispatchLot', 'receiveLot', 'rejectLot', 'cancelDispatch', 'recallBatch'];

const dayIn = (date) => date.toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });
const hashOf = (text) => sha256(text).toString('hex');
const rootFor = (digests) => (digests.length ? rootOf(levels(digests.map((d) => Buffer.from(d, 'hex')))) : 'none');

// Each statement names the one before it, so holding one pins down every earlier day.
const statement = ({ day, madeAt, from, height, entries, tip, root, previous }) => `Trace ledger fingerprint
version: 1
day: ${day}
made at: ${madeAt}
first new block: ${from}
blocks in total: ${height}
new entries: ${entries}
last block: ${tip}
entries root: ${root}
previous statement: ${previous}
`;

function createAnchors({ db, ledger, timestamps = null, now = () => new Date() }) {
    db.exec(`CREATE TABLE IF NOT EXISTS anchors (day TEXT PRIMARY KEY, first_block INTEGER NOT NULL, height INTEGER NOT NULL, entries INTEGER NOT NULL,
        statement TEXT NOT NULL, proof BLOB NOT NULL, made_at TEXT NOT NULL, bitcoin_block INTEGER, bitcoin_at TEXT)`);
    const all = () => db.prepare('SELECT * FROM anchors ORDER BY height, day').all();
    let checked = false;
    let mismatch = null;
    let failure = null;
    let running = null;

    // Reads the whole ledger again from the node and rebuilds every statement made so far.
    async function audit() {
        const user = ledger.publicUser();
        const { height, hash: tip } = await ledger.chainInfo(user);
        const wrong = (message) => { throw Object.assign(new Error(message), { mismatch: true }); };
        const made = all();
        const blocks = [];
        for (let n = 0; n < height; n += READ_AT_ONCE) {
            blocks.push(...await Promise.all(Array.from({ length: Math.min(READ_AT_ONCE, height - n) }, (_, i) => ledger.block(user, n + i, true))));
        }
        blocks.forEach((b, i) => {
            if (!b.contentsMatch || (i && b.previousHash !== blocks[i - 1].hash)) wrong(`Block ${i} does not match its neighbours`);
        });
        if (blocks.at(-1).hash !== tip) wrong('The last block does not match the ledger\'s own record of it');
        const describe = (from, to) => {
            const digests = blocks.slice(from, to).flatMap((b) => b.transactions.map((x) => x.digest));
            return { from, height: to, entries: digests.length, tip: blocks[to - 1].hash, root: rootFor(digests) };
        };
        let previous = 'none';
        let from = 0;
        for (const a of made) {
            if (a.height > height) wrong(`The ledger is shorter than it was on ${a.day}`);
            if (statement({ ...describe(from, a.height), day: a.day, madeAt: a.made_at, previous }) !== a.statement) wrong(`The ledger no longer matches the fingerprint of ${a.day}`);
            try {
                openTimestampFile(Buffer.from(a.proof), a.statement);
            } catch (error) {
                wrong(`The stored proof of ${a.day} is damaged: ${error.message}`);
            }
            previous = hashOf(a.statement);
            from = a.height;
        }
        return { ...describe(from, height), previous };
    }

    async function publish() {
        const day = dayIn(now());
        const due = !db.prepare('SELECT 1 FROM anchors WHERE day = ?').get(day);
        if (!due && checked && !mismatch) return;
        const next = await audit();
        checked = true;
        mismatch = null;
        if (!due) return;
        const madeAt = now().toISOString();
        const text = statement({ ...next, day, madeAt });
        const proof = await timestamps.stamp(text);
        db.prepare('INSERT INTO anchors (day, first_block, height, entries, statement, proof, made_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(day, next.from, next.height, next.entries, text, proof, madeAt);
        console.log(`Fingerprint of ${day} sent to be timestamped: ${next.height} blocks, ${hashOf(text)}`);
    }

    async function collect() {
        const problems = [];
        for (const a of all().filter((x) => x.bitcoin_block === null)) {
            try {
                const found = await timestamps.collect(a.statement, Buffer.from(a.proof));
                if (!found) continue;
                db.prepare('UPDATE anchors SET proof = ?, bitcoin_block = ?, bitcoin_at = ? WHERE day = ?').run(found.file, found.height, found.at, a.day);
                console.log(`Fingerprint of ${a.day} is in Bitcoin block ${found.height}`);
            } catch (error) {
                problems.push(`${a.day}: ${error.message}`);
            }
        }
        if (problems.length) throw new Error(problems.join('; '));
    }

    async function runOnce() {
        const problems = [];
        for (const step of [publish, collect]) {
            try {
                await step();
            } catch (error) {
                console.error(`Daily fingerprint, ${step.name}:`, error);
                if (error.mismatch) mismatch = error.message;
                else problems.push(error.message);
            }
        }
        failure = problems.join('; ') || null;
    }

    const api = {
        on: Boolean(timestamps),
        audit,
        run: () => {
            running ??= runOnce().finally(() => { running = null; });
            return running;
        },
        start() {
            const loop = () => api.run().finally(() => { setTimeout(loop, HOUR).unref(); });
            return loop();
        },
        file: (day) => db.prepare('SELECT statement, proof FROM anchors WHERE day = ?').get(day) ?? null,
        // Safe for anyone to see.
        published: () => ({
            on: api.on, broken: Boolean(mismatch),
            days: all().reverse().map((a) => ({
                day: a.day, madeAt: a.made_at, firstBlock: a.first_block, height: a.height, fingerprint: hashOf(a.statement), bitcoinBlock: a.bitcoin_block, bitcoinAt: a.bitcoin_at,
            })),
        }),
        // For whoever runs Trace: what needs attention, or null.
        problem() {
            if (mismatch) return mismatch;
            if (!api.on) return 'The daily fingerprint is off. Start the server with ANCHOR=on';
            if (failure) return failure;
            const made = all();
            const since = made.findLast((a) => a.bitcoin_block !== null) ?? made[0];
            return since && now() - new Date(since.made_at) > LATE ? 'Nothing has reached Bitcoin for more than 36 hours' : null;
        },
        // Everything on the ledger about one batch and its lots, each entry with its path to a published statement.
        async proof(user, batch) {
            const made = all();
            const { height } = await ledger.chainInfo(user);
            const covered = made.at(-1)?.height ?? 0;
            const out = { format: 'trace-batch-proof-1', batch, madeAt: now().toISOString(), statements: [], entries: [], waiting: 0, leftOut: 0 };
            const about = (x) => x.workspace === user.workspace && belongsTo(batch, x.subject);
            const numbers = Array.from({ length: height }, (_, n) => n);
            const blocks = [];
            while (numbers.length) blocks.push(...await Promise.all(numbers.splice(0, READ_AT_ONCE).map((n) => ledger.block(user, n))));
            for (const a of made) {
                const within = blocks.slice(a.first_block, a.height);
                const leaves = within.flatMap((b) => b.transactions.map((x, position) => ({ ...x, block: b.number, position })));
                const wanted = leaves.map((x, i) => [x, i]).filter(([x]) => PROVABLE.includes(x.action) && about(x));
                if (!wanted.length) continue;
                const tree = levels(leaves.map((x) => Buffer.from(x.digest, 'hex')));
                if (rootOf(tree) !== readStatement(a.statement)['entries root']) throw new Error(`The ledger no longer matches the fingerprint of ${a.day}`);
                out.statements.push({ text: a.statement, timestamp: Buffer.from(a.proof).toString('base64') });
                for (const [x, i] of wanted) {
                    out.entries.push({
                        block: x.block, position: x.position, code: x.code, statement: out.statements.length - 1, path: proofFor(tree, i),
                        envelope: Buffer.from((await ledger.envelopes(user, x.block))[x.position]).toString('base64'),
                    });
                }
            }
            for (const b of blocks) {
                for (const x of b.transactions.filter(about)) {
                    if (x.action === 'claimUnit') out.leftOut += 1;
                    else if (b.number >= covered && PROVABLE.includes(x.action)) out.waiting += 1;
                }
            }
            return out;
        },
    };
    return api;
}

module.exports = { createAnchors };
