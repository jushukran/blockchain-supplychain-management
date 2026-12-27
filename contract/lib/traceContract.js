'use strict';

const { Contract } = require('fabric-contract-api');
const { REGULATOR_MSP, ROLE_ATTR, PARTICIPANT_ATTR } = require('./config');
const { leafHash, verifyProof } = require('./merkle');
const ranges = require('./ranges');
const v = require('./validate');

const KINDS = ['FARMER', 'COOPERATIVE', 'PROCESSOR', 'MANUFACTURER', 'DISTRIBUTOR', 'RETAILER', 'PRINTER'];
const PRODUCERS = ['FARMER', 'COOPERATIVE', 'PROCESSOR', 'MANUFACTURER'];
const CATEGORIES = ['PRODUCE', 'ALCOHOL'];
// An age X25519 public key. Label files are encrypted to it, so only the regulator may record one.
const PRINTER_KEY = /^age1[02-9ac-hj-np-z]{58}$/;
const UNITS = ['GRAM', 'MILLILITRE', 'BOTTLE'];
const MAX_ANCESTRY = 200;
const MAX_RANGES = 5000;

class TraceContract extends Contract {
    constructor() {
        super('Trace');
    }

    // ---- Participants (regulator only) ----

    async registerParticipant(ctx, json) {
        this._requireRegulator(ctx);
        const p = v.parse(json, 'Participant');
        const id = v.id(p.id, 'Participant id');
        const key = this._key(ctx, 'participant', id);
        if (await this._get(ctx, key)) v.fail(`Participant ${id} already exists`);
        const record = {
            id,
            name: v.text(p.name, 'Name'),
            kind: v.oneOf(p.kind, KINDS, 'Kind'),
            county: v.text(p.county, 'County', 60),
            mspId: v.text(p.mspId, 'MSP id', 60),
            licence: v.text(p.licence, 'Licence number', 60),
            licenceExpires: v.date(p.licenceExpires, 'Licence expiry'),
            status: 'ACTIVE',
            registeredAt: this._now(ctx),
        };
        if (record.kind === 'PRINTER') {
            if (!PRINTER_KEY.test(p.publicKey || '')) v.fail('A label printer needs its public key, which starts with age1');
            record.publicKey = p.publicKey;
        }
        await this._put(ctx, key, record);
        return JSON.stringify(record);
    }

    async setParticipantStatus(ctx, id, status, reason) {
        this._requireRegulator(ctx);
        const record = await this._participant(ctx, id);
        record.status = v.oneOf(status, ['ACTIVE', 'SUSPENDED'], 'Status');
        record.statusReason = v.text(reason, 'Reason');
        await this._put(ctx, this._key(ctx, 'participant', id), record);
        this._emit(ctx, 'ParticipantStatus', { id, status, reason: record.statusReason });
        return JSON.stringify(record);
    }

    async renewLicence(ctx, id, licence, expires) {
        this._requireRegulator(ctx);
        const record = await this._participant(ctx, id);
        record.licence = v.text(licence, 'Licence number', 60);
        record.licenceExpires = v.date(expires, 'Licence expiry');
        await this._put(ctx, this._key(ctx, 'participant', id), record);
        return JSON.stringify(record);
    }

    async listParticipants(ctx) {
        return JSON.stringify((await this._scan(ctx, 'participant', [])).map((r) => r.value));
    }

    // ---- Production ----

