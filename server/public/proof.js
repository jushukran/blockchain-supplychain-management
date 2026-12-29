'use strict';

const $ = (id) => document.getElementById(id);
function h(tag, props = {}, ...children) {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...children.filter(Boolean));
  return el;
}
// Fingerprint days are Nairobi dates, so they are shown as written and not shifted to the reader's own time zone.
const dayOf = (day) => new Date(day).toLocaleDateString('en-KE', { dateStyle: 'long', timeZone: 'UTC' });
const when = (iso) => new Date(iso).toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short' });
const daysBetween = (newer, older) => Math.round((new Date(newer) - new Date(older)) / 86400000);

function say(level, text) {
  $('state').replaceChildren(h('img', { alt: '', src: `/art/verdict-${level}.svg` }), h('span', {}, text));
}

function card(d) {
  const added = d.height - d.firstBlock;
  return h('article', { className: 'card stack' },
    h('div', { className: 'row between' }, h('h3', {}, dayOf(d.day)),
      h('span', { className: `tag ${d.bitcoinBlock ? 'ok' : 'warn'}` }, d.bitcoinBlock ? `Bitcoin block ${d.bitcoinBlock.toLocaleString('en-KE')}` : 'Waiting for Bitcoin')),
    h('code', {}, d.fingerprint),
    h('p', { className: 'small muted' }, `Covers all ${d.height.toLocaleString('en-KE')} blocks, ${added ? `${added.toLocaleString('en-KE')} of them new` : 'none of them new'}.`,
      d.bitcoinAt ? ` Recorded in Bitcoin ${when(d.bitcoinAt)}.` : ' This normally takes a few hours.'),
    h('p', { className: 'row' }, h('a', { href: `/api/fingerprints/${d.day}/statement` }, 'Statement'), h('a', { href: `/api/fingerprints/${d.day}/timestamp` }, 'Timestamp file')));
}

async function load() {
  const res = await fetch('/api/fingerprints');
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  const { days, broken, on } = data;
  const sealed = days.find((d) => d.bitcoinBlock);
  if (broken) say('danger', 'The ledger no longer matches its earlier fingerprints. Nothing new is being published.');
  else if (!on) say('warn', 'New fingerprints are switched off on this server.');
  else if (sealed) say('ok', `Recorded in Bitcoin up to block ${sealed.height - 1} of the ledger.`);
  else say('info', days.length ? 'The first fingerprint is on its way into Bitcoin.' : 'The first fingerprint has not been made yet.');
  $('days').replaceChildren(...days.flatMap((d, i) => {
    const missed = i ? daysBetween(days[i - 1].day, d.day) - 1 : 0;
    return [missed > 0 && h('p', { className: 'muted' }, `No fingerprint for ${missed} ${missed === 1 ? 'day' : 'days'}. The next one covers what was added in between.`), card(d)].filter(Boolean);
  }));
  if (!days.length) $('days').append(h('p', { className: 'muted' }, 'None yet.'));
}

load().catch((error) => say('danger', `The fingerprints could not be loaded: ${error.message}`));
