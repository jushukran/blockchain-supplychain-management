# Trace

Supply chain tracking on Hyperledger Fabric, built for Kenya. It starts with counterfeit alcohol and tracks
farm produce with the same contract.

Inspired by [IBM's blockchainbean](https://github.com/IBM-Labs/blockchainbean), which no longer runs because
Hyperledger Composer was retired. No code is shared with it.

## What it does

- **Producers** record batches and what they were made from. Bottles get a QR code and a hidden scratch code.
- **Label printers** open each label file with their own key at `/printer`. The producer's office can't read it.
- **The bottling line** scans each filled bottle. Until then its label is dead, so stolen labels are worthless.
- **Traders** hand stock over. A transfer counts only when the receiver confirms it.
- **Buyers** scan the QR to see what the bottle should be and who should be selling it, then scratch and
  enter the code. It says "Genuine" once, ever.
- **The regulator** licenses and suspends businesses, recalls batches, and sees reused codes and reports.

[docs/RECOMMENDATIONS.md](docs/RECOMMENDATIONS.md) covers what this does and doesn't protect against, other
blockchains, and what to build next.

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

Each user's access token is in `network/wallet/<name>/identity.json`. Try `TWIGA-DISTILLERS`, `MAMA-ATIENO`
(a shop), `kra-officer`, and `line-TWIGA-DISTILLERS` (the bottling line).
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

## Layout

| Folder | Contents |
|---|---|
| `contract/` | The Fabric contract. All rules live here, not in the server |
| `server/` | API, label codes, buyer page (`/v/<batch>/<bottle>`) and trade console |
| `network/` | Scripts for a local two-organisation network |

## Not ready for real use

This is a working prototype. The server holds every demo user's keys, sign-in is a plain token, there is one
orderer, and nothing has had an outside security review.