    async createBatch(ctx, json) {
        const caller = await this._caller(ctx, PRODUCERS);
        const b = v.parse(json, 'Batch');
        const id = v.id(b.id, 'Batch id');
        const key = this._key(ctx, 'batch', id);
        if (await this._get(ctx, key)) v.fail(`Batch ${id} already exists`);

        const category = v.oneOf(b.category, CATEGORIES, 'Category');
        const unit = v.oneOf(b.unit, UNITS, 'Unit');
        const quantity = v.count(b.quantity, 'Quantity');
        const serialised = unit === 'BOTTLE';
        if (category === 'ALCOHOL' && caller.kind !== 'MANUFACTURER') {
            v.fail('Only a licensed manufacturer can create an alcohol batch');
        }
        if (serialised && !/^[0-9a-f]{64}$/.test(b.merkleRoot || '')) {
            v.fail('A bottled batch needs the Merkle root of its labels');
        }
        if (serialised) {
            if (!/^[0-9a-f]{64}$/.test(b.labelFile || '')) v.fail('A bottled batch needs the hash of its encrypted label file');
            const printer = await this._participant(ctx, b.printer);
            if (printer.kind !== 'PRINTER') v.fail(`${printer.id} is not a licensed label printer`);
            this._requireActive(ctx, printer);
        }

        const batch = {
            id,
            category,
            product: v.text(b.product, 'Product name'),
            unit,
            quantity,
            unitVolumeMl: serialised ? v.count(b.unitVolumeMl, 'Bottle size (ml)', 100000) : null,
            // Alcohol strength in hundredths of a percent: 40% is 4000.
            abv: category === 'ALCOHOL' ? v.count(b.abv, 'Alcohol strength', 10000) : null,
            producer: caller.id,
            origin: v.text(b.origin, 'Origin'),
            producedOn: v.date(b.producedOn, 'Production date'),
            exciseStamps: v.optionalText(b.exciseStamps, 'Excise stamp range', 120),
            certification: v.optionalText(b.certification, 'Certification', 120),
            merkleRoot: serialised ? b.merkleRoot : null,
            printer: serialised ? b.printer : null,
            labelFile: serialised ? b.labelFile : null,
            inputs: [],
            status: 'ACTIVE',
            createdAt: this._now(ctx),
            txId: ctx.stub.getTxID(),
        };
        batch.inputs = await this._consumeInputs(ctx, caller, batch, b.inputs || []);
        await this._put(ctx, key, batch);
        if (serialised) await this._put(ctx, this._key(ctx, 'activation', id), { batchId: id, active: [], finishedAt: null });

        const lot = {
            id,
            batchId: id,
            parent: null,
            quantity,
            from: serialised ? 1 : null,
            to: serialised ? quantity : null,
            holder: caller.id,
            status: 'HELD',
            recipient: null,
            splits: 0,
            trail: [this._step(ctx, 'PRODUCED', caller.id, null, quantity)],
        };
        await this._putLot(ctx, lot, null);
        this._emit(ctx, 'BatchCreated', { id, producer: caller.id, category, quantity, unit });
        return JSON.stringify(batch);
    }

    async _consumeInputs(ctx, caller, batch, inputs) {
        if (!Array.isArray(inputs) || inputs.length > 50) v.fail('Inputs must be a list of at most 50 lots');
        const seen = new Set();
        const used = [];
        let measureIn = 0;
        let comparable = inputs.length > 0;
        const outMeasure = this._measure(batch);

        for (const input of inputs) {
            const lotId = v.lotId(input.lotId, 'Input lot id');
            // Fabric reads don't see this transaction's own writes, so a repeated lot would be counted twice.
            if (seen.has(lotId)) v.fail(`Lot ${lotId} is listed twice`);
            seen.add(lotId);
            const quantity = v.count(input.quantity, 'Input quantity');
            const lot = await this._lot(ctx, lotId);
            const source = await this._batch(ctx, lot.batchId);
            this._requireHeld(lot, caller);
            await this._requireNotRecalled(ctx, source);
            if (source.unit === 'BOTTLE') v.fail(`Lot ${lotId} is bottled and can't be used as an ingredient`);
            if (quantity > lot.quantity) v.fail(`Lot ${lotId} has only ${lot.quantity} left`);

            const inMeasure = this._measure({ ...source, quantity });
            if (inMeasure.kind === outMeasure.kind) measureIn += inMeasure.amount;
            else comparable = false;

            const before = { ...lot };
            lot.quantity -= quantity;
            if (lot.quantity === 0) lot.status = 'CONSUMED';
            lot.trail.push(this._step(ctx, 'USED', caller.id, null, quantity, batch.id));
            await this._putLot(ctx, lot, before);
            used.push({ lotId, batchId: source.id, quantity });
        }
        if (comparable && outMeasure.amount > measureIn) {
            v.fail(outMeasure.kind === 'PURE_ALCOHOL'
                ? 'The batch contains more pure alcohol than its ingredients'
                : 'The batch is larger than its ingredients');
        }
        return used;
    }

    // Spirit is diluted before bottling, so alcohol is balanced on pure alcohol and not on volume.
    _measure({ category, unit, quantity, unitVolumeMl, abv }) {
        const amount = quantity * (unit === 'BOTTLE' ? unitVolumeMl : 1);
        if (category === 'ALCOHOL' && unit !== 'GRAM') return { kind: 'PURE_ALCOHOL', amount: amount * abv };
        return { kind: unit === 'GRAM' ? 'MASS' : 'VOLUME', amount };
    }

