// Early-accumulate paper-trading strategy for the agent-fun/replay/v2 harness.
//
// Idea (from studying the dev replay): a fresh pump.fun coin's whole life is
// decided in its first minute. The creator and the first buyers push the price
// up in the same slot the coin is created, the price spikes, and then it
// decays back toward its create price over minutes and never comes back. A bot
// that chases the spike buys the top: by the time its fill lands two slots
// after the decision, the move is over. The only cheap entries are the tiny
// buys the 1%-of-real-reserve cap allows while the coin is still young, so
// this bot accumulates a small position (0.02 SOL at most) in the first ~100
// slots after creation, never chases a coin that already ran more than 10%
// above its create price, and only touches a coin once five buys have shown
// up: in the dev replay, coins with 5+ early buys reach a 2x peak about half
// the time, while coins without that flow almost never run. It then waits
// patiently: it banks half the position
// on a small bounce (+6%), lets the rest ride a wide trailing stop (-30% from
// its peak) for up to ~32 minutes, and otherwise sells. A sell is sized to
// fit what the coin's real SOL reserve can actually pay, and no second sell
// for the same coin goes out while one is still in flight: a dead coin's
// reserve can sit at zero for the rest of the replay, and a sell its reserve
// cannot pay would otherwise be re-sent every batch forever while the
// position blocks one of the five slots. Small size keeps the drawdown low;
// many coins keep the 20-coin guardrail in reach.
//
// Every comparison is exact bigint rational arithmetic (cross-multiplied), so
// the bot is deterministic: no clock, no randomness, no environment reads.
// Prices are bonding-curve prices: quote reserves over token reserves
// (lamports per token), and the average entry cost is cost_lamports over the
// tokens still held, both read from the harness account each batch.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// --- tunables (all in lamports / slots / basis points) -----------------------

// Most SOL spent building one coin's position.
const TARGET_PER_COIN = 20_000_000n; // 0.02 SOL
// Skip a buy smaller than this: the 105,000-lamport tx fee would eat it.
const MIN_BUY_LAMPORTS = 2_000_000n; // 0.002 SOL
// Only accumulate while the coin is this young (slots after its CreateEvent).
const ACCUMULATE_WINDOW_SLOTS = 100;
// Never start buying a coin whose price already ran this far past create.
const MAX_ENTRY_NUM = 11n; // 110%
const MAX_ENTRY_DEN = 10n;
// A coin must show at least five buys before the bot touches it: in the dev
// replay, coins with 5+ buys in their first 30 slots have a median 15-minute
// peak of 1.99x (49% reach 2x), while coins failing that have a median peak
// of 1.02x. Taking only the strong early flow cuts the bleed to near zero.
const MIN_BUYS = 5;
const MIN_REAL_QUOTE_LAMPORTS = 50_000_000n; // 0.05 SOL
// Every order pays the base fee plus the priority fee (105,000 lamports).
const TX_FEE_LAMPORTS = 105_000n;
// Exits, as gains over the average entry cost (per token held).
const TAKE_PROFIT_1_NUM = 106n; // +6%: bank half the position
const TAKE_PROFIT_1_DEN = 100n;
const TAKE_PROFIT_2_NUM = 150n; // +50%: bank the rest (after the half sale)
const TAKE_PROFIT_2_DEN = 100n;
const STOP_LOSS_NUM = 88n; // -12%: safety net (price rarely falls this far)
const STOP_LOSS_DEN = 100n;
// Sell the rest once the price falls this far below its peak since entry.
const TRAIL_NUM = 70n; // keep 70% of the peak
const TRAIL_DEN = 100n;
// Give a position at most this long before selling whatever is left.
const MAX_HOLD_SLOTS = 9000;
// Wide slippage so orders still execute while the price moves fast.
const MAX_SLIPPAGE_BPS = 5000;

// --- per-mint state ----------------------------------------------------------

interface MintTrack {
  createdSlot: number;
  createVq: bigint;
  createVt: bigint;
  trades: number;
  buys: number;
  complete: boolean;
  // SOL spent on filled buys (curve fees included, tx fees not).
  spent: bigint;
  // Slot the first buy order was sent, for the max-hold rule.
  entrySlot: number | null;
  // Highest mark price (reserves) seen since entry, for the trailing stop.
  peakVq: bigint;
  peakVt: bigint;
  halfSold: boolean;
  // True once the position is worth less than its own exit fee: the curve
  // can no longer pay enough to cover the tx fee, so no sell is ever sent
  // for this coin again (the end flatten writes it off for free instead).
  dust: boolean;
}

