'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const grpc = require('@grpc/grpc-js');
const { CommitError, EndorseError, connect, hash, signers } = require('@hyperledger/fabric-gateway');

const NETWORK = path.join(__dirname, '..', 'network');
const ORGS = path.join(NETWORK, '.fabric/fabric-samples/test-network/organizations/peerOrganizations');
const WALLET = path.join(NETWORK, 'wallet');
const PEERS = { org1: 'localhost:7051', org2: 'localhost:9051' };

const clients = {};
const contracts = new Map();

function clientFor(org) {
    if (!clients[org]) {
        const host = `peer0.${org}.trace.test`;
        const ca = fs.readFileSync(path.join(ORGS, `${org}.trace.test/peers/${host}/tls/ca.crt`));
        clients[org] = new grpc.Client(PEERS[org], grpc.credentials.createSsl(ca), { 'grpc.ssl_target_name_override': host });
    }
    return clients[org];
}

function contractFor(user) {
    if (!contracts.has(user.name)) {
        const dir = path.join(WALLET, user.name);
        const gateway = connect({
            client: clientFor(user.org),
            identity: { mspId: user.mspId, credentials: fs.readFileSync(path.join(dir, 'cert.pem')) },
            signer: signers.newPrivateKeySigner(crypto.createPrivateKey(fs.readFileSync(path.join(dir, 'key.pem')))),
            hash: hash.sha256,
            evaluateOptions: () => ({ deadline: Date.now() + 5000 }),
            endorseOptions: () => ({ deadline: Date.now() + 15000 }),
            submitOptions: () => ({ deadline: Date.now() + 5000 }),
            commitStatusOptions: () => ({ deadline: Date.now() + 30000 }),
        });
        contracts.set(user.name, gateway.getNetwork('trace').getContract('trace'));
    }
    return contracts.get(user.name);
}

const decode = (bytes) => JSON.parse(Buffer.from(bytes).toString('utf8'));

// A rejection by the contract arrives inside the gRPC details as "chaincode response 500, <message>".
function contractMessage(error) {
    for (const d of error.details || []) {
        const match = /chaincode response 500, (.*)/s.exec(d.message || '');
        if (match) return match[1];
    }
    return null;
}

async function run(user, submit, fn, args) {
    const contract = contractFor(user);
    const strings = args.map((a) => (typeof a === 'object' ? JSON.stringify(a) : String(a)));
    for (let attempt = 1; ; attempt += 1) {
        try {
            return decode(submit ? await contract.submitTransaction(fn, ...strings) : await contract.evaluateTransaction(fn, ...strings));
        } catch (error) {
            const message = contractMessage(error);
            if (message) throw Object.assign(new Error(message), { status: 400 });
            // Commit codes 11 and 12: someone changed the same record first. Endorse code 10: one peer was a block behind.
            const stale = (error instanceof CommitError && [11, 12].includes(error.code))
                || (error instanceof EndorseError && error.code === grpc.status.ABORTED);
            if (stale && attempt < 4) {
                await new Promise((r) => { setTimeout(r, 50 * attempt); });
                continue;
            }
            throw error;
        }
    }
}

// Re-read on every call so a newly enrolled user works without a restart.
function users() {
    if (!fs.existsSync(WALLET)) return [];
    return fs.readdirSync(WALLET)
        .map((name) => path.join(WALLET, name, 'identity.json'))
        .filter((file) => fs.existsSync(file))
        .map((file) => JSON.parse(fs.readFileSync(file, 'utf8')))
        // Identities enrolled before bottling-line logins existed have no participant field.
        .map((u) => ({ ...u, participant: u.participant ?? (u.type === 'participant' ? u.name : '') }));
}

function userByToken(token) {
    const given = crypto.createHash('sha256').update(token).digest();
    return users().find((u) => u.type !== 'public'
        && crypto.timingSafeEqual(given, crypto.createHash('sha256').update(u.token).digest()));
}

const publicUser = () => users().find((u) => u.type === 'public');

module.exports = {
    query: (user, fn, ...args) => run(user, false, fn, args),
    submit: (user, fn, ...args) => run(user, true, fn, args),
    users, userByToken, publicUser,
};