    // ---- Bottling: a label is dead until the line scans it on a filled bottle ----

    async activateUnits(ctx, batchId, rangesJson) {
        const { batch, activation } = await this._bottling(ctx, batchId);
        await this._requireNotRecalled(ctx, batch);
        const added = v.parse(rangesJson, 'Bottle numbers');
        if (!Array.isArray(added) || !added.length || added.length > MAX_RANGES) v.fail(`Send 1 to ${MAX_RANGES} ranges of bottle numbers`);
        for (const range of added) {
            if (!Array.isArray(range) || range.length !== 2) v.fail('A range is a first and a last bottle number');
            if (this._serial(batch, range[0]) > this._serial(batch, range[1])) v.fail('A range must start before it ends');
        }
        activation.active = ranges.merge([...activation.active, ...added]);
        if (activation.active.length > MAX_RANGES) v.fail('Too many gaps in this run. Scan the missing bottles first');
        await this._put(ctx, this._key(ctx, 'activation', batchId), activation);
        this._emit(ctx, 'UnitsActivated', { batchId, ranges: added });
        return JSON.stringify(activation);
    }

    // Labels not scanned by now were spoiled, lost or stolen. They can never be activated afterwards.
    async finishBottling(ctx, batchId) {
        const { batch, activation, caller } = await this._bottling(ctx, batchId);
        const voided = batch.quantity - ranges.countWithin(activation.active, 1, batch.quantity);
        activation.finishedAt = this._now(ctx);
        await this._put(ctx, this._key(ctx, 'activation', batchId), activation);
        if (voided) {
            // Unscanned bottles can't be dispatched, so they are all still in the producer's original lot.
            const lot = await this._lot(ctx, batchId);
            this._requireHeld(lot, caller);
            const before = { ...lot };
            lot.quantity = ranges.countWithin(activation.active, lot.from, lot.to);
            if (lot.quantity === 0) lot.status = 'CONSUMED';
            lot.trail.push(this._step(ctx, 'VOIDED', caller.id, null, voided));
            await this._putLot(ctx, lot, before);
        }
        this._emit(ctx, 'BottlingFinished', { batchId, voided });
        return JSON.stringify({ ...activation, voided });
    }

    async listActivations(ctx) {
        return JSON.stringify((await this._scan(ctx, 'activation', [])).map((r) => r.value));
    }

    async _bottling(ctx, batchId) {
        const caller = await this._caller(ctx, PRODUCERS, 'line');
        const batch = await this._batch(ctx, batchId);
        if (batch.producer !== caller.id) v.fail(`Batch ${batchId} is not made by ${caller.id}`);
        if (batch.unit !== 'BOTTLE') v.fail(`Batch ${batchId} has no numbered bottles`);
        const activation = await this._activation(ctx, batchId);
        if (activation.finishedAt) v.fail(`Bottling of ${batchId} is finished`);
        return { caller, batch, activation };
    }

    // Batches made before activation existed have no record, so their labels count as never activated.
    async _activation(ctx, batchId) {
        return await this._get(ctx, this._key(ctx, 'activation', batchId)) || { batchId, active: [], finishedAt: null };
    }

    // ---- Custody: a transfer completes only when the receiver confirms it ----

    async dispatchLot(ctx, lotId, recipientId, quantityArg) {
        const caller = await this._caller(ctx);
        const lot = await this._lot(ctx, lotId);
        this._requireHeld(lot, caller);
        const batch = await this._batch(ctx, lot.batchId);
        await this._requireNotRecalled(ctx, batch);
        const recipient = await this._participant(ctx, recipientId);
        if (recipient.kind === 'PRINTER') v.fail('A label printer can\'t receive stock');
        if (recipient.id === caller.id) v.fail('You already hold this lot');
        this._requireActive(ctx, recipient);
        const quantity = v.count(quantityArg, 'Quantity');
        if (quantity > lot.quantity) v.fail(`Lot ${lotId} has only ${lot.quantity} left`);
        let last = null;
        if (batch.unit === 'BOTTLE') {
            const activation = await this._activation(ctx, batch.id);
            const ready = ranges.ready(activation, lot);
            if (quantity > ready) v.fail(`Only ${ready} bottles from number ${lot.from} are activated. Scan the rest or finish the bottling run`);
            last = ranges.reach(activation.active, lot.from, quantity);
        }

        const before = { ...lot };
        let moving = lot;
        let movingBefore = before;
        if (quantity < lot.quantity) {
            lot.splits += 1;
            moving = {
                ...lot,
                id: v.lotId(`${lot.id}.${lot.splits}`, 'New lot id'),
                parent: lot.id,
                quantity,
                to: last,
                splits: 0,
                trail: [...lot.trail],
            };
            movingBefore = null;
            lot.quantity -= quantity;
            if (last !== null) lot.from = last + 1;
            await this._putLot(ctx, lot, before);
        }
        moving.status = 'IN_TRANSIT';
        moving.recipient = recipient.id;
        moving.trail.push(this._step(ctx, 'DISPATCHED', caller.id, recipient.id, quantity));
        await this._putLot(ctx, moving, movingBefore);
        this._emit(ctx, 'LotDispatched', { lotId: moving.id, from: caller.id, to: recipient.id, quantity });
        return JSON.stringify(moving);
    }

