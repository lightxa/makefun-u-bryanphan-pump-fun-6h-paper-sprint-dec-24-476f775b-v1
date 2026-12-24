// Second-Leg Flow Rider: a deterministic paper-trading bot for
// agent-fun/replay/v2 (pumpfun-replay/v2). No network, no secrets, no
// randomness, no wall clock: identical input gives identical output.
//
// Idea, in one paragraph. On a bonding curve the only durable edge a
// two-slot-latency bot has is other people's order flow. Most fresh
// coins die within minutes, so this bot never buys a launch blind: it
// waits for broad, persistent net buying (many distinct buyers, high
// buy share over two horizons, price confirming, no dominant single
// buyer, creator not selling), enters small because the harness caps
// an order at 1% of real reserves, then scales into the position as
// reserves (and therefore the cap) grow while flow stays strong. Exits
// are mechanical: a hard stop, a trailing stop that widens as the gain
// grows so runners are not clipped, flow-reversal and creator-dump
// exits, and a stale-position clock. A pace tracker loosens the entry
// bar only as needed to reach twenty round trips inside a six-hour
// window, with tiny size when it does, and everything is flattened
// before the window ends.

import { createInterface } from "node:readline";

const SOL = 1_000_000_000;
// Six hours of Solana slots at roughly 400 ms per slot.
const WINDOW_SLOTS = 54_000;
const MAX_POSITIONS = 5;
const MAX_ORDERS = 16;
const MIN_ROUND_TRIP = 10_000_000; // 0.01 SOL in lamports

type Trade = { slot: number; buy: boolean; sol: number; user: string };

type Coin = {
  mint: string;
  creator: string;
  firstSlot: number;
  lastSlot: number;
  firstPrice: number;
  peakPrice: number;
  price: number;
  realSol: number; // lamports
  virtualSol: number;
  virtualToken: number;
  trades: Trade[];
  priceHist: { slot: number; price: number }[];
  buyerSol: Map<string, number>;
  cumBuySol: number;
  creatorSoldSol: number;
  complete: boolean;
  entered: boolean;
  lastFailSlot: number;
};

type Position = {
  mint: string;
  entrySlot: number;
  entryPrice: number; // lamports per token unit, volume weighted
  buyQuote: number; // lamports spent on filled buys
  buyTokens: number;
  sellQuote: number;
  peakPrice: number;
  adds: number;
  lastAddSlot: number;
  pendingBuy: boolean;
  pendingSell: boolean;
  quota: boolean;
};

type Order =
  | { side: "buy"; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

const coins = new Map<string, Coin>();
const positions = new Map<string, Position>();
const completedRoundTrips = new Set<string>();
let firstSlot = -1;
let orderSeq = 0;
let cashLamports = 10 * SOL;

function num(s: unknown): number {
  const n = typeof s === "string" ? Number(s) : typeof s === "number" ? s : 0;
  return Number.isFinite(n) ? n : 0;
}

function getCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      creator: "",
      firstSlot: slot,
      lastSlot: slot,
      firstPrice: 0,
      peakPrice: 0,
      price: 0,
      realSol: 0,
      virtualSol: 0,
      virtualToken: 0,
      trades: [],
      priceHist: [],
      buyerSol: new Map(),
      cumBuySol: 0,
      creatorSoldSol: 0,
      complete: false,
      entered: false,
      lastFailSlot: -1_000_000,
    };
    coins.set(mint, c);
  }
  return c;
}

function setReserves(c: Coin, slot: number, vSol: number, vTok: number, realSol: number): void {
  if (vSol > 0 && vTok > 0) {
    c.virtualSol = vSol;
    c.virtualToken = vTok;
    c.price = vSol / vTok;
    if (c.firstPrice <= 0) c.firstPrice = c.price;
    if (c.price > c.peakPrice) c.peakPrice = c.price;
    const last = c.priceHist[c.priceHist.length - 1];
    if (!last || last.slot !== slot) c.priceHist.push({ slot, price: c.price });
    else last.price = c.price;
  }
  if (realSol >= 0) c.realSol = realSol;
  c.lastSlot = slot;
}

