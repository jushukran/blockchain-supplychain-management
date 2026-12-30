'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const grpc = require('@grpc/grpc-js');
const { CommitError, EndorseError, connect, hash, signers } = require('@hyperledger/fabric-gateway');
const blocks = require('./blocks');

const NETWORK = path.join(__dirname, '..', 'network');
const ORGS = path.join(NETWORK, '.fabric/fabric-samples/test-network/organizations/peerOrganizations');
const WALLET = path.join(NETWORK, 'wallet');
const PEERS = { org1: 'localhost:7051', org2: 'localhost:9051' };

const clients = {};
const networks = new Map();

function clientFor(org) {
    if (!clients[org]) {
        const host = `peer0.${org}.trace.test`;
        const ca = fs.readFileSync(path.join(ORGS, `${org}.trace.test/peers/${host}/tls/ca.crt`));
        clients[org] = new grpc.Client(PEERS[org], grpc.credentials.createSsl(ca), { 'grpc.ssl_target_name_override': host });
    }
    return clients[org];
}

function networkFor(user, org = user.org) {
    const key = `${user.key}@${org}`;
    if (!networks.has(key)) {
        const dir = path.join(folder(user.workspace), user.name);
        const gateway = connect({
            client: clientFor(org),
            identity: { mspId: user.mspId, credentials: fs.readFileSync(path.join(dir, 'cert.pem')) },
            signer: signers.newPrivateKeySigner(crypto.createPrivateKey(fs.readFileSync(path.join(dir, 'key.pem')))),
            hash: hash.sha256,
            evaluateOptions: () => ({ deadline: Date.now() + 5000 }),
            endorseOptions: () => ({ deadline: Date.now() + 15000 }),
            submitOptions: () => ({ deadline: Date.now() + 5000 }),
            commitStatusOptions: () => ({ deadline: Date.now() + 30000 }),
        });
        networks.set(key, gateway.getNetwork('trace'));
    }
    return networks.get(key);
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
    const contract = networkFor(user).getContract('trace');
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

// Fabric's own query contract serves the raw blocks. They never change, so each is read and checked once,
// except by the daily fingerprint, whose job is to notice if one did.
const system = (user, fn, ...args) => networkFor(user).getContract('qscc').evaluateTransaction(fn, 'trace', ...args.map(String));
const readBlocks = new Map();
async function block(user, number, fresh = false) {
    if (fresh || !readBlocks.has(number)) {
        if (readBlocks.size > 1000) readBlocks.clear();
        readBlocks.set(number, blocks.readBlock(await system(user, 'GetBlockByNumber', number)));
    }
    return readBlocks.get(number);
}
// Each node must be able to get the other's approval, or nothing can be recorded. After a start they need a moment to find
// each other, while questions are already answered. The approved request is dropped, so nothing is written.
async function ready() {
    const user = publicUser();
    await Promise.all(Object.keys(PEERS).map((org) => networkFor(user, org).getContract('trace')
        .newProposal('batchByLabelFile', { arguments: ['0'.repeat(64)] }).endorse()));
}
const envelopes = async (user, number) => blocks.envelopes(await system(user, 'GetBlockByNumber', number));
const chainInfo = async (user) => blocks.readInfo(await system(user, 'GetChainInfo'));

// An identity's key is WORKSPACE/name, or just its name in the original workspace. Read from disk each time, so a newly
// enrolled one works without a restart.
const KEY = /^(?:([A-Z0-9][A-Z0-9-]*)\/)?([A-Za-z0-9-]+)$/;
const folder = (workspace) => (workspace ? path.join(WALLET, 'workspaces', workspace) : WALLET);
function read(key) {
    const [, workspace = '', name] = KEY.exec(key) || [];
    const file = name && path.join(folder(workspace), name, 'identity.json');
    if (!file || !fs.existsSync(file)) return null;
    const u = JSON.parse(fs.readFileSync(file, 'utf8'));
    // Identities enrolled before packing-line logins existed have no participant field.
    return { ...u, key, workspace, participant: u.participant ?? (u.type === 'participant' ? u.name : '') };
}

const publicUser = (workspace = '') => read(workspace ? `${workspace}/public` : 'public');
function identity(key) {
    const found = read(String(key));
    return found && found.type !== 'public' ? found : null;
}
function identities(workspace = '') {
    if (!fs.existsSync(folder(workspace))) return [];
    return fs.readdirSync(folder(workspace)).map((name) => identity(workspace ? `${workspace}/${name}` : name)).filter(Boolean);
}

module.exports = {
    SIGN_IN_KEY: path.join(WALLET, 'signin-key'),
    query: (user, fn, ...args) => run(user, false, fn, args),
    submit: (user, fn, ...args) => run(user, true, fn, args),
    block, chainInfo, envelopes, identities, identity, publicUser, ready,
};
