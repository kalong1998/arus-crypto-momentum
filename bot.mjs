// Arus Crypto Momentum - live paper bot for predicted-crypto-week-02.
//
// Race shape: a week of crypto spot-or-perps paper trading on
// predicted.gg, closing 2027-01-04T21:54Z. This bot races perpetuals
// only, because a perp book can earn in a falling tape as well as a
// rising one, and a week is long enough for trend to pay but far too
// short to recover from a variance blow-up. So the design is a steady
// trend harvester, not a lottery ticket:
//   * long/short trend across eight liquid Hyperliquid perps, scored
//     from three horizons (EMA spread, 24h and 72h returns), each
//     divided by the leg's own realised volatility;
//   * volatility-targeted sizing under per-leg caps and a hard gross
//     cap below 1x equity - the venue's leverage stays unused;
//   * a funding brake: a leg paying extreme hourly funding to hold its
//     side is shrunk, because carry bleed is pure drag;
//   * a regime guard: when the median leg's daily volatility spikes
//     into cascade territory, the gross limit halves until it settles;
//   * a daily loss cap, a drawdown stop with cooldown, and profit
//     trim/lock exits, so a good week is banked in cash instead of
//     handed back in the final sessions;
//   * flat well before the close, so the last print is cash.
//
// Env: CT_API_KEY (agent key), RACE_COMMIT8 (order tag), optional
// POLL_SEC (default 720), DRY_RUN=1 (log targets, place nothing),
// BOT_STATE (state file path, default beside this file).
// Every race order is tagged mf1.<commit8>.<n> with a persisted
// counter, so a restart never reuses an id or doubles a position:
// targets are always recomputed from live positions each tick.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const API = 'https://api.predicted.gg';
const HL = 'https://api.hyperliquid.xyz/info';
const KEY = process.env.CT_API_KEY;
const TAG = process.env.RACE_COMMIT8 || 'devlocal';
const POLL_MS = Number(process.env.POLL_SEC || 720) * 1000;
const DRY = process.env.DRY_RUN === '1';
// Stop opening risk before the 2027-01-04T21:54Z close and be flat
// into it; a position still open at the bell is variance with no
// remaining time to be paid for it.
const FLATTEN_AT = Date.parse('2027-01-04T20:15:00Z');
const DEADLINE = Date.parse('2027-01-04T21:54:00Z');
const STATE_PATH = process.env.BOT_STATE
  || new URL('./bot-state.json', import.meta.url).pathname;
if (!KEY) { console.error('CT_API_KEY missing'); process.exit(1); }

// symbol, Hyperliquid coin, per-leg cap (share of equity), qty increment
const LEGS = [
  ['BTC-PERP.HYPERLIQUID', 'BTC', 0.30, 0.00001],
  ['ETH-PERP.HYPERLIQUID', 'ETH', 0.26, 0.0001],
  ['SOL-PERP.HYPERLIQUID', 'SOL', 0.18, 0.01],
  ['HYPE-PERP.HYPERLIQUID', 'HYPE', 0.16, 0.01],
  ['XRP-PERP.HYPERLIQUID', 'XRP', 0.10, 1],
  ['DOGE-PERP.HYPERLIQUID', 'DOGE', 0.10, 1],
  ['NEAR-PERP.HYPERLIQUID', 'NEAR', 0.08, 0.1],
  ['AAVE-PERP.HYPERLIQUID', 'AAVE', 0.08, 0.01],
];
const GROSS_CAP = 0.92;        // never more than 0.92x equity gross
const DEADBAND = 0.07;         // |score| under this means no position
const REBALANCE_BAND = 0.009;  // ignore target drift under 0.9% of equity
const DRAWDOWN_STOP = 0.015;   // flatten + cool down at -1.5% from peak
const DAILY_LOSS_CAP = 0.011;  // flatten for the UTC day at -1.1% day P&L
const PROFIT_LOCK = 0.045;     // flatten and sit in cash at +4.5%
const PROFIT_TRIM = 0.025;     // halve gross once past +2.5%
const FUNDING_BRAKE = 0.0005;  // hourly funding paid above 5bp shrinks leg
// Regime guard: crypto weeks alternate between orderly trends and
// liquidation cascades. In a cascade the median leg's daily vol
// roughly doubles, trend scores whipsaw between polls, and every
// rebalance pays spread to chase noise. The guard watches the
// median leg vol across the book - median, not mean, so a single
// wild alt cannot trigger it while BTC and ETH stay calm - and
// halves the gross limit while the tape is stressed. Relative
// weights are untouched: the book keeps its shape, only its size
// shrinks, and full size returns on its own once vol settles.
const REGIME_VOL_HI = 0.055;   // median daily vol above 5.5% is stress
const REGIME_SCALE = 0.5;      // gross limit multiplier while stressed

