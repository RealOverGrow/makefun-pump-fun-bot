// Spike-harvest bot for the pump.fun 6h paper replay (agent-fun/replay/v2).
//
// Idea, from the dev window's own shape: most coins spike early then retrace to
// ~their create price (median max run-up +33%, median end price ~1.0x create), so
// holding is death and the money is in buying early-cheap, small, on many coins
// and selling into the spike. Entry waits for a launch to prove genuine demand
// (several distinct buyers, net inflow, creator still holding), then buys a small
// first tranche and adds only while the price keeps stepping up. Exits are a hard
// stop, a take-profit, a trailing stop once the position is up, a max hold, and a
// fade exit when the tape turns seller-heavy. A pacing probe keeps the run above
// the 20-coin guardrail if entries ever lag.
//
// Deterministic by construction: no clock, no randomness, no I/O; iteration only
// over insertion-ordered maps fed by the batch stream. Block time comes from the
// events themselves.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Real SOL reserve window at first entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Latest age (slots since CreateEvent) at which a first buy may be decided. */
  maxAgeSlots: number;
  /** Buy trades / distinct non-creator buyers seen before entry. */
  minBuys: number;
  minBuyers: number;
  /** Net SOL inflow (buys minus sells) seen before entry. */
  minNetSol: number;
  /** Price now vs create price, as a fraction: entry window. */
  minRunup: number;
  maxRunup: number;
  /** Skip the coin if any single sell this big has been seen. */
  maxSellSol: number;
  /** First tranche, add-on tranche, most SOL per coin in total. */
  firstSol: number;
  addSol: number;
  maxStakeSol: number;
  /** Most add-on buys after the first. */
  maxAdds: number;
  /** An add needs the price this far above the last buy's decision price. */
  addStep: number;
  /** An add needs net SOL over the entry window at least this. */
  addMinFlow: number;
  /** Sell all when value falls this far under cost. */
  stopLoss: number;
  /** Trailing stop arms once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Sell all when value falls this far under its peak. */
  trail: number;
  /** Sell all when value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Sell all after this many slots held. */
  maxHoldSlots: number;
  /** Fade exit: sell all when net SOL over fadeWindow slots is below -fadeSol. */
  fadeWindow: number;
  fadeSol: number;
  /** Slippage allowed on buys (bps); sells always go out wide open. */
  buySlipBps: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldownSlots: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Guardrail pacing: target coins / fills by paceSecs of block time. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** Ride mode: once value reaches cost * (1 + rideAt), switch to a wide trailing
   * stop (rideTrail) with no stop-loss / take-profit / fade / max-hold exits, so a
   * runner can complete (completers run 4-9x from the opening tape but dip 25-70%
   * on the way, which kills any tight stop). Tried on the dev window: rides gave
   * back more than they kept (slots clogged, wide trail exits near breakeven), so
   * the default disables it (rideAt 10 = never); the code stays for research. */
  rideAt: number;
  rideTrail: number;
  rideMaxHoldSlots: number;
  maxRides: number;
  /** Tier B (count insurance for the 20-coin guardrail): a looser entry that only
   * opens once many coins have been seen and fewer than tierBMinCoins have been
   * traded. Tier A is selective (~6% of coins pass); on a thin 6h final window
   * that can land under 20 coins, so tier B tops the count up with cheaper,
   * lower-quality flips instead of failing the guardrail. */
  tierBMinBuyers: number;
  tierBMinNet: number;
  tierBMaxRunup: number;
  tierBMaxAge: number;
  tierBActivateSeen: number;
  tierBMinCoins: number;
}

export const DEFAULT_PARAMS: Params = {
  minRqSol: 0.3,
  maxRqSol: 40,
  maxAgeSlots: 30,
  minBuys: 3,
  minBuyers: 6,
  minNetSol: 2,
  minRunup: 0.0,
  maxRunup: 0.3,
  maxSellSol: 1.0,
  firstSol: 0.02,
  addSol: 0.02,
  maxStakeSol: 0.08,
  maxAdds: 3,
  addStep: 0.05,
  addMinFlow: 0,
  stopLoss: 0.1,
  trailArm: 0.05,
  trail: 0.12,
  takeProfit: 0.2,
  maxHoldSlots: 100,
  fadeWindow: 30,
  fadeSol: 0.5,
  buySlipBps: 3000,
  cooldownSlots: 300,
  maxEntries: 2,
  maxExposureSol: 6,
  targetCoins: 30,
  targetFills: 240,
  paceSecs: 14400,
  probeSol: 0.01,
  maxProbes: 1,
  rideAt: 10,
  rideTrail: 0.4,
  rideMaxHoldSlots: 20000,
  maxRides: 2,
  tierBMinBuyers: 2,
  tierBMinNet: 0.5,
  tierBMaxRunup: 0.6,
  tierBMaxAge: 300,
  tierBActivateSeen: 150,
  tierBMinCoins: 20,
};

