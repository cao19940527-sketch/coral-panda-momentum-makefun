// Coral Panda Momentum — live paper-trading bot for make.fun predicted-crypto-week-02.
//
// Strategy: volatility-sized trend following on BTC/ETH/SOL perpetuals (long or short).
// Scoring is MPPM(gamma=10) over UTC daily splits, which heavily penalizes variance,
// so gross exposure targets roughly 1% daily portfolio volatility rather than maximum
// leverage. Signal blends a 12h/48h EMA spread with the 72h return, both from
// Kraken public hourly candles (predicted.gg serves no market prices).
//
// Every race order is tagged client_order_id "mf1.<commit8>.<n>".
// Env: CT_API_KEY (required), RACE_COMMIT8 (required), PREDICTED_API_URL,
//      POLL_SEC (default 1200), DRY_RUN=1, STATE_FILE, FLATTEN_AT (ISO, default
//      2027-01-04T20:30:00Z — flatten before the 21:54Z deadline to lock in the
//      last partial day), STOP_AT (default 2027-01-04T21:54:00Z).
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY;
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const POLL_SEC = Math.max(60, Number(process.env.POLL_SEC) || 1200);
const DRY = process.env.DRY_RUN === '1';
const STATE_FILE = process.env.STATE_FILE || new URL('./bot-state.json', import.meta.url).pathname;
const FLATTEN_AT = Date.parse(process.env.FLATTEN_AT || '2027-01-04T20:30:00Z');
const STOP_AT = Date.parse(process.env.STOP_AT || '2027-01-04T21:54:00Z');
const EQUITY_FLOOR = 92000; // flatten and stop if paper equity falls 8% from 100k start
const BAND = 0.018; // only trade when target differs from current by >1.8% of equity
const MAX_ORDER_FRAC = 0.20; // venue caps one opening order at 25% of equity; stay under

const MARKETS = [
  { symbol: 'BTC-PERP.HYPERLIQUID', kraken: 'XBTUSD', qtyInc: 0.00001, minQty: 0.00001 },
  { symbol: 'ETH-PERP.HYPERLIQUID', kraken: 'ETHUSD', qtyInc: 0.0001, minQty: 0.0001 },
  { symbol: 'SOL-PERP.HYPERLIQUID', kraken: 'SOLUSD', qtyInc: 0.01, minQty: 0.01 },
];

if (!KEY) throw new Error('CT_API_KEY is required');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

let seq = Math.floor(Date.now() / 1000);
if (existsSync(STATE_FILE)) {
  try { seq = Math.max(seq, JSON.parse(readFileSync(STATE_FILE, 'utf8')).seq || 0); } catch {}
}
function saveState() {
  try { writeFileSync(STATE_FILE, JSON.stringify({ seq, at: new Date().toISOString() })); } catch {}
}

