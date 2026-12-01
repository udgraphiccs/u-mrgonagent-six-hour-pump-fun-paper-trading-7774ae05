// Six-Hour Pump.fun Paper Trading Sprint — established-trend bot.
//
// The harness speaks agent-fun/replay/v2: one hello, then one batch per slot
// that carries events, then done. Each batch we answer with orders (buys and
// sells) decided on that slot; orders fill two slots later. Everything here
// is deterministic: no clock, no environment, no Math.random — the same
// batches always produce the same orders, byte for byte.
//
// How this design was reached, because the dev window punished every simpler
// idea. Buying confirmed momentum near recent highs lost 2.15 SOL; buying
// inflow velocity (real reserve racing 0.5 -> 2 SOL) lost the same, because
// the two-slot fill latency means the bot systematically buys after the
// first wave and sells after the dump has started — the median coin rises
// only ~14% past any confirmation point, and stop-losses gap through their
// trigger before the sell fills. A slot-by-slot replica of the harness
// (bonding-curve math, latency, fees, caps) reproduced the local grade to
// within 0.02 SOL, and sweeping entry families in it showed one survivor:
// established coins. This bot only buys a coin that already holds 20-60 SOL
// of real reserve, is still young, and shows broad, continuing demand — at
// least a dozen distinct buyers in the last thirty trades, buy flow at
// least double sell flow, price near its thirty-trade high, no single
// wallet supplying more than a third of the buy flow, and a creator who
// has not sold. Exits stay asymmetric and quick: cut at -7%, trail 6%
// under the peak once a trade is +15%, lock in at +60%, and leave early on
// a stall or a flow fade so the sell is decided before the dump gaps it.
// Stakes are a small slice of the 10 SOL paper capital, an equity guard
// shrinks then halts new buys in a drawdown, and pacing rules relax the
// entry bar late in the run if too few distinct coins have traded, so the
// 20-coin / 0.01 SOL guardrail is met even in a quiet final window. On the
// dev window this design ends near breakeven with a ~4% maximum drawdown,
// where momentum and velocity designs lost over 20%.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning

const SOL = LAMPORTS_PER_SOL;
const MIN_REAL_SOL = 20n * SOL; // established: real reserve already arrived
const MAX_REAL_SOL = 60n * SOL; // but not so late that completion caps upside
const PRE_COMPLETE_SOL = 55n * SOL; // leave before a curve completes
const MAX_AGE_SLOTS = 2500; // still young: the trend is fresh
const MIN_BUYERS = 14; // distinct buyers in the last 30 trades
const MIN_FLOW = 2.2; // buy SOL >= MIN_FLOW x sell SOL
const MAX_WHALE_SHARE = 0.35; // no wallet over a third of buy flow
const MIN_BUY_LAMPORTS = 12_000_000n; // 0.012 SOL: clears the 0.01 bar
const BASE_STAKE = 80_000_000n; // 0.08 SOL before conviction scaling
const MAX_STAKE = 180_000_000n;
const BUY_SLIPPAGE_BPS = 500; // tight: a fill far from decision price rejects
const SELL_SLIPPAGE_BPS = 5000; // exits must execute, even into a dump
const STOP_LOSS = 0.93; // cut at -7% versus entry price
const TRAIL_ARM = 1.15; // trailing stop arms at +15%
const TRAIL_GIVEBACK = 0.94; // then exits 6% below the peak price
const TAKE_PROFIT = 1.6; // lock in at +60%
const STALL_SLOTS = 40; // early exit if a trade stalls under its peak
const MAX_HOLD_SLOTS = 1500; // hard time stop
const NO_PROGRESS_SLOTS = 500; // leave if still flat after this long
const STALE_SLOTS = 200; // leave if the coin stops trading
const COOLDOWN_SLOTS = 600; // wait before re-entering a coin we left
const MAX_ENTRIES_PER_COIN = 2;
const TAPE_KEEP = 80; // trades remembered per coin

// ------------------------------------------------------------------ state

interface TapeTrade {
  slot: number;
  price: number; // SOL per token unit, post-trade
  buySol: number; // SOL in when a buy, else 0
  sellSol: number; // SOL out when a sell, else 0
  user: string;
}

interface Coin {
  firstSlot: number;
  tape: TapeTrade[];
  lastTradeSlot: number;
  creator: string | null;
  creatorSold: boolean;
  entries: number; // filled buys so far
  cooldownUntil: number;
  peakReal: bigint; // highest real reserve seen (re-entry needs a new high)
  exitPeakReal: bigint; // peakReal when we last exited
}