    async receiveLot(ctx, lotId, note) {
        return this._settle(ctx, lotId, 'RECEIVED', note);
    }

    async rejectLot(ctx, lotId, note) {
        return this._settle(ctx, lotId, 'REJECTED', v.text(note, 'Reason'));
    }

    // Without this, goods sent to a participant who is then suspended would be stuck in transit.
    async cancelDispatch(ctx, lotId, note) {
        return this._settle(ctx, lotId, 'CANCELLED', v.text(note, 'Reason'));
    }

    async _settle(ctx, lotId, action, note) {
        const caller = await this._caller(ctx);
        const lot = await this._lot(ctx, lotId);
        const expected = action === 'CANCELLED' ? lot.holder : lot.recipient;
        if (lot.status !== 'IN_TRANSIT' || expected !== caller.id) {
            v.fail(`Lot ${lotId} is not on its way ${action === 'CANCELLED' ? 'from' : 'to'} ${caller.id}`);
        }
        const before = { ...lot };
        const sender = lot.holder;
        if (action === 'RECEIVED') lot.holder = caller.id;
        lot.status = 'HELD';
        lot.recipient = null;
        lot.trail.push(this._step(ctx, action, sender, caller.id, lot.quantity,
            v.optionalText(note, 'Note', 200)));
        await this._putLot(ctx, lot, before);
        this._emit(ctx, 'LotSettled', { lotId, action, from: sender, by: caller.id });
        return JSON.stringify(lot);
    }

    async listLots(ctx, participantId) {
        const rows = await this._scan(ctx, 'lotFor', [v.id(participantId, 'Participant id')]);
        const lots = [];
        for (const { parts } of rows) lots.push(await this._lot(ctx, parts[1]));
        return JSON.stringify(lots);
    }

    // ---- Recall ----

    async recallBatch(ctx, batchId, reason) {
        const batch = await this._batch(ctx, batchId);
        if (!this._isRegulator(ctx)) {
            const caller = await this._caller(ctx);
            if (caller.id !== batch.producer) v.fail('Only the producer or the regulator can recall a batch');
        }
        if (batch.status === 'RECALLED') v.fail(`Batch ${batchId} is already recalled`);
        batch.status = 'RECALLED';
        batch.recall = { reason: v.text(reason, 'Reason'), at: this._now(ctx), txId: ctx.stub.getTxID() };
        await this._put(ctx, this._key(ctx, 'batch', batchId), batch);
        this._emit(ctx, 'BatchRecalled', { id: batchId, reason: batch.recall.reason });
        return JSON.stringify(batch);
    }

    async listBatches(ctx) {
        return JSON.stringify((await this._scan(ctx, 'batch', [])).map((r) => r.value));
    }

    // ---- Consumer checks ----

    async trace(ctx, batchId) {
        const batch = await this._batch(ctx, batchId);
        const ancestors = await this._ancestors(ctx, batch);
        const lots = (await this._lotsOf(ctx, batchId));
        return JSON.stringify({ batch, ancestors, recalledBy: this._recalled([batch, ...ancestors]), lots });
    }

