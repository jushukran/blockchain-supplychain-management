'use strict';

// Reads every block again and compares the ledger with every daily fingerprint made so far. Changes nothing.
const path = require('node:path');
const { createAnchors } = require('../server/anchor');
const labels = require('../server/labels');
const ledger = require('../server/ledger');

async function main() {
    const anchors = createAnchors({ db: labels.open(path.join(__dirname, '..', 'server', 'data', 'trace.db')), ledger });
    const { height, tip } = await anchors.audit();
    console.log(`The ledger is whole: ${height} blocks, last ${tip}. It matches all ${anchors.published().days.length} daily fingerprints.`);
}

main().then(() => process.exit(0), (error) => {
    console.error(`FAILED: ${error.message}`);
    process.exit(1);
});
