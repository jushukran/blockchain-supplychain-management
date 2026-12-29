'use strict';

// Damm's check digit catches every single wrong digit and every swapped pair of neighbours.
const DAMM = [
    '0317598642', '7092154863', '4206871359', '1750983426', '6123045978',
    '3674209581', '5869720134', '8945362017', '9438617205', '2581436790',
];
const LENGTH = 10;
// Starting here means no number has a leading zero for a spreadsheet to drop.
const FIRST = 100000000;
const LAST = 999999999;

const damm = (digits) => [...digits].reduce((row, d) => Number(DAMM[row][d]), 0);
const withCheck = (n) => `${n}${damm(String(n))}`;
const format = (number) => `${number.slice(0, 4)} ${number.slice(4, 7)} ${number.slice(7)}`;

// Returns the number without its check digit, or null when it was mistyped.
function parse(number) {
    return /^\d{10}$/.test(number) && damm(number) === 0 ? Number(number.slice(0, -1)) : null;
}

module.exports = { FIRST, LAST, LENGTH, withCheck, format, parse };
