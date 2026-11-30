// SPDX-License-Identifier: MIT
// Momentum scalp bot for the make.fun "$2 Sprint: 6-Hour Solana Memecoin
// Paper-Trading Bot" bounty (harness pumpfun-replay/v2, protocol
// agent-fun/replay/v2).
//
// Idea, written fresh for this competition: memecoin bonding curves move in
// bursts. The bot buys a coin only while real buyers are pushing its price
// up fast (short-window momentum with buy-dominated flow), risks a small
// fixed size per coin, and exits fast — take-profit, stop-loss, a trailing
// exit off the peak, or a time-out that frees the slot for the next coin.
// Nothing here trades real money: every order is paper, inside the replay.
//
// Determinism: no clock, no environment, no Math.random. The only state is
// the replay itself (slots, reserves, fills). The same replay therefore
// produces the same orders, batch after batch.

import { runBot, LAMPORTS_PER_SOL, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------------------
// Tunables (all in lamports / slots; one Solana slot is ~0.4 s).
// ---------------------------------------------------------------------------

const BUY_SIZE = 250_000_000n; // 0.25 SOL per entry.
const MAX_SLIPPAGE_BPS = 500; // 5% — fills worse than this are rejected.

// Entry: the coin must be young, liquid enough to trade but early enough
// to still move, and rising on real buy flow.
const MAX_AGE_SLOTS = 14_400; // ~4 h since its CreateEvent.
const MIN_REAL_SOL = 1_000_000_000n; // >= 1 SOL of real reserves.
const MAX_REAL_SOL = 80_000_000_000n; // <= 80 SOL of real reserves.
const MOM_WINDOW_SLOTS = 1_250; // ~5 min lookback for the entry signal.
const LONG_WINDOW_SLOTS = 3_750; // ~15 min lookback for the exhaustion cap.
const SHORT_WINDOW_SLOTS = 250; // ~1 min lookback for the spike guard.
const MIN_MOM_GAIN = 0.06; // +6% over the ~5 min window.
const MAX_LONG_GAIN = 0.80; // skip coins already +80% over ~15 min.
const MAX_SHORT_GAIN = 0.12; // skip coins already +12% over ~1 min.
const MIN_BUY_SHARE = 0.6; // buys must be >= 60% of window volume.
const MIN_WINDOW_TRADES = 5; // at least 5 trades in the window.
const MIN_WINDOW_BUY_SOL = 50_000_000n; // >= 0.05 SOL of buys in the window.
const COOLDOWN_SLOTS = 1_800; // ~12 min before re-entering a mint we left.

// Exit: sell the whole position when any of these fires.
const TAKE_PROFIT = 1.25; // +25% vs cost (fees included in cost).
const STOP_LOSS = 0.9; // -10% vs cost.
const TRAIL_TRIGGER = 1.12; // once +12%, arm the trailing exit.
const TRAIL_DROP = 0.08; // sell after an 8% fall from the peak value.
const MAX_HOLD_SLOTS = 5_400; // ~36 min: free the slot, dead money out.
const STALL_SLOTS = 1_500; // ~10 min without progress -> exit.
const STALL_GAIN = 1.02; // ...unless already up at least +2%.

// How far back we keep price samples per mint (~30 min of slots).
const SAMPLE_KEEP_SLOTS = 4_500;
const SAMPLE_MIN_GAP_SLOTS = 25; // sample at most every ~10 s.

// ---------------------------------------------------------------------------
// Per-mint tracking. Only mints that trade get entries here, and only those
// are evaluated on a batch, so a batch costs O(events) instead of O(universe).
// ---------------------------------------------------------------------------

interface Sample {
  slot: number;
  price: number; // lamports per token unit: virtual_quote / virtual_token.
}

interface TradeRec {
  slot: number;
  isBuy: boolean;
  quote: bigint; // SOL moved (lamports).
}

interface MintTrack {
  createdSlot: number | null;
  samples: Sample[];
  lastSampleSlot: number;
  trades: TradeRec[]; // window trades, oldest first.
  windowBuy: bigint; // buy volume inside MOM_WINDOW_SLOTS.
  windowSell: bigint; // sell volume inside MOM_WINDOW_SLOTS.
  windowTrades: number; // trade count inside MOM_WINDOW_SLOTS.
  cooldownUntil: number; // slot before which we do not re-enter.
}

interface PositionTrack {
  entrySlot: number;
  peakRatio: number; // best value/cost seen so far.
}

const tracks = new Map<string, MintTrack>();
const held = new Map<string, PositionTrack>();

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n || vq <= 0n) return 0;
  return Number(vq) / Number(vt);
}

function trackFor(mint: string): MintTrack {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = {
      createdSlot: null,
      samples: [],
      lastSampleSlot: -1,
      trades: [],
      windowBuy: 0n,
      windowSell: 0n,
      windowTrades: 0,
      cooldownUntil: -1,
    };
    tracks.set(mint, t);
  }
  return t;
}