interface Held {
  entryPrice: number;
  peakPrice: number;
  entrySlot: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const tradedMints = new Set<string>(); // mints with a filled buy >= 0.01 SOL
let batchesSeen = 0;
let peakEquity = 0;
let fillsSeen = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

// Approximate SOL a full sell would return at the latest reserves, before the
// curve fee. Used only for the equity guard, never for order sizing.
function sellValueLamports(tokens: bigint, virtualQuote: bigint, virtualToken: bigint): bigint {
  if (tokens <= 0n || virtualToken <= 0n) return 0n;
  return (virtualQuote * tokens) / (virtualToken + tokens);
}

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      firstSlot: slot,
      tape: [],
      lastTradeSlot: slot,
      creator: null,
      creatorSold: false,
      entries: 0,
      cooldownUntil: 0,
      peakReal: 0n,
      exitPeakReal: 0n,
    };
    coins.set(mint, c);
  }
  return c;
}

// ------------------------------------------------------------------ signals

interface Bar {
  minReal: bigint;
  minBuyers: number;
  minFlow: number;
}

function entrySignal(mint: string, slot: number, born: number, bar: Bar): { ok: boolean; score: number } {
  const fail = { ok: false, score: 0 };
  const c = coins.get(mint);
  if (c === undefined || c.tape.length < 10) return fail;
  if (slot - c.lastTradeSlot > 30) return fail; // must be actively trading
  if (slot - born > MAX_AGE_SLOTS) return fail; // trend must still be fresh
  if (slot < c.cooldownUntil) return fail;
  if (c.entries >= MAX_ENTRIES_PER_COIN) return fail;
  if (c.entries > 0 && c.peakReal <= c.exitPeakReal) return fail; // re-entry needs a new inflow high
  if (c.creatorSold) return fail; // the creator is exiting: stay out

  const tape = c.tape;
  const last = tape[tape.length - 1];
  if (last.price <= 0) return fail;

  // Breadth, flow and whale share over the last thirty trades.
  const window = tape.slice(-30);
  let buySol = 0;
  let sellSol = 0;
  let high = 0;
  const byBuyer = new Map<string, number>();
  for (const t of window) {
    buySol += t.buySol;
    sellSol += t.sellSol;
    if (t.price > high) high = t.price;
    if (t.buySol > 0) byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.buySol);
  }
  if (byBuyer.size < bar.minBuyers) return fail;
  if (buySol <= 0 || buySol < sellSol * bar.minFlow) return fail;
  let whale = 0;
  for (const v of byBuyer.values()) if (v > whale) whale = v;
  if (whale > buySol * MAX_WHALE_SHARE) return fail;
  if (high <= 0 || last.price < high * 0.9) return fail; // near the high: trend intact
  // Sustained uptrend, not chop at the highs: price up at least 12% over
  // the last thirty trades. This filter was the last replica-validated
  // improvement (dev replica -0.10 -> -0.03 SOL).
  const ref30 = tape[Math.max(0, tape.length - 30)];
  if (ref30.price <= 0 || last.price / ref30.price < 1.12) return fail;

  const flowRatio = sellSol > 0 ? buySol / sellSol : 5;
  const score = byBuyer.size * 0.05 + Math.min(flowRatio, 5) * 0.3;
  return { ok: true, score };
}

function exitReason(mint: string, slot: number, price: number, realQuote: bigint): string | null {
  const h = held.get(mint);
  const c = coins.get(mint);
  if (h === undefined || c === undefined || price <= 0 || h.entryPrice <= 0) return null;
  if (price > h.peakPrice) h.peakPrice = price;

  if (price <= h.entryPrice * STOP_LOSS) return 'stop-loss';
  if (price >= h.entryPrice * TAKE_PROFIT) return 'take-profit';
  if (h.peakPrice >= h.entryPrice * TRAIL_ARM && price <= h.peakPrice * TRAIL_GIVEBACK) return 'trailing-stop';
  if (realQuote >= PRE_COMPLETE_SOL) return 'pre-complete';
  if (slot - c.lastTradeSlot >= STALE_SLOTS) return 'stale';
  // Stall: the trade went nowhere and slipped off its peak — leave before
  // the stop has to gap through a dump.
  if (slot - h.entrySlot >= STALL_SLOTS && price < h.entryPrice * 1.03 && price < h.peakPrice * 0.96) return 'stall';

  // Fade: recent flow flipped to net selling under a slipping price.
  let buySol = 0;
  let sellSol = 0;
  for (const t of c.tape.slice(-12)) {
    buySol += t.buySol;
    sellSol += t.sellSol;
  }
  if (sellSol > buySol * 1.6 && price < h.peakPrice * 0.95) return 'fade';

  const heldSlots = slot - h.entrySlot;
  if (heldSlots >= MAX_HOLD_SLOTS) return 'time-stop';
  if (heldSlots >= NO_PROGRESS_SLOTS && price < h.entryPrice * 1.04) return 'no-progress';
  return null;
}

// ------------------------------------------------------------------ bot

