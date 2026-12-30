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
    headers: body && { 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.error), { status: res.status });
  return data;
}

function fail(error) {
  if (error.status === 401) {
    showSignIn(error.message);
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

const icon = (name, className = 'icon') => h('img', { className, src: `/art/${name}.svg`, alt: '' });
const KIND_ICON = { FARMER: 'sack', COOPERATIVE: 'sack', PROCESSOR: 'sack', MANUFACTURER: 'still', DISTRIBUTOR: 'truck', IMPORTER: 'truck', EXPORTER: 'truck', RETAILER: 'shop', PRINTER: 'printer' };
const UNIT_ICON = { GRAM: 'sack', MILLILITRE: 'drum', BOTTLE: 'bottle', ITEM: 'box', PACK: 'box' };
const NUMBERED = ['BOTTLE', 'PACK'];
const empty = (name, text) => h('div', { className: 'card empty' }, icon(name), h('p', { className: 'muted' }, text));

// The ledger holds whole grams and millilitres; people work in kilograms and litres.
const SCALE = { GRAM: [1000, 'kg'], MILLILITRE: [1000, 'litres'], BOTTLE: [1, 'bottles'], ITEM: [1, 'items'], PACK: [1, 'packs'] };
const amount = (n, unit) => `${(n / SCALE[unit][0]).toLocaleString('en-KE')} ${SCALE[unit][1]}`;
const toBase = (value, unit) => Math.round(Number(value) * SCALE[unit][0]);
const step = (unit) => (SCALE[unit][0] === 1 ? '1' : '0.001');
const nameOf = (id) => me.participants.find((p) => p.id === id)?.name || id;
const when = (iso) => new Date(iso).toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short' });
// A plain date is midnight UTC, so local time could show the day before.
const dayOf = (date) => new Date(date).toLocaleDateString('en-KE', { dateStyle: 'medium', timeZone: 'UTC' });
const today = () => new Date().toLocaleDateString('en-CA');

function table(headings, rows, empty) {
  if (!rows.length) return h('p', { className: 'muted' }, empty);
  return h('div', { className: 'scroll' }, h('table', {},
    h('thead', {}, h('tr', {}, headings.map((t) => h('th', {}, t)))),
    h('tbody', {}, rows.map((r) => h('tr', {}, r.map((c) => h('td', {}, c)))))));
}

// Names what this device remembers. Two workspaces can use the same business id.
const mine = () => [me.workspace.id, me.participant.id].filter(Boolean).join('/');
// An overseer sees what the owner sees, without the buttons.
const owns = () => me.type === 'regulator';
const seesAll = () => owns() || me.type === 'overseer';

// Where this device is being used. Chosen once, then sent with everything done from here.
const workKey = () => `workplace:${mine()}`;
const workplace = () => JSON.parse(localStorage.getItem(workKey()) || '{}');
const placeName = (p) => p.name || `${p.type.toLowerCase()} in ${p.area}`;

function phonePosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error('This browser can\'t read a location'));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => resolve({ lat: coords.latitude, lng: coords.longitude, accuracy: coords.accuracy }),
      (error) => reject(new Error(`Your location could not be read: ${error.message}`)), { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
  });
}

async function here() {
  const { place, check } = workplace();
  if (!place) return {};
  if (!check) return { place };
  try {
    return { place, position: await phonePosition() };
  } catch (error) {
    throw new Error(`${error.message}. Try again, or untick "Check I am there" to record it without.`);
  }
}

async function workplaceBar() {
  const places = (await api('/places')).filter((p) => p.status === 'OPEN');
  const saved = workplace();
  if (saved.place && !places.some((p) => p.id === saved.place)) {
    localStorage.removeItem(workKey());
    delete saved.place;
  }
  const pick = h('select', {}, h('option', { value: '' }, places.length ? 'Not saying' : 'No places added yet'), places.map((p) => h('option', { value: p.id }, placeName(p))));
  pick.value = saved.place || '';
  const check = h('input', { type: 'checkbox', checked: Boolean(saved.check) });
  const save = () => localStorage.setItem(workKey(), JSON.stringify({ place: pick.value, check: check.checked }));
  pick.addEventListener('change', save);
  check.addEventListener('change', save);
  return h('section', { className: 'card with-icon workplace' }, icon('pin'), h('div', { className: 'row' },
    h('label', {}, 'You are working at', pick), h('label', { className: 'check' }, check, 'Check I am there'),
    h('p', { className: 'small muted' }, 'Recorded with everything you do here. Checking uses this device\'s location, which is compared and not kept.')));
}

const STEPS = ['Harvesting', 'Washing', 'Drying', 'Sorting', 'Grading', 'Milling', 'Roasting', 'Fermenting', 'Distilling', 'Blending', 'Cooking', 'Freezing', 'Packing', 'Testing', 'Storage', 'Disposal'];
const localTime = (date) => new Date(date - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);

const templateOf = (id) => me.templates.find((t) => t.id === id);

function stepForm(lot) {
  const name = field('What was done', 'name', { maxLength: 60, placeholder: 'Drying' });
  name.querySelector('input').setAttribute('list', `steps-${lot.id}`);
  const now = localTime(new Date());
  return h('details', {}, h('summary', {}, 'Record a processing step'), form({ className: 'step-form' }, async (d) => {
    if (!workplace().place) throw new Error('Choose where you are working at the top of the page first. Add it under Places if it is missing');
    await api(`/lots/${lot.id}/steps`, {
      name: d.name, note: d.note, startedAt: new Date(d.startedAt).toISOString(), endedAt: new Date(d.endedAt).toISOString(), ...await here(),
    });
    await open('stock');
  }, h('datalist', { id: `steps-${lot.id}` }, (templateOf(lot.category)?.steps.length ? templateOf(lot.category).steps : STEPS).map((s) => h('option', { value: s }))),
  h('div', { className: 'fields' }, name,
    field('Started', 'startedAt', { type: 'datetime-local', max: now, value: now }),
    field('Finished', 'endedAt', { type: 'datetime-local', max: now, value: now }),
    field('Note (optional)', 'note', { required: false, maxLength: 200 })),
  h('button', { className: 'quiet' }, 'Record step')));
}

const JOURNEY = {
  PRODUCED: ['Batch made', 'still'], USED: ['Used in another batch', 'process'], VOIDED: ['Unused labels cancelled', 'bottle'], BOTTLED: ['Bottling', 'bottle'],
  DISPATCHED: ['Sent', 'truck'], RECEIVED: ['Received', 'shop'], REJECTED: ['Rejected', 'truck'], CANCELLED: ['Dispatch cancelled', 'truck'], PROCESSED: ['Processed', 'process'],
};
const svg = (tag, attributes, ...children) => {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, value] of Object.entries(attributes)) el.setAttribute(k, value);
  el.append(...children);
  return el;
};

