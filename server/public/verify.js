'use strict';

const $ = (id) => document.getElementById(id);
// The batch and number, with the workspace before them on newer labels.
const base = `/api/check/${location.pathname.split('/').slice(2).join('/')}`;

// REVIEW: the Swahili was not written by a native speaker. Have one check it before real use.
const TEXT = {
  en: {
    pageTitle: 'Check this product', checking: 'Checking…', other: 'Kiswahili',
    code: 'Scratch code', codeHint: 'Only scratch after you have paid. The code works once.', checkCode: 'Check code',
    wrong: 'Something wrong?', where: 'Where did you find it?', whereHint: 'Shop name and town',
    what: 'What looked wrong? (optional)', report: 'Send a report', thanks: 'Thank you. The company behind this product can now see your report.',
    product: 'Product', size: 'Size', alcohol: 'alcohol', madeBy: 'Made by', madeOn: 'Made on', batch: 'Batch', bottle: 'bottle', number: 'number', yes: 'Yes', no: 'No', items: 'items',
    seller: 'Should be sold at', handovers: 'Confirmed handovers',
    unknownTitle: 'Not on the register', unknownDetail: 'No producer has registered this product. The label is fake or damaged.',
    failed: 'Could not check', offline: 'Check your connection and try again.',
  },
  sw: {
    pageTitle: 'Hakiki bidhaa hii', checking: 'Inahakiki…', other: 'English',
    code: 'Msimbo wa kukwangua', codeHint: 'Kwangua baada ya kulipa tu. Msimbo hufanya kazi mara moja.', checkCode: 'Hakiki msimbo',
    wrong: 'Kuna tatizo?', where: 'Uliipata wapi?', whereHint: 'Jina la duka na mji',
    what: 'Ni nini hakikuwa sawa? (si lazima)', report: 'Tuma ripoti', thanks: 'Asante. Kampuni inayohusika na bidhaa hii sasa inaweza kuona ripoti yako.',
    product: 'Bidhaa', size: 'Ujazo', alcohol: 'kileo', madeBy: 'Imetengenezwa na', madeOn: 'Tarehe ya kutengenezwa', batch: 'Kundi', bottle: 'chupa', number: 'namba', yes: 'Ndiyo', no: 'Hapana', items: 'vipande',
    seller: 'Inapaswa kuuzwa katika', handovers: 'Makabidhiano yaliyothibitishwa',
    unknownTitle: 'Haipo kwenye rejista', unknownDetail: 'Hakuna mtengenezaji aliyesajili bidhaa hii. Lebo ni bandia au imeharibika.',
    failed: 'Imeshindwa kuhakiki', offline: 'Angalia mtandao wako kisha ujaribu tena.',
  },
};

// Browsers can refuse storage, for example in private mode. The choice then lasts until the page closes.
function savedLanguage() {
  try {
    return localStorage.getItem('language');
  } catch (error) {
    console.warn('Could not read the saved language', error);
    return null;
  }
}
let lang = savedLanguage() || (navigator.language.startsWith('sw') ? 'sw' : 'en');
if (!TEXT[lang]) lang = 'en';
const t = (key) => TEXT[lang][key];
// A plain date parses as midnight UTC, so showing it in local time can print the day before.
const day = (date) => new Date(date).toLocaleDateString(`${lang}-KE`, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

async function call(url, body) {
  let res;
  let data;
  try {
    res = await fetch(url, body && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    data = await res.json();
  } catch (error) {
    console.error(error);
    throw { en: TEXT.en.offline, sw: TEXT.sw.offline };
  }
  if (!res.ok) throw { status: res.status, en: data.error, sw: data.sw || data.error };
  return data;
}

// Switching language redraws what is already here. Asking again would record another scan and turn "Genuine" into "already opened".
const shown = { verdict: null, facts: null, claimError: null, reportResult: null };

function render() {
  document.documentElement.lang = lang;
  document.title = t('pageTitle');
  for (const el of document.querySelectorAll('[data-t]')) el.textContent = t(el.dataset.t);
  for (const el of document.querySelectorAll('[data-t-placeholder]')) el.placeholder = t(el.dataset.tPlaceholder);
  $('language').textContent = t('other');
  $('language').lang = lang === 'en' ? 'sw' : 'en';

  const { verdict } = shown;
  const words = verdict && (lang === 'sw' ? verdict.sw : verdict);
  if (verdict) $('verdict').dataset.level = verdict.level;
  $('title').textContent = words ? words.title : t('checking');
  $('detail').textContent = words ? words.detail : '';
  $('claim-error').textContent = shown.claimError ? shown.claimError[lang] : '';
  $('claim-error').hidden = !shown.claimError;
  $('report-result').textContent = shown.reportResult ? shown.reportResult[lang] : '';
  if (shown.facts) renderFacts(shown.facts);
}

function renderFacts(result) {
  const facts = [
    [t('product'), result.product],
    [t('size'), result.packSize && `${result.packSize} ${{ GRAM: 'g', MILLILITRE: 'ml', ITEM: t('items') }[result.packUnit]}`],
    [t('size'), result.unitVolumeMl && `${result.unitVolumeMl} ml${result.abv ? `, ${result.abv / 100}% ${t('alcohol')}` : ''}`],
    [t('madeBy'), `${result.producer.name}, ${result.producer.county}`],
    [t('madeOn'), day(result.producedOn)],
    [t('batch'), `${result.batch} · ${t(result.unit === 'BOTTLE' ? 'bottle' : 'number')} ${result.serial}`],
    ...result.details.map((d) => [(lang === 'sw' && d.labelSw) || d.label,
      d.type === 'DATE' ? day(d.value) : d.type === 'YES_NO' ? t(d.value ? 'yes' : 'no') : String(d.value)]),
    [t('seller'), result.seller && `${result.seller.name}, ${result.seller.county}`],
    [t('handovers'), String(result.journey.filter((s) => s.action === 'RECEIVED').length)],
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

function show(result) {
  shown.verdict = result.verdict;
  if (result.product) shown.facts = result;
  $('claim').hidden = !result.canClaim;
  render();
}

$('language').addEventListener('click', () => {
  lang = lang === 'en' ? 'sw' : 'en';
  try {
    localStorage.setItem('language', lang);
  } catch (error) {
    console.warn('Could not save the language', error);
  }
  render();
});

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
  shown.claimError = null;
  render();
  submit(event.target, async () => {
    try {
      show(await call(`${base}/claim`, { code: $('code').value }));
      scrollTo(0, 0);
    } catch (error) {
      shown.claimError = error;
      render();
    }
  });
});

$('report').addEventListener('submit', (event) => {
  event.preventDefault();
  submit(event.target, async () => {
    try {
      await call(`${base}/report`, Object.fromEntries(new FormData(event.target)));
      event.target.reset();
      shown.reportResult = { en: TEXT.en.thanks, sw: TEXT.sw.thanks };
    } catch (error) {
      shown.reportResult = error;
    }
    render();
  });
});

const inBoth = (level, title, detail) => ({
  level, title: TEXT.en[title], detail: detail.en, sw: { title: TEXT.sw[title], detail: detail.sw },
});
render();
call(base).then(show, (error) => show({
  canClaim: false,
  verdict: error.status === 404
    ? inBoth('danger', 'unknownTitle', { en: TEXT.en.unknownDetail, sw: TEXT.sw.unknownDetail })
    : inBoth('warn', 'failed', error),
}));
