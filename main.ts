// Pure-flow convexity rider for the pump.fun 6-hour paper sprint.
//
// Idea, in one breath: most fresh curves die quietly and a few catch a real
// crowd. Dev-window analysis said crowded, merely-confirmed momentum is a
// top-tick: what kept a positive tail was near-pure buy flow (almost no
// sellers) over a several-hundred-slot window with the price already
// lifting. So the primary tier buys that, in small fixed clips, and lets
// winners run under a wide trailing stop while losers are cut or timed
// out; a tiny filler tier (below) keeps round-trip breadth over the
// 20-coin minimum bar. Convexity, not size, is the bet.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;

// ---- entry filters -------------------------------------------------------
const MIN_RESERVE_SOL = 2; // below this the 1%-of-reserve order cap is dust
const MAX_RESERVE_SOL = 70; // near graduation the remaining upside is thin
const MIN_AGE_SLOTS = 20; // let the first sniper scrum settle
const FLOW_WINDOW = 520; // slots of flow we judge
const MIN_RECENT_TRADES = 5;
const MIN_UNIQUE_BUYERS = 3;
const MIN_BUY_SHARE = 0.82; // buys as a share of recent SOL volume
const MIN_NET_INFLOW_FRAC = 0.04; // net inflow vs reserve over the window
const MIN_PRICE_RISE = 0.15; // some lift already, so we are not catching a knife
const MAX_PRICE_RISE = 3.0; // but not a coin that already doubled in the window
const MAX_SPIKE_60 = 2.5; // no chasing a vertical last-minute spike
const CREATOR_SELL_BAN = 4000; // slots to shun a coin whose creator dumped

// ---- sizing / exits ------------------------------------------------------
const MAX_POSITION_COST_SOL = 0.06;
const TARGET_BUY_LAMPORTS = 35_000_000n; // small fixed clip: convexity, not size, is the bet
const MAX_ADDS = 1;
const ADD_GAP_SLOTS = 140;
const ADD_MIN_GAIN = 0.6;
const STOP_LOSS = -0.12;
const TAKE_HALF_AT = 0.25;
const TRAIL_ARM_GAIN = 0.25; // trailing stop arms once up this much
const TRAIL_GIVEBACK = 0.30; // ...and fires on this fall from the peak price
const SOFT_TIME_STOP = 900; // slots; leave if it has not worked by then
const HARD_TIME_STOP = 2200;
const REBUY_COOLDOWN = 1000000000 // effectively never: breadth over re-chasing a coin we already left;
const BUY_SLIPPAGE_BPS = 700;
const SELL_SLIPPAGE_BPS = 900;

interface TradeMark {
  slot: number;
  sol: number;
  buy: boolean;
  user: string;
}

interface CoinWatch {
  firstSlot: number;
  creator: string | null;
  creatorSoldAt: number;
  trades: TradeMark[]; // recent window only, pruned as batches arrive
  priceTrail: { slot: number; price: number }[];
  lastPrice: number;
  lastReserveSol: number;
}

interface PositionNote {
  entrySlot: number;
  entryPrice: number;
  entryReserveSol: number;
  peakPrice: number;
  adds: number;
  lastBuySlot: number;
  halved: boolean;
}

const watch = new Map<string, CoinWatch>();
const notes = new Map<string, PositionNote>();
const cooldownUntil = new Map<string, number>();
const fillerMints = new Set<string>(); // tiny guardrail-breadth clips, exited fast

function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function reserveSolOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve ? Number(curve.real_quote_reserves) / LAMPORTS : 0;
}

function watchFor(mint: string, slot: number): CoinWatch {
  let w = watch.get(mint);
  if (!w) {
    w = {
      firstSlot: slot,
      creator: null,
      creatorSoldAt: -1e9,
      trades: [],
      priceTrail: [],
      lastPrice: 0,
      lastReserveSol: 0,
    };
    watch.set(mint, w);
  }
  return w;
}