/** Compare a/b >= c/d without floats: a*d >= c*b. All values non-negative. */
function gteRatio(a: bigint, b: bigint, c: bigint, d: bigint): boolean {
  return a * d >= c * b;
}

/** Compare a/b <= c/d without floats: a*d <= c*b. */
function lteRatio(a: bigint, b: bigint, c: bigint, d: bigint): boolean {
  return a * d <= c * b;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function createStrategy(): Strategy {
  // First-seen order: iteration order is deterministic.
  const tracks = new Map<string, MintTrack>();

  // Mints with a sell order sent and not yet resolved. A sell whose fill has
  // not come back must not be sent again: while it is in flight the position
  // still shows in the account, so re-sending would stack duplicate sells
  // for the same tokens, and a sell a dead coin cannot pay (its real SOL
  // reserve is below the quote the tokens would fetch) would be re-sent
  // every batch forever while the position blocks one of the five slots.
  const pendingSells = new Set<string>();

  function track(mint: string): MintTrack | undefined {
    return tracks.get(mint);
  }

  function foldEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        tracks.set(e.mint, {
          createdSlot: e.slot,
          createVq: BigInt(e.virtual_quote_reserves),
          createVt: BigInt(e.virtual_token_reserves),
          trades: 0,
          buys: 0,
          complete: false,
          spent: 0n,
          entrySlot: null,
          peakVq: 0n,
          peakVt: 1n,
          halfSold: false,
          dust: false,
        });
      } else if (e.event === 'TradeEvent') {
        const t = tracks.get(e.mint);
        if (t === undefined) continue;
        t.trades += 1;
        if (e.is_buy) t.buys += 1;
      } else if (e.event === 'CompleteEvent') {
        const t = tracks.get(e.mint);
        if (t !== undefined) t.complete = true;
      }
    }
    // Filled buys count toward the per-coin target; a resolved sell (filled,
    // rejected or failed) clears the mint from the pending-sell set so the
    // next batch may try again.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') {
        const t = tracks.get(f.mint);
        if (t !== undefined) t.spent += BigInt(f.quote_lamports);
      }
      if (f.side === 'sell') pendingSells.delete(f.mint);
    }
  }

  /** Tokens to sell so the quote they fetch stays within a share of the
   * curve's real SOL reserve: a sell whose quote would exceed the real
   * reserve is rejected, so a dying coin is exited in tranches that fit
   * what the curve can actually pay. Returns 0 when nothing can be sold. */
  function sellableTokens(tokens: bigint, vq: bigint, vt: bigint, rq: bigint): bigint {
    if (tokens <= 0n || vt <= 0n || rq <= 0n) return 0n;
    // Cap the quote at 95% of the real reserve: q = t*vq/(vt+t) <= Q gives
    // t <= Q*vt/(vq-Q).
    const q = (rq * 95n) / 100n;
    if (q <= 0n || vq <= q) return 0n;
    const maxTokens = (q * vt) / (vq - q);
    if (maxTokens <= 0n) return 0n;
    return tokens < maxTokens ? tokens : maxTokens;
  }

  /** Lamports a sell of `tokens` would return after the curve fees
   * (95 bps protocol + 30 bps creator, the uniform schedule on this
   * replay). Used to decide whether a sell is worth its own tx fee. */
  function sellProceeds(tokens: bigint, vq: bigint, vt: bigint): bigint {
    if (tokens <= 0n || vt <= 0n) return 0n;
    const q = (tokens * vq) / (vt + tokens);
    if (q <= 0n) return 0n;
    const fee = (q * 95n + 9999n) / 10_000n + (q * 30n + 9999n) / 10_000n;
    return q - fee;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    foldEvents(batch);
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // --- exits ---------------------------------------------------------------
    // hello: every batch first looks at the positions it already holds.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingSells.has(mint)) continue;
      const t = track(mint);
      const curve = state.curves.get(mint);
      if (t === undefined || curve === undefined || curve.complete) continue;
      if (t.dust) continue;
      if (pos.token_amount <= 0n || pos.cost_lamports <= 0n) continue;
      // Mark price from the latest known reserves (quote over tokens).
      const vq = curve.virtual_quote_reserves;
      const vt = curve.virtual_token_reserves;
      if (vt <= 0n) continue;
      // Highest mark since entry, for the trailing stop.
      if (t.peakVq === 0n || gteRatio(vq, vt, t.peakVq, t.peakVt)) {
        t.peakVq = vq;
        t.peakVt = vt;
      }
      // Average entry cost, lamports per token still held.
      const cost = pos.cost_lamports;
      const tokens = pos.token_amount;
      // How much of the position the curve can actually pay for right now.
      const sellable = sellableTokens(tokens, vq, vt, curve.real_quote_reserves);
      if (sellable <= 0n) continue;
      // Which sell, if any, fires this batch: bank half on a small bounce,
      // else sell the rest on a big bounce, a stop, a trail, or staleness.
      let amount: bigint | null = null;
      if (!t.halfSold && gteRatio(vq, vt, cost * TAKE_PROFIT_1_NUM, tokens * TAKE_PROFIT_1_DEN)) {
        t.halfSold = true;
        const half = tokens / 2n;
        amount = half < sellable ? half : sellable;
      } else {
        const holdSlots = t.entrySlot === null ? 0 : batch.slot - t.entrySlot;
        const takeProfit2 =
          t.halfSold && gteRatio(vq, vt, cost * TAKE_PROFIT_2_NUM, tokens * TAKE_PROFIT_2_DEN);
        const stopLoss = lteRatio(vq, vt, cost * STOP_LOSS_NUM, tokens * STOP_LOSS_DEN);
        const trailed = lteRatio(vq, vt, t.peakVq * TRAIL_NUM, t.peakVt * TRAIL_DEN);
        const stale = holdSlots >= MAX_HOLD_SLOTS;
        if (takeProfit2 || stopLoss || trailed || stale) amount = sellable;
      }
      if (amount === null || amount <= 0n) continue;
      // A sell is worth sending when it either pays for its own 105,000-
      // lamport tx fee, or drains the whole remaining position and so frees
      // one of the five slots for a new coin. Anything else is dust: a
      // partial tranche that returns less than its fee, or a sell whose
      // proceeds are zero (the harness would reject it), would be re-sent
      // every batch as the curve's reserve drains toward zero, so the
      // position is never sold again (the end flatten writes it off).
      const drainsPosition = amount === tokens;
      const proceeds = sellProceeds(amount, vq, vt);
      if (proceeds <= 0n || (!drainsPosition && proceeds <= TX_FEE_LAMPORTS)) {
        t.dust = true;
        continue;
      }
      orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      pendingSells.add(mint);
    }

    // --- entries -------------------------------------------------------------
    // Positions held plus buys still in flight count against the cap.
    let committed = state.committedPositionCount();
    if (committed < state.hello.caps.max_open_positions) {
      const cands: { mint: string; rq: bigint }[] = [];
      for (const [mint, t] of tracks) {
        if (t.complete) continue;
        const age = batch.slot - t.createdSlot;
        if (age < 0 || age > ACCUMULATE_WINDOW_SLOTS) continue;
        if (t.spent >= TARGET_PER_COIN) continue;
        if (t.buys < MIN_BUYS) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (curve.real_quote_reserves < MIN_REAL_QUOTE_LAMPORTS) continue;
        // Never chase a coin that already ran past create + 10%.
        if (!lteRatio(curve.virtual_quote_reserves, curve.virtual_token_reserves,
          t.createVq * MAX_ENTRY_NUM, t.createVt * MAX_ENTRY_DEN)) continue;
        cands.push({ mint, rq: curve.real_quote_reserves });
      }
      // Strongest real reserve first; Array.sort is stable, so ties keep
      // first-seen order and the reply stays deterministic.
      cands.sort((a, b) => (a.rq > b.rq ? -1 : a.rq < b.rq ? 1 : 0));
      // Cash left after pending orders, minus what this batch's buys take
      // (each order also pays the harness tx fee).
      let remainingCash = state.freeCashLamports();
      const txFee = state.txFeeLamports();
      // Mints this batch's buys already committed (a mint held or with a buy
      // in flight already counts; only a new mint adds to the count).
      const newlyCommitted = new Set<string>();
      const alreadyCommitted = (mint: string): boolean =>
        state.positions.has(mint) ||
        [...state.pending.values()].some((p) => p.order.side === 'buy' && p.order.mint === mint) ||
        newlyCommitted.has(mint);
      for (const c of cands) {
        if (orders.length >= maxOrders) break;
        if (committed >= state.hello.caps.max_open_positions) break;
        const t = tracks.get(c.mint);
        if (t === undefined) continue;
        const cap = state.maxBuyLamports(c.mint);
        let size = TARGET_PER_COIN - t.spent;
        if (size > cap) size = cap;
        if (size < MIN_BUY_LAMPORTS) continue;
        if (size + txFee > remainingCash) continue;
        remainingCash -= size + txFee;
        if (!alreadyCommitted(c.mint)) {
          newlyCommitted.add(c.mint);
          committed += 1;
        }
        if (t.entrySlot === null) t.entrySlot = batch.slot;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: size, max_slippage_bps: MAX_SLIPPAGE_BPS });
        committed += 1;
      }
    }

    return orders;
  }

  return { onBatch };
}
