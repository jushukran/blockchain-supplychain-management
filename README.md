# Trace

Supply chain tracking on Hyperledger Fabric. It began with counterfeit alcohol in Kenya, and templates now let it
track any product.

Inspired by [IBM's blockchainbean](https://github.com/IBM-Labs/blockchainbean), which no longer runs because
Hyperledger Composer was retired. No code is shared with it.

![System architecture](server/public/art/architecture.svg)

## What it does

- **Producers** record batches and what they were made from. Bottles get a QR code, a 10-digit bottle number and a hidden
  18-digit scratch code.
- **Label printers** open each label file with their own key at `/printer`. The producer's office can't read it.
- **The bottling line** scans each filled bottle. Until then its label is dead, so stolen labels are worthless.
- **Places and processing steps** record what was done to a batch, where and when, for any product. A batch's journey shows
  on a map with a timeline, back through its ingredients.
- **Traders** hand stock over. A transfer counts only when the receiver confirms it.
- **Buyers** scan the QR to see what the bottle should be and who should be selling it, then scratch and
  enter the code. It says "Genuine" once, ever. The page is in English and Swahili (Swahili not yet reviewed by a
  native speaker).
- **Buyers without a smartphone** do the same check by SMS or USSD, with the bottle number in place of the QR.
- **The workspace owner** adds and suspends businesses, recalls batches, and sees reused codes and reports.

[docs/RECOMMENDATIONS.md](docs/RECOMMENDATIONS.md) covers what this does and doesn't protect against, other
blockchains, and what to build next.

## Workspaces

Each customer gets a workspace: a lead company's supply network, with its own businesses, templates, batches and alerts.
Two workspaces can use the same ids without meeting. The workspace is written in each ledger certificate, and the contract
puts it in the key of every record, so a mistake in the server can't reach across.

| Who | Can do |
|---|---|
| Platform administrator | Opens, suspends and restores workspaces. Has no screen that looks inside one |
| Workspace owner | Adds businesses and overseers, sets templates, recalls batches. Sees everything in the workspace |
| Overseer | Sees what the owner sees, and changes nothing. For a regulator or auditor |
| Business | Sees batches it made or held, and what went into them |

Opening a workspace or adding a business also makes its certificates and a one-time link for its first administrator.
Suspending a workspace stops its sign-ins, while buyers can still check its products.

Records from before workspaces are the original workspace, which has no id. New label links are
`/v/<workspace>/<batch>/<number>`; the original workspace's stay `/v/<batch>/<number>`.

**Limits.** All workspaces share one ledger, and whoever runs the nodes can read all of it. One person belongs to one
workspace.

## See the blockchain

Sign in and open **Blockchain**. It shows the real blocks from a node, newest on the right, and recomputes every hash to
check that each block matches its neighbours. Used scratch codes and other contents are never shown, and only a
workspace's owner and overseers see which record an entry is about. Entries from other workspaces are shown as just that. `/architecture` explains the system and needs no sign-in.

## Product templates

A template holds the rules for one kind of product: who may make it, its units, the details each batch must give, which of
those buyers see, the steps required before it is sent out, and whether amounts are checked against ingredients. The workspace owner
manages them under **Templates**, with no change to the contract. Coffee, packaged food, medicine and clothing come ready-made
in `server/public/presets.json`. They are starting points, not statements of any law.

Saving makes a new version. Each batch keeps the version it was made under. Alcohol and farm produce are built in.

"Bottles" and "packs" are numbered: each has its own label, scratch code and buyer check. "Items" are only counted.

## Places and location

A business adds its farms, plants, stores and shops under **Places**, then picks where it is working. That place goes on
every batch, step and handover recorded there. It can also have the device's location compared with the place: the
result ("phone was there" or "elsewhere") is recorded and the device's position is not kept. A phone's location can be
faked, so treat it as a hint.

The ledger holds a place's type, area and a salted fingerprint. Its name and exact pin stay in the server's database,
shown only to the business, the workspace owner and overseers; others see a point rounded to about 11 km. Location needs HTTPS outside localhost.
Country outlines come from Natural Earth and are served locally, so no map company sees what is looked up.

After seeding, trace `DEMO-COFFEE` for an example.

## Run it

You need Docker, `jq`, and Node 24 (`nvm use`).

```bash
./network/setup.sh                      # once: downloads Fabric 2.5.17
(cd contract && npm install)
(cd server && npm install)
./network/net.sh up                     # about a minute the first time
(cd server && node scripts/seed.js)     # fictional demo businesses
(cd server && npm start)                # http://localhost:8095
```

Demo usernames and passwords are in `network/wallet/demo-logins.txt`. Try `twiga-distillers`, `mama-atieno`
(a shop), `kra-officer` (the workspace owner), `line-twiga-distillers` (the bottling line), `overseer`, and `platform`.
`savanna-owner` runs a second workspace, which has its own `DEMO-CHERRY`.
The demo print shop's key file and passphrase are in `network/wallet/CHAPA-PRINTERS/`.

`net.sh stop` pauses the network and keeps the ledger. `net.sh deploy` upgrades the contract.
`net.sh reset --delete-ledger` wipes this project's network only. Never run the sample's own `network.sh down`:
the stock version deletes every Fabric network on the machine, so `setup.sh` disables it in our copy.

## Test it

```bash
(cd contract && npm test)               # contract rules, in memory
(cd server && npm test)                 # API and buyer verdicts, in memory
(cd server && node scripts/e2e.js)      # everything on the running Fabric network
```

GitHub runs these on every push, and also installs Trace on a new Linux machine, backs it up, deletes it and restores it.

To run Trace on a real server, see [docs/HOSTING.md](docs/HOSTING.md).

## Sign-ins

Each person has their own username and password, tied to one business's ledger certificate. An administrator invites
people with a link that works once, for 3 days. A business manages its own staff; the workspace owner manages its own staff,
overseers, and each business's administrators. The ledger records the business, and the server records which person acted.

The platform administrator and workspace owners also need a code from an authenticator app, and set it up the first time they
sign in. That includes the demo's `platform`, `kra-officer` and `savanna-owner`. For everyone else it is optional. Ten recovery
codes cover a lost phone, and whoever manages a sign-in can reset its code.

The platform administrator, or anyone who is locked out, gets a link from the server's command line:

```bash
(cd server && node scripts/account.js platform <username> <full name>)
(cd server && node scripts/account.js reset <username>)        # a new password; the code stays
(cd server && node scripts/account.js reset-code <username>)   # a lost phone; the password stays
```

Sessions end after 2 idle hours, or 12 hours in all. For real use, serve it over HTTPS with an `https://` `PUBLIC_URL`:
that also makes the session cookie HTTPS-only.

Behind a proxy, set `TRUST_PROXY_HOPS` to the number of proxies. Otherwise everyone shares one limit on sign-in tries.

## Daily fingerprint

With `ANCHOR=on`, the server makes a fingerprint of the whole ledger once a day (Nairobi time) and has it recorded in Bitcoin
through [OpenTimestamps](https://opentimestamps.org), a free service that needs no account or key. Only the fingerprint is
sent. Before each one, the server reads the ledger again and compares it with every earlier fingerprint. If one doesn't
match, it stops publishing and warns on `/proof` and on the platform administrator's page.

`/proof` lists every fingerprint, with no sign-in. An owner or overseer can download the proof of a batch from **Trace**.
Anyone holding that file can check it on their own computer, with no packages and without asking this server:

```bash
node scripts/check-proof.js trace-proof-DEMO-COFFEE.json
```

It proves the entries haven't changed since that day, not that they were true when typed in. Customers should keep the proofs
they download: an old copy is what exposes an operator who kept a second version. Buyers' claims are left out because those
entries hold scratch codes. Back up `server/data/trace.db`: the timestamp files in it can't be made again.

## SMS and USSD

Off until `GATEWAY_SECRET` is set. To try it on this machine, with no account and no real messages, start the
server and the simulator in two terminals. Both need the same secret:

```bash
export GATEWAY_SECRET=local-only-secret-local-only-secret
(cd server && AT_USERNAME=sandbox AT_API_KEY=none AT_SMS_URL=http://127.0.0.1:8099 npm start)
```

```bash
export GATEWAY_SECRET=local-only-secret-local-only-secret
(cd server && node scripts/phoneSim.js)
```

A text is the bottle number, then the scratch code. Start it with `SW` for Swahili.

| Setting | Meaning |
|---|---|
| `GATEWAY_SECRET` | Long random value (`openssl rand -hex 24`). Callback addresses are `/gateway/<secret>/sms` and `/gateway/<secret>/ussd` |
| `AT_USERNAME`, `AT_API_KEY`, `AT_SENDER` | Africa's Talking account, and the short code replies come from (optional) |
| `AT_SMS_URL` | Replaces the messaging address, for the simulator |
| `GATEWAY_IPS` | Optional list of addresses allowed to call, separated by commas. Behind a proxy it needs `TRUST_PROXY_HOPS` |

Before going live, check the callback field names and any signing against Africa's Talking's current docs: they
could not be read when this was written. Use HTTPS and keep callback addresses out of proxy logs, because the
address holds the secret.

## Layout

| Folder | Contents |
|---|---|
| `contract/` | The Fabric contract. All rules live here, not in the server |
| `server/` | API, label codes, SMS and USSD checks, buyer page and trade console |
| `network/` | Scripts for a local two-organisation network |

## Not ready for real use

This is a working prototype. The server holds every business's ledger keys, there is one orderer, and nothing has had an outside security review.