// Price at or before `slot`, from the mint's samples (ordered by slot).
// Returns null when the mint has no sample that old.
function priceAt(t: MintTrack, slot: number): number | null {
  const s = t.samples;
  let lo = 0;
  let hi = s.length - 1;
  let ans: number | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (s[mid].slot <= slot) {
      ans = s[mid].price;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

function pruneTrack(t: MintTrack, nowSlot: number): void {
  const keepFrom = nowSlot - SAMPLE_KEEP_SLOTS;
  while (t.samples.length > 0 && t.samples[0].slot < keepFrom) t.samples.shift();
  const winFrom = nowSlot - MOM_WINDOW_SLOTS;
  while (t.trades.length > 0 && t.trades[0].slot < winFrom) {
    const r = t.trades.shift()!;
    if (r.isBuy) t.windowBuy -= r.quote;
    else t.windowSell -= r.quote;
    t.windowTrades -= 1;
  }
}

// ---------------------------------------------------------------------------
// One batch: fold its events into the per-mint tracks, exit positions whose
// rule fired, then look for a fresh entry among the mints that traded in
// this batch. The orders decided on this slot fill two slots later.
// ---------------------------------------------------------------------------

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const now = batch.slot;
  const orders: OrderInput[] = [];

  // 1. Fold fills first: a buy fill opens our position record, a sell fill
  // (or a harness close) ends it and starts the re-entry cooldown.
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      held.set(f.mint, { entrySlot: f.slot, peakRatio: 1 });
    } else {
      held.delete(f.mint);
      trackFor(f.mint).cooldownUntil = now + COOLDOWN_SLOTS;
    }
  }

  // 2. Fold this batch's events into the tracks. Only mints with an event
  // here can change their signal, so collect exactly those for step 4.
  const touched = new Set<string>();
  for (const e of batch.events) {
    const t = trackFor(e.mint);
    touched.add(e.mint);
    if (e.event === 'CreateEvent') {
      t.createdSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const q = BigInt(e.quote_amount);
      t.trades.push({ slot: e.slot, isBuy: e.is_buy, quote: q });
      if (e.is_buy) t.windowBuy += q;
      else t.windowSell += q;
      t.windowTrades += 1;
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (price > 0 && e.slot - t.lastSampleSlot >= SAMPLE_MIN_GAP_SLOTS) {
        t.samples.push({ slot: e.slot, price });
        t.lastSampleSlot = e.slot;
      }
    } else {
      // CompleteEvent: the curve migrated, the position (if any) is closed
      // by the harness; drop our record so we never chase it again.
      held.delete(e.mint);
      t.cooldownUntil = now + COOLDOWN_SLOTS;
    }
    pruneTrack(t, now);
  }

  // 3. Exits: at most five open positions, each checked against its cost.
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    const value = Number(pos.token_amount) * price;
    const cost = Number(pos.cost_lamports);
    if (cost <= 0) continue;
    const ratio = value / cost;
    const rec = held.get(mint) ?? { entrySlot: now, peakRatio: 1 };
    if (ratio > rec.peakRatio) rec.peakRatio = ratio;
    held.set(mint, rec);
    const heldSlots = now - rec.entrySlot;
    let sell = false;
    if (ratio >= TAKE_PROFIT) sell = true; // bank the winner.
    else if (ratio <= STOP_LOSS) sell = true; // cut the loser.
    else if (rec.peakRatio >= TRAIL_TRIGGER && ratio <= rec.peakRatio * (1 - TRAIL_DROP)) sell = true; // give back little.
    else if (heldSlots >= MAX_HOLD_SLOTS) sell = true; // time-out: free the slot.
    else if (heldSlots >= STALL_SLOTS && ratio < STALL_GAIN) sell = true; // stalled: dead money out.
    if (sell) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      held.delete(mint);
      trackFor(mint).cooldownUntil = now + COOLDOWN_SLOTS;
    }
  }

  // 4. Entries: only among the mints that traded in this batch, only while
  // a position slot is free and the cash covers the size plus its tx fee.
  const maxPositions = state.hello.caps.max_open_positions;
  const txFee = state.txFeeLamports();
  for (const mint of touched) {
    if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= maxPositions) break;
    if (state.positions.has(mint) || held.has(mint)) continue;
    const t = tracks.get(mint)!;
    if (now < t.cooldownUntil) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (t.createdSlot !== null && now - t.createdSlot > MAX_AGE_SLOTS) continue;
    if (curve.real_quote_reserves < MIN_REAL_SOL || curve.real_quote_reserves > MAX_REAL_SOL) continue;
    if (t.windowTrades < MIN_WINDOW_TRADES) continue;
    if (t.windowBuy < MIN_WINDOW_BUY_SOL) continue;
    const buyVol = t.windowBuy;
    const sellVol = t.windowSell;
    if (buyVol < MIN_BUY_SHARE * Number(buyVol + sellVol)) continue;
    const priceNow = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (priceNow <= 0) continue;
    const pMom = priceAt(t, now - MOM_WINDOW_SLOTS);
    if (pMom === null || pMom <= 0) continue;
    if (priceNow / pMom - 1 < MIN_MOM_GAIN) continue; // no momentum, no trade.
    const pLong = priceAt(t, now - LONG_WINDOW_SLOTS);
    if (pLong !== null && pLong > 0 && priceNow / pLong - 1 > MAX_LONG_GAIN) continue; // already ran too far.
    const pShort = priceAt(t, now - SHORT_WINDOW_SLOTS);
    if (pShort !== null && pShort > 0 && priceNow / pShort - 1 > MAX_SHORT_GAIN) continue; // do not chase a vertical spike.
    // Size: the fixed size, capped by this batch's per-mint cap (1% of the
    // mint's real SOL reserves) and by the free cash.
    let size = BUY_SIZE;
    const cap = state.maxBuyLamports(mint);
    if (cap > 0n && cap < size) size = cap;
    const free = state.freeCashLamports() - BigInt(orders.filter((o) => o.side === 'buy').length) * (BUY_SIZE + txFee);
    if (free < size + txFee) continue;
    if (size < 10_000_000n) continue; // below the harness's minimum buy.
    orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }

  return orders;
}

await runBot({
  onHello(_state) {
    // Nothing to seed: every decision below reads the replay only.
  },
  onBatch,
  onDone(state, _done) {
    const cash = state.cash;
    const pnl = cash - BigInt(state.hello.capital.lamports);
    console.error(`done: cash=${cash} pnl_lamports=${pnl} distinct_mints=${tracks.size} held=${held.size}`);
  },
});