    async checkUnit(ctx, batchId, serialArg) {
        const batch = await this._batch(ctx, batchId);
        const serial = this._serial(batch, serialArg);
        const lot = (await this._lotsOf(ctx, batchId)).find((l) => serial >= l.from && serial <= l.to);
        if (!lot) v.fail(`No lot covers ${batchId} number ${serial}`);
        const holder = await this._participant(ctx, lot.holder);
        const { active } = await this._activation(ctx, batchId);
        const ancestors = await this._ancestors(ctx, batch);
        return JSON.stringify({
            batch,
            serial,
            lot,
            holder,
            producer: await this._participant(ctx, batch.producer),
            activated: ranges.has(active, serial),
            onSale: holder.kind === 'RETAILER' && lot.status === 'HELD',
            recalledBy: this._recalled([batch, ...ancestors]),
            claim: await this._get(ctx, this._key(ctx, 'claim', batchId, String(serial))),
        });
    }

    // Two people claiming the same bottle read and write one key, so Fabric can only commit one as the first.
    async claimUnit(ctx, batchId, serialArg, secret, proofJson) {
        const batch = await this._batch(ctx, batchId);
        const serial = this._serial(batch, serialArg);
        const proof = v.parse(proofJson, 'Proof');
        if (!Array.isArray(proof) || proof.length > 40) v.fail('Proof must be a list of at most 40 steps');
        for (const step of proof) {
            if (!step || !/^[0-9a-f]{64}$/.test(step.hash) || typeof step.left !== 'boolean') v.fail('Malformed proof');
        }
        const leaf = leafHash(batchId, serial, v.text(secret, 'Scratch code', 64));
        if (!verifyProof(leaf, proof, batch.merkleRoot)) v.fail('CODE_MISMATCH: this scratch code was never issued for this bottle');

        const { active } = await this._activation(ctx, batchId);
        if (!ranges.has(active, serial)) v.fail('LABEL_INACTIVE: this label was never activated on the bottling line');

        const key = this._key(ctx, 'claim', batchId, String(serial));
        const existing = await this._get(ctx, key);
        const at = this._now(ctx);
        if (existing) {
            await this._put(ctx, this._key(ctx, 'reclaim', batchId, String(serial), ctx.stub.getTxID()), { at });
            this._emit(ctx, 'DuplicateClaim', { batchId, serial, firstAt: existing.at });
            return JSON.stringify({ first: false, claim: existing });
        }
        const claim = { at, txId: ctx.stub.getTxID() };
        await this._put(ctx, key, claim);
        this._emit(ctx, 'UnitClaimed', { batchId, serial });
        return JSON.stringify({ first: true, claim });
    }

    async listDuplicateClaims(ctx) {
        const rows = await this._scan(ctx, 'reclaim', []);
        return JSON.stringify(rows.map(({ parts, value }) => (
            { batchId: parts[0], serial: Number(parts[1]), txId: parts[2], at: value.at })));
    }

    // ---- Identity ----

    _isRegulator(ctx) {
        return ctx.clientIdentity.getMSPID() === REGULATOR_MSP
            && ctx.clientIdentity.assertAttributeValue(ROLE_ATTR, 'regulator');
    }

    _requireRegulator(ctx) {
        if (!this._isRegulator(ctx)) v.fail('Only the regulator can do this');
    }

    // The bottling line and the office have separate certificates, so whoever prints labels can't bring them to life.
    async _caller(ctx, kinds, role = null) {
        const id = ctx.clientIdentity.getAttributeValue(PARTICIPANT_ATTR);
        if (!id) v.fail('This identity is not linked to a participant');
        const actual = ctx.clientIdentity.getAttributeValue(ROLE_ATTR);
        if (role && actual !== role) v.fail('Only the bottling line can do this');
        if (!role && actual) v.fail(`A ${actual} login can't do this`);
        const record = await this._participant(ctx, id);
        // Each organisation's CA can put any name in a certificate, so the name counts only from its own MSP.
        if (record.mspId !== ctx.clientIdentity.getMSPID()) {
            v.fail(`${id} is not registered under ${ctx.clientIdentity.getMSPID()}`);
        }
        this._requireActive(ctx, record);
        if (kinds && !kinds.includes(record.kind)) v.fail(`A ${record.kind.toLowerCase()} can't do this`);
        return record;
    }

    _requireActive(ctx, record) {
        if (record.status !== 'ACTIVE') v.fail(`${record.id} is suspended`);
        if (record.licenceExpires < this._now(ctx).slice(0, 10)) v.fail(`${record.id}'s licence has expired`);
    }

    // ---- Rules ----

    _requireHeld(lot, caller) {
        if (lot.holder !== caller.id) v.fail(`Lot ${lot.id} is not held by ${caller.id}`);
        if (lot.status !== 'HELD') v.fail(`Lot ${lot.id} is ${lot.status.toLowerCase().replace('_', ' ')}`);
    }