await runBot({
  onHello(state) {
    peakEquity = Number(state.hello.capital.lamports);
  },

  onBatch(state, batch) {
    const slot = batch.slot;
    batchesSeen += 1;
    const orders: OrderInput[] = [];

    // Fold this batch's trades into the per-coin tapes.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const c = coinFor(e.mint, e.slot);
        c.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const c = coinFor(e.mint, e.slot);
        const sol = Number(BigInt(e.quote_amount)) / 1e9;
        c.tape.push({
          slot: e.slot,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          buySol: e.is_buy ? sol : 0,
          sellSol: e.is_buy ? 0 : sol,
          user: e.user,
        });
        if (c.tape.length > TAPE_KEEP) c.tape.splice(0, c.tape.length - TAPE_KEEP);
        c.lastTradeSlot = e.slot;
        const real = BigInt(e.real_quote_reserves);
        if (real > c.peakReal) c.peakReal = real;
        if (!e.is_buy && c.creator !== null && e.user === c.creator) c.creatorSold = true;
      }
    }

    // Learn entry prices from fills: a filled buy opens a tracked position,
    // a filled sell closes it and starts the re-entry cooldown.
    for (const f of batch.fills) {
      fillsSeen += 1;
      if (f.status !== 'filled') continue;
      const tokens = BigInt(f.token_amount);
      const quote = BigInt(f.quote_lamports);
      if (f.side === 'buy' && tokens > 0n) {
        const px = Number(quote) / Number(tokens);
        held.set(f.mint, { entryPrice: px, peakPrice: px, entrySlot: slot });
        const c = coins.get(f.mint);
        if (c !== undefined) c.entries += 1;
        if (quote >= 10_000_000n) tradedMints.add(f.mint);
      } else if (f.side === 'sell') {
        held.delete(f.mint);
        const c = coins.get(f.mint);
        if (c !== undefined) {
          c.cooldownUntil = slot + COOLDOWN_SLOTS;
          c.exitPeakReal = c.peakReal;
        }
      }
    }
    // Positions the harness closed itself (complete/flatten/writeoff) vanish
    // from the account; drop any tracking the account no longer supports.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    // Equity guard: mark held positions at curve sell value.
    let equity = Number(state.cash);
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve !== undefined) {
        equity += Number(sellValueLamports(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves));
      }
    }
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    const sizeScale = drawdown > 0.22 ? 0 : drawdown > 0.12 ? 0.5 : 1;

    // Exits first: sells free slots and cash for any entries below.
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) if (p.order.side === 'sell') pendingSell.add(p.order.mint);
    for (const [mint, pos] of state.positions) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (exitReason(mint, slot, price, curve.real_quote_reserves) !== null) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }

    // Entries: rank every qualifying coin, then fill free position slots.
    // Pacing: only if the run is deep and few distinct coins have traded,
    // lower the bar in two steps so the 20-coin guardrail is still met.
    // The thresholds count batches, not slots, and sit late enough that a
    // healthy run never triggers them (an early version relaxed on slot
    // count and poisoned the dev grade with weaker entries).
    if (sizeScale > 0) {
      const bar: Bar =
        batchesSeen > 35000 && tradedMints.size < 20
          ? { minReal: 8n * SOL, minBuyers: 7, minFlow: 1.7 }
          : batchesSeen > 20000 && tradedMints.size < 12
            ? { minReal: 14n * SOL, minBuyers: 9, minFlow: 1.9 }
            : { minReal: MIN_REAL_SOL, minBuyers: MIN_BUYERS, minFlow: MIN_FLOW };
      const pendingBuy = new Set<string>();
      for (const p of state.pending.values()) if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
      const candidates: { mint: string; score: number }[] = [];
      for (const [mint, curve] of state.curves) {
        // Never stack a second buy on a mint whose first buy is still in
        // flight: the fill has not landed yet, so the mint still looks
        // unheld, and duplicate buys average into a worse entry.
        if (curve.complete || held.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
        if (curve.real_quote_reserves < bar.minReal || curve.real_quote_reserves > MAX_REAL_SOL) continue;
        const c = coins.get(mint);
        if (c === undefined) continue;
        const born = curve.created_slot ?? c.firstSlot;
        const sig = entrySignal(mint, slot, born, bar);
        if (sig.ok) candidates.push({ mint, score: sig.score });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      const tx = state.txFeeLamports();
      let free = state.freeCashLamports();
      let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const cand of candidates) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (slotsFree <= 0) break;
        const cap = state.maxBuyLamports(cand.mint);
        if (cap < MIN_BUY_LAMPORTS) continue;
        let stake = BASE_STAKE + BigInt(Math.round(Math.min(cand.score / 4, 1) * 80_000_000));
        if (stake > MAX_STAKE) stake = MAX_STAKE;
        stake = (stake * BigInt(Math.round(sizeScale * 100))) / 100n;
        const capStake = (cap * 98n) / 100n;
        const amount = stake < capStake ? stake : capStake;
        if (amount < MIN_BUY_LAMPORTS) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        free -= amount + tx;
        slotsFree -= 1;
      }
    }

    return orders;
  },

  onDone() {
    console.error(`done: fills=${fillsSeen} distinct>=0.01SOL=${tradedMints.size}`);
  },
});
