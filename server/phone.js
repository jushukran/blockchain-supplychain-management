'use strict';

const crypto = require('node:crypto');
const express = require('express');
const { CODE_LENGTH } = require('./labels');
const bottleNumber = require('./bottleNumber');
const { createLimit, phoneKey } = require('./limits');
const { ERRORS, PHONE, fill } = require('./messages');

const MAX_USSD = 160;
// Two SMS parts.
const MAX_SMS = 306;
const REMEMBER_MS = 60 * 60000;
const SMS_URL = 'https://api.africastalking.com/version1/messaging';
const SANDBOX_SMS_URL = 'https://api.sandbox.africastalking.com/version1/messaging';

const digitsOf = (text) => text.replace(/\D/g, '');
const fit = (text, max) => (text.length <= max ? text : `${text.slice(0, max - 3)}...`);

// Gateways resend a callback they think was missed. Claiming twice would tell an honest buyer "already opened",
// so a repeat gets the first answer. Failures are forgotten, so they can be tried again.
function createOnce() {
    const done = new Map();
    return (key, work) => {
        const now = Date.now();
        for (const [k, d] of done) {
            if (d.until > now) break;
            done.delete(k);
        }
        if (!done.has(key)) {
            const result = Promise.resolve().then(work);
            done.set(key, { result, until: now + REMEMBER_MS });
            result.catch(() => done.delete(key));
        }
        return done.get(key).result;
    };
}

function createConversation({ checks, limit, smsLimit }) {
    const describe = (result, lang) => {
        const { title, detail } = lang === 'sw' ? result.verdict.sw : result.verdict;
        const { holder } = result.unit || {};
        const more = result.verdict.level === 'info' ? fill(PHONE.soldAt[lang], { shop: holder.name, county: holder.county }) : detail;
        return `${title}. ${more}`;
    };
    // The prompt is kept whole and the description cut, so a long shop name can't hide what to do next.
    const withPrompt = (text, prompt, max) => `${fit(text, max - prompt.length - 1)}\n${prompt}`;

    async function answer(lang, work) {
        try {
            return await work();
        } catch (error) {
            if (error.status === 404 && error.sw) return { text: PHONE.unknown[lang], end: true };
            if (!error.status || error.status >= 500) console.error('Phone check:', error);
            if (error.sw) return { text: lang === 'sw' ? error.sw : error.message, end: true };
            return { text: ERRORS.ledgerDown[lang], end: true };
        }
    }
    const scan = (from, number, lang, prompt, max) => answer(lang, async () => {
        limit(from);
        const result = await checks.scan(checks.find(number));
        const text = describe(result, lang);
        return result.canClaim ? { text: withPrompt(text, prompt, max), end: false } : { text: fit(text, max), end: true };
    });
    const claim = (from, number, code, lang, prompt, max) => answer(lang, async () => {
        limit(from);
        const result = await checks.claim(checks.find(number), code);
        const text = describe(result, lang);
        return result.canClaim && prompt ? { text: withPrompt(text, prompt, max), end: false } : { text: fit(text, max), end: true };
    });

    // `text` holds every answer so far, joined by "*". Only the last one is new, so only it may reach the ledger.
    async function ussd(from, text) {
        let lang = null;
        let number = null;
        let reply = { text: PHONE.language.en, end: false };
        const inputs = text.split('*').map((s) => s.trim()).filter(Boolean);
        for (const [i, input] of inputs.entries()) {
            const isLast = i === inputs.length - 1;
            if (!lang) {
                lang = { 1: 'en', 2: 'sw' }[input] || null;
                if (lang) reply = { text: PHONE.askNumber[lang], end: false };
            } else if (!number) {
                if (bottleNumber.parse(digitsOf(input)) === null) {
                    reply = { text: ERRORS.badNumber[lang], end: false };
                } else {
                    number = digitsOf(input);
                    if (isLast) reply = await scan(from, number, lang, PHONE.askCode[lang], MAX_USSD);
                }
            } else if (isLast) {
                const code = digitsOf(input);
                reply = code.length === CODE_LENGTH
                    ? await claim(from, number, code, lang, PHONE.askCode[lang], MAX_USSD)
                    : { text: PHONE.badCode[lang], end: false };
            }
        }
        return `${reply.end ? 'END' : 'CON'} ${reply.text}`;
    }

    // People group digits differently, so spacing is ignored: 10 digits are a bottle, 28 are a bottle and its code.
    async function sms(from, text) {
        // Every reply costs money, so a number sending too many texts gets silence, not another text.
        try {
            smsLimit(from);
        } catch (error) {
            console.warn('SMS check ignored:', error.message);
            return null;
        }
        const lang = /(^|[^a-z])(sw|swahili|kiswahili)(?![a-z])/i.test(text) ? 'sw' : 'en';
        const digits = digitsOf(text);
        const number = digits.slice(0, bottleNumber.LENGTH);
        if (digits.length < bottleNumber.LENGTH) return PHONE.help[lang];
        if (bottleNumber.parse(number) === null) return ERRORS.badNumber[lang];
        if (digits.length === bottleNumber.LENGTH) return (await scan(from, number, lang, PHONE.smsCode[lang], MAX_SMS)).text;
        const code = digits.slice(bottleNumber.LENGTH);
        if (code.length !== CODE_LENGTH) return PHONE.badCode[lang];
        return (await claim(from, number, code, lang, null, MAX_SMS)).text;
    }

    return { ussd, sms };
}

