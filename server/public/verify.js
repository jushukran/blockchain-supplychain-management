'use strict';

const $ = (id) => document.getElementById(id);
const [, , batch, serial] = location.pathname.split('/');
const base = `/api/check/${batch}/${serial}`;
// A plain date parses as midnight UTC, so showing it in local time can print the day before.
const day = (date) => new Date(date).toLocaleDateString('en-KE', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

async function call(url, body) {
  const res = await fetch(url, body && {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.error), { status: res.status });
  return data;
}

function show(result) {
  $('verdict').dataset.level = result.verdict.level;
  $('title').textContent = result.verdict.title;
  $('detail').textContent = result.verdict.detail;
  $('claim').hidden = !result.canClaim;
  if (!result.product) return;
  const facts = [
    ['Product', result.product],
    ['Size', result.unitVolumeMl && `${result.unitVolumeMl} ml${result.abv ? `, ${result.abv / 100}% alcohol` : ''}`],
    ['Made by', `${result.producer.name}, ${result.producer.county}`],
    ['Made on', day(result.producedOn)],
    ['Batch', `${result.batch} · bottle ${result.serial}`],
    ['Should be sold at', result.seller && `${result.seller.name}, ${result.seller.county}`],
    ['Confirmed handovers', String(result.journey.filter((s) => s.action === 'RECEIVED').length)],
  ].filter(([, value]) => value);
  $('facts-list').replaceChildren(...facts.flatMap(([name, value]) => {
    const dt = document.createElement('dt');
    const dd = document.createElement('dd');
    dt.textContent = name;
    dd.textContent = value;
    return [dt, dd];
  }));
  $('facts').hidden = false;
}

async function submit(form, work) {
  const button = form.querySelector('button');
  button.disabled = true;
  try {
    await work();
  } finally {
    button.disabled = false;
  }
}

$('claim').addEventListener('submit', (event) => {
  event.preventDefault();
  $('claim-error').hidden = true;
  submit(event.target, async () => {
    try {
      show(await call(`${base}/claim`, { code: $('code').value }));
      scrollTo(0, 0);
    } catch (error) {
      $('claim-error').textContent = error.message;
      $('claim-error').hidden = false;
    }
  });
});

$('report').addEventListener('submit', (event) => {
  event.preventDefault();
  submit(event.target, async () => {
    try {
      await call(`${base}/report`, Object.fromEntries(new FormData(event.target)));
      event.target.reset();
      $('report-result').textContent = 'Thank you. The regulator can now see your report.';
    } catch (error) {
      $('report-result').textContent = error.message;
    }
  });
});

call(base).then(show, (error) => show({
  canClaim: false,
  verdict: error.status === 404
    ? { level: 'danger', title: 'Not on the register', detail: 'No producer has registered this bottle. The label is fake or damaged.' }
    : { level: 'warn', title: 'Could not check', detail: error.message || 'Check your connection and try again.' },
}));
