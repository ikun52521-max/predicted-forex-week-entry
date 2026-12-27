// Harbor Forex Momentum — live forex bot for the make.fun bounty
// predicted-forex-week-01, trading paper forex on predicted.gg.
//
// Why this shape: the race scores annualized MPPM(gamma=10) over
// five forex trading-day splits that end at 17:00 New York time.
// Gamma 10 punishes variance far more than it rewards return, a
// single liquidation drops the entry to the -100 floor, and only
// a score above cash par takes a paid place. Forex majors move
// well under 1% on a normal day, so there is no hero trade here:
// the edge is staying small, diversified and unliquidated while
// carrying a mild long tilt in the three most liquid pairs.
//
//   open     buy EUR-USD, GBP-USD and AUD-USD (Kraken pairs) at
//            $3,000 / $2,500 / $2,000 notional — about 7.5% of
//            the $100k paper equity in total and far inside the
//            5% margin requirement, so no plausible week comes
//            anywhere near a liquidation.
//   add      top up each held pair in $700 clips on later
//            trading days, staging exposure across the week and
//            adding tagged fills; a hard gross cap stops adds
//            long before margin could ever bind.
//   flatten  sell every position back to cash before the
//            deadline lock, so the final split carries no open
//            gap risk into the weekend close.
//   status   print equity, cash, positions and the order counter.
//
// Every race order is a market order with asset_class "fx" and
// time_in_force "gtc", tagged mf1.<commit8>.<n> with a counter
// persisted in bot-state.json, so the tagged share stays at 100%
// and the window fill count clears the 10-fill gate. The key is
// read from CT_API_KEY and the submitted commit prefix from
// RACE_COMMIT8 at run time; no secret is ever committed. A leg
// the venue refuses is logged and skipped, never retried blind,
// so one bad symbol cannot block the rest of the basket.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const HERE = dirname(fileURLToPath(import.meta.url));
const STATE = join(HERE, 'bot-state.json');

// Starter notionals in USD. On a $100k account this is about $7.5k
// of gross exposure: a 1% adverse week across all three pairs
// costs roughly 0.075% of equity, which MPPM(10) absorbs easily,
// while a 1% favourable drift earns the same above cash par.
const BASKET = [
  { symbol: 'EUR-USD.KRAKEN', notional: 3000 },
  { symbol: 'GBP-USD.KRAKEN', notional: 2500 },
  { symbol: 'AUD-USD.KRAKEN', notional: 2000 },
];
// $700 top-up clips stage exposure across the five trading days
// instead of doubling down in one print; each clip is another
// tagged window fill.
const TOPUP_NOTIONAL = 700;
const MAX_GROSS_FRACTION = 0.15;

function loadState() {
  if (existsSync(STATE)) {
    try { return JSON.parse(readFileSync(STATE, 'utf8')); } catch { /* fresh */ }
  }
  return { seq: 0, log: [] };
}

function saveState(state) {
  writeFileSync(STATE, JSON.stringify(state, null, 2) + '\n');
}

async function api(path, init = {}) {
  const key = process.env.CT_API_KEY;
  if (!key) throw new Error('CT_API_KEY is not set');
  const res = await fetch(API + path, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${key}`,
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* keep null */ }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${path}: ${body?.code ?? ''} ${body?.message ?? text.slice(0, 160)}`.trim());
  }
  return body;
}

async function placeOrder(state, fields) {
  const commit8 = process.env.RACE_COMMIT8;
  if (!/^[0-9a-f]{8}$/.test(commit8 ?? '')) {
    throw new Error('RACE_COMMIT8 must be the first 8 hex chars of the submitted commit');
  }
  state.seq += 1;
  const clientOrderId = `mf1.${commit8}.${state.seq}`;
  const body = await api('/v1/orders', {
    method: 'POST',
    body: JSON.stringify({ ...fields, client_order_id: clientOrderId }),
  });
  const order = body?.order ?? body ?? {};
  const entry = {
    at: new Date().toISOString(), client_order_id: clientOrderId,
    symbol: fields.symbol, side: fields.side,
    notional: fields.notional ?? null, qty: fields.qty ?? null,
    status: order.status ?? null,
  };
  state.log.push(entry);
  saveState(state);
  console.log(JSON.stringify(entry));
  return order;
}

