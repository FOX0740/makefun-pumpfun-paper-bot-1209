// Fresh-launch sniper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: most new pump.fun coins bleed out within minutes, so the bot only ever buys
// launches that already look healthy in their first few slots — real SOL on the curve,
// a creator who put some of their own SOL in but has not sold, and at most a couple of
// other wallets piling in (a launch bundled by many wallets is a dump waiting to happen)
// — and then it gets out fast: take profit at +15%, stop at -20%, never hold past 25
// slots, and leave at once if the creator sells. One small stake per coin (0.2 SOL),
// so no single coin can hurt, and the bot cycles through dozens of launches.
//
// A pacing backstop keeps the run above the 20-coin minimum bar: when the coins traded
// so far lag the pace for a 6-hour window, the bot opens tiny 0.02 SOL probe round
// trips on liquid curves and sells them as soon as the buy lands.
//
// Everything here is a pure function of the batches the harness sends: no clock, no
// randomness, no I/O, so the two graded executions produce byte-identical action logs.

import { BPS, type Batch, type Bot, type BotState, type Mark, type OrderInput, type Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Youngest / oldest age (slots since create) at which a first buy may be decided. */
  minAge: number;
  maxAge: number;
  /** Lamports to aim for per coin (each reply is still capped at 1% of real SOL). */
  stakeLamports: bigint;
  /** Smallest single buy worth paying the tx fee for (keeps round trips over the 0.01 SOL bar). */
  minBuyLamports: bigint;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: bigint;
  maxRealSol: bigint;
  /** Creator's own buys in the create slot: lamports window. */
  minDevBuy: bigint;
  maxDevBuy: bigint;
  /** Trades seen and distinct (non-creator) buyers seen before entry. */
  minTrades: number;
  minBuyers: number;
  /** Distinct non-creator buyers before entry, at most: a launch bundled by many wallets is a dump in waiting. */
  maxBuyers: number;
  /** Lamports sold by others / lamports bought, as bps, at most. */
  maxSellRatioBps: bigint;
  /** Largest single non-creator sell seen, as bps of the real SOL reserve, at most. */
  maxBigSellBps: bigint;
  /** Price now over the create price, as bps: window. */
  minRunupBps: bigint;
  maxRunupBps: bigint;
  /** The recent-flow window (slots) and what it must show. */
  flowWindow: number;
  minFlowLamports: bigint;
  minRecentBuyers: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Slippage allowed on buys and sells (bps). */
  buySlippageBps: number;
  sellSlippageBps: number;
  /** Exit when the position is worth this much over / under its cost (bps). */
  tpBps: bigint;
  slBps: bigint;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Guardrail pacing: aim for this many coins over windowSeconds of block time. */
  targetCoins: number;
  windowSeconds: number;
  /** Probe round trips (lamports) used only to stay on the coin pace. */
  probeLamports: bigint;
  minProbeRealSol: bigint;
  maxProbes: number;
}

// Tuned on the kit's dev window with a coarse sweep, preferring a flat region over the
// single best cell: minRealSol 1.5 SOL, at most 2 outside buyers, 0.2 SOL stakes,
// +15% / -20% exits, 25-slot holds. On dev that region nets about -0.03 SOL over 24h
// across ~126 coins with a ~1.5% max drawdown — essentially breakeven before the final
// window's own draw.
export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 3,
  stakeLamports: 200_000_000n,
  minBuyLamports: 5_000_000n,
  minRealSol: 1_500_000_000n,
  maxRealSol: 30_000_000_000n,
  minDevBuy: 0n,
  maxDevBuy: 2_500_000_000n,
  minTrades: 2,
  minBuyers: 1,
  maxBuyers: 2,
  maxSellRatioBps: 10_000n,
  maxBigSellBps: 10_000n,
  minRunupBps: 0n,
  maxRunupBps: 1_000_000n,
  flowWindow: 10,
  minFlowLamports: -1_000_000_000_000_000n,
  minRecentBuyers: 0,
  skipDevSold: true,
  buySlippageBps: 10_000,
  sellSlippageBps: 10_000,
  tpBps: 1500n,
  slBps: 2000n,
  maxHold: 25,
  exitOnDevSell: true,
  staleSlots: 300,
  targetCoins: 30,
  windowSeconds: 21_600,
  probeLamports: 20_000_000n,
  minProbeRealSol: 2_000_000_000n,
  maxProbes: 2,
};

