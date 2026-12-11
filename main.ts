// Selective momentum paper-trading bot for pump.fun bonding curves
// (agent-fun/replay/v2). Deterministic: no clock, no randomness, no I/O
// beyond the protocol shim in vendor/.
//
// Idea: most fresh pump.fun coins bleed out, and curve fees (~1.25% round
// trip) plus tx fees punish churn and slow exits. Local grading showed
// late, large, patient momentum entries lose heavily; what survives is
// small, early and brief. So this bot only buys a young coin (under ~4
// minutes old, real reserve 1.5-12 SOL) after at least seven distinct
// buyers have pushed at least 1.5 SOL of net flow into the curve recently,
// the price is up modestly but not vertical, it still trades near its
// local high, and the creator has not sold. Exits are very fast: creator
// sale, -5% stop, +7% take-profit, a tight trailing stop, a flow-fade
// exit, and a hard ~16-second time limit. A pacing fallback relaxes the
// entry bar (with smaller stakes) if round trips lag the pace needed for
// the 20-coin guardrail in a six-hour window.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1e9;

// ---- tunable parameters (lamports unless noted) ---------------------------
const P = {
  stake: 0.05 * SOL, // target spend per main entry
  probeStake: 0.02 * SOL, // spend per late-window guardrail entry
  minStake: 0.02 * SOL, // smallest main buy worth its fees
  maxOpen: 4, // concurrent positions we allow ourselves (cap is 5)
  minRealSol: 1.5 * SOL, // real reserve window for entries
  maxRealSol: 12 * SOL,
  minAgeSlots: 5, // enter early, while the curve is still cheap
  maxAgeSlots: 600, // ~4 minutes: fresh coins only
  windowTrades: 20, // recent trades examined for buy pressure
  windowSlots: 300, // ...and they must be this recent
  minBuys: 9,
  minBuyers: 7,
  minNetFlow: 1.5 * SOL, // buys minus sells in the window
  minBuyShare: 0.7, // buy volume / total volume in the window
  maxBuyerShare: 0.5, // one wallet may not dominate the buying
  minRunUp: 0.02, // price gain across the window: enough to be real
  maxRunUp: 0.35, // ...but not already vertical (chasing tops loses)
  nearHigh: 0.94, // price must be at least this share of the local peak
  buySlippageBps: 1000,
  sellSlippageBps: 3000, // exits must fill; a stuck position is worse
  stopLoss: 0.95, // sell when estimated net proceeds <= 95% of cost
  takeProfit: 1.07, // bank +7% estimated net quickly; pumps reverse fast
  trailArm: 1.03, // trailing stop arms above +3%
  trailGiveBack: 0.02, // ...and fires 2% below the best ratio seen
  fadeTrades: 10, // recent trades examined for an exit fade
  fadeNetFlow: -0.2 * SOL, // net selling this heavy while not in profit
  maxHoldSlots: 40, // ~16 seconds, then out regardless
  staleSlots: 700, // no trades for this long: exit while we still can
  cooldownSlots: 1200, // per-coin pause after an exit
  maxEntriesPerCoin: 1,
  entryGapSlots: 40, // at most one new entry per this many slots
  // Guardrail pacing: the final window is ~6h (~54k slots). If completed
  // plus open round trips lag the pace needed for 20 coins, relax.
  paceCheckSlot: 9000,
  paceTargetAtCheck: 6,
  lateSlot: 24000,
  lateTarget: 14,
};

interface Print {
  slot: number;
  buy: boolean;
  lamports: number;
  user: Pubkey;
  price: number; // virtual quote / virtual token after the trade
}

interface Coin {
  createdSlot: number | null;
  creator: Pubkey | null;
  creatorSold: boolean; // creator dumping is the classic rug tell
  prints: Print[]; // last ~48 trades, oldest first
  peakPrice: number;
  entries: number;
  cooldownUntil: number;
  // open-position bookkeeping (null when flat)
  entrySlot: number | null;
  bestRatio: number;
  exitSent: boolean;
}

const coins = new Map<Pubkey, Coin>();
const boughtCoins = new Set<Pubkey>(); // filled buys >= 0.01 SOL
const roundTripped = new Set<Pubkey>(); // ...later sold: guardrail credit
let firstSlot: number | null = null;
let lastEntrySlot = -1_000_000;

