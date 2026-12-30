'use strict';

const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { SETUP_MS, createSecondStep } = require('./secondStep');

const scrypt = promisify(crypto.scrypt);
const HOUR = 3600000;
const SESSION_MS = 12 * HOUR;
const IDLE_MS = 2 * HOUR;
const INVITE_MS = 72 * HOUR;
const MIN_PASSWORD = 12;
const MAX_PASSWORD = 200;
// 32 MB a try. Stored with each hash, so raising it later doesn't lock anyone out.
const COST = { N: 32768, r: 8, p: 3 };

const refuse = (status, message) => Object.assign(new Error(message), { status });
const newToken = () => crypto.randomBytes(32).toString('base64url');
const digest = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const derive = (password, salt, { N, r, p }) => scrypt(password.normalize('NFKC'), salt, 32, { N, r, p, maxmem: 256 * N * r });

async function hashPassword(password) {
    const salt = crypto.randomBytes(16);
    const key = await derive(password, salt, COST);
    return ['scrypt', COST.N, COST.r, COST.p, salt.toString('base64'), key.toString('base64')].join('$');
}

async function verifyPassword(password, stored) {
    const [, N, r, p, salt, key] = stored.split('$');
    const given = await derive(password, Buffer.from(salt, 'base64'), { N: Number(N), r: Number(r), p: Number(p) });
    return crypto.timingSafeEqual(given, Buffer.from(key, 'base64'));
}

function checkPassword(password, username) {
    if (typeof password !== 'string' || password.length < MIN_PASSWORD) throw refuse(400, `Use at least ${MIN_PASSWORD} characters. A few unrelated words work well`);
    if (password.length > MAX_PASSWORD) throw refuse(400, `Use at most ${MAX_PASSWORD} characters`);
    if (password.toLowerCase().includes(username)) throw refuse(400, 'Leave your username out of the password');
}

