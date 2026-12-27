'use strict';

// In-memory ledger with Fabric's semantics: writes are invisible until commit, and a failed call writes nothing.
const SEP = '\u0000';

class FakeLedger {
    constructor(contract) {
        this.contract = contract;
        this.state = new Map();
        this.time = new Date('2026-12-27T08:00:00Z');
        this.tx = 0;
    }

    async call(who, fn, ...args) {
        const writes = new Map();
        const events = [];
        const txId = `tx${++this.tx}`;
        this.time = new Date(this.time.getTime() + 60000);
        const stub = {
            getTxID: () => txId,
            getDateTimestamp: () => this.time,
            createCompositeKey: (type, parts) => {
                for (const p of parts) if (typeof p !== 'string') throw new Error('Key parts must be strings');
                return SEP + [type, ...parts].join(SEP) + SEP;
            },
            splitCompositeKey: (key) => {
                const [objectType, ...attributes] = key.slice(1, -1).split(SEP);
                return { objectType, attributes };
            },
            getState: async (key) => this.state.get(key) || Buffer.alloc(0),
            putState: async (key, value) => { writes.set(key, value); },
            deleteState: async (key) => { writes.set(key, null); },
            setEvent: (name, payload) => { events.push({ name, payload: JSON.parse(payload) }); },
            getStateByPartialCompositeKey: async (type, parts) => {
                const prefix = SEP + [type, ...parts].join(SEP) + SEP;
                const rows = [...this.state].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1));
                let i = 0;
                return {
                    next: async () => (i < rows.length
                        ? { done: false, value: { key: rows[i][0], value: rows[i++][1] } } : { done: true }),
                    close: async () => {},
                };
            },
        };
        const clientIdentity = {
            getMSPID: () => who.msp,
            getAttributeValue: (name) => (who.attrs || {})[name] || null,
            assertAttributeValue: (name, value) => (who.attrs || {})[name] === value,
        };
        const result = await this.contract[fn]({ stub, clientIdentity }, ...args.map(String));
        for (const [k, val] of writes) {
            if (val === null) this.state.delete(k);
            else this.state.set(k, val);
        }
        this.lastEvents = events;
        return JSON.parse(result);
    }
}

module.exports = FakeLedger;
