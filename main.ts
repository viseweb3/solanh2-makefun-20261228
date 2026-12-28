// Slow-trend momentum rotation on hourly Solana bars (paper only).
// Hello arrives first, then one batch per bar; every batch gets an
// orders reply. This variant leans on longer lookbacks (8h/16h/32h)
// and a slower EMA pair (9/26) than a sprint bot would, trades only
// names in an established uptrend, and keeps total exposure under
// half of equity. The point is beating buy-and-hold: sit mostly in
// cash through a falling window, ride the strongest names through a
// rising one, and let stops/trailing exits cut what turns.
import { runBars } from './vendor/makefun-bars.ts';
import type { OrderInput } from './vendor/makefun-bars.ts';

const FAST = 9;
const SLOW = 26;
const FLOOR = 0.024;
const TOP_K = 3;
const CAP = 0.12;
const EXPOSURE = 0.30;
const REBALANCE_EVERY = 12;
const STOP = 0.024;
const TRAIL_ARM = 0.055;
const TRAIL_GIVEBACK = 0.028;
const SLIPPAGE_BPS = 300; // hourly memecoin bars can gap hard at the open

const history = new Map<string, number[]>();
const entryRef = new Map<string, number>();
const peakRef = new Map<string, number>();
let ordersPlaced = 0;
let tradableBars = 0;

function emaOf(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let acc = values[0]!;
  for (let i = 1; i < values.length; i++) acc += k * (values[i]! - acc);
  return acc;
}

function change(values: number[], bars: number): number {
  const n = values.length;
  return n > bars ? values[n - 1]! / values[n - 1 - bars]! - 1 : 0;
}

function hourlyVol(values: number[]): number {
  const window = values.slice(-25);
  if (window.length < 6) return 0.02;
  const rets = window.slice(1).map((v, i) => v / window[i]! - 1);
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  return Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
}

await runBars({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const price = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      const series = history.get(bar.symbol) ?? [];
      series.push(price);
      if (series.length > 180) series.shift();
      history.set(bar.symbol, series);
    }
    if (state.warmingUp) return orders;
    tradableBars++;

    const equityUsd = Number(state.equity) / 1e6;
    const heldValue = new Map<string, number>();
    for (const [symbol, pos] of state.positions) {
      heldValue.set(symbol, Number(state.value(symbol, pos.qty)) / 1e6);
    }

    // Per-bar risk exits.
    const exited = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      const series = history.get(symbol);
      if (!series?.length) continue;
      const price = series[series.length - 1]!;
      if (!entryRef.has(symbol)) {
        entryRef.set(symbol, price);
        peakRef.set(symbol, price);
      }
      const peak = Math.max(peakRef.get(symbol)!, price);
      peakRef.set(symbol, peak);
      const entry = entryRef.get(symbol)!;
      const stoppedOut = price <= entry * (1 - STOP);
      const trailedOut = peak >= entry * (1 + TRAIL_ARM) && price <= peak * (1 - TRAIL_GIVEBACK);
      if (stoppedOut || trailedOut) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        exited.add(symbol);
        entryRef.delete(symbol);
        peakRef.delete(symbol);
      }
    }
    for (const symbol of [...entryRef.keys()]) {
      if (!state.positions.has(symbol)) {
        entryRef.delete(symbol);
        peakRef.delete(symbol);
      }
    }

    if (tradableBars % REBALANCE_EVERY !== 1 && tradableBars !== 2) {
      ordersPlaced += orders.length;
      return orders;
    }

    // Rank gated names by volatility-penalised momentum.
    const ranked: { symbol: string; score: number }[] = [];
    for (const [symbol, series] of history) {
      if (series.length < SLOW + 2) continue;
      const price = series[series.length - 1]!;
      const tail = series.slice(-48);
      const fast = emaOf(tail, FAST);
      const slow = emaOf(tail, SLOW);
      if (fast <= slow || price <= slow) continue;
      const momentum = 0.30 * change(series, 8) + 0.40 * change(series, 16) + 0.30 * change(series, 32);
      ranked.push({ symbol, score: momentum - 0.5 * hourlyVol(series) });
    }
    ranked.sort((a, b) => b.score - a.score);

    let chosen = ranked.filter((c) => c.score > FLOOR).slice(0, TOP_K);
    let forced = false;
    if (chosen.length === 0 && ordersPlaced < 10 && tradableBars > 40 && ranked.length > 0) {
      chosen = ranked.slice(0, 2);
      forced = true;
    }

    const targetUsd = new Map<string, number>();
    const scoreSum = chosen.reduce((a, c) => a + Math.max(c.score, 0.004), 0);
    for (const c of chosen) {
      const weight = forced ? 0.08 : Math.min(CAP, EXPOSURE * Math.max(c.score, 0.004) / scoreSum);
      targetUsd.set(c.symbol, weight * equityUsd);
    }

    for (const [symbol, pos] of state.positions) {
      if (exited.has(symbol)) continue;
      const want = targetUsd.get(symbol) ?? 0;
      const have = heldValue.get(symbol) ?? 0;
      if (want === 0) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      } else if (have > want * 1.4) {
        const qty = (pos.qty * BigInt(Math.floor((have - want) * 1e6)))
          / BigInt(Math.max(1, Math.floor(have * 1e6)));
        if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
      }
    }

    let cashUsd = Number(state.cash) / 1e6;
    for (const c of chosen) {
      if (exited.has(c.symbol)) continue;
      const have = heldValue.get(c.symbol) ?? 0;
      const room = Number(state.weightRoom(c.symbol)) / 1e6;
      const spend = Math.min((targetUsd.get(c.symbol) ?? 0) - have, cashUsd * 0.98, room);
      if (spend < 25) continue;
      orders.push({
        side: 'buy',
        symbol: c.symbol,
        notional_quote_units: BigInt(Math.floor(spend * 1e6)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      cashUsd -= spend;
    }

    ordersPlaced += orders.length;
    return orders;
  },
});
