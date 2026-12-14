// Breadth-checked momentum rotation for pump.fun bonding curves (paper money only).
//
// Idea: most fresh curves die quietly, a minority get a burst of broad buying and
// run for a few minutes. We never try to snipe a launch (real reserve ~0, the
// 1%-of-reserve order cap makes size meaningless and one wallet can fake it).
// Instead we wait until a coin proves three things at once, then ride it with
// a trailing exit and rotate the slot into the next candidate:
//
//   1. Liquidity: real SOL reserve in a band where the order cap allows a
//      meaningful ticket but the curve is not already near graduation.
//   2. Breadth: recent buying comes from many distinct wallets, buy volume
//      clearly exceeds sell volume, and no single buyer dominates the window.
//   3. Momentum, not exhaustion: price is up over the last few hundred slots
//      but has not already gone parabolic, and it is not far below its peak.
//
// Exits are mechanical: hard stop, trailing stop that tightens as the peak
// grows, outright take-profit, sell-pressure flip, inactivity, and time stops
// so the five position slots keep rotating (the guardrail needs round trips
// on at least 20 distinct coins, and a dead position earns nothing).
//
// Deterministic: no clock, no randomness, no network. All state derives from
// the batches the harness sends. Work per batch is O(events in the batch):
// candidates are only scored on their own trades, holdings only on theirs
// (plus a cheap periodic sweep of at most five positions).

import { LAMPORTS_PER_SOL, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry bands -----------------------------------------------------------
const MIN_REAL_SOL = 2.0; // below this the 1% cap gives < 0.02 SOL tickets
const MAX_REAL_SOL = 48.0; // late curve: most of the move is gone
const MIN_AGE_SLOTS = 25;
const MAX_AGE_SLOTS = 30_000;
const MIN_TRADES = 14;
const WINDOW_SLOTS = 240; // breadth / pressure lookback
const MOMENTUM_SLOTS = 240; // price lookback
const MIN_MOMENTUM = 1.28;
const MAX_MOMENTUM = 3.2; // parabolic already: we would be exit liquidity
const MIN_BUY_PRESSURE = 1.55; // buy SOL / (sell SOL + epsilon)
const MIN_RECENT_BUYS = 8;
const MIN_UNIQUE_BUYERS = 6;
const MAX_BUYER_SHARE = 0.55; // one wallet doing most buying = staged
const MAX_PEAK_DRAWDOWN = 0.38; // price vs its own peak
const MIN_TICKET_SOL = 0.02;
const MAX_TICKET_SOL = 0.42;
const BUY_SLIPPAGE_BPS = 900;

// ---- exit rules ------------------------------------------------------------
const STOP_RATIO = 0.7; // mark value / cost
const TAKE_PROFIT_RATIO = 1.65;
const TRAIL_ARM_RATIO = 1.32; // trailing stop arms once peak reaches this
const MAX_HOLD_SLOTS = 9_000;
const STALE_HOLD_SLOTS = 3_600; // exit a flat position after this
const INACTIVE_SLOTS = 700; // no trades at all on a held coin
const SELL_SLIPPAGE_BPS = 2_500;
const SWEEP_EVERY_SLOTS = 120;

interface RecentTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  createdSlot: number | null;
  trades: number;
  lastTradeSlot: number;
  peakPrice: number;
  recent: RecentTrade[];
  samples: { slot: number; price: number }[];
}

interface Held {
  entrySlot: number;
  peakRatio: number;
  selling: boolean;
}

