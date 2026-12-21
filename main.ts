// Solana 1H core + momentum paper bot (make.fun `solana-bars-1h`, bars-forward-72h).
//
// Design, chosen for a 72-bar final window with no warm-up history and a
// buy-and-hold baseline to beat:
//
//   1. Core probe (first tradable bar): invest 21% of equity equally across
//      five lower-beta symbols (WETH, SOL, JITOSOL, RAY, WIF — the two most
//      meme-driven names are left to the momentum sleeve). This keeps some
//      upside participation if the window pumps before any signal exists,
//      while risking only a fifth of capital before evidence arrives. It
//      also guarantees the minimum-trades guardrail: five core buys plus
//      their exits at the first rebalance already clear 8 trades even if
//      momentum never fires.
//   2. Momentum sleeve (from bar 18, then every 6 bars): rank every symbol
//      by its trailing 18-bar close-to-close return. Hold the top five whose
//      18h return exceeds +0.85% (a real trend, not noise: roughly one
//      hourly-volatility unit over the lookback), equal-weighted with each
//      name capped at 25% of equity, so one qualifier gets 25%, two get
//      50% in total, four or five are fully invested. If nothing qualifies,
//      hold cash — in a falling window cash beats buy-and-hold by a wide
//      margin, and the threshold stops the bot from chasing weak bounces
//      that round-trip through fees (10 bps fee + 5 bps slippage per side).
//   3. Two-step rebalancing: a sell's proceeds cannot fund a buy in the
//      same reply, so a rebalance first sells everything above target and
//      buys the deficits on the following bars (retrying up to 3 bars if a
//      fill is refused), sized by live cash and the per-symbol weight cap.
//      Adjustments under 0.5% of equity are skipped to avoid churn.
//
// Parameters were picked from a coarse grid on the kit's dev window plus
// its sign-mirrored copy (so the choice is not fitted to a downtrend):
// 18h lookback / 6h rebalance / top-5 / +0.85% threshold was the robust
// middle of the neighbourhood, not the single best cell. Shorter lookbacks
// (3–12h) whipsawed badly in both directions; 24h reacted too slowly for a
// 72-bar window. Everything is deterministic: no clock, no randomness, no
// environment reads, ties broken by symbol order.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const CORE_SYMBOLS = ['WETH', 'SOL', 'JITOSOL', 'RAY', 'WIF'];
const CORE_WEIGHT_BPS = 2100; // 21% of equity in the opening core probe
const LOOKBACK_BARS = 18;
const REBALANCE_EVERY = 6;
const TOP_N = 5;
const MIN_TREND_RETURN = 0.0085; // +0.85% over the 18-bar lookback
const MAX_WEIGHT_BPS = 2500; // per-symbol cap (also the harness cap)
const MIN_ADJUST_BPS = 50; // skip target adjustments under 0.5% of equity
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 1000;
const MAX_BUY_RETRIES = 3;

// Close history per symbol, oldest first, in raw price units as floats
// (values are far below 2^53, so ratios are exact enough and stable).
const closes = new Map<string, number[]>();

let corePlaced = false;
let nextRebalanceAt = -1; // tradable-bar index of the next momentum rebalance
let pendingTarget: Map<string, number> | null = null; // symbol -> target bps of equity
let pendingAge = 0;

function recordCloses(state: BarsState, bars: readonly { symbol: string; c: string }[]): void {
  for (const bar of bars) {
    const list = closes.get(bar.symbol) ?? [];
    list.push(Number(BigInt(bar.c)));
    closes.set(bar.symbol, list);
  }
  void state;
}

function trendReturn(symbol: string): number | null {
  const list = closes.get(symbol);
  if (list === undefined || list.length <= LOOKBACK_BARS) return null;
  const past = list[list.length - 1 - LOOKBACK_BARS]!;
  const now = list[list.length - 1]!;
  if (past <= 0) return null;
  return now / past - 1;
}

