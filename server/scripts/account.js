'use strict';

// Makes the first administrator, or a new link for one who is locked out. Everyone else is invited from the console.
const path = require('node:path');
const { createAccounts } = require('../accounts');
const labels = require('../labels');
const ledger = require('../ledger');
const { PLATFORM } = require('../signin');

const [command, username, identity, ...name] = process.argv.slice(2);
const publicUrl = (process.env.PUBLIC_URL || 'http://localhost:8095').replace(/\/$/, '');

function main() {
    const accounts = createAccounts(labels.open(path.join(__dirname, '..', 'data', 'trace.db')));
    let id;
    if (command === 'admin' && name.length) {
        if (!ledger.identity(identity)) throw new Error(`${identity} has no certificate. Run network/enrol.sh first`);
        id = accounts.add({ username, name: name.join(' '), identity, admin: true });
    } else if (command === 'platform' && identity) {
        id = accounts.add({ username, name: [identity, ...name].join(' '), identity: PLATFORM, admin: true });
    } else if (command === 'reset' && username) {
        id = accounts.list().find((a) => a.username === username.toLowerCase())?.id;
        if (!id) throw new Error(`There is no sign-in called ${username}`);
        accounts.setDisabled(id, false);
    } else if (command === 'reset-code' && username) {
        id = accounts.list().find((a) => a.username === username.toLowerCase())?.id;
        if (!id) throw new Error(`There is no sign-in called ${username}`);
        accounts.resetSecondStep(id);
        console.log(`The second step of ${username} is off, and they are signed out. Their password is unchanged.`);
        return;
    } else {
        throw new Error('usage: account.js platform <username> <full name> | admin <username> <identity> <full name> | reset <username> | reset-code <username>');
    }
    console.log(`Works once, for 3 days:\n${publicUrl}/#invite=${accounts.invite(id)}`);
}

try {
    main();
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