async function journeyMap(places, routes, numbers) {
  const pins = places.filter((p) => p.lat !== undefined);
  if (!pins.length) return null;
  const middle = (key) => (Math.min(...pins.map((p) => p[key])) + Math.max(...pins.map((p) => p[key]))) / 2;
  const spread = (key) => Math.max(...pins.map((p) => p[key])) - Math.min(...pins.map((p) => p[key]));
  const [lat, lng] = [middle('lat'), middle('lng')];
  // A degree of longitude shrinks away from the equator.
  const squeeze = Math.max(0.2, Math.cos((lat * Math.PI) / 180));
  const [W, H] = [900, 480];
  const scale = Math.min(W / (Math.max(spread('lng') * 1.5, 7) * squeeze), H / Math.max(spread('lat') * 1.6, 5));
  const xy = (x, y) => [(W / 2 + (x - lng) * squeeze * scale).toFixed(1), (H / 2 - (y - lat) * scale).toFixed(1)];
  const [halfX, halfY] = [W / 2 / scale / squeeze, H / 2 / scale];
  const lines = await api(`/outline?west=${lng - halfX}&east=${lng + halfX}&south=${lat - halfY}&north=${lat + halfY}`);
  const at = new Map(pins.map((p) => [p.id, xy(p.lng, p.lat)]));
  return h('figure', { className: 'map' }, svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `Map of ${pins.map((p) => `${numbers.get(p.id)}: ${placeName(p)}`).join(', ')}` },
    svg('path', { d: lines.map(({ line }) => `M${line.map(([x, y]) => xy(x, y).join(' ')).join('L')}Z`).join(''), class: 'land' }),
    ...lines.filter((l) => l.name).map((l) => {
      const [x, y] = xy(...l.label);
      const text = svg('text', { x, y, class: 'country' });
      text.append(l.name);
      return text;
    }),
    ...routes.filter(([a, b]) => at.has(a) && at.has(b)).map(([a, b]) => {
      const [[x1, y1], [x2, y2]] = [at.get(a).map(Number), at.get(b).map(Number)];
      return svg('path', { d: `M${x1} ${y1}Q${(x1 + x2) / 2 + (y2 - y1) / 6} ${(y1 + y2) / 2 - Math.abs(x2 - x1) / 6} ${x2} ${y2}`, class: 'route' });
    }),
    ...pins.map((p) => {
      const [x, y] = at.get(p.id);
      const text = svg('text', { x, y: Number(y) + 6, class: 'pin-number' });
      text.append(String(numbers.get(p.id)));
      return svg('g', {}, svg('circle', { cx: x, cy: y, r: 16, class: 'pin' }), text);
    })),
  pins.some((p) => !p.exact) && h('figcaption', { className: 'small muted' }, 'Other businesses\' places are shown to within about 11 km.'));
}

async function journeySection({ steps, routes, places }) {
  const byId = new Map(places.map((p) => [p.id, p]));
  const numbers = new Map();
  for (const s of steps) if (s.where && !numbers.has(s.where.place)) numbers.set(s.where.place, numbers.size + 1);
  return h('section', { className: 'card stack' }, h('h2', {}, 'Journey'),
    await journeyMap(places, routes, numbers) || h('p', { className: 'muted' }, 'No places were recorded for this batch, so there is no map.'),
    h('ol', { className: 'timeline' }, steps.map((s) => {
      const [words, usual] = JOURNEY[s.action] || [s.action, 'process'];
      const name = s.action === 'PRODUCED' ? UNIT_ICON[s.unit] : usual;
      const place = s.where && byId.get(s.where.place);
      return h('li', { className: 'with-icon' }, icon(name, 'icon'), h('div', {},
        h('div', { className: 'row' }, h('h3', {}, s.work?.name || words), h('span', { className: 'muted small' }, `${amount(s.quantity, s.unit)} of ${s.product} (${s.batchId})`)),
        h('p', {}, nameOf(s.by), s.other ? ` ${{ DISPATCHED: 'to', RECEIVED: 'from', REJECTED: 'from' }[s.action] || 'and'} ${nameOf(s.other)}` : ''),
        place && h('p', { className: 'row' }, h('span', { className: 'number' }, String(numbers.get(place.id))), placeName(place), place.name ? h('span', { className: 'muted small' }, place.area) : null,
          s.where.located === 'NEAR' && h('span', { className: 'tag ok' }, 'phone was there'),
          s.where.located === 'FAR' && h('span', { className: 'tag warn' }, 'phone was elsewhere'),
          place.altered && h('span', { className: 'tag danger' }, 'place details changed since')),
        h('p', { className: 'small muted' }, s.work ? `${when(s.work.startedAt)} to ${when(s.work.endedAt)}. Recorded ${when(s.at)}` : `${s.producedOn ? `Made on ${dayOf(s.producedOn)}. ` : ''}Recorded ${when(s.at)}`, s.note ? `. ${s.note}` : '')));
    })),
    h('p', { className: 'small muted' }, `Times are in this device's time zone, ${Intl.DateTimeFormat().resolvedOptions().timeZone}.`));
}

const myTemplates = () => me.templates.filter((t) => t.status === 'ACTIVE' && t.makers.includes(me.participant.kind));

const UNIT_NAMES = { GRAM: 'Kilograms', MILLILITRE: 'Litres', ITEM: 'Items, not numbered', BOTTLE: 'Bottles, numbered and labelled', PACK: 'Packs, numbered and labelled' };

function detailField(f) {
  const name = `detail-${f.key}`;
  const label = f.required ? f.label : `${f.label} (optional)`;
  if (f.type === 'CHOICE' || f.type === 'YES_NO') {
    const options = f.type === 'CHOICE' ? f.options.map((o) => [o, o]) : [['yes', 'Yes'], ['no', 'No']];
    return select(label, name, [['', f.required ? 'Choose' : 'Not given'], ...options], { required: f.required });
  }
  const kind = { NUMBER: { type: 'number', step: 'any' }, DATE: { type: 'date' }, TEXT: { maxLength: 200 } }[f.type];
  return field(label, name, { required: f.required, ...kind });
}

function detailValues(template, d) {
  return Object.fromEntries(template.fields.map((f) => [f.key, d[`detail-${f.key}`]]).filter(([, value]) => value).map(([key, value]) => {
    const { type } = template.fields.find((f) => f.key === key);
    return [key, type === 'NUMBER' ? Number(value) : type === 'YES_NO' ? value === 'yes' : value];
  }));
}

const showDetail = (f, value) => (f.type === 'YES_NO' ? (value ? 'yes' : 'no') : f.type === 'DATE' ? dayOf(value) : String(value));
const detailList = ({ batch, template }) => {
  const given = template.fields.filter((f) => batch.details?.[f.key] !== undefined);
  return given.length > 0 && h('dl', {}, given.flatMap((f) => [h('dt', {}, f.label), h('dd', {}, showDetail(f, batch.details[f.key]))]));
};

function batchForm(template, stock) {
  const alcohol = template.balance === 'ALCOHOL';
  const only = (units, el) => {
    el.dataset.units = units;
    return el;
  };
  const el = form({ className: 'card stack' }, async (d) => {
    const inputs = stock.filter((l) => d[`use-${l.id}`]).map((l) => ({ lotId: l.id, quantity: toBase(d[`use-${l.id}`], l.unit) }));
    const result = await api('/batches', {
      id: d.id.toUpperCase(), category: template.id, product: d.product, unit: d.unit,
      quantity: toBase(d.quantity, d.unit), origin: d.origin, producedOn: d.producedOn, details: detailValues(template, d),
      abv: alcohol ? Math.round(Number(d.abv) * 100) : undefined,
      unitVolumeMl: d.unit === 'BOTTLE' ? Number(d.unitVolumeMl) : undefined,
      packSize: d.unit === 'PACK' ? Number(d.packSize) : undefined, packUnit: d.packUnit,
      printer: d.printer, exciseStamps: d.exciseStamps, certification: d.certification, inputs, ...await here(),
    });
    if (result.batch.labelFile) showLabels(result.batch);
    else await open('stock');
  },
  h('h2', {}, `Record a new batch: ${template.name}`),
  h('div', { className: 'fields' },
    field('Batch id', 'id', { pattern: '[A-Za-z0-9][A-Za-z0-9\\-]{1,47}', title: 'Letters, digits and dashes' }),
    field('Product', 'product', { maxLength: 200 }),
    select('Measured in', 'unit', template.units.map((u) => [u, UNIT_NAMES[u]])),
    field('Quantity', 'quantity', { type: 'number' }),
    field('Origin', 'origin', { maxLength: 200, placeholder: 'Farm, ward or plant' }),
    field('Produced on', 'producedOn', { type: 'date', value: today(), max: today() }),
    alcohol && field('Alcohol %', 'abv', { type: 'number', min: '0.01', max: '100', step: '0.01' }),
    ...template.fields.map(detailField),
    only('BOTTLE', field('Bottle size (ml)', 'unitVolumeMl', { type: 'number', min: '1', value: '750' })),
    only('PACK', field('Each pack holds', 'packSize', { type: 'number', min: '1', step: '1' })),
    only('PACK', select('Pack contents in', 'packUnit', [['GRAM', 'grams'], ['MILLILITRE', 'millilitres'], ['ITEM', 'items']])),
    only('BOTTLE PACK', select('Label printer', 'printer', me.participants.filter((p) => p.kind === 'PRINTER' && p.status === 'ACTIVE').map((p) => [p.id, p.name]))),
    alcohol && only('BOTTLE', field('KRA excise stamp range (optional)', 'exciseStamps', { required: false, maxLength: 120 })),
    field('Certification (optional)', 'certification', { required: false, maxLength: 120 })),
  stock.length > 0 && h('h3', {}, 'Made from'),
  ...stock.map((l) => field(`${l.product}, ${l.id}: use how much? (${amount(l.quantity, l.unit)} available)`, `use-${l.id}`, {
    type: 'number', required: false, min: step(l.unit), step: step(l.unit), max: l.quantity / SCALE[l.unit][0],
  })),
  template.requiredSteps.length > 0 && h('p', { className: 'muted' }, `Before you can send it out, record: ${template.requiredSteps.join(', ')}.`),
  h('button', {}, 'Record on the ledger'));
  const sync = () => {
    const unit = el.elements.unit.value;
    Object.assign(el.elements.quantity, { min: step(unit), step: step(unit) });
    el.querySelectorAll('[data-units]').forEach((x) => {
      x.hidden = !x.dataset.units.split(' ').includes(unit);
      x.querySelector('input, select').disabled = x.hidden;
    });
  };
  el.elements.unit.addEventListener('change', sync);
  sync();
  return el;
}

