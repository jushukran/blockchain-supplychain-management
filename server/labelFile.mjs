// Shared by the server, which locks label files, and the printer page, which opens them.
// The format is standard age, so the age command-line tool can open the files too.
import { Decrypter, Encrypter, generateX25519Identity, identityToRecipient } from 'age-encryption';

const HEADER = 'serial,url,scratch_code';

export async function seal(rows, publicKey) {
  const encrypter = new Encrypter();
  encrypter.addRecipient(publicKey);
  return encrypter.encrypt([HEADER, ...rows.map((r) => `${r.serial},${r.url},${r.code}`)].join('\n'));
}

export async function createKey(passphrase) {
  const identity = await generateX25519Identity();
  const encrypter = new Encrypter();
  encrypter.setPassphrase(passphrase);
  return { publicKey: await identityToRecipient(identity), keyFile: await encrypter.encrypt(identity) };
}

export async function unlockKey(keyFile, passphrase) {
  const decrypter = new Decrypter();
  decrypter.addPassphrase(passphrase);
  return (await decrypter.decrypt(keyFile, 'text')).trim();
}

export async function openLabels(file, identity) {
  const decrypter = new Decrypter();
  decrypter.addIdentity(identity);
  const csv = await decrypter.decrypt(file, 'text');
  const [header, ...lines] = csv.split('\n');
  if (header !== HEADER) throw new Error('This is not a label file');
  const rows = lines.map((line) => {
    const [serial, url, code] = line.split(',');
    return { serial: Number(serial), url, code };
  });
  return { csv, rows };
}