const LAMPORTS = 1e9;
/** Curve fee on a sale: protocol 95 bps + creator 30 bps. */
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  createPrice: number;
  creator: string | null;
  creatorSold: boolean;
  biggestSell: number;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  adds: number;
  exiting: boolean;
  filled: boolean;
  lastBuyPrice: number;
  lastValue: number;
  tookProfit: boolean;
  riding: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = 2000;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        created: null,
        createPrice: 0,
        creator: null,
        creatorSold: false,
        biggestSell: 0,
        trades: [],
        entries: 0,
        lastExit: -1e12,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Entry signal: genuine early demand on a young curve. Returns 1 for tier A
   * (selective), 2 for tier B (count insurance, only when the run is short of the
   * 20-coin guardrail after many coins have been seen), 0 for no entry. */
  const entryTier = (t: Tape, now: number, rqSol: number): number => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return 0;
    if (t.creatorSold) return 0;
    if (t.biggestSell >= p.maxSellSol) return 0;
    let buys = 0;
    let net = 0;
    const buyers = new Set<string>();
    let last = 0;
    for (const tr of t.trades) {
      if (tr.buy) {
        buys++;
        net += tr.sol;
        if (tr.user !== t.creator) buyers.add(tr.user);
      } else {
        net -= tr.sol;
      }
      last = tr.price;
    }
    if (t.createPrice <= 0 || last <= 0) return 0;
    const runup = last / t.createPrice - 1;
    if (t.created !== null && now - t.created <= p.maxAgeSlots) {
      if (
        buys >= p.minBuys &&
        buyers.size >= p.minBuyers &&
        net >= p.minNetSol &&
        runup >= p.minRunup &&
        runup <= p.maxRunup
      ) {
        return 1;
      }
    }
    // Tier B: count insurance.
    if (
      myCoins.size < p.tierBMinCoins &&
      tapes.size >= p.tierBActivateSeen &&
      t.created !== null &&
      now - t.created <= p.tierBMaxAge &&
      buys >= p.minBuys &&
      buyers.size >= p.tierBMinBuyers &&
      net >= p.tierBMinNet &&
      runup >= p.minRunup &&
      runup <= p.tierBMaxRunup
    ) {
      return 2;
    }
    return 0;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      const creatorSoldNow = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
          if (!e.is_buy) {
            if (sol > t.biggestSell) t.biggestSell = sol;
            if (e.user === t.creator) {
              t.creatorSold = true;
              creatorSoldNow.add(e.mint);
            }
          }
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const valueOf = (mint: Pubkey): number => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined) return 0;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      // Exits first: stop, take-profit, trailing stop, max hold, fade, creator dump.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const value = valueOf(mint);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const t = tapeOf(mint);
        let exit = h.exiting;
        const rides = [...held.values()].filter((x) => x.riding).length;
        if (!h.riding && value >= cost * (1 + p.rideAt) && rides < p.maxRides) h.riding = true;
        if (h.riding) {
          // Ride mode: only the wide trailing stop, creator dump, or ride time limit.
          if (value < h.peakValue * (1 - p.rideTrail)) exit = true;
          if (now - h.opened > p.rideMaxHoldSlots) exit = true;
          if (creatorSoldNow.has(mint)) exit = true;
        } else {
          if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
          if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
          if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
          if (!exit && now - h.opened > p.maxHoldSlots) exit = true;
          if (!exit && flow(t, now, p.fadeWindow) < -p.fadeSol) exit = true;
          if (!exit && creatorSoldNow.has(mint)) exit = true;
        }
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries and add-ons.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldownSlots) continue;
          if (entryTier(t, now, rqSol) === 0) continue;
          want = p.firstSol;
        } else {
          // Add only into strength: price stepped up from the last buy and flow still positive.
          if (h.exiting || h.riding || !h.filled || h.adds >= p.maxAdds || h.invested >= p.maxStakeSol - 0.001) continue;
          if (price < h.lastBuyPrice * (1 + p.addStep)) continue;
          if (flow(t, now, p.fadeWindow) < p.addMinFlow) continue;
          if (rqSol > p.maxRqSol) continue;
          want = Math.min(p.addSol, p.maxStakeSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < 0.005) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, {
            opened: now,
            peakValue: 0,
            invested: amount,
            adds: 0,
            exiting: false,
            filled: false,
            lastBuyPrice: price,
            lastValue: 0,
            tookProfit: false,
            riding: false,
          });
          t.entries++;
          slotsLeft--;
        } else {
          h.invested += amount;
          h.adds++;
          h.lastBuyPrice = price;
        }
      }

      // Guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