// "Best before (date)" becomes bestBeforeDate. A detail that already has a key keeps it when its label changes.
const keyFrom = (label) => label.normalize('NFKD').replace(/[^A-Za-z0-9 ]/g, '').trim().toLowerCase().replace(/ +(.)/g, (_, c) => c.toUpperCase()).replace(/^[^a-z]+/, '').slice(0, 40);
const splitList = (text) => text.split(',').map((x) => x.trim()).filter(Boolean);

function templateForm(old) {
  const t = old || { id: '', name: '', units: ['GRAM'], makers: [], balance: 'AMOUNT', fields: [], steps: [], requiredSteps: [] };
  const ticks = (title, name, options, chosen) => h('fieldset', {}, h('legend', {}, title), h('div', { className: 'row' },
    options.map(([value, text]) => h('label', { className: 'check' }, h('input', { type: 'checkbox', name, value, checked: chosen.includes(value) }), text))));
  const rows = h('div', { className: 'stack' });
  const addRow = (f = { type: 'TEXT', options: [], public: true }) => {
    const choices = field('Choices, with commas', 'options', { value: f.options?.join(', ') || '' });
    const type = select('Type', 'type', [['TEXT', 'text'], ['NUMBER', 'number'], ['DATE', 'date'], ['CHOICE', 'choice from a list'], ['YES_NO', 'yes or no']]);
    const pick = type.querySelector('select');
    pick.value = f.type;
    const sync = () => {
      choices.hidden = pick.value !== 'CHOICE';
      choices.querySelector('input').disabled = choices.hidden;
    };
    pick.addEventListener('change', sync);
    sync();
    const tick = (text, name, checked) => h('label', { className: 'check' }, h('input', { type: 'checkbox', name, checked: Boolean(checked) }), text);
    const row = h('div', { className: 'detail-row', dataset: { key: f.key || '' } }, h('div', { className: 'fields' },
      field('Detail', 'label', { value: f.label || '', maxLength: 60 }), field('In Swahili (optional)', 'labelSw', { value: f.labelSw || '', required: false, maxLength: 60 }), type, choices),
    h('div', { className: 'row' }, tick('Required', 'required', f.required), tick('Buyers can see it', 'public', f.public),
      button('Remove', 'danger', () => row.remove())));
    rows.append(row);
  };
  t.fields.forEach(addRow);
  const balance = select('Check amounts against ingredients', 'balance', [['AMOUNT', 'Can\'t come out larger than what went in'], ['NONE', 'Don\'t check'], ['ALCOHOL', 'Pure alcohol can\'t increase']]);
  balance.querySelector('select').value = t.balance;
  return form({ className: 'card stack' }, async (d, el) => {
    const ticked = (name) => [...el.querySelectorAll(`[name=${name}]:checked`)].map((x) => x.value);
    const fields = [...rows.children].map((row) => {
      const get = (name) => row.querySelector(`[name=${name}]`);
      const label = get('label').value.trim();
      return {
        key: row.dataset.key || keyFrom(label), label, labelSw: get('labelSw').value.trim(), type: get('type').value,
        options: splitList(get('options').value), required: get('required').checked, public: get('public').checked,
      };
    });
    const id = (t.id || d.id).toUpperCase();
    if (!old && templateOf(id)) throw new Error(`${id} already exists. Edit it instead`);
    await api('/templates', {
      id, name: d.name, units: ticked('units'), makers: ticked('makers'), balance: d.balance, fields, steps: splitList(d.steps), requiredSteps: splitList(d.requiredSteps),
    });
    await refresh('templates');
  },
  h('h2', {}, t.version ? `Edit ${t.name}` : 'New product type'),
  t.version && h('p', { className: 'muted' }, 'Saving makes a new version. Batches already recorded keep the rules they were made under.'),
  h('div', { className: 'fields' }, field('Name', 'name', { value: t.name, maxLength: 60 }),
    !t.id && field('Short id', 'id', { pattern: '[A-Za-z0-9][A-Za-z0-9\\-]{1,47}', title: 'Letters, digits and dashes', placeholder: 'TEA' }), balance),
  ticks('Measured in', 'units', Object.entries(UNIT_NAMES), t.units),
  ticks('Who can make it', 'makers', ['FARMER', 'COOPERATIVE', 'PROCESSOR', 'MANUFACTURER', 'IMPORTER'].map((k) => [k, k.toLowerCase()]), t.makers),
  h('h3', {}, 'Details recorded on each batch'), rows,
  h('div', {}, button('Add a detail', 'quiet', () => addRow())),
  h('div', { className: 'fields' },
    field('Suggested steps, with commas', 'steps', { required: false, value: t.steps.join(', ') }),
    field('Steps required before sending, with commas', 'requiredSteps', { required: false, value: t.requiredSteps.join(', ') })),
  h('button', {}, 'Save template'));
}