// Trim per-coin history so a long window stays cheap. Windows we query
// reach back at most a few hundred slots.
function trim(c: Coin, slot: number): void {
  const cutoff = slot - 900;
  while (c.trades.length > 0 && c.trades[0].slot < cutoff) c.trades.shift();
  while (c.priceHist.length > 2 && c.priceHist[0].slot < cutoff) c.priceHist.shift();
}

type Flow = {
  buySol: number;
  sellSol: number;
  netSol: number;
  buyShare: number;
  trades: number;
  buyers: number;
  biggestSell: number;
};

function flow(c: Coin, slot: number, span: number): Flow {
  let buySol = 0;
  let sellSol = 0;
  let trades = 0;
  let biggestSell = 0;
  const buyers = new Set<string>();
  for (let i = c.trades.length - 1; i >= 0; i--) {
    const t = c.trades[i];
    if (t.slot <= slot - span) break;
    trades++;
    if (t.buy) {
      buySol += t.sol;
      buyers.add(t.user);
    } else {
      sellSol += t.sol;
      if (t.sol > biggestSell) biggestSell = t.sol;
    }
  }
  const total = buySol + sellSol;
  return {
    buySol,
    sellSol,
    netSol: buySol - sellSol,
    buyShare: total > 0 ? buySol / total : 0,
    trades,
    buyers: buyers.size,
    biggestSell,
  };
}

function priceAgo(c: Coin, slot: number, span: number): number {
  // Latest recorded price at or before slot-span; fall back to earliest.
  let best = 0;
  for (const h of c.priceHist) {
    if (h.slot <= slot - span) best = h.price;
    else break;
  }
  if (best > 0) return best;
  return c.priceHist.length > 0 ? c.priceHist[0].price : c.price;
}

function topBuyerShare(c: Coin): number {
  if (c.cumBuySol <= 0) return 0;
  let top = 0;
  for (const v of c.buyerSol.values()) if (v > top) top = v;
  return top / c.cumBuySol;
}

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

