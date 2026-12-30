'use strict';

const path = require('node:path');
const esbuild = require('esbuild');
const express = require('express');
const ranges = require('../contract/lib/ranges');
const { MAKERS, isNumbered } = require('../contract/lib/templates');
const bottleNumber = require('./bottleNumber');
const labelFile = require('./labelFile.mjs');
const labels = require('./labels');
const { buildJourney } = require('./journey');
const { outline } = require('./outline');
const { createAnchors } = require('./anchor');
const { createPlaces } = require('./places');
const { createAccounts } = require('./accounts');
const { createChecks } = require('./check');
const { limitByIp } = require('./limits');
const { ERRORS, publicError } = require('./messages');
const { phoneRoutes } = require('./phone');
const { createSignIn } = require('./signin');
const { createWorkspaces, workspaceRoutes } = require('./workspaces');

const MAX_SCANS = 5000;
const CHAIN_PAGE = 12;
const TRADE_MSP = 'Org2MSP';
const UNIT_PATH = /^[A-Z0-9][A-Z0-9-]{1,47}$/;

function httpError(status, message) {
    return Object.assign(new Error(message), { status });
}

function createApp({ ledger, enrol, db, publicUrl, signInKey, setupClosed, claimLimit = 10, gateway = null, trustProxy = 0, anchors = createAnchors({ db, ledger }) }) {
    const app = express();
    if (trustProxy) app.set('trust proxy', trustProxy);
    if (!signInKey) throw new Error('Give the key for second sign-in steps');
    const accounts = createAccounts(db, Date.now, signInKey);
    accounts.secondStep.checkKey();
    const workspaces = createWorkspaces(db);
    const inviteLink = (token) => `${publicUrl}/#invite=${token}`;
    const signIn = createSignIn({ accounts, workspaces, ledger, publicUrl, inviteLink, setupClosed });
    const checks = createChecks({ ledger, db });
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
    // Labels printed before workspaces have no workspace in their address and belong to the original one.
    app.get('/v{/:workspace}/:batch/:serial', page('verify.html'));
    app.get('/printer', page('printer.html'));
    app.get('/proof', page('proof.html'));
    app.get('/architecture', page('architecture.html'));
    const printerScript = esbuild.buildSync({
        entryPoints: [path.join(__dirname, 'client', 'printer.js')], bundle: true, minify: true, write: false, format: 'iife', target: 'es2022',
    }).outputFiles[0].text;
    app.get('/printer.js', (req, res) => res.type('js').send(printerScript));

    const unitOf = (req) => {
        const { workspace = '', batch } = req.params;
        const serial = Number(req.params.serial);
        if (!workspaces.get(workspace) || !UNIT_PATH.test(batch) || !Number.isInteger(serial) || serial < 1) throw publicError(404, 'unknown');
        return { workspace, batch, serial };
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

    app.get('/api/check{/:workspace}/:batch/:serial', limitByIp(60, 60000), async (req, res) => {
        res.json(publicView(await checks.scan(unitOf(req))));
    });

    app.post('/api/check{/:workspace}/:batch/:serial/claim', limitByIp(claimLimit, 60000), async (req, res) => {
        res.json(publicView(await checks.claim(unitOf(req), req.body.code)));
    });

    app.post('/api/check{/:workspace}/:batch/:serial/report', limitByIp(5, 60000), (req, res) => {
        const { workspace, batch, serial } = unitOf(req);
        const place = String(req.body.place || '').trim().slice(0, 200);
        if (!place) throw publicError(400, 'noPlace');
        db.prepare('INSERT INTO reports (at, workspace, batch_id, serial, place, note) VALUES (?, ?, ?, ?, ?, ?)')
            .run(new Date().toISOString(), workspace, batch, serial, place, String(req.body.note || '').trim().slice(0, 500));
        res.status(201).json({ ok: true });
    });

    // Asked by fingerprint, so only someone holding the file learns what the batch is.
    app.get('/api/label-file/:hash', limitByIp(30, 60000), async (req, res) => {
        const workspace = labels.fileWorkspace(db, req.params.hash);
        const batch = workspace !== null && await ledger.query(ledger.publicUser(workspace), 'batchByLabelFile', req.params.hash);
        if (!batch) throw httpError(404, 'Do not print this. It is not a label file recorded on the ledger');
        if (batch.status === 'RECALLED') throw httpError(409, `Do not print this. Batch ${batch.id} is recalled`);
        res.json({ id: batch.id, product: batch.product, quantity: batch.quantity, producer: batch.producer });
    });

    // For the server's own watchdog. Says only whether things work.
    app.get('/api/health', limitByIp(60, 60000), async (req, res) => {
        try {
            await ledger.ready();
        } catch (error) {
            console.error('Health check: the ledger is not ready:', error);
            return res.status(503).json({ ledger: false });
        }
        return res.json({ ledger: true, fingerprint: !anchors.problem() });
    });
    app.get('/api/fingerprints', limitByIp(60, 60000), (req, res) => res.json(anchors.published()));
    app.get('/api/fingerprints/:day/:part', limitByIp(60, 60000), (req, res) => {
        const { day, part } = req.params;
        const found = ['statement', 'timestamp'].includes(part) && anchors.file(day);
        if (!found) throw httpError(404, 'There is no fingerprint for that day');
        // The official tool looks for the statement beside its .ots file, under the same name.
        res.attachment(`trace-${day}.txt${part === 'timestamp' ? '.ots' : ''}`);
        if (part === 'statement') res.type('txt').send(found.statement);
        else res.type('application/octet-stream').send(Buffer.from(found.proof));
    });

    if (gateway) app.use('/gateway', phoneRoutes({ checks, ...gateway }));

    // ---- Signed in ----

    const api = express.Router();
    app.use('/api', api);
    api.use((req, res, next) => {
        res.set('Cache-Control', 'no-store');
        next();
    });
    api.use('/auth', signIn.auth);
    api.use(signIn.jsonOnly, signIn.required);
    const accountOf = (req) => ({ username: req.account.username, name: req.account.name, admin: Boolean(req.account.admin) });
    api.use('/workspaces', workspaceRoutes({ workspaces, accounts, enrol, inviteLink, anchors }));
    // The platform administrator has no ledger identity, so nothing past here can work for them.
    api.use((req, res, next) => {
        if (req.user.type !== 'platform') return next();
        if (req.method === 'GET' && req.path === '/me') return res.json({ type: 'platform', workspace: null, account: accountOf(req), participant: null, templates: [], participants: [] });
        throw httpError(403, 'The platform administrator can\'t see inside a workspace');
    });
    api.use('/accounts', signIn.people);
    const seesAll = (req) => ['regulator', 'overseer'].includes(req.user.type);
    const oversight = (req, res, next) => next(seesAll(req) ? undefined : httpError(403, 'Only the workspace owner or an overseer can see this'));

    api.get('/me', async (req, res) => {
        const participants = await ledger.query(req.user, 'listParticipants');
        res.json({
            type: req.user.type,
            workspace: { id: req.workspace.id, name: req.workspace.name },
            account: accountOf(req),
            participant: participants.find((p) => p.id === req.user.participant) || null,
            templates: await ledger.query(req.user, 'listTemplates'),
            participants: participants.map(({ id, name, kind, county, status }) => ({ id, name, kind, county, status })),
        });
    });
    api.get('/lots', async (req, res) => res.json(req.user.type === 'participant' ? await ledger.query(req.user, 'myStock') : []));
    api.get('/trace/:batch', async (req, res) => {
        const found = await ledger.query(req.user, 'trace', req.params.batch);
        const { visits, places: known } = await ledger.query(req.user, 'journey', req.params.batch);
        res.json({ ...found, journey: { ...buildJourney(visits), places: known.map((p) => places.describe(p, req.user)) } });
    });
    api.get('/outline', (req, res) => {
        const box = Object.fromEntries(['west', 'south', 'east', 'north'].map((side) => [side, Number(req.query[side])]));
        if (!Object.values(box).every(Number.isFinite)) throw httpError(400, 'Give the four sides of the map');
        res.json(outline(box));
    });

    api.get('/places', async (req, res) => {
        res.json((await ledger.query(req.user, 'listPlaces')).map((p) => places.describe(p, req.user)));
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
        const numbers = labels.reserveNumbers(db, req.user.workspace, batch.id, made);
        const home = `${publicUrl}/v${req.user.workspace && `/${req.user.workspace}`}`;
        const sealed = await labelFile.seal(made.codes.map((code, i) => ({
            serial: i + 1, number: bottleNumber.format(numbers[i]), url: `${home}/${batch.id}/${i + 1}`, code: labels.formatCode(code),
        })), printer.publicKey);
        // Hashes are stored before the ledger write: a batch on the ledger without them could never be checked.
        labels.save(db, made);
        const hash = labels.saveFile(db, req.user.workspace, sealed);
        res.status(201).json({ batch: await ledger.submit(req.user, 'createBatch', { ...batch, merkleRoot: made.root, labelFile: hash }) });
    });
    api.get('/batches/:id/labels', async (req, res) => {
        const batch = req.user.type === 'participant' && (await ledger.query(req.user, 'myBatches')).find((b) => b.id === req.params.id);
        if (!batch) throw httpError(404, 'You have no batch with this id');
        const sealed = labels.file(db, batch.labelFile);
        if (!sealed) throw httpError(404, 'There is no label file for this batch');
        res.attachment(`${batch.id}.labels.age`).type('application/octet-stream').send(sealed);
    });
    api.get('/bottling', async (req, res) => {
        const mine = (await ledger.query(req.user, 'myBatches')).filter((b) => b.activation && b.status === 'ACTIVE' && !b.activation.finishedAt);
        res.json(mine.map((b) => (
            { id: b.id, product: b.product, unit: b.unit, quantity: b.quantity, activated: ranges.countWithin(b.activation.active, 1, b.quantity) })));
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

    api.post('/participants', async (req, res) => {
        if (req.user.type !== 'regulator') throw httpError(403, 'Only the workspace owner can add a business');
        const { adminName, adminUsername, ...details } = req.body;
        const { workspace } = req.user;
        if (!UNIT_PATH.test(details.id)) throw httpError(400, 'A business id has 2 to 48 capital letters, digits or dashes');
        // A label printer works from its key file and never signs in.
        const signsIn = details.kind !== 'PRINTER';
        const person = signsIn && (adminName || adminUsername) ? accounts.check({ name: adminName, username: adminUsername }) : null;
        // First, so a failure can be tried again: a certificate can do nothing until its business is registered.
        if (signsIn) await enrol('participant', details.id, workspace);
        if (MAKERS.includes(details.kind)) await enrol('line', details.id, workspace);
        const made = await ledger.submit(req.user, 'registerParticipant', { ...details, mspId: TRADE_MSP });
        const account = person && accounts.add({ ...person, identity: workspace ? `${workspace}/${made.id}` : made.id, admin: true }, req.account.id);
        res.status(201).json({ ...made, link: account ? inviteLink(accounts.invite(account, req.account.id)) : null });
    });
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
            // Record ids would show rivals how often a business produces, so only those who see everything get them,
            // and of another workspace's entries nobody learns more than that they exist.
            blocks: shown.map(({ contentsMatch, ...b }) => ({
                ...b, sealed: sealed({ ...b, contentsMatch }),
                transactions: b.transactions.map(({ subject, workspace, code, digest, ...tx }) => {
                    if (workspace !== undefined && workspace !== req.user.workspace) return { elsewhere: true, valid: tx.valid };
                    return seesAll(req) ? { ...tx, subject } : tx;
                }),
            })),
        });
    });

    api.get('/batches/:id/proof', oversight, async (req, res) => {
        const batch = req.params.id.toUpperCase();
        const proof = await anchors.proof(req.user, batch);
        if (!proof.entries.length) {
            throw httpError(404, proof.waiting ? 'This batch is newer than the last daily fingerprint. Try again tomorrow' : 'There is no such batch');
        }
        res.attachment(`trace-proof-${batch}.json`).json(proof);
    });

    api.get('/alerts', oversight, async (req, res) => {
        res.json({
            duplicates: await ledger.query(req.user, 'listDuplicateClaims'),
            suspicious: db.prepare(`SELECT batch_id AS batchId, serial, kind, outcome, COUNT(*) AS times, MAX(at) AS lastAt
                FROM scans WHERE workspace = ? AND outcome IN ('unknown', 'mismatch', 'inactive', 'warn', 'danger') GROUP BY batch_id, serial, kind, outcome
                ORDER BY lastAt DESC LIMIT 100`).all(req.user.workspace),
            reports: db.prepare('SELECT at, batch_id AS batchId, serial, place, note FROM reports WHERE workspace = ? ORDER BY id DESC LIMIT 100').all(req.user.workspace),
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