// Fold this batch's events into the per-coin flow picture. Returns the mints
// that traded, i.e. the only ones whose entry case can have changed.
function absorb(state: BotState, batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const event of batch.events) {
    const w = watchFor(event.mint, event.slot);
    if (event.event === 'CreateEvent') {
      w.creator = event.creator;
      w.firstSlot = event.slot;
      continue;
    }
    if (event.event !== 'TradeEvent') continue;
    const sol = Number(event.quote_amount) / LAMPORTS;
    w.trades.push({ slot: event.slot, sol, buy: event.is_buy, user: event.user });
    if (!event.is_buy && w.creator !== null && event.user === w.creator) {
      w.creatorSoldAt = event.slot;
    }
    touched.add(event.mint);
  }
  const horizon = batch.slot - FLOW_WINDOW - 80;
  for (const mint of touched) {
    const w = watch.get(mint)!;
    while (w.trades.length > 0 && w.trades[0].slot < horizon) w.trades.shift();
    const price = priceOf(state, mint);
    if (price > 0) {
      w.lastPrice = price;
      const trail = w.priceTrail;
      if (trail.length === 0 || batch.slot - trail[trail.length - 1].slot >= 15) {
        trail.push({ slot: batch.slot, price });
      } else {
        trail[trail.length - 1] = { slot: batch.slot, price };
      }
      while (trail.length > 2 && trail[0].slot < batch.slot - FLOW_WINDOW - 160) trail.shift();
    }
    w.lastReserveSol = reserveSolOf(state, mint);
  }
  return touched;
}

function priceAgo(w: CoinWatch, slot: number, back: number): number {
  const target = slot - back;
  let best = 0;
  for (const point of w.priceTrail) {
    if (point.slot <= target) best = point.price;
    else break;
  }
  return best;
}

interface FlowStats {
  trades: number;
  buySol: number;
  sellSol: number;
  uniqueBuyers: number;
  biggestSell: number;
}

function flowStats(w: CoinWatch, slot: number): FlowStats {
  const buyers = new Set<string>();
  let trades = 0;
  let buySol = 0;
  let sellSol = 0;
  let biggestSell = 0;
  for (const t of w.trades) {
    if (t.slot < slot - FLOW_WINDOW) continue;
    trades += 1;
    if (t.buy) {
      buySol += t.sol;
      buyers.add(t.user);
    } else {
      sellSol += t.sol;
      if (t.sol > biggestSell) biggestSell = t.sol;
    }
  }
  return { trades, buySol, sellSol, uniqueBuyers: buyers.size, biggestSell };
}

function pendingSides(state: BotState): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  for (const p of state.pending.values()) {
    let sides = map.get(p.order.mint);
    if (!sides) {
      sides = new Set();
      map.set(p.order.mint, sides);
    }
    sides.add(p.order.side);
  }
  return map;
}

// Score a candidate, or return -1 when any hard filter fails. The score only
// ranks coins against each other for the free slots; the filters do the
// real work of keeping us out of dead or rigged curves.
function entryScore(state: BotState, mint: string, slot: number): number {
  const curve = state.curves.get(mint);
  const w = watch.get(mint);
  if (!curve || curve.complete || !w) return -1;
  if (slot - w.firstSlot < MIN_AGE_SLOTS) return -1;
  if (slot - w.creatorSoldAt < CREATOR_SELL_BAN) return -1;
  if ((cooldownUntil.get(mint) ?? 0) > slot) return -1;

  const reserve = w.lastReserveSol;
  if (reserve < MIN_RESERVE_SOL || reserve > MAX_RESERVE_SOL) return -1;

  const flow = flowStats(w, slot);
  if (flow.trades < MIN_RECENT_TRADES) return -1;
  if (flow.uniqueBuyers < MIN_UNIQUE_BUYERS) return -1;
  const volume = flow.buySol + flow.sellSol;
  if (volume <= 0) return -1;
  const buyShare = flow.buySol / volume;
  if (buyShare < MIN_BUY_SHARE) return -1;
  const netInflow = flow.buySol - flow.sellSol;
  if (netInflow < MIN_NET_INFLOW_FRAC * reserve) return -1;
  // One whale exiting into the crowd is how these end; demand no single
  // recent sell dwarf the inflow we are riding.
  if (flow.biggestSell > 0.55 * flow.buySol) return -1;

  const price = w.lastPrice;
  const was = priceAgo(w, slot, FLOW_WINDOW);
  if (price <= 0 || was <= 0) return -1;
  const rise = price / was - 1;
  if (rise < MIN_PRICE_RISE || rise > MAX_PRICE_RISE) return -1;
  const was60 = priceAgo(w, slot, 60);
  if (was60 > 0 && price / was60 - 1 > MAX_SPIKE_60) return -1;

  // Rank: breadth of buyers and inflow strength first, a mid-range rise
  // (confirmed but not exhausted) and a reserve big enough to size into.
  const breadth = Math.min(flow.uniqueBuyers, 24) / 24;
  const inflowStrength = Math.min(netInflow / reserve, 0.35) / 0.35;
  const riseSweet = 1 - Math.min(Math.abs(rise - 0.7) / 1.2, 1);
  const sizeRoom = Math.min(reserve, 45) / 45;
  return 2.2 * breadth + 2.0 * inflowStrength + 1.1 * riseSweet + 0.9 * sizeRoom + buyShare;
}


