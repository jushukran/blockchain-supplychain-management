'use strict';

// Plays the part of the SMS and USSD gateway on this machine. Nothing leaves it and no account is needed.
// The field names follow Africa's Talking.
const http = require('node:http');
const crypto = require('node:crypto');
const readline = require('node:readline/promises');

const SMS_PORT = 8099;

// Receives the replies the server sends, in place of the gateway's messaging API.
async function fakeSmsApi({ port = 0, onMessage = () => {} } = {}) {
    const state = { sent: [], failNext: false };
    const server = http.createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        if (state.failNext) {
            state.failNext = false;
            res.writeHead(500).end();
            return;
        }
        const message = Object.fromEntries(new URLSearchParams(body));
        state.sent.push(message);
        onMessage(message);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ SMSMessageData: { Message: 'Sent to 1/1', Recipients: [{ number: message.to, status: 'Success', statusCode: 101 }] } }));
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', resolve);
    });
    return { state, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

function phone({ base, secret, number }) {
    const post = (kind, fields) => fetch(`${base}/gateway/${secret}/${kind}`, { method: 'POST', body: new URLSearchParams(fields) });
    return {
        sms: (text, id = crypto.randomUUID()) => post('sms', { id, from: number, to: '22384', text, date: new Date().toISOString() }),
        dial() {
            const sessionId = crypto.randomUUID();
            const inputs = [];
            const send = async () => {
                const res = await post('ussd', { sessionId, serviceCode: '*384*1#', phoneNumber: number, networkCode: '63902', text: inputs.join('*') });
                if (!res.ok) throw new Error(`The server answered ${res.status}. Check GATEWAY_SECRET.`);
                return res.text();
            };
            return {
                open: send,
                enter: (input) => {
                    inputs.push(input);
                    return send();
                },
                repeat: send,
            };
        },
    };
}

async function main() {
    const secret = process.env.GATEWAY_SECRET;
    if (!secret) throw new Error('Set GATEWAY_SECRET to the same value the server uses');
    await fakeSmsApi({ port: SMS_PORT, onMessage: (m) => console.log(`\n[SMS reply] ${m.message}\n`) });
    const me = phone({ base: process.env.TRACE_URL || 'http://localhost:8095', secret, number: '+254700000001' });
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    console.log('Type "ussd" to dial, "sms <text>" to send a text, or "quit".');
    for (;;) {
        const line = (await rl.question('> ')).trim();
        if (line === 'quit') break;
        if (line === 'ussd') {
            const session = me.dial();
            let reply = await session.open();
            while (reply.startsWith('CON ')) reply = await session.enter(await rl.question(`${reply.slice(4)}\n: `));
            console.log(reply.slice(4));
        } else if (line.startsWith('sms ')) {
            const res = await me.sms(line.slice(4));
            if (!res.ok) console.log(`The server answered ${res.status}. Check GATEWAY_SECRET.`);
        }
    }
    process.exit(0);
}

if (require.main === module) {
    main().catch((error) => {
        console.error(error.message);
        process.exit(1);
    });
}

module.exports = { fakeSmsApi, phone };
