// Run on your own computer, not on the server: node ops/make-backup-key.mjs
import fs from 'node:fs';
import { createRequire } from 'node:module';

const { generateX25519Identity, identityToRecipient } = await import(createRequire(new URL('../server/package.json', import.meta.url)).resolve('age-encryption'));
const file = 'trace-backup-key.txt';
const identity = await generateX25519Identity();
// Refuses to replace a key: backups made for the old one would become unreadable.
fs.writeFileSync(file, `${identity}\n`, { mode: 0o600, flag: 'wx' });
console.log(`Saved the private key in ${file}. Put it in your password manager, keep an offline copy, then delete the file.
Without it, no backup can be opened.

This is the public half. It is safe to share, and goes on the server as BACKUP_RECIPIENT:
${await identityToRecipient(identity)}`);
