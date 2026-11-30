// SPDX-License-Identifier: MIT
// Crowd-breadth momentum bot for the make.fun "$2 Sprint: 6-Hour Solana
// Memecoin Paper-Trading Bot" bounty (harness pumpfun-replay/v2, protocol
// agent-fun/replay/v2).
//
// Design, written fresh for this competition and tuned on the kit's dev
// window (24 h of pump.fun chain data, 1,222 coins):
//
//   * Most memecoins dump within minutes, so the bot only buys coins with
//     real crowd breadth: many DISTINCT wallets buying in the last ~5 min,
//     a fresh burst of buy volume in the last ~1 min, and a moderate rise
//     (3-15% over ~5 min, measured from the price ~5 min ago, or from the
//     coin's first price when it is younger than that). Vertical spikes
//     are skipped: they are exits, not entries.
//   * It only buys liquid, established curves (5-60 SOL of real reserves
//     for the main tier): thin curves eat the trade in slippage.
//   * A small filler tier (0.03 SOL, momentum 6-15%, 8+ distinct buyers)
//     keeps the bot trading enough distinct coins for the competition's
//     20-coin guardrail in a 6-hour window, at small size so its losses
//     stay tiny.
//   * Every position exits fast: take-profit +25%, stop-loss -8%, a
//     trailing exit once +12% (sell after an 8% fall from the peak), a
//     time-out, or a stall exit when the coin goes nowhere.
//   * Buys are capped by the harness's own per-batch limit (1% of the
//     mint's real SOL reserves), so size adapts to the curve.
//
// Nothing here trades real money: every order is paper, inside the replay.
//
// Determinism: no clock, no environment, no Math.random. Every decision
// reads the replay only (slots, reserves, fills). The same replay therefore
// produces the same orders, batch after batch.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------------------
// Tunables (all in lamports / slots; one Solana slot is ~0.21 s here, so
// 1,250 slots is ~5 min, 250 slots ~1 min, 3,750 slots ~13 min).
// ---------------------------------------------------------------------------

const STRICT_SIZE = 250_000_000n; // 0.25 SOL per main-tier entry (cap-bound).
const FILLER_SIZE = 30_000_000n; // 0.03 SOL per filler entry.
const MAX_SLIPPAGE_BPS = 500; // 5% — fills worse than this are rejected.

// Entry: the coin must be young, liquid, and rising on broad buy flow.
const MAX_AGE_SLOTS = 14_400; // ~50 min since its CreateEvent.
const STRICT_MIN_RQ = 5_000_000_000n; // main tier: >= 5 SOL real reserves.
const STRICT_MAX_RQ = 60_000_000_000n; // main tier: <= 60 SOL real reserves.
const FILLER_MIN_RQ = 1_000_000_000n; // filler tier: >= 1 SOL real reserves.
const FILLER_MAX_RQ = 80_000_000_000n; // filler tier: <= 80 SOL real reserves.
const MOM_WINDOW_SLOTS = 1_250; // ~5 min lookback for the entry signal.
const BURST_WINDOW_SLOTS = 250; // ~1 min lookback for the burst check.
const LONG_WINDOW_SLOTS = 3_750; // ~13 min lookback for the exhaustion cap.
const SHORT_WINDOW_SLOTS = 250; // ~1 min lookback for the spike guard.
const MOM_MIN = 0.03; // main tier: at least +3% over ~5 min.
const MOM_MAX = 0.15; // main tier: at most +15% over ~5 min.
const FILLER_MOM_MIN = 0.06; // filler tier: at least +6% over ~5 min.
const FILLER_MOM_MAX = 0.15; // filler tier: at most +15% over ~5 min.
const MAX_LONG_GAIN = 0.8; // skip coins already +80% over ~13 min.
const MAX_SHORT_GAIN = 0.12; // skip coins already +12% over ~1 min.
const MIN_BUY_SHARE = 0.6; // buys must be >= 60% of window volume.
const MIN_WINDOW_TRADES = 5; // at least 5 trades in the window.
const MIN_WINDOW_BUY_SOL = 50_000_000n; // >= 0.05 SOL of buys in the window.
const STRICT_MIN_BUYERS = 15; // main tier: 15+ distinct buyers in ~5 min.
const FILLER_MIN_BUYERS = 8; // filler tier: 8+ distinct buyers in ~5 min.
const BURST_MIN = 0.5; // main tier: half the 5-min buy volume in the last ~1 min.
const MAX_FILLER_OPEN = 4; // at most 4 filler positions open at once.
const COOLDOWN_SLOTS = 3_600; // ~13 min before re-entering a mint we left.

