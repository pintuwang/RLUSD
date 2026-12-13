// Small network helpers using Node's built-in fetch (Node 18+); no npm deps.
const fs = require('fs');

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fetchJson(url, opts = {}, timeoutMs = 60000) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const res = await fetch(url, { ...opts, signal: ctrl.signal });
        const text = await res.text();
        if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}: ${text.slice(0, 200)}`);
        try { return JSON.parse(text); }
        catch { throw new Error(`Non-JSON from ${url}: ${text.slice(0, 200)}`); }
    } finally {
        clearTimeout(t);
    }
}

function postJson(url, body, timeoutMs) {
    return fetchJson(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    }, timeoutMs);
}

// XRPL JSON-RPC against one endpoint. Rate limits come back either as a
// result-level "slowDown"/"tooBusy" or as HTTP 503/429 (Ripple's Clio servers
// answer HTTP 503 slowDown under load). Both are retried with backoff on the
// SAME endpoint, so a long account_tx pagination keeps its marker.
async function xrplCall(endpoint, method, params) {
    for (let attempt = 0; attempt < 10; attempt++) {
        let j;
        try {
            j = await postJson(endpoint, { method, params: [params] });
        } catch (e) {
            const retryable = /HTTP (503|429|502|504)|aborted|ECONNRESET|fetch failed/i.test(e.message);
            if (!retryable) throw e;
            const wait = Math.min(60000, 5000 * 2 ** Math.min(attempt, 4));
            console.error(`  ${method} @ ${endpoint}: ${e.message.slice(0, 80)} — retry in ${wait / 1000}s`);
            await sleep(wait);
            continue;
        }
        const r = j.result || {};
        if (r.error === 'slowDown' || r.error === 'tooBusy') {
            const m = /retry in ~(\d+)ms/.exec(r.error_message || '');
            await sleep(m ? Number(m[1]) + 500 : 5000 * (attempt + 1));
            continue;
        }
        if (r.status === 'error' || r.error) {
            throw new Error(`${method} @ ${endpoint}: ${r.error} ${r.error_message || ''}`.trim());
        }
        return r;
    }
    throw new Error(`${method} @ ${endpoint}: still rate-limited after retries`);
}

// Try each endpoint in order; returns { result, endpoint }.
async function withFallback(endpoints, fn) {
    const errors = [];
    for (const ep of endpoints) {
        try { return { result: await fn(ep), endpoint: ep }; }
        catch (e) { errors.push(`${ep}: ${e.message}`); }
    }
    throw new Error(`all endpoints failed:\n  ${errors.join('\n  ')}`);
}

async function ethCall(rpc, method, params) {
    const j = await postJson(rpc, { jsonrpc: '2.0', id: 1, method, params });
    if (j.error) {
        const err = new Error(`${method} @ ${rpc}: ${j.error.message || JSON.stringify(j.error)}`);
        err.rpcError = j.error;
        throw err;
    }
    return j.result;
}

// status.json records the last success and last error per data source,
// shown in the dashboard footnote.
function updateStatus(file, source, ok, info = {}) {
    let status = {};
    if (fs.existsSync(file)) {
        try { status = JSON.parse(fs.readFileSync(file)); } catch { status = {}; }
    }
    const now = new Date().toISOString();
    const prev = status[source] || {};
    status[source] = ok
        ? { ...prev, last_success: now, last_attempt: now, last_error: null, ...info }
        : { ...prev, last_attempt: now, last_error: String(info.error || 'unknown').slice(0, 300) };
    fs.writeFileSync(file, JSON.stringify(status, null, 2) + '\n');
}

module.exports = { sleep, fetchJson, postJson, xrplCall, withFallback, ethCall, updateStatus };