export function createStrategy() {
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  const everBought = new Set<string>();
  let firstSlot = -1;
  let lastSweepSlot = -1;
  let roundTrips = 0;

  function coin(mint: string): Coin {
    let c = coins.get(mint);
    if (!c) {
      c = { createdSlot: null, trades: 0, lastTradeSlot: -1, peakPrice: 0, recent: [], samples: [] };
      coins.set(mint, c);
    }
    return c;
  }

  function priceOf(state: BotState, mint: string): number {
    const curve = state.curves.get(mint);
    if (!curve || curve.virtual_token_reserves === 0n) return 0;
    return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  }

  /** Estimated SOL proceeds of selling the whole position right now, fees in. */
  function exitValueSol(state: BotState, mint: string): number {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!pos || !curve) return 0;
    const vt = Number(curve.virtual_token_reserves);
    const vs = Number(curve.virtual_quote_reserves);
    const tokens = Number(pos.token_amount);
    if (vt <= 0 || vs <= 0 || tokens <= 0) return 0;
    const gross = vs - (vs * vt) / (vt + tokens);
    const feeBps = state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
    return (gross / SOL) * (1 - feeBps / 10_000);
  }

  function windowStats(c: Coin, slot: number) {
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    const buyers = new Map<string, number>();
    for (const t of c.recent) {
      if (slot - t.slot > WINDOW_SLOTS) continue;
      if (t.buy) {
        buySol += t.sol;
        buys += 1;
        buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol);
      } else {
        sellSol += t.sol;
      }
    }
    let topBuyer = 0;
    for (const v of buyers.values()) if (v > topBuyer) topBuyer = v;
    return { buySol, sellSol, buys, uniqueBuyers: buyers.size, topShare: buySol > 0 ? topBuyer / buySol : 1 };
  }

  function momentum(c: Coin, slot: number, price: number): number {
    // Price nearest to MOMENTUM_SLOTS ago; 0 when history is too short.
    let best: { slot: number; price: number } | null = null;
    for (let i = c.samples.length - 1; i >= 0; i--) {
      const s = c.samples[i];
      if (slot - s.slot >= MOMENTUM_SLOTS) {
        best = s;
        break;
      }
      best = s;
    }
    if (!best || best.price <= 0 || slot - best.slot < MOMENTUM_SLOTS / 3) return 0;
    return price / best.price;
  }

  /** 0 = pass; otherwise a conviction score used for sizing and tie-breaks. */
  function entryScore(state: BotState, mint: string, slot: number, urgency: number): number {
    const curve = state.curves.get(mint);
    const c = coins.get(mint);
    if (!curve || !c || curve.complete) return 0;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    const minReal = urgency >= 2 ? 0.8 : urgency === 1 ? 1.2 : MIN_REAL_SOL;
    if (realSol < minReal || realSol > (urgency >= 2 ? 65 : MAX_REAL_SOL)) return 0;
    if (c.trades < (urgency >= 2 ? 8 : MIN_TRADES)) return 0;
    if (c.createdSlot !== null) {
      const age = slot - c.createdSlot;
      if (age < MIN_AGE_SLOTS || age > (urgency >= 2 ? 60_000 : MAX_AGE_SLOTS)) return 0;
    }
    const price = priceOf(state, mint);
    if (price <= 0 || c.peakPrice <= 0) return 0;
    if (price < c.peakPrice * (1 - (urgency >= 2 ? 0.55 : MAX_PEAK_DRAWDOWN))) return 0;

    const w = windowStats(c, slot);
    const minPressure = urgency >= 2 ? 1.05 : urgency === 1 ? 1.25 : MIN_BUY_PRESSURE;
    const minBuys = urgency >= 2 ? 4 : urgency === 1 ? 6 : MIN_RECENT_BUYS;
    const minUnique = urgency >= 2 ? 3 : urgency === 1 ? 4 : MIN_UNIQUE_BUYERS;
    if (w.buys < minBuys || w.uniqueBuyers < minUnique) return 0;
    if (w.topShare > (urgency >= 2 ? 0.85 : MAX_BUYER_SHARE)) return 0;
    const pressure = w.buySol / (w.sellSol + 0.05);
    if (pressure < minPressure || w.buySol < (urgency >= 2 ? 0.25 : 0.6)) return 0;

    const mom = momentum(c, slot, price);
    const minMom = urgency >= 2 ? 1.03 : urgency === 1 ? 1.12 : MIN_MOMENTUM;
    if (mom < minMom || mom > MAX_MOMENTUM) return 0;

    // Conviction: breadth and pressure count most, raw momentum least
    // (the biggest recent riser is usually the most exhausted).
    return (
      Math.min(w.uniqueBuyers, 24) * 0.6 +
      Math.min(pressure, 6) * 2.2 +
      Math.min(w.buySol, 12) * 0.35 +
      Math.min(mom, 2.2) * 1.5 +
      Math.min(realSol, 30) * 0.08
    );
  }

  function shouldExit(state: BotState, mint: string, slot: number): boolean {
    const pos = state.positions.get(mint);
    const h = held.get(mint);
    const c = coins.get(mint);
    const curve = state.curves.get(mint);
    if (!pos || !h || h.selling) return false;
    if (curve?.complete) return false; // harness closes it for us
    const costSol = Number(pos.cost_lamports) / SOL;
    if (costSol <= 0) return false;
    const ratio = exitValueSol(state, mint) / costSol;
    if (ratio > h.peakRatio) h.peakRatio = ratio;

    if (ratio <= STOP_RATIO) return true;
    if (ratio >= TAKE_PROFIT_RATIO) return true;
    if (h.peakRatio >= TRAIL_ARM_RATIO) {
      // Trail tightens as the peak grows: give a small winner room, lock a big one.
      const giveBack = h.peakRatio >= 2 ? 0.2 : h.peakRatio >= 1.6 ? 0.26 : 0.32;
      if (ratio <= h.peakRatio * (1 - giveBack)) return true;
    }
    const age = slot - h.entrySlot;
    if (age >= MAX_HOLD_SLOTS) return true;
    if (age >= STALE_HOLD_SLOTS && ratio < 1.12) return true;
    if (c && slot - c.lastTradeSlot >= INACTIVE_SLOTS && age >= INACTIVE_SLOTS) return true;
    if (curve && Number(curve.real_quote_reserves) / SOL >= 72) return true;
    if (c && ratio < 1.25 && age >= 240) {
      const w = windowStats(c, slot);
      if (w.sellSol > 0.8 && w.sellSol > 2.1 * w.buySol) return true;
    }
    return false;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot < 0) firstSlot = slot;
      const orders: OrderInput[] = [];
      const touched = new Set<string>();

      for (const f of batch.fills) {
        if (f.side === 'sell' && f.status === 'filled' && held.delete(f.mint)) roundTrips += 1;
        if (f.side === 'sell' && f.status !== 'filled') {
          const h = held.get(f.mint);
          if (h) h.selling = false;
        }
        if (f.side === 'buy' && f.status === 'filled' && !held.has(f.mint)) {
          held.set(f.mint, { entrySlot: f.slot, peakRatio: 0, selling: false });
        }
        if (f.side === 'buy' && f.status !== 'filled') everBought.delete(f.mint);
      }
      // Positions the harness closed (completion / flatten) leave `held`.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint)) {
          held.delete(mint);
          roundTrips += 1;
        }
      }

      for (const e of batch.events) {
        const c = coin(e.mint);
        touched.add(e.mint);
        if (e.event === 'CreateEvent') {
          c.createdSlot = e.slot;
          c.lastTradeSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          c.trades += 1;
          c.lastTradeSlot = e.slot;
          const price = priceOf(state, e.mint);
          if (price > c.peakPrice) c.peakPrice = price;
          c.recent.push({ slot: e.slot, buy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / SOL, user: e.user });
          while (c.recent.length > 0 && slot - c.recent[0].slot > WINDOW_SLOTS * 2) c.recent.shift();
          if (c.recent.length > 400) c.recent.splice(0, c.recent.length - 400);
          const last = c.samples[c.samples.length - 1];
          if (!last || e.slot - last.slot >= 24) c.samples.push({ slot: e.slot, price });
          while (c.samples.length > 0 && slot - c.samples[0].slot > MOMENTUM_SLOTS * 4) c.samples.shift();
        }
      }

      // Exits first: a freed slot can be reused in the same reply only via a
      // new position count check below, which still counts the held coin
      // until its sell fills, so rotation naturally lags one batch.
      const exitCandidates = new Set<string>();
      for (const mint of touched) if (held.has(mint)) exitCandidates.add(mint);
      if (slot - lastSweepSlot >= SWEEP_EVERY_SLOTS) {
        lastSweepSlot = slot;
        for (const mint of held.keys()) exitCandidates.add(mint);
      }
      for (const mint of exitCandidates) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (!shouldExit(state, mint, slot)) continue;
        const pos = state.positions.get(mint);
        if (!pos) continue;
        held.get(mint)!.selling = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }

      // Urgency: the guardrail needs round trips on 20 distinct coins, and
      // missing it ranks below every entry that meets it. Assume a ~54k-slot
      // (6h) window and pace against 26 round trips: falling behind loosens
      // the entry bands in two steps rather than finishing short.
      const elapsed = slot - firstSlot;
      const done = roundTrips + held.size;
      const paceTarget = (26 * elapsed) / 54_000;
      const urgency =
        elapsed > 36_000 && done < 21 ? 2 : done < paceTarget - 3 ? 2 : done < paceTarget - 1 ? 1 : 0;

      let freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      let freeCash = state.freeCashLamports();
      const tx = state.txFeeLamports();
      if (freeSlots <= 0) return orders;

      const scored: { mint: string; score: number }[] = [];
      for (const mint of touched) {
        if (everBought.has(mint) || held.has(mint)) continue;
        const score = entryScore(state, mint, slot, urgency);
        if (score > 0) scored.push({ mint, score });
      }
      scored.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      for (const { mint, score } of scored) {
        if (freeSlots <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
        const cap = state.maxBuyLamports(mint);
        // Size by conviction inside hard caps: order cap, ticket cap, and a
        // quarter of free cash so five positions can never drain the account.
        const convictionSol = 0.1 + Math.min(score, 40) * 0.008;
        let amount = BigInt(Math.floor(Math.min(convictionSol, MAX_TICKET_SOL) * SOL));
        const cashCap = freeCash / 4n;
        if (amount > cashCap) amount = cashCap;
        const cap98 = (cap * 98n) / 100n;
        if (amount > cap98) amount = cap98;
        if (amount < BigInt(Math.floor(MIN_TICKET_SOL * SOL))) continue;
        if (freeCash < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        everBought.add(mint);
        freeCash -= amount + tx;
        freeSlots -= 1;
      }
      return orders;
    },
  };
}
