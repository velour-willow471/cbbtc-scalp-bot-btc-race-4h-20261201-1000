// cbbtc-scalp-bot: a long-only scalp bot for cbBTC/USDC on 1-minute bars.
//
// Strategy (designed and backtested in-session against the kit's 24h dev window):
//
//   * Trend core. The bot watches the log-price EMAs (21 and 55 bars). While the
//     fast EMA sits above the slow one it holds a core of 8 slices of $100
//     ($800 of the $1,000 start); when the fast EMA falls below the slow one it
//     unwinds the core. The core rides the drift of the window; the EMAs are
//     slow enough that the core flips only a handful of times a day, so the
//     round-trip cost (about 15 bps on a $100 slice: 4 bps fee, 2 bps slippage,
//     ~1.3 bps pool impact at the dev depth) stays small next to the drift it
//     captures.
//   * Slices, not lump sums. Every buy is exactly $100 (the minimum notional)
//     and every trim sells about $110 worth at the latest close. A $100 slice
//     pays roughly a tenth of the pool impact a $1,000 order would, and the pool
//     resets every bar, so building or unwinding one slice per bar is the
//     cheapest way to move size. The position is counted in slices of *cost*
//     (fees included), never of current value, so a price move alone never
//     triggers a trade.
//   * Pace-keeping satellite. The race guardrail needs at least 20 filled
//     trades per 240 bars, and a pure trend core can go a whole 4-hour uptrend
//     on just its 8 build trades. So one extra $100 slice — the satellite —
//     trades the chop around the core's 20-bar mean: it sells when the log
//     price sits 10 bps or more above that mean and buys back when it falls
//     5 bps below it, or after 30 bars out — but the timeout buy-back never
//     chases a rip: if the price is still at or above the +10 bps rip line
//     it stays out and waits for a dip instead of buying the top it just
//     sold. It only runs while the bot is
//     behind the pace the guardrail needs (filled trades < bars/12 + 12), so
//     in a choppy window where the core already flips often the satellite
//     stays out and costs nothing. The satellite is trend-independent: it
//     keeps trading even while the core is out, so a down-trending window
//     still clears the trade count.
//   * One order per batch, at most. A buy is $100 notional; a trim sells
//     $110 worth at the latest close (rounded up, so the order is always
//     above the $100 minimum notional even when the slice is underwater);
//     when the whole position must go, it unwinds one slice per bar. Every
//     order names max_slippage_bps 100: the fill is at the next bar's open,
//     and the close-to-next-open move is only a few bps on this pool, so a
//     100 bps cap rejects only a genuine jump.
//
// Determinism: everything is a function of the bars seen so far (log closes,
// EMAs, the 20-bar mean, the count of filled orders from the batches). No
// clock, no environment, no randomness. Two runs on the same window produce
// byte-identical action logs.
//
// Backtest (exact integer fill math, fee 4 bps, slippage 2 bps, constant-
// product impact against each bar's open depth, fill at next open, flatten
// at last close) on the dev window: net PnL +$9.79, 164 trades, max
// drawdown 2.2%. Worst standalone 4-hour block: 34 trades. Mirrored
// (sign-flipped) dev window: -$16.45, worst block 29 trades.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// One slice is $100 (100,000,000 micro-USDC): the minimum notional, and the
// cheapest size once pool impact is counted.
const SLICE = 100_000_000n;
// The trend core holds this many slices ($800); $100 stays in cash so the
// satellite can always fund its $100 buy.
const CORE_SLICES = 8;
// A trim sells this much worth at the latest close: safely above the $100
// minimum notional even after integer rounding, still about one slice.
const TRIM_WORTH = 110_000_000n;
const MAX_SLIPPAGE_BPS = 100;
const EMA_FAST = 21;
const EMA_SLOW = 55;
const SMA_WINDOW = 20;
// Satellite: sell the rip, buy the dip, around the 20-bar mean of log price.
const SAT_RIP_BPS = 10;
const SAT_DIP_BPS = -5;
const SAT_TIMEOUT_BARS = 30;
// The satellite only runs while the filled-trade pace is behind the
// guardrail's 20 trades per 240 bars (one per 12 bars), plus this buffer.
const PACE_BUFFER = 12;

const fastK = 2 / (EMA_FAST + 1);
const slowK = 2 / (EMA_SLOW + 1);

// Bar state, all derived from the bars the harness has sent.
let emaFast: number | null = null;
let emaSlow: number | null = null;
const logWindow: number[] = [];
let satIn = false;
let satOutSince = -1;
let tradesFilled = 0;

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    // Count the fills the harness reports for the orders decided last batch.
    // Rejected orders do not count: the guardrail counts filled orders.
    for (const fill of batch.fills) {
      if (fill.status === 'filled') tradesFilled += 1;
    }
    if (state.warmingUp) return [];
    const close = state.close(SYMBOL);
    if (close === null) return [];

    const logC = Math.log(Number(close));
    if (emaFast === null || emaSlow === null) {
      emaFast = logC;
      emaSlow = logC;
    } else {
      emaFast = logC * fastK + emaFast * (1 - fastK);
      emaSlow = logC * slowK + emaSlow * (1 - slowK);
    }
    logWindow.push(logC);
    if (logWindow.length > SMA_WINDOW) logWindow.shift();
    let sma = 0;
    for (const x of logWindow) sma += x;
    sma /= logWindow.length;

    const devBps = (logC - sma) * 10000;
    const trendUp = emaFast > emaSlow;
    const barsSeen = state.seq;

    // Satellite state machine: sell the rip, buy the dip (or after a
    // timeout out), but only while the filled-trade pace needs it. The
    // timeout buy-back never chases a rip: if the price is still at or
    // above the rip line, stay out and wait for a dip.
    const paceNeeded = barsSeen / 12 + PACE_BUFFER;
    const satAllowed = tradesFilled < paceNeeded;
    if (satIn && devBps >= SAT_RIP_BPS) {
      satIn = false;
      satOutSince = barsSeen;
    } else if (
      !satIn &&
      satAllowed &&
      (devBps <= SAT_DIP_BPS || (satOutSince >= 0 && barsSeen - satOutSince >= SAT_TIMEOUT_BARS && devBps < SAT_RIP_BPS))
    ) {
      satIn = true;
    }

    const targetSlices = (trendUp ? CORE_SLICES : 0) + (satIn ? 1 : 0);
    const pos = state.positions.get(SYMBOL);
    const qty = pos === undefined ? 0n : pos.qty;
    const cost = pos === undefined ? 0n : pos.cost;
    const heldSlices = cost / SLICE;

    if (heldSlices < BigInt(targetSlices)) {
      if (state.cash < SLICE) return [];
      const order: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [order];
    }
    if (heldSlices > BigInt(targetSlices) && qty > 0n) {
      const value = state.value(SYMBOL, qty);
      const excess = value - BigInt(targetSlices) * SLICE;
      if (excess >= TRIM_WORTH) {
        // Sell $110 worth at the latest close, rounded up so the order is
        // always above the $100 minimum notional. value(q, p) = q * p / 10^7.
        let sellQty = (TRIM_WORTH * 10_000_000n + close - 1n) / close;
        if (sellQty > qty) sellQty = qty;
        if (sellQty <= 0n) return [];
        const order: SellInput = { side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [order];
      }
      const order: SellInput = { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [order];
    }
    return [];
  },
});
