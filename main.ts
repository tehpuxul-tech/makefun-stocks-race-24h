// StockDip — tokenized-stock trading bot for stocks-race-24h-20261202-0400.
// Design: a buy-and-hold "core" of $225 per symbol bought on the first bar,
// protected by a 200 bps trailing stop off each symbol's running peak close,
// plus small mean-reversion dip-buys on TSLAx and QQQx inside a slow-EMA
// uptrend (the two symbols that trend and pull back on the dev window).
// Long only. Deterministic: EMAs and exits are pure functions of the bars
// seen so far; no clock, no network, no randomness.
import { runBars } from "./vendor/makefun-bars.ts";
import type {
  BarsState,
  Batch,
  OrderInput,
} from "./vendor/makefun-bars.ts";

// ---- strategy constants (tuned on this race's frozen 24h dev window) ----
const SYMBOLS = ["NVDAX", "QQQX", "SPYX", "TSLAX"] as const;
type Symbol = (typeof SYMBOLS)[number];

const CORE_USD = 225; // core notional per symbol, bought on bar 0
const TRAIL_BPS = 200; // core trailing stop, bps below running peak close
const SLOW_N = 360; // slow EMA (trend filter)
const FAST_N = 12; // fast EMA (dip reference)
const WARMUP_BARS = 30; // no tactical entries before this bar
const MAX_SLIP_BPS = 200; // never request a fill worse than this

// Tactical dip-buy parameters per symbol (NVDAX/SPYX: core only).
interface Tactical {
  dipBps: number; // buy when close <= fast EMA * (1 - dipBps/10000)
  takeBps: number; // sell lot when close >= fill * (1 + takeBps/10000)
  stopBps: number; // sell lot when close <= fill * (1 - stopBps/10000)
  maxHold: number; // sell lot after this many bars
  lotUsd: number; // notional per tactical lot
  maxLots: number; // max open tactical lots per symbol
}
const TACTICAL: Partial<Record<Symbol, Tactical>> = {
  TSLAX: { dipBps: 8, takeBps: 120, stopBps: 80, maxHold: 240, lotUsd: 80, maxLots: 4 },
  QQQX: { dipBps: 5, takeBps: 60, stopBps: 80, maxHold: 240, lotUsd: 20, maxLots: 4 },
};

interface TactLot {
  qty: bigint;
  fillPrice: bigint; // price int, scale 7
  bar: number; // fill bar
}

interface SymState {
  close: number; // latest close in USDC (float, for EMAs)
  slowEma: number;
  fastEma: number;
  peak: number; // running max close
  coreQty: bigint; // qty of the core position still held
  coreBought: boolean; // core order sent
  coreExited: boolean; // core trailing stop already fired
  lots: TactLot[]; // open tactical lots (FIFO)
  pendingBuys: number; // tactical buys sent, not yet filled
}

const state: Record<Symbol, SymState> = Object.fromEntries(
  SYMBOLS.map((s) => [
    s,
    {
      close: 0,
      slowEma: 0,
      fastEma: 0,
      peak: 0,
      coreQty: 0n,
      coreBought: false,
      coreExited: false,
      lots: [],
      pendingBuys: 0,
    },
  ]),
) as Record<Symbol, SymState>;

// Pending sell orders: clientId -> lots + core qty removed from state when
// the order was sent, so they are not sold twice. Restored on rejection.
interface PendingSell {
  sym: Symbol;
  lots: TactLot[];
  coreQty: bigint;
}
const pendingSells = new Map<string, PendingSell>();
let orderSeq = 0;

const usdToQuote = (usd: number): bigint => BigInt(Math.round(usd * 1_000_000));

function ema(prev: number, value: number, n: number): number {
  const k = 2 / (n + 1);
  return prev === 0 ? value : value * k + prev * (1 - k);
}

// Fold the fills of the previous batch into our tracked lots/core.
// Fills arrive one batch after the order was sent.
function foldFills(batch: Batch): void {
  for (const fill of batch.fills) {
    const sym = fill.symbol as Symbol;
    if (!SYMBOLS.includes(sym)) continue;
    const st = state[sym];
    if (fill.status === "filled") {
      if (fill.side === "buy") {
        if (fill.client_id.startsWith("core-")) {
          st.coreQty += BigInt(fill.qty);
        } else {
          st.lots.push({ qty: BigInt(fill.qty), fillPrice: BigInt(fill.price), bar: fill.fill_bar });
          st.pendingBuys = Math.max(0, st.pendingBuys - 1);
        }
      } else {
        pendingSells.delete(fill.client_id);
      }
    } else if (fill.status === "rejected") {
      if (fill.side === "buy") {
        st.pendingBuys = Math.max(0, st.pendingBuys - 1);
      } else {
        const pend = pendingSells.get(fill.client_id);
        if (pend) {
          st.lots.unshift(...pend.lots);
          st.coreQty += pend.coreQty;
          if (pend.coreQty > 0n) st.coreExited = false;
          pendingSells.delete(fill.client_id);
        }
      }
    }
  }
}