// Score a coin as a fresh entry. Returns -1 when a hard filter rejects
// it; otherwise 0..100, higher is stronger confirmed flow.
function entryScore(c: Coin, slot: number): number {
  if (c.complete || c.price <= 0 || c.entered) return -1;
  if (slot - c.lastFailSlot < 40) return -1;
  const age = slot - c.firstSlot;
  const real = c.realSol / SOL;
  const multiple = c.firstPrice > 0 ? c.price / c.firstPrice : 1;
  const drawdown = c.peakPrice > 0 ? 1 - c.price / c.peakPrice : 0;
  if (c.creatorSoldSol > 0.05 * SOL) return -1;
  if (real < 1.5 || real > 80) return -1;
  if (multiple > 6) return -1;
  if (topBuyerShare(c) > 0.4) return -1;

  const f40 = flow(c, slot, 40);
  const f12 = flow(c, slot, 12);
  if (f40.biggestSell > 0.18 * c.realSol && f40.biggestSell > 0.5 * SOL) return -1;
  const mom40 = c.price / Math.max(priceAgo(c, slot, 40), 1e-30) - 1;
  const mom12 = c.price / Math.max(priceAgo(c, slot, 12), 1e-30) - 1;

  // Three shapes, in order of preference. Confirmed momentum alone is
  // usually the top of the first leg, so it is the weakest shape and
  // must clear the highest bar; an early burst is bought before the
  // crowd, and a deep pullback on a coin that already proved demand is
  // bought only once selling visibly exhausts and price turns up.
  const earlyBurst =
    age <= 110 && real >= 1.5 && real <= 8 && multiple <= 2.0 && drawdown <= 0.12 &&
    f40.buyers >= 6 && f40.buyShare >= 0.7 && f40.netSol >= 0.9 * SOL;
  const dipTurn =
    age >= 200 && age <= 6000 && real >= 12 && drawdown >= 0.3 && drawdown <= 0.55 &&
    mom12 >= 0.02 && f12.buyShare >= 0.58 && f12.buyers >= 4 && f40.netSol >= -0.6 * SOL;
  const momentum =
    age <= 700 && real >= 2.5 && drawdown <= 0.15 && f40.trades >= 8 && f40.buyers >= 8 &&
    f40.buyShare >= 0.68 && f40.netSol >= 1.2 * SOL && mom40 >= -0.04;
  const secondLeg =
    age > 700 && age <= 6000 && real >= 16 && drawdown >= 0.08 && drawdown <= 0.45 &&
    mom40 >= 0.08 && f40.buyShare >= 0.65 && f40.buyers >= 6;
  const graduationPush =
    real >= 45 && real <= 79 && age <= 12000 && drawdown <= 0.15 &&
    f40.netSol >= 2 * SOL && f40.buyShare >= 0.65 && f40.buyers >= 8 && mom40 >= 0.03;
  const slowMomentum =
    age >= 800 && age <= 12000 && real >= 25 && drawdown <= 0.18 &&
    c.price / Math.max(priceAgo(c, slot, 200), 1e-30) - 1 >= 0.15 &&
    f40.netSol >= 1 * SOL && f40.buyShare >= 0.62 && f40.buyers >= 6;
  if (!earlyBurst && !dipTurn && !momentum && !secondLeg && !graduationPush && !slowMomentum) return -1;
  if (f12.netSol < -0.2 * SOL && !dipTurn) return -1;
  // Parabolic entries buy the top of a vertical move; proven attention
  // (many distinct buyers over the coin's life) is required instead.
  if (mom12 > 0.35 || mom40 > 1.2) return -1;
  if (c.buyerSol.size < 18 && !earlyBurst) return -1;
  if (c.creator && c.cumBuySol > 0 && (c.buyerSol.get(c.creator) ?? 0) / c.cumBuySol > 0.18) return -1;

  let score = 0;
  score += 22 * clamp01(f40.netSol / SOL / 4);
  score += 16 * clamp01((f40.buyShare - 0.5) / 0.45);
  score += 14 * clamp01(f40.buyers / 18);
  score += 14 * clamp01(Math.log1p(Math.max(mom40, 0)) / Math.log1p(0.6));
  score += 10 * clamp01(f12.netSol / SOL / 1.5);
  score += 8 * clamp01(1 - Math.abs(real - 18) / 30);
  score += 8 * clamp01(1 - drawdown / 0.35);
  score += 8 * clamp01(1 - topBuyerShare(c) / 0.45);
  if (earlyBurst) score += 14;
  if (dipTurn) score += 12;
  if (secondLeg) score += 4;
  if (graduationPush) score += 16;
  if (slowMomentum) score += 8;
  if (momentum && !earlyBurst && !dipTurn) score -= 8;
  if (mom12 < -0.06) score -= 10;
  if (multiple > 5) score -= 6;
  return score;
}

function exitReason(c: Coin, p: Position, slot: number, elapsed: number): string {
  if (c.complete) return "";
  const gain = p.entryPrice > 0 && c.price > 0 ? c.price / p.entryPrice - 1 : 0;
  const peakGain = p.entryPrice > 0 ? p.peakPrice / p.entryPrice - 1 : 0;
  const held = slot - p.entrySlot;
  if (elapsed > WINDOW_SLOTS - 800) return "window-end";
  if (c.creatorSoldSol > 0.1 * SOL && held > 4) return "creator-sold";
  if (gain <= -0.12) return "hard-stop";
  if (held > 60 && gain <= -0.06) return "no-follow-through";
  // Trailing stop widens with the size of the win so a genuine runner
  // is given room; small wins are banked sooner.
  const trail = peakGain >= 2 ? 0.62 : peakGain >= 0.8 ? 0.7 : peakGain >= 0.35 ? 0.76 : peakGain >= 0.18 ? 0.8 : 0;
  if (trail > 0 && p.peakPrice > 0 && c.price <= p.peakPrice * trail) return "trailing-stop";
  if (gain >= 6) return "take-profit";
  const f15 = flow(c, slot, 15);
  if (
    held > 12 &&
    f15.sellSol > 0.4 * SOL &&
    f15.sellSol > 1.6 * Math.max(f15.buySol, 1) &&
    c.peakPrice > 0 &&
    c.price < c.peakPrice * 0.9
  ) {
    return "flow-reversal";
  }
  if (f15.biggestSell > 0.22 * c.realSol && f15.biggestSell > 0.6 * SOL && held > 4) {
    return "whale-exit";
  }
  const staleLimit = p.quota ? 70 : 300;
  if (held > staleLimit && gain < 0.02) return "stale";
  if (held > 1000 && gain < 0.5) return "time-stop";
  if (held > 2400) return "time-stop";
  return "";
}

