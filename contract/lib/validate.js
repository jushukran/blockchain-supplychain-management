'use strict';

const ID = /^[A-Z0-9][A-Z0-9-]{1,47}$/;
// Splits add .1, .2 and so on. Batch ids can't contain a dot, so a new batch can never overwrite a split lot.
const LOT_ID = /^[A-Z0-9][A-Z0-9-]{1,47}(\.\d{1,6}){0,12}$/;

function fail(message) {
    throw new Error(message);
}

function parse(json, label) {
    let value;
    try {
        value = JSON.parse(json);
    } catch (e) {
        fail(`${label} is not valid JSON: ${e.message}`);
    }
    if (value === null || typeof value !== 'object') fail(`${label} must be a JSON object or array`);
    return value;
}

function id(value, label) {
    if (typeof value !== 'string' || !ID.test(value)) {
        fail(`${label} must be 2-48 characters: capital letters, digits and dashes`);
    }
    return value;
}

function lotId(value, label) {
    if (typeof value !== 'string' || !LOT_ID.test(value)) fail(`${label} is not a valid lot id`);
    return value;
}

function text(value, label, max = 200) {
    if (typeof value !== 'string' || !value.trim() || value.length > max) {
        fail(`${label} is required (at most ${max} characters)`);
    }
    return value.trim();
}

function optionalText(value, label, max) {
    return value === undefined || value === null || value === '' ? null : text(value, label, max);
}

function count(value, label, max = 1e12) {
    const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
    if (!Number.isSafeInteger(n) || n < 1 || n > max) fail(`${label} must be a whole number of at least 1`);
    return n;
}

function oneOf(value, options, label) {
    if (!options.includes(value)) fail(`${label} must be one of ${options.join(', ')}`);
    return value;
}

function date(value, label) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)
        || Number.isNaN(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
        fail(`${label} must be a date like 2026-12-31`);
    }
    return value;
}

function time(value, label) {
    if (typeof value !== 'string' || Number.isNaN(Date.parse(value)) || new Date(value).toISOString() !== value) {
        fail(`${label} must be a time like 2026-12-31T08:00:00.000Z`);
    }
    return value;
}

module.exports = { fail, parse, id, lotId, text, optionalText, count, oneOf, date, time };
