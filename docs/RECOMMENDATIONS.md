# Securing alcohol against counterfeits: recommendations

Written 27 December 2026. "Built" means it works in this repository today. Everything else is a proposal.

## The main point

A blockchain protects the record, not the bottle. It can prove that bottle 17 was made in Machakos and
delivered to a shop in Kisumu. It can't see whether the liquid was swapped or the label was photographed.
Each layer below closes one of those gaps. The most valuable money goes on the label and the seal.

KRA already runs excise stamps and the Soma Label checking app, so a second stamp is a hard sell. What
stamps don't show is where a bottle should be, whether it has already been opened, and which bottles share a
bad ingredient. **Offer this alongside the stamp, and record the stamp range on each batch.**

## How each kind of fraud is handled

| Fraud | What stops it | Status |
|---|---|---|
| Invented label | The batch and bottle number must be on the ledger | Built |
| Copied QR code | A scan never says "genuine"; only the hidden scratch code can, and only once | Built |
| Copied label with its scratch code | The second use is flagged to the buyer and the regulator | Built |
| Refilled genuine bottle | Its code is already used, **if** the panel is destroyed on opening | Built, needs the right seal |
| Diverted or stolen stock | The scan names the shop that should be selling it | Built |
| More bottles than the spirit allows | Pure alcohol out can't exceed pure alcohol in | Built, for declared spirit |
| Poisoned ingredient (methanol) | Recalling the spirit warns buyers of every bottle made from it | Built |
| Off-book production with no label | Only inspection, and buyers who expect a label | Not solvable in software |
| Stolen, spare or spoiled labels | A label is dead until the bottling line scans it on a filled bottle | Built |
| Office staff copying valid codes | The label file is locked to a licensed printer's key; the office never sees a code | Built |
| The print shop copying valid codes | The first use wins, so a fake can beat the real bottle. The named shop and reuse alerts help | Partly; see step 3 |

## Cryptography, cheapest first

1. **Merkle tree of scratch codes (built).** Each label has a random 18-digit code, about 60 bits. The
   batch puts one 32-byte root on the ledger, whether it has 10 bottles or 200,000. Checking a code reveals
   nothing about the others, and the server keeps only hashes, so a stolen database can't print labels.
2. **Activation on the bottling line (built).** Labels stay dead until a scanner sees them on a filled bottle,
   and finishing a run kills the rest for good. The office that prints labels can't activate them, and the line
   can't print or dispatch. **Limit:** it stops stolen labels, not copied codes. Step 3 covers those.
3. **Locked label files (built).** The server encrypts each file with `age`, a standard format, to the printer's
   public key. The regulator records that key on the ledger, so the office can't name itself as the printer. The
   file's fingerprint is on the ledger too, so a swapped file is refused. **Limit:** the server creates the codes
   and the print shop reads them, so both must be trusted. Printing on the bottling line removes the print shop.
4. **Signed QR codes (Ed25519).** The manufacturer signs the batch and bottle number inside the QR. Inspectors
   can reject invented labels with no signal. It does not stop copying, so it adds to the scratch code.
5. **NFC tags for premium spirits.** An NTAG 424 DNA chip produces a new signed message on every tap, so
   copying one message is useless. The TagTamper version also reports a broken seal. Plain tags list at
   roughly €0.50 to €0.90 each in small volumes; I found no public TagTamper price. That suits a
   KSh 3,000 whisky and not a KSh 250 spirit.
6. **Keys in hardware (HSM).** Today certificates are files on one server. Before real use, each organisation
   should hold its own keys, with the regulator's in an HSM.
7. **Clone detection.** One code scanned in Kisumu and Mombasa within an hour is a clone. The scan log exists;
   it needs a coarse location, asked for with consent.

I would not add zero-knowledge proofs or tokens. They solve problems this system doesn't have.

**The seal matters as much as the code.** Put the scratch panel across the cap, so that opening the bottle
destroys it. On the side of the bottle, a refiller just buys unscratched empties.

## Which blockchain

| Option | Good for | Problem here |
|---|---|---|
| **Hyperledger Fabric** (chosen) | Known, licensed members; no fee per transaction; private data between members | The heaviest to operate |
| Hyperledger Besu | Private Ethereum network, larger pool of Solidity developers | Weaker built-in privacy between competitors |
| Public Ethereum layer 2 (Polygon, Base) | Anyone can verify without trusting the members | Fees in crypto; trade volumes become public |
| Hedera | Cheap, ordered public log with little to run | Fees in crypto; run by its own council |
| Signed database with a transparency log | The simplest, if one body runs everything | That one body can refuse or hide entries |

