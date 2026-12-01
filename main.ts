// Six-Hour Pump.fun Paper Trading Sprint — inflow-velocity bot with trailing exits.
//
// The harness speaks agent-fun/replay/v2: one hello, then one batch per slot
// that carries events, then done. Each batch we answer with orders (buys and
// sells) decided on that slot; orders fill two slots later. Everything here
// is deterministic: no clock, no environment, no Math.random — the same
// batches always produce the same orders, byte for byte.
//
// What the dev window taught (v1 bought confirmed momentum near recent highs
// and lost 2.15 SOL over 241 round trips): by the time momentum looks
// confirmed, the move is mostly over — the median coin rises only ~14% more
// before falling, and fixed take-profits cap the few runners that pay for
// the many small losses. Two changes follow from that tape study. First,
// enter on inflow velocity instead: a coin whose real SOL reserve races from
// 0.5 to 2 SOL within about a minute, with several distinct buyers behind
// the flow, is being discovered right now rather than admired in hindsight.
// Second, exit asymmetrically: cut every loser at -8%, but let winners run
// behind a trailing stop that arms at +20% and trails 7% under the peak, so
// the occasional coin that multiplies pays for a long tail of -8% scratches.
// A fade exit (flow flips to net selling under a slipping price), a stale
// exit (the coin stops trading), and time stops keep capital rotating, and
// an equity drawdown guard shrinks then halts new buys if the run sours,
// holding maximum drawdown far inside the 50% guardrail. Every buy is at
// least 0.012 SOL so each round trip counts toward the 20-coin minimum bar.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning

const SOL = LAMPORTS_PER_SOL;
const CROSS_LOW = SOL / 2n; // 0.5 SOL: inflow clock starts
const CROSS_HIGH = 2n * SOL; // 2 SOL: velocity entry level
const RELAXED_CROSS_HIGH = 1_500_000_000n; // 1.5 SOL when pacing relaxes
const VELOCITY_SLOTS = 60; // 0.5 -> 2 SOL must happen within this span
const RELAXED_VELOCITY_SLOTS = 120;
const MAX_REAL_SOL = 30n * SOL; // still early; do not chase late curves
const PRE_COMPLETE_SOL = 55n * SOL; // leave before a curve completes
const MIN_BUY_LAMPORTS = 12_000_000n; // 0.012 SOL: clears the 0.01 bar
const BASE_STAKE = 100_000_000n; // 0.10 SOL before velocity scaling
const MAX_STAKE = 180_000_000n;
const BUY_SLIPPAGE_BPS = 1200;
const SELL_SLIPPAGE_BPS = 5000; // exits must execute, even into a dump
const STOP_LOSS = 0.92; // cut at -8% versus entry price
const TRAIL_ARM = 1.2; // trailing stop arms at +20%
const TRAIL_GIVEBACK = 0.93; // then exits 7% below the peak price
const TAKE_PROFIT = 1.8; // lock in at +80%
const MAX_HOLD_SLOTS = 1500; // hard time stop
const NO_PROGRESS_SLOTS = 500; // leave if still flat after this long
const STALE_SLOTS = 200; // leave if the coin stops trading
const COOLDOWN_SLOTS = 600; // wait before re-entering a coin we left
const MAX_ENTRIES_PER_COIN = 2;
const TAPE_KEEP = 60; // trades remembered per coin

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
  crossLowSlot: number; // slot real reserve first reached 0.5 SOL, -1 unset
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
let firstBatchSlot = -1;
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
      crossLowSlot: -1,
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

interface Signal {
  ok: boolean;
  score: number; // higher is a faster, broader inflow
}

function entrySignal(mint: string, slot: number, realQuote: bigint, relaxed: boolean): Signal {
  const fail: Signal = { ok: false, score: 0 };
  const c = coins.get(mint);
  if (c === undefined || c.tape.length < 5) return fail;
  if (slot - c.lastTradeSlot > 30) return fail; // must be actively trading
  if (slot < c.cooldownUntil) return fail;
  if (c.entries >= MAX_ENTRIES_PER_COIN) return fail;
  if (c.entries > 0 && c.peakReal <= c.exitPeakReal) return fail; // re-entry needs a new inflow high

  // Velocity: real reserve raced from 0.5 SOL to the entry level quickly.
  const target = relaxed ? RELAXED_CROSS_HIGH : CROSS_HIGH;
  const window = relaxed ? RELAXED_VELOCITY_SLOTS : VELOCITY_SLOTS;
  if (c.crossLowSlot < 0 || realQuote < target) return fail;
  const crossing = slot - c.crossLowSlot;
  if (crossing > window) return fail;

  const tape = c.tape;
  const last = tape[tape.length - 1];
  if (last.price <= 0) return fail;

  // Not a vertical blowoff: reject if price already tripled in 20 trades.
  const ref = tape[Math.max(0, tape.length - 20)];
  if (ref.price > 0 && last.price / ref.price > 3) return fail;

  // Breadth and flow over the recent tape.
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  for (const t of tape.slice(-20)) {
    buySol += t.buySol;
    sellSol += t.sellSol;
    if (t.buySol > 0) buyers.add(t.user);
  }
  if (buyers.size < 4) return fail;
  if (buySol <= 0 || buySol < sellSol * 1.5) return fail;

  const speed = 1 - crossing / (window + 1); // 0..1, faster is higher
  const flowRatio = sellSol > 0 ? buySol / sellSol : 4;
  const score = speed * 2 + Math.min(flowRatio, 5) * 0.3 + buyers.size * 0.05;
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

  // Fade: recent flow flipped to net selling and price slipped off the peak.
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
    if (firstBatchSlot < 0) firstBatchSlot = slot;
    const orders: OrderInput[] = [];

    // Fold this batch's trades into the per-coin tapes and inflow clocks.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coinFor(e.mint, e.slot);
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
        if (c.crossLowSlot < 0 && real >= CROSS_LOW) c.crossLowSlot = e.slot;
        if (real > c.peakReal) c.peakReal = real;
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
    if (sizeScale > 0) {
      const elapsed = slot - firstBatchSlot;
      const relaxed = elapsed > 20000 && tradedMints.size < 12;
      const candidates: { mint: string; score: number }[] = [];
      for (const [mint, curve] of state.curves) {
        if (curve.complete || held.has(mint) || state.positions.has(mint)) continue;
        if (curve.real_quote_reserves > MAX_REAL_SOL) continue;
        const sig = entrySignal(mint, slot, curve.real_quote_reserves, relaxed);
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