// Exit: sell the whole position when any of these fires.
const TAKE_PROFIT = 1.25; // +25% vs cost (fees included in cost).
const STOP_LOSS = 0.92; // -8% vs cost.
const TRAIL_TRIGGER = 1.12; // once +12%, arm the trailing exit.
const TRAIL_DROP = 0.08; // sell after an 8% fall from the peak value.
const MAX_HOLD_SLOTS = 3_750; // ~13 min: free the slot, dead money out.
const STALL_SLOTS = 750; // ~2.7 min without progress -> exit.
const STALL_GAIN = 1.01; // ...unless already up at least +1%.

// How far back we keep price samples per mint (~16 min of slots).
const SAMPLE_KEEP_SLOTS = 4_500;
const SAMPLE_MIN_GAP_SLOTS = 25; // sample at most every ~5 s.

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

interface BuyerRec {
  slot: number;
  user: string;
}

interface MintTrack {
  createdSlot: number | null;
  samples: Sample[];
  lastSampleSlot: number;
  trades: TradeRec[]; // window trades, oldest first.
  windowBuy: bigint; // buy volume inside MOM_WINDOW_SLOTS.
  windowSell: bigint; // sell volume inside MOM_WINDOW_SLOTS.
  windowTrades: number; // trade count inside MOM_WINDOW_SLOTS.
  buyers: BuyerRec[]; // buy-side users inside MOM_WINDOW_SLOTS, oldest first.
  buyerCounts: Map<string, number>; // distinct buyers in the window.
  cooldownUntil: number; // slot before which we do not re-enter.
}

interface PositionTrack {
  entrySlot: number;
  peakRatio: number; // best value/cost seen so far.
}

const tracks = new Map<string, MintTrack>();
const held = new Map<string, PositionTrack>();
const fillerMints = new Set<string>(); // mints holding a filler-tier position.
let nextClientId = 1;
const pendingKind = new Map<string, 'strict' | 'filler'>(); // buy client_id -> tier.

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
      buyers: [],
      buyerCounts: new Map(),
      cooldownUntil: -1,
    };
    tracks.set(mint, t);
  }
  return t;
}

// Price at or before `slot`, from the mint's samples (ordered by slot).
// For a coin younger than the lookback, falls back to its earliest sample
// (its first price), so young coins can signal at all.
function priceAt(t: MintTrack, slot: number): number | null {
  const s = t.samples;
  if (s.length === 0) return null;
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
  return ans ?? s[0].price;
}

