'use strict';

// Stands in for Backblaze and healthchecks.io in tests. Keeps uploads in a folder and pings in a file.
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

function fakeOutside(folder, { busyOnce = false, damage = false } = {}) {
    let busy = busyOnce;
    const server = http.createServer((req, res) => {
        const parts = [];
        req.on('data', (d) => parts.push(d));
        req.on('end', () => {
            const body = Buffer.concat(parts);
            const base = `http://127.0.0.1:${server.address().port}`;
            const reply = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
            if (req.url.startsWith('/ping')) {
                fs.appendFileSync(path.join(folder, 'pings.txt'), `${req.url} ${body}\n`);
                return reply(200, {});
            }
            if (req.url === '/b2api/v3/b2_authorize_account') {
                if (req.headers.authorization !== `Basic ${Buffer.from('test-id:test-key').toString('base64')}`) return reply(401, { code: 'bad_auth_token' });
                return reply(200, { authorizationToken: 'account', apiInfo: { storageApi: { apiUrl: base } } });
            }
            if (req.url === '/b2api/v3/b2_get_upload_url') {
                if (req.headers.authorization !== 'account' || JSON.parse(body).bucketId !== 'test-bucket') return reply(401, { code: 'unauthorized' });
                return reply(200, { uploadUrl: `${base}/upload`, authorizationToken: 'upload' });
            }
            if (busy) {
                busy = false;
                return reply(503, { code: 'service_unavailable' });
            }
            const sha1 = crypto.createHash('sha1').update(body).digest('hex');
            if (req.headers.authorization !== 'upload' || req.headers['x-bz-content-sha1'] !== sha1 || Number(req.headers['content-length']) !== body.length) return reply(400, { code: 'bad_request' });
            fs.writeFileSync(path.join(folder, path.basename(decodeURIComponent(req.headers['x-bz-file-name']))), body);
            return reply(200, { contentSha1: damage ? 'wrong' : sha1, contentLength: body.length });
        });
    });
    return server;
}

if (require.main === module) fakeOutside(process.argv[2]).listen(8099, '127.0.0.1');

module.exports = { fakeOutside };
