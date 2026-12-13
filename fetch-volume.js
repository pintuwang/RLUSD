// Daily RLUSD transfer volume per chain for one complete UTC day
// (default: yesterday). Usage: node fetch-volume.js [YYYY-MM-DD]
//
// XRPL method: account_tx on the RLUSD issuer returns every transaction that
// touches an RLUSD trust line (rippled indexes both sides of a trust line).
// For each successful transaction we take the RLUSD balance change of every
// holder (from RippleState metadata). Volume = min(sum of increases, sum of
// decreases): the amount that moved holder→holder. A pure mint (issuer→holder)
// has no decrease and a pure burn no increase, so both count as 0. This covers
// Payments, DEX offer fills, AMM swaps and checks, which matches what ERC-20
// Transfer events capture on Ethereum.
// xrpl_payment_volume also records Payment-only volume (delivered_amount,
// excluding issuer-side mint/burn and self-payments) for comparison.
//
// Ethereum method: sum of Transfer(from,to,value) events from the RLUSD
// contract via eth_getLogs in block chunks, excluding mints (from = 0x0) and
// burns (to = 0x0). Multi-hop DEX swaps emit several Transfers per trade, as
// XRPL rippling paths produce several balance changes.
//
// Writes volume.json keyed by UTC date. A failed source writes null and the
// run still exits 0.
const fs = require('fs');
const { XRPL, ETHEREUM } = require('./config');
const { fetchJson, xrplCall, ethCall, updateStatus, sleep } = require('./lib/net');

const STATUS = 'status-volume.json';
const RIPPLE_EPOCH = 946684800;
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const ZERO_TOPIC = '0x' + '0'.repeat(64);

function dayBounds(dateStr) {
    const start = Date.parse(dateStr + 'T00:00:00Z') / 1000;
    return { start, end: start + 86400 };
}

// ---------- XRPL ----------
async function ledgerCloseTime(ep, index) {
    const r = await xrplCall(ep, 'ledger', { ledger_index: index });
    return Number(r.ledger.close_time) + RIPPLE_EPOCH;
}

// Smallest validated ledger index whose close time >= ts.
async function firstLedgerAtOrAfter(ep, ts, lo, hi) {
    while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (await ledgerCloseTime(ep, mid) >= ts) hi = mid; else lo = mid + 1;
    }
    return lo;
}

function holderDelta(node) {
    const n = node.ModifiedNode || node.CreatedNode || node.DeletedNode;
    if (!n || n.LedgerEntryType !== 'RippleState') return null;
    const f = n.FinalFields || n.NewFields || {};
    const hi = f.HighLimit || {}, lo = f.LowLimit || {};
    const bal = f.Balance || {};
    if (bal.currency !== XRPL.currencyHex) return null;
    let sign;
    if (hi.issuer === XRPL.issuer) sign = 1;        // holder is the low side
    else if (lo.issuer === XRPL.issuer) sign = -1;  // holder is the high side
    else return null;                               // not an issuer trust line
    const final = node.DeletedNode && !n.FinalFields ? 0 : Number(bal.value || 0);
    let prev;
    if (node.CreatedNode) prev = 0;
    else if (n.PreviousFields && n.PreviousFields.Balance) prev = Number(n.PreviousFields.Balance.value);
    else return 0;                                  // balance unchanged
    return sign * (final - prev);
}

