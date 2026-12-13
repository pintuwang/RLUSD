const { fetchJson } = require('./net');
const { DEFILLAMA } = require('../config');

const round = v => (v == null ? null : Math.round(v));
const toDate = unix => new Date(Number(unix) * 1000).toISOString().slice(0, 10);

// Fetches /stablecoin/{id}. Returns:
//   history: Map(date -> { [chain]: circulating })  (daily, per chain)
//   firstDate: { [chain]: first date the chain appears }
//   current: { [chain]: circulating now }  (currentChainBalances)
async function fetchRlusd() {
    const url = `${DEFILLAMA.base}/stablecoin/${DEFILLAMA.stablecoinId}`;
    const d = await fetchJson(url, {}, 90000);
    if (d.symbol !== 'RLUSD') throw new Error(`DefiLlama id ${DEFILLAMA.stablecoinId} is ${d.symbol}, not RLUSD`);

    const history = new Map();
    const firstDate = {};
    for (const [chain, v] of Object.entries(d.chainBalances || {})) {
        for (const p of v.tokens || []) {
            const date = toDate(p.date);
            const val = p.circulating && p.circulating.peggedUSD;
            if (val == null) continue;
            if (!history.has(date)) history.set(date, {});
            history.get(date)[chain] = val;
            if (!firstDate[chain] || date < firstDate[chain]) firstDate[chain] = date;
        }
    }
    const current = {};
    for (const [chain, v] of Object.entries(d.currentChainBalances || {})) {
        if (v && v.peggedUSD != null) current[chain] = v.peggedUSD;
    }
    return { url, history, firstDate, current };
}

// Split a { chain: value } map into our buckets.
function bucket(chains) {
    let xrpl = null, ethereum = null, other = 0;
    const otherChains = {};
    for (const [c, v] of Object.entries(chains)) {
        if (c === DEFILLAMA.xrplChain) xrpl = v;
        else if (c === DEFILLAMA.ethereumChain) ethereum = v;
        else { other += v; otherChains[c] = round(v); }
    }
    return { xrpl, ethereum, other, otherChains };
}

module.exports = { fetchRlusd, bucket, round, toDate };
