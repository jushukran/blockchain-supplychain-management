'use strict';

const path = require('node:path');
const { enrol } = require('./enrol');
const ledger = require('./ledger');
const labels = require('./labels');
const { createAnchors } = require('./anchor');
const { createApp } = require('./app');
const { gatewayFromEnv } = require('./phone');
const { openKey } = require('./secondStep');
const { createTimestamps } = require('./timestamps');

const port = Number(process.env.PORT || 8095);
const host = process.env.HOST || '127.0.0.1';
const publicUrl = (process.env.PUBLIC_URL || `http://localhost:${port}`).replace(/\/$/, '');
const db = labels.open(path.join(__dirname, 'data', 'trace.db'));
// Off unless asked for, because it sends a fingerprint to outside servers every day.
const anchors = createAnchors({ db, ledger, timestamps: process.env.ANCHOR === 'on' ? createTimestamps() : null });
const signInKey = openKey(ledger.SIGN_IN_KEY, db);

createApp({ ledger, enrol, db, publicUrl, signInKey, anchors, gateway: gatewayFromEnv(process.env), trustProxy: Number(process.env.TRUST_PROXY_HOPS || 0) }).listen(port, host, (error) => {
    if (error) throw error;
    console.log(`Trace is running on ${publicUrl} (listening on ${host}:${port})`);
    if (anchors.on) anchors.start();
});
