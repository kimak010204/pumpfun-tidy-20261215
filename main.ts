// Sell-absorption and graduation-rider paper trader for pump.fun bonding curves.
//
// Idea, in one paragraph: most fresh curves die, and the few that run do it behind a
// broad crowd of distinct buyers pushing the real SOL reserve up fast, close to its
// peak. So this bot only probes a coin with a tiny order once that crowd is already
// visible, then pyramids into the position in cap-paced adds while it keeps proving
// itself (value up, reserve still growing), banks profit in stages on the way up,
// and cuts anything that stalls, dumps through its trailing reserve stop, or falls
// to the hard stop. Two extra doors sit beside the main momentum door: a
// sell-absorption door (a large sell that fresh buyers immediately absorb, reserve
// recovering toward the peak) and a graduation-rider rule (a proven winner whose
// reserve is marching toward completion gets wider trailing room, delayed harvests
// and dip adds instead of being sold into its own strength).
//
// Everything is decided from the batch stream alone: no clock, no randomness, no
// network, no files. The same batches always produce the same orders.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry doors -----------------------------------------------------------
const PROBE_MIN_RESERVE = 5.5; // SOL of real reserve before a probe is allowed
const PROBE_MAX_RESERVE = 30; // past this the cheap part of the curve is gone
const NEAR_PEAK = 0.82; // reserve must sit within 18% of its all-time peak
const WINDOW = 240; // slots of trade history the crowd stats look back over
const MIN_BUYERS = 16; // distinct buyers inside WINDOW
const MIN_BUY_SHARE = 0.65; // buys' share of traded SOL inside WINDOW
const MAX_SINGLE_BUYER = 0.48; // one wallet may not dominate the buying
const MIN_TRADES = 26; // trades inside WINDOW
const GROWTH_SLOTS = 60; // reserve growth is measured over this many slots
const MIN_GROWTH = 0.45; // reserve up at least 45% over GROWTH_SLOTS
const PROBE_OF_CAP = 0.35; // probe size as a share of the per-batch size cap

// Sell-absorption door: a dip that fresh buyers are already repairing.
const ABSORB_MIN_RESERVE = 8;
const ABSORB_MAX_RESERVE = 45;
const ABSORB_MIN_BUYERS = 16;
const ABSORB_MIN_BUY_SHARE = 0.6;
const ABSORB_MIN_GROWTH = 0.35;
const ABSORB_DIP = 0.88; // reserve dipped at least 12% under the peak...
const ABSORB_RECOVER = 0.93; // ...and has climbed back to 93% of it

// ---- pyramiding ------------------------------------------------------------
const ADD_OF_CAP = 0.88; // add size as a share of the per-batch size cap
const ADD_MIN_MULTIPLE = 1.15; // position value / cost needed before adding
const ADD_MIN_GAP = 3; // slots between adds on one coin
const ADD_MIN_RESERVE_GROWTH = 0.03; // reserve growth since the last add
const MAX_COST_SOL = 6; // most SOL committed to one coin at starting equity
const MAX_ADDS = 35;

// Dip adds into a proven winner (fresh buyers averaging the dip).
const DIP_ADD_OF_CAP = 0.6;
const DIP_ADD_MIN_PEAK_MULTIPLE = 2.0;
const DIP_ADD_MIN_BUYERS = 10;
const DIP_ADD_MIN_BUY_SHARE = 0.55;
const DIP_ADD_GAP = 25;

// ---- exits -----------------------------------------------------------------
const HARD_STOP = 0.72; // value / cost at or below this: sell everything
const TRAIL_ARM_MULTIPLE = 1.56; // trailing reserve stop arms past this gain
const TRAIL_DROP = 0.1; // sell when reserve falls 10% under its peak
const TRAIL_DROP_GRADUATION = 0.2; // wider room once graduation is in sight
const GRADUATION_RESERVE = 55; // SOL of reserve: completion is close
const STALL_SLOTS = 250; // no real progress by here: leave
const STALL_MAX_MULTIPLE = 1.05;
const QUIET_SLOTS = 250; // no trades at all for this long and not winning: leave
const TIME_STOP_SLOTS = 950;
const TIME_STOP_RIDER_SLOTS = 1700; // proven, still-growing winners may stay
// Staged harvests: [value/cost trigger, share of the position to bank].
const HARVEST: ReadonlyArray<readonly [number, number]> = [
  [1.57, 0.22],
  [2.21, 0.29],
  [4.0, 0.28],
  [8.0, 0.4],
];

