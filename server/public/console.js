'use strict';

const $ = (id) => document.getElementById(id);
let me;
let current;

// Text always goes in as text nodes, so nothing typed by another participant can run as HTML.
function h(tag, props = {}, ...children) {
  const { dataset, ...rest } = props;
  const el = Object.assign(document.createElement(tag), rest);
  Object.assign(el.dataset, dataset);
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

async function api(path, body) {
  const res = await fetch(`/api${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${sessionStorage.token}`, ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.error), { status: res.status });
  return data;
}

function fail(error) {
  if (error.status === 401) {
    signOut(error.message);
    return;
  }
  $('error').textContent = error.message;
  $('error').hidden = false;
  $('error').scrollIntoView({ block: 'center' });
}

async function act(button, work) {
  $('error').hidden = true;
  if (button) button.disabled = true;
  try {
    await work();
  } catch (error) {
    fail(error);
  } finally {
    if (button) button.disabled = false;
  }
}

function form(props, onSubmit, ...children) {
  const el = h('form', props, ...children);
  el.addEventListener('submit', (event) => {
    event.preventDefault();
    act(el.querySelector('button:not([type=button])'), () => onSubmit(Object.fromEntries(new FormData(el)), el));
  });
  return el;
}

const field = (label, name, props = {}) => h('label', {}, label, h('input', { name, required: true, ...props }));
const select = (label, name, options, props = {}) => h('label', {}, label,
  h('select', { name, required: true, ...props }, options.map(([value, text]) => h('option', { value }, text))));
const button = (text, className, onClick) => {
  const el = h('button', { type: 'button', className }, text);
  el.addEventListener('click', () => act(el, onClick));
  return el;
};

// The ledger holds whole grams and millilitres; people work in kilograms and litres.
const SCALE = { GRAM: [1000, 'kg'], MILLILITRE: [1000, 'litres'], BOTTLE: [1, 'bottles'] };
const amount = (n, unit) => `${(n / SCALE[unit][0]).toLocaleString('en-KE')} ${SCALE[unit][1]}`;
const toBase = (value, unit) => Math.round(Number(value) * SCALE[unit][0]);
const step = (unit) => (unit === 'BOTTLE' ? '1' : '0.001');
const nameOf = (id) => me.participants.find((p) => p.id === id)?.name || id;
const when = (iso) => new Date(iso).toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short' });
const today = () => new Date().toLocaleDateString('en-CA');

function table(headings, rows, empty) {
  if (!rows.length) return h('p', { className: 'muted' }, empty);
  return h('div', { className: 'scroll' }, h('table', {},
    h('thead', {}, h('tr', {}, headings.map((t) => h('th', {}, t)))),
    h('tbody', {}, rows.map((r) => h('tr', {}, r.map((c) => h('td', {}, c)))))));
}

function lotCard(lot) {
  const mine = lot.holder === me.participant.id;
  const incoming = lot.recipient === me.participant.id;
  const post = (action, body) => async () => {
    await api(`/lots/${lot.id}/${action}`, body());
    await open('stock');
  };
  const ask = (question) => () => {
    const note = prompt(question);
    if (!note) throw new Error('A reason is needed');
    return { note };
  };
  const { recalled } = lot;
  const others = me.participants.filter((p) => p.id !== me.participant.id && p.status === 'ACTIVE' && p.kind !== 'PRINTER');
  return h('article', { className: 'card lot' },
    h('div', { className: 'row between' },
      h('h3', {}, lot.product),
      recalled ? h('span', { className: 'tag danger' }, 'Recalled')
        : lot.status === 'IN_TRANSIT' && h('span', { className: 'tag warn' }, incoming ? 'Arriving' : 'On its way')),
    h('p', {}, amount(lot.quantity, lot.unit), lot.from ? ` (numbers ${lot.from} to ${lot.to})` : '',
      ' · ', h('code', {}, lot.id)),
    lot.status === 'IN_TRANSIT' && h('p', { className: 'muted' }, incoming ? `From ${nameOf(lot.holder)}` : `To ${nameOf(lot.recipient)}`),
    incoming && h('div', { className: 'row' },
      button('Confirm received', '', post('receive', () => ({}))),
      button('Reject', 'danger', post('reject', ask('Why are you rejecting it?')))),
    mine && lot.status === 'IN_TRANSIT' && h('div', { className: 'row' },
      button('Cancel dispatch', 'quiet', post('cancel', ask('Why are you cancelling?')))),
    mine && lot.status === 'HELD' && !recalled && lot.ready < lot.quantity && h('p', { className: 'muted' },
      lot.ready ? `${lot.ready} are scanned and can leave now.` : 'Waiting for the bottling line to scan these bottles.'),
    mine && lot.status === 'HELD' && !recalled && lot.ready > 0 && form({}, async (d) => {
      await api(`/lots/${lot.id}/dispatch`, { to: d.to, quantity: toBase(d.quantity, lot.unit) });
      await open('stock');
    },
    select('Send to', 'to', others.map((p) => [p.id, `${p.name} (${p.kind.toLowerCase()})`])),
    field(`Amount (${SCALE[lot.unit][1]})`, 'quantity', {
      type: 'number', min: step(lot.unit), step: step(lot.unit), max: lot.ready / SCALE[lot.unit][0], value: lot.ready / SCALE[lot.unit][0],
    }),
    h('button', {}, 'Dispatch')));
}

