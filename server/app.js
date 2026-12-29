'use strict';

const path = require('node:path');
const esbuild = require('esbuild');
const express = require('express');
const ranges = require('../contract/lib/ranges');
const { isNumbered } = require('../contract/lib/templates');
const bottleNumber = require('./bottleNumber');
const labelFile = require('./labelFile.mjs');
const labels = require('./labels');
const { buildJourney } = require('./journey');
const { outline } = require('./outline');
const { createPlaces } = require('./places');
const { createAccounts } = require('./accounts');
const { createChecks } = require('./check');
const { limitByIp } = require('./limits');
const { ERRORS, publicError } = require('./messages');
const { phoneRoutes } = require('./phone');
const { createSignIn } = require('./signin');

const MAX_SCANS = 5000;
const CHAIN_PAGE = 12;
const UNIT_PATH = /^[A-Z0-9][A-Z0-9-]{1,47}$/;

function httpError(status, message) {
    return Object.assign(new Error(message), { status });
}

function createApp({ ledger, db, publicUrl, claimLimit = 10, gateway = null, trustProxy = 0 }) {
    const app = express();
    if (trustProxy) app.set('trust proxy', trustProxy);
    const signIn = createSignIn({ accounts: createAccounts(db), ledger, publicUrl });
    const checks = createChecks({ ledger, db });
    const { consumer } = checks;
    const places = createPlaces(db);
    const whereArg = (body) => {
        const where = places.where(body);
        return where ? JSON.stringify(where) : '';
    };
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
    app.get('/printer', page('printer.html'));
    app.get('/architecture', page('architecture.html'));
    const printerScript = esbuild.buildSync({
        entryPoints: [path.join(__dirname, 'client', 'printer.js')], bundle: true, minify: true, write: false, format: 'iife', target: 'es2022',
    }).outputFiles[0].text;
    app.get('/printer.js', (req, res) => res.type('js').send(printerScript));

    const unitOf = (req) => {
        const serial = Number(req.params.serial);
        if (!UNIT_PATH.test(req.params.batch) || !Number.isInteger(serial) || serial < 1) throw publicError(404, 'unknown');
        return { batch: req.params.batch, serial };
    };

    // Buyers see where a bottle has been, not licence numbers or the sizes of other people's orders.
    const publicView = ({ unit, verdict, canClaim }) => ({
        verdict,
        canClaim,
        ...(unit && facts(unit)),
    });
    const facts = (unit) => ({
        product: unit.batch.product,
        batch: unit.batch.id,
        serial: unit.serial,
        producer: { name: unit.producer.name, county: unit.producer.county },
        origin: unit.batch.origin,
        producedOn: unit.batch.producedOn,
        abv: unit.batch.abv,
        unitVolumeMl: unit.batch.unitVolumeMl,
        unit: unit.batch.unit,
        packSize: unit.batch.packSize,
        packUnit: unit.batch.packUnit,
        // Only the details whose template marks them for buyers.
        details: unit.template.fields.filter((f) => f.public && Object.hasOwn(unit.batch.details || {}, f.key))
            .map((f) => ({ label: f.label, labelSw: f.labelSw, type: f.type, value: unit.batch.details[f.key] })),
        seller: unit.onSale ? { name: unit.holder.name, county: unit.holder.county } : null,
        journey: unit.lot.trail.filter((s) => ['PRODUCED', 'RECEIVED'].includes(s.action)).map((s) => ({ action: s.action, at: s.at })),
    });

    app.get('/api/check/:batch/:serial', limitByIp(60, 60000), async (req, res) => {
        res.json(publicView(await checks.scan(unitOf(req))));
    });

    app.post('/api/check/:batch/:serial/claim', limitByIp(claimLimit, 60000), async (req, res) => {
        res.json(publicView(await checks.claim(unitOf(req), req.body.code)));
    });

    app.post('/api/check/:batch/:serial/report', limitByIp(5, 60000), (req, res) => {
        const { batch, serial } = unitOf(req);
        const place = String(req.body.place || '').trim().slice(0, 200);
        if (!place) throw publicError(400, 'noPlace');
        db.prepare('INSERT INTO reports (at, batch_id, serial, place, note) VALUES (?, ?, ?, ?, ?)')
            .run(new Date().toISOString(), batch, serial, place, String(req.body.note || '').trim().slice(0, 500));
        res.status(201).json({ ok: true });
    });

    // Asked by fingerprint, so only someone holding the file learns what the batch is.
    app.get('/api/label-file/:hash', limitByIp(30, 60000), async (req, res) => {
        const batch = (await ledger.query(consumer(), 'listBatches')).find((b) => b.labelFile === req.params.hash);
        if (!batch) throw httpError(404, 'Do not print this. It is not a label file recorded on the ledger');
        if (batch.status === 'RECALLED') throw httpError(409, `Do not print this. Batch ${batch.id} is recalled`);
        const producer = (await ledger.query(consumer(), 'listParticipants')).find((p) => p.id === batch.producer);
        res.json({ id: batch.id, product: batch.product, quantity: batch.quantity, producer: producer.name });
    });

    if (gateway) app.use('/gateway', phoneRoutes({ checks, ...gateway }));

    // ---- Trade and regulator ----

    const api = express.Router();
    app.use('/api', api);
    api.use((req, res, next) => {
        res.set('Cache-Control', 'no-store');
        next();
    });
    api.use('/auth', signIn.auth);
    api.use(signIn.jsonOnly, signIn.required);
    api.use('/accounts', signIn.people);
    const regulatorOnly = (req, res, next) => next(req.user.type === 'regulator' ? undefined : httpError(403, 'Only the regulator can see this'));

    api.get('/me', async (req, res) => {
        const participants = await ledger.query(req.user, 'listParticipants');
        res.json({
            type: req.user.type,
            account: { username: req.account.username, name: req.account.name, admin: Boolean(req.account.admin) },
            participant: participants.find((p) => p.id === req.user.participant) || null,
            templates: await ledger.query(req.user, 'listTemplates'),
            participants: participants.map(({ id, name, kind, county, status }) => ({ id, name, kind, county, status })),
        });
    });
    api.get('/lots', async (req, res) => {
        const lots = req.user.type === 'participant' ? await ledger.query(req.user, 'listLots', req.user.participant) : [];
        const activations = new Map((await ledger.query(req.user, 'listActivations')).map((a) => [a.batchId, a]));
        const batches = new Map((await ledger.query(req.user, 'listBatches')).map((b) => [b.id, b]));
        const recalled = (id, seen = new Set()) => {
            if (seen.has(id)) return false;
            seen.add(id);
            const batch = batches.get(id);
            return batch.status === 'RECALLED' || batch.inputs.some((i) => recalled(i.batchId, seen));
        };
        res.json(lots.map((lot) => {
            const { product, unit, category, producer, requiredSteps = [] } = batches.get(lot.batchId);
            const done = lot.trail.filter((s) => s.work).map((s) => s.work.name.toLowerCase());
            const missing = producer === lot.holder ? requiredSteps.filter((name) => !done.includes(name.toLowerCase())) : [];
            const activation = activations.get(lot.batchId) || { active: [], finishedAt: null };
            const ready = isNumbered(unit) ? ranges.ready(activation, lot) : lot.quantity;
            return { ...lot, product, unit, category, ready, missing, recalled: recalled(lot.batchId) };
        }));
    });
    api.get('/trace/:batch', async (req, res) => {
        const found = await ledger.query(req.user, 'trace', req.params.batch);
        const older = await Promise.all(found.ancestors.map((a) => ledger.query(req.user, 'trace', a.id)));
        const journey = buildJourney(found.batch.id, new Map([found, ...older].map((t) => [t.batch.id, t])));
        const visited = new Set(journey.steps.map((s) => s.where?.place));
        const known = (await ledger.query(req.user, 'listPlaces')).filter((p) => visited.has(p.id));
        res.json({ ...found, journey: { ...journey, places: known.map((p) => places.describe(p, req.user)) } });
    });
    api.get('/outline', (req, res) => {
        const box = Object.fromEntries(['west', 'south', 'east', 'north'].map((side) => [side, Number(req.query[side])]));
        if (!Object.values(box).every(Number.isFinite)) throw httpError(400, 'Give the four sides of the map');
        res.json(outline(box));
    });

    api.get('/places', async (req, res) => {
        const all = await ledger.query(req.user, 'listPlaces');
        res.json(all.filter((p) => req.user.type === 'regulator' || p.owner === req.user.participant).map((p) => places.describe(p, req.user)));
    });
    api.post('/places', async (req, res) => {
        const { name, type, area, lat, lng } = req.body;
        // Kept here first: a place on the ledger with no pin could never be shown.
        const made = places.add(req.user.participant, { name, lat, lng });
        res.status(201).json(places.describe(await ledger.submit(req.user, 'registerPlace', { ...made, type, area }), req.user));
    });
    api.post('/places/:id/close', async (req, res) => res.json(
        places.describe(await ledger.submit(req.user, 'closePlace', req.params.id), req.user)));
    api.post('/lots/:id/steps', async (req, res) => {
        const { name, startedAt, endedAt, note } = req.body;
        res.status(201).json(await ledger.submit(req.user, 'recordStep', req.params.id, { name, startedAt, endedAt, note, where: places.where(req.body) }));
    });

    api.post('/batches', async (req, res) => {
        const batch = { ...req.body, where: places.where(req.body) };
        delete batch.place;
        delete batch.position;
        delete batch.merkleRoot;
        delete batch.labelFile;
        if (!isNumbered(batch.unit)) {
            res.status(201).json({ batch: await ledger.submit(req.user, 'createBatch', batch) });
            return;
        }
        const printer = (await ledger.query(req.user, 'listParticipants')).find((p) => p.id === batch.printer && p.publicKey);
        if (!printer) throw httpError(400, 'Choose a licensed label printer');
        const made = labels.create(batch.id, batch.quantity);
        const numbers = labels.reserveNumbers(db, batch.id, made);
        const sealed = await labelFile.seal(made.codes.map((code, i) => ({
            serial: i + 1, number: bottleNumber.format(numbers[i]), url: `${publicUrl}/v/${batch.id}/${i + 1}`, code: labels.formatCode(code),
        })), printer.publicKey);
        // Hashes are stored before the ledger write: a batch on the ledger without them could never be checked.
        labels.save(db, made);
        const hash = labels.saveFile(db, sealed);
        res.status(201).json({ batch: await ledger.submit(req.user, 'createBatch', { ...batch, merkleRoot: made.root, labelFile: hash }) });
    });
    api.get('/batches/:id/labels', async (req, res) => {
        const batch = (await ledger.query(req.user, 'listBatches')).find((b) => b.id === req.params.id);
        if (!batch || req.user.type !== 'participant' || batch.producer !== req.user.participant) throw httpError(404, 'You have no batch with this id');
        const sealed = labels.file(db, batch.labelFile);
        if (!sealed) throw httpError(404, 'There is no label file for this batch');
        res.attachment(`${batch.id}.labels.age`).type('application/octet-stream').send(sealed);
    });
    api.get('/bottling', async (req, res) => {
        const activations = new Map((await ledger.query(req.user, 'listActivations')).map((a) => [a.batchId, a]));
        const mine = (await ledger.query(req.user, 'listBatches'))
            .filter((b) => b.producer === req.user.participant && isNumbered(b.unit) && b.status === 'ACTIVE');
        res.json(mine.map((b) => {
            const { active, finishedAt } = activations.get(b.id) || { active: [], finishedAt: null };
            return { id: b.id, product: b.product, unit: b.unit, quantity: b.quantity, activated: ranges.countWithin(active, 1, b.quantity), finishedAt };
        }).filter((b) => !b.finishedAt));
    });
    api.post('/batches/:id/activate', async (req, res) => {
        const { serials } = req.body;
        if (!Array.isArray(serials) || !serials.length || serials.length > MAX_SCANS || !serials.every(Number.isSafeInteger)) {
            throw httpError(400, `Send 1 to ${MAX_SCANS} label numbers`);
        }
        res.json(await ledger.submit(req.user, 'activateUnits', req.params.id, ranges.fromNumbers(serials), whereArg(req.body)));
    });
    api.post('/batches/:id/finish', async (req, res) => res.json(await ledger.submit(req.user, 'finishBottling', req.params.id)));
    api.post('/lots/:id/dispatch', async (req, res) => res.json(
        await ledger.submit(req.user, 'dispatchLot', req.params.id, req.body.to, req.body.quantity, whereArg(req.body))));
    api.post('/lots/:id/receive', async (req, res) => res.json(
        await ledger.submit(req.user, 'receiveLot', req.params.id, req.body.note || '', whereArg(req.body))));
    for (const [action, fn] of [['reject', 'rejectLot'], ['cancel', 'cancelDispatch']]) {
        api.post(`/lots/:id/${action}`, async (req, res) => res.json(
            await ledger.submit(req.user, fn, req.params.id, req.body.note || '')));
    }
    api.post('/batches/:id/recall', async (req, res) => res.json(
        await ledger.submit(req.user, 'recallBatch', req.params.id, req.body.reason || '')));

    // The contract decides who may do this.
    api.post('/templates', async (req, res) => res.status(201).json(await ledger.submit(req.user, 'saveTemplate', req.body)));
    api.post('/templates/:id/status', async (req, res) => res.json(
        await ledger.submit(req.user, 'setTemplateStatus', req.params.id, req.body.status)));

    api.post('/participants', async (req, res) => res.status(201).json(
        await ledger.submit(req.user, 'registerParticipant', req.body)));
    api.post('/participants/:id/status', async (req, res) => res.json(
        await ledger.submit(req.user, 'setParticipantStatus', req.params.id, req.body.status, req.body.reason || '')));

    api.get('/chain', async (req, res) => {
        const tip = await ledger.chainInfo(req.user);
        const end = Math.min(tip.height, Number(req.query.before) || tip.height);
        if (!Number.isInteger(end) || end < 1) throw httpError(400, 'Choose a block number');
        const first = Math.max(0, end - CHAIN_PAGE);
        // One extra block on each side, so the links at both edges are checked too.
        const from = Math.max(0, first - 1);
        const read = await Promise.all(Array.from({ length: Math.min(tip.height, end + 1) - from }, (_, i) => ledger.block(req.user, from + i)));
        const at = (n) => read[n - from];
        const sealed = (b) => b.contentsMatch && (b.number === 0 || b.previousHash === at(b.number - 1).hash)
            && b.hash === (b.number === tip.height - 1 ? tip.hash : at(b.number + 1).previousHash);
        const shown = read.filter((b) => b.number >= first && b.number < end);
        res.json({
            height: tip.height,
            // Record ids would show rivals how often a business produces, so only the regulator gets them.
            blocks: shown.map(({ contentsMatch, ...b }) => ({
                ...b, sealed: sealed({ ...b, contentsMatch }),
                transactions: b.transactions.map(({ subject, ...tx }) => (req.user.type === 'regulator' ? { ...tx, subject } : tx)),
            })),
        });
    });

    api.get('/alerts', regulatorOnly, async (req, res) => {
        res.json({
            duplicates: await ledger.query(req.user, 'listDuplicateClaims'),
            suspicious: db.prepare(`SELECT batch_id AS batchId, serial, kind, outcome, COUNT(*) AS times, MAX(at) AS lastAt
                FROM scans WHERE outcome IN ('unknown', 'mismatch', 'inactive', 'warn', 'danger') GROUP BY batch_id, serial, kind, outcome
                ORDER BY lastAt DESC LIMIT 100`).all(),
            reports: db.prepare('SELECT at, batch_id AS batchId, serial, place, note FROM reports ORDER BY id DESC LIMIT 100').all(),
        });
    });
    api.use((req, res, next) => next(httpError(404, 'Not found')));

    // eslint-disable-next-line no-unused-vars
    app.use((error, req, res, next) => {
        const status = error.status || 500;
        if (status >= 500) console.error(`${req.method} ${req.path}:`, error);
        const { message, sw } = status >= 500 && !error.status ? { message: ERRORS.ledgerDown.en, sw: ERRORS.ledgerDown.sw } : error;
        res.status(status).json({ error: message, sw });
    });
    return app;
}

module.exports = { createApp };