// ---- risk ------------------------------------------------------------------
const DRAWDOWN_BREAKER = 0.3; // past this equity drawdown, sizes shrink
const DRAWDOWN_SCALE = 0.51;
const BUY_SLIPPAGE_BPS = 3000;
const ADD_SLIPPAGE_BPS = 5000;
const SELL_SLIPPAGE_BPS = 10_000;

interface Trade {
  slot: number;
  user: string;
  buy: boolean;
  sol: number;
}

interface Coin {
  trades: Trade[]; // recent trades, oldest first, pruned to a few hundred slots
  reserveSamples: Array<readonly [number, number]>; // [slot, reserve SOL]
  peakReserve: number;
  lastTradeSlot: number;
  banned: boolean; // fully exited once: never re-enter
}

interface Seat {
  entrySlot: number; // slot the first buy filled (decision slot until then)
  adds: number;
  lastAddSlot: number;
  lastAddReserve: number;
  harvestStage: number;
  harvestPending: boolean;
  exiting: boolean;
  peakMultiple: number;
  peakReserve: number; // peak reserve since entry
  totalBought: number; // SOL spent, for the per-coin cost cap
}

const coins = new Map<string, Coin>();
const seats = new Map<string, Seat>();
const boughtMints = new Set<string>();
let firstSlot = -1;
let peakEquity = 0;

function coinOf(mint: string): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { trades: [], reserveSamples: [], peakReserve: 0, lastTradeSlot: -1, banned: false };
    coins.set(mint, c);
  }
  return c;
}

function reserveOf(state: { curves: Map<string, { real_quote_reserves: bigint }> }, mint: string): number {
  const curve = state.curves.get(mint);
  return curve === undefined ? 0 : Number(curve.real_quote_reserves) / SOL;
}

/** Reserve growth over the last GROWTH_SLOTS slots, or null without old enough data. */
function reserveGrowth(c: Coin, slot: number, reserve: number): number | null {
  const target = slot - GROWTH_SLOTS;
  let base: number | null = null;
  for (const [s, r] of c.reserveSamples) {
    if (s > target) break;
    base = r;
  }
  if (base === null || base <= 0) return null;
  return reserve / base - 1;
}

interface Crowd {
  buyers: number;
  buyShare: number;
  topBuyerShare: number;
  trades: number;
}

function crowdStats(c: Coin, slot: number, window: number): Crowd {
  const from = slot - window;
  const byBuyer = new Map<string, number>();
  let buyVol = 0;
  let sellVol = 0;
  let trades = 0;
  for (const t of c.trades) {
    if (t.slot < from) continue;
    trades += 1;
    if (t.buy) {
      buyVol += t.sol;
      byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      sellVol += t.sol;
    }
  }
  let top = 0;
  for (const v of byBuyer.values()) if (v > top) top = v;
  const total = buyVol + sellVol;
  return {
    buyers: byBuyer.size,
    buyShare: total > 0 ? buyVol / total : 0,
    topBuyerShare: buyVol > 0 ? top / buyVol : 1,
    trades,
  };
}

