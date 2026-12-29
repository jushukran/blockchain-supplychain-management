'use strict';

const crypto = require('node:crypto');

const refuse = (status, message) => Object.assign(new Error(message), { status });
const NEAR_M = 500;
// A reading vaguer than this can't tell one side of a town from the other, so it says nothing.
const VAGUE_M = 2000;

function metresBetween(a, b) {
    const rad = (d) => (d * Math.PI) / 180;
    const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
    return 12742000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

const isPoint = (p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180;

// The salt stops anyone with the ledger from finding a pin by hashing every point on a map.
const fingerprint = ({ id, name, lat, lng, salt }) => crypto.createHash('sha256').update(JSON.stringify([id, name, lat, lng, salt])).digest('hex');

// Names and pins live here only. The ledger has the place's id, type, area and fingerprint.
function createPlaces(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS places (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL, salt TEXT NOT NULL, created_at TEXT NOT NULL)`);
    const get = (id) => db.prepare('SELECT * FROM places WHERE id = ?').get(id);

    function add(owner, { name, lat, lng }) {
        const label = String(name ?? '').trim();
        if (!label || label.length > 100) throw refuse(400, 'Give the place a name');
        if (!isPoint({ lat, lng })) throw refuse(400, 'Give the place a position, such as -0.4246, 36.9514');
        const row = { id: `PL-${crypto.randomBytes(6).toString('hex').toUpperCase()}`, name: label, lat, lng, salt: crypto.randomBytes(16).toString('hex') };
        db.prepare('INSERT INTO places (id, owner, name, lat, lng, salt, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(row.id, owner, row.name, lat, lng, row.salt, new Date().toISOString());
        return { id: row.id, fingerprint: fingerprint(row) };
    }

    // Only the place's owner, the workspace owner and an overseer get the name and exact pin. Others get a point rounded to about 11 km.
    function describe(onLedger, user) {
        const { id, owner, type, area, status } = onLedger;
        const row = get(id);
        const base = { id, owner, type, area, status };
        if (!row) return base;
        const exact = ['regulator', 'overseer'].includes(user.type) || user.participant === owner;
        const round = (n) => Math.round(n * 10) / 10;
        return {
            ...base, exact, altered: fingerprint(row) !== onLedger.fingerprint,
            lat: exact ? row.lat : round(row.lat), lng: exact ? row.lng : round(row.lng), ...(exact && { name: row.name }),
        };
    }

    // The phone's own position is compared and dropped: keeping it would be a record of where staff were.
    function where({ place, position }) {
        if (!place) return null;
        const row = get(String(place));
        if (!row) throw refuse(400, 'Choose one of your places');
        const accuracy = Number(position?.accuracy);
        const usable = isPoint(position) && accuracy >= 0 && accuracy <= VAGUE_M;
        return { place: row.id, located: usable ? (metresBetween(position, row) <= NEAR_M + accuracy ? 'NEAR' : 'FAR') : null };
    }

    return { add, describe, where };
}

module.exports = { createPlaces, metresBetween };
