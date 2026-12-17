// Crowd-pyramid strategy for the pump.fun replay harness (agent-fun/replay/v2).
//
// Thesis: a few coins per window run organically toward graduation (real
// reserve 85 SOL) on broad crowd inflow. The buy cap is 1% of real reserve
// per batch, but a fresh order may be sent every batch, so conviction is
// expressed by hammering cap-sized adds on consecutive batches while the
// reserve keeps making highs and the position is in profit, banking
// fractions of the position at staged price multiples, and trailing out
// when the spot price rolls over from its peak. A small filler lane
// round-trips liquid coins until the 20-distinct-mints guardrail is safe.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  entryReserveSol: number;
  entryMaxReserveSol: number;
  entryMaxAgeSlots: number;
  entryMinTrades: number;
  entryMinBuyers: number;
  entryBuyShare: number;
  targetEquityFrac: number;
  absCapSol: number;
  maxMainPositions: number;
  addNearPeakFrac: number;
  addMinPriceMult: number;
  bank1Mult: number;
  bank1Frac: number;
  bank2Mult: number;
  bank2Frac: number;
  trailPriceDrop: number;
  loserMult: number;
  stallSlots: number;
  maxHoldSlots: number;
  maxMainEntriesPerCoin: number;
  reentryCooldownSlots: number;
  fillerTargetMints: number;
  fillerStakeSol: number;
  fillerMinReserveSol: number;
  fillerHoldSlots: number;
  slippageBps: number;
  probeFrac: number; // fraction of full target allowed before crowd proof
  addGrowthK: number; // target fraction unlocked per unit of reserve growth
  ddBrake: number; // equity drawdown from peak where sizing is cut
  ddBrakeScale: number;
  skimStep: number; // sell a slice each time price mult rises by this step (0 = off)
  skimSliceFrac: number;
  buyCapFrac: number; // fraction of the per-batch cap actually sent
  reentryMaxAgeSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  entryReserveSol: 28,
  entryMaxReserveSol: 34,
  entryMaxAgeSlots: 60,
  entryMinTrades: 30,
  entryMinBuyers: 25,
  entryBuyShare: 0.75,
  targetEquityFrac: 0.3,
  absCapSol: 14,
  maxMainPositions: 4,
  addNearPeakFrac: 0.95,
  addMinPriceMult: 0.98,
  bank1Mult: 1.8,
  bank1Frac: 0.5,
  bank2Mult: 2.6,
  bank2Frac: 0.5,
  trailPriceDrop: 0.35,
  loserMult: 0.75,
  stallSlots: 1200,
  maxHoldSlots: 12000,
  maxMainEntriesPerCoin: 3,
  reentryCooldownSlots: 300,
  fillerTargetMints: 24,
  fillerStakeSol: 0.015,
  fillerMinReserveSol: 3,
  fillerHoldSlots: 60,
  slippageBps: 1000,
  probeFrac: 0.06,
  addGrowthK: 1.2,
  ddBrake: 0.99,
  ddBrakeScale: 0.4,
  skimStep: 0.1,
  skimSliceFrac: 0.08,
  buyCapFrac: 1,
  reentryMaxAgeSlots: 60,
};

const sol = (x: number) => BigInt(Math.round(x * 1e9));

interface Coin {
  createdSlot: number;
  creator: string;
  trades: number;
  buyers: Set<string>;
  recent: { slot: number; buy: bigint; sell: bigint }[];
  recentBuy: bigint;
  recentSell: bigint;
  peakReserve: bigint;
  peakSlot: number;
  lane: 'main' | 'filler' | null;
  firstBuySlot: number;
  firstBuyReserve: bigint;
  peakPrice: number;
  bankStage: number;
  lastSkimMult: number;
  exitedSlot: number;
  roundTripped: boolean;
  boughtLamports: bigint;
  mainEntries: number;
}