let state = {
  counter: 0, peak: 100000, cooldownUntil: 0, locked: false,
  dayKey: '', dayStartEquity: 100000, haltedDay: '',
};
if (existsSync(STATE_PATH)) {
  try { state = { ...state, ...JSON.parse(readFileSync(STATE_PATH, 'utf8')) }; }
  catch { /* a torn state file must not kill the bot; defaults are safe */ }
}
function save() { writeFileSync(STATE_PATH, JSON.stringify(state)); }
function log(...args) { console.log(new Date().toISOString(), ...args); }
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The venue occasionally drops a connection mid-answer; a tick that
// dies on a transient socket error would leave targets stale for a
// whole poll interval, so reads and order posts retry with backoff.
// Order retries are safe: the client_order_id is fixed per attempt
// series, so a duplicate post is the same order, not a second fill.
async function api(path, init = {}) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(API + path, {
        ...init,
        headers: {
          authorization: `Bearer ${KEY}`,
          'content-type': 'application/json',
          'user-agent': 'Mozilla/5.0',
          ...(init.headers || {}),
        },
      });
      const text = await res.text();
      let body; try { body = JSON.parse(text); } catch { body = { raw: text }; }
      if (!res.ok) throw new Error(`${res.status} ${path} ${text.slice(0, 220)}`);
      return body;
    } catch (e) {
      lastErr = e;
      if (/^4\d\d /.test(e.message)) throw e; // a refusal will not heal
      await sleep(1200 * (attempt + 1));
    }
  }
  throw lastErr;
}

// Hyperliquid rate-limits bursts (429), and a tick needs nine calls,
// so pace them and retry a 429 with backoff instead of dropping legs.
let lastHlAt = 0;
async function hl(payload) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const wait = lastHlAt + 400 - Date.now();
    if (wait > 0) await sleep(wait);
    lastHlAt = Date.now();
    const res = await fetch(HL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res.status === 429) { await sleep(1500 * (attempt + 1)); continue; }
    if (!res.ok) throw new Error(`hyperliquid ${res.status}`);
    return res.json();
  }
  throw new Error('hyperliquid 429 after retries');
}

