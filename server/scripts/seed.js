'use strict';

// Loads fictional demo businesses. Safe to run twice: anything already on the ledger is skipped.
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const ledger = require('../ledger');
const labelFile = require('../labelFile.mjs');

const PEOPLE = [
    ['WANJIKU-FARM', 'Wanjiku Farm', 'FARMER', 'Nyeri'],
    ['MLIMA-COOP', 'Mlima Growers Co-operative', 'COOPERATIVE', 'Nyeri'],
    ['SAFI-MILLS', 'Safi Mills', 'PROCESSOR', 'Kiambu'],
    ['TWIGA-DISTILLERS', 'Twiga Hill Distillers', 'MANUFACTURER', 'Machakos'],
    ['BARABARA-MOVERS', 'Barabara Distributors', 'DISTRIBUTOR', 'Nairobi'],
    ['MAMA-ATIENO', 'Mama Atieno Wines & Spirits', 'RETAILER', 'Kisumu'],
];
const enrol = path.join(__dirname, '..', '..', 'network', 'enrol.sh');

// The demo print shop's key. A real printer makes its own on the /printer page and never shares it.
const PRINTER_DIR = path.join(__dirname, '..', '..', 'network', 'wallet', 'CHAPA-PRINTERS');
async function printerKey() {
    const publicFile = path.join(PRINTER_DIR, 'public-key.txt');
    if (!fs.existsSync(publicFile)) {
        const passphrase = crypto.randomBytes(12).toString('hex');
        const { publicKey, keyFile } = await labelFile.createKey(passphrase);
        fs.mkdirSync(PRINTER_DIR, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(PRINTER_DIR, 'printer-key.age'), keyFile, { mode: 0o600 });
        fs.writeFileSync(path.join(PRINTER_DIR, 'passphrase.txt'), passphrase, { mode: 0o600 });
        fs.writeFileSync(publicFile, publicKey);
    }
    return fs.readFileSync(publicFile, 'utf8');
}

async function main() {
    for (const args of [['regulator', 'kra-officer'], ['public'], ['line', 'TWIGA-DISTILLERS'], ...PEOPLE.map(([id]) => ['participant', id])]) {
        execFileSync(enrol, args, { stdio: 'inherit' });
    }
    const officer = ledger.users().find((u) => u.type === 'regulator');
    const known = new Set((await ledger.query(officer, 'listParticipants')).map((p) => p.id));
    const publicKey = await printerKey();
    const everyone = [...PEOPLE, ['CHAPA-PRINTERS', 'Chapa Label Printers', 'PRINTER', 'Nairobi']];
    // Sent together so they share a block; Fabric cuts one every two seconds.
    await Promise.all(everyone.filter(([id]) => !known.has(id)).map(async ([id, name, kind, county]) => {
        await ledger.submit(officer, 'registerParticipant', {
            id, name, kind, county, mspId: 'Org2MSP', licence: `DEMO-${id}`, licenceExpires: '2027-12-31', ...(kind === 'PRINTER' && { publicKey }),
        });
        console.log(`registered ${id}`);
    }));
}

main().then(() => process.exit(0), (error) => {
    console.error(error);
    process.exit(1);
});