export function createStrategy(p: Params) {
  const coins = new Map<string, Coin>();
  const hot = new Set<string>();
  let roundTrips = 0;
  let peakEquity = 0n;
  const countedTrip = new Set<string>();

  const coinOf = (mint: string, slot: number): Coin => {
    let c = coins.get(mint);
    if (!c) {
      c = {
        createdSlot: slot, creator: '', trades: 0, buyers: new Set(),
        recent: [], recentBuy: 0n, recentSell: 0n,
        peakReserve: 0n, peakSlot: slot, lane: null, firstBuySlot: -1, firstBuyReserve: 0n,
        peakPrice: 0, bankStage: 0, lastSkimMult: 1, exitedSlot: -1_000_000,
        roundTripped: false, boughtLamports: 0n, mainEntries: 0,
      };
      coins.set(mint, c);
    }
    return c;
  };

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const c = coinOf(e.mint, e.slot);
        c.createdSlot = e.slot;
        c.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const c = coinOf(e.mint, e.slot);
        c.trades++;
        const amt = BigInt(e.quote_amount);
        if (e.is_buy) {
          if (c.buyers.size < 500) c.buyers.add(e.user);
          c.recent.push({ slot: e.slot, buy: amt, sell: 0n });
          c.recentBuy += amt;
        } else {
          c.recent.push({ slot: e.slot, buy: 0n, sell: amt });
          c.recentSell += amt;
        }
        while (c.recent.length > 0 && e.slot - c.recent[0]!.slot > 600) {
          const r = c.recent.shift()!;
          c.recentBuy -= r.buy;
          c.recentSell -= r.sell;
        }
        const rq = BigInt(e.real_quote_reserves);
        if (rq > c.peakReserve) { c.peakReserve = rq; c.peakSlot = e.slot; }
        const hotFloor = sol(Math.min(p.entryReserveSol, p.fillerMinReserveSol));
        if (rq >= hotFloor) hot.add(e.mint);
        else if (rq < hotFloor / 2n) hot.delete(e.mint);
      }
    }
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const c = coins.get(f.mint);
      if (!c) continue;
      if (f.side === 'buy') c.boughtLamports += BigInt(f.quote_lamports);
      if (f.side === 'sell' && c.boughtLamports >= sol(0.01) && !countedTrip.has(f.mint)) {
        countedTrip.add(f.mint);
        roundTrips++;
        c.roundTripped = true;
      }
    }

    let equity = state.cash;
    for (const [mint, h] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve) equity += (h.token_amount * curve.virtual_quote_reserves) / (curve.virtual_token_reserves + h.token_amount);
    }

    if (equity > peakEquity) peakEquity = equity;
    const inDrawdown = peakEquity > 0n && Number(equity) < Number(peakEquity) * (1 - p.ddBrake);
    const sizeScale = inDrawdown ? p.ddBrakeScale : 1;

    const pendingBuy = new Map<string, bigint>();
    const pendingSell = new Map<string, bigint>();
    for (const po of state.pending.values()) {
      if (po.order.side === 'buy') pendingBuy.set(po.order.mint, (pendingBuy.get(po.order.mint) ?? 0n) + BigInt(po.order.quote_lamports));
      else pendingSell.set(po.order.mint, (pendingSell.get(po.order.mint) ?? 0n) + BigInt(po.order.token_amount));
    }
    const committed = state.committedPositionCount();
    const maxPositions = state.hello.caps.max_open_positions;
    const maxOrders = state.hello.caps.max_orders_per_batch;

    const buy = (mint: string, amount: bigint): boolean => {
      if (amount <= 0n || orders.length >= maxOrders || free < amount + tx) return false;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.slippageBps });
      free -= amount + tx;
      return true;
    };
    const sell = (mint: string, tokens: bigint): boolean => {
      if (tokens <= 0n || orders.length >= maxOrders) return false;
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: p.slippageBps });
      free -= tx;
      return true;
    };

    // --- exits, banks, and adds for held main positions
    let mainHeld = 0;
    const exitedNow = new Set<string>();
    for (const [mint, h] of state.positions) {
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!c || !curve || curve.complete) continue;
      const spot = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const avail = h.token_amount - (pendingSell.get(mint) ?? 0n);
      if (c.lane === 'filler') {
        const value = (h.token_amount * curve.virtual_quote_reserves) / (curve.virtual_token_reserves + h.token_amount);
        const mult = h.cost_lamports > 0n ? Number(value) / Number(h.cost_lamports) : 1;
        if (avail > 0n && (slot - c.firstBuySlot >= p.fillerHoldSlots || mult >= 1.25 || mult <= 0.8)) {
          if (sell(mint, avail)) { c.lane = null; c.exitedSlot = slot; exitedNow.add(mint); }
        }
        continue;
      }
      if (c.lane !== 'main') continue;
      mainHeld++;
      if (spot > c.peakPrice) c.peakPrice = spot;
      const priceMult = h.cost_lamports > 0n
        ? (spot * Number(h.token_amount)) / Number(h.cost_lamports)
        : 1;
      const priceDrop = c.peakPrice > 0 ? 1 - spot / c.peakPrice : 0;
      const stalled = slot - c.peakSlot >= p.stallSlots;
      const tooOld = slot - c.firstBuySlot >= p.maxHoldSlots;
      if (avail > 0n && (priceMult <= p.loserMult || priceDrop >= p.trailPriceDrop || tooOld || (stalled && priceMult < 1.25))) {
        if (sell(mint, avail)) { c.lane = null; c.exitedSlot = slot; exitedNow.add(mint); mainHeld--; }
        continue;
      }
      // continuous skim slices into strength
      if (p.skimStep > 0 && avail > 0n && priceMult >= 1.1 && priceMult >= c.lastSkimMult * (1 + p.skimStep)) {
        const part = (avail * BigInt(Math.round(p.skimSliceFrac * 1000))) / 1000n;
        if (sell(mint, part)) c.lastSkimMult = priceMult;
        continue;
      }
      // staged banks
      if (avail > 0n && c.bankStage === 0 && priceMult >= p.bank1Mult) {
        const part = (avail * BigInt(Math.round(p.bank1Frac * 1000))) / 1000n;
        if (sell(mint, part)) c.bankStage = 1;
        continue;
      }
      if (avail > 0n && c.bankStage === 1 && priceMult >= p.bank2Mult) {
        const part = (avail * BigInt(Math.round(p.bank2Frac * 1000))) / 1000n;
        if (sell(mint, part)) c.bankStage = 2;
        continue;
      }
      // hammer adds while the crowd keeps the reserve near its peak
      const targetByEquity = (equity * BigInt(Math.round(p.targetEquityFrac * sizeScale * 1000))) / 1000n;
      const absCap = sol(p.absCapSol);
      const fullTarget = targetByEquity < absCap ? targetByEquity : absCap;
      const growth = c.firstBuyReserve > 0n
        ? Number(curve.real_quote_reserves) / Number(c.firstBuyReserve)
        : 1;
      const unlock = Math.min(1, Math.max(p.probeFrac, (growth - 1) * p.addGrowthK));
      const target = (fullTarget * BigInt(Math.round(unlock * 1000))) / 1000n;
      const committedCost = h.cost_lamports + (pendingBuy.get(mint) ?? 0n);
      if (committedCost >= target) continue;
      if (priceMult < p.addMinPriceMult) continue;
      if (c.peakReserve > 0n && Number(curve.real_quote_reserves) < Number(c.peakReserve) * p.addNearPeakFrac) continue;
      const cap = (state.maxBuyLamports(mint) * BigInt(Math.round(p.buyCapFrac * 1000))) / 1000n;
      const room = target - committedCost;
      buy(mint, cap < room ? cap : room);
    }

    // --- open new main positions
    if (mainHeld < p.maxMainPositions && committed < maxPositions) {
      const cands: { mint: string; rq: bigint }[] = [];
      for (const mint of hot) {
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const c = coins.get(mint);
        if (!c || c.lane !== null) continue;
        const rq = curve.real_quote_reserves;
        if (rq < sol(p.entryReserveSol) || rq > sol(p.entryMaxReserveSol)) continue;
        const ageLimit = c.mainEntries > 0 ? p.reentryMaxAgeSlots : p.entryMaxAgeSlots;
        if (slot - c.createdSlot > ageLimit) continue;
        if (c.trades < p.entryMinTrades || c.buyers.size < p.entryMinBuyers) continue;
        if (slot - c.exitedSlot < p.reentryCooldownSlots) continue;
        if (c.mainEntries >= p.maxMainEntriesPerCoin) continue;
        const rb = c.recentBuy, rs = c.recentSell;
        if (rb + rs === 0n || Number(rb) / Number(rb + rs) < p.entryBuyShare) continue;
        cands.push({ mint, rq });
      }
      cands.sort((a, b) => (b.rq > a.rq ? 1 : b.rq < a.rq ? -1 : a.mint < b.mint ? -1 : 1));
      let slotsLeft = Math.min(p.maxMainPositions - mainHeld, maxPositions - committed);
      for (const { mint } of cands) {
        if (slotsLeft <= 0) break;
        const c = coins.get(mint)!;
        const cap = state.maxBuyLamports(mint);
        if (cap < sol(0.01)) continue;
        const probeByEquity = (equity * BigInt(Math.round(p.targetEquityFrac * p.probeFrac * 1000))) / 1000n;
        const firstBuy = cap < probeByEquity ? cap : probeByEquity;
        if (buy(mint, firstBuy > sol(0.01) ? firstBuy : cap)) {
          const curve = state.curves.get(mint)!;
          c.lane = 'main';
          c.mainEntries++;
          c.firstBuySlot = slot;
          c.firstBuyReserve = curve.real_quote_reserves;
          c.bankStage = 0;
          c.lastSkimMult = 1;
          c.peakPrice = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          slotsLeft--;
        }
      }
    }

    // --- filler lane for the distinct-mints guardrail
    const fillerActive = [...state.positions.keys()].some((m) => coins.get(m)?.lane === 'filler')
      || [...pendingBuy.keys()].some((m) => coins.get(m)?.lane === 'filler');
    if (roundTrips < p.fillerTargetMints && !fillerActive && committed < maxPositions) {
      let best: string | null = null;
      let bestRq = 0n;
      for (const mint of hot) {
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const c = coins.get(mint);
        if (!c || c.roundTripped || c.lane !== null) continue;
        if (slot - c.createdSlot > 6000) continue;
        const rq = curve.real_quote_reserves;
        if (rq < sol(p.fillerMinReserveSol)) continue;
        if (state.maxBuyLamports(mint) < sol(p.fillerStakeSol)) continue;
        if (rq > bestRq) { bestRq = rq; best = mint; }
      }
      if (best !== null && buy(best, sol(p.fillerStakeSol))) {
        const c = coins.get(best)!;
        c.lane = 'filler';
        c.firstBuySlot = slot;
      }
    }

    return orders.slice(0, maxOrders);
  }

  return { onBatch };
}
