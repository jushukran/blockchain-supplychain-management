'use strict';

const crypto = require('node:crypto');
const { common, msp, peer } = require('@hyperledger/fabric-protos');
const { entryDigest } = require('../scripts/check-proof');

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest();
const hex = (bytes) => Buffer.from(bytes).toString('hex');

// Fabric hashes a block's header as an ASN.1 sequence of its number, the previous hash and the data hash.
function headerHash(number, previous, data) {
    const field = (tag, bytes) => Buffer.concat([Buffer.from([tag, bytes.length]), bytes]);
    let digits = number.toString(16);
    if (digits.length % 2) digits = `0${digits}`;
    if (parseInt(digits.slice(0, 2), 16) > 127) digits = `00${digits}`;
    return sha256(field(0x30, Buffer.concat([field(2, Buffer.from(digits, 'hex')), field(4, Buffer.from(previous)), field(4, Buffer.from(data))])));
}

// The contract's own records are named by the first argument, or by the id inside it when that is a whole record.
function subjectOf(args) {
    const first = args[0] || '';
    if (!first.startsWith('{')) return first;
    return String(JSON.parse(first).id ?? '');
}

// The certificate that signed carries its workspace as JSON in an extension that Fabric's CA adds.
function workspaceOf(header) {
    const creator = msp.SerializedIdentity.deserializeBinary(common.SignatureHeader.deserializeBinary(header).getCreator_asU8());
    const der = Buffer.from(Buffer.from(creator.getIdBytes_asU8()).toString('utf8').replace(/-----[^-]+-----|\s/g, ''), 'base64').toString('latin1');
    const found = /\{"attrs":\{[^{}]*\}\}/.exec(der);
    return (found && JSON.parse(found[0]).attrs['trace.workspace']) || '';
}

// Only the action, its record id and who signed leave here. The other arguments include used scratch codes and licence numbers.
function readTransaction(envelope, code) {
    const payload = common.Payload.deserializeBinary(common.Envelope.deserializeBinary(envelope).getPayload_asU8());
    const header = common.ChannelHeader.deserializeBinary(payload.getHeader().getChannelHeader_asU8());
    const tx = { id: header.getTxId(), at: header.getTimestamp()?.toDate().toISOString() ?? null, valid: code === 0, action: 'networkSetup', subject: '', signedBy: [] };
    if (header.getType() !== common.HeaderType.ENDORSER_TRANSACTION) return tx;
    const [action] = peer.Transaction.deserializeBinary(payload.getData_asU8()).getActionsList();
    const body = peer.ChaincodeActionPayload.deserializeBinary(action.getPayload_asU8());
    const spec = peer.ChaincodeInvocationSpec.deserializeBinary(
        peer.ChaincodeProposalPayload.deserializeBinary(body.getChaincodeProposalPayload_asU8()).getInput_asU8()).getChaincodeSpec();
    tx.signedBy = body.getAction().getEndorsementsList().map((e) => msp.SerializedIdentity.deserializeBinary(e.getEndorser_asU8()).getMspid()).sort();
    if (spec.getChaincodeId().getName() !== 'trace') return { ...tx, action: 'contractSetup' };
    const [name, ...args] = spec.getInput().getArgsList_asU8().map((a) => Buffer.from(a).toString('utf8'));
    return { ...tx, action: name, subject: subjectOf(args), workspace: workspaceOf(payload.getHeader().getSignatureHeader_asU8()) };
}

function readBlock(bytes) {
    const block = common.Block.deserializeBinary(bytes);
    const header = block.getHeader();
    const data = block.getData().getDataList_asU8();
    const codes = block.getMetadata().getMetadataList_asU8()[common.BlockMetadataIndex.TRANSACTIONS_FILTER];
    const transactions = data.map((envelope, i) => ({
        ...readTransaction(envelope, codes[i]), code: codes[i], digest: hex(entryDigest(header.getNumber(), i, codes[i], envelope)),
    }));
    return {
        number: header.getNumber(),
        hash: hex(headerHash(header.getNumber(), header.getPreviousHash_asU8(), header.getDataHash_asU8())),
        previousHash: hex(header.getPreviousHash_asU8()),
        contentsMatch: hex(sha256(Buffer.concat(data))) === hex(header.getDataHash_asU8()),
        at: transactions[0]?.at ?? null,
        transactions,
    };
}

// Whole entries, scratch codes included. Only a batch proof uses them, and it leaves out buyers' claims.
const envelopes = (bytes) => common.Block.deserializeBinary(bytes).getData().getDataList_asU8();

const readInfo = (bytes) => {
    const info = common.BlockchainInfo.deserializeBinary(bytes);
    return { height: info.getHeight(), hash: hex(info.getCurrentblockhash_asU8()) };
};

module.exports = { envelopes, headerHash, readBlock, readInfo };
