'use strict';

// Plays the platform administrator's phone in a rehearsal: secondStep.js set-up|sign-in <file that stands in for the phone>
const fs = require('node:fs');
const path = require('node:path');
const { codeAt, unbase32 } = require('../../server/secondStep');

const LOGINS = path.join(__dirname, '..', '..', 'network', 'wallet', 'demo-logins.txt');
const [action, phone] = process.argv.slice(2);
let cookie = '';

async function call(url, body) {
    const res = await fetch(`http://127.0.0.1:8095/api${url}`, {
        method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body && JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(`${url} answered ${res.status}: ${data.error}`);
    if (res.headers.get('set-cookie')) [cookie] = res.headers.get('set-cookie').split(';');
    return data;
}

async function main() {
    const [username, password] = fs.readFileSync(LOGINS, 'utf8').split('\n').map((l) => l.split(' ')).find(([name]) => name === 'platform');
    const { next } = await call('/auth/signin', { username, password });
    const now = Math.floor(Date.now() / 30000);
    if (action === 'set-up' && next === 'setup') {
        const { key } = await call('/auth/setup', {});
        await call('/auth/setup/confirm', { code: codeAt(unbase32(key), now) });
        fs.writeFileSync(phone, key, { mode: 0o600 });
    } else if (action === 'sign-in' && next === 'code') {
        await call('/auth/code', { code: codeAt(unbase32(fs.readFileSync(phone, 'utf8')), now) });
    } else {
        throw new Error(`Asked to ${action}, but the server wants: ${next ?? 'only a password'}`);
    }
    await call('/workspaces');
    console.log(`second step: ${action} worked`);
}

main().catch((error) => {
    console.error(error.message);
    process.exit(1);
});