function lotCard(lot) {
  const mine = lot.holder === me.participant.id;
  const incoming = lot.recipient === me.participant.id;
  const post = (action, body) => async () => {
    const details = body();
    await api(`/lots/${lot.id}/${action}`, action === 'receive' ? await here() : details);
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
    h('div', { className: 'with-icon' }, icon(UNIT_ICON[lot.unit]), h('div', {},
      h('div', { className: 'row between' },
        h('h3', {}, lot.product),
        recalled ? h('span', { className: 'tag danger' }, 'Recalled')
          : lot.status === 'IN_TRANSIT' && h('span', { className: 'tag warn' }, incoming ? 'Arriving' : 'On its way')),
      h('p', {}, amount(lot.quantity, lot.unit), lot.from ? ` (numbers ${lot.from} to ${lot.to})` : '',
        ' · ', h('code', {}, lot.id)))),
    lot.status === 'IN_TRANSIT' && h('p', { className: 'muted' }, incoming ? `From ${nameOf(lot.holder)}` : `To ${nameOf(lot.recipient)}`),
    incoming && h('div', { className: 'row' },
      button('Confirm received', '', post('receive', () => ({}))),
      button('Reject', 'danger', post('reject', ask('Why are you rejecting it?')))),
    mine && lot.status === 'IN_TRANSIT' && h('div', { className: 'row' },
      button('Cancel dispatch', 'quiet', post('cancel', ask('Why are you cancelling?')))),
    mine && lot.status === 'HELD' && !recalled && lot.ready < lot.quantity && h('p', { className: 'muted' },
      lot.ready ? `${lot.ready} are scanned and can leave now.` : 'Waiting for the packing line to scan these labels.'),
    mine && lot.missing.length > 0 && !recalled && h('p', { className: 'muted' }, `Record before sending: ${lot.missing.join(', ')}.`),
    mine && lot.status === 'HELD' && !recalled && lot.ready > 0 && !lot.missing.length && form({}, async (d) => {
      await api(`/lots/${lot.id}/dispatch`, { to: d.to, quantity: toBase(d.quantity, lot.unit), ...await here() });
      await open('stock');
    },
    select('Send to', 'to', others.map((p) => [p.id, `${p.name} (${p.kind.toLowerCase()})`])),
    field(`Amount (${SCALE[lot.unit][1]})`, 'quantity', {
      type: 'number', min: step(lot.unit), step: step(lot.unit), max: lot.ready / SCALE[lot.unit][0], value: lot.ready / SCALE[lot.unit][0],
    }),
    h('button', {}, 'Dispatch')),
    mine && lot.status === 'HELD' && stepForm(lot));
}

async function downloadLabels(id) {
  const res = await fetch(`/api/batches/${encodeURIComponent(id)}/labels`);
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
    h('p', { className: 'muted' }, 'You can download it again later from Trace. Labels are dead until the packing line scans them.')));
}

// Shown once: the server keeps only a hash of it.
function showInvite(who, link) {
  $('view').prepend(h('section', { className: 'card stack' },
    h('h2', {}, `Send this link to ${who}`),
    h('p', {}, h('code', {}, link)),
    h('p', { className: 'muted' }, 'It works once, for 3 days, and is shown only now. Whoever opens it first chooses the password, so send it privately.'),
    button('Copy link', 'quiet', () => navigator.clipboard.writeText(link))));
  $('view').scrollIntoView();
}
const usernameField = (label, name) => field(label, name, { pattern: '[A-Za-z0-9][A-Za-z0-9._\\-]{2,31}', title: '3 to 32 letters, digits, dots or dashes', autocapitalize: 'none' });

function businessForm() {
  const forPrinters = field('Public key, starting age1', 'publicKey', { placeholder: 'age1…' });
  const forOthers = [field('Its administrator\'s full name', 'adminName', { maxLength: 100 }), usernameField('Administrator\'s username', 'adminUsername')];
  const hint = h('p', { className: 'small muted' });
  const el = form({ className: 'card stack' }, async (d) => {
    const { link } = await api('/participants', { ...d, id: d.id.toUpperCase() });
    await refresh('people');
    if (link) showInvite(d.adminName, link);
  },
  h('h2', {}, 'Add a business'),
  h('div', { className: 'fields' },
    field('Id', 'id', { pattern: '[A-Za-z0-9][A-Za-z0-9\\-]{1,47}', title: 'Letters, digits and dashes' }), field('Name', 'name'),
    select('Kind', 'kind', Object.keys(KIND_ICON).map((k) => [k, k.toLowerCase()])),
    field('County or region', 'county', { maxLength: 60 }), ...forOthers, forPrinters,
    field('Licence number (optional)', 'licence', { required: false, maxLength: 60 }), field('Licence expires (optional)', 'licenceExpires', { type: 'date', required: false })),
  hint, h('button', {}, 'Add business'));
  const sync = () => {
    const printer = el.elements.kind.value === 'PRINTER';
    for (const [label, show] of [[forPrinters, printer], ...forOthers.map((x) => [x, !printer])]) {
      label.hidden = !show;
      label.querySelector('input').disabled = !show;
    }
    hint.textContent = printer ? 'A label printer makes this key on the label printer page and never signs in. Confirm the key with them by phone.'
      : 'You get a one-time link to send to the administrator, who then invites the rest of the staff.';
  };
  el.elements.kind.addEventListener('change', sync);
  sync();
  return el;
}

