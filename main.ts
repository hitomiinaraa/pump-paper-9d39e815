// Second-Wind Surfer: a deterministic paper-trading bot for the pump.fun replay.
//
// Idea in one paragraph: most fresh curves die, a few catch a second wind of
// broad buying and run toward graduation. This bot waits for that second wind
// to be visible in the tape -- many distinct buyers, buy volume dominating the
// last three quarters of a minute, the real SOL reserve climbing and price
// near its high -- then scales in over successive batches (the per-reply size
// cap is only 1% of the reserve, so one order is never the whole position).
// Winners are left alone to run; losers are cut when the reserve bleeds, the
// creator sells, price falls far from entry, or the trade simply stalls.
// A pace guard loosens the entry filters if too few distinct coins have been
// traded for the time elapsed, so the round-trip guardrail stays reachable.
//
// The hello message fixes capital and caps; every batch we answer with orders
// decided on that slot only. No clock, no randomness, no network: event
// timestamps and slot numbers are the only time source, so two runs of the
// same tape produce byte-identical order logs.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// Entry filters (the strict set; the pace guard relaxes some of these).
const MIN_RESERVE_SOL = 2.5;
const MAX_RESERVE_SOL = 42;
const MIN_TRADES = 16;
const MIN_BUYERS = 18;
const MIN_BUY_SHARE = 0.74;
const MIN_NET_FLOW_SOL = 1.0;
const FLOW_WINDOW_SEC = 45;
const MIN_RESERVE_GROWTH_SOL = 0.5;
const MAX_AGE_SEC = 1200;
const MIN_AGE_SEC = 8;

// Position management.
const SCALE_IN_WINDOW_SEC = 120;
const STOP_LOSS = 0.45;
const TRAIL_ARM_GAIN = 0.5;
const TRAIL_GIVEBACK = 0.45;
const RESERVE_DROP_EXIT = 0.17;
const STALL_AFTER_SEC = 1200;
const STALL_GAIN = 0.15;
const MAX_HOLD_SEC = 2700;
const REENTRY_COOLDOWN_SEC = 1200;
const MAX_ENTRIES_PER_COIN = 2;

interface TapePoint {
  t: number;
  signedSol: number;
  reserveSol: number;
}

interface CoinMemory {
  createdAt: number;
  creator: string | null;
  creatorSold: boolean;
  trades: number;
  buyers: Set<string>;
  tape: TapePoint[];
  peakReserveSol: number;
  peakPrice: number;
  lastPrice: number;
  lastReserveSol: number;
  lastSeenAt: number;
  complete: boolean;
  entries: number;
  cooldownUntil: number;
}

interface PositionMemory {
  targetLamports: number;
  firstDecisionAt: number;
  firstDecisionPrice: number;
  entryAt: number | null;
  peakPrice: number;
  peakReserveSol: number;
  exiting: boolean;
}

const coins = new Map<string, CoinMemory>();
const positions = new Map<string, PositionMemory>();
const tradedCoins = new Set<string>();
let firstEventAt: number | null = null;
let peakEquitySol = 0;