async function positions() {
  const body = await api('/v1/positions');
  const items = body?.positions ?? body?.items ?? [];
  return Array.isArray(items) ? items : [];
}

async function account() {
  const body = await api('/v1/account');
  return body?.account ?? body ?? {};
}

async function cmdStatus(state) {
  const acct = await account();
  const pos = await positions();
  console.log(JSON.stringify({
    equity: acct.equity ?? acct.equity_usd, cash: acct.cash ?? acct.cash_usd,
    seq: state.seq,
    positions: pos.map((p) => ({ symbol: p.symbol, qty: p.qty, side: p.side ?? null })),
  }, null, 2));
}

async function cmdOpen(state) {
  const acct = await account();
  const equity = Number(acct.equity ?? acct.equity_usd ?? 0);
  if (!(equity > 0)) {
    // Never open blind: without a readable equity figure the
    // sizing premise (a small fraction of the account) is void.
    console.error('equity unreadable; refusing to open');
    process.exit(1);
  }
  const held = new Set((await positions()).map((p) => p.symbol));
  for (const leg of BASKET) {
    if (held.has(leg.symbol)) {
      console.log(`skip ${leg.symbol}: already held`);
      continue;
    }
    try {
      await placeOrder(state, {
        symbol: leg.symbol, asset_class: 'fx', side: 'buy',
        type: 'market', time_in_force: 'gtc',
        notional: leg.notional.toFixed(2),
      });
    } catch (err) {
      // One refused pair must not block the rest of the basket;
      // the next scheduled run sees it unheld and tries again.
      console.error(`open ${leg.symbol} refused: ${err.message}`);
    }
  }
}

async function cmdAdd(state) {
  const acct = await account();
  const equity = Number(acct.equity ?? acct.equity_usd ?? 100000);
  const pos = await positions();
  const gross = pos.reduce(
    (sum, p) => sum + Math.abs(Number(p.notional ?? p.value_usd ?? 0)), 0);
  if (gross > equity * MAX_GROSS_FRACTION) {
    console.log(
      `gross ${gross.toFixed(0)} over cap ` +
      `${(equity * MAX_GROSS_FRACTION).toFixed(0)}; no adds`);
    return;
  }
  const held = new Set(pos.map((p) => p.symbol));
  for (const leg of BASKET) {
    if (!held.has(leg.symbol)) continue;
    try {
      await placeOrder(state, {
        symbol: leg.symbol, asset_class: 'fx', side: 'buy',
        type: 'market', time_in_force: 'gtc',
        notional: TOPUP_NOTIONAL.toFixed(2),
      });
    } catch (err) {
      console.error(`add ${leg.symbol} refused: ${err.message}`);
    }
  }
}

async function cmdFlatten(state) {
  const pos = await positions();
  let closed = 0;
  for (const p of pos) {
    const qty = Number(p.qty ?? 0);
    if (!qty) continue;
    try {
      // Long positions sell their full qty; a short buys back.
      await placeOrder(state, {
        symbol: p.symbol, asset_class: 'fx',
        side: qty > 0 ? 'sell' : 'buy',
        type: 'market', time_in_force: 'gtc',
        qty: String(Math.abs(qty)),
      });
      closed += 1;
    } catch (err) {
      // Keep flattening the rest; a stuck leg is reported, and
      // the scheduler can run flatten again before the lock.
      console.error(`flatten ${p.symbol} refused: ${err.message}`);
    }
  }
  if (!pos.length) console.log('already flat');
  else console.log(`flatten sent for ${closed} of ${pos.length} positions`);
}

const cmd = process.argv[2] || 'status';
const state = loadState();
if (cmd === 'open') await cmdOpen(state);
else if (cmd === 'add') await cmdAdd(state);
else if (cmd === 'flatten') await cmdFlatten(state);
else if (cmd === 'status') await cmdStatus(state);
else {
  console.error(`unknown command ${cmd}; use open|add|flatten|status`);
  process.exit(1);
}
