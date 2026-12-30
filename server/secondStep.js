'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');

const STEP_MS = 30000;
const SETUP_MS = 15 * 60000;
const RECOVERY_CODES = 10;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

const refuse = (status, message) => Object.assign(new Error(message), { status });
const digits = (n, length) => String(n).padStart(length, '0');

function base32(bytes) {
    const bits = [...bytes].map((b) => b.toString(2).padStart(8, '0')).join('');
    return bits.match(/.{1,5}/g).map((five) => BASE32[parseInt(five.padEnd(5, '0'), 2)]).join('');
}

// For tests that stand in for a phone.
function unbase32(text) {
    const bits = [...text.replace(/ /g, '')].map((c) => BASE32.indexOf(c).toString(2).padStart(5, '0')).join('');
    return Buffer.from(bits.match(/.{8}/g).map((byte) => parseInt(byte, 2)));
}

// RFC 6238 with what authenticator apps expect: SHA-1, 30 seconds, 6 digits.
function codeAt(secret, step) {
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(step));
    const mac = crypto.createHmac('sha1', secret).update(counter).digest();
    return digits((mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1e6, 6);
}

// The step a code belongs to, one either side of now, or null.
function stepOf(secret, code, now) {
    const step = Math.floor(now / STEP_MS);
    return [step, step - 1, step + 1].find((s) => crypto.timingSafeEqual(Buffer.from(codeAt(secret, s)), Buffer.from(code))) ?? null;
}

// Kept beside the ledger keys, away from the database, and in the same backups. A new one is only made while nothing depends on the old.
function openKey(file, db) {
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        const table = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'second_steps'").get();
        if (table && db.prepare('SELECT 1 FROM second_steps WHERE secret IS NOT NULL').get()) {
            throw new Error(`${file} is missing, and second sign-in steps can't be checked without it. Put it back from a backup`);
        }
        text = crypto.randomBytes(32).toString('base64');
        fs.writeFileSync(file, `${text}\n`, { mode: 0o600, flag: 'wx' });
    }
    const key = Buffer.from(text.trim(), 'base64');
    if (key.length !== 32) throw new Error(`${file} is damaged. Put it back from a backup`);
    return key;
}