function coinFor(mint: string, at: number, creator: string | null): CoinMemory {
  let coin = coins.get(mint);
  if (coin === undefined) {
    coin = {
      createdAt: at,
      creator,
      creatorSold: false,
      trades: 0,
      buyers: new Set<string>(),
      tape: [],
      peakReserveSol: 0,
      peakPrice: 0,
      lastPrice: 0,
      lastReserveSol: 0,
      lastSeenAt: at,
      complete: false,
      entries: 0,
      cooldownUntil: 0,
    };
    coins.set(mint, coin);
  }
  if (coin.creator === null && creator !== null) coin.creator = creator;
  return coin;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function flowStats(coin: CoinMemory, now: number): { buyShare: number; netFlow: number; reserveGrowth: number } {
  let buy = 0;
  let sell = 0;
  let reserveThen: number | null = null;
  for (const point of coin.tape) {
    if (now - point.t <= FLOW_WINDOW_SEC) {
      if (point.signedSol > 0) buy += point.signedSol;
      else sell -= point.signedSol;
    } else {
      reserveThen = point.reserveSol;
    }
  }
  const total = buy + sell;
  return {
    buyShare: total > 0 ? buy / total : 0,
    netFlow: buy - sell,
    reserveGrowth: reserveThen === null ? coin.lastReserveSol : coin.lastReserveSol - reserveThen,
  };
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;
    const txFee = Number(state.txFeeLamports());
    let now = 0;

    // Fold this batch's events into per-coin memory. The shim has already
    // updated reserves and the account; we keep the tape it does not.
    const touched = new Set<string>();
    for (const event of batch.events) {
      const at = Number(event.timestamp);
      if (at > 0) {
        now = Math.max(now, at);
        if (firstEventAt === null) firstEventAt = at;
      }
      if (event.event === 'CreateEvent') {
        const coin = coinFor(event.mint, at, event.creator);
        coin.createdAt = at;
        coin.creator = event.creator;
        coin.lastReserveSol = 0;
        coin.lastPrice = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
        coin.peakPrice = Math.max(coin.peakPrice, coin.lastPrice);
        coin.lastSeenAt = at;
      } else if (event.event === 'TradeEvent') {
        const coin = coinFor(event.mint, at, event.creator);
        const reserve = Number(BigInt(event.real_quote_reserves)) / LAMPORTS;
        const price = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
        const quote = Number(BigInt(event.quote_amount)) / LAMPORTS;
        const sol = quote > 0 ? quote : Number(BigInt(event.sol_amount)) / LAMPORTS;
        coin.trades += 1;
        if (event.is_buy) coin.buyers.add(event.user);
        else if (coin.creator !== null && event.user === coin.creator) coin.creatorSold = true;
        coin.tape.push({ t: at, signedSol: event.is_buy ? sol : -sol, reserveSol: reserve });
        while (coin.tape.length > 0 && at - coin.tape[0].t > 240) coin.tape.shift();
        coin.lastReserveSol = reserve;
        coin.lastPrice = price;
        coin.peakReserveSol = Math.max(coin.peakReserveSol, reserve);
        coin.peakPrice = Math.max(coin.peakPrice, price);
        coin.lastSeenAt = at;
        touched.add(event.mint);
      } else {
        const coin = coinFor(event.mint, at, null);
        coin.complete = true;
        positions.delete(event.mint);
      }
    }
    if (now === 0) now = firstEventAt ?? 0;

    // Reconcile position memory with the account: a position whose buys are
    // still in flight exists here before it exists in the account.
    for (const [mint, memory] of positions) {
      const held = state.positions.get(mint);
      if (held !== undefined && memory.entryAt === null) memory.entryAt = now;
      let pendingBuys = 0;
      let pendingSells = 0;
      for (const pending of state.pending.values()) {
        if (pending.order.mint !== mint) continue;
        if (pending.order.side === 'buy') pendingBuys += 1;
        else pendingSells += 1;
      }
      if (held === undefined && pendingBuys === 0 && pendingSells === 0) {
        positions.delete(mint);
        const coin = coins.get(mint);
        if (coin !== undefined) coin.cooldownUntil = now + REENTRY_COOLDOWN_SEC;
      }
    }

    // Equity guardrail: mark holdings at the latest curve price (before sell
    // impact, so this is optimistic) and shrink or stop when deep underwater.
    let equitySol = Number(state.cash) / LAMPORTS;
    for (const [mint, held] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve !== undefined) {
        equitySol += (Number(held.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)) / LAMPORTS;
      }
    }
    peakEquitySol = Math.max(peakEquitySol, equitySol);
    // Only shrink size when equity itself nears the drawdown guardrail;
    // stopping entirely while underwater just locks the loss in.
    const sizeScale = equitySol < 5.6 ? 0.4 : equitySol < 7 ? 0.7 : 1;

    // Exits first: they free position slots and stop the bleeding.
    for (const [mint, memory] of positions) {
      if (orders.length >= orderCap) break;
      const held = state.positions.get(mint);
      const coin = coins.get(mint);
      const curve = state.curves.get(mint);
      if (coin === undefined || curve === undefined || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
      if (price > 0) memory.peakPrice = Math.max(memory.peakPrice, price);
      memory.peakReserveSol = Math.max(memory.peakReserveSol, reserve);
      if (held === undefined) continue;
      let sellPending = false;
      for (const pending of state.pending.values()) {
        if (pending.order.mint === mint && pending.order.side === 'sell') sellPending = true;
      }
      if (sellPending) continue;

      const avgCost = Number(held.cost_lamports) / Math.max(1, Number(held.token_amount));
      const gain = avgCost > 0 && price > 0 ? price / avgCost - 1 : 0;
      const peakGain = avgCost > 0 ? memory.peakPrice / avgCost - 1 : 0;
      const heldFor = memory.entryAt === null ? 0 : now - memory.entryAt;

      let urgent = false;
      let exit = memory.exiting;
      if (coin.creatorSold) { exit = true; urgent = true; }
      else if (gain <= -STOP_LOSS) { exit = true; urgent = true; }
      else if (heldFor > 60 && memory.peakReserveSol > 0 && reserve < memory.peakReserveSol * (1 - RESERVE_DROP_EXIT)) {
        exit = true; urgent = true;
      } else if (peakGain >= TRAIL_ARM_GAIN && price < memory.peakPrice * (1 - TRAIL_GIVEBACK)) exit = true;
      else if (heldFor >= MAX_HOLD_SEC) exit = true;
      else if (heldFor >= STALL_AFTER_SEC && gain < STALL_GAIN) exit = true;

      if (exit) {
        memory.exiting = true;
        orders.push({
          side: 'sell',
          mint,
          token_amount: held.token_amount,
          max_slippage_bps: urgent ? 3000 : 1800,
        });
      }
    }

    // Scale-ins: keep adding capped chunks toward the target while the tape
    // still supports the trade and price has not run away from the decision.
    let freeCash = Number(state.freeCashLamports());
    for (const [mint, memory] of positions) {
      if (orders.length >= orderCap) break;
      if (memory.exiting) continue;
      if (now - memory.firstDecisionAt > SCALE_IN_WINDOW_SEC) continue;
      const coin = coins.get(mint);
      const curve = state.curves.get(mint);
      if (coin === undefined || curve === undefined || curve.complete || coin.creatorSold) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price > memory.firstDecisionPrice * 1.15) continue;
      if (price < memory.firstDecisionPrice * 0.9) continue;
      let committed = 0;
      const held = state.positions.get(mint);
      if (held !== undefined) committed += Number(held.cost_lamports);
      for (const pending of state.pending.values()) {
        if (pending.order.mint === mint && pending.order.side === 'buy') {
          committed += Number(pending.order.quote_lamports);
        }
      }
      const remaining = memory.targetLamports - committed;
      if (remaining < LAMPORTS / 100) continue;
      const cap = Number(state.maxBuyLamports(mint));
      const chunk = Math.min(cap, remaining);
      if (chunk < LAMPORTS / 200 || freeCash < chunk + txFee) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(chunk)), max_slippage_bps: 200 });
      freeCash -= chunk + txFee;
    }

    // New entries. The pace guard compares distinct coins traded with the
    // time elapsed: behind pace, the filters loosen in two steps.
    const elapsed = firstEventAt === null ? 0 : now - firstEventAt;
    const behindPace = elapsed > 3600 && tradedCoins.size < (elapsed / 3600) * 4;
    const farBehind = elapsed > 4 * 3600 && tradedCoins.size < 20;
    const minBuyShare = farBehind ? 0.55 : behindPace ? MIN_BUY_SHARE - 0.07 : MIN_BUY_SHARE;
    const minTrades = farBehind ? 6 : behindPace ? 7 : MIN_TRADES;
    const minBuyers = farBehind ? 6 : behindPace ? 8 : MIN_BUYERS;
    const minReserve = farBehind ? 1.2 : behindPace ? 1.8 : MIN_RESERVE_SOL;
    const maxAge = farBehind ? 7200 : behindPace ? 3600 : MAX_AGE_SEC;

    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    // Positions we are scaling into already count as committed; brand-new
    // mints decided this batch must not overshoot the cap either.
    const decidedHere = new Set<string>();
    if (slots > 0 && sizeScale > 0) {
      interface Candidate { mint: string; score: number; targetLamports: number; price: number }
      const candidates: Candidate[] = [];
      for (const mint of touched) {
        if (positions.has(mint) || state.positions.has(mint)) continue;
        const coin = coins.get(mint);
        const curve = state.curves.get(mint);
        if (coin === undefined || curve === undefined || curve.complete) continue;
        if (coin.creatorSold || coin.entries >= MAX_ENTRIES_PER_COIN) continue;
        if (now < coin.cooldownUntil) continue;
        const age = now - coin.createdAt;
        if (age < MIN_AGE_SEC || age > maxAge) continue;
        const reserve = coin.lastReserveSol;
        if (reserve < minReserve || reserve > MAX_RESERVE_SOL) continue;
        if (coin.trades < minTrades || coin.buyers.size < minBuyers) continue;
        if (reserve < coin.peakReserveSol * 0.8) continue;
        if (coin.lastPrice < coin.peakPrice * 0.85) continue;
        const flow = flowStats(coin, now);
        if (flow.buyShare < minBuyShare) continue;
        if (flow.netFlow < (farBehind ? 0.4 : MIN_NET_FLOW_SOL)) continue;
        if (flow.reserveGrowth < MIN_RESERVE_GROWTH_SOL) continue;
        const score =
          flow.buyShare +
          Math.min(1, flow.netFlow / 10) +
          Math.min(1, coin.buyers.size / 40) +
          Math.min(0.5, reserve / 40);
        // Size grows with reserve depth (less price impact) and with score;
        // pace-filler trades stay small.
        let targetSol = Math.min(0.32, Math.max(0.13, reserve * 0.034));
        targetSol *= score > 2.0 ? 1.25 : score > 1.6 ? 1.0 : 0.75;
        if (farBehind) targetSol = Math.min(targetSol, 0.3);
        candidates.push({ mint, score, targetLamports: targetSol * sizeScale * LAMPORTS, price: coin.lastPrice });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const candidate of candidates) {
        if (slots <= 0 || orders.length >= orderCap) break;
        if (decidedHere.has(candidate.mint)) continue;
        const cap = Number(state.maxBuyLamports(candidate.mint));
        const chunk = Math.min(cap, candidate.targetLamports);
        if (chunk < LAMPORTS / 100 || freeCash < chunk + txFee) continue;
        orders.push({ side: 'buy', mint: candidate.mint, quote_lamports: BigInt(Math.floor(chunk)), max_slippage_bps: 200 });
        freeCash -= chunk + txFee;
        slots -= 1;
        decidedHere.add(candidate.mint);
        const coin = coins.get(candidate.mint);
        if (coin !== undefined) coin.entries += 1;
        tradedCoins.add(candidate.mint);
        positions.set(candidate.mint, {
          targetLamports: candidate.targetLamports,
          firstDecisionAt: now,
          firstDecisionPrice: candidate.price,
          entryAt: null,
          peakPrice: candidate.price,
          peakReserveSol: coin === undefined ? 0 : coin.lastReserveSol,
          exiting: false,
        });
      }
    }

    return orders;
  },
});
// A quiet closing note, added while the morning light was still deciding what colour to be.
