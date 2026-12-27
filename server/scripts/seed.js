'use strict';

// Loads fictional demo businesses. Safe to run twice: anything already on the ledger is skipped.
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const ledger = require('../ledger');

const PEOPLE = [
    ['WANJIKU-FARM', 'Wanjiku Farm', 'FARMER', 'Nyeri'],
    ['MLIMA-COOP', 'Mlima Growers Co-operative', 'COOPERATIVE', 'Nyeri'],
    ['SAFI-MILLS', 'Safi Mills', 'PROCESSOR', 'Kiambu'],
    ['TWIGA-DISTILLERS', 'Twiga Hill Distillers', 'MANUFACTURER', 'Machakos'],
    ['BARABARA-MOVERS', 'Barabara Distributors', 'DISTRIBUTOR', 'Nairobi'],
    ['MAMA-ATIENO', 'Mama Atieno Wines & Spirits', 'RETAILER', 'Kisumu'],
];
const enrol = path.join(__dirname, '..', '..', 'network', 'enrol.sh');

async function main() {
    for (const args of [['regulator', 'kra-officer'], ['public'], ['line', 'TWIGA-DISTILLERS'], ...PEOPLE.map(([id]) => ['participant', id])]) {
        execFileSync(enrol, args, { stdio: 'inherit' });
    }
    const officer = ledger.users().find((u) => u.type === 'regulator');
    const known = new Set((await ledger.query(officer, 'listParticipants')).map((p) => p.id));
    // Sent together so they share a block; Fabric cuts one every two seconds.
    await Promise.all(PEOPLE.filter(([id]) => !known.has(id)).map(async ([id, name, kind, county]) => {
        await ledger.submit(officer, 'registerParticipant', {
            id, name, kind, county, mspId: 'Org2MSP', licence: `DEMO-${id}`, licenceExpires: '2027-12-31',
        });
        console.log(`registered ${id}`);
    }));
}

main().then(() => process.exit(0), (error) => {
    console.error(error);
    process.exit(1);
});