async function xrplVolume(dateStr) {
    const { start, end } = dayBounds(dateStr);
    const errors = [];
    for (const ep of XRPL.endpoints) {
        try {
            const cur = await xrplCall(ep, 'ledger', { ledger_index: 'validated' });
            const latest = Number(cur.ledger_index || cur.ledger.ledger_index);
            const latestTs = Number(cur.ledger.close_time) + RIPPLE_EPOCH;
            if (latestTs < end) throw new Error(`day ${dateStr} not complete yet on ${ep}`);
            const back = Math.ceil((latestTs - start) / 3) + 5000; // ledgers close every ~3.5-4 s
            const lo = Math.max(1, latest - back);
            const first = await firstLedgerAtOrAfter(ep, start, lo, latest);
            const last = (await firstLedgerAtOrAfter(ep, end, first, latest)) - 1;
            console.log(`XRPL ${dateStr}: ledgers ${first}–${last} via ${ep}`);

            let marker, pages = 0, txs = 0, moveTxs = 0, volume = 0, payVol = 0, payCount = 0;
            const seen = new Set();
            const t0 = Date.now();
            do {
                const r = await xrplCall(ep, 'account_tx', {
                    account: XRPL.issuer, ledger_index_min: first, ledger_index_max: last,
                    limit: 400, forward: true, ...(marker ? { marker } : {}),
                });
                pages++;
                for (const t of r.transactions || []) {
                    const tx = t.tx || t.tx_json || {};
                    const hash = tx.hash || t.hash;
                    if (seen.has(hash)) continue;
                    seen.add(hash);
                    txs++;
                    const meta = t.meta || {};
                    if (meta.TransactionResult !== 'tesSUCCESS') continue;
                    let inc = 0, dec = 0;
                    for (const node of meta.AffectedNodes || []) {
                        const d = holderDelta(node);
                        if (d > 0) inc += d; else if (d < 0) dec -= d;
                    }
                    const moved = Math.min(inc, dec);
                    if (moved > 0) { moveTxs++; volume += moved; }
                    if (tx.TransactionType === 'Payment') {
                        const da = meta.delivered_amount;
                        if (da && typeof da === 'object' && da.currency === XRPL.currencyHex && da.issuer === XRPL.issuer
                            && tx.Account !== XRPL.issuer && tx.Destination !== XRPL.issuer && tx.Account !== tx.Destination) {
                            payVol += Number(da.value); payCount++;
                        }
                    }
                }
                marker = r.marker;
                if (pages % 25 === 0) console.log(`  … ${pages} pages, ${txs} txs, ${Math.round((Date.now() - t0) / 1000)} s`);
            } while (marker);
            console.log(`  done: ${pages} pages, ${txs} txs in ${Math.round((Date.now() - t0) / 1000)} s`);
            return {
                xrpl_volume: Math.round(volume),
                xrpl_tx_count: moveTxs,
                xrpl_payment_volume: Math.round(payVol),
                xrpl_payment_count: payCount,
                xrpl_issuer_txs_scanned: txs,
                xrpl_ledgers: [first, last],
                endpoint: ep,
            };
        } catch (e) {
            errors.push(`${ep}: ${e.message}`);
            console.error(`✗ XRPL volume via ${ep}: ${e.message}`);
        }
    }
    throw new Error(errors.join(' | '));
}

// ---------- Ethereum ----------
async function blockTs(rpc, n) {
    const b = await ethCall(rpc, 'eth_getBlockByNumber', ['0x' + n.toString(16), false]);
    return parseInt(b.timestamp, 16);
}

async function firstBlockAtOrAfter(rpc, ts, lo, hi) {
    while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (await blockTs(rpc, mid) >= ts) hi = mid; else lo = mid + 1;
    }
    return lo;
}

// Public RPC quirks seen 2026-12-13:
//  - publicnode serves eth_getLogs only for recent blocks ("Archive requests
//    require a personal token"), so a past day fails there → next RPC.
//  - drpc's free plan allows 100-block ranges and rate-limits bursts (HTTP 429).
const isRateLimit = e => /HTTP 429|rate limit|too many requests/i.test(e.message);
const isRangeError = e => !isRateLimit(e) && /range|too many|exceed|blocks/i.test(e.message);

async function ethLogsRpc(rpc, from, to) {
    const logs = [];
    let chunk = 2000, rateHits = 0;
    for (let b = from; b <= to;) {
        const e = Math.min(b + chunk - 1, to);
        try {
            const r = await ethCall(rpc, 'eth_getLogs', [{
                address: ETHEREUM.contract, topics: [TRANSFER_TOPIC],
                fromBlock: '0x' + b.toString(16), toBlock: '0x' + e.toString(16),
            }]);
            logs.push(...r);
            b = e + 1;
            rateHits = 0;
            if (chunk <= 100) await sleep(600); // pace small-range (free-tier) RPCs
        } catch (err) {
            if (isRateLimit(err) && rateHits < 8) {
                await sleep(Math.min(30000, 2000 * 2 ** rateHits++));
                continue;
            }
            if (chunk > 10 && isRangeError(err)) {
                const m = /over (\d+) blocks|(\d+) block range|range.*?(\d{2,})/i.exec(err.message);
                const limit = m ? Number(m[1] || m[2] || m[3]) : 0;
                chunk = limit && limit < chunk ? limit : Math.max(10, Math.floor(chunk / 4));
                continue;
            }
            throw err;
        }
    }
    return logs;
}

