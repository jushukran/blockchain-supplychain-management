import QRCode from 'qrcode';
import { createKey, openLabels, unlockKey } from '../labelFile.mjs';

const $ = (id) => document.getElementById(id);
const bytes = async (input) => new Uint8Array(await input.files[0].arrayBuffer());

function save(name, data, type) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  Object.assign(document.createElement('a'), { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function handle(form, status, work) {
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = form.querySelector('button');
    button.disabled = true;
    status.className = '';
    status.textContent = 'Working…';
    try {
      status.textContent = await work(form.elements);
    } catch (error) {
      status.className = 'error';
      status.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
}

handle($('make-key'), $('key-status'), async ({ passphrase, repeat }) => {
  if (passphrase.value !== repeat.value) throw new Error('The passphrases are different');
  const { publicKey, keyFile } = await createKey(passphrase.value);
  save('printer-key.age', keyFile, 'application/octet-stream');
  $('make-key').reset();
  $('public-key').textContent = publicKey;
  $('public').hidden = false;
  return 'Key file saved. Keep a backup: without it, label files sent to you can\'t be opened.';
});

let opened = null;
handle($('open-file'), $('open-status'), async (fields) => {
  opened = null;
  $('result').hidden = true;
  const file = await bytes(fields.labels);
  // age doesn't say who made a file, so its fingerprint must match the one the maker put on the ledger.
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', file))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const res = await fetch(`/api/label-file/${hash}`);
  const batch = await res.json();
  if (!res.ok) throw new Error(batch.error);
  const identity = await unlockKey(await bytes(fields.key), fields.passphrase.value)
    .catch(() => { throw new Error('Wrong passphrase, or not your printer key file'); });
  const labels = await openLabels(file, identity)
    .catch(() => { throw new Error('This file was locked for a different printer'); });
  if (labels.rows.length !== batch.quantity) throw new Error(`The file has ${labels.rows.length} labels but the ledger says ${batch.quantity}`);
  fields.passphrase.value = '';
  opened = { ...labels, id: batch.id };
  $('batch').textContent = `${batch.quantity.toLocaleString('en-KE')} labels for ${batch.product}, batch ${batch.id}, made by ${batch.producer}`;
  $('sample').replaceChildren(...await Promise.all(labels.rows.slice(0, 4).map(async (row) => {
    const img = Object.assign(new Image(), { alt: `QR for bottle ${row.serial}` });
    img.src = `data:image/svg+xml,${encodeURIComponent(await QRCode.toString(row.url, { type: 'svg', margin: 1 }))}`;
    const caption = document.createElement('figcaption');
    const code = Object.assign(document.createElement('code'), { textContent: row.code });
    caption.append(`Bottle ${row.serial}`, document.createElement('br'));
    if (row.number) caption.append(`No. ${row.number}`, document.createElement('br'));
    caption.append(code);
    const figure = document.createElement('figure');
    figure.append(img, caption);
    return figure;
  })));
  $('result').hidden = false;
  return 'Matches the ledger. Safe to print.';
});

$('save-csv').addEventListener('click', () => save(`${opened.id}.labels.csv`, opened.csv, 'text/csv'));