    async _requireNotRecalled(ctx, batch) {
        const recalled = this._recalled([batch, ...await this._ancestors(ctx, batch)]);
        if (recalled.length) v.fail(`Batch ${batch.id} is affected by the recall of ${recalled[0].id}`);
    }

    _recalled(batches) {
        return batches.filter((b) => b.status === 'RECALLED').map((b) => ({ id: b.id, product: b.product, ...b.recall }));
    }

    async _ancestors(ctx, batch) {
        const found = new Map();
        const queue = batch.inputs.map((i) => i.batchId);
        while (queue.length) {
            const id = queue.shift();
            if (found.has(id)) continue;
            // Failing is safer than returning a partial history that could hide a recall.
            if (found.size >= MAX_ANCESTRY) v.fail(`Batch ${batch.id} has more than ${MAX_ANCESTRY} ancestors`);
            const parent = await this._batch(ctx, id);
            found.set(id, parent);
            queue.push(...parent.inputs.map((i) => i.batchId));
        }
        return [...found.values()];
    }

    _serial(batch, value) {
        if (batch.unit !== 'BOTTLE') v.fail(`Batch ${batch.id} has no numbered bottles`);
        const serial = v.count(value, 'Bottle number');
        if (serial > batch.quantity) v.fail(`Batch ${batch.id} has only ${batch.quantity} bottles`);
        return serial;
    }

    // ---- State ----

    _key(ctx, type, ...parts) {
        return ctx.stub.createCompositeKey(type, parts);
    }

    async _get(ctx, key) {
        const bytes = await ctx.stub.getState(key);
        return bytes && bytes.length ? JSON.parse(Buffer.from(bytes).toString('utf8')) : null;
    }

    async _put(ctx, key, value) {
        await ctx.stub.putState(key, Buffer.from(JSON.stringify(value)));
    }

    async _must(ctx, type, id, label) {
        const checked = type === 'lot' ? v.lotId(id, `${label} id`) : v.id(id, `${label} id`);
        return await this._get(ctx, this._key(ctx, type, checked)) || v.fail(`${label} ${id} does not exist`);
    }

    _participant(ctx, id) {
        return this._must(ctx, 'participant', id, 'Participant');
    }

    _batch(ctx, id) {
        return this._must(ctx, 'batch', id, 'Batch');
    }

    _lot(ctx, id) {
        return this._must(ctx, 'lot', id, 'Lot');
    }

    async _putLot(ctx, lot, before) {
        await this._put(ctx, this._key(ctx, 'lot', lot.id), lot);
        if (!before) await this._put(ctx, this._key(ctx, 'lotOf', lot.batchId, lot.id), 1);
        const parties = (l) => (!l || l.status === 'CONSUMED' ? [] : [l.holder, l.recipient].filter(Boolean));
        const now = parties(lot);
        const old = parties(before);
        for (const p of old) if (!now.includes(p)) await ctx.stub.deleteState(this._key(ctx, 'lotFor', p, lot.id));
        for (const p of now) if (!old.includes(p)) await this._put(ctx, this._key(ctx, 'lotFor', p, lot.id), 1);
    }

    async _lotsOf(ctx, batchId) {
        const lots = [];
        for (const { parts } of await this._scan(ctx, 'lotOf', [batchId])) lots.push(await this._lot(ctx, parts[1]));
        return lots;
    }

    async _scan(ctx, type, parts) {
        const iterator = await ctx.stub.getStateByPartialCompositeKey(type, parts);
        const rows = [];
        try {
            for (let r = await iterator.next(); !r.done; r = await iterator.next()) {
                rows.push({
                    parts: ctx.stub.splitCompositeKey(r.value.key).attributes,
                    value: JSON.parse(Buffer.from(r.value.value).toString('utf8')),
                });
            }
        } finally {
            await iterator.close();
        }
        return rows;
    }

    // Peers must all compute the same result, so time comes from the transaction and never from the peer's clock.
    _now(ctx) {
        return ctx.stub.getDateTimestamp().toISOString();
    }

    _step(ctx, action, from, to, quantity, note = null) {
        return { action, from, to, quantity, note, at: this._now(ctx), txId: ctx.stub.getTxID() };
    }

    _emit(ctx, name, payload) {
        ctx.stub.setEvent(name, Buffer.from(JSON.stringify(payload)));
    }
}

module.exports = TraceContract;
