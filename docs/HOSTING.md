# Running Trace on a server

One Ubuntu 24.04 server with 4 GB of memory runs everything. Caddy handles HTTPS, and only it and SSH can be reached from
outside. `ops/test/rehearse.sh` goes through all of this on a throwaway machine, and GitHub runs it on every push.

## Before you start

1. **Server.** Rent it with Ubuntu 24.04 and add your SSH key. Check that you can sign in with the key.
2. **Web address.** Add an `A` record for it that points at the server's IP address. Printed labels carry this address for
   good, so turn on auto-renew for the domain.
3. **Backup key.** On your own computer, run `node ops/make-backup-key.mjs`. Put the private key in your password manager and
   keep an offline copy. **Without it, no backup can be opened.** Only the public half goes on the server.
4. **Backblaze B2.** Make a private bucket with Object Lock on and a default retention of 30 days. Add a lifecycle rule that
   removes files after 35 days. Make an application key for that bucket only, with write access only.
5. **healthchecks.io.** Make one check that expects a ping every 5 minutes, with 15 minutes of grace, and choose who it alerts.

## Install

```bash
git clone https://github.com/jushukran/blockchain-supplychain-management trace-install
```

```bash
sudo trace-install/ops/install.sh --site trace.example.com --repo https://github.com/jushukran/blockchain-supplychain-management --commit <full commit id>
```

Then fill in `/etc/trace/backup.env` on the server (`sudo nano /etc/trace/backup.env`) and make the first backup:

```bash
sudo /opt/trace/ops/backup.sh full
```

Make the platform administrator. This prints a link that works once:

```bash
cd /opt/trace/server && sudo -u trace env HOME=/tmp PUBLIC_URL=https://trace.example.com node scripts/account.js platform <username> <full name>
```

Open the link, choose a password, and scan the QR code with an authenticator app. Keep the recovery codes away from the phone.
The platform administrator and every workspace owner need this second step. Everyone else can turn it on under
**Password and code**.

Don't run `seed.js` on a real server: it loads demo businesses and passwords.

## Day to day

| Task | Command |
|---|---|
| Move to a newer commit of `main` | `sudo /opt/trace/ops/deploy.sh <full commit id>` |
| See what the server is saying | `sudo journalctl -u trace -n 100` |
| Ask what is wrong | `sudo /opt/trace/ops/health.sh` |
| Compare the ledger with every daily fingerprint | `cd /opt/trace && sudo -u trace env HOME=/tmp node ops/check-ledger.js` |

Backups run by themselves: sign-ins, label codes and certificates every hour, and everything at 01:40 Nairobi time. The nightly
one stops Trace for about half a minute, so that the ledger is copied whole. A deploy puts the old server code back if the new
one doesn't start. It can't undo a contract, so test contract changes first.
Going back to a version from before the second step also goes back to passwords alone, until you deploy again.

### Someone lost their phone

A recovery code signs them in, and **Password and code** then moves the second step to a new phone. With no recovery codes left,
whoever manages their sign-in presses **Reset code**. When nobody else can, as for the platform administrator or a workspace's
only owner, use the server:

```bash
cd /opt/trace/server && sudo -u trace env HOME=/tmp node scripts/account.js reset-code <username>
```

After a reset, whoever has the password can sign in, or set up a new phone where a code is required. So make sure it is really
them asking. If someone else may know the password, send a new link as well: `account.js reset <username>`. A new link alone
never skips the code.

### The key to the second steps

`/opt/trace/network/wallet/signin-key` is made the first time Trace starts. It locks the second steps in the database, so a copied
database alone doesn't reveal them. Every backup holds both, and `restore.sh` takes both from the same one. If the key is missing
or doesn't match, Trace doesn't start and says so. Put back the key from the same backup as the database.

## Restore

Do this on a **new** server. Try it once before the first customer, and after any large change.

1. Download the newest `trace-full-…` file from Backblaze, and the newest `trace-hourly-…` if it was made later the same day.
2. Run `install.sh` as above, with `--for-restore` at the end.
3. Copy the backups and your private key to the server, then:

```bash
sudo /opt/trace/ops/restore.sh trace-full-….age trace-backup-key.txt trace-hourly-….age
```

It ends by comparing the ledger with every daily fingerprint. Then delete the key from the server, fill in
`/etc/trace/backup.env`, and move the web address.

Ledger records made after the last nightly backup are lost. If a daily fingerprint was made after that backup, the check
reports that the ledger is shorter than it was, which is true.

## What this doesn't protect against

- **The server itself being taken over.** It holds every customer's signing key and the key to the second steps, and the nodes control Docker.
- **The server failing.** There is no spare. Restoring takes a new server and about an hour.
- **Certificates running out.** They last two years. The alarm starts 60 days before, but renewing them is not built yet.