/** Mark value of a holding in SOL, gross of the sell-side curve fee. */
function markValueSol(
  state: { curves: Map<string, { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }> },
  mint: string,
  tokens: bigint,
): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
  // tokens * vQuote / vToken, scaled to keep bigint precision, then to SOL.
  const lamports = (tokens * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
  return Number(lamports) / SOL;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();

    // Fold this batch's events into the per-coin memory.
    const touched = new Set<string>();
    for (const e of batch.events) {
      touched.add(e.mint);
      const c = coinOf(e.mint);
      if (e.event === 'TradeEvent') {
        c.trades.push({
          slot: e.slot,
          user: e.user,
          buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / SOL,
        });
        c.lastTradeSlot = e.slot;
        const reserve = Number(BigInt(e.real_quote_reserves)) / SOL;
        if (reserve > c.peakReserve) c.peakReserve = reserve;
        const samples = c.reserveSamples;
        if (samples.length === 0 || slot - samples[samples.length - 1][0] >= 4) {
          samples.push([slot, reserve]);
        }
      }
    }
    // Prune history of touched coins (amortised: only coins that traded).
    for (const mint of touched) {
      const c = coins.get(mint);
      if (c === undefined) continue;
      const tradeFloor = slot - 420;
      let drop = 0;
      while (drop < c.trades.length && c.trades[drop].slot < tradeFloor) drop += 1;
      if (drop > 0) c.trades.splice(0, drop);
      const sampleFloor = slot - 260;
      let sDrop = 0;
      while (sDrop < c.reserveSamples.length && c.reserveSamples[sDrop][0] < sampleFloor) sDrop += 1;
      if (sDrop > 0) c.reserveSamples.splice(0, sDrop);
    }

    // Fills: learn entry slots, advance harvests, release finished seats.
    for (const f of batch.fills) {
      const seat = seats.get(f.mint);
      if (f.side === 'buy' && f.status === 'filled') {
        boughtMints.add(f.mint);
        if (seat !== undefined) {
          seat.totalBought += Number(BigInt(f.quote_lamports)) / SOL;
        }
      }
      if (seat === undefined) continue;
      if (f.side === 'sell') {
        if (f.status === 'filled') {
          if (seat.harvestPending) {
            seat.harvestStage += 1;
            seat.harvestPending = false;
          }
        } else {
          seat.harvestPending = false;
          seat.exiting = false;
        }
      }
    }
    // A seat whose position is gone and has nothing in flight is finished.
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    for (const [mint, seat] of seats) {
      if (!state.positions.has(mint) && !pendingMints.has(mint)) {
        seats.delete(mint);
        const c = coins.get(mint);
        if (c !== undefined && boughtMints.has(mint)) c.banned = true;
      } else if (seat.exiting && !pendingMints.has(mint) && state.positions.has(mint)) {
        seat.exiting = false; // the exit order failed or was refused: decide again
      }
    }

    // Equity and the drawdown breaker.
    let equity = Number(state.cash) / SOL;
    for (const [mint, holding] of state.positions) {
      equity += markValueSol(state, mint, holding.token_amount) * 0.9875;
    }
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    const sizeScale = drawdown > DRAWDOWN_BREAKER ? DRAWDOWN_SCALE : 1;
    // A proven winner may absorb more once the account itself has grown.
    const maxCostSol = Math.min(9, Math.max(MAX_COST_SOL, equity * 0.55));

    const sellAll = (mint: string, seat: Seat): boolean => {
      const holding = state.positions.get(mint);
      if (holding === undefined || holding.token_amount === 0n) return false;
      if (orders.length >= maxOrders || pendingMints.has(mint)) return false;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      seat.exiting = true;
      pendingMints.add(mint);
      freeCash -= txFee;
      return true;
    };

    // ---- manage open seats: exits first, then harvests, then adds ----------
    interface AddPlan {
      mint: string;
      seat: Seat;
      multiple: number;
      shareOfCap: number;
      reserve: number;
    }
    const addPlans: AddPlan[] = [];

    for (const [mint, holding] of state.positions) {
      const seat = seats.get(mint);
      if (seat === undefined || seat.exiting) continue;
      const c = coinOf(mint);
      const reserve = reserveOf(state, mint);
      if (reserve > seat.peakReserve) seat.peakReserve = reserve;
      const cost = Number(holding.cost_lamports) / SOL;
      const value = markValueSol(state, mint, holding.token_amount) * 0.9875;
      const multiple = cost > 0 ? value / cost : 0;
      if (multiple > seat.peakMultiple) seat.peakMultiple = multiple;
      const age = slot - seat.entrySlot;
      const graduating = reserve >= GRADUATION_RESERVE;
      const growth = reserveGrowth(c, slot, reserve);

      // Hard stop.
      if (multiple <= HARD_STOP && age > 4) {
        sellAll(mint, seat);
        continue;
      }
      // Trailing reserve stop, armed only after a real gain.
      const trailDrop = graduating ? TRAIL_DROP_GRADUATION : TRAIL_DROP;
      if (
        seat.peakMultiple >= TRAIL_ARM_MULTIPLE &&
        seat.peakReserve > 0 &&
        reserve <= seat.peakReserve * (1 - trailDrop)
      ) {
        sellAll(mint, seat);
        continue;
      }
      // Stall and quiet exits: a probe that never proves itself frees its seat.
      if (age >= STALL_SLOTS && multiple < STALL_MAX_MULTIPLE) {
        sellAll(mint, seat);
        continue;
      }
      if (c.lastTradeSlot >= 0 && slot - c.lastTradeSlot >= QUIET_SLOTS && multiple < 1.3) {
        sellAll(mint, seat);
        continue;
      }
      // Time stop, with a rider extension for proven winners still climbing.
      const rider =
        multiple >= 2 && growth !== null && growth >= 0.1 && reserve >= 0.9 * seat.peakReserve;
      if (age >= (rider ? TIME_STOP_RIDER_SLOTS : TIME_STOP_SLOTS)) {
        sellAll(mint, seat);
        continue;
      }

      // Staged harvest. A graduating coin with a live crowd keeps its size:
      // the harvest is halved rather than skipped, so profit still banks.
      const stage = HARVEST[seat.harvestStage];
      if (stage !== undefined && !seat.harvestPending && !pendingMints.has(mint) && multiple >= stage[0]) {
        let share = stage[1];
        if (graduating && growth !== null && growth >= 0.15) share *= 0.5;
        const tokens = (holding.token_amount * BigInt(Math.round(share * 10_000))) / 10_000n;
        if (tokens > 0n && orders.length < maxOrders) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: tokens,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
          seat.harvestPending = true;
          pendingMints.add(mint);
          freeCash -= txFee;
          continue;
        }
      }

      // Pyramiding adds into strength.
      if (
        seat.adds < MAX_ADDS &&
        seat.totalBought < maxCostSol &&
        slot - seat.lastAddSlot >= ADD_MIN_GAP &&
        !pendingMints.has(mint)
      ) {
        const reserveGrew =
          seat.lastAddReserve <= 0 || reserve >= seat.lastAddReserve * (1 + ADD_MIN_RESERVE_GROWTH);
        if (multiple >= ADD_MIN_MULTIPLE && reserveGrew && reserve >= 0.9 * seat.peakReserve) {
          // Adds below a clear win still need a live crowd behind them; a
          // multiple earned on a fading tape is not proof enough to size up.
          let crowdOk = multiple >= 1.6;
          if (!crowdOk) {
            const crowd = crowdStats(c, slot, 120);
            crowdOk = crowd.buyers >= 7 && crowd.buyShare >= 0.45;
          }
          if (crowdOk) addPlans.push({ mint, seat, multiple, shareOfCap: ADD_OF_CAP, reserve });
        } else if (
          // Dip add: proven winner, reserve dipped off the peak, crowd still here.
          seat.peakMultiple >= DIP_ADD_MIN_PEAK_MULTIPLE &&
          multiple >= 1.1 &&
          seat.peakReserve > 0 &&
          reserve <= seat.peakReserve * 0.9 &&
          reserve >= seat.peakReserve * 0.78 &&
          slot - seat.lastAddSlot >= DIP_ADD_GAP
        ) {
          const crowd = crowdStats(c, slot, 120);
          if (crowd.buyers >= DIP_ADD_MIN_BUYERS && crowd.buyShare >= DIP_ADD_MIN_BUY_SHARE) {
            addPlans.push({ mint, seat, multiple, shareOfCap: DIP_ADD_OF_CAP, reserve });
          }
        }
      }
    }

    // Best multiple gets its add first when cash or order slots run short.
    addPlans.sort((a, b) => b.multiple - a.multiple);
    for (const plan of addPlans) {
      if (orders.length >= maxOrders) break;
      const cap = state.maxBuyLamports(plan.mint);
      if (cap === 0n) continue;
      let amount = (cap * BigInt(Math.round(plan.shareOfCap * sizeScale * 10_000))) / 10_000n;
      const roomSol = maxCostSol - plan.seat.totalBought;
      const room = BigInt(Math.max(0, Math.floor(roomSol * SOL)));
      if (amount > room) amount = room;
      if (amount < 10_000_000n) continue; // under 0.01 SOL an add is not worth a slot
      if (freeCash < amount + txFee) {
        amount = freeCash - txFee;
        if (amount < 10_000_000n) continue;
      }
      orders.push({
        side: 'buy',
        mint: plan.mint,
        quote_lamports: amount,
        max_slippage_bps: ADD_SLIPPAGE_BPS,
      });
      plan.seat.adds += 1;
      plan.seat.lastAddSlot = slot;
      plan.seat.lastAddReserve = plan.reserve;
      pendingMints.add(plan.mint);
      freeCash -= amount + txFee;
    }

    // ---- probes: new coins through the momentum or absorption door ---------
    let seatsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (seatsFree > 0 && orders.length < maxOrders) {
      // Guardrail urgency: if distinct round trips are behind, loosen the doors
      // as the window ages so the 20-coin minimum is never in danger.
      const elapsed = slot - firstSlot;
      const behind = boughtMints.size < 20;
      const relax = behind && elapsed > 45_000 ? 2 : behind && elapsed > 20_000 ? 1 : 0;
      const minBuyers = MIN_BUYERS - relax * 3;
      const minGrowth = MIN_GROWTH - relax * 0.15;
      const minBuyShare = MIN_BUY_SHARE - relax * 0.04;
      // Pace check for the 20-coin guardrail: roughly 20 round trips must land
      // inside a 6-hour window, so a slow start opens a looser filler door.
      const paceBehind =
        (elapsed > 18_000 && boughtMints.size < 10) ||
        (elapsed > 40_000 && boughtMints.size < 15) ||
        (elapsed > 65_000 && boughtMints.size < 20) ||
        (elapsed > 85_000 && boughtMints.size < 23);

      interface Candidate {
        mint: string;
        score: number;
        reserve: number;
      }
      const candidates: Candidate[] = [];
      for (const mint of touched) {
        if (seats.has(mint) || pendingMints.has(mint)) continue;
        const c = coins.get(mint);
        if (c === undefined || c.banned) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const reserve = Number(curve.real_quote_reserves) / SOL;
        if (reserve < 3 || reserve > ABSORB_MAX_RESERVE) continue;
        if (c.peakReserve <= 0) continue;
        const growth = reserveGrowth(c, slot, reserve);
        if (growth === null) continue;

        const momentumDoor =
          reserve >= PROBE_MIN_RESERVE &&
          reserve <= PROBE_MAX_RESERVE &&
          reserve >= c.peakReserve * NEAR_PEAK &&
          growth >= minGrowth;
        const absorptionDoor =
          reserve >= ABSORB_MIN_RESERVE &&
          growth >= ABSORB_MIN_GROWTH &&
          reserve >= c.peakReserve * ABSORB_RECOVER &&
          // it really dipped: the peak is meaningfully above where the
          // reserve sat a growth-window ago, or above the current reserve
          // path's low — approximated by peak vs. growth-implied base.
          c.peakReserve >= reserve / ABSORB_DIP - reserve * 0.12;
        const fillerDoor =
          paceBehind &&
          reserve >= 3 &&
          reserve >= c.peakReserve * 0.75 &&
          growth >= 0.12;
        if (!momentumDoor && !absorptionDoor && !fillerDoor) continue;

        const crowd = crowdStats(c, slot, WINDOW);
        if (momentumDoor) {
          if (crowd.trades < MIN_TRADES) continue;
          if (crowd.topBuyerShare > MAX_SINGLE_BUYER) continue;
          if (crowd.buyers < minBuyers || crowd.buyShare < minBuyShare) continue;
        } else if (absorptionDoor) {
          if (crowd.trades < MIN_TRADES) continue;
          if (crowd.topBuyerShare > MAX_SINGLE_BUYER) continue;
          if (crowd.buyers < ABSORB_MIN_BUYERS || crowd.buyShare < ABSORB_MIN_BUY_SHARE) continue;
        } else {
          // Filler door: decent crowd only; the probe stays small and the
          // usual proof rules decide whether it ever grows.
          if (crowd.trades < 14) continue;
          if (crowd.topBuyerShare > 0.55) continue;
          if (crowd.buyers < 8 || crowd.buyShare < 0.52) continue;
        }
        const score =
          crowd.buyers * 2 +
          growth * 30 +
          crowd.buyShare * 20 +
          Math.min(reserve, 30) * 0.4 +
          (absorptionDoor && !momentumDoor ? 6 : 0);
        candidates.push({ mint, score, reserve });
      }
      candidates.sort((a, b) => b.score - a.score);

      for (const cand of candidates) {
        if (seatsFree <= 0 || orders.length >= maxOrders) break;
        // Keep the last seat for a genuinely strong crowd unless we are behind
        // on distinct coins.
        if (seatsFree === 1 && !behind && cand.score < 70) break;
        const cap = state.maxBuyLamports(cand.mint);
        if (cap === 0n) continue;
        let amount = (cap * BigInt(Math.round(PROBE_OF_CAP * sizeScale * 10_000))) / 10_000n;
        if (amount < 10_000_000n) amount = 10_000_000n; // round-trip minimum
        if (amount > cap) amount = cap;
        if (freeCash < amount + txFee) continue;
        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        seats.set(cand.mint, {
          entrySlot: slot,
          adds: 0,
          lastAddSlot: slot,
          lastAddReserve: cand.reserve,
          harvestStage: 0,
          harvestPending: false,
          exiting: false,
          peakMultiple: 0,
          peakReserve: cand.reserve,
          totalBought: 0,
        });
        pendingMints.add(cand.mint);
        freeCash -= amount + txFee;
        seatsFree -= 1;
      }
    }

    return orders;
  },
});
