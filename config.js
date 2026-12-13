// Single source of truth for RLUSD addresses and data endpoints.
//
// Addresses verified 2026-12-13 against Ripple's official docs:
//   https://docs.ripple.com/products/stablecoin/overview/token-addresses
//   https://docs.ripple.com/products/stablecoin/developer-resources/rlusd-on-the-xrpl
// DefiLlama id verified against https://stablecoins.llama.fi/stablecoins
// (entry "Ripple USD", symbol RLUSD, gecko_id ripple-usd).
// Do not edit these from memory; re-check the pages above.

module.exports = {
    XRPL: {
        issuer: 'rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De',
        // "RLUSD" is 5 characters, so the XRPL uses the 160-bit hex currency code.
        currencyHex: '524C555344000000000000000000000000000000',
        // JSON-RPC endpoints, tried in order. s1 is Ripple's public Clio server;
        // xrplcluster rate-limits account_tx heavily, so it is the fallback.
        endpoints: ['https://s1.ripple.com', 'https://xrplcluster.com', 'https://s2.ripple.com'],
    },
    ETHEREUM: {
        // RLUSD proxy contract on Ethereum mainnet (ERC-20, 18 decimals).
        contract: '0x8292bb45bf1ee4d140127049757c2e0ff06317ed',
        decimals: 18,
        // Free public RPCs, tried in order. drpc's free plan limits eth_getLogs
        // to 100-block ranges; the volume script shrinks its chunk size to fit.
        rpcs: [
            'https://ethereum-rpc.publicnode.com',
            'https://eth.drpc.org',
            'https://eth.llamarpc.com',
            'https://1rpc.io/eth',
        ],
        // Optional: ETHERSCAN_API_KEY (GitHub secret) enables an Etherscan
        // fallback for transfer logs. Never commit a key.
        etherscanApi: 'https://api.etherscan.io/v2/api',
    },
    DEFILLAMA: {
        stablecoinId: 250,
        base: 'https://stablecoins.llama.fi',
        // DefiLlama chain names mapped to our buckets; everything else is "other".
        xrplChain: 'XRPL',
        ethereumChain: 'Ethereum',
    },
    // Live per-chain total vs DefiLlama total: above this % adds check_warning.
    LIVE_CHECK_PCT: 2,
    // Backfill total vs stored CoinGecko total: above this % flags the day.
    BACKFILL_FLAG_PCT: 3,
};
