'use strict';

const express = require('express');
const QRCode = require('qrcode');
const { SESSION_MS } = require('./accounts');
const { createLimit } = require('./limits');
const { SETUP_MS } = require('./secondStep');

const QUARTER_HOUR = 15 * 60000;
const refuse = (status, message) => Object.assign(new Error(message), { status });

// Stands in for a wallet identity. The star keeps it from ever naming one.
const PLATFORM = '*platform';

// `setupClosed` is the reason nobody can change a second step here, for a demo that runs on a copy.
function createSignIn({ accounts, workspaces, ledger, publicUrl, inviteLink, setupClosed = null }) {
    // These can open a whole workspace, or all of them. The owner's role is still called regulator.
    const mustHave = (account) => account.identity === PLATFORM || ledger.identity(account.identity)?.type === 'regulator';
    // Browsers only keep a __Host- cookie over HTTPS, which a laptop demo doesn't have.
    const secure = publicUrl.startsWith('https:');
    const cookie = secure ? '__Host-trace' : 'trace';
    const options = { httpOnly: true, sameSite: 'strict', secure, path: '/' };
    const tokenOf = (req) => (req.get('Cookie') || '').split(/; */).find((c) => c.startsWith(`${cookie}=`))?.slice(cookie.length + 1);
    const start = (res, token, more = {}) => res.cookie(cookie, token, { ...options, maxAge: SESSION_MS }).json({ ok: true, ...more });
    // `next` tells the page which screen follows. Until then the cookie holds a pass that no other route accepts.
    const enter = (res, { token, next }) => {
        if (!next) return start(res, token);
        if (next === 'setup' && setupClosed) throw refuse(403, setupClosed);
        return res.cookie(cookie, token, { ...options, maxAge: SETUP_MS }).json({ ok: true, next });
    };

    // Another site can't send JSON here without the browser asking first, so it can't act with someone's cookie.
    const jsonOnly = (req, res, next) => next(req.method === 'GET' || req.is('json') ? undefined : refuse(415, 'Send JSON'));

    function required(req, res, next) {
        const token = tokenOf(req);
        const account = token && accounts.bySession(token);
        if (!account) throw refuse(401, 'Sign in to continue');
        // Also ends sessions from before the rule.
        if (mustHave(account) && !accounts.secondStep.isOn(account.id)) throw refuse(401, 'Sign in again to set up your second step');
        const identity = account.identity === PLATFORM ? { type: 'platform' } : ledger.identity(account.identity);
        if (!identity) throw refuse(403, 'This sign-in has no ledger certificate. Ask your administrator');
        if (identity.type !== 'platform') {
            req.workspace = workspaces.get(identity.workspace);
            if (req.workspace?.status !== 'ACTIVE') throw refuse(403, 'This workspace is suspended. Ask whoever runs Trace');
        }
        req.user = identity;
        req.account = account;
        // The ledger only knows the business. This is the record of which person acted, written before they do.
        if (req.method !== 'GET') accounts.log('request', { account: account.id, detail: `${req.method} ${req.path} ${String(req.body.id ?? '')}`.trim().slice(0, 200) });
        next();
    }

    const byIp = createLimit(30, QUARTER_HOUR);
    const byName = createLimit(100, 4 * QUARTER_HOUR);
    const byAccount = createLimit(10, QUARTER_HOUR);
    const bySetup = createLimit(10, QUARTER_HOUR);
    // A million codes, three of them right at any time: 30 tries a day finds one in about 30 years.
    const slow = () => refuse(429, 'Too many codes tried for this sign-in. Wait 15 minutes. After 30 in a day, wait until tomorrow');
    const codeLimits = [createLimit(10, QUARTER_HOUR, slow), createLimit(30, 96 * QUARTER_HOUR, slow)];
    const byCode = (id) => codeLimits.forEach((limit) => limit(id));
    const auth = express.Router();
    auth.use(jsonOnly);
    auth.post('/signin', async (req, res) => {
        byIp(req.ip);
        byName(String(req.body.username ?? '').trim().toLowerCase().slice(0, 50));
        enter(res, await accounts.signIn(req.body.username, req.body.password, mustHave));
    });
    // POST, so the link's secret stays out of address logs.
    auth.post('/invite', (req, res) => {
        byIp(req.ip);
        const { username, name } = accounts.invited(req.body.token);
        res.json({ username, name });
    });
    auth.post('/accept', async (req, res) => {
        byIp(req.ip);
        enter(res, await accounts.accept(req.body.token, req.body.password, mustHave));
    });
    auth.post('/signout', (req, res) => {
        const token = tokenOf(req);
        if (token) accounts.signOut(token);
        res.clearCookie(cookie, options).json({ ok: true });
    });
    auth.post('/password', required, async (req, res) => {
        byAccount(req.account.id);
        start(res, await accounts.changePassword(req.account.id, req.body.current, req.body.password));
    });

    // ---- The second step ----

    // Reached with a pass, by someone whose password was right and who isn't signed in yet.
    const passed = (req) => {
        const token = tokenOf(req);
        const account = token && accounts.byPass(token);
        if (!account) throw refuse(401, 'That took too long. Sign in again');
        return account;
    };
    const openSetup = (req, res, next) => next(setupClosed ? refuse(403, setupClosed) : undefined);
    const begin = async (res, { id, username }) => {
        const key = accounts.secondStep.begin(id);
        const link = `otpauth://totp/Trace:${encodeURIComponent(username)}?secret=${key}&issuer=Trace&algorithm=SHA1&digits=6&period=30`;
        res.json({ key: key.match(/.{4}/g).join(' '), link, qr: await QRCode.toDataURL(link, { margin: 2, width: 240 }) });
    };
    // Someone at an unlocked computer has the session, but not these.
    const prove = async ({ account, body }) => {
        byAccount(account.id);
        await accounts.provePassword(account.id, body.current);
        if (!accounts.secondStep.isOn(account.id)) return;
        byCode(account.id);
        accounts.secondStep.prove(account.id, body.code);
    };
    auth.post('/code', (req, res) => {
        byCode(passed(req).id);
        start(res, accounts.enterCode(tokenOf(req), req.body.code));
    });
    // Only for the first setup. Once it is on, a password alone must not replace it.
    const firstSetup = (req) => {
        const account = passed(req);
        if (accounts.secondStep.isOn(account.id)) throw refuse(401, 'Your second step is already on. Sign in again');
        return account;
    };
    auth.post('/setup', openSetup, (req, res) => begin(res, firstSetup(req)));
    const confirm = (req, res, { id }) => {
        bySetup(id);
        const { token, codes } = accounts.confirmSecondStep(id, req.body.code);
        start(res, token, { codes });
    };
    auth.post('/setup/confirm', openSetup, (req, res) => confirm(req, res, firstSetup(req)));
    auth.get('/second-step', required, (req, res) => res.json({
        on: accounts.secondStep.isOn(req.account.id), needed: mustHave(req.account), left: accounts.secondStep.left(req.account.id), closed: setupClosed,
    }));
    auth.post('/second-step', openSetup, required, async (req, res) => {
        await prove(req);
        await begin(res, req.account);
    });
    auth.post('/second-step/confirm', openSetup, required, (req, res) => confirm(req, res, req.account));
    auth.post('/second-step/off', openSetup, required, async (req, res) => {
        if (mustHave(req.account)) throw refuse(400, 'Your role needs a second step. You can move it to another phone');
        await prove(req);
        accounts.secondStep.clear(req.account.id, 'second step off', req.account.id);
        res.json({ ok: true });
    });

    // ---- Who may manage whom ----

    // A business runs its own people. The owner runs its own, the overseers, and each business's administrators.
    const manages = (req, account) => {
        const identity = ledger.identity(account.identity);
        if (!req.account.admin || !identity || identity.workspace !== req.user.workspace) return false;
        if (req.user.type === 'regulator') return ['regulator', 'overseer'].includes(identity.type) || (identity.type === 'participant' && Boolean(account.admin));
        return req.user.type === 'participant' && ['participant', 'line'].includes(identity.type) && identity.participant === req.user.participant;
    };
    const people = express.Router();
    people.use((req, res, next) => next(req.account.admin ? undefined : refuse(403, 'Only an administrator can manage sign-ins')));
    const target = (req) => {
        const account = accounts.get(Number(req.params.id));
        if (!account || !manages(req, account)) throw refuse(404, 'You have no sign-in with this id');
        if (account.id === req.account.id) throw refuse(400, 'Ask another administrator to do this to your own sign-in');
        return account;
    };
    const link = (token) => ({ link: inviteLink(token) });

    people.get('/', (req, res) => {
        res.json({
            identities: ledger.identities(req.user.workspace).filter((u) => manages(req, { identity: u.key, admin: u.type === 'participant' }))
                .map(({ key, participant, type }) => ({ key, participant, type })),
            accounts: accounts.list().filter((a) => manages(req, a)).map((a) => ({
                id: a.id, username: a.username, name: a.name, identity: a.identity, admin: Boolean(a.admin), you: a.id === req.account.id,
                status: a.disabled ? 'OFF' : a.password ? 'ACTIVE' : 'INVITED', secondStep: accounts.secondStep.isOn(a.id),
            })),
        });
    });
    people.post('/', (req, res) => {
        const identity = ledger.identity(String(req.body.identity ?? ''));
        // A line sign-in sits at a shared station and an overseer changes nothing, so neither runs a list. The owner adds only the people who then run a business's own list.
        const admin = !['line', 'overseer'].includes(identity?.type) && (req.body.admin === true || (req.user.type === 'regulator' && identity?.type === 'participant'));
        if (!identity || !manages(req, { identity: identity.key, admin })) throw refuse(400, 'Choose who this person works for');
        const id = accounts.add({ username: req.body.username, name: req.body.name, identity: identity.key, admin }, req.account.id);
        res.status(201).json(link(accounts.invite(id, req.account.id)));
    });
    people.post('/:id/reset', (req, res) => res.json(link(accounts.invite(target(req).id, req.account.id))));
    people.post('/:id/reset-code', openSetup, (req, res) => {
        accounts.resetSecondStep(target(req).id, req.account.id);
        res.json({ ok: true });
    });
    for (const [action, disabled] of [['off', true], ['on', false]]) {
        people.post(`/:id/${action}`, (req, res) => {
            accounts.setDisabled(target(req).id, disabled, req.account.id);
            res.json({ ok: true });
        });
    }
    return { auth, jsonOnly, required, people };
}

module.exports = { PLATFORM, createSignIn };
