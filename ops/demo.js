'use strict';

// Shows Trace to someone over a temporary public link: node ops/demo.js [hours]
// Ctrl-C ends it. It works on a copy of the database, but new entries do go on this computer's ledger.
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { setTimeout: sleep } = require('node:timers/promises');
const { DatabaseSync, backup } = require('node:sqlite');
const { createAnchors } = require('../server/anchor');
const { createApp } = require('../server/app');
const labels = require('../server/labels');
const ledger = require('../server/ledger');
const { openKey } = require('../server/secondStep');
const { PLATFORM } = require('../server/signin');

const PORT = 8097;
const DATA = path.join(__dirname, '..', 'server', 'data');
const COPY = path.join(DATA, 'demo.db');
const hours = Math.min(Number(process.argv[2]) || 4, 12);
const remove = () => ['', '-wal', '-shm'].forEach((end) => fs.rmSync(COPY + end, { force: true }));

function openTunnel(onExit) {
    // Without --inspect=false, ngrok keeps every request, passwords included, on a page of its own on this computer.
    const tunnel = spawn('ngrok', ['http', String(PORT), '--inspect=false', '--log=stdout', '--log-format=json'], { stdio: ['ignore', 'pipe', 'inherit'] });
    const address = new Promise((resolve, reject) => {
        let problem = 'no reason given';
        const late = setTimeout(() => reject(new Error(`ngrok gave no address within 30 seconds: ${problem}`)), 30000);
        readline.createInterface({ input: tunnel.stdout }).on('line', (line) => {
            let entry;
            try {
                entry = JSON.parse(line);
            } catch (error) {
                console.error(`ngrok: ${line.slice(0, 300)}`);
                return;
            }
            if (entry.err && entry.err !== '<nil>') problem = entry.err;
            if (entry.msg !== 'started tunnel') return;
            clearTimeout(late);
            resolve(entry.url);
        });
        tunnel.on('error', (error) => reject(new Error(error.code === 'ENOENT' ? 'ngrok is not installed. Run: brew install ngrok' : error.message)));
        tunnel.on('exit', () => {
            clearTimeout(late);
            reject(new Error(`ngrok closed: ${problem}`));
            onExit();
        });
    });
    // Whatever ends this program, the way in from outside must not outlive it.
    process.on('exit', () => tunnel.kill());
    return { address, close: () => tunnel.kill() };
}

// Being given an address doesn't mean it works, so the link is only shown once Trace answers through it.
async function reachable(address) {
    let last;
    for (let i = 0; i < 10; i++) {
        try {
            const res = await fetch(`${address}/api/health`, { signal: AbortSignal.timeout(5000) });
            if ((await res.json()).ledger === true) return;
            last = `answered ${res.status}`;
        } catch (error) {
            last = error.cause?.code || error.message;
        }
        await sleep(3000);
    }
    throw new Error(`${address} does not reach Trace (${last})`);
}

async function main() {
    await ledger.ready();
    remove();
    const real = new DatabaseSync(path.join(DATA, 'trace.db'), { readOnly: true });
    await backup(real, COPY);
    real.close();
    const db = labels.open(COPY);
    db.prepare('DELETE FROM sessions').run();
    // The same key, so an owner's usual app works here too.
    const signInKey = openKey(ledger.SIGN_IN_KEY, db);
    // Anything set up on the copy would be gone tomorrow, and would leave a dead entry in someone's app.
    const setupClosed = 'The second step can\'t be changed in this demo. If your sign-in needs one, set it up in Trace itself first, then start the demo again';
    // Whoever has the link reaches the sign-in page, so the account that can open and suspend workspaces isn't there.
    db.prepare("UPDATE accounts SET disabled = 1, password = NULL WHERE identity = ?").run(PLATFORM);

    let ended = false;
    let server;
    let tunnel;
    const end = (why) => {
        if (ended) return;
        ended = true;
        tunnel?.close();
        server?.close();
        server?.closeAllConnections();
        db.close();
        remove();
        console.log(`\nThe demo is over (${why}). The link no longer works.`);
        process.exit(0);
    };
    process.on('SIGINT', () => end('you stopped it'));
    process.on('SIGTERM', () => end('stopped'));
    process.on('SIGHUP', () => end('its window was closed'));

    let opened = false;
    tunnel = openTunnel(() => opened && end('the tunnel closed'));
    const publicUrl = await tunnel.address;
    opened = true;
    const enrol = async () => { throw Object.assign(new Error('Adding businesses is switched off in the demo'), { status: 403 }); };
    server = createApp({ ledger, enrol, db, publicUrl, signInKey, setupClosed, anchors: createAnchors({ db, ledger }), trustProxy: 1 }).listen(PORT, '127.0.0.1');
    await once(server, 'listening');
    await reachable(publicUrl);
    // Keeps the Mac from falling asleep while the demo runs. Closing the lid still ends it.
    if (process.platform === 'darwin') spawn('caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' }).on('error', (e) => console.error('This Mac may fall asleep:', e.message));
    console.log(`\nTrace demo: ${publicUrl}\nIt closes by itself in ${hours} hours. Press Ctrl-C to close it now.\n`);
    setTimeout(() => end(`${hours} hours are up`), hours * 3600000);
}

main().catch((error) => {
    console.error(`The demo did not start: ${error.message}`);
    remove();
    process.exit(1);
});
