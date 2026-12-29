'use strict';

// Sends one file to a Backblaze B2 bucket. The key it uses can add files. The bucket's own lock stops them being deleted.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

async function answer(res, what) {
    const text = await res.text();
    if (!res.ok) throw new Error(`${what} answered ${res.status}: ${text.slice(0, 200)}`);
    return JSON.parse(text);
}

async function sha1Of(file) {
    const hash = crypto.createHash('sha1');
    for await (const part of fs.createReadStream(file)) hash.update(part);
    return hash.digest('hex');
}

async function upload(file, { B2_KEY_ID, B2_KEY, B2_BUCKET_ID, B2_API = 'https://api.backblazeb2.com' }) {
    if (!B2_KEY_ID || !B2_KEY || !B2_BUCKET_ID) throw new Error('B2_KEY_ID, B2_KEY and B2_BUCKET_ID are not all set');
    const account = await answer(await fetch(`${B2_API}/b2api/v3/b2_authorize_account`, {
        headers: { Authorization: `Basic ${Buffer.from(`${B2_KEY_ID}:${B2_KEY}`).toString('base64')}` }, signal: AbortSignal.timeout(30000),
    }), 'Backblaze sign-in');
    const sha1 = await sha1Of(file);
    const { size } = fs.statSync(file);
    let last;
    // Backblaze asks clients to fetch a new upload address and try again when one is busy.
    for (let attempt = 1; attempt <= 5; attempt += 1) {
        try {
            const target = await answer(await fetch(`${account.apiInfo.storageApi.apiUrl}/b2api/v3/b2_get_upload_url`, {
                method: 'POST', headers: { Authorization: account.authorizationToken }, body: JSON.stringify({ bucketId: B2_BUCKET_ID }), signal: AbortSignal.timeout(30000),
            }), 'Backblaze upload address');
            const saved = await answer(await fetch(target.uploadUrl, {
                method: 'POST', body: await fs.openAsBlob(file), signal: AbortSignal.timeout(3600000),
                headers: {
                    Authorization: target.authorizationToken, 'X-Bz-File-Name': encodeURIComponent(path.basename(file)),
                    'Content-Type': 'application/octet-stream', 'X-Bz-Content-Sha1': sha1,
                },
            }), 'Backblaze upload');
            if (saved.contentSha1 !== sha1 || saved.contentLength !== size) throw new Error('Backblaze stored something different from what was sent');
            return saved;
        } catch (error) {
            last = error;
            await new Promise((r) => { setTimeout(r, 1000 * attempt); });
        }
    }
    throw last;
}

if (require.main === module) {
    upload(process.argv[2], process.env).then(() => console.log(`Uploaded ${path.basename(process.argv[2])}`), (error) => {
        console.error(`Upload failed: ${error.message}`);
        process.exitCode = 1;
    });
}

module.exports = { upload };