// People, not businesses: several can act for one ledger identity. Names stay here and never go on the ledger.
function createAccounts(db, clock = Date.now, key = null) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS accounts (
            id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, name TEXT NOT NULL, identity TEXT NOT NULL,
            admin INTEGER NOT NULL, disabled INTEGER NOT NULL DEFAULT 0, password TEXT,
            invite_hash TEXT UNIQUE, invite_expires INTEGER, created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS sessions (
            hash TEXT PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts (id), expires INTEGER NOT NULL, seen INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS account_events (
            id INTEGER PRIMARY KEY, at TEXT NOT NULL, account_id INTEGER, actor_id INTEGER, event TEXT NOT NULL, detail TEXT);
        CREATE TABLE IF NOT EXISTS sign_in_passes (
            hash TEXT PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts (id), expires INTEGER NOT NULL);
    `);
    // Compared against when the username is unknown, so a wrong username takes as long as a wrong password.
    const decoy = hashPassword(newToken());

    const get = (id) => db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
    const list = () => db.prepare('SELECT * FROM accounts ORDER BY identity, username').all();
    const log = (event, { account = null, actor = account, detail = null } = {}) => {
        db.prepare('INSERT INTO account_events (at, account_id, actor_id, event, detail) VALUES (?, ?, ?, ?, ?)')
            .run(new Date(clock()).toISOString(), account, actor, event, detail);
    };
    const secondStep = createSecondStep({ db, clock, key, log });
    const endSessions = (id) => {
        for (const table of ['sessions', 'sign_in_passes']) db.prepare(`DELETE FROM ${table} WHERE account_id = ?`).run(id);
    };

    // `password` is the hash that was checked. If it changed or the account was turned off meanwhile, no session starts.
    function openSession(id, password = null) {
        const now = clock();
        db.prepare('DELETE FROM sessions WHERE expires <= ? OR seen <= ?').run(now, now - IDLE_MS);
        const token = newToken();
        const { changes } = db.prepare(`INSERT INTO sessions (hash, account_id, expires, seen)
            SELECT ?, id, ?, ? FROM accounts WHERE id = ? AND disabled = 0 AND password IS ?`)
            .run(digest(token), now + SESSION_MS, now, id, password);
        if (!changes) throw refuse(401, 'Sign in again');
        return token;
    }

    // After a right password. When a code or its setup comes next, this gives a pass, which is no session: only `byPass` accepts it.
    function enter(id, password, mustHave) {
        const next = secondStep.isOn(id) ? 'code' : mustHave(get(id)) ? 'setup' : null;
        if (!next) return { token: openSession(id, password), next };
        const now = clock();
        db.prepare('DELETE FROM sign_in_passes WHERE expires <= ?').run(now);
        const token = newToken();
        const { changes } = db.prepare(`INSERT INTO sign_in_passes (hash, account_id, expires)
            SELECT ?, id, ? FROM accounts WHERE id = ? AND disabled = 0 AND password IS ?`).run(digest(token), now + SETUP_MS, id, password);
        if (!changes) throw refuse(401, 'Sign in again');
        return { token, next };
    }

    const byPass = (token) => db.prepare(`SELECT a.* FROM sign_in_passes p JOIN accounts a ON a.id = p.account_id
        WHERE p.hash = ? AND p.expires > ? AND a.disabled = 0`).get(digest(token), clock()) ?? null;

    function enterCode(token, code) {
        const row = byPass(token);
        if (!row) throw refuse(401, 'That took too long. Sign in again');
        secondStep.prove(row.id, code);
        signOut(token);
        const session = openSession(row.id, row.password);
        log('signed in', { account: row.id });
        return session;
    }

    // Ends every other session, which may have started without a code.
    function confirmSecondStep(id, code) {
        const codes = secondStep.confirm(id, code);
        endSessions(id);
        return { codes, token: openSession(id, get(id).password) };
    }

    function resetSecondStep(id, actor = null) {
        if (!secondStep.isOn(id)) throw refuse(400, 'This sign-in has no second step to reset');
        secondStep.clear(id, 'second step reset', actor);
        endSessions(id);
    }

    // Tidies and checks a new person's details without saving, so that slow work isn't done for a name that will be refused.
    function check({ username, name }) {
        const login = String(username ?? '').trim().toLowerCase();
        const person = String(name ?? '').trim();
        if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(login)) throw refuse(400, 'A username has 3 to 32 letters, digits, dots or dashes');
        if (!person || person.length > 100) throw refuse(400, 'Enter the person\'s name');
        if (db.prepare('SELECT 1 FROM accounts WHERE username = ?').get(login)) throw refuse(409, 'That username is taken');
        return { username: login, name: person };
    }

    function add({ username, name, identity, admin = false }, actor = null) {
        const { username: login, name: person } = check({ username, name });
        const row = db.prepare(`INSERT INTO accounts (username, name, identity, admin, created_at) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT DO NOTHING RETURNING id`).get(login, person, identity, admin ? 1 : 0, new Date(clock()).toISOString());
        if (!row) throw refuse(409, 'That username is taken');
        log('added', { account: row.id, actor, detail: identity });
        return row.id;
    }

    // Also the reset: the old password and every session stop working at once.
    function invite(id, actor = null) {
        const token = newToken();
        const { changes } = db.prepare('UPDATE accounts SET password = NULL, invite_hash = ?, invite_expires = ? WHERE id = ? AND disabled = 0')
            .run(digest(token), clock() + INVITE_MS, id);
        if (!changes) throw refuse(400, 'Turn this sign-in on first');
        endSessions(id);
        log('invited', { account: id, actor });
        return token;
    }

    const invited = (token) => {
        const row = db.prepare('SELECT * FROM accounts WHERE invite_hash = ? AND invite_expires > ? AND disabled = 0').get(digest(token), clock());
        if (!row) throw refuse(400, 'This link has expired or was already used. Ask for a new one');
        return row;
    };

    async function accept(token, password, mustHave = () => false) {
        const { id, username } = invited(token);
        checkPassword(password, username);
        const hash = await hashPassword(password);
        const { changes } = db.prepare(`UPDATE accounts SET password = ?, invite_hash = NULL, invite_expires = NULL
            WHERE id = ? AND invite_hash = ? AND disabled = 0`).run(hash, id, digest(token));
        if (!changes) throw refuse(400, 'This link has expired or was already used. Ask for a new one');
        log('password set', { account: id });
        return enter(id, hash, mustHave);
    }

    async function signIn(username, password, mustHave = () => false) {
        const row = db.prepare('SELECT * FROM accounts WHERE username = ?').get(String(username ?? '').trim().toLowerCase());
        const given = typeof password === 'string' && password.length <= MAX_PASSWORD ? password : '';
        const right = await verifyPassword(given, row?.password ?? await decoy);
        if (!right || !row?.password || row.disabled) {
            // A mistyped username can be a password, so an unknown one is not written down.
            log('sign-in refused', { account: row?.id ?? null, actor: null });
            throw refuse(401, 'Wrong username or password');
        }
        const entry = enter(row.id, row.password, mustHave);
        log(entry.next ? 'password accepted' : 'signed in', { account: row.id });
        return entry;
    }

    async function provePassword(id, given) {
        const row = get(id);
        if (typeof given !== 'string' || given.length > MAX_PASSWORD || !row.password || !await verifyPassword(given, row.password)) {
            throw refuse(400, 'Your current password is wrong');
        }
        return row;
    }

    async function changePassword(id, current, next) {
        const row = await provePassword(id, current);
        checkPassword(next, row.username);
        const hash = await hashPassword(next);
        const { changes } = db.prepare('UPDATE accounts SET password = ? WHERE id = ? AND password = ?').run(hash, id, row.password);
        if (!changes) throw refuse(409, 'Your password was changed elsewhere. Sign in again');
        endSessions(id);
        log('password changed', { account: id });
        return openSession(id, hash);
    }

    function bySession(token) {
        const now = clock();
        const row = db.prepare(`SELECT a.*, s.hash, s.seen FROM sessions s JOIN accounts a ON a.id = s.account_id
            WHERE s.hash = ? AND s.expires > ? AND s.seen > ? AND a.disabled = 0`).get(digest(token), now, now - IDLE_MS);
        if (row && now - row.seen > 60000) db.prepare('UPDATE sessions SET seen = ? WHERE hash = ?').run(now, row.hash);
        return row ?? null;
    }

    function setDisabled(id, disabled, actor = null) {
        db.prepare('UPDATE accounts SET disabled = ?, invite_hash = NULL, invite_expires = NULL WHERE id = ?').run(disabled ? 1 : 0, id);
        endSessions(id);
        log(disabled ? 'turned off' : 'turned on', { account: id, actor });
    }

    function signOut(token) {
        for (const table of ['sessions', 'sign_in_passes']) db.prepare(`DELETE FROM ${table} WHERE hash = ?`).run(digest(token));
    }

    return {
        add, check, get, list, log, invite, invited, accept, signIn, provePassword, changePassword, openSession, bySession, setDisabled,
        byPass, enterCode, confirmSecondStep, resetSecondStep, secondStep, signOut,
    };
}

module.exports = { SESSION_MS, createAccounts };
