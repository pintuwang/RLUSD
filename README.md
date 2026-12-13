# RLUSD
RLUSD supply tracker: total supply, where RLUSD lives (XRPL vs Ethereum vs other chains) and where it moves (daily transfer volume per chain).

Dashboard: `index.html` (GitHub Pages).

## Files
| File | What it is | Written by |
|---|---|---|
| `data.json` | Daily records, append-only. Original records: `{date, supply}` (CoinGecko). From the first live run, also `total, xrpl, ethereum, other, other_chains, xrpl_share_pct, source: "live"`, a DefiLlama cross-check and an optional `check_warning`. | `fetch-supply.js` (daily 00:00 UTC) |
| `data.backup.json` | Snapshot of `data.json` before the chain-split change. Never edit. | one-off |
| `backfill.json` | Daily per-chain supply from DefiLlama (`source: "defillama_backfill"`), from 2024-08-23, plus the overlap comparison with `data.json`. | `backfill-chains.js` (manual) |
| `volume.json` | Daily transfer volume per chain, keyed by UTC date. | `fetch-volume.js` (daily 00:30 UTC) |
| `status-supply.json`, `status-volume.json` | Last success/error per data source (dashboard footnote). | the fetch scripts |
| `config.js` | Addresses and endpoints, with the doc pages they were verified against. | — |

## Data rules
- `data.json` is append-only: records are never removed, reordered or capped. An original record's `date`/`supply` are never changed; chain fields may only be added.
- `verify-integrity.js` checks every record in `data.backup.json` is still there unchanged; both workflows run it before committing.
- A failed source writes `null` and the run stays green.

## Run locally
Node 20+, no npm dependencies.
```
node fetch-supply.js          # live supply per chain
node fetch-volume.js [date]   # volume for yesterday (or a given UTC date)
node backfill-chains.js       # rebuild backfill.json from DefiLlama
node verify-integrity.js      # Rule 0 check
```
Optional secrets (GitHub → Settings → Secrets and variables → Actions): `COINGECKO_API_KEY`, `ETHERSCAN_API_KEY`.