function pruneTrack(t: MintTrack, nowSlot: number): void {
  const keepFrom = nowSlot - SAMPLE_KEEP_SLOTS;
  while (t.samples.length > 0 && t.samples[0].slot < keepFrom) t.samples.shift();
  const winFrom = nowSlot - MOM_WINDOW_SLOTS;
  while (t.buyers.length > 0 && t.buyers[0].slot < winFrom) {
    const b = t.buyers.shift()!;
    const n = (t.buyerCounts.get(b.user) ?? 0) - 1;
    if (n <= 0) t.buyerCounts.delete(b.user);
    else t.buyerCounts.set(b.user, n);
  }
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
  // (or a harness close) ends it and starts the re-entry cooldown. A
  // rejected or failed buy frees its tier record without opening anything.
  for (const f of batch.fills) {
    if (f.side === 'buy') {
      const kind = pendingKind.get(f.client_id);
      pendingKind.delete(f.client_id);
      if (f.status !== 'filled') continue;
      held.set(f.mint, { entrySlot: f.slot, peakRatio: 1 });
      if (kind === 'filler') fillerMints.add(f.mint);
      continue;
    }
    if (f.status !== 'filled') continue;
    held.delete(f.mint);
    fillerMints.delete(f.mint);
    trackFor(f.mint).cooldownUntil = now + COOLDOWN_SLOTS;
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
      if (e.is_buy) {
        t.windowBuy += q;
        t.buyers.push({ slot: e.slot, user: e.user });
        t.buyerCounts.set(e.user, (t.buyerCounts.get(e.user) ?? 0) + 1);
      } else {
        t.windowSell += q;
      }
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
      fillerMints.delete(e.mint);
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
      fillerMints.delete(mint);
      trackFor(mint).cooldownUntil = now + COOLDOWN_SLOTS;
    }
  }

  // 4. Entries: only among the mints that traded in this batch, only while
  // a position slot is free and the cash covers the size plus its tx fee.
  // Two tiers: the main tier wants broad crowd breadth on a liquid curve;
  // the filler tier trades smaller on a weaker signal, to keep the bot
  // trading enough distinct coins for the 20-coin guardrail.
  const maxPositions = state.hello.caps.max_open_positions;
  const txFee = state.txFeeLamports();
  let buysThisBatch = orders.filter((o) => o.side === 'buy').length;
  for (const mint of touched) {
    if (state.committedPositionCount() + buysThisBatch >= maxPositions) break;
    if (state.positions.has(mint) || held.has(mint)) continue;
    const t = tracks.get(mint)!;
    if (now < t.cooldownUntil) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (t.createdSlot !== null && now - t.createdSlot > MAX_AGE_SLOTS) continue;
    if (t.windowTrades < MIN_WINDOW_TRADES) continue;
    if (t.windowBuy < MIN_WINDOW_BUY_SOL) continue;
    if (t.windowBuy < MIN_BUY_SHARE * Number(t.windowBuy + t.windowSell)) continue;
    const rq = curve.real_quote_reserves;
    const priceNow = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (priceNow <= 0) continue;
    const pMom = priceAt(t, now - MOM_WINDOW_SLOTS);
    if (pMom === null || pMom <= 0) continue;
    const mom = priceNow / pMom - 1;
    const nBuyers = t.buyerCounts.size;
    let buyLastMin = 0n;
    for (const r of t.trades) {
      if (r.isBuy && r.slot >= now - BURST_WINDOW_SLOTS) buyLastMin += r.quote;
    }
    const burst = t.windowBuy > 0n ? Number(buyLastMin) / Number(t.windowBuy) : 0;
    const strict =
      mom >= MOM_MIN &&
      mom <= MOM_MAX &&
      nBuyers >= STRICT_MIN_BUYERS &&
      burst >= BURST_MIN &&
      rq >= STRICT_MIN_RQ &&
      rq <= STRICT_MAX_RQ;
    const filler =
      mom >= FILLER_MOM_MIN &&
      mom <= FILLER_MOM_MAX &&
      nBuyers >= FILLER_MIN_BUYERS &&
      rq >= FILLER_MIN_RQ &&
      rq <= FILLER_MAX_RQ;
    if (!strict && !filler) continue;
    if (!strict && fillerMints.size >= MAX_FILLER_OPEN) continue;
    const pLong = priceAt(t, now - LONG_WINDOW_SLOTS);
    if (pLong !== null && pLong > 0 && priceNow / pLong - 1 > MAX_LONG_GAIN) continue; // already ran too far.
    const pShort = priceAt(t, now - SHORT_WINDOW_SLOTS);
    if (pShort !== null && pShort > 0 && priceNow / pShort - 1 > MAX_SHORT_GAIN) continue; // do not chase a vertical spike.
    // Size: the tier size, capped by this batch's per-mint cap (1% of the
    // mint's real SOL reserves) and by the free cash.
    let size = strict ? STRICT_SIZE : FILLER_SIZE;
    const cap = state.maxBuyLamports(mint);
    if (cap > 0n && cap < size) size = cap;
    const committed = BigInt(buysThisBatch) * (STRICT_SIZE + txFee);
    const free = state.freeCashLamports() - committed;
    if (free < size + txFee) continue;
    if (size < 10_000_000n) continue; // below the harness's minimum buy.
    const clientId = `b${nextClientId++}`;
    pendingKind.set(clientId, strict ? 'strict' : 'filler');
    orders.push({ side: 'buy', client_id: clientId, mint, quote_lamports: size, max_slippage_bps: MAX_SLIPPAGE_BPS });
    buysThisBatch += 1;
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