async function ethLogsEtherscan(key, from, to) {
    const logs = [];
    for (let page = 1; ; page++) {
        const u = `${ETHEREUM.etherscanApi}?chainid=1&module=logs&action=getLogs&address=${ETHEREUM.contract}`
            + `&topic0=${TRANSFER_TOPIC}&fromBlock=${from}&toBlock=${to}&page=${page}&offset=1000&apikey=${key}`;
        const j = await fetchJson(u);
        if (j.status !== '1') {
            if (/no records/i.test(j.message || '')) break;
            throw new Error(`Etherscan: ${j.message} ${typeof j.result === 'string' ? j.result : ''}`);
        }
        logs.push(...j.result);
        if (j.result.length < 1000) break;
        await sleep(250);
    }
    return logs;
}

function sumTransfers(logs) {
    let volume = 0n, count = 0;
    const seen = new Set();
    for (const l of logs) {
        const id = `${l.transactionHash}:${parseInt(l.logIndex, 16) || l.logIndex}`;
        if (seen.has(id)) continue;
        seen.add(id);
        if (l.topics[1] === ZERO_TOPIC || l.topics[2] === ZERO_TOPIC) continue; // mint / burn
        volume += BigInt(l.data);
        count++;
    }
    const scale = 10n ** BigInt(ETHEREUM.decimals);
    return { volume: Math.round(Number(volume / scale) + Number(volume % scale) / Number(scale)), count };
}

async function ethVolume(dateStr) {
    const { start, end } = dayBounds(dateStr);
    const errors = [];
    let range = null;
    for (const rpc of ETHEREUM.rpcs) {
        try {
            if (!range) {
                const latest = parseInt(await ethCall(rpc, 'eth_blockNumber', []), 16);
                const latestTs = await blockTs(rpc, latest);
                if (latestTs < end) throw new Error(`day ${dateStr} not complete yet`);
                const lo = Math.max(0, latest - Math.ceil((latestTs - start) / 12) - 2000); // 12 s slots
                const first = await firstBlockAtOrAfter(rpc, start, lo, latest);
                const last = (await firstBlockAtOrAfter(rpc, end, first, latest)) - 1;
                range = [first, last];
                console.log(`ETH ${dateStr}: blocks ${first}–${last} via ${rpc}`);
            }
            const s = sumTransfers(await ethLogsRpc(rpc, range[0], range[1]));
            return { eth_volume: s.volume, eth_transfer_count: s.count, eth_blocks: range, endpoint: rpc };
        } catch (e) {
            errors.push(`${rpc}: ${e.message}`);
            console.error(`✗ ETH volume via ${rpc}: ${e.message}`);
        }
    }
    const key = process.env.ETHERSCAN_API_KEY;
    if (key && range) {
        try {
            const s = sumTransfers(await ethLogsEtherscan(key, range[0], range[1]));
            return { eth_volume: s.volume, eth_transfer_count: s.count, eth_blocks: range, endpoint: 'etherscan' };
        } catch (e) { errors.push(`etherscan: ${e.message}`); }
    }
    throw new Error(errors.join(' | '));
}

// ---------- supply lookup for velocity ----------
function chainSupply(dateStr) {
    const pick = r => r && r.xrpl != null && r.ethereum != null ? { xrpl: r.xrpl, ethereum: r.ethereum, from: r.source } : null;
    try {
        const data = JSON.parse(fs.readFileSync('data.json'));
        const hit = pick(data.find(r => r.date === dateStr));
        if (hit) return hit;
    } catch {}
    try {
        const b = JSON.parse(fs.readFileSync('backfill.json'));
        return pick(b.points.find(p => p.date === dateStr));
    } catch {}
    return null;
}