async function downloadLabels(id) {
  const res = await fetch(`/api/batches/${encodeURIComponent(id)}/labels`, { headers: { Authorization: `Bearer ${sessionStorage.token}` } });
  if (!res.ok) throw Object.assign(new Error((await res.json()).error), { status: res.status });
  const url = URL.createObjectURL(await res.blob());
  h('a', { href: url, download: `${id}.labels.age` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function showLabels(batch) {
  $('view').replaceChildren(h('section', { className: 'card stack' },
    h('h2', {}, `${batch.id} is on the ledger`),
    h('p', {}, `Send the label file to ${nameOf(batch.printer)}. Only they can open it, on the `, h('a', { href: '/printer', target: '_blank' }, 'label printer page'), '.'),
    button('Download the locked label file', '', () => downloadLabels(batch.id)),
    h('p', { className: 'muted' }, 'You can download it again later from Trace. Labels are dead until the bottling line scans them.')));
}

const views = {
  stock: ['Stock', async () => {
    const lots = await api('/lots');
    const incoming = lots.filter((l) => l.recipient === me.participant.id);
    const rest = lots.filter((l) => l.recipient !== me.participant.id);
    return [
      incoming.length > 0 && h('h2', {}, 'Waiting for you to confirm'), ...incoming.map(lotCard),
      h('h2', {}, 'Your stock'),
      ...(rest.length ? rest.map(lotCard) : [h('p', { className: 'muted' }, 'Nothing in stock.')]),
    ];
  }],

  batch: ['New batch', async () => {
    const alcohol = me.participant.kind === 'MANUFACTURER';
    const stock = (await api('/lots')).filter((l) => l.holder === me.participant.id && l.status === 'HELD' && l.unit !== 'BOTTLE' && !l.recalled);
    const units = alcohol
      ? [['BOTTLE', 'Bottles (numbered and labelled)'], ['MILLILITRE', 'Bulk spirit, in litres']]
      : [['GRAM', 'Kilograms'], ['MILLILITRE', 'Litres']];
    const only = (units_, el) => {
      el.dataset.units = units_;
      return el;
    };
    const el = form({ className: 'card stack' }, async (d) => {
      const inputs = stock.filter((l) => d[`use-${l.id}`]).map((l) => ({ lotId: l.id, quantity: toBase(d[`use-${l.id}`], l.unit) }));
      const result = await api('/batches', {
        id: d.id.toUpperCase(), category: alcohol ? 'ALCOHOL' : 'PRODUCE', product: d.product, unit: d.unit,
        quantity: toBase(d.quantity, d.unit), origin: d.origin, producedOn: d.producedOn,
        abv: alcohol ? Math.round(Number(d.abv) * 100) : undefined,
        unitVolumeMl: d.unit === 'BOTTLE' ? Number(d.unitVolumeMl) : undefined,
        printer: d.printer, exciseStamps: d.exciseStamps, certification: d.certification, inputs,
      });
      if (result.batch.labelFile) showLabels(result.batch);
      else await open('stock');
    },
    h('h2', {}, 'Record a new batch'),
    h('div', { className: 'fields' },
      field('Batch id', 'id', { pattern: '[A-Za-z0-9][A-Za-z0-9\\-]{1,47}', title: 'Letters, digits and dashes' }),
      field('Product', 'product', { maxLength: 200 }),
      select('Measured in', 'unit', units),
      field('Quantity', 'quantity', { type: 'number', min: '0.001', step: '0.001' }),
      field('Origin', 'origin', { maxLength: 200, placeholder: 'Farm, ward or plant' }),
      field('Produced on', 'producedOn', { type: 'date', value: today(), max: today() }),
      alcohol && field('Alcohol %', 'abv', { type: 'number', min: '0.01', max: '100', step: '0.01' }),
      alcohol && only('BOTTLE', field('Bottle size (ml)', 'unitVolumeMl', { type: 'number', min: '1', value: '750' })),
      alcohol && only('BOTTLE', select('Label printer', 'printer', me.participants.filter((p) => p.kind === 'PRINTER' && p.status === 'ACTIVE').map((p) => [p.id, p.name]))),
      alcohol && only('BOTTLE', field('KRA excise stamp range (optional)', 'exciseStamps', { required: false, maxLength: 120 })),
      field('Certification (optional)', 'certification', { required: false, maxLength: 120 })),
    stock.length > 0 && h('h3', {}, 'Made from'),
    ...stock.map((l) => field(`${l.product}, ${l.id}: use how much? (${amount(l.quantity, l.unit)} available)`, `use-${l.id}`, {
      type: 'number', required: false, min: '0.001', step: '0.001', max: l.quantity / 1000,
    })),
    h('button', {}, 'Record on the ledger'));
    const sync = () => el.querySelectorAll('[data-units]').forEach((x) => {
      x.hidden = x.dataset.units !== el.elements.unit.value;
      x.querySelector('input, select').disabled = x.hidden;
    });
    el.elements.unit.addEventListener('change', sync);
    sync();
    return [el];
  }],

  bottling: ['Bottling line', async () => {
    const batches = await api('/bottling');
    // Unsent scans survive a refresh; losing them would leave good bottles with dead labels.
    const store = `scans:${me.participant.id}`;
    if (!batches.length) return [h('p', { className: 'muted' }, 'No bottling run is open. The office records a batch first.')];
    const scanned = new Map(Object.entries(JSON.parse(localStorage.getItem(store) || '{}'))
      .filter(([id]) => batches.some((b) => b.id === id)).map(([id, list]) => [id, new Set(list)]));
    const keep = () => localStorage.setItem(store, JSON.stringify(Object.fromEntries([...scanned].map(([id, set]) => [id, [...set]]))));
    const list = h('div', { className: 'stack' });
    const total = () => [...scanned.values()].reduce((n, set) => n + set.size, 0);
    const send = h('button', { type: 'button' });
    const message = h('p', { role: 'status' });
    const draw = () => {
      send.textContent = total() ? `Activate ${total()} scanned` : 'Nothing scanned yet';
      send.disabled = !total();
      list.replaceChildren(...batches.map((b) => h('article', { className: 'card stack' },
        h('div', { className: 'row between' }, h('h3', {}, b.product), h('code', {}, b.id)),
        h('p', {}, `${b.activated} of ${b.quantity} activated`, scanned.get(b.id)?.size ? `, ${scanned.get(b.id).size} waiting to send` : ''),
        button('Finish this run', 'danger', async () => {
          if (scanned.get(b.id)?.size) throw new Error('Send the scanned bottles first');
          if (!confirm(`Finish ${b.id}? The ${b.quantity - b.activated} labels not scanned will be dead for good.`)) return;
          await api(`/batches/${b.id}/finish`, {});
          await open('bottling');
        }))));
    };
    const scan = form({ className: 'card stack' }, async (d, el) => {
      el.reset();
      el.elements.label.focus();
      const [, id, serial] = /\/v\/([A-Z0-9-]+)\/(\d+)$/.exec(d.label.trim()) || [];
      const batch = batches.find((b) => b.id === id);
      if (!batch || Number(serial) < 1 || Number(serial) > batch.quantity) throw new Error(`Not a label from an open run: ${d.label}`);
      if (!scanned.has(id)) scanned.set(id, new Set());
      const repeat = scanned.get(id).has(Number(serial));
      scanned.get(id).add(Number(serial));
      keep();
      message.textContent = repeat ? `Bottle ${serial} was already scanned` : `Bottle ${serial} scanned`;
      draw();
    }, h('h2', {}, 'Scan each filled bottle'),
    field('Label link', 'label', { autocomplete: 'off', placeholder: 'A barcode scanner types here and presses Enter' }),
    h('button', { className: 'quiet' }, 'Add'), message);
    send.addEventListener('click', () => act(null, async () => {
      send.disabled = true;
      try {
        for (const [id, set] of scanned) {
          const serials = [...set].slice(0, 5000);
          if (!serials.length) continue;
          await api(`/batches/${id}/activate`, { serials });
          serials.forEach((n) => set.delete(n));
          keep();
          Object.assign(batches.find((b) => b.id === id), (await api('/bottling')).find((b) => b.id === id));
          message.textContent = `${serials.length} activated in ${id}`;
        }
      } finally {
        draw();
      }
    }));
    draw();
    return [scan, send, list];
  }],

  trace: ['Trace', async () => {
    const out = h('div', { className: 'stack' });
    const search = async (id) => {
      const t = await api(`/trace/${encodeURIComponent(id.trim().toUpperCase())}`);
      const canRecall = t.batch.status === 'ACTIVE' && (me.type === 'regulator' || me.type === 'participant' && t.batch.producer === me.participant.id);
      out.replaceChildren(
        h('section', { className: 'card stack' },
          h('div', { className: 'row between' }, h('h2', {}, `${t.batch.product} · ${t.batch.id}`),
            h('span', { className: `tag ${t.recalledBy.length ? 'danger' : 'ok'}` }, t.recalledBy.length ? 'Recalled' : 'Active')),
          h('p', {}, `${amount(t.batch.quantity, t.batch.unit)} made by ${nameOf(t.batch.producer)} at ${t.batch.origin} on ${t.batch.producedOn}`),
          ...t.recalledBy.map((r) => h('p', { className: 'error' }, `${r.product} (${r.id}): ${r.reason}`)),
          h('p', {}, h('strong', {}, 'Made from: '), t.ancestors.map((a) => `${a.product} (${a.id}, ${nameOf(a.producer)})`).join(', ') || 'no ingredients declared'),
          t.batch.labelFile && me.type === 'participant' && t.batch.producer === me.participant.id
            && button('Download the locked label file', 'quiet', () => downloadLabels(t.batch.id)),
          canRecall && button('Recall this batch', 'danger', async () => {
            const reason = prompt(`Recall ${t.batch.id}? Buyers will be warned, and it can't be undone. Reason:`);
            if (!reason) throw new Error('A reason is needed');
            await api(`/batches/${t.batch.id}/recall`, { reason });
            await search(t.batch.id);
          })),
        ...t.lots.map((l) => h('section', { className: 'card stack' },
          h('h3', {}, `${l.id}: ${amount(l.quantity, t.batch.unit)}${l.from && l.quantity ? `, numbers ${l.from} to ${l.to}` : ''} · ${nameOf(l.holder)}`),
          h('ol', { className: 'trail' }, l.trail.map((s) => h('li', {},
            `${s.action.toLowerCase()} ${amount(s.quantity, t.batch.unit)}, ${[s.from, s.to].filter(Boolean).map(nameOf).join(' to ')}, ${when(s.at)}${s.note ? ` (${s.note})` : ''}`))))));
    };
    return [form({ className: 'card stack' }, (d) => search(d.id), field('Batch id', 'id'), h('button', {}, 'Trace')), out];
  }],

  people: ['Participants', async () => [
    h('section', { className: 'card' }, table(['Id', 'Name', 'Kind', 'County', 'Status', ''], me.participants.map((p) => [
      h('code', {}, p.id), p.name, p.kind.toLowerCase(), p.county,
      h('span', { className: `tag ${p.status === 'ACTIVE' ? 'ok' : 'danger'}` }, p.status.toLowerCase()),
      button(p.status === 'ACTIVE' ? 'Suspend' : 'Reinstate', p.status === 'ACTIVE' ? 'danger' : 'quiet', async () => {
        const reason = prompt('Reason:');
        if (!reason) throw new Error('A reason is needed');
        await api(`/participants/${p.id}/status`, { status: p.status === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE', reason });
        await refresh('people');
      }),
    ]), 'No participants yet.')),
    form({ className: 'card stack' }, async (d) => {
      await api('/participants', { ...d, id: d.id.toUpperCase(), mspId: 'Org2MSP' });
      await refresh('people');
    },
    h('h2', {}, 'License a participant'),
    h('div', { className: 'fields' },
      field('Id', 'id'), field('Name', 'name'),
      select('Kind', 'kind', ['FARMER', 'COOPERATIVE', 'PROCESSOR', 'MANUFACTURER', 'DISTRIBUTOR', 'RETAILER', 'PRINTER'].map((k) => [k, k.toLowerCase()])),
      field('County', 'county'), field('Licence number', 'licence'), field('Licence expires', 'licenceExpires', { type: 'date' }),
      field('Public key (label printers only)', 'publicKey', { required: false, placeholder: 'age1…' })),
    h('p', { className: 'small muted' }, 'They also need a certificate: run network/enrol.sh participant <id>. Label printers don\'t; confirm their public key with them by phone.'),
    h('button', {}, 'Register')),
  ]],

  alerts: ['Alerts', async () => {
    const a = await api('/alerts');
    const words = { unknown: 'Not on the register', mismatch: 'Wrong scratch code', inactive: 'Label never activated (stolen or spoiled)', warn: 'Not on sale yet', danger: 'Recalled, opened or suspended' };
    return [
      h('section', { className: 'card stack' }, h('h2', {}, 'Codes used more than once'), h('p', { className: 'muted' }, 'A second use means a copied label or a refilled bottle.'),
        table(['Batch', 'Bottle', 'When'], a.duplicates.map((d) => [d.batchId, String(d.serial), when(d.at)]), 'None.')),
      h('section', { className: 'card stack' }, h('h2', {}, 'Reports from buyers'),
        table(['When', 'Batch', 'Bottle', 'Place', 'Note'], a.reports.map((r) => [when(r.at), r.batchId, String(r.serial), r.place, r.note || '']), 'None.')),
      h('section', { className: 'card stack' }, h('h2', {}, 'Suspicious checks'),
        table(['Batch', 'Bottle', 'Result', 'Times', 'Last'], a.suspicious.map((s) => [s.batchId, String(s.serial), words[s.outcome], String(s.times), when(s.lastAt)]), 'None.')),
    ];
  }],
};

async function open(name) {
  current = name;
  document.querySelectorAll('#tabs button').forEach((b) => {
    if (b.dataset.view === name) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  const content = await views[name][1]();
  if (current === name) $('view').replaceChildren(...content.filter(Boolean));
}

async function refresh(name) {
  me = await api('/me');
  await open(name);
}

function signOut(message = '') {
  sessionStorage.removeItem('token');
  $('app').hidden = true;
  $('signin').hidden = false;
  $('signin-error').textContent = message;
}

async function start() {
  me = await api('/me');
  if (me.type !== 'regulator' && !me.participant) throw new Error('The regulator has not registered this participant yet');
  const makes = me.participant && ['FARMER', 'COOPERATIVE', 'PROCESSOR', 'MANUFACTURER'].includes(me.participant.kind);
  const tabs = me.type === 'regulator' ? ['alerts', 'people', 'trace'] : me.type === 'line' ? ['bottling', 'trace'] : ['stock', ...(makes ? ['batch'] : []), 'trace'];
  $('who').textContent = me.participant?.name || 'Regulator';
  $('role').textContent = me.participant ? `${me.type === 'line' ? 'bottling line' : me.participant.kind.toLowerCase()}, ${me.participant.county}` : '';
  $('tabs').replaceChildren(...tabs.map((name) => {
    const el = h('button', { type: 'button', dataset: { view: name } }, views[name][0]);
    el.addEventListener('click', () => act(null, () => open(name)));
    return el;
  }));
  $('signin').hidden = true;
  $('app').hidden = false;
  await act(null, () => open(tabs[0]));
}

$('signin').addEventListener('submit', (event) => {
  event.preventDefault();
  sessionStorage.token = new FormData(event.target).get('token').trim();
  event.target.reset();
  start().catch((error) => signOut(error.message));
});
$('signout').addEventListener('click', () => signOut());
if (sessionStorage.token) start().catch((error) => signOut(error.message));
else signOut();