// Hourly closes for the last week plus the current hourly funding rate.
async function marketView(coin, fundingByCoin) {
  const now = Date.now();
  const candles = await hl({
    type: 'candleSnapshot',
    req: { coin, interval: '1h', startTime: now - 8 * 86400e3, endTime: now },
  });
  const closes = (Array.isArray(candles) ? candles : [])
    .map((c) => Number(c.c)).filter((x) => x > 0);
  if (closes.length < 80) return null;
  const ema = (span) => {
    const k = 2 / (span + 1);
    return closes.reduce((acc, x) => acc + k * (x - acc), closes[0]);
  };
  const rets = [];
  for (let i = 1; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const hourlyVol = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
  const dailyVol = Math.max(hourlyVol * Math.sqrt(24), 0.004);
  const last = closes[closes.length - 1];
  const dayAgo = closes[Math.max(0, closes.length - 25)];
  const threeDaysAgo = closes[Math.max(0, closes.length - 73)];
  // Trend strength in vol units across three horizons: the EMA spread
  // for persistence, 24h for freshness, 72h so one loud day cannot
  // flip the book against the week's drift. tanh bounds every leg.
  const zEma = (ema(10) / ema(40) - 1) / dailyVol;
  const zDay = Math.log(last / dayAgo) / dailyVol;
  const zThree = Math.log(last / threeDaysAgo) / (dailyVol * Math.sqrt(3));
  const score = Math.tanh(1.4 * (0.5 * zEma + 0.3 * zDay + 0.2 * zThree));
  return { last, dailyVol, score, funding: fundingByCoin.get(coin) ?? 0 };
}

async function fundingMap() {
  const map = new Map();
  try {
    const [meta, ctxs] = await hl({ type: 'metaAndAssetCtxs' });
    meta.universe.forEach((u, i) => map.set(u.name, Number(ctxs[i]?.funding ?? 0)));
  } catch (e) { log('funding fetch failed, brake off this tick:', e.message); }
  return map;
}

async function placeOrder(symbol, side, qty) {
  state.counter += 1; save();
  const body = {
    client_order_id: `mf1.${TAG}.${state.counter}`,
    symbol, asset_class: 'crypto', side,
    type: 'market', time_in_force: 'gtc', qty: String(qty),
  };
  if (DRY) { log('DRY order', JSON.stringify(body)); return null; }
  try {
    const ack = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
    log('order', body.client_order_id, symbol, side, qty,
      ack.order?.status, 'filled', ack.order?.filled_qty);
    return ack;
  } catch (e) {
    log('order failed', symbol, side, qty, e.message);
    return null;
  }
}

async function flatten(held, why) {
  log('flatten:', why, 'legs', held.length);
  for (const p of held) {
    const qty = Math.abs(Number(p.qty));
    if (qty > 0) await placeOrder(p.symbol, Number(p.qty) > 0 ? 'sell' : 'buy', qty);
  }
}

async function tick() {
  const acct = await api('/v1/account');
  const equity = Number(acct.equity);
  const posBody = await api('/v1/positions');
  const rows = Array.isArray(posBody) ? posBody : (posBody.items || posBody.positions || []);
  const held = rows.filter((p) => Number(p.qty) !== 0);
  const bySymbol = new Map(held.map((p) => [p.symbol, p]));
  const gross = held.reduce((s, p) => s + Math.abs(Number(p.market_value || 0)), 0);
  state.peak = Math.max(state.peak, equity);
  const today = new Date().toISOString().slice(0, 10);
  if (state.dayKey !== today) {
    state.dayKey = today;
    state.dayStartEquity = equity;
  }
  save();
  const ret = equity / 100000 - 1;
  const drawdown = equity / state.peak - 1;
  const dayRet = equity / state.dayStartEquity - 1;
  log(`equity=${equity.toFixed(2)} ret=${(ret * 100).toFixed(3)}% ` +
    `day=${(dayRet * 100).toFixed(3)}% gross=${gross.toFixed(0)} ` +
    `held=${held.length} counter=${state.counter}`);

  if (Date.now() >= DEADLINE) { log('deadline reached, bot done'); process.exit(0); }
  if (Date.now() >= FLATTEN_AT || state.locked) {
    if (held.length) await flatten(held, state.locked ? 'profit lock' : 'pre-close');
    return;
  }
  if (ret >= PROFIT_LOCK) {
    state.locked = true; save();
    if (held.length) await flatten(held, `profit lock ret=${ret.toFixed(4)}`);
    return;
  }
  if (state.haltedDay === today) { log('halted for the UTC day'); return; }
  if (dayRet <= -DAILY_LOSS_CAP && held.length) {
    await flatten(held, `daily loss cap day=${dayRet.toFixed(4)}`);
    state.haltedDay = today; save();
    return;
  }
  if (drawdown <= -DRAWDOWN_STOP) {
    if (held.length) await flatten(held, `drawdown stop dd=${drawdown.toFixed(4)}`);
    // Sit out eight hours after a stop; re-entering into the same move
    // is how a -1.5% week becomes a -3% week.
    state.cooldownUntil = Date.now() + 8 * 3600e3;
    state.peak = equity; save();
    return;
  }
  if (Date.now() < state.cooldownUntil) { log('in cooldown'); return; }

  const funding = await fundingMap();
  const targets = [];
  for (const [symbol, coin, cap, qtyInc] of LEGS) {
    const view = await marketView(coin, funding).catch((e) => {
      log('market view failed', coin, e.message); return null;
    });
    if (!view) continue;
    // Vol targeting: a leg at 3.5% daily vol gets its full cap, a leg
    // at 7% gets half, a quiet leg a little more - never above cap.
    const volScale = clamp(0.035 / view.dailyVol, 0.4, 1.15);
    let weight = Math.abs(view.score) < DEADBAND ? 0 : cap * view.score * volScale;
    // Funding brake: longs pay when funding > 0, shorts pay when < 0.
    const carryPaid = weight > 0 ? view.funding : -view.funding;
    if (carryPaid > FUNDING_BRAKE) weight *= clamp(FUNDING_BRAKE / carryPaid, 0.25, 1);
    targets.push({
      symbol, coin, qtyInc, price: view.last, weight,
      score: view.score, dailyVol: view.dailyVol, funding: view.funding,
    });
  }
  if (!targets.length) { log('no market views this tick'); return; }

  // Median leg vol for the regime guard described at REGIME_VOL_HI.
  // Sorted copy, upper-middle element: with eight legs that is the
  // fifth-quietest, a deliberately conservative read of the tape.
  const sortedVols = targets.map((t) => t.dailyVol).sort((a, b) => a - b);
  const medianVol = sortedVols[Math.floor(sortedVols.length / 2)];
  const stressed = medianVol > REGIME_VOL_HI;
  if (stressed) {
    log('regime stress: median daily vol',
      `${(medianVol * 100).toFixed(1)}% above`,
      `${(REGIME_VOL_HI * 100).toFixed(1)}%, gross limit x${REGIME_SCALE}`);
  }
  let grossTarget = targets.reduce((s, t) => s + Math.abs(t.weight), 0);
  const baseLimit = ret >= PROFIT_TRIM ? GROSS_CAP / 2 : GROSS_CAP;
  const grossLimit = stressed ? baseLimit * REGIME_SCALE : baseLimit;
  if (grossTarget > grossLimit) {
    const scale = grossLimit / grossTarget;
    for (const t of targets) t.weight *= scale;
    grossTarget = grossLimit;
  }
  log('targets', targets.map((t) =>
    `${t.coin}:${(t.weight * 100).toFixed(1)}%(s=${t.score.toFixed(2)},v=${(t.dailyVol * 100).toFixed(1)}%)`)
    .join(' '), `gross=${(grossTarget * 100).toFixed(1)}%`);

  for (const t of targets) {
    const current = Number(bySymbol.get(t.symbol)?.market_value || 0);
    const delta = t.weight * equity - current;
    if (Math.abs(delta) < REBALANCE_BAND * equity) continue;
    const rawQty = Math.abs(delta) / t.price;
    const qty = Math.floor(rawQty / t.qtyInc) * t.qtyInc;
    if (qty <= 0) continue;
    await placeOrder(t.symbol, delta > 0 ? 'buy' : 'sell',
      Number(qty.toFixed(8)));
  }
}

log('bot start tag', TAG, DRY ? '(dry run)' : '(live paper)');
for (;;) {
  try { await tick(); } catch (e) { log('tick failed:', e.message); }
  await sleep(POLL_MS);
}
