'use strict';

const crypto = require('node:crypto');
const { publicError } = require('./messages');

// Counts tries per key in memory and throws once there are too many.
function createLimit(max, windowMs, refusal = () => publicError(429, 'tooMany')) {
    const hits = new Map();
    return (key) => {
        const now = Date.now();
        if (hits.size > 10000) for (const [k, h] of hits) if (h.reset < now) hits.delete(k);
        const hit = hits.get(key);
        if (!hit || hit.reset < now) hits.set(key, { n: 1, reset: now + windowMs });
        else if (++hit.n > max) throw refusal();
    };
}

function limitByIp(max, windowMs) {
    const limit = createLimit(max, windowMs);
    return (req, res, next) => {
        limit(req.ip);
        next();
    };
}

// The key lives only in this process: counts are lost on restart, and nobody can later turn a hash back into a number.
const PHONE_KEY = crypto.randomBytes(32);

// A gateway sends everyone's checks from a few IPs, so phone checks are counted per number instead.
function phoneKey(phone) {
    let digits = String(phone ?? '').replace(/\D/g, '');
    if (/^0\d{9}$/.test(digits)) digits = `254${digits.slice(1)}`;
    // Withheld numbers share one allowance rather than escaping the limit.
    return crypto.createHmac('sha256', PHONE_KEY).update(digits || 'unknown').digest('hex');
}

module.exports = { createLimit, limitByIp, phoneKey };
