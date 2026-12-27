'use strict';

const path = require('node:path');
const express = require('express');
const QRCode = require('qrcode');
const labels = require('./labels');
const verdict = require('./verdict');

const UNIT_PATH = /^[A-Z0-9][A-Z0-9-]{1,47}$/;

function httpError(status, message) {
    return Object.assign(new Error(message), { status });
}

function limiter(max, windowMs) {
    const hits = new Map();
    return (req, res, next) => {
        const now = Date.now();
        if (hits.size > 10000) for (const [k, h] of hits) if (h.reset < now) hits.delete(k);
        const hit = hits.get(req.ip);
        if (!hit || hit.reset < now) hits.set(req.ip, { n: 1, reset: now + windowMs });
        else if (++hit.n > max) return next(httpError(429, 'Too many tries. Wait a minute and try again.'));
        return next();
    };
}

function createApp({ ledger, db, publicUrl, claimLimit = 10 }) {
    const app = express();
    app.disable('x-powered-by');
    app.use((req, res, next) => {
        res.set({
            'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
        });
        next();
    });
    app.use(express.json({ limit: '100kb' }));
    app.use((req, res, next) => {
        req.body ??= {};
        next();
    });
    app.use(express.static(path.join(__dirname, 'public')));

    // ---- Public ----

    const page = (file) => (req, res) => res.sendFile(path.join(__dirname, 'public', file));
    app.get('/v/:batch/:serial', page('verify.html'));

    const unitOf = (req) => {
        const serial = Number(req.params.serial);
        if (!UNIT_PATH.test(req.params.batch) || !Number.isInteger(serial) || serial < 1) throw httpError(404, 'This code is not on the register');
        return { batch: req.params.batch, serial };
    };
    const consumer = () => ledger.publicUser() || (() => { throw httpError(503, 'Checking is not available right now'); })();
    const record = (kind, { batch, serial }, outcome) => db
        .prepare('INSERT INTO scans (at, batch_id, serial, kind, outcome) VALUES (?, ?, ?, ?, ?)')
        .run(new Date().toISOString(), batch, serial, kind, outcome);

    async function readUnit(unit) {
        try {
            return await ledger.query(consumer(), 'checkUnit', unit.batch, unit.serial);
        } catch (e) {
            if (/does not exist|has only|no numbered/.test(e.message)) throw httpError(404, 'This code is not on the register');
            throw e;
        }
    }

    // Buyers see where a bottle has been, not licence numbers or the sizes of other people's orders.
    const publicView = (unit, result) => ({
        verdict: result,
        product: unit.batch.product,
        batch: unit.batch.id,
        serial: unit.serial,
        producer: { name: unit.producer.name, county: unit.producer.county },
        origin: unit.batch.origin,
        producedOn: unit.batch.producedOn,
        abv: unit.batch.abv,
        unitVolumeMl: unit.batch.unitVolumeMl,
        seller: unit.onSale ? { name: unit.holder.name, county: unit.holder.county } : null,
        journey: unit.lot.trail.filter((s) => ['PRODUCED', 'RECEIVED'].includes(s.action)).map((s) => ({ action: s.action, at: s.at })),
        canClaim: !unit.claim,
    });

    app.get('/api/check/:batch/:serial', limiter(60, 60000), async (req, res) => {
        const id = unitOf(req);
        const unit = await readUnit(id).catch((e) => {
            if (e.status === 404) record('SCAN', id, 'unknown');
            throw e;
        });
        const result = verdict.forScan(unit);
        record('SCAN', id, result.level);
        res.json(publicView(unit, result));
    });

    app.post('/api/check/:batch/:serial/claim', limiter(claimLimit, 60000), async (req, res) => {
        const id = unitOf(req);
        const unit = await readUnit(id);
        const proof = labels.proof(db, unit.batch.merkleRoot, id.serial);
        if (!proof) throw httpError(503, 'The label records for this batch are missing, so the code can\'t be checked');
        let outcome;
        try {
            outcome = await ledger.submit(consumer(), 'claimUnit', id.batch, id.serial, labels.normaliseCode(req.body.code), proof);
        } catch (e) {
            if (!/CODE_MISMATCH|Scratch code/.test(e.message)) throw e;
            record('CLAIM', id, 'mismatch');
            res.json({ verdict: { level: 'danger', title: 'This code does not match', detail: 'Check your typing. If it is right, the label is fake.' }, canClaim: true });
            return;
        }
        const result = verdict.forClaim({ ...unit, claim: outcome.claim }, outcome.first);
        record('CLAIM', id, outcome.first ? result.level : 'duplicate');
        res.json({ ...publicView(unit, result), canClaim: false });
    });

    app.post('/api/check/:batch/:serial/report', limiter(5, 60000), (req, res) => {
        const { batch, serial } = unitOf(req);
        const place = String(req.body.place || '').trim().slice(0, 200);
        if (!place) throw httpError(400, 'Say where you found it');
        db.prepare('INSERT INTO reports (at, batch_id, serial, place, note) VALUES (?, ?, ?, ?, ?)')
            .run(new Date().toISOString(), batch, serial, place, String(req.body.note || '').trim().slice(0, 500));
        res.status(201).json({ ok: true });
    });

    // ---- Trade and regulator ----

    const api = express.Router();
    app.use('/api', api);
    api.use((req, res, next) => {
        const [, token] = /^Bearer (.+)$/.exec(req.get('Authorization') || '') || [];
        const user = token && ledger.userByToken(token);
        if (!user) throw httpError(401, 'Sign in with your access token');
        req.user = user;
        next();
    });
    const regulatorOnly = (req, res, next) => next(req.user.type === 'regulator' ? undefined : httpError(403, 'Only the regulator can see this'));

    api.get('/me', async (req, res) => {
        const participants = await ledger.query(req.user, 'listParticipants');
        res.json({
            type: req.user.type,
            participant: participants.find((p) => p.id === req.user.name) || null,
            participants: participants.map(({ id, name, kind, county, status }) => ({ id, name, kind, county, status })),
        });
    });
    api.get('/lots', async (req, res) => {
        const lots = req.user.type === 'participant' ? await ledger.query(req.user, 'listLots', req.user.name) : [];
        const batches = new Map((await ledger.query(req.user, 'listBatches')).map((b) => [b.id, b]));
        const recalled = (id, seen = new Set()) => {
            if (seen.has(id)) return false;
            seen.add(id);
            const batch = batches.get(id);
            return batch.status === 'RECALLED' || batch.inputs.some((i) => recalled(i.batchId, seen));
        };
        res.json(lots.map((lot) => {
            const { product, unit, category } = batches.get(lot.batchId);
            return { ...lot, product, unit, category, recalled: recalled(lot.batchId) };
        }));
    });
    api.get('/trace/:batch', async (req, res) => res.json(await ledger.query(req.user, 'trace', req.params.batch)));

    api.post('/batches', async (req, res) => {
        const batch = { ...req.body };
        delete batch.merkleRoot;
        if (batch.unit !== 'BOTTLE') {
            res.status(201).json({ batch: await ledger.submit(req.user, 'createBatch', batch) });
            return;
        }
        const made = labels.create(batch.id, batch.quantity);
        // Hashes are stored before the ledger write: a batch on the ledger without them could never be checked.
        labels.save(db, made);
        const saved = await ledger.submit(req.user, 'createBatch', { ...batch, merkleRoot: made.root });
        res.status(201).json({
            batch: saved,
            labels: made.codes.map((code, i) => ({
                serial: i + 1, url: `${publicUrl}/v/${batch.id}/${i + 1}`, code: labels.formatCode(code),
            })),
        });
    });
    api.post('/lots/:id/dispatch', async (req, res) => res.json(
        await ledger.submit(req.user, 'dispatchLot', req.params.id, req.body.to, req.body.quantity)));
    for (const [action, fn] of [['receive', 'receiveLot'], ['reject', 'rejectLot'], ['cancel', 'cancelDispatch']]) {
        api.post(`/lots/:id/${action}`, async (req, res) => res.json(
            await ledger.submit(req.user, fn, req.params.id, req.body.note || '')));
    }
    api.post('/batches/:id/recall', async (req, res) => res.json(
        await ledger.submit(req.user, 'recallBatch', req.params.id, req.body.reason || '')));

    api.post('/participants', async (req, res) => res.status(201).json(
        await ledger.submit(req.user, 'registerParticipant', req.body)));
    api.post('/participants/:id/status', async (req, res) => res.json(
        await ledger.submit(req.user, 'setParticipantStatus', req.params.id, req.body.status, req.body.reason || '')));

    api.get('/alerts', regulatorOnly, async (req, res) => {
        res.json({
            duplicates: await ledger.query(req.user, 'listDuplicateClaims'),
            suspicious: db.prepare(`SELECT batch_id AS batchId, serial, kind, outcome, COUNT(*) AS times, MAX(at) AS lastAt
                FROM scans WHERE outcome IN ('unknown', 'mismatch', 'warn', 'danger') GROUP BY batch_id, serial, kind, outcome
                ORDER BY lastAt DESC LIMIT 100`).all(),
            reports: db.prepare('SELECT at, batch_id AS batchId, serial, place, note FROM reports ORDER BY id DESC LIMIT 100').all(),
        });
    });
    api.get('/qr', async (req, res) => {
        const url = String(req.query.url || '');
        if (!url.startsWith(`${publicUrl}/v/`)) throw httpError(400, 'Only this site\'s label links can be drawn');
        res.type('svg').send(await QRCode.toString(url, { type: 'svg', margin: 1 }));
    });
    api.use((req, res, next) => next(httpError(404, 'Not found')));

    // eslint-disable-next-line no-unused-vars
    app.use((error, req, res, next) => {
        const status = error.status || 500;
        if (status >= 500) console.error(`${req.method} ${req.path}:`, error);
        res.status(status).json({ error: status >= 500 && !error.status ? 'The ledger could not be reached. Try again.' : error.message });
    });
    return app;
}

module.exports = { createApp };