// A second, deliberately tiny tier: the minimum bar asks for round trips on
// at least 20 coins in a 6-hour final, and a strict signal alone may not
// fire that often. Filler clips are barely above the 0.01 SOL bar, take
// merely-decent flow, and leave fast, so breadth costs almost nothing
// while the primary tier carries the actual bet.
function fillerScore(state: BotState, mint: string, slot: number): number {
  const curve = state.curves.get(mint);
  const w = watch.get(mint);
  if (!curve || curve.complete || !w) return -1;
  if (slot - w.firstSlot < MIN_AGE_SLOTS) return -1;
  if (slot - w.creatorSoldAt < CREATOR_SELL_BAN) return -1;
  if ((cooldownUntil.get(mint) ?? 0) > slot) return -1;
  const reserve = w.lastReserveSol;
  if (reserve < 3 || reserve > 70) return -1;
  const flow = flowStats(w, slot);
  if (flow.trades < 5 || flow.uniqueBuyers < 3) return -1;
  const volume = flow.buySol + flow.sellSol;
  if (volume <= 0 || flow.buySol / volume < 0.52) return -1;
  if (flow.buySol - flow.sellSol < 0.02 * reserve) return -1;
  const was = priceAgo(w, slot, FLOW_WINDOW);
  if (w.lastPrice <= 0 || was <= 0) return -1;
  const rise = w.lastPrice / was - 1;
  if (rise < -0.1 || rise > 0.6) return -1;
  return flow.uniqueBuyers / 20 + flow.buySol / volume;
}

