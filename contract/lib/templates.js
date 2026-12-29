'use strict';

const v = require('./validate');

// Businesses that can make a batch. Which of them may make a given product is up to its template.
const MAKERS = ['FARMER', 'COOPERATIVE', 'PROCESSOR', 'MANUFACTURER', 'IMPORTER'];
const UNITS = ['GRAM', 'MILLILITRE', 'ITEM', 'BOTTLE', 'PACK'];
// Sold one by one, each with its own number, label and scratch code.
const NUMBERED = ['BOTTLE', 'PACK'];
const CONTENT_UNITS = ['GRAM', 'MILLILITRE', 'ITEM'];
// What may not grow between ingredients and product: nothing, the amount, or the pure alcohol in it.
const BALANCES = ['NONE', 'AMOUNT', 'ALCOHOL'];
const TYPES = ['TEXT', 'NUMBER', 'DATE', 'CHOICE', 'YES_NO'];
const FIELD_KEY = /^[a-z][a-zA-Z0-9]{0,39}$/;

// The two products Trace began with. Batches made before templates existed belong to version 1 of these.
const BUILT_IN = [
    {
        id: 'ALCOHOL', version: 1, name: 'Alcohol', status: 'ACTIVE', units: ['BOTTLE', 'MILLILITRE'], makers: ['MANUFACTURER'], balance: 'ALCOHOL',
        fields: [], steps: ['Fermenting', 'Distilling', 'Blending', 'Testing', 'Storage'], requiredSteps: [],
    },
    {
        id: 'PRODUCE', version: 1, name: 'Farm produce', status: 'ACTIVE', units: ['GRAM', 'MILLILITRE', 'BOTTLE'], makers: ['FARMER', 'COOPERATIVE', 'PROCESSOR', 'MANUFACTURER'],
        balance: 'AMOUNT', fields: [], steps: ['Harvesting', 'Washing', 'Drying', 'Sorting', 'Grading', 'Milling', 'Roasting', 'Packing', 'Storage'], requiredSteps: [],
    },
];

function list(value, label, max) {
    if (!Array.isArray(value) || value.length > max) v.fail(`${label} must be a list of at most ${max}`);
    return value;
}

function some(value, options, label) {
    const chosen = [...new Set(list(value, label, options.length).map((x) => v.oneOf(x, options, label)))];
    if (!chosen.length) v.fail(`Choose at least one of ${label.toLowerCase()}`);
    return chosen;
}

const names = (value, label) => list(value || [], label, 30).map((x) => v.text(x, label, 60));

function field(f) {
    if (!f || typeof f !== 'object') v.fail('Each detail must be an object');
    if (!FIELD_KEY.test(f.key || '')) v.fail('A detail key starts with a small letter and has only letters and digits');
    const type = v.oneOf(f.type, TYPES, 'Detail type');
    const options = type === 'CHOICE' ? list(f.options, 'Choices', 30).map((x) => v.text(x, 'Choice', 60)) : [];
    if (type === 'CHOICE' && !options.length) v.fail(`Give "${f.label}" at least one choice`);
    return {
        key: f.key, label: v.text(f.label, 'Detail label', 60), labelSw: v.optionalText(f.labelSw, 'Swahili label', 60),
        type, options, required: f.required === true, public: f.public === true,
    };
}

function clean(t) {
    const units = some(t.units, UNITS, 'Units');
    const balance = v.oneOf(t.balance, BALANCES, 'Balance');
    // Weighed spirit has no volume to work its alcohol out from, so it would slip past the check.
    if (balance === 'ALCOHOL' && units.some((u) => u !== 'BOTTLE' && u !== 'MILLILITRE')) v.fail('An alcohol balance works only with bottles and litres');
    const fields = list(t.fields || [], 'Details', 20).map(field);
    if (new Set(fields.map((f) => f.key)).size !== fields.length) v.fail('Two details have the same key');
    return {
        id: v.id(t.id, 'Template id'), name: v.text(t.name, 'Template name', 60), units, makers: some(t.makers, MAKERS, 'Makers'), balance,
        fields, steps: names(t.steps, 'Steps'), requiredSteps: names(t.requiredSteps, 'Required steps'),
    };
}

function detail(f, value) {
    if (value === undefined || value === null || value === '') {
        if (f.required) v.fail(`${f.label} is required`);
        return null;
    }
    if (f.type === 'NUMBER') return Number.isFinite(value) ? value : v.fail(`${f.label} must be a number`);
    if (f.type === 'YES_NO') return typeof value === 'boolean' ? value : v.fail(`${f.label} must be yes or no`);
    if (f.type === 'DATE') return v.date(value, f.label);
    if (f.type === 'CHOICE') return v.oneOf(value, f.options, f.label);
    return v.text(value, f.label);
}

function details(template, given) {
    const values = given || {};
    if (typeof values !== 'object' || Array.isArray(values)) v.fail('Details must be an object');
    const extra = Object.keys(values).find((key) => !template.fields.some((f) => f.key === key));
    if (extra) v.fail(`${template.name} has no detail called ${extra}`);
    const found = template.fields.map((f) => [f.key, detail(f, Object.hasOwn(values, f.key) ? values[f.key] : null)]);
    return Object.fromEntries(found.filter(([, value]) => value !== null));
}

const isNumbered = (unit) => NUMBERED.includes(unit);

module.exports = { BUILT_IN, CONTENT_UNITS, MAKERS, clean, details, isNumbered };