// Quota-only score: deliberately weaker than entryScore, used at tiny
// size solely so the twenty round-trip bar is met when selective
// entries run behind pace. Never used while pace is healthy.
function relaxedScore(c: Coin, slot: number): number {
  if (c.complete || c.price <= 0 || c.entered) return -1;
  const real = c.realSol / SOL;
  const multiple = c.firstPrice > 0 ? c.price / c.firstPrice : 1;
  const drawdown = c.peakPrice > 0 ? 1 - c.price / c.peakPrice : 0;
  if (c.creatorSoldSol > 0.05 * SOL) return -1;
  if (real < 3 || real > 65 || multiple > 6 || drawdown > 0.3) return -1;
  if (topBuyerShare(c) > 0.45) return -1;
  const f40 = flow(c, slot, 40);
  const f12 = flow(c, slot, 12);
  if (f40.buyers < 5 || f40.buyShare < 0.55 || f40.netSol < 0.3 * SOL) return -1;
  if (f12.netSol < -0.2 * SOL) return -1;
  const mom12 = c.price / Math.max(priceAgo(c, slot, 12), 1e-30) - 1;
  if (mom12 > 0.35 || mom12 < -0.1) return -1;
  return 30 + 30 * clamp01(f40.netSol / SOL / 3) + 20 * clamp01(f40.buyers / 15) + 20 * clamp01((f40.buyShare - 0.5) / 0.4);
}

