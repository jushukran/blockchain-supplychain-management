'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fakeOutside } = require('../../ops/test/fakeOutside');
const { upload } = require('../../ops/upload');
const { start } = require('./setup');

async function bucket(t, options) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-ops-'));
    const server = fakeOutside(dir, options).listen(0, '127.0.0.1');
    await new Promise((r) => { server.once('listening', r); });
    t.after(() => {
        server.close();
        fs.rmSync(dir, { recursive: true });
    });
    const file = path.join(dir, 'source.age');
    fs.writeFileSync(file, crypto.randomBytes(3000000));
    return { dir, file, env: { B2_KEY_ID: 'test-id', B2_KEY: 'test-key', B2_BUCKET_ID: 'test-bucket', B2_API: `http://127.0.0.1:${server.address().port}` } };
}

test('a backup is uploaded whole, and tried again when Backblaze is busy', async (t) => {
    const b = await bucket(t, { busyOnce: true });
    const original = fs.readFileSync(b.file);
    const out = fs.mkdtempSync(path.join(b.dir, 'out-'));
    const copy = path.join(out, 'trace-full-1.age');
    fs.copyFileSync(b.file, copy);
    await upload(copy, b.env);
    assert.equal(fs.readFileSync(path.join(b.dir, 'trace-full-1.age')).equals(original), true);
});

test('an upload that did not work is an error, never silence', async (t) => {
    const b = await bucket(t);
    await assert.rejects(upload(b.file, { ...b.env, B2_KEY: 'wrong' }), /401/);
    await assert.rejects(upload(b.file, { ...b.env, B2_KEY: '' }), /not all set/);
});

test('the health check says whether the ledger answers, and nothing else', async (t) => {
    t.mock.method(console, 'error', () => {});
    const s = await start(t);
    s.ledger.chainInfo = async () => ({ height: 3, hash: 'x' });
    assert.deepEqual(await s.http('/health'), { ledger: true, fingerprint: false });
    s.ledger.chainInfo = async () => { throw new Error('14 UNAVAILABLE: 127.0.0.1:7051'); };
    assert.deepEqual(await s.http('/health', { expect: 503 }), { ledger: false });
});
