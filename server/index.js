'use strict';

const path = require('node:path');
const { enrol } = require('./enrol');
const ledger = require('./ledger');
const labels = require('./labels');
const { createApp } = require('./app');
const { gatewayFromEnv } = require('./phone');

const port = Number(process.env.PORT || 8095);
const host = process.env.HOST || '127.0.0.1';
const publicUrl = (process.env.PUBLIC_URL || `http://localhost:${port}`).replace(/\/$/, '');
const db = labels.open(path.join(__dirname, 'data', 'trace.db'));

createApp({ ledger, enrol, db, publicUrl, gateway: gatewayFromEnv(process.env), trustProxy: Number(process.env.TRUST_PROXY_HOPS || 0) }).listen(port, host, (error) => {
    if (error) throw error;
    console.log(`Trace is running on ${publicUrl} (listening on ${host}:${port})`);
});