const views = {
  stock: ['Stock', async () => {
    const lots = await api('/lots');
    const incoming = lots.filter((l) => l.recipient === me.participant.id);
    const rest = lots.filter((l) => l.recipient !== me.participant.id);
    return [
      await workplaceBar(),
      incoming.length > 0 && h('h2', {}, 'Waiting for you to confirm'), ...incoming.map(lotCard),
      h('h2', {}, 'Your stock'),
      ...(rest.length ? rest.map(lotCard) : [empty('truck', 'Nothing in stock.')]),
    ];
  }],

  batch: ['New batch', async () => {
    const stock = (await api('/lots')).filter((l) => l.holder === me.participant.id && l.status === 'HELD' && !NUMBERED.includes(l.unit) && !l.recalled);
    const choices = myTemplates();
    const pick = h('select', {}, choices.map((t) => h('option', { value: t.id }, t.name)));
    const saved = localStorage.getItem(`template:${mine()}`);
    if (choices.some((t) => t.id === saved)) pick.value = saved;
    const holder = h('div');
    const draw = () => {
      localStorage.setItem(`template:${mine()}`, pick.value);
      holder.replaceChildren(batchForm(choices.find((t) => t.id === pick.value), stock));
    };
    pick.addEventListener('change', draw);
    draw();
    return [await workplaceBar(), h('section', { className: 'card with-icon' }, icon('template'), h('label', {}, 'What are you making?', pick)), holder];
  }],

  bottling: ['Packing line', async () => {
    const batches = await api('/bottling');
    // Unsent scans survive a refresh; losing them would leave good bottles with dead labels.
    const store = `scans:${mine()}`;
    if (!batches.length) return [empty('box', 'No run is open. The office records a batch first.')];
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
          if (scanned.get(b.id)?.size) throw new Error('Send the scanned labels first');
          if (!confirm(`Finish ${b.id}? The ${b.quantity - b.activated} labels not scanned will be dead for good.`)) return;
          await api(`/batches/${b.id}/finish`, {});
          await open('bottling');
        }))));
    };
    const scan = form({ className: 'card stack' }, async (d, el) => {
      el.reset();
      el.elements.label.focus();
      const [, workspace = '', id, serial] = /\/v\/(?:([A-Z0-9-]+)\/)?([A-Z0-9-]+)\/(\d+)$/.exec(d.label.trim()) || [];
      const batch = workspace === me.workspace.id && batches.find((b) => b.id === id);
      if (!batch || Number(serial) < 1 || Number(serial) > batch.quantity) throw new Error(`Not a label from an open run: ${d.label}`);
      if (!scanned.has(id)) scanned.set(id, new Set());
      const repeat = scanned.get(id).has(Number(serial));
      scanned.get(id).add(Number(serial));
      keep();
      message.textContent = repeat ? `Number ${serial} was already scanned` : `Number ${serial} scanned`;
      draw();
    }, h('h2', {}, 'Scan each filled bottle or pack'),
    field('Label link', 'label', { autocomplete: 'off', placeholder: 'A barcode scanner types here and presses Enter' }),
    h('button', { className: 'quiet' }, 'Add'), message);
    send.addEventListener('click', () => act(null, async () => {
      send.disabled = true;
      try {
        const at = await here();
        for (const [id, set] of scanned) {
          const serials = [...set].slice(0, 5000);
          if (!serials.length) continue;
          await api(`/batches/${id}/activate`, { serials, ...at });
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
    return [await workplaceBar(), scan, send, list];
  }],

  templates: ['Templates', async () => {
    const presets = await (await fetch('/presets.json')).json();
    const editor = h('div');
    const edit = (template) => {
      editor.replaceChildren(templateForm(template));
      editor.scrollIntoView();
    };
    const tiles = (status) => h('div', { className: 'tiles' }, me.templates.filter((t) => t.status === status).map((t) => h('article', { className: 'card stack' },
        h('div', { className: 'with-icon' }, icon(t.units.includes('PACK') ? 'box' : UNIT_ICON[t.units[0]]), h('div', {}, h('h3', {}, t.name), h('p', { className: 'small muted' }, `${t.id}, version ${t.version}`))),
        h('p', { className: 'small' }, `Made by: ${t.makers.map((m) => m.toLowerCase()).join(', ')}`),
        h('p', { className: 'small' }, `Details: ${t.fields.map((f) => f.label).join(', ') || 'none'}`),
        t.requiredSteps.length > 0 && h('p', { className: 'small' }, `Required before sending: ${t.requiredSteps.join(', ')}`),
        owns() && h('div', { className: 'row' }, button('Edit', 'quiet', () => edit(t)),
          button(t.status === 'ACTIVE' ? 'Retire' : 'Restore', t.status === 'ACTIVE' ? 'danger' : 'quiet', async () => {
            await api(`/templates/${t.id}/status`, { status: t.status === 'ACTIVE' ? 'RETIRED' : 'ACTIVE' });
            await refresh('templates');
          })))));
    const spare = presets.filter((p) => !templateOf(p.id));
    return [
      tiles('ACTIVE'),
      me.templates.some((t) => t.status === 'RETIRED') && h('details', {}, h('summary', {}, 'Retired'), tiles('RETIRED')),
      owns() && h('section', { className: 'card stack' }, h('h2', {}, 'Add a product type'),
        h('p', { className: 'muted' }, 'Start from a ready-made one and change what you need. These are starting points, not legal requirements.'),
        h('div', { className: 'row' }, ...spare.map((p) => button(p.name, 'quiet', () => edit(p))), button('Blank', 'quiet', () => edit(null)))),
      editor,
    ];
  }],

  places: ['Places', async () => {
    const places = await api('/places');
    const add = form({ className: 'card stack' }, async (d) => {
      const [, lat, lng] = /^\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*$/.exec(d.position) || [];
      if (!lat) throw new Error('Write the position as two numbers, such as -0.4246, 36.9514');
      await api('/places', { name: d.name, type: d.type, area: d.area, lat: Number(lat), lng: Number(lng) });
      await open('places');
    }, h('h2', {}, 'Add a place'),
    h('div', { className: 'fields' },
      field('Name', 'name', { maxLength: 100, placeholder: 'Main drying yard' }),
      select('Type', 'type', ['FARM', 'PLANT', 'WAREHOUSE', 'SHOP', 'PORT', 'LAB', 'OTHER'].map((t) => [t, t.toLowerCase()])),
      field('Area, shown to everyone', 'area', { maxLength: 60, placeholder: 'Nyeri, Kenya' }),
      field('Position', 'position', { placeholder: '-0.4246, 36.9514' })),
    h('div', { className: 'row' }, button('Use where I am now', 'quiet', async () => {
      const p = await phonePosition();
      add.elements.position.value = `${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}`;
    }), h('button', {}, 'Add place')),
    h('p', { className: 'small muted' }, 'Only you, the workspace owner and its overseers see the name and exact position. Other businesses see the type, the area and a point within about 11 km. The ledger keeps the type and area for good. To move a place, close it and add a new one.'));
    return [
      places.length ? h('section', { className: 'card' }, table(['Name', 'Type', 'Area', 'Position', 'Status', ''], places.map((p) => [
        h('div', { className: 'with-icon' }, icon('pin', 'icon little'), h('span', {}, placeName(p))), p.type.toLowerCase(), p.area, p.lat === undefined ? 'missing' : `${p.lat}, ${p.lng}`,
        h('span', { className: `tag ${p.altered ? 'danger' : p.status === 'OPEN' ? 'ok' : ''}` }, p.altered ? 'changed since registered' : p.status.toLowerCase()),
        p.status === 'OPEN' ? button('Close', 'danger', async () => {
          if (!confirm(`Close ${placeName(p)}? Its history stays, but it can't be used or opened again.`)) return;
          await api(`/places/${p.id}/close`, {});
          await open('places');
        }) : '',
      ]), '')) : empty('pin', 'No places yet. Add the farms, plants, stores and shops where you handle goods.'),
      add,
    ];
  }],

  trace: ['Trace', async () => {
    const out = h('div', { className: 'stack' });
    const search = async (id) => {
      const t = await api(`/trace/${encodeURIComponent(id.trim().toUpperCase())}`);
      const canRecall = t.batch.status === 'ACTIVE' && (owns() || me.type === 'participant' && t.batch.producer === me.participant.id);
      const journey = await journeySection(t.journey);
      out.replaceChildren(
        h('section', { className: 'card stack' },
          h('div', { className: 'row between' }, h('h2', {}, `${t.batch.product} · ${t.batch.id}`),
            h('span', { className: `tag ${t.recalledBy.length ? 'danger' : 'ok'}` }, t.recalledBy.length ? 'Recalled' : 'Active')),
          h('p', {}, `${amount(t.batch.quantity, t.batch.unit)} made by ${nameOf(t.batch.producer)} at ${t.batch.origin} on ${t.batch.producedOn}`),
          detailList(t),
          ...t.recalledBy.map((r) => h('p', { className: 'error' }, `${r.product} (${r.id}): ${r.reason}`)),
          h('p', {}, h('strong', {}, 'Made from: '), t.ancestors.map((a) => `${a.product} (${a.id}, ${nameOf(a.producer)})`).join(', ') || 'no ingredients declared'),
          t.batch.labelFile && me.type === 'participant' && t.batch.producer === me.participant.id
            && button('Download the locked label file', 'quiet', () => downloadLabels(t.batch.id)),
          seesAll() && button('Download proof', 'quiet', async () => {
            const proof = await api(`/batches/${t.batch.id}/proof`);
            const url = URL.createObjectURL(new Blob([JSON.stringify(proof, null, 1)], { type: 'application/json' }));
            h('a', { href: url, download: `trace-proof-${t.batch.id}.json` }).click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
          }),
          canRecall && button('Recall this batch', 'danger', async () => {
            const reason = prompt(`Recall ${t.batch.id}? Buyers will be warned, and it can't be undone. Reason:`);
            if (!reason) throw new Error('A reason is needed');
            await api(`/batches/${t.batch.id}/recall`, { reason });
            await search(t.batch.id);
          })),
        journey,
        h('h2', {}, 'Where it is now'),
        ...t.lots.map((l) => h('section', { className: 'card' },
          h('h3', {}, `${l.id}: ${amount(l.quantity, t.batch.unit)}${l.from && l.quantity ? `, numbers ${l.from} to ${l.to}` : ''} · ${l.status === 'PASSED_ON' ? 'passed on' : nameOf(l.holder)}`))));
    };
    return [form({ className: 'card stack' }, (d) => search(d.id), field('Batch id', 'id'), h('button', {}, 'Trace')), out];
  }],

  people: ['Businesses', async () => [
    h('section', { className: 'card' }, table(['Id', 'Name', 'Kind', 'County', 'Status', ''], me.participants.map((p) => [
      h('code', {}, p.id), h('div', { className: 'with-icon' }, icon(KIND_ICON[p.kind], 'icon little'), h('span', {}, p.name)), p.kind.toLowerCase(), p.county,
      h('span', { className: `tag ${p.status === 'ACTIVE' ? 'ok' : 'danger'}` }, p.status.toLowerCase()),
      owns() && button(p.status === 'ACTIVE' ? 'Suspend' : 'Reinstate', p.status === 'ACTIVE' ? 'danger' : 'quiet', async () => {
        const reason = prompt('Reason:');
        if (!reason) throw new Error('A reason is needed');
        await api(`/participants/${p.id}/status`, { status: p.status === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE', reason });
        await refresh('people');
      }),
    ]), 'No businesses yet.')),
    owns() && businessForm(),
  ]],

  alerts: ['Alerts', async () => {
    const a = await api('/alerts');
    const words = { unknown: 'Not on the register', mismatch: 'Wrong scratch code', inactive: 'Label never activated (stolen or spoiled)', warn: 'Not on sale yet', danger: 'Recalled, opened or suspended' };
    return [
      h('section', { className: 'card stack' }, h('h2', {}, 'Codes used more than once'), h('p', { className: 'muted' }, 'A second use means a copied label, or a bottle or pack that was refilled.'),
        table(['Batch', 'Number', 'When'], a.duplicates.map((d) => [d.batchId, String(d.serial), when(d.at)]), 'None.')),
      h('section', { className: 'card stack' }, h('h2', {}, 'Reports from buyers'),
        table(['When', 'Batch', 'Number', 'Place', 'Note'], a.reports.map((r) => [when(r.at), r.batchId, String(r.serial), r.place, r.note || '']), 'None.')),
      h('section', { className: 'card stack' }, h('h2', {}, 'Suspicious checks'),
        table(['Batch', 'Number', 'Result', 'Times', 'Last'], a.suspicious.map((s) => [s.batchId, String(s.serial), words[s.outcome], String(s.times), when(s.lastAt)]), 'None.')),
    ];
  }],

  chain: ['Blockchain', async () => {
    const page = await api('/chain');
    const { days, broken } = await api('/fingerprints');
    const inBitcoin = days.find((d) => d.bitcoinBlock);
    const outside = broken ? 'The ledger no longer matches its public fingerprints'
      : inBitcoin ? `Recorded in Bitcoin up to block ${inBitcoin.height - 1}`
        : days.length ? 'The first public fingerprint is on its way into Bitcoin' : 'No public fingerprint yet';
    const all = new Map(page.blocks.map((b) => [b.number, b]));
    let { height } = page;
    let chosen = height - 1;
    let checks = 0;
    const strip = h('ol', { className: 'chain', ariaLabel: 'Blocks, oldest first' });
    const detail = h('section', { className: 'card stack' });
    const state = h('p', { className: 'chain-state', role: 'status' });
    const live = h('p', { className: 'small' });
    const stateIcon = h('img', { alt: '' });
    const stateText = h('span');
    state.append(stateIcon, stateText);

    const choose = (number) => {
      chosen = number;
      strip.querySelectorAll('.block').forEach((el) => el.setAttribute('aria-pressed', String(Number(el.dataset.number) === number)));
      const b = all.get(number);
      detail.replaceChildren(
        h('div', { className: 'row between' }, h('h2', {}, `Block ${b.number}`),
          h('span', { className: `tag ${b.sealed ? 'ok' : 'danger'}` }, b.sealed ? 'Seal intact' : 'Seal broken')),
        h('div', {}, h('p', { className: 'small muted' }, 'Its fingerprint, worked out from its contents'), fingerprint(b.hash), h('code', {}, b.hash)),
        h('div', {}, h('p', { className: 'small muted' }, b.number ? `The fingerprint it carries of block ${b.number - 1}` : 'This is the first block, so it points to nothing'),
          b.number > 0 && fingerprint(b.previousHash), b.number > 0 && h('code', {}, b.previousHash)),
        h('h3', {}, 'What was written'),
        table(['Entry', ...(seesAll() ? ['Record'] : []), 'When', 'Signed by', 'Transaction'], b.transactions.map((tx) => {
          if (tx.elsewhere) return [h('div', { className: 'with-icon' }, icon('mark', 'icon little'), h('span', { className: 'muted' }, 'Entry in another workspace')), ...(seesAll() ? [''] : []), '', '', ''];
          const [words, name] = ACTIONS[tx.action] || [tx.action, 'regulator'];
          return [
            h('div', { className: 'with-icon' }, icon(name, 'icon little'), h('span', {}, words, !tx.valid && h('span', { className: 'tag danger' }, 'rejected'))),
            ...(seesAll() ? [h('code', {}, tx.subject)] : []),
            tx.at ? when(tx.at) : '', tx.signedBy.map((org) => NODES[org] || org).join(' and ') || 'network setup', h('code', { title: tx.id }, tx.id ? `${tx.id.slice(0, 12)}…` : ''),
          ];
        }), 'Nothing.'));
    };
    const draw = (arrived = Infinity) => {
      const blocks = [...all.values()].sort((a, b) => a.number - b.number);
      const broken = blocks.filter((b) => !b.sealed);
      stateIcon.src = `/art/verdict-${broken.length ? 'danger' : 'ok'}.svg`;
      stateText.textContent = broken.length ? `Block ${broken.map((b) => b.number).join(', ')} does not match its neighbours`
        : `${height} blocks. Checked the ${blocks.length} shown: every link is intact`;
      strip.replaceChildren(...blocks.map((b) => {
        const el = h('button', { type: 'button', className: 'block', dataset: { number: b.number } },
          h('strong', {}, `Block ${b.number}`),
          h('span', { className: 'small muted' }, b.at ? when(b.at) : ''),
          h('span', { className: 'icons' }, ...b.transactions.slice(0, 4).map((tx) => icon(tx.elsewhere ? 'mark' : (ACTIONS[tx.action] || [, 'regulator'])[1], 'icon little')),
            b.transactions.length > 4 && h('span', { className: 'small' }, `+${b.transactions.length - 4}`)),
          h('span', { className: 'small' }, 'Before it', b.number ? fingerprint(b.previousHash) : h('br'), !b.number && 'nothing, the first'),
          h('span', { className: 'small' }, 'This block', fingerprint(b.hash)));
        el.addEventListener('click', () => choose(b.number));
        return h('li', { className: `${b.sealed ? '' : 'broken'} ${b.number >= arrived ? 'new' : ''}` }, el);
      }));
      older.hidden = blocks[0].number === 0;
      choose(chosen);
    };
    const older = button('Show older blocks', 'quiet', async () => {
      const before = Math.min(...all.keys());
      for (const b of (await api(`/chain?before=${before}`)).blocks) all.set(b.number, b);
      const fromEnd = strip.scrollWidth - strip.scrollLeft;
      draw();
      strip.scrollLeft = strip.scrollWidth - fromEnd;
    });
    const look = async () => {
      const next = await api('/chain');
      if (next.height === height) return;
      const known = height;
      // Too far behind to join up with what is shown, so start again from the newest.
      if (next.blocks[0].number > known) all.clear();
      for (const b of next.blocks) all.set(b.number, b);
      if (chosen === known - 1 || !all.has(chosen)) chosen = next.height - 1;
      height = next.height;
      draw(known);
      strip.scrollTo({ left: strip.scrollWidth, behavior: 'smooth' });
    };
    // Stops after two minutes: asking for ever would keep an unattended session from timing out.
    const watch = () => {
      checks = 24;
      live.replaceChildren('Watching for new blocks');
      const tick = async () => {
        if (!strip.isConnected || !me) return;
        if (checks <= 0) {
          live.replaceChildren(button('Watch for new blocks', 'quiet', async () => {
            await look();
            watch();
          }));
          return;
        }
        checks -= 1;
        try {
          await look();
          setTimeout(tick, 5000);
        } catch (error) {
          checks = 0;
          fail(error);
          tick();
        }
      };
      setTimeout(tick, 5000);
    };
    draw();
    watch();
    requestAnimationFrame(() => { strip.scrollLeft = strip.scrollWidth; });
    return [
      h('section', { className: 'chain-head stack' }, h('h1', {}, 'The blockchain, block by block'),
        h('p', {}, 'Each block carries the fingerprint of the one before it. The coloured bars are those fingerprints: a block\'s "Before it" bars match the last bars of its neighbour on the left. Change an old block and they stop matching.'),
        state, h('p', {}, `${outside}. `, h('a', { href: '/proof' }, 'See every daily fingerprint')), live),
      strip, h('div', {}, older), detail,
    ];
  }],

  signins: ['Sign-ins', async () => {
    const { accounts, identities } = await api('/accounts');
    const label = ({ participant, type }) => ({ regulator: 'Workspace owner', overseer: 'Overseer, can only look' }[type]
      || `${nameOf(participant)}, ${type === 'line' ? 'packing line' : 'office'}`);
    const works = new Map(identities.map((i) => [i.key, label(i)]));
    const showLink = async (who, link) => {
      await open('signins');
      showInvite(who, link);
    };
    const actions = (a) => (a.you ? 'You' : h('div', { className: 'row' },
      a.status !== 'OFF' && button('New link', 'quiet', async () => {
        if (a.status === 'ACTIVE' && !confirm(`Send ${a.name} a new link? Their password stops working now.`)) return;
        await showLink(a.name, (await api(`/accounts/${a.id}/reset`, {})).link);
      }),
      a.secondStep && button('Reset code', 'quiet', async () => {
        if (!confirm(`Reset the second step for ${a.name}? Do this only if you are sure it is them asking. They are signed out, and their password alone lets them set up a new phone.`)) return;
        await api(`/accounts/${a.id}/reset-code`, {});
        await open('signins');
      }),
      button(a.status === 'OFF' ? 'Turn on' : 'Turn off', a.status === 'OFF' ? 'quiet' : 'danger', async () => {
        await api(`/accounts/${a.id}/${a.status === 'OFF' ? 'on' : 'off'}`, {});
        await open('signins');
      })));
    return [
      h('section', { className: 'card' }, table(['Name', 'Username', 'Works for', 'Status', 'Second step', ''], accounts.map((a) => [
        a.name, h('code', {}, a.username), `${works.get(a.identity) || a.identity}${a.admin ? ', administrator' : ''}`,
        h('span', { className: `tag ${{ ACTIVE: 'ok', INVITED: 'warn', OFF: 'danger' }[a.status]}` }, a.status.toLowerCase()), a.secondStep ? 'On' : 'Off', actions(a),
      ]), 'No sign-ins yet.')),
      form({ className: 'card stack' }, async (d) => {
        await showLink(d.name, (await api('/accounts', { name: d.name, username: d.username, identity: d.identity, admin: Boolean(d.admin) })).link);
      },
      h('h2', {}, 'Invite someone'),
      h('div', { className: 'fields' },
        field('Full name', 'name', { maxLength: 100 }),
        usernameField('Username', 'username'),
        select('Works for', 'identity', identities.map((i) => [i.key, label(i)]))),
      h('label', { className: 'check' }, h('input', { type: 'checkbox', name: 'admin' }), 'Can also manage sign-ins'),
      h('p', { className: 'small muted' }, owns()
        ? 'The person you invite for a business is always its administrator, and invites the rest of its staff. An overseer, such as an auditor, sees everything here and can change nothing.'
        : 'Give each person their own sign-in, so the record shows who did what. Packing line sign-ins can\'t manage others.'),
      h('button', {}, 'Create link')),
    ];
  }],

  workspaces: ['Workspaces', async () => {
    const all = await api('/workspaces');
    const { problem } = await api('/workspaces/fingerprint');
    return [
      problem && h('section', { className: 'card stack', role: 'alert' }, h('h2', {}, 'The daily fingerprint needs attention'), h('p', { className: 'error' }, problem),
        h('p', {}, h('a', { href: '/proof' }, 'See what the public sees'))),
      h('section', { className: 'card' }, table(['Name', 'Id', 'Since', 'Status', ''], all.map((w) => [
        h('div', { className: 'with-icon' }, icon('box', 'icon little'), h('span', {}, w.name)), h('code', {}, w.id || 'none'), when(w.createdAt),
        h('span', { className: `tag ${{ ACTIVE: 'ok', SUSPENDED: 'danger' }[w.status] || 'warn'}` }, w.status.toLowerCase().replace('_', ' ')),
        ['ACTIVE', 'SUSPENDED'].includes(w.status) && button(w.status === 'ACTIVE' ? 'Suspend' : 'Restore', w.status === 'ACTIVE' ? 'danger' : 'quiet', async () => {
          if (w.status === 'ACTIVE' && !confirm(`Suspend ${w.name}? Nobody in it can sign in until you restore it. Buyers can still check its products.`)) return;
          await api('/workspaces/status', { id: w.id, status: w.status === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE' });
          await open('workspaces');
        }),
      ]), '')),
      form({ className: 'card stack' }, async (d) => {
        const { link } = await api('/workspaces', { ...d, id: d.id.toUpperCase() });
        await open('workspaces');
        showInvite(d.adminName, link);
      },
      h('h2', {}, 'Open a workspace'),
      h('div', { className: 'fields' },
        field('Company name', 'name', { maxLength: 100, placeholder: 'Mlima Coffee Exporters' }),
        field('Short id, printed in label links for good', 'id', { pattern: '[A-Za-z0-9][A-Za-z0-9\\-]{1,31}', title: '2 to 32 letters, digits and dashes', placeholder: 'MLIMA' }),
        field('First administrator\'s full name', 'adminName', { maxLength: 100 }), usernameField('Administrator\'s username', 'adminUsername')),
      h('p', { className: 'small muted' }, 'This takes a few seconds, while its certificates are made. You can\'t see inside a workspace from here.'),
      h('button', {}, 'Open workspace')),
    ];
  }],

  password: ['Password and code', async () => [
    secondStepCard(await api('/auth/second-step')),
    form({ className: 'card stack' }, async (d, el) => {
      if (d.password !== d.again) throw new Error('The two new passwords are different');
      await api('/auth/password', { current: d.current, password: d.password });
      el.replaceChildren(h('p', { role: 'status' }, 'Password changed. You are signed out everywhere else.'));
    },
    h('h2', {}, 'Change your password'),
    h('input', { name: 'username', autocomplete: 'username', value: me.account.username, readOnly: true, hidden: true }),
    field('Current password', 'current', { type: 'password', autocomplete: 'current-password' }),
    field('New password (12 characters or more)', 'password', { type: 'password', autocomplete: 'new-password', minLength: 12 }),
    field('Type it again', 'again', { type: 'password', autocomplete: 'new-password' }),
    h('button', {}, 'Change password')),
  ]],
};

const ACTIONS = {
  createBatch: ['Batch recorded', 'still'], activateUnits: ['Labels activated', 'box'], finishBottling: ['Packing run finished', 'box'],
  saveTemplate: ['Template saved', 'template'], setTemplateStatus: ['Template retired or restored', 'template'],
  dispatchLot: ['Stock sent', 'truck'], receiveLot: ['Stock received', 'shop'], rejectLot: ['Stock rejected', 'truck'], cancelDispatch: ['Dispatch cancelled', 'truck'],
  registerPlace: ['Place added', 'pin'], closePlace: ['Place closed', 'pin'], recordStep: ['Processing step', 'process'],
  claimUnit: ['Scratch code used', 'phone'], recallBatch: ['Batch recalled', 'regulator'], registerParticipant: ['Business added', 'regulator'],
  setParticipantStatus: ['Business suspended or reinstated', 'regulator'], renewLicence: ['Licence renewed', 'regulator'],
  contractSetup: ['Contract installed', 'mark'], networkSetup: ['Network set up', 'mark'],
};
const NODES = { Org1MSP: 'Oversight', Org2MSP: 'Trade' };

// The first 16 bytes of a hash as coloured bars, so two equal hashes can be matched by eye.
function fingerprint(hash) {
  const bars = hash.slice(0, 32).match(/../g).map((byte, i) => {
    const n = parseInt(byte, 16);
    return `<rect x="${i * 10}" width="10.500" height="22" fill="hsl(${Math.round((n >> 3) * 11.6)} 62% ${32 + (n & 7) * 6}%)"/>`;
  }).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 22" preserveAspectRatio="none">${bars}</svg>`;
  return h('img', { className: 'print', alt: `Starts ${hash.slice(0, 8)}`, src: `data:image/svg+xml,${encodeURIComponent(svg)}` });
}

const codeField = (label) => field(label, 'code', { className: 'digits', inputMode: 'numeric', autocomplete: 'one-time-code', maxLength: 20 });

// The link is for someone already on the phone that has the app, who can't scan their own screen.
const appSetup = ({ qr, key, link }) => [
  h('p', {}, 'Scan this with an authenticator app, such as Google Authenticator, Microsoft Authenticator or 1Password.'),
  h('img', { className: 'qr', src: qr, alt: 'QR code for your authenticator app. The key below does the same.' }),
  h('p', {}, h('a', { href: link }, 'On this phone? Open it in your app')),
  h('p', {}, 'Or type this key into the app: ', h('code', {}, key)),
];

const recoveryCodes = (codes, done) => [
  h('h2', {}, 'Save your recovery codes'),
  h('p', {}, 'If you lose your phone, each of these lets you in once. Keep them away from the phone, in a password manager or on paper. They are not shown again.'),
  h('ul', { className: 'recovery' }, codes.map((c) => h('li', {}, h('code', {}, c)))),
  h('div', { className: 'row' }, button('I have saved them', '', done), button('Copy', 'quiet', async () => {
    await navigator.clipboard.writeText(codes.join('\n'));
  })),
];

function secondStepCard({ on, needed, left, closed }) {
  const title = h('h2', {}, 'Second step');
  const state = h('p', {}, on ? `On. You have ${left} recovery ${left === 1 ? 'code' : 'codes'} left.` : 'Off. With it on, a stolen password is not enough to sign in: a code from your phone is needed too.');
  if (closed) return h('section', { className: 'card stack' }, title, state, h('p', { className: 'muted' }, closed));
  const password = field('Current password', 'current', { type: 'password', autocomplete: 'current-password' });
  const setUp = async (d, el) => {
    const app = await api('/auth/second-step', d);
    el.replaceWith(form({ className: 'card stack' }, async (entered, next) => {
      const { codes } = await api('/auth/second-step/confirm', entered);
      next.replaceWith(h('section', { className: 'card stack' }, recoveryCodes(codes, () => open('password'))));
    }, h('h2', {}, 'Add Trace to your app'), appSetup(app), codeField('Code from the app'),
    h('div', { className: 'row' }, h('button', {}, on ? 'Use this phone' : 'Turn it on'), button('Cancel', 'quiet', () => open('password')))));
  };
  const el = form({ className: 'card stack' }, setUp, title, state,
    on && h('p', { className: 'small muted' }, 'Moving to another phone also gives you new recovery codes. The old phone and codes stop working.'),
    password, on && codeField('Code from your app, or a recovery code'),
    h('div', { className: 'row' }, h('button', {}, on ? 'Move to another phone' : 'Set it up'), on && !needed && button('Turn off', 'danger', async () => {
      if (!el.reportValidity() || !confirm('Turn off the second step? Your password alone will be enough to sign in.')) return;
      await api('/auth/second-step/off', Object.fromEntries(new FormData(el)));
      await open('password');
    })));
  return el;
}

// One of: signin, invite, second, setup, codes, app.
function screen(name) {
  $('gate').hidden = name === 'app';
  for (const id of ['signin', 'invite', 'second', 'setup', 'codes', 'app']) $(id).hidden = id !== name;
  if (name !== 'codes') $('codes').replaceChildren();
  if (name !== 'setup') $('setup-app').replaceChildren();
  if (name === 'second') $('second').elements.code.focus();
}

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

function showSignIn(message = '') {
  me = undefined;
  current = undefined;
  $('view').replaceChildren();
  screen('signin');
  $('signin-error').textContent = message;
}

async function start() {
  me = await api('/me');
  if (['participant', 'line'].includes(me.type) && !me.participant) throw new Error('The workspace owner has not added this business yet');
  const makes = me.type === 'participant' && myTemplates().length > 0;
  const tabs = me.type === 'platform' ? ['workspaces'] : seesAll() ? ['alerts', 'people', 'templates', 'trace'] : me.type === 'line' ? ['bottling', 'trace'] : ['stock', ...(makes ? ['batch'] : []), 'places', 'trace'];
  if (me.type !== 'platform') tabs.push('chain');
  if (me.account.admin && me.type !== 'platform') tabs.push('signins');
  tabs.push('password');
  const role = me.participant ? `${me.type === 'line' ? 'packing line' : me.participant.kind.toLowerCase()}, ${me.participant.county}`
    : { regulator: 'workspace owner', overseer: 'overseer', platform: 'platform administrator' }[me.type];
  $('who').textContent = me.participant?.name || me.workspace?.name || 'Trace';
  $('role').textContent = [me.account.name, role, me.participant && me.workspace.name].filter(Boolean).join(' · ');
  $('tabs').replaceChildren(...tabs.map((name) => {
    const el = h('button', { type: 'button', dataset: { view: name } }, views[name][0]);
    el.addEventListener('click', () => act(null, () => open(name)));
    return el;
  }));
  screen('app');
  await act(null, () => open(tabs[0]));
}

// The server says which screen follows a right password.
async function proceed({ next, codes }) {
  if (next === 'code') screen('second');
  else if (next === 'setup') {
    $('setup-app').replaceChildren(...appSetup(await api('/auth/setup', {})));
    screen('setup');
  } else if (codes) {
    $('codes').replaceChildren(...recoveryCodes(codes, start));
    screen('codes');
  } else await start();
}

// Used before anyone is signed in, so a refusal stays on the form it came from.
function gate(id, work) {
  $(id).addEventListener('submit', async (event) => {
    event.preventDefault();
    const send = $(id).querySelector('button');
    send.disabled = true;
    $(`${id}-error`).textContent = '';
    try {
      const reply = await work(Object.fromEntries(new FormData($(id))));
      $(id).reset();
      await proceed(reply);
    } catch (error) {
      // The pass between the password and the code has run out.
      if (['second', 'setup'].includes(id) && error.status === 401) {
        showSignIn(error.message);
        return;
      }
      $(`${id}-error`).textContent = error.message;
    } finally {
      send.disabled = false;
    }
  });
}

let inviteToken;
async function load() {
  inviteToken = new URLSearchParams(location.hash.slice(1)).get('invite');
  if (!inviteToken) {
    try {
      await start();
    } catch (error) {
      showSignIn(error.status === 401 ? '' : error.message);
    }
    return;
  }
  // Out of the address bar and history: the link is as good as a password until it is used.
  history.replaceState(null, '', '/');
  try {
    const { username, name } = await api('/auth/invite', { token: inviteToken });
    $('invite').elements.username.value = username;
    $('invite-who').textContent = `${name}, your username is ${username}.`;
    screen('invite');
  } catch (error) {
    showSignIn(error.message);
  }
}

gate('signin', (d) => api('/auth/signin', { username: d.username, password: d.password }));
gate('invite', async (d) => {
  if (d.password !== d.again) throw new Error('The two passwords are different');
  return api('/auth/accept', { token: inviteToken, password: d.password });
});
gate('second', (d) => api('/auth/code', d));
gate('setup', (d) => api('/auth/setup/confirm', d));
$('signout').addEventListener('click', () => act($('signout'), async () => {
  await api('/auth/signout', {});
  showSignIn();
}));
window.addEventListener('hashchange', () => {
  if (location.hash.startsWith('#invite=')) load();
});
load();