function coinFor(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      createdSlot: null,
      creator: null,
      creatorSold: false,
      prints: [],
      peakPrice: 0,
      entries: 0,
      cooldownUntil: 0,
      entrySlot: null,
      bestRatio: 0,
      exitSent: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

// Estimated net SOL from selling `tokens` into the curve right now:
// constant-product gross, less ~1.25% curve fees, less one tx fee.
function netSellValue(state: BotState, mint: Pubkey, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens === 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const t = Number(tokens);
  if (vq <= 0 || vt <= 0) return 0;
  const gross = (vq * t) / (vt + t);
  return gross * 0.9875 - Number(state.txFeeLamports());
}

interface Flow {
  buys: number;
  buyers: number;
  net: number;
  buyShare: number;
  topBuyerShare: number;
  runUp: number;
  lastBuy: boolean;
}

function recentFlow(c: Coin, nowSlot: number, maxTrades: number, maxAge: number): Flow | null {
  const slice: Print[] = [];
  for (let i = c.prints.length - 1; i >= 0 && slice.length < maxTrades; i--) {
    const p = c.prints[i];
    if (nowSlot - p.slot > maxAge) break;
    slice.push(p);
  }
  if (slice.length < 4) return null;
  slice.reverse();
  let buys = 0;
  let buyVol = 0;
  let sellVol = 0;
  const perBuyer = new Map<Pubkey, number>();
  for (const p of slice) {
    if (p.buy) {
      buys++;
      buyVol += p.lamports;
      perBuyer.set(p.user, (perBuyer.get(p.user) ?? 0) + p.lamports);
    } else {
      sellVol += p.lamports;
    }
  }
  let top = 0;
  for (const v of perBuyer.values()) if (v > top) top = v;
  const first = slice[0].price;
  const last = slice[slice.length - 1].price;
  return {
    buys,
    buyers: perBuyer.size,
    net: buyVol - sellVol,
    buyShare: buyVol + sellVol > 0 ? buyVol / (buyVol + sellVol) : 0,
    topBuyerShare: buyVol > 0 ? top / buyVol : 1,
    runUp: first > 0 ? last / first - 1 : 0,
    lastBuy: slice[slice.length - 1].buy,
  };
}

// How far behind the 20-coin guardrail pace we are: 0 = on pace (strict
// entries only), 1 = behind (relaxed), 2 = late (small probes allowed).
function paceLevel(nowSlot: number): number {
  if (firstSlot === null) return 0;
  const elapsed = nowSlot - firstSlot;
  const credited = boughtCoins.size; // every filled buy is a future round trip
  if (elapsed >= P.lateSlot && credited < P.lateTarget) return 2;
  if (elapsed >= P.paceCheckSlot && credited < P.paceTargetAtCheck) return 1;
  return 0;
}

function entryQualifies(
  state: BotState,
  mint: Pubkey,
  c: Coin,
  nowSlot: number,
  level: number,
): number {
  // Returns the lamports to spend, or 0 for no entry.
  const curve = state.curves.get(mint);
  if (!curve || curve.complete) return 0;
  if (c.createdSlot === null) return 0;
  const age = nowSlot - c.createdSlot;
  if (age < P.minAgeSlots || age > P.maxAgeSlots) return 0;
  if (nowSlot < c.cooldownUntil || c.entries >= P.maxEntriesPerCoin) return 0;
  if (c.creatorSold) return 0;
  const real = Number(curve.real_quote_reserves);
  if (real < P.minRealSol || real > P.maxRealSol) return 0;
  const cap = Number(state.maxBuyLamports(mint)); // 1% of real reserve
  const flow = recentFlow(c, nowSlot, P.windowTrades, P.windowSlots);
  if (!flow || !flow.lastBuy) return 0;
  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (price <= 0 || c.peakPrice <= 0 || price < P.nearHigh * c.peakPrice) return 0;

  const strict =
    flow.buys >= P.minBuys &&
    flow.buyers >= P.minBuyers &&
    flow.net >= P.minNetFlow &&
    flow.buyShare >= P.minBuyShare &&
    flow.topBuyerShare <= P.maxBuyerShare &&
    flow.runUp >= P.minRunUp &&
    flow.runUp <= P.maxRunUp;
  if (strict) {
    const spend = Math.min(P.stake, cap);
    return spend >= P.minStake ? Math.floor(spend) : 0;
  }
  if (level >= 1) {
    const relaxed =
      flow.buys >= 5 &&
      flow.buyers >= 4 &&
      flow.net >= 0.5 * SOL &&
      flow.buyShare >= 0.55 &&
      flow.runUp >= 0.03 &&
      flow.runUp <= 1.2;
    if (relaxed) {
      const spend = Math.min(level >= 2 ? P.probeStake : P.stake * 0.6, cap);
      return spend >= 0.012 * SOL ? Math.floor(spend) : 0;
    }
  }
  return 0;
}

function shouldExit(state: BotState, mint: Pubkey, c: Coin, nowSlot: number): boolean {
  const holding = state.positions.get(mint);
  if (!holding || c.entrySlot === null) return false;
  const curve = state.curves.get(mint);
  if (curve?.complete) return false; // harness closes it for us
  const cost = Number(holding.cost_lamports);
  if (cost <= 0) return false;
  const ratio = netSellValue(state, mint, holding.token_amount) / cost;
  if (ratio > c.bestRatio) c.bestRatio = ratio;
  const held = nowSlot - c.entrySlot;
  if (c.creatorSold) return true;
  if (ratio <= P.stopLoss) return true;
  if (ratio >= P.takeProfit) return true;
  if (c.bestRatio >= P.trailArm && ratio <= c.bestRatio * (1 - P.trailGiveBack)) return true;
  if (held >= P.maxHoldSlots) return true;
  const lastPrint = c.prints[c.prints.length - 1];
  if (lastPrint && nowSlot - lastPrint.slot >= P.staleSlots && held >= P.staleSlots) return true;
  if (held >= 120 && ratio < 1.05) {
    const fade = recentFlow(c, nowSlot, P.fadeTrades, 300);
    if (fade && fade.net <= P.fadeNetFlow) return true;
  }
  return false;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const now = batch.slot;
  if (firstSlot === null) firstSlot = now;

  // Bookkeeping from fills: guardrail credit and per-coin entry/exit state.
  for (const f of batch.fills) {
    const c = coinFor(f.mint);
    if (f.status !== 'filled') {
      if (f.side === 'sell') c.exitSent = false; // retry the exit next batch
      continue;
    }
    if (f.side === 'buy') {
      if (BigInt(f.quote_lamports) >= LAMPORTS_PER_SOL / 100n) boughtCoins.add(f.mint);
      if (c.entrySlot === null) {
        c.entrySlot = f.slot;
        c.bestRatio = 0;
        c.exitSent = false;
      }
    } else {
      if (boughtCoins.has(f.mint)) roundTripped.add(f.mint);
      if (!state.positions.has(f.mint)) {
        c.entrySlot = null;
        c.bestRatio = 0;
        c.exitSent = false;
        c.cooldownUntil = now + P.cooldownSlots;
      }
    }
  }

  // Record this batch's chain activity for flow/price tracking.
  const touched: Pubkey[] = [];
  for (const e of batch.events) {
    const c = coinFor(e.mint);
    if (e.event === 'CreateEvent') {
      c.createdSlot = e.slot;
      c.creator = e.creator;
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (p > c.peakPrice) c.peakPrice = p;
    } else if (e.event === 'TradeEvent') {
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      c.prints.push({
        slot: e.slot,
        buy: e.is_buy,
        lamports: Number(BigInt(e.quote_amount)),
        user: e.user,
        price: p,
      });
      if (!e.is_buy && c.creator !== null && e.user === c.creator) c.creatorSold = true;
      if (c.prints.length > 48) c.prints.splice(0, c.prints.length - 48);
      if (p > c.peakPrice) c.peakPrice = p;
      touched.push(e.mint);
    }
  }

  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const pendingMints = new Set<Pubkey>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);

  // Exits first: freeing a slot matters more than a new entry.
  for (const mint of [...state.positions.keys()].sort()) {
    if (orders.length >= maxOrders) break;
    const c = coinFor(mint);
    if (c.exitSent || pendingMints.has(mint)) continue;
    if (!shouldExit(state, mint, c, now)) continue;
    const holding = state.positions.get(mint);
    if (!holding) continue;
    orders.push({
      side: 'sell',
      mint,
      token_amount: holding.token_amount,
      max_slippage_bps: P.sellSlippageBps,
    });
    c.exitSent = true;
    pendingMints.add(mint);
  }

  // Entries: only coins that traded this batch, best net flow first.
  const openCount = state.committedPositionCount();
  if (
    openCount < P.maxOpen &&
    now - lastEntrySlot >= P.entryGapSlots &&
    orders.length < maxOrders
  ) {
    const level = paceLevel(now);
    const seen = new Set<Pubkey>();
    const candidates: { mint: Pubkey; spend: number; net: number }[] = [];
    for (const mint of touched) {
      if (seen.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
      seen.add(mint);
      const c = coinFor(mint);
      const spend = entryQualifies(state, mint, c, now, level);
      if (spend <= 0) continue;
      const flow = recentFlow(c, now, P.windowTrades, P.windowSlots);
      candidates.push({ mint, spend, net: flow ? flow.net : 0 });
    }
    candidates.sort((a, b) => b.net - a.net || (a.mint < b.mint ? -1 : 1));
    let slotsFree = P.maxOpen - openCount;
    let free = Number(state.freeCashLamports());
    const tx = Number(state.txFeeLamports());
    for (const cand of candidates) {
      if (slotsFree <= 0 || orders.length >= maxOrders) break;
      if (free < cand.spend + tx) continue;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: BigInt(cand.spend),
        max_slippage_bps: P.buySlippageBps,
      });
      coinFor(cand.mint).entries++;
      free -= cand.spend + tx;
      slotsFree--;
      lastEntrySlot = now;
      break; // one new entry per batch at most: pacing beats piling in
    }
  }
  return orders;
}

await runBot({ onBatch });
