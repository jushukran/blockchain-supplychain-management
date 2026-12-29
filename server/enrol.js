'use strict';

const { execFile } = require('node:child_process');
const path = require('node:path');
const { promisify } = require('node:util');

const run = promisify(execFile);
const SCRIPT = path.join(__dirname, '..', 'network', 'enrol.sh');

// One at a time: they share the certificate authority's admin folder. Anyone already enrolled is left alone,
// so a step that failed half way can simply be tried again.
let last = Promise.resolve();
function enrol(kind, name, workspace) {
    const next = last.then(() => run(SCRIPT, [kind, name, workspace], { timeout: 30000 }));
    last = next.catch(() => {});
    return next.catch((error) => {
        console.error(`Could not issue a ${kind} certificate for ${workspace || 'the original workspace'}/${name}:`, error.stderr || error);
        throw Object.assign(new Error('The certificate could not be issued. Try again'), { status: 503 });
    });
}

module.exports = { enrol };