function momentumTarget(state: BarsState): Map<string, number> {
  const ranked: { symbol: string; ret: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const ret = trendReturn(symbol);
    if (ret !== null && ret > MIN_TREND_RETURN) ranked.push({ symbol, ret });
  }
  ranked.sort((a, b) => b.ret - a.ret || (a.symbol < b.symbol ? -1 : 1));
  const chosen = ranked.slice(0, TOP_N);
  const target = new Map<string, number>();
  if (chosen.length === 0) return target;
  const each = Math.min(MAX_WEIGHT_BPS, Math.floor(10000 / chosen.length));
  for (const { symbol } of chosen) target.set(symbol, each);
  return target;
}

function coreTarget(state: BarsState): Map<string, number> {
  const present = CORE_SYMBOLS.filter((s) => state.latest.has(s));
  const names = present.length > 0 ? present : state.hello.symbols.map((s) => s.symbol).filter((s) => state.latest.has(s));
  const target = new Map<string, number>();
  if (names.length === 0) return target;
  const each = Math.floor(CORE_WEIGHT_BPS / names.length);
  for (const symbol of names) target.set(symbol, each);
  return target;
}

// Sells that move positions down toward the target. Full exits sell the
// whole quantity; partial trims sell the excess fraction.
function sellsToward(state: BarsState, target: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const minAdjust = (state.equity * BigInt(MIN_ADJUST_BPS)) / 10000n;
  for (const [symbol, held] of state.positions) {
    const value = state.value(symbol, held.qty);
    if (value <= 0n) continue;
    const targetValue = (state.equity * BigInt(target.get(symbol) ?? 0)) / 10000n;
    const excess = value - targetValue;
    if (excess <= minAdjust) continue;
    if (targetValue === 0n) {
      orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
    } else {
      const qty = (held.qty * excess) / value;
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
    }
  }
  return orders;
}

// Buys that move positions up toward the target, limited by cash on hand
// (sell proceeds from the same reply are not available), the weight cap
// and the minimum notional.
function buysToward(state: BarsState, target: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const minAdjust = (state.equity * BigInt(MIN_ADJUST_BPS)) / 10000n;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let cash = state.cash;
  const entries = [...target.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  for (const [symbol, bps] of entries) {
    if (!state.latest.has(symbol)) continue;
    const held = state.positions.get(symbol);
    const value = held === undefined ? 0n : state.value(symbol, held.qty);
    const targetValue = (state.equity * BigInt(bps)) / 10000n;
    let deficit = targetValue - value;
    if (deficit <= minAdjust) continue;
    const room = state.weightRoom(symbol);
    if (deficit > room) deficit = room;
    if (deficit > cash) deficit = cash;
    if (deficit < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: deficit, max_slippage_bps: BUY_SLIPPAGE_BPS });
    cash -= deficit;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    recordCloses(state, batch.bars);
    if (state.warmingUp) return [];
    const tradable = state.seq - state.warmupBars;
    if (nextRebalanceAt < 0) {
      // With a warm-up the lookback may already be satisfied; without one
      // the first momentum decision waits for 18 bars of history.
      nextRebalanceAt = Math.max(0, LOOKBACK_BARS - state.warmupBars);
    }

    if (!corePlaced) {
      // Opening core probe; keep retrying briefly if a fill is refused
      // (positions still empty), but never let it block the momentum sleeve.
      if (state.positions.size === 0 && tradable < LOOKBACK_BARS) {
        return buysToward(state, coreTarget(state));
      }
      corePlaced = true;
    }

    if (tradable >= nextRebalanceAt) {
      pendingTarget = momentumTarget(state);
      pendingAge = 0;
      nextRebalanceAt = tradable + REBALANCE_EVERY;
      // Sells first, plus any buys the cash already on hand can fund in
      // the same reply; the rest of the deficit is bought on later bars
      // once the sell proceeds land.
      const orders = [...sellsToward(state, pendingTarget), ...buysToward(state, pendingTarget)];
      if (orders.length === 0) pendingTarget = null;
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    if (pendingTarget !== null) {
      pendingAge += 1;
      const buys = buysToward(state, pendingTarget);
      if (buys.length === 0 || pendingAge > MAX_BUY_RETRIES) pendingTarget = null;
      return buys.slice(0, state.hello.caps.max_orders_per_bar);
    }

    return [];
  },
});