// `key` may be left out by tools that only reset someone.
function createSecondStep({ db, clock, key, log }) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS second_steps (
            account_id INTEGER PRIMARY KEY REFERENCES accounts (id), secret TEXT, last_step INTEGER NOT NULL DEFAULT 0,
            next_secret TEXT, next_expires INTEGER);
        CREATE TABLE IF NOT EXISTS recovery_codes (
            account_id INTEGER NOT NULL REFERENCES accounts (id), hash TEXT NOT NULL, PRIMARY KEY (account_id, hash));
    `);
    const subkey = (use) => {
        if (!key) throw new Error('The key for second sign-in steps was not given');
        return Buffer.from(crypto.hkdfSync('sha256', key, '', `trace second step: ${use}`, 32));
    };
    // The account's id is sealed in too, so one person's secret can't be copied onto another's row.
    function seal(id, secret) {
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', subkey('secret'), iv).setAAD(Buffer.from(String(id)));
        const sealed = Buffer.concat([cipher.update(secret), cipher.final()]);
        return ['v1', ...[iv, cipher.getAuthTag(), sealed].map((b) => b.toString('base64'))].join('$');
    }
    function unseal(id, text) {
        const [iv, tag, sealed] = text.split('$').slice(1).map((s) => Buffer.from(s, 'base64'));
        const decipher = crypto.createDecipheriv('aes-256-gcm', subkey('secret'), iv, { authTagLength: 16 }).setAAD(Buffer.from(String(id))).setAuthTag(tag);
        return Buffer.concat([decipher.update(sealed), decipher.final()]);
    }
    // Keyed, because 12 digits could be guessed from a plain hash.
    const recoveryHash = (id, code) => crypto.createHmac('sha256', subkey('recovery')).update(`${id}:${code}`).digest('hex');

    const get = (id) => db.prepare('SELECT * FROM second_steps WHERE account_id = ?').get(id);
    const isOn = (id) => Boolean(get(id)?.secret);
    const left = (id) => db.prepare('SELECT COUNT(*) AS n FROM recovery_codes WHERE account_id = ?').get(id).n;
    const tidy = (code) => (typeof code === 'string' ? code.replace(/[\s-]/g, '') : '');
    function remove(id) {
        db.prepare('DELETE FROM recovery_codes WHERE account_id = ?').run(id);
        db.prepare('DELETE FROM second_steps WHERE account_id = ?').run(id);
    }
    function together(work) {
        db.exec('BEGIN IMMEDIATE');
        try {
            const result = work();
            db.exec('COMMIT');
            return result;
        } catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    }

    // A code from the app or a recovery code. Either is used up here.
    function prove(id, given) {
        const row = get(id);
        const code = tidy(given);
        if (row?.secret && /^\d{12}$/.test(code)) {
            const { changes } = db.prepare('DELETE FROM recovery_codes WHERE account_id = ? AND hash = ?').run(id, recoveryHash(id, code));
            if (changes) {
                log('recovery code used', { account: id, detail: `${left(id)} left` });
                return;
            }
        } else if (row?.secret && /^\d{6}$/.test(code)) {
            const step = stepOf(unseal(id, row.secret), code, clock());
            if (step !== null) {
                const { changes } = db.prepare('UPDATE second_steps SET last_step = ? WHERE account_id = ? AND last_step < ?').run(step, id, step);
                if (changes) return;
                log('code refused', { account: id, actor: null, detail: 'already used' });
                throw refuse(400, 'That code was already used. Wait for your app to show the next one');
            }
        }
        log('code refused', { account: id, actor: null });
        throw refuse(400, 'That code is wrong. Use the newest one in your app, or a recovery code');
    }

    // Nothing changes for the account until `confirm`, so a setup left half way locks nobody out.
    function begin(id) {
        const secret = crypto.randomBytes(20);
        db.prepare(`INSERT INTO second_steps (account_id, next_secret, next_expires) VALUES (?, ?, ?)
            ON CONFLICT DO UPDATE SET next_secret = excluded.next_secret, next_expires = excluded.next_expires`).run(id, seal(id, secret), clock() + SETUP_MS);
        return base32(secret);
    }
    // Returns the recovery codes, which can't be read again.
    function confirm(id, given) {
        const row = get(id);
        if (!row?.next_secret || row.next_expires <= clock()) throw refuse(400, 'This setup has expired. Start again');
        const code = tidy(given);
        const step = /^\d{6}$/.test(code) ? stepOf(unseal(id, row.next_secret), code, clock()) : null;
        if (step === null) throw refuse(400, 'That code is wrong. Check that you added this account to your app, and that your phone\'s clock is right');
        const codes = new Set();
        while (codes.size < RECOVERY_CODES) codes.add(digits(crypto.randomInt(1e12), 12));
        together(() => {
            db.prepare('UPDATE second_steps SET secret = next_secret, last_step = ?, next_secret = NULL, next_expires = NULL WHERE account_id = ?').run(step, id);
            db.prepare('DELETE FROM recovery_codes WHERE account_id = ?').run(id);
            for (const c of codes) db.prepare('INSERT INTO recovery_codes VALUES (?, ?)').run(id, recoveryHash(id, c));
            log(row.secret ? 'second step replaced' : 'second step on', { account: id });
        });
        return [...codes].map((c) => c.match(/.{4}/g).join('-'));
    }
    // `event` says why: turned off by its owner, or reset by whoever manages them.
    const clear = (id, event, actor) => together(() => {
        remove(id);
        log(event, { account: id, actor });
    });
    // Run at the start, so that a wrong key is found then and not by the first person locked out.
    function checkKey() {
        for (const { account_id: id, secret } of db.prepare('SELECT * FROM second_steps WHERE secret IS NOT NULL').all()) {
            try {
                unseal(id, secret);
            } catch (error) {
                throw new Error('The key for second sign-in steps doesn\'t match the database. Put back the signin-key from the same backup', { cause: error });
            }
        }
    }
    return { isOn, left, prove, begin, confirm, clear, checkKey };
}

module.exports = { SETUP_MS, base32, codeAt, createSecondStep, openKey, unbase32 };
