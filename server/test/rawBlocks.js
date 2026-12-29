'use strict';

// Blocks in Fabric's own format, made without a network.
const crypto = require('node:crypto');
const { common, msp, peer } = require('@hyperledger/fabric-protos');
const { Timestamp } = require('google-protobuf/google/protobuf/timestamp_pb');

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
    const header = make(common.Header, { ChannelHeader: make(common.ChannelHeader, { Type: common.HeaderType.ENDORSER_TRANSACTION, TxId: 'tx1', Timestamp: make(Timestamp, { Seconds: 1790000000 }) }).serializeBinary(), SignatureHeader: make(common.SignatureHeader, { Creator: signer }).serializeBinary() });
    const data = make(peer.Transaction, { ActionsList: [make(peer.TransactionAction, { Payload: body })] }).serializeBinary();
    return make(common.Envelope, { Payload: make(common.Payload, { Header: header, Data: data }).serializeBinary() }).serializeBinary();
}
function rawBlock(envelopes, codes, dataHash, number = 200, previous = Buffer.alloc(32, 1)) {
    const right = crypto.createHash('sha256').update(Buffer.concat(envelopes)).digest();
    return make(common.Block, {
        Header: make(common.BlockHeader, { Number: number, PreviousHash: previous, DataHash: dataHash || right }),
        Data: make(common.BlockData, { DataList: envelopes }),
        Metadata: make(common.BlockMetadata, { MetadataList: [Buffer.alloc(0), Buffer.alloc(0), Buffer.from(codes)] }),
    }).serializeBinary();
}

module.exports = { envelope, rawBlock };