**Recommendation: stay on Fabric, and publish one hash a day to a public chain.** Fabric suits licensed
businesses who don't fully trust each other. Its weakness is that outsiders must trust the members. A daily
Merkle root of the new blocks on a public chain fixes that: if the members ever rewrote history together,
anyone could prove it. It exposes no trade data. This is built, on Bitcoin through OpenTimestamps, which is free.

If only the regulator will ever run a node, use the signed database instead. A blockchain with one operator
adds cost and no trust.

## Nodes: who runs what

| Organisation | Node | Why |
|---|---|---|
| Regulator (KRA, or the Anti-Counterfeit Authority) | Peer and orderer | Licenses participants, sees alerts |
| Manufacturers' association | Peer and orderer | Small distillers join without running servers |
| Distributors' association | Peer and orderer | Independent witness to handovers |
| Standards or health body (KEBS) | Peer and orderer | Lab results and recalls |
| Farmers, shops, bars, buyers | None | They use a phone |

- **Endorsement:** require the regulator **and** at least one trade organisation on every write. The demo
  requires both of its two organisations.
- **Ordering:** the demo has a single orderer, which is a single point of failure. Fabric 2.5 with Raft
  survives crashes but not a dishonest orderer. With four organisations, move to Fabric 3's Byzantine
  fault-tolerant ordering, which tolerates one dishonest member out of four.
- **Storage:** keep facts and hashes on the ledger. Keep photos, lab reports and personal data outside, with
  their hash on the ledger.
- **Backups:** the label hashes and bottle numbers live only on the server. If they are lost, those bottles can't be
  checked. Each manufacturer should hold a copy.

## Order of work

1. **Pilot terms.** One distiller, one distributor and about ten shops, with KRA's view on running beside the
   stamp. This decides more than any code.
2. **Cap seals, and printing on the bottling line.** The largest remaining holes.
3. **SMS and USSD checks, and Swahili (built, tested only against a simulator).** Many buyers of the riskiest
   cheap spirits have no smartphone. Still needed: a gateway account, a short code, and a native speaker's review.
4. **Real sign-in (built).** Each person has a password and an invite from their administrator. Still needed: a second
   factor, first for the regulator, and each organisation holding its own ledger keys.
5. **Field app (Expo).** Scan to receive, working offline and syncing later. Reuse the app starter's
   interface kit, but let the ledger decide roles and permissions.
6. **Checkpoints.** Lab tests and inspections that must pass before stock can move, an idea from SystemsTracker.
7. **Separate customer workspaces (built).** One operator still runs both nodes, so customers must trust it not to
   read their records.
8. **Daily public fingerprint (built).** A fingerprint of the ledger goes into Bitcoin each day through OpenTimestamps,
   and a batch's proof can be checked without this server. **Limit:** it shows changes, and doesn't prevent them.
9. **Four organisations running nodes.** Only this stops one operator reading, refusing or withholding records.

## Farm produce

The same contract already tracks it: batches in grams, mixing at a co-operative, a yield limit, and origin
back to the farm. Two differences matter:

- **Loose produce can't carry a scratch code.** Trust comes from weights that must add up, so the check that a
  mill can't sell more than it bought does the work labels do for alcohol.
- **Farmers are people.** Kenya's Data Protection Act gives them rights that a permanent ledger can't honour.
  Before enrolling real farmers, keep names off the ledger and store only an id. Today it stores a business
  name and county. Get legal advice on this.

## Sources

- [KRA: new generation of excise stamps and the Soma Label app](https://www.kra.go.ke/news-center/press-release/1540-kra-rolls-out-new-generation-of-excise-stamps-to-fight-counterfeits)
- [KRA destroys Sh218m of illicit goods: counterfeit, swapped and non-activated stamps](https://allafrica.com/stories/202607020535.html)
- [NXP NTAG 424 DNA and TagTamper](https://www.nxp.com/products/NTAG424DNA)
- NFC list prices: [29 mm](https://www.shopnfc.com/en/nfc-stickers/313-nfc-stickers-ntag424-dna-29mm.html), [22 mm](https://www.shopnfc.com/en/nfc-stickers/487-nfc-stickers-ntag424-dna-d22mm.html)
- [Fabric 3.0 Byzantine fault-tolerant ordering](https://www.lfdecentralizedtrust.org/announcements/version-3.0-of-hyperledger-fabric-an-lf-decentralized-trust-project-now-available)
- [Fabric with a public chain on top: Cardano and Blockforce](https://cardanofoundation.org/case-studies/blockforce)

The comparison of Besu, Hedera and layer 2 networks is from general knowledge, not a benchmark. Test costs
before committing.