async function api(path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    signal: AbortSignal.timeout(30000),
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function hourlyCloses(pair) {
  const res = await fetch(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=60`, {
    signal: AbortSignal.timeout(20000), headers: { accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Kraken HTTP ${res.status}`);
  const doc = await res.json();
  const rows = Object.values(doc.result || {}).find(Array.isArray);
  if (!rows || rows.length < 80) throw new Error(`Kraken: too few candles for ${pair}`);
  return rows.map((r) => Number(r[4]));
}

function ema(xs, n) {
  const k = 2 / (n + 1);
  let e = xs[0];
  for (const x of xs) e = x * k + e * (1 - k);
  return e;
}

// Target weight (fraction of equity, signed) for one market.
function targetWeight(closes) {
  const px = closes[closes.length - 1];
  const emaSpread = ema(closes, 12) / ema(closes, 48) - 1;
  const ret72 = px / closes[closes.length - 73] - 1;
  const score = 0.6 * Math.tanh(emaSpread / 0.01) + 0.4 * Math.tanh(ret72 / 0.04);
  // Realized daily volatility from the last 48 hourly log returns.
  const rets = [];
  for (let i = closes.length - 48; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const dailyVol = Math.sqrt(rets.reduce((s, r) => s + r * r, 0) / rets.length) * Math.sqrt(24);
  // ~0.35% daily-vol budget per market, capped so gross stays near 1% daily vol.
  const base = Math.min(0.16, Math.max(0.05, 0.0035 / Math.max(dailyVol, 0.005)));
  return { weight: score * base, px, score, dailyVol };
}

function roundQty(qty, inc) {
  const q = Math.floor(Math.abs(qty) / inc + 1e-9) * inc;
  const decimals = Math.max(0, -Math.floor(Math.log10(inc)));
  return q.toFixed(decimals);
}

async function cycle() {
  const now = Date.now();
  const [account, posList] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  const positions = new Map((posList.items || []).map((p) => [String(p.symbol), Number(p.qty || 0)]));
  const flatten = now >= FLATTEN_AT || equity < EQUITY_FLOOR;
  console.log(`[${new Date().toISOString()}] equity=${equity.toFixed(2)} flatten=${flatten} positions=${JSON.stringify(Object.fromEntries(positions))}`);

  for (const m of MARKETS) {
    const closes = await hourlyCloses(m.kraken);
    const t = targetWeight(closes);
    const targetNotional = flatten ? 0 : t.weight * equity;
    const currentQty = positions.get(m.symbol) || 0;
    const currentNotional = currentQty * t.px;
    let delta = targetNotional - currentNotional;
    console.log(`  ${m.symbol} px=${t.px} score=${t.score.toFixed(3)} dailyVol=${(t.dailyVol * 100).toFixed(2)}% target=$${targetNotional.toFixed(0)} current=$${currentNotional.toFixed(0)}`);
    if (!flatten && Math.abs(delta) < BAND * equity) continue;
    if (flatten && Math.abs(currentQty) < m.minQty) continue;
    // Cap a single opening order; closing orders are exempt from the venue cap.
    const opening = Math.sign(delta) === Math.sign(targetNotional) && Math.abs(targetNotional) > Math.abs(currentNotional);
    if (opening) delta = Math.sign(delta) * Math.min(Math.abs(delta), MAX_ORDER_FRAC * equity);
    const qtyText = flatten && Math.abs(targetNotional) === 0
      ? roundQty(Math.abs(currentQty), m.qtyInc)
      : roundQty(Math.abs(delta) / t.px, m.qtyInc);
    if (Number(qtyText) < m.minQty) continue;
    seq += 1; saveState();
    const order = {
      client_order_id: `mf1.${COMMIT8}.${seq}`,
      symbol: m.symbol,
      asset_class: 'crypto',
      side: delta > 0 ? 'buy' : 'sell',
      type: 'market',
      qty: qtyText,
      time_in_force: 'gtc',
    };
    if (DRY) { console.log('  DRY order', JSON.stringify(order)); continue; }
    try {
      const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(order) });
      console.log(`  order ${order.side} ${qtyText} ${m.symbol} id=${order.client_order_id} status=${accepted.order?.status} filled=${accepted.order?.filled_qty}`);
    } catch (err) {
      console.error(`  order refused ${m.symbol}: ${err.message}`);
    }
  }
  return flatten;
}

async function main() {
  console.log(`Coral Panda Momentum bot starting (commit8=${COMMIT8}, poll=${POLL_SEC}s, dry=${DRY})`);
  while (Date.now() < STOP_AT) {
    try {
      const flatten = await cycle();
      if (flatten && Date.now() >= FLATTEN_AT) {
        // One extra pass after flattening to catch partial fills, then stop.
        await new Promise((r) => setTimeout(r, 60000));
        await cycle().catch((e) => console.error(e.message));
        break;
      }
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, POLL_SEC * 1000));
  }
  console.log('bot stopped');
}

main().catch((err) => { console.error(err.message); process.exit(1); });
