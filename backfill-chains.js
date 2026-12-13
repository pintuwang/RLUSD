// One-off (re-runnable) backfill of daily RLUSD supply per chain from DefiLlama.
// Writes backfill.json only. Never touches data.json.
//
// Chain coverage rule: before a chain's first DefiLlama point it is recorded as
// null (unknown), not 0. DefiLlama's XRPL series starts months after RLUSD
// launched on the XRPL, so an XRPL share before then is unknown, not 0%.
// "other" (Base, OP Mainnet, Ink, Unichain, ...) counts as 0 before those
// chains appear: RLUSD was deployed there recently.
const fs = require('fs');
const { fetchRlusd, bucket, round } = require('./lib/defillama');

const { BACKFILL_FLAG_PCT, DEFILLAMA } = require('./config');

const median = a => {
    if (!a.length) return null;
    const s = [...a].sort((x, y) => x - y);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

async function main() {
    const { url, history, firstDate } = await fetchRlusd();
    const dates = [...history.keys()].sort();
    const today = new Date().toISOString().slice(0, 10);

    const points = dates.filter(d => d <= today).map(date => {
        const b = bucket(history.get(date));
        const xrpl = date >= (firstDate[DEFILLAMA.xrplChain] || '9999') ? (b.xrpl ?? 0) : null;
        const ethereum = date >= (firstDate[DEFILLAMA.ethereumChain] || '9999') ? (b.ethereum ?? 0) : null;
        const total = xrpl == null || ethereum == null ? null : xrpl + ethereum + b.other;
        return {
            date,
            total: round(total),
            xrpl: round(xrpl),
            ethereum: round(ethereum),
            other: round(b.other),
            other_chains: b.otherChains,
            xrpl_share_pct: total ? +(100 * xrpl / total).toFixed(3) : null,
            source: 'defillama_backfill',
        };
    });

    // Compare with stored CoinGecko totals for overlapping dates (read-only).
    const stored = JSON.parse(fs.readFileSync('data.json'));
    const byDate = new Map(points.map(p => [p.date, p]));
    const diffs = [];
    for (const r of stored) {
        const p = byDate.get(r.date);
        if (!p || typeof r.supply !== 'number' || !r.supply) continue;
        const dlTotal = p.total ?? ((p.ethereum || 0) + (p.xrpl || 0) + (p.other || 0));
        const pct = 100 * (dlTotal - r.supply) / r.supply;
        diffs.push({ date: r.date, stored: r.supply, defillama: dlTotal, pct: +pct.toFixed(3), defillama_total_complete: p.total != null });
    }
    const abs = diffs.map(d => Math.abs(d.pct));
    const complete = diffs.filter(d => d.defillama_total_complete).map(d => Math.abs(d.pct));
    const flagged = diffs.filter(d => Math.abs(d.pct) > BACKFILL_FLAG_PCT);

    const out = {
        meta: {
            source: url,
            stablecoin_id: DEFILLAMA.stablecoinId,
            generated_at: new Date().toISOString(),
            date_range: [points[0].date, points[points.length - 1].date],
            points: points.length,
            chain_first_dates: firstDate,
            note: 'Per-chain circulating supply from DefiLlama, daily at 00:00 UTC. null = chain not yet covered by DefiLlama (unknown), not zero.',
            overlap: {
                days: diffs.length,
                max_abs_pct: abs.length ? +Math.max(...abs).toFixed(3) : null,
                median_abs_pct: abs.length ? +median(abs).toFixed(3) : null,
                days_with_complete_chain_split: complete.length,
                max_abs_pct_complete: complete.length ? +Math.max(...complete).toFixed(3) : null,
                median_abs_pct_complete: complete.length ? +median(complete).toFixed(3) : null,
                flag_threshold_pct: BACKFILL_FLAG_PCT,
                flagged_days: flagged,
            },
        },
        points,
    };
    fs.writeFileSync('backfill.json', JSON.stringify(out, null, 1) + '\n');

    const o = out.meta.overlap;
    console.log(`Backfill: ${points.length} points, ${out.meta.date_range.join(' → ')}`);
    console.log('Chain first dates:', firstDate);
    console.log(`Overlap with data.json: ${o.days} days; |diff| max ${o.max_abs_pct}%, median ${o.median_abs_pct}%`);
    console.log(`  days with full XRPL+ETH split: ${o.days_with_complete_chain_split}; max ${o.max_abs_pct_complete}%, median ${o.median_abs_pct_complete}%`);
    console.log(`  flagged (> ${BACKFILL_FLAG_PCT}%): ${flagged.length}`);
    flagged.forEach(f => console.log(`   ${f.date} stored ${f.stored.toLocaleString()} vs DefiLlama ${f.defillama.toLocaleString()} (${f.pct}%)${f.defillama_total_complete ? '' : ' [XRPL not yet covered]'}`));
}

main().catch(e => {
    console.error('Backfill failed:', e.message);
    process.exit(1);
});
