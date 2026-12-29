'use strict';

// Loads fictional demo businesses. Safe to run twice: anything already on the ledger is skipped.
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createAccounts } = require('../accounts');
const labels = require('../labels');
const ledger = require('../ledger');
const { createPlaces } = require('../places');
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

// One made-up person per demo identity. Passwords are random and stay in the wallet folder, which git ignores.
const LOGINS = path.join(__dirname, '..', '..', 'network', 'wallet', 'demo-logins.txt');
async function demoLogins() {
    const accounts = createAccounts(labels.open(path.join(__dirname, '..', 'data', 'trace.db')));
    const taken = new Set(accounts.list().map((a) => a.username));
    for (const { name, type } of ledger.users().filter((u) => u.type !== 'public')) {
        const username = name.toLowerCase();
        if (taken.has(username)) continue;
        const password = crypto.randomBytes(9).toString('base64url');
        const id = accounts.add({ username, name: `Demo ${username}`, identity: name, admin: type !== 'line' });
        await accounts.accept(accounts.invite(id), password);
        fs.appendFileSync(LOGINS, `${username} ${password}\n`, { mode: 0o600 });
        console.log(`added the sign-in ${username}`);
    }
}

async function demoTemplates(officer) {
    const known = new Set((await ledger.query(officer, 'listTemplates')).map((t) => t.id));
    const presets = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'presets.json'), 'utf8'));
    await Promise.all(presets.filter((p) => !known.has(p.id)).map(async (p) => {
        await ledger.submit(officer, 'saveTemplate', p);
        console.log(`added the template ${p.id}`);
    }));
}

// A made-up coffee journey, so the map has something to show. Towns are real, the yards and dates are not.
async function demoJourney() {
    const [F, C, M, R] = ['WANJIKU-FARM', 'MLIMA-COOP', 'SAFI-MILLS', 'MAMA-ATIENO'].map(ledger.identity);
    if ((await ledger.query(F, 'listBatches')).some((b) => b.id === 'DEMO-CHERRY')) return;
    const places = createPlaces(labels.open(path.join(__dirname, '..', 'data', 'trace.db')));
    const place = async (user, name, type, area, lat, lng) => {
        const made = places.add(user.participant, { name, lat, lng });
        await ledger.submit(user, 'registerPlace', { ...made, type, area });
        return { place: made.id };
    };
    const [farm, station, mill, shop] = await Promise.all([
        place(F, 'Wanjiku upper field', 'FARM', 'Nyeri, Kenya', -0.4801, 37.1276),
        place(C, 'Mlima washing station', 'PLANT', 'Nyeri, Kenya', -0.4246, 36.9514),
        place(M, 'Safi roastery', 'PLANT', 'Kiambu, Kenya', -1.1714, 36.8356),
        place(R, 'Mama Atieno shop', 'SHOP', 'Kisumu, Kenya', -0.0917, 34.768),
    ]);
    const batch = (user, id, product, quantity, producedOn, where, inputs = []) => ledger.submit(user, 'createBatch', {
        id, category: 'PRODUCE', unit: 'GRAM', product, quantity, producedOn, origin: 'Nyeri', where, inputs,
    });
    const step = (user, lot, name, startedAt, endedAt, where, note = '') => ledger.submit(user, 'recordStep', lot, {
        name, startedAt: `2026-12-${startedAt}:00.000Z`, endedAt: `2026-12-${endedAt}:00.000Z`, where, note,
    });
    const move = async (lot, from, to, quantity, sent, received) => {
        const { id } = await ledger.submit(from, 'dispatchLot', lot, to.participant, quantity, JSON.stringify(sent));
        await ledger.submit(to, 'receiveLot', id, '', JSON.stringify(received));
    };
    await batch(F, 'DEMO-CHERRY', 'Coffee cherry', 500000, '2026-12-02', farm);
    await step(F, 'DEMO-CHERRY', 'Harvesting', '02T04:00', '02T13:00', farm, 'Ripe cherries only');
    await move('DEMO-CHERRY', F, C, 500000, farm, station);
    await step(C, 'DEMO-CHERRY', 'Washing', '03T05:00', '03T11:00', station);
    await step(C, 'DEMO-CHERRY', 'Drying', '04T04:00', '14T14:00', station, 'Raised beds, turned daily');
    await batch(C, 'DEMO-GREEN', 'Green coffee', 90000, '2026-12-15', station, [{ lotId: 'DEMO-CHERRY', quantity: 500000 }]);
    await move('DEMO-GREEN', C, M, 90000, station, mill);
    await step(M, 'DEMO-GREEN', 'Roasting', '18T06:00', '18T09:30', mill, 'Medium roast');
    await batch(M, 'DEMO-COFFEE', 'Roasted coffee', 75000, '2026-12-18', mill, [{ lotId: 'DEMO-GREEN', quantity: 90000 }]);
    await step(M, 'DEMO-COFFEE', 'Packing', '19T06:00', '19T10:00', mill);
    await move('DEMO-COFFEE', M, R, 75000, mill, shop);
    console.log('added the demo journey: trace DEMO-COFFEE');
}

async function main() {
    for (const args of [['regulator', 'kra-officer'], ['public'], ['line', 'TWIGA-DISTILLERS'], ['line', 'SAFI-MILLS'], ...PEOPLE.map(([id]) => ['participant', id])]) {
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
    await demoLogins();
    await demoTemplates(officer);
    await demoJourney();
}

main().then(() => process.exit(0), (error) => {
    console.error(error);
    process.exit(1);
});
