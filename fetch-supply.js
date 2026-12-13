// Daily RLUSD supply: total (CoinGecko, unchanged from before) plus live
// per-chain supply (XRPL gateway_balances, Ethereum totalSupply, other chains
// from DefiLlama), with a DefiLlama cross-check.
//
// Rule 0 (data protection):
//  - data.json is append-only. Records are never removed or reordered, and
//    there is no retention cap.
//  - An original record (no "source" field, or "supply_origin": "original")
//    never has its date/supply changed; a same-day rerun may only ADD chain
//    fields to it.
//  - A record written by this script ("source": "live") may be refreshed by a
//    rerun on the same UTC day, as the old script did.
//  - A failure in one chain fetch writes null for that chain and keeps the run green.
const fs = require('fs');
const { XRPL, ETHEREUM, LIVE_CHECK_PCT } = require('./config');
const { fetchJson, xrplCall, withFallback, ethCall, updateStatus } = require('./lib/net');
const { fetchRlusd, bucket, round } = require('./lib/defillama');

const STATUS = 'status-supply.json';

// API key is injected by GitHub Actions via the COINGECKO_API_KEY secret.
// Never hardcode a key here.
const API_KEY  = process.env.COINGECKO_API_KEY || '';
const BASE_URL = API_KEY ? 'https://pro-api.coingecko.com/api/v3' : 'https://api.coingecko.com/api/v3';
const HEADERS  = API_KEY ? { 'x-cg-pro-api-key': API_KEY } : {};

async function attempt(source, fn) {
    try {
        const v = await fn();
        updateStatus(STATUS, source, true, v && v.endpoint ? { endpoint: v.endpoint } : {});
        return v;
    } catch (e) {
        console.error(`✗ ${source}: ${e.message}`);
        updateStatus(STATUS, source, false, { error: e.message });
        return null;
    }
}

const coingecko = () => attempt('coingecko', async () => {
    console.log(`CoinGecko tier: ${API_KEY ? 'Pro' : 'Free (public)'}`);
    const d = await fetchJson(`${BASE_URL}/coins/ripple-usd`, { headers: HEADERS });
    return { value: Math.round(d.market_data.circulating_supply) };
});

// XRPL: issuer obligations = RLUSD held by all non-issuer accounts.
const xrpl = () => attempt('xrpl', async () => {
    const { result, endpoint } = await withFallback(XRPL.endpoints, ep =>
        xrplCall(ep, 'gateway_balances', { account: XRPL.issuer, ledger_index: 'validated', strict: true }));
    const v = result.obligations && result.obligations[XRPL.currencyHex];
    if (v == null) throw new Error('no RLUSD obligations in gateway_balances result');
    return { value: Number(v), ledger: result.ledger_index, endpoint };
});

// Ethereum: ERC-20 totalSupply() (selector 0x18160ddd).
const ethereum = () => attempt('ethereum', async () => {
    const { result, endpoint } = await withFallback(ETHEREUM.rpcs, rpc =>
        ethCall(rpc, 'eth_call', [{ to: ETHEREUM.contract, data: '0x18160ddd' }, 'latest']));
    const raw = BigInt(result);
    const scale = 10n ** BigInt(ETHEREUM.decimals);
    return { value: Number(raw / scale) + Number(raw % scale) / Number(scale), endpoint };
});

const defillama = () => attempt('defillama', async () => {
    const { current } = await fetchRlusd();
    return { ...bucket(current), current };
});

async function main() {
    // Sequential so status.json writes don't race.
    const cg = await coingecko();
    const x = await xrpl();
    const e = await ethereum();
    const dl = await defillama();
    const date = new Date().toISOString().split('T')[0];

    const xv = x ? x.value : null;
    const ev = e ? e.value : null;
    const ov = dl ? dl.other : null;
    const total = xv != null && ev != null ? xv + ev + (ov ?? 0) : null;

    const live = {
        total: round(total),
        xrpl: round(xv),
        ethereum: round(ev),
        other: round(ov),
        other_chains: dl ? dl.otherChains : null,
        xrpl_share_pct: total ? +(100 * xv / total).toFixed(3) : null,
        source: 'live',
        fetched_at: new Date().toISOString(),
        xrpl_ledger: x ? x.ledger : null,
    };

    const warnings = [];
    if (ov == null) warnings.push('other chains unavailable (DefiLlama failed); total excludes them');
    if (dl) {
        const dlTotal = (dl.xrpl || 0) + (dl.ethereum || 0) + dl.other;
        live.defillama = { total: round(dlTotal), xrpl: round(dl.xrpl), ethereum: round(dl.ethereum), other: round(dl.other) };
        if (total != null && dlTotal) {
            live.check_diff_pct = +(100 * (total - dlTotal) / dlTotal).toFixed(3);
            if (Math.abs(live.check_diff_pct) > LIVE_CHECK_PCT) {
                warnings.push(`per-chain total differs from DefiLlama by ${live.check_diff_pct}% (> ${LIVE_CHECK_PCT}%)`);
            }
        }
    }
    if (warnings.length) live.check_warning = warnings.join('; ');

    let data = [];
    if (fs.existsSync('data.json')) data = JSON.parse(fs.readFileSync('data.json'));

    const idx = data.findIndex(r => r.date === date);
    // Second guard: any date in data.backup.json (the pre-change snapshot) is original.
    const backupDates = fs.existsSync('data.backup.json')
        ? new Set(JSON.parse(fs.readFileSync('data.backup.json')).map(r => r.date))
        : new Set();
    const isOriginal = r => !r.source || r.supply_origin === 'original' || backupDates.has(r.date);
    if (idx >= 0 && isOriginal(data[idx])) {
        // Original record: keep date + supply exactly; add chain fields only.
        // supply_origin marks it so later same-day reruns still treat it as original.
        data[idx] = { ...data[idx], ...live, supply: data[idx].supply, date: data[idx].date, supply_origin: 'original' };
        console.log(`• ${date} already had an original record; kept supply ${data[idx].supply}, added chain fields`);
    } else {
        const rec = { date, supply: cg ? cg.value : null };
        if (rec.supply == null && total != null) {
            rec.supply = round(total);
            rec.supply_source = 'chain_sum';  // CoinGecko failed; total from chains
        }
        if (rec.supply == null) {
            console.error('No total supply from any source; nothing written.');
            process.exit(1);
        }
        Object.assign(rec, live);
        if (idx >= 0) data[idx] = rec;   // refresh our own same-day live record
        else data.push(rec);
    }

    fs.writeFileSync('data.json', JSON.stringify(data, null, 2));
    const r = data.find(d => d.date === date);
    console.log(`✓ ${date}: supply ${r.supply?.toLocaleString()} | XRPL ${live.xrpl?.toLocaleString()} | ETH ${live.ethereum?.toLocaleString()} | other ${live.other?.toLocaleString()} | XRPL share ${live.xrpl_share_pct}%`);
    if (live.check_warning) console.log(`⚠ ${live.check_warning}`);
}

main().catch(err => {
    console.error('Error fetching supply:', err.message);
    process.exit(1);
});