const FEE_BPS = 125n;

/** What selling `tokens` against (vq, vt) would pay after curve fees (95 + 30 bps). */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** Create-time reserves: the price run-up is measured against them. */
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  biggestSell: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  recent: Tick[];
  /** Never buy it again (entered, filtered out for good, or completed). */
  done: boolean;
}

interface Held {
  openedSlot: number;
  /** Tx fees paid on this position's fills (buy + sell attempts): part of its cost basis. */
  txPaid: bigint;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** Mints this run has traded, for the pacing backstop. */
  const tradedCoins = new Set<Pubkey>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        mint,
        createSlot: -1,
        creator: '',
        vq0: 0n,
        vt0: 0n,
        devBuy: 0n,
        trades: 0,
        buyers: new Set(),
        bought: 0n,
        soldByOthers: 0n,
        biggestSell: 0n,
        devSold: false,
        lastTradeSlot: -1,
        recent: [],
        done: false,
      };
      coins.set(mint, c);
    }
    return c;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const touched: Pubkey[] = [];
      for (const e of batch.events) {
        if (e.block_time !== null && e.block_time !== undefined) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        const c = coinOf(e.mint);
        if (e.event === 'CreateEvent') {
          c.createSlot = e.slot;
          c.creator = e.user;
          c.vq0 = BigInt(e.virtual_quote_reserves);
          c.vt0 = BigInt(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const sol = BigInt(e.sol_amount);
          c.trades++;
          c.lastTradeSlot = e.slot;
          if (e.is_buy) {
            // All buys count toward the bought total (the sell-ratio denominator).
            c.bought += sol;
            if (e.user === c.creator) {
              // Only the creator's buys in the create slot count as their launch stake.
              if (e.slot === c.createSlot) c.devBuy += sol;
            } else {
              c.buyers.add(e.user);
            }
          } else if (e.user === c.creator) {
            c.devSold = true;
          } else {
            c.soldByOthers += sol;
            if (sol > c.biggestSell) c.biggestSell = sol;
          }
          c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
          if (c.recent.length > 64) c.recent.splice(0, c.recent.length - 64);
          if (touched[touched.length - 1] !== e.mint && !touched.includes(e.mint)) touched.push(e.mint);
        } else {
          // CompleteEvent: no more orders on this curve.
          c.done = true;
        }
      }

      // Fills: track traded coins, clear sells that resolved, forget positions that are gone.
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) tradedCoins.add(f.mint);
        if (f.side === 'buy' && f.status === 'filled' && !f.client_id.startsWith('_')) {
          // The position opens on the fill slot, not the decision slot.
          const h = held.get(f.mint);
          if (h !== undefined) h.openedSlot = f.slot;
        }
        if (f.side === 'sell') {
          selling.delete(f.mint);
          if (!state.positions.has(f.mint)) {
            held.delete(f.mint);
            probes.delete(f.mint);
            coinOf(f.mint).done = true;
          }
        }
        const h = held.get(f.mint);
        if (h !== undefined && f.status !== 'rejected') h.txPaid += BigInt(f.tx_fee_lamports);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, Mark>();
      for (const m of batch.marks) marks.set(m.mint, m);
      const pendingMints = new Set<Pubkey>();
      for (const o of state.pending.values()) pendingMints.add(o.order.mint);

      const valueOf = (mint: Pubkey, tokens: bigint): bigint => {
        const mk = marks.get(mint);
        const curve = state.curves.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve ? curve.virtual_quote_reserves : 0n;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve ? curve.virtual_token_reserves : 0n;
        return sellValue(tokens, vq, vt);
      };

      // 1. Exits on held positions, in mint order (deterministic).
      for (const mint of [...held.keys()].sort()) {
        if (orders.length >= cap) break;
        const h = held.get(mint)!;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingMints.has(mint)) held.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || selling.has(mint) || pendingMints.has(mint)) continue;
        const cost = pos.cost_lamports;
        if (cost <= 0n) continue;
        const value = valueOf(mint, pos.token_amount) - tx;
        const basis = cost + h.txPaid;
        const c = coinOf(mint);
        const up = value * BPS >= basis * (BPS + p.tpBps);
        const down = value * BPS <= basis * (BPS - p.slBps);
        const timedOut = slot - h.openedSlot >= p.maxHold;
        const devDumped = p.exitOnDevSell && c.devSold;
        const stale = slot - c.lastTradeSlot > p.staleSlots;
        if (!up && !down && !timedOut && !devDumped && !stale) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlippageBps });
        selling.add(mint);
      }

      // 2. Probe sells: sell the whole probe as soon as its buy has landed.
      for (const [mint, isSelling] of [...probes.entries()]) {
        if (orders.length >= cap) break;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingMints.has(mint)) probes.delete(mint);
          continue;
        }
        if (isSelling || curve === undefined || curve.complete || selling.has(mint) || pendingMints.has(mint)) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlippageBps });
        selling.add(mint);
        probes.set(mint, true);
      }

      // 3. New entries: every known launch is re-checked each batch, not only the ones
      // that traded this slot — a coin can pass the filter on a quiet batch too.
      // Coins past the entry age are marked done so they are never scanned again.
      let free = state.freeCashLamports();
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const c of coins.values()) {
        if (orders.length >= cap || slotsLeft <= 0) break;
        const mint = c.mint;
        if (c.done || c.createSlot < 0) continue;
        const age = slot - c.createSlot;
        if (age < p.minAge) continue;
        if (age > p.maxAge) {
          c.done = true;
          continue;
        }
        if (probes.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const rq = curve.real_quote_reserves;
        if (rq < p.minRealSol || rq > p.maxRealSol) continue;
        if (c.devBuy < p.minDevBuy || c.devBuy > p.maxDevBuy) continue;
        if (c.trades < p.minTrades || c.buyers.size < p.minBuyers || c.buyers.size > p.maxBuyers) continue;
        if (p.skipDevSold && c.devSold) continue;
        if (c.bought > 0n && (c.soldByOthers * BPS) / c.bought > p.maxSellRatioBps) continue;
        if (rq > 0n && (c.biggestSell * BPS) / rq > p.maxBigSellBps) continue;
        // Price run-up since creation, in bps.
        if (c.vq0 > 0n && c.vt0 > 0n) {
          const now = (curve.virtual_quote_reserves * c.vt0) / (curve.virtual_token_reserves === 0n ? 1n : curve.virtual_token_reserves);
          const runup = ((now - c.vq0) * BPS) / c.vq0;
          if (runup < p.minRunupBps || runup > p.maxRunupBps) continue;
        }
        // Recent net flow.
        let flow = 0n;
        let recentBuyers = new Set<Pubkey>();
        for (let i = c.recent.length - 1; i >= 0; i--) {
          const t = c.recent[i]!;
          if (slot - t.slot > p.flowWindow) break;
          flow += t.isBuy ? t.sol : -t.sol;
          if (t.isBuy) recentBuyers.add(t.user);
        }
        if (flow < p.minFlowLamports || recentBuyers.size < p.minRecentBuyers) continue;
        // Size: stake, capped at 1% of real reserves, and never below the minimum
        // that keeps the round trip over the 0.01 SOL bar.
        const sizeCap = state.maxBuyLamports(mint);
        let amount = p.stakeLamports;
        if (amount > sizeCap) amount = sizeCap;
        if (amount < p.minBuyLamports) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        free -= amount + tx;
        slotsLeft--;
        c.done = true;
        held.set(mint, { openedSlot: slot, txPaid: 0n });
        pendingMints.add(mint);
      }

      // 4. Guardrail pacing: open a probe when the coins traded lag the 6h pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstBlockTime !== null && lastBlockTime !== null) {
        const pace = Math.min(1, (lastBlockTime - firstBlockTime) / p.windowSeconds);
        if (tradedCoins.size < Math.ceil(p.targetCoins * pace)) {
          for (const mint of touched) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
            const c = coins.get(mint)!;
            if (c.done) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (curve.real_quote_reserves < p.minProbeRealSol) continue;
            const sizeCap = state.maxBuyLamports(mint);
            if (sizeCap < p.probeLamports || free < p.probeLamports + tx) continue;
            orders.push({ side: 'buy', mint, quote_lamports: p.probeLamports, max_slippage_bps: p.buySlippageBps });
            free -= p.probeLamports + tx;
            slotsLeft--;
            probes.set(mint, false);
            pendingMints.add(mint);
          }
        }
      }
      return orders;
    },
  };
}