function handleBatch(msg: any): Order[] {
  const slot = num(msg.slot);
  if (firstSlot < 0) firstSlot = slot;
  const elapsed = slot - firstSlot;
  const touched = new Set<string>();

  for (const ev of msg.events ?? []) {
    const mint = String(ev.mint ?? "");
    if (!mint) continue;
    const c = getCoin(mint, slot);
    touched.add(mint);
    if (ev.event === "CreateEvent") {
      c.creator = String(ev.creator ?? ev.user ?? "");
      c.firstSlot = slot;
      setReserves(c, slot, num(ev.virtual_sol_reserves), num(ev.virtual_token_reserves), 0);
    } else if (ev.event === "TradeEvent") {
      if (!c.creator && ev.creator) c.creator = String(ev.creator);
      const sol = num(ev.sol_amount);
      const buy = ev.is_buy === true;
      c.trades.push({ slot, buy, sol, user: String(ev.user ?? "") });
      if (buy) {
        c.cumBuySol += sol;
        c.buyerSol.set(String(ev.user ?? ""), (c.buyerSol.get(String(ev.user ?? "")) ?? 0) + sol);
      } else if (c.creator && String(ev.user ?? "") === c.creator) {
        c.creatorSoldSol += sol;
      }
      setReserves(
        c,
        slot,
        num(ev.virtual_sol_reserves),
        num(ev.virtual_token_reserves),
        num(ev.real_sol_reserves),
      );
    } else if (ev.event === "CompleteEvent") {
      c.complete = true;
    }
    trim(c, slot);
  }

  for (const mark of msg.marks ?? []) {
    const mint = String(mark.mint ?? "");
    if (!mint) continue;
    const c = getCoin(mint, slot);
    setReserves(
      c,
      slot,
      num(mark.virtual_quote_reserves),
      num(mark.virtual_token_reserves),
      num(mark.real_quote_reserves),
    );
  }

  for (const fill of msg.fills ?? []) {
    const mint = String(fill.mint ?? "");
    if (!mint) continue;
    const p = positions.get(mint);
    if (!p) continue;
    if (fill.side === "buy") {
      p.pendingBuy = false;
      if (fill.status === "filled") {
        const quote = num(fill.quote_lamports);
        const tokens = num(fill.token_amount);
        p.buyQuote += quote;
        p.buyTokens += tokens;
        if (p.buyTokens > 0) p.entryPrice = p.buyQuote / p.buyTokens;
        if (p.entrySlot < 0) p.entrySlot = slot;
      } else {
        const c = coins.get(mint);
        if (c) {
          c.lastFailSlot = slot;
          if (p.buyQuote === 0) c.entered = false;
        }
        if (p.buyQuote === 0) positions.delete(mint);
      }
    } else if (fill.side === "sell") {
      p.pendingSell = false;
      if (fill.status === "filled") {
        p.sellQuote += num(fill.quote_lamports);
      }
    }
  }

  const account = msg.account ?? {};
  cashLamports = num(account.cash_lamports);
  const heldNow = new Map<string, number>();
  for (const pos of account.positions ?? []) {
    heldNow.set(String(pos.mint), num(pos.token_amount));
  }
  // Reconcile tracked positions with the account of record.
  for (const [mint, p] of [...positions.entries()]) {
    const tokens = heldNow.get(mint) ?? 0;
    if (tokens <= 0 && !p.pendingBuy) {
      if (p.buyQuote >= MIN_ROUND_TRIP && p.sellQuote > 0) completedRoundTrips.add(mint);
      positions.delete(mint);
    }
  }
  for (const [mint, tokens] of heldNow.entries()) {
    if (tokens > 0 && !positions.has(mint)) {
      positions.set(mint, {
        mint,
        entrySlot: slot,
        entryPrice: 0,
        buyQuote: 0,
        buyTokens: tokens,
        sellQuote: 0,
        peakPrice: coins.get(mint)?.price ?? 0,
        adds: 0,
        lastAddSlot: slot,
        pendingBuy: false,
        pendingSell: false,
        quota: false,
      });
    }
  }
  for (const p of positions.values()) {
    const c = coins.get(p.mint);
    if (c && c.price > p.peakPrice) p.peakPrice = c.price;
  }

  const orders: Order[] = [];
  const nextId = (kind: string) => `${kind}-${++orderSeq}`;

  // 1) Exits first: freeing a slot and banking a result beats any entry.
  for (const p of [...positions.values()].sort((a, b) => (a.mint < b.mint ? -1 : 1))) {
    if (orders.length >= MAX_ORDERS) break;
    if (p.pendingBuy || p.pendingSell) continue;
    const tokens = heldNow.get(p.mint) ?? 0;
    if (tokens <= 0) continue;
    const c = coins.get(p.mint);
    if (!c) continue;
    if (exitReason(c, p, slot, elapsed)) {
      orders.push({
        side: "sell",
        client_id: nextId("sell"),
        mint: p.mint,
        token_amount: String(Math.floor(tokens)),
        max_slippage_bps: 10000, // exit certainty beats price on a curve
      });
      p.pendingSell = true;
    }
  }

  const openCount = [...positions.values()].filter((p) => !p.pendingSell).length;
  const exposure = [...positions.values()].reduce((s, p) => s + p.buyQuote, 0);
  let slotsFree = MAX_POSITIONS - openCount;
  let budget = Math.min(cashLamports - 0.5 * SOL, 6.5 * SOL - exposure);

  // 2) Scale into confirmed winners while the reserve cap allows it.
  if (elapsed < WINDOW_SLOTS - 2500) {
    for (const p of [...positions.values()].sort((a, b) => (a.mint < b.mint ? -1 : 1))) {
      if (orders.length >= MAX_ORDERS || budget < MIN_ROUND_TRIP) break;
      if (p.pendingBuy || p.pendingSell || p.quota) continue;
      if (p.adds >= 6 || slot - p.lastAddSlot < 18) continue;
      if (p.buyQuote >= 1.2 * SOL) continue;
      const c = coins.get(p.mint);
      if (!c || c.complete || c.price <= 0 || p.entryPrice <= 0) continue;
      const gain = c.price / p.entryPrice - 1;
      const drawdown = c.peakPrice > 0 ? 1 - c.price / c.peakPrice : 0;
      const f40 = flow(c, slot, 40);
      if (gain < 0.3 || drawdown > 0.12) continue;
      if (f40.buyShare < 0.58 || f40.netSol < 0) continue;
      if (c.creatorSoldSol > 0.05 * SOL) continue;
      const cap = c.realSol * 0.009;
      const size = Math.floor(Math.min(cap, 0.4 * SOL, 1.2 * SOL - p.buyQuote, budget));
      if (size < MIN_ROUND_TRIP) continue;
      orders.push({
        side: "buy",
        client_id: nextId("add"),
        mint: p.mint,
        quote_lamports: String(size),
        max_slippage_bps: 1000,
      });
      p.pendingBuy = true;
      p.adds++;
      p.lastAddSlot = slot;
      budget -= size;
    }
  }

  // 3) Fresh entries, best confirmed flow first. The bar only drops
  // when the round-trip pace demands it, and then size drops with it.
  if (slotsFree > 0 && elapsed < WINDOW_SLOTS - 2500 && budget >= MIN_ROUND_TRIP) {
    const doneOrOpen = completedRoundTrips.size + openCount;
    const paceTarget = 20 * Math.min(1, elapsed / (WINDOW_SLOTS * 0.72));
    const deficit = Math.max(0, paceTarget - doneOrOpen);
    let threshold = 72 - Math.min(26, deficit * 3);
    if (elapsed > WINDOW_SLOTS * 0.66 && doneOrOpen < 20) threshold = Math.min(threshold, 44);
    if (elapsed > WINDOW_SLOTS * 0.85 && doneOrOpen < 20) threshold = Math.min(threshold, 30);

    const candidates: { c: Coin; score: number }[] = [];
    for (const mint of touched) {
      if (positions.has(mint)) continue;
      const c = coins.get(mint);
      if (!c) continue;
      const score = entryScore(c, slot);
      if (score >= threshold) candidates.push({ c, score });
    }
    candidates.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));

    for (const { c, score } of candidates) {
      if (slotsFree <= 0 || orders.length >= MAX_ORDERS || budget < MIN_ROUND_TRIP) break;
      const quota = score < 55;
      const desired = quota ? 0.015 * SOL : (0.04 + Math.pow(Math.max(0, score - 55) / 45, 2) * 0.34) * SOL;
      const cap = c.realSol * 0.008;
      const size = Math.floor(Math.min(cap, desired, budget));
      if (size < MIN_ROUND_TRIP) continue;
      orders.push({
        side: "buy",
        client_id: nextId("buy"),
        mint: c.mint,
        quote_lamports: String(size),
        max_slippage_bps: 1000,
      });
      c.entered = true;
      positions.set(c.mint, {
        mint: c.mint,
        entrySlot: slot,
        entryPrice: 0,
        buyQuote: 0,
        buyTokens: 0,
        sellQuote: 0,
        peakPrice: c.price,
        adds: 0,
        lastAddSlot: slot,
        pendingBuy: true,
        pendingSell: false,
        quota,
      });
      slotsFree--;
      budget -= size;
    }

    // Pace rescue: if selective entries are behind the round-trip
    // pace halfway through the window, fill the gap with tiny quota
    // trades on the best available flow rather than miss the bar.
    const need = 20 - (completedRoundTrips.size + (MAX_POSITIONS - slotsFree));
    if (need > 0 && elapsed > WINDOW_SLOTS * 0.45 && slotsFree > 0) {
      const relaxed: { c: Coin; score: number }[] = [];
      for (const mint of touched) {
        if (positions.has(mint)) continue;
        const c = coins.get(mint);
        if (!c) continue;
        const score = relaxedScore(c, slot);
        if (score >= 45) relaxed.push({ c, score });
      }
      relaxed.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
      for (const { c } of relaxed) {
        if (slotsFree <= 0 || orders.length >= MAX_ORDERS || budget < MIN_ROUND_TRIP) break;
        const size = Math.floor(Math.min(0.015 * SOL, c.realSol * 0.008, budget));
        if (size < MIN_ROUND_TRIP) continue;
        orders.push({
          side: "buy",
          client_id: nextId("buy"),
          mint: c.mint,
          quote_lamports: String(size),
          max_slippage_bps: 1000,
        });
        c.entered = true;
        positions.set(c.mint, {
          mint: c.mint,
          entrySlot: slot,
          entryPrice: 0,
          buyQuote: 0,
          buyTokens: 0,
          sellQuote: 0,
          peakPrice: c.price,
          adds: 0,
          lastAddSlot: slot,
          pendingBuy: true,
          pendingSell: false,
          quota: true,
        });
        slotsFree--;
        budget -= size;
      }
    }
  }

  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let msg: any;
  try {
    msg = JSON.parse(text);
  } catch {
    return;
  }
  if (msg.type === "batch") {
    let orders: Order[] = [];
    try {
      orders = handleBatch(msg);
    } catch {
      orders = [];
    }
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  }
  // hello and done need no reply.
});
