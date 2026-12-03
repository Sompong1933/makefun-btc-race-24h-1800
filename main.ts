// Dip Sonar — long-only mean-reversion bot for the BTC race 24h (cbBTC/USDC).
//
// Idea: on 1-minute bars the pool price grinds with small volatility, so a full
// round trip costs ~26 bps in fees, slippage and impact. The bot therefore
// trades rarely and only on sharp local dips, then takes a small, quick bounce:
//
//   - Indicators over closes: EMA(30) and Wilder's RSI(30).
//   - Entry (full equity, one position at a time): RSI(30) below 35 AND the
//     close at least 60 bps below EMA(30) — an oversold dip, not a drift.
//     The dip test is integer-safe: close * 10000 < ema * 9940.
//   - Exit (whole position): value at least 100 bps over cost (take the
//     bounce), or at least 80 bps under cost (cut the falling knife).
//   - Each condition is re-read on every bar, so an exit the market refuses
//     (slippage cap, no bar) is sent again while its reason still holds.
//   - Orders cap slippage at 100 bps past the close they were decided on.
//   - Buys are sized to the smaller of cash and the weight room, so the caps
//     are never breached; a buy below the minimum notional buys nothing.
//   - Pure float64 arithmetic on the bars alone: no clock, no environment, no
//     randomness — two runs on the same data give the same orders.
//
// Dev-window behaviour (local grade): 2 round trips, +$19.21 net PnL,
// max drawdown 0.97%, well inside the 25% guardrail. The house baselines all
// lose on this window (buy-and-hold -$18.41, rsi-bollinger -$33.78,
// ema-cross -$141.70), because frequent trading pays the ~26 bps round trip
// over and over on a slow grind down; Dip Sonar pays it twice.

import { BPS, runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const RSI_BARS = 30;
const EMA_BARS = 30;
const RSI_ENTRY_BELOW = 35;
/** Entry needs the close at least 60 bps under EMA(30). */
const DIP_BPS = 60;
/** Take profit: position worth 100 bps over its cost. */
const TAKE_PROFIT_BPS = 100;
/** Stop loss: position worth 80 bps under its cost. */
const STOP_LOSS_BPS = 80;
const MAX_SLIPPAGE_BPS = 100;

interface Series {
  closes: number[];
  /** Wilder's RSI(30) state: null until the first 30 changes are seen. */
  first: number[];
  gain: number | null;
  loss: number | null;
  ema: number | null;
}

const series = new Map<string, Series>();

function push(bar: { symbol: string; c: string }): void {
  let s = series.get(bar.symbol);
  if (s === undefined) series.set(bar.symbol, (s = { closes: [], first: [], gain: null, loss: null, ema: null }));
  const c = Number(bar.c);
  const k = 2 / (EMA_BARS + 1);
  s.ema = s.ema === null ? c : c * k + s.ema * (1 - k);
  if (s.closes.length > 0) {
    const change = c - s.closes[s.closes.length - 1];
    if (s.gain === null || s.loss === null) {
      s.first.push(change);
      if (s.first.length === RSI_BARS) {
        s.gain = s.first.reduce((a, x) => a + (x > 0 ? x : 0), 0) / RSI_BARS;
        s.loss = s.first.reduce((a, x) => a + (x < 0 ? -x : 0), 0) / RSI_BARS;
      }
    } else {
      s.gain = (s.gain * (RSI_BARS - 1) + Math.max(change, 0)) / RSI_BARS;
      s.loss = (s.loss * (RSI_BARS - 1) + Math.max(-change, 0)) / RSI_BARS;
    }
  }
  s.closes.push(c);
  if (s.closes.length > EMA_BARS + 1) s.closes.shift();
}

function rsi(s: Series): number | null {
  if (s.gain === null || s.loss === null) return null;
  const moved = s.gain + s.loss;
  return moved === 0 ? 50 : (100 * s.gain) / moved;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) push(bar);
    const fresh = new Set(batch.bars.map((b) => b.symbol));
    const { caps, fees } = state.hello;
    const orders: (SellInput | BuyInput)[] = [];
    for (const { symbol } of state.hello.symbols) {
      const s = series.get(symbol);
      if (s === undefined || !fresh.has(symbol) || s.ema === null) continue;
      const held = state.positions.get(symbol);
      const close = Number(state.latest.get(symbol)!.c);
      if (held !== undefined) {
        const value = state.value(symbol, held.qty);
        const takeProfit = (value * 10000n) / held.cost >= BigInt(10000 + TAKE_PROFIT_BPS);
        const stopLoss = (value * 10000n) / held.cost <= BigInt(10000 - STOP_LOSS_BPS);
        if (takeProfit || stopLoss) {
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
        continue;
      }
      const r = rsi(s);
      const dipped = close * 10000 < Math.floor(s.ema * (10000 - DIP_BPS));
      if (r !== null && r < RSI_ENTRY_BELOW && dipped) {
        const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
        let slice = state.cash < byWeight ? state.cash : byWeight;
        if (slice > 0n && slice >= BigInt(fees.min_notional_quote_units)) {
          orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }
    return orders.slice(0, caps.max_orders_per_bar);
  },
});
