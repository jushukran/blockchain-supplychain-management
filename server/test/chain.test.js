'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { common, msp, peer } = require('@hyperledger/fabric-protos');
const { headerHash, readBlock } = require('../blocks');
const { start } = require('./setup');

const make = (Type, fields) => {
    const m = new Type();
    for (const [name, value] of Object.entries(fields)) m[`set${name}`](value);
    return m;
};
function envelope(args, workspace) {
    // The CA writes attributes into the certificate as this JSON. Only that part of a certificate is needed here.
    const cert = `-----BEGIN CERTIFICATE-----\n${Buffer.from(`\u0004\u0001{"attrs":{"trace.role":"regulator"${workspace ? `,"trace.workspace":"${workspace}"` : ''}}}\u0000`).toString('base64')}\n-----END CERTIFICATE-----\n`;
    const signer = make(msp.SerializedIdentity, { Mspid: 'Org1MSP', IdBytes: Buffer.from(cert) }).serializeBinary();
    const spec = make(peer.ChaincodeSpec, { ChaincodeId: make(peer.ChaincodeID, { Name: 'trace' }), Input: make(peer.ChaincodeInput, { ArgsList: args.map((a) => Buffer.from(a)) }) });
    const input = make(peer.ChaincodeInvocationSpec, { ChaincodeSpec: spec }).serializeBinary();
    const body = make(peer.ChaincodeActionPayload, {
        ChaincodeProposalPayload: make(peer.ChaincodeProposalPayload, { Input: input }).serializeBinary(),
        Action: make(peer.ChaincodeEndorsedAction, { EndorsementsList: [make(peer.Endorsement, { Endorser: signer })] }),
    }).serializeBinary();
    const header = make(common.Header, { ChannelHeader: make(common.ChannelHeader, { Type: common.HeaderType.ENDORSER_TRANSACTION, TxId: 'tx1' }).serializeBinary(), SignatureHeader: make(common.SignatureHeader, { Creator: signer }).serializeBinary() });
    const data = make(peer.Transaction, { ActionsList: [make(peer.TransactionAction, { Payload: body })] }).serializeBinary();
    return make(common.Envelope, { Payload: make(common.Payload, { Header: header, Data: data }).serializeBinary() }).serializeBinary();
}
function rawBlock(envelopes, codes, dataHash) {
    const right = crypto.createHash('sha256').update(Buffer.concat(envelopes)).digest();
    return make(common.Block, {
        Header: make(common.BlockHeader, { Number: 200, PreviousHash: Buffer.alloc(32, 1), DataHash: dataHash || right }),
        Data: make(common.BlockData, { DataList: envelopes }),
        Metadata: make(common.BlockMetadata, { MetadataList: [Buffer.alloc(0), Buffer.alloc(0), Buffer.from(codes)] }),
    }).serializeBinary();
}

test('a block shows what was done, never the scratch code or licence inside it', () => {
    const raw = rawBlock([envelope(['claimUnit', 'GIN1', '2', '206488731949116952', '[]']), envelope(['registerParticipant', '{"id":"DUKA","licence":"SECRET"}'])], [0, 11]);
    const block = readBlock(raw);
    assert.deepEqual(block.transactions.map((x) => [x.action, x.subject, x.valid, x.signedBy]), [['claimUnit', 'GIN1', true, ['Org1MSP']], ['registerParticipant', 'DUKA', false, ['Org1MSP']]]);
    assert.equal(/206488731949116952|SECRET/.test(JSON.stringify(block)), false);
    assert.equal(block.contentsMatch, true);
    const mixed = readBlock(rawBlock([envelope(['claimUnit', 'GIN1'], 'ACME'), envelope(['claimUnit', 'GIN1'])], [0, 0]));
    assert.deepEqual(mixed.transactions.map((x) => x.workspace), ['ACME', '']);
    assert.equal(readBlock(rawBlock([envelope(['claimUnit', 'GIN1'])], [0], Buffer.alloc(32))).contentsMatch, false);
});

// A stand-in chain of 30 linked blocks.
function chain() {
    const blocks = [];
    for (let number = 0; number < 30; number += 1) {
        const previousHash = number ? blocks[number - 1].hash : '';
        blocks.push({
            number, previousHash, contentsMatch: true, at: null, transactions: [{ id: `t${number}`, action: 'createBatch', subject: 'GIN1' }],
            hash: headerHash(number, Buffer.from(previousHash, 'hex'), Buffer.alloc(32, number)).toString('hex'),
        });
    }
    return blocks;
}

test('the chain is paged and checked, and only the regulator sees record ids', async (t) => {
    const s = await start(t);
    const blocks = chain();
    Object.assign(s.ledger, { block: async (user, n) => blocks[n], chainInfo: async () => ({ height: 30, hash: blocks[29].hash }) });
    const page = await s.http('/chain', { as: 'DUKA' });
    assert.deepEqual([page.height, page.blocks.length, page.blocks[0].number, page.blocks.every((b) => b.sealed)], [30, 12, 18, true]);
    assert.equal(JSON.stringify(page).includes('GIN1'), false);
    assert.equal((await s.http('/chain', { as: 'OFFICER' })).blocks[0].transactions[0].subject, 'GIN1');
    const first = await s.http('/chain?before=6', { as: 'DUKA' });
    assert.deepEqual([first.blocks.map((b) => b.number), first.blocks.every((b) => b.sealed)], [[0, 1, 2, 3, 4, 5], true]);
    await s.http('/chain?before=1.5', { as: 'DUKA', expect: 400 });
    await s.http('/chain', { expect: 401 });
    const broken = async (query = '') => (await s.http(`/chain${query}`, { as: 'DUKA' })).blocks.filter((b) => !b.sealed).map((b) => b.number);
    blocks[20] = { ...blocks[20], hash: 'f'.repeat(64) };
    assert.deepEqual(await broken(), [20, 21]);
    assert.deepEqual(await broken('?before=20'), []);
    assert.deepEqual(await broken('?before=21'), [20]);
    blocks[29] = { ...blocks[29], contentsMatch: false };
    assert.deepEqual(await broken(), [20, 21, 29]);
});

test('the architecture page and its pictures are served', async (t) => {
    const { base } = await start(t);
    const html = await (await fetch(`${base}/architecture`)).text();
    for (const [, src] of html.matchAll(/src="([^"]+)"/g)) assert.equal((await fetch(base + src)).status, 200, src);
});