function decide(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  const touched = absorb(state, batch);
  const pending = pendingSides(state);
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;

  // Keep notes in sync with what we actually hold; a filled buy starts the
  // clock, a closed position starts its rebuy cooldown.
  for (const [mint, holding] of state.positions) {
    if (!notes.has(mint)) {
      const price = priceOf(state, mint);
      notes.set(mint, {
        entrySlot: slot,
        entryPrice: price,
        entryReserveSol: reserveSolOf(state, mint),
        peakPrice: price,
        adds: 0,
        lastBuySlot: slot,
        halved: false,
      });
      void holding;
    }
  }
  for (const mint of [...notes.keys()]) {
    if (!state.positions.has(mint) && !pending.has(mint)) {
      notes.delete(mint);
      if (!cooldownUntil.has(mint)) cooldownUntil.set(mint, slot + REBUY_COOLDOWN);
    }
  }

  // ---- exits first: freeing a slot and banking a gain beat a new entry --
  for (const [mint, holding] of state.positions) {
    if (orders.length >= maxOrders) break;
    if (pending.get(mint)?.has('sell')) continue;
    const note = notes.get(mint);
    const price = priceOf(state, mint);
    if (!note || price <= 0 || note.entryPrice <= 0) continue;
    if (price > note.peakPrice) note.peakPrice = price;
    const valueSol = (Number(holding.token_amount) * price) / LAMPORTS;
    const costSol = Number(holding.cost_lamports) / LAMPORTS;
    const gain = costSol > 0 ? valueSol / costSol - 1 : 0;
    const heldSlots = slot - note.entrySlot;
    const w = watch.get(mint);
    const flow = w ? flowStats(w, slot) : null;
    const flowTurned =
      flow !== null && flow.sellSol > flow.buySol * 2.5 && flow.sellSol > 0.5;

    let sellAll = false;
    let sellHalf = false;
    if (gain <= STOP_LOSS) sellAll = true;
    else if (note.peakPrice / note.entryPrice - 1 >= TRAIL_ARM_GAIN &&
             price <= note.peakPrice * (1 - TRAIL_GIVEBACK)) sellAll = true;
    else if (flowTurned && gain < 0) sellAll = true;
    else if (heldSlots >= (fillerMints.has(mint) ? 1200 : HARD_TIME_STOP)) sellAll = true;
    else if (heldSlots >= (fillerMints.has(mint) ? 500 : SOFT_TIME_STOP) && gain < 0.08) sellAll = true;
    else if (!note.halved && gain >= TAKE_HALF_AT) sellHalf = true;

    if (sellAll || sellHalf) {
      const tokens = sellHalf ? holding.token_amount / 2n : holding.token_amount;
      if (tokens > 0n) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: tokens,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        if (sellHalf) note.halved = true;
        else cooldownUntil.set(mint, slot + REBUY_COOLDOWN);
      }
      continue;
    }

    // Pyramid a little into a proven winner whose crowd is still arriving.
    if (
      note.adds < MAX_ADDS &&
      gain >= ADD_MIN_GAIN &&
      slot - note.lastBuySlot >= ADD_GAP_SLOTS &&
      costSol < MAX_POSITION_COST_SOL &&
      !pending.get(mint)?.has('buy') &&
      flow !== null &&
      flow.buySol > flow.sellSol * 1.4 &&
      flow.uniqueBuyers >= 4
    ) {
      const cap = state.maxBuyLamports(mint);
      const room = BigInt(Math.floor((MAX_POSITION_COST_SOL - costSol) * LAMPORTS));
      const size = cap < room ? cap : room;
      if (size >= 10_000_000n && size <= state.freeCashLamports()) {
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: (size * 98n) / 100n,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        note.adds += 1;
        note.lastBuySlot = slot;
      }
    }
  }

  // ---- entries: rank this batch's confirmed-momentum coins --------------
  const committed = state.committedPositionCount();
  let freeSlots = state.hello.caps.max_open_positions - committed;
  // Positions we just decided to exit still occupy their slot until filled,
  // so only genuinely free slots get new buys this batch.
  if (freeSlots > 0 && orders.length < maxOrders) {
    const candidates: { mint: string; score: number; filler: boolean }[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || pending.has(mint)) continue;
      const score = entryScore(state, mint, slot);
      if (score >= 0) candidates.push({ mint, score, filler: false });
      else {
        const f = fillerScore(state, mint, slot);
        if (f >= 0) candidates.push({ mint, score: f - 10, filler: true });
      }
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const { mint, filler } of candidates) {
      if (freeSlots <= 0 || orders.length >= maxOrders) break;
      if (filler && freeSlots < 3) continue; // keep room for a primary signal
      const cap = state.maxBuyLamports(mint);
      if (cap < 12_000_000n) continue; // keep round trips above the 0.01 SOL bar
      const capped = (cap * 98n) / 100n;
      const target = filler ? 13_000_000n : TARGET_BUY_LAMPORTS;
      const size = capped < target ? capped : target;
      if (filler) fillerMints.add(mint);
      if (size > state.freeCashLamports()) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: size,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      freeSlots -= 1;
    }
  }

  // Bound memory on a long window: forget coins that stopped trading and
  // that we neither hold nor are cooling down on.
  if (watch.size > 4000) {
    for (const [mint, w] of watch) {
      if (watch.size <= 3000) break;
      const last = w.trades.length > 0 ? w.trades[w.trades.length - 1].slot : w.firstSlot;
      if (slot - last > 6000 && !state.positions.has(mint)) watch.delete(mint);
    }
  }

  return orders;
}

await runBot({
  onBatch(state, batch) {
    return decide(state, batch);
  },
});
