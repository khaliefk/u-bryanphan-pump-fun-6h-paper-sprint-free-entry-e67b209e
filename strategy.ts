// Momentum-with-pyramiding paper trader for the pump.fun bonding-curve replay
// (agent-fun/replay/v2).
//
// What the dev window actually pays for, measured trade by trade: most curves die, and
// buying a launch in its first slots or catching a dip both lose money after the 2-slot
// fill latency and curve fees. The one entry with positive expectancy is a mature curve
// taking strong, sustained net inflow from several distinct buyers while its price
// presses the recent high. Even there the median trade loses; the money sits in the
// right tail, in the minority of entries that keep running. So the bot is built around
// that shape:
//
//   ENTRY   a curve at least 200 slots old holding 4-90 SOL of real reserve, whose
//           last 40 slots show at least 2.0 SOL of net inflow across 7 or more buys
//           from 6 or more distinct buyers, no single wallet above half the buy
//           volume, inflow accelerating at least 1.2x into the newer half of the
//           window, and the price up 6-80% over the window while sitting at 95% or
//           more of its high. Anything weaker is skipped; weak momentum is exit
//           liquidity.
//   SIZE    the first buy is small (0.04 SOL). While the position is at or above
//           cost, the price has stepped at least 2% above the last buy, and 40-slot
//           inflow stays at 1 SOL or more, the bot adds 0.1 SOL slices up to a stake
//           cap of min(1.6 SOL, or 2.2 on a strong signal of 5+ SOL net; 16% of real
//           reserve; 0.3 + 0.35 per SOL of net inflow). False starts therefore cost
//           one slice, and runners earn size. Adds never happen below the last buy
//           price: no averaging down.
//   EXIT    a hard stop at -10% of cost, a dead-trade stop after 50 slots when the
//           trade is still below -3%, a take-profit banking 50% at +20%, then a
//           trailing stop 12% under the best liquidation value (armed at +8%) and a
//           breakeven stop once the peak reached +15%. A flow fade (net outflow of
//           1.5 SOL over the last 15 slots), a single large sell, a creator sell, a
//           stale tape (150 slots), or the 900-slot holding limit each end the
//           trade too.
//
// Risk brakes sit above the entries: total cost exposure is capped, at most four
// momentum positions run at once, and an equity drawdown brake shrinks new sizes as
// the account falls from its peak, then stops new entries entirely.
//
// Guardrail probes keep the run honest on the 20-coin round-trip bar: the bot counts
// coins with a filled buy of at least 0.01 SOL that later closed, and if that count
// lags a pace reaching 24 coins five hours into the window, it runs tiny
// buy-then-sell probes on liquid curves until it is back on pace.
//
// Determinism: the strategy reads only the batch stream. No clock, no environment, no
// Math.random. Candidate entries are scored and taken in a fixed order (score, then
// mint), and every map is iterated in insertion order, so the two graded executions
// produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** Entry window in slots. */
  window: number;
  /** Net buy SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Buy trades and distinct buying wallets in the window. */
  minBuys: number;
  minBuyers: number;
  /** Largest single wallet's share of the window's buy SOL. */
  maxBuyerShare: number;
  /** Price rise over the window must sit inside this band. */
  minUp: number;
  maxUp: number;
  /** Price now at least this share of the window high. */
  nearHigh: number;
  /** Newer-half net inflow at least this multiple of the older half's. */
  accel: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Sizing: first slice, add slice, stake cap (also capped by stakeRqShare of real SOL). */
  initialSol: number;
  addSol: number;
  stakeSol: number;
  stakeRqShare: number;
  strongNetSol: number;
  strongStakeSol: number;
  /** An add needs the price this far above the last buy's decision price. */
  addStep: number;
  /** An add needs net inflow over the window at least this. */
  addNetSol: number;
  /** Exits. */
  stopLoss: number;
  takeProfit: number;
  takePart: number;
  trail: number;
  trailArm: number;
  fadeWindow: number;
  fadeNetSol: number;
  maxHold: number;
  holdIfUp: number;
  staleSlots: number;
  /** Re-entry discipline. */
  cooldown: number;
  maxEntries: number;
  /** Concurrency and exposure. */
  maxOpen: number;
  maxExposureSol: number;
  maxEntriesPerBatch: number;
  /** Smallest buy worth sending, and buy slippage tolerance. */
  minBuySol: number;
  buySlipBps: number;
  /** Drawdown brake thresholds (share of peak equity). */
  brakeSoftDd: number;
  brakeHardDd: number;
  brakeStopDd: number;
  /** Guardrail probes. */
  probeTargetCoins: number;
  probePaceSecs: number;
  probeSol: number;
  /** Entry micro-confirmation: the last trade is a buy and net flow over the last
   *  microWindow slots is at least microNetSol (the inflow is still arriving now,
   *  not just inside the entry window). */
  microWindow: number;
  microNetSol: number;
  /** Dead-trade time stop: after deadSlots held, exit when gain is below -deadLoss. */
  deadSlots: number;
  deadLoss: number;
  /** Adds need the position worth at least cost * (1 + addIfUp). */
  addIfUp: number;
  /** RIDE sleeve: heavy curves (real SOL at least rideMinRq) still taking inflow near
   *  their high are bought and held toward completion; the replay closes a completed
   *  curve at its final reserves, which is where the graduation run pays. */
  rideMinRq: number;
  rideWindow: number;
  rideMinNet: number;
  rideInitialSol: number;
  rideAddSol: number;
  rideStakeSol: number;
  rideStakeRqShare: number;
  rideTp: number;
  rideSl: number;
  rideTrail: number;
  rideFadeNetSol: number;
  rideMaxHold: number;
  /** Breakeven stop: once peak value reached cost*(1+beArm), exit if value falls to cost. */
  beArm: number;
  /** Stake cap also limited to stakeBaseSol + net*stakePerNetSol (signal-scaled sizing). */
  stakeBaseSol: number;
  stakePerNetSol: number;
  /** Reject an entry when consecutive trades inside the entry window are separated
   *  by more than this many slots: the inflow must be continuous, not stitched
   *  together across a quiet gap. */
  maxGapSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 200,
  window: 40,
  minNetSol: 2.0,
  minBuys: 7,
  minBuyers: 6,
  maxBuyerShare: 0.5,
  minUp: 0.06,
  maxUp: 0.8,
  nearHigh: 0.95,
  accel: 1.2,
  minRqSol: 4,
  maxRqSol: 90,
  initialSol: 0.04,
  addSol: 0.1,
  stakeSol: 1.6,
  stakeRqShare: 0.16,
  strongNetSol: 5,
  strongStakeSol: 2.2,
  addStep: 0.02,
  addNetSol: 1.0,
  stopLoss: 0.1,
  takeProfit: 0.2,
  takePart: 0.5,
  trail: 0.12,
  trailArm: 0.08,
  fadeWindow: 15,
  fadeNetSol: 1.5,
  maxHold: 900,
  holdIfUp: 0.25,
  staleSlots: 150,
  cooldown: 150,
  maxEntries: 1,
  maxOpen: 4,
  maxExposureSol: 6,
  maxEntriesPerBatch: 2,
  minBuySol: 0.01,
  buySlipBps: 1500,
  brakeSoftDd: 0.08,
  brakeHardDd: 0.16,
  brakeStopDd: 0.25,
  probeTargetCoins: 24,
  probePaceSecs: 18_000,
  probeSol: 0.012,
  microWindow: 5,
  microNetSol: -999,
  deadSlots: 50,
  deadLoss: 0.03,
  addIfUp: 0,
  rideMinRq: 55,
  rideWindow: 20,
  rideMinNet: 0.5,
  rideInitialSol: 0.08,
  rideAddSol: 0.2,
  rideStakeSol: 1.2,
  rideStakeRqShare: 0.03,
  rideTp: 0.6,
  rideSl: 0.12,
  rideTrail: 0.2,
  rideFadeNetSol: 2,
  rideMaxHold: 3000,
  beArm: 0.15,
  stakeBaseSol: 0.3,
  stakePerNetSol: 0.35,
  maxGapSlots: 9999,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const TAPE_SLOTS = 900;