function onBatch(bs: BarsState, batch: Batch): OrderInput[] {
  foldFills(batch);
  const orders: OrderInput[] = [];
  const k = batch.seq;

  // Update per-symbol price state from this batch's bars.
  for (const bar of batch.bars) {
    const sym = bar.symbol as Symbol;
    if (!SYMBOLS.includes(sym)) continue;
    const st = state[sym];
    st.close = Number(bar.c) / 10_000_000;
    st.slowEma = ema(st.slowEma, st.close, SLOW_N);
    st.fastEma = ema(st.fastEma, st.close, FAST_N);
    if (st.close > st.peak) st.peak = st.close;
  }

  if (bs.warmingUp) return [];

  // --- bar 0: buy the core, $225 of each symbol ---
  if (k === 0) {
    for (const sym of SYMBOLS) {
      const st = state[sym];
      if (st.coreBought) continue;
      st.coreBought = true;
      orders.push({
        client_id: `core-${sym}`,
        symbol: sym,
        side: "buy",
        notional_quote_units: usdToQuote(CORE_USD),
        max_slippage_bps: MAX_SLIP_BPS,
      });
    }
    return orders;
  }

  // --- per-symbol decisions ---
  for (const sym of SYMBOLS) {
    const st = state[sym];
    if (st.close <= 0) continue;
    const tac = TACTICAL[sym];

    // Core trailing stop: sell the whole core when the close falls
    // TRAIL_BPS below the symbol's running peak. Fires at most once.
    let sellQty = 0n;
    let sellLots: TactLot[] = [];
    let sellCore = 0n;
    if (st.coreQty > 0n && !st.coreExited) {
      if (st.close <= st.peak * (1 - TRAIL_BPS / 10000)) {
        st.coreExited = true;
        sellCore = st.coreQty;
        sellQty += st.coreQty;
      }
    }

    // Tactical lots: take / stop / max-hold / trend-break exits.
    if (tac && st.lots.length > 0) {
      const keep: TactLot[] = [];
      for (const lot of st.lots) {
        const lotPx = Number(lot.fillPrice) / 10_000_000;
        const take = lotPx * (1 + tac.takeBps / 10000);
        const stop = lotPx * (1 - tac.stopBps / 10000);
        const expired = k - lot.bar >= tac.maxHold;
        const trendBroken = st.close < st.slowEma;
        if (st.close >= take || st.close <= stop || expired || trendBroken) {
          sellLots.push(lot);
          sellQty += lot.qty;
        } else {
          keep.push(lot);
        }
      }
      st.lots = keep;
    }

    // Send one aggregated sell per symbol (core + tactical lots).
    if (sellQty > 0n) {
      const posQty = bs.positions.get(sym)?.qty ?? 0n;
      const value = bs.value(sym, sellQty);
      const empties = sellQty >= posQty;
      if (value >= 1_000_000n || empties) {
        const cid = `s-${sym}-${orderSeq++}`;
        pendingSells.set(cid, { sym, lots: sellLots, coreQty: sellCore });
        st.coreQty -= sellCore;
        orders.push({
          client_id: cid,
          symbol: sym,
          side: "sell",
          qty: sellQty,
          max_slippage_bps: MAX_SLIP_BPS,
        });
      } else {
        // Too small to sell on its own: put the lots back.
        st.lots.unshift(...sellLots);
        st.coreQty += sellCore;
        st.coreExited = false;
      }
    }

    // Tactical entry: dip below the fast EMA while above the slow EMA.
    if (tac && k >= WARMUP_BARS && st.lots.length + st.pendingBuys < tac.maxLots) {
      const dipLevel = st.fastEma * (1 - tac.dipBps / 10000);
      if (st.close > st.slowEma && st.close <= dipLevel) {
        const notional = usdToQuote(tac.lotUsd);
        const room = bs.weightRoom(sym);
        if (bs.cash >= notional && room >= notional) {
          st.pendingBuys += 1;
          orders.push({
            client_id: `t-${sym}-${orderSeq++}`,
            symbol: sym,
            side: "buy",
            notional_quote_units: notional,
            max_slippage_bps: MAX_SLIP_BPS,
          });
        }
      }
    }
  }

  return orders;
}

runBars({ onBatch });