async function main() {
    const arg = process.argv[2];
    const date = arg || new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`bad date ${date}`);

    let x = null, e = null;
    const errors = {};
    // VOLUME_ONLY=eth or =xrpl reruns one chain; the other keeps its stored value.
    const only = process.env.VOLUME_ONLY;
    if (only !== 'eth') try { x = await xrplVolume(date); updateStatus(STATUS, 'xrpl_volume', true, { endpoint: x.endpoint, date }); }
    catch (err) { errors.xrpl = err.message.slice(0, 300); updateStatus(STATUS, 'xrpl_volume', false, { error: err.message }); }
    if (only !== 'xrpl') try { e = await ethVolume(date); updateStatus(STATUS, 'eth_volume', true, { endpoint: e.endpoint, date }); }
    catch (err) { errors.eth = err.message.slice(0, 300); updateStatus(STATUS, 'eth_volume', false, { error: err.message }); }

    const sup = chainSupply(date);
    const xv = x ? x.xrpl_volume : null;
    const ev = e ? e.eth_volume : null;
    const entry = {
        xrpl_volume: xv,
        eth_volume: ev,
        xrpl_volume_share_pct: xv != null && ev != null && xv + ev > 0 ? +(100 * xv / (xv + ev)).toFixed(3) : null,
        xrpl_velocity: xv != null && sup && sup.xrpl ? +(xv / sup.xrpl).toFixed(5) : null,
        eth_velocity: ev != null && sup && sup.ethereum ? +(ev / sup.ethereum).toFixed(5) : null,
        velocity_supply_source: sup ? sup.from : null,
        xrpl_tx_count: x ? x.xrpl_tx_count : null,
        xrpl_payment_volume: x ? x.xrpl_payment_volume : null,
        xrpl_payment_count: x ? x.xrpl_payment_count : null,
        xrpl_issuer_txs_scanned: x ? x.xrpl_issuer_txs_scanned : null,
        xrpl_ledgers: x ? x.xrpl_ledgers : null,
        eth_transfer_count: e ? e.eth_transfer_count : null,
        eth_blocks: e ? e.eth_blocks : null,
        method: 'xrpl: holder-to-holder trust-line movement (mint/burn excluded); eth: Transfer events excluding 0x0',
        fetched_at: new Date().toISOString(),
    };

    let vol = {};
    if (fs.existsSync('volume.json')) vol = JSON.parse(fs.readFileSync('volume.json'));
    const prev = vol[date];
    if (prev) {
        // Never replace a good value with null on a rerun.
        for (const k of Object.keys(entry)) if (entry[k] == null && prev[k] != null) entry[k] = prev[k];
    }
    // Derived fields from the merged values.
    const X = entry.xrpl_volume, E = entry.eth_volume;
    entry.xrpl_volume_share_pct = X != null && E != null && X + E > 0 ? +(100 * X / (X + E)).toFixed(3) : null;
    entry.xrpl_velocity = X != null && sup && sup.xrpl ? +(X / sup.xrpl).toFixed(5) : null;
    entry.eth_velocity = E != null && sup && sup.ethereum ? +(E / sup.ethereum).toFixed(5) : null;
    // Errors: a chain's error stays only while its value is still missing.
    const merged = { ...((prev && prev.errors) || {}), ...errors };
    if (X != null) delete merged.xrpl;
    if (E != null) delete merged.eth;
    if (Object.keys(merged).length) entry.errors = merged;
    vol[date] = entry;
    const sorted = Object.fromEntries(Object.keys(vol).sort().map(k => [k, vol[k]]));
    fs.writeFileSync('volume.json', JSON.stringify(sorted, null, 2) + '\n');
    console.log(`✓ ${date}: XRPL ${entry.xrpl_volume?.toLocaleString()} | ETH ${entry.eth_volume?.toLocaleString()} | XRPL share ${entry.xrpl_volume_share_pct}% | velocity XRPL ${entry.xrpl_velocity} ETH ${entry.eth_velocity}`);
}

main().catch(err => {
    // Even unexpected errors keep the workflow green; status.json records them.
    console.error('Volume run failed:', err.message);
    updateStatus(STATUS, 'volume_run', false, { error: err.message });
});