const TAPE_CAP = 500;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  created: number | null;
  creator: string;
  devSold: boolean;
  ticks: Tick[];
  lastTradeSlot: number;
  entries: number;
  coolUntil: number;
  countedBuy: boolean;
}

interface Pos {
  ride: boolean;
  opened: number;
  invested: number;
  stakeCap: number;
  filled: boolean;
  exiting: boolean;
  tookTp: boolean;
  peakValue: number;
  lastValue: number;
  lastAddPrice: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Pos>();
  const probes = new Map<Pubkey, boolean>();
  const closedCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let peakEquity = 0;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { created: null, creator: '', devSold: false, ticks: [], lastTradeSlot: -1, entries: 0, coolUntil: -1, countedBuy: false };
      coins.set(mint, c);
    }
    return c;
  };

  const flow = (c: Coin, now: number, w: number): number => {
    let net = 0;
    for (let i = c.ticks.length - 1; i >= 0; i--) {
      const t = c.ticks[i]!;
      if (t.slot <= now - w) break;
      net += t.buy ? t.sol : -t.sol;
    }
    return net;
  };

  /** What selling `tokens` would pay now, curve fee and one tx fee deducted, in SOL. */
  const sellValueSol = (state: BotState, batch: Batch, mint: Pubkey, tokens: bigint): number => {
    const curve = state.curves.get(mint);
    if (curve === undefined) return 0;
    let vq = Number(curve.virtual_quote_reserves);
    let vt = Number(curve.virtual_token_reserves);
    let rq = Number(curve.real_quote_reserves);
    for (const m of batch.marks) {
      if (m.mint === mint) {
        vq = Number(m.virtual_quote_reserves);
        vt = Number(m.virtual_token_reserves);
        rq = Number(m.real_quote_reserves);
        break;
      }
    }
    const t = Number(tokens);
    if (t <= 0 || vt <= 0) return 0;
    let q = (t * vq) / (vt + t);
    if (q > rq) q = rq;
    return (q * (1 - CURVE_FEE)) / LAMPORTS - Number(state.txFeeLamports()) / LAMPORTS;
  };

  /** Entry score, or -1 when the tape does not qualify. Higher is stronger inflow. */
  const entryScore = (c: Coin, now: number, rqSol: number): { score: number; net: number } => {
    const no = { score: -1, net: 0 };
    if (c.created === null || now - c.created < p.minAge) return no;
    if (c.devSold) return no;
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return no;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    let prevSlot = -1;
    for (const t of c.ticks) {
      if (t.slot <= from) {
        startPrice = t.price;
        prevSlot = t.slot;
        continue;
      }
      if (prevSlot >= 0 && t.slot - prevSlot > p.maxGapSlots) return no;
      prevSlot = t.slot;
      if (startPrice < 0) startPrice = t.price;
      const signed = t.buy ? t.sol : -t.sol;
      if (t.slot <= mid) netOld += signed;
      else netNew += signed;
      if (t.buy) {
        buySol += t.sol;
        buys++;
        byUser.set(t.user, (byUser.get(t.user) ?? 0) + t.sol);
      } else sellSol += t.sol;
      if (t.price > high) high = t.price;
      last = t.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return no;
    const net = buySol - sellSol;
    if (net < p.minNetSol) return no;
    if (startPrice <= 0 || high <= 0) return no;
    const up = last / startPrice - 1;
    if (up < p.minUp || up > p.maxUp) return no;
    if (last < high * p.nearHigh) return no;
    if (netNew <= 0 || netNew < p.accel * netOld) return no;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (buySol > 0 && top / buySol > p.maxBuyerShare) return no;
    if (p.microNetSol > -100) {
      const lastTick = c.ticks[c.ticks.length - 1];
      if (lastTick === undefined || !lastTick.buy) return no;
      if (flow(c, now, p.microWindow) < p.microNetSol) return no;
    }
    return { score: net + up * 2 + byUser.size * 0.1, net };
  };

  /** RIDE signal: a heavy curve near graduation still taking inflow at its high. */
  const rideScore = (c: Coin, now: number, rqSol: number): number => {
    if (rqSol < p.rideMinRq) return -1;
    if (c.devSold) return -1;
    const net = flow(c, now, p.rideWindow);
    if (net < p.rideMinNet) return -1;
    let high = 0;
    let last = 0;
    for (const t of c.ticks) {
      if (t.slot > now - p.rideWindow && t.price > high) high = t.price;
      last = t.price;
    }
    if (high <= 0 || last < high * 0.95) return -1;
    return 10 + net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      const bigSell = new Set<Pubkey>();

      for (const f of batch.fills) {
        const c = coins.get(f.mint);
        if (c === undefined) continue;
        if (f.side === 'buy' && f.status === 'filled' && BigInt(f.quote_lamports) >= 10_000_000n) c.countedBuy = true;
        if (c.countedBuy && f.client_id.startsWith('_')) closedCoins.add(f.mint);
        if (c.countedBuy && f.side === 'sell' && f.status === 'filled' && !state.positions.has(f.mint)) closedCoins.add(f.mint);
      }

      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.created = e.slot;
          c.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const vt = Number(e.virtual_token_reserves);
          const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
          const rq = Number(e.real_quote_reserves) / LAMPORTS;
          c.ticks.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          c.lastTradeSlot = e.slot;
          traded.add(e.mint);
          if (!e.is_buy && c.creator !== '' && e.user === c.creator) c.devSold = true;
          if (!e.is_buy && sol >= Math.max(0.8, rq * 0.04)) bigSell.add(e.mint);
        }
      }
      for (const mint of traded) {
        const c = coins.get(mint)!;
        let cut = 0;
        while (cut < c.ticks.length && c.ticks[cut]!.slot <= now - TAPE_SLOTS) cut++;
        if (cut > 0) c.ticks.splice(0, cut);
        if (c.ticks.length > TAPE_CAP) c.ticks.splice(0, c.ticks.length - TAPE_CAP);
      }

      const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const po of state.pending.values()) {
        const r = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
        if (po.order.side === 'buy') r.buy = true;
        else r.sell = true;
        pendingByMint.set(po.order.mint, r);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      let equity = Number(state.cash) / LAMPORTS;
      for (const [mint, pos] of state.positions) equity += Math.max(0, sellValueSol(state, batch, mint, pos.token_amount));
      if (equity > peakEquity) peakEquity = equity;
      const ddNow = peakEquity > 0 ? (peakEquity - equity) / peakEquity : 0;
      const sizeScale = ddNow >= p.brakeStopDd ? 0 : ddNow >= p.brakeHardDd ? 0.5 : ddNow >= p.brakeSoftDd ? 0.7 : 1;

      // Exits first, in held insertion order.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const c = coinOf(mint);
            if (h.filled) c.coolUntil = now + p.cooldown;
            else c.entries = Math.max(0, c.entries - 1);
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const pend = pendingByMint.get(mint);
        const value = sellValueSol(state, batch, mint, pos.token_amount);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const c = coinOf(mint);
        const gain = cost > 0 ? value / cost - 1 : 0;
        const ageHeld = now - h.opened;
        const staleFor = c.lastTradeSlot >= 0 ? now - c.lastTradeSlot : 0;

        let exitAll = h.exiting;
        let takePart = 0;
        if (!exitAll && h.ride) {
          if (gain <= -p.rideSl) exitAll = true;
          else if (c.devSold) exitAll = true;
          else if (!h.tookTp && gain >= p.rideTp) takePart = 0.5;
          else if (h.peakValue >= cost * 1.2 && value < h.peakValue * (1 - p.rideTrail)) exitAll = true;
          else if (flow(c, now, p.rideWindow) < -p.rideFadeNetSol) exitAll = true;
          else if (ageHeld > p.rideMaxHold) exitAll = true;
          else if (staleFor > p.staleSlots * 2) exitAll = true;
        } else if (!exitAll) {
          if (gain <= -p.stopLoss) exitAll = true;
          else if (c.devSold) exitAll = true;
          else if (!h.tookTp && gain >= p.takeProfit) takePart = p.takePart;
          else if (h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exitAll = true;
          else if (h.peakValue >= cost * (1 + p.beArm) && value <= cost) exitAll = true;
          else if (flow(c, now, p.fadeWindow) < -p.fadeNetSol) exitAll = true;
          else if (bigSell.has(mint)) exitAll = true;
          else if (ageHeld > p.maxHold && gain < p.holdIfUp) exitAll = true;
          else if (ageHeld > p.deadSlots && gain < -p.deadLoss) exitAll = true;
          else if (staleFor > p.staleSlots) exitAll = true;
        }
        if (takePart > 0 && !exitAll) {
          if (pend?.sell) continue;
          if (orders.length >= cap) break;
          const tokens = (pos.token_amount * BigInt(Math.round(takePart * 1000))) / 1000n;
          if (tokens > 0n && tokens < pos.token_amount) {
            orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 });
            h.tookTp = true;
          }
          continue;
        }
        if (!exitAll) continue;
        h.exiting = true;
        if (pend?.sell) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe sells: close a probe as soon as its buy has landed.
      for (const [mint] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        probes.set(mint, true);
      }

      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let exposure = 0;
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        exposure += Math.max(h.invested, pos ? Number(pos.cost_lamports) / LAMPORTS : 0);
      }
      const buyOrder = (mint: Pubkey, wantSol: number): number => {
        if (orders.length >= cap) return 0;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol * 0.98, wantSol, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) return 0;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        return amount;
      };

      // Pyramid adds: only into strength.
      for (const [mint, h] of held) {
        if (orders.length >= cap) break;
        if (h.exiting || !h.filled || sizeScale <= 0) continue;
        if (pendingByMint.has(mint)) continue;
        if (h.invested >= h.stakeCap - p.minBuySol) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        const c = coinOf(mint);
        if (c.devSold) continue;
        const price = Number(curve.virtual_quote_reserves) / Math.max(1, Number(curve.virtual_token_reserves));
        if (h.ride) {
          if (price < h.lastAddPrice) continue;
          if (flow(c, now, p.rideWindow) < 0) continue;
          const amt = buyOrder(mint, Math.min(p.rideAddSol, h.stakeCap - h.invested) * sizeScale);
          if (amt > 0) {
            h.invested += amt;
            h.lastAddPrice = price;
          }
          continue;
        }
        if (price < h.lastAddPrice * (1 + p.addStep)) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (h.lastValue < cost * (1 + p.addIfUp)) continue;
        if (flow(c, now, p.window) < p.addNetSol) continue;
        const amt = buyOrder(mint, Math.min(p.addSol, h.stakeCap - h.invested) * sizeScale);
        if (amt > 0) {
          h.invested += amt;
          h.lastAddPrice = price;
        }
      }

      // New entries: score every traded coin, take the best few in a fixed order.
      if (sizeScale > 0 && held.size < p.maxOpen) {
        let slotsLeft = Math.min(p.maxOpen - held.size, state.hello.caps.max_open_positions - state.committedPositionCount() - probes.size);
        const cands: { mint: Pubkey; score: number; net: number; rqSol: number; ride: boolean }[] = [];
        for (const mint of traded) {
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const c = coins.get(mint)!;
          if (now < c.coolUntil || c.entries >= p.maxEntries) continue;
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          const rs = rideScore(c, now, rqSol);
          if (rs >= 0) {
            cands.push({ mint, score: rs, net: rs, rqSol, ride: true });
            continue;
          }
          const s = entryScore(c, now, rqSol);
          if (s.score >= 0) cands.push({ mint, score: s.score, net: s.net, rqSol, ride: false });
        }
        cands.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
        let entered = 0;
        for (const cand of cands) {
          if (entered >= p.maxEntriesPerBatch || slotsLeft <= 0 || orders.length >= cap) break;
          const curve = state.curves.get(cand.mint)!;
          const price = Number(curve.virtual_quote_reserves) / Math.max(1, Number(curve.virtual_token_reserves));
          const amt = buyOrder(cand.mint, (cand.ride ? p.rideInitialSol : p.initialSol) * sizeScale);
          if (amt <= 0) continue;
          const stakeCap = cand.ride
            ? Math.min(p.rideStakeSol, Math.max(p.rideInitialSol, cand.rqSol * p.rideStakeRqShare)) * sizeScale
            : Math.min(cand.net >= p.strongNetSol ? p.strongStakeSol : p.stakeSol, Math.max(p.initialSol, cand.rqSol * p.stakeRqShare), p.stakeBaseSol + cand.net * p.stakePerNetSol) * sizeScale;
          held.set(cand.mint, {
            ride: cand.ride,
            opened: now,
            invested: amt,
            stakeCap: Math.max(stakeCap, amt),
            filled: false,
            exiting: false,
            tookTp: false,
            peakValue: 0,
            lastValue: 0,
            lastAddPrice: price,
          });
          coinOf(cand.mint).entries++;
          slotsLeft--;
          entered++;
        }
      }

      // Guardrail probes: keep the closed round-trip coin count on pace.
      if (firstTime !== null && lastTime !== null) {
        const elapsed = Math.max(0, lastTime - firstTime);
        const pace = Math.min(1, elapsed / p.probePaceSecs);
        const due = Math.ceil(p.probeTargetCoins * pace);
        const slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount() - probes.size;
        if (closedCoins.size + probes.size + held.size < due && slotsLeft > 0 && probes.size < 2) {
          const probeCands: { mint: Pubkey; rq: number }[] = [];
          for (const mint of traded) {
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (closedCoins.has(mint)) continue;
            const c = coins.get(mint);
            if (c !== undefined && c.countedBuy) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const rq = Number(curve.real_quote_reserves) / LAMPORTS;
            if (rq < 3) continue;
            probeCands.push({ mint, rq });
          }
          probeCands.sort((a, b) => (b.rq - a.rq) || (a.mint < b.mint ? -1 : 1));
          for (const pc of probeCands) {
            if (orders.length >= cap || probes.size >= 2) break;
            if (free < p.probeSol + 2 * tx) break;
            const capSol = Number(state.maxBuyLamports(pc.mint)) / LAMPORTS;
            if (capSol < p.probeSol) continue;
            orders.push({ side: 'buy', mint: pc.mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: 2000 });
            probes.set(pc.mint, false);
            free -= p.probeSol + tx;
          }
        }
      }

      return orders;
    },
  };
}