function createSmsSender({ url, username, apiKey, from }) {
    return async (to, message) => {
        const res = await fetch(url, {
            method: 'POST',
            headers: { apikey: apiKey, Accept: 'application/json' },
            body: new URLSearchParams({ username, to, message, ...(from && { from }), bulkSMSMode: '1' }),
            signal: AbortSignal.timeout(10000),
        });
        // The gateway's reply can quote the buyer's number, so it stays out of the error and the log.
        if (!res.ok) throw new Error(`The SMS gateway answered ${res.status}`);
        const { SMSMessageData } = await res.json();
        if (!SMSMessageData?.Recipients?.length) throw new Error('The SMS gateway accepted no recipient');
    };
}

function phoneRoutes({ checks, secret, sendSms, allowIps = [], limit = 10 }) {
    if (!/^[\w-]{32,}$/.test(secret || '')) throw new Error('The gateway secret must be at least 32 letters, digits, - or _');
    const hash = (value) => crypto.createHash('sha256').update(value).digest();
    const expected = hash(secret);
    const talk = createConversation({ checks, limit: createLimit(limit, 60000), smsLimit: createLimit(limit, 60000) });
    const once = createOnce();
    const router = express.Router();

    // Callbacks are not known to be signed, so the secret in the address is what proves they come from the gateway.
    router.use('/:secret', (req, res, next) => {
        if (!crypto.timingSafeEqual(hash(req.params.secret), expected)) return res.sendStatus(404);
        if (allowIps.length && !allowIps.includes(req.ip)) {
            console.warn(`Gateway callback refused from ${req.ip}, which is not in GATEWAY_IPS`);
            return res.sendStatus(403);
        }
        return next();
    }, express.urlencoded({ extended: false, limit: '10kb' }));
    const field = (req, name) => String(req.body?.[name] ?? '').slice(0, 500);
    // The path holds the secret, so errors are handled here, without logging it.
    const guarded = (name, work) => async (req, res) => {
        try {
            await work(req, res);
        } catch (error) {
            console.error(`${name} callback:`, error);
            res.sendStatus(500);
        }
    };

    router.post('/:secret/ussd', guarded('USSD', async (req, res) => {
        const session = field(req, 'sessionId');
        const text = field(req, 'text');
        if (!session) return res.sendStatus(400);
        const reply = await once(`ussd ${session} ${text}`, () => talk.ussd(phoneKey(field(req, 'phoneNumber')), text));
        return res.type('text/plain').send(reply);
    }));

    router.post('/:secret/sms', guarded('SMS', async (req, res) => {
        const id = field(req, 'id');
        const from = field(req, 'from');
        if (!id || !from) return res.sendStatus(400);
        // Kept apart, so a failed send can be retried without claiming the bottle again.
        const reply = await once(`sms ${id}`, () => talk.sms(phoneKey(from), field(req, 'text')));
        if (reply) await once(`sent ${id}`, () => sendSms(from, reply));
        return res.sendStatus(200);
    }));
    return router;
}

// Phone checks stay off until a secret is set.
function gatewayFromEnv(env) {
    if (!env.GATEWAY_SECRET) return null;
    for (const name of ['AT_USERNAME', 'AT_API_KEY']) if (!env[name]) throw new Error(`Set ${name} to answer SMS checks`);
    return {
        secret: env.GATEWAY_SECRET,
        allowIps: (env.GATEWAY_IPS || '').split(',').map((ip) => ip.trim()).filter(Boolean),
        trustProxy: Number(env.TRUST_PROXY_HOPS || 0),
        sendSms: createSmsSender({
            url: env.AT_SMS_URL || (env.AT_USERNAME === 'sandbox' ? SANDBOX_SMS_URL : SMS_URL),
            username: env.AT_USERNAME,
            apiKey: env.AT_API_KEY,
            from: env.AT_SENDER,
        }),
    };
}

module.exports = { createSmsSender, gatewayFromEnv, phoneRoutes };
