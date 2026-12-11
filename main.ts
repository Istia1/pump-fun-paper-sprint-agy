// Contrarian Pump.fun Paper-Trading Bot ("Exhaustion-Washout Liquidity Reclaim")
// Protocol: agent-fun/replay/v2 (stdin/stdout NDJSON, Node 22.18+ native type stripping)
// Zero dependencies, strictly deterministic, no network/clock/random/env access.

const PROTOCOL = 'agent-fun/replay/v2';
const MAX_HARNESS_LINE_BYTES = 1_048_576;
const MAX_BOT_LINE_BYTES = 65_536;
const BPS = 10_000n;
const PRICE_SCALE = 1_000_000_000_000n;
const LAMPORTS_PER_SOL = 1_000_000_000n;

// -----------------------------------------------------------------------------
// Protocol Wire Types (matching protocol.schema.json)
// -----------------------------------------------------------------------------

interface HelloMessage {
  type: 'hello';
  protocol: typeof PROTOCOL;
  seed: string;
  universe: {
    program: string;
    quote: 'SOL';
    mayhem: 'excluded';
    exclude_cashback: true;
    sample: { hash: 'sha256'; modulus: number; residue: number };
  };
  capital: { lamports: string };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
    shorts: false;
    leverage: false;
  };
  latency_slots: number;
  fees: {
    protocol_bps_fallback: number;
    creator_bps_fallback: number;
    base_fee_lamports: string;
    priority_fee_lamports: string;
    failed_tx_bps: number;
  };
}

interface Shareholder {
  address: string;
  share_bps: number;
}

interface TradeEvent {
  event: 'TradeEvent';
  mint: string;
  sol_amount: string;
  token_amount: string;
  is_buy: boolean;
  user: string;
  timestamp: string;
  virtual_sol_reserves: string;
  virtual_token_reserves: string;
  real_sol_reserves: string;
  real_token_reserves: string;
  fee_recipient: string;
  fee_basis_points: string;
  fee: string;
  creator: string;
  creator_fee_basis_points: string;
  creator_fee: string;
  track_volume: boolean;
  total_unclaimed_tokens: string;
  total_claimed_tokens: string;
  current_sol_volume: string;
  last_update_timestamp: string;
  ix_name: string;
  mayhem_mode: boolean;
  cashback_fee_basis_points: string;
  cashback: string;
  buyback_fee_basis_points: string;
  buyback_fee: string;
  shareholders: Shareholder[];
  quote_mint: string;
  quote_amount: string;
  virtual_quote_reserves: string;
  real_quote_reserves: string;
  holder_rewards_bps: string;
  holder_rewards: string;
  creator_fee_unclaimed: string;
  slot: number;
  signature: string;
  block_time: number | null;
  chain_seq: number;
}

interface CreateEvent {
  event: 'CreateEvent';
  name: string;
  symbol: string;
  uri: string;
  mint: string;
  bonding_curve: string;
  user: string;
  creator: string;
  timestamp: string;
  virtual_token_reserves: string;
  virtual_sol_reserves: string;
  real_token_reserves: string;
  token_total_supply: string;
  token_program: string;
  is_mayhem_mode: boolean;
  is_cashback_enabled: boolean;
  quote_mint: string;
  virtual_quote_reserves: string;
  creator_fee_bps: string;
  is_holder_reward: boolean;
  depth: number;
  slot: number;
  signature: string;
  block_time: number | null;
  chain_seq: number;
}

interface CompleteEvent {
  event: 'CompleteEvent';
  user: string;
  mint: string;
  bonding_curve: string;
  timestamp: string;
  quote_mint: string;
  slot: number;
  signature: string;
  block_time: number | null;
  chain_seq: number;
}

type ChainEvent = TradeEvent | CreateEvent | CompleteEvent;

interface Mark {
  mint: string;
  slot: number;
  virtual_token_reserves: string;
  virtual_quote_reserves: string;
  real_token_reserves: string;
  real_quote_reserves: string;
}

type RejectReason =
  | 'max_slippage'
  | 'max_open_positions'
  | 'max_order_size'
  | 'max_orders_per_batch'
  | 'insufficient_cash'
  | 'insufficient_tokens'
  | 'not_in_universe'
  | 'token_complete'
  | 'zero_amount'
  | 'duplicate_client_id'
  | 'after_end';

interface Fill {
  client_id: string;
  mint: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  reason: RejectReason | null;
  decided_slot: number;
  slot: number;
  quote_lamports: string;
  token_amount: string;
  fee_lamports: string;
  tx_fee_lamports: string;
  fee_fallback: boolean;
}

interface Position {
  mint: string;
  token_amount: string;
  cost_lamports: string;
}

interface Account {
  cash_lamports: string;
  positions: Position[];
}

interface BatchMessage {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: Account;
}

interface DoneMessage {
  type: 'done';
  seq: number;
  reason: 'end_of_data' | 'aborted';
  account: Account;
}

interface BuyOrder {
  side: 'buy';
  client_id: string;
  mint: string;
  quote_lamports: string;
  max_slippage_bps: number;
}

interface SellOrder {
  side: 'sell';
  client_id: string;
  mint: string;
  token_amount: string;
  max_slippage_bps: number;
}

type Order = BuyOrder | SellOrder;

interface ReplyMessage {
  type: 'reply';
  seq: number;
  orders: Order[];
}

// -----------------------------------------------------------------------------
// Strategy Parameters (First Draft: Exhaustion-Washout Liquidity Reclaim)
// -----------------------------------------------------------------------------

const PARAMS = {
  // Liquidity & sizing guardrails
  minRealSolLamports: 2_500_000_000n, // >= 2.5 SOL real reserve -> 100 bps cap >= 0.025 SOL
  maxRealSolLamports: 68_000_000_000n, // <= 68 SOL to stay clear of imminent graduation ceiling
  minOrderLamports: 20_000_000n, // >= 0.02 SOL (2x the 0.01 SOL round-trip guardrail)
  maxPositionEquityBps: 1200n, // max 12% of equity per position
  minCashReserveLamports: 250_000_000n, // keep 0.25 SOL free for exit tx fees
  maxCurveFeeBps: 250n, // avoid excessive creator fee pools

  // Phase A: Prior momentum wave proving real organic attention (which we refused to chase)
  minUniqueBuyers: 6,
  maxTrackedBuyers: 32,
  minCumulativeBuySol: 3_500_000_000n, // >= 3.5 SOL total buy volume
  minPriorRiseBps: 1800n, // peak >= +18% over initial price (or deep peakRealSol)
  altDeepPeakRealSol: 4_500_000_000n,
  minSlotsAfterPeak: 3,
  maxSlotsAfterPeak: 240,

  // Phase B: Sharp sniper capitulation flush with intact curve liquidity
  minDrawdownFromPeakBps: 1200, // >= 12% discount from local peak
  maxDrawdownFromPeakBps: 3800, // <= 38% discount (deeper indicates structural collapse)
  minLiquidityRetentionBps: 5500n, // >= 55% of peak real SOL still remains in curve
  maxCreatorDumpBps: 1500n, // creator sold <= 15% of peak real SOL since peak

  // Phase C: Exhaustion & micro-reclaim confirmation (avoid raw falling knives)
  recentWindowSize: 16,
  minDistinctRecentUsers: 3,
  minReclaimBuyLamports: 100_000_000n, // >= 0.10 SOL non-creator absorption print
  minBounceFromTroughBps: 150, // >= +1.5% off local trough
  maxBounceFromTroughBps: 900, // <= +9.0% off trough (still discounted)

  // Disciplined asymmetric exits
  takeProfitNetBps: 1200, // +12% net after all curve & tx fees
  reclaimTargetNetBps: 550, // +5.5% net when price reclaims 60% of peak-to-entry gap
  reclaimGapShareBps: 6000n,
  trailArmNetBps: 650, // arm trailing stop once +6.5% net
  trailPullbackBps: 380, // lock profit on 3.8% pullback from peak net return
  hardStopNetBps: -950, // -9.5% net stop-loss
  reserveDrainStopBps: 7500n, // exit if real SOL reserve drops below 75% of entry real SOL
  maxHoldSlots: 140, // ~56s time decay exit
  staleQuietSlots: 50, // exit if no trade for 50 slots while below +3% net
  staleMinReturnBps: 300,

  // Risk & anti-churn controls
  portfolioDrawdownLimitBps: 2500, // stop new entries at 25% portfolio drawdown (50% guardrail)
  emergencyCutNetBps: -400, // tighter loser cut if drawdown limit reached
  mintCooldownSlots: 150,
  maxEntriesPerMint: 1,

  // Execution slippage tolerances (2-slot latency aware)
  buySlippageBps: 350,
  takeProfitSlippageBps: 600,
  stopExitSlippageBps: 1500,
  retryExitSlippageBps: 2500,

  // Memory management
  pruneIntervalBatches: 250,
  pruneIdleSlots: 1600,
};

// -----------------------------------------------------------------------------
// Internal State Types
// -----------------------------------------------------------------------------

interface RecentTrade {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: string;
}

interface MintState {
  mint: string;
  creator: string | null;
  createdSlot: number | null;
  firstSeenSlot: number;
  lastEventSlot: number;
  reservesSlot: number;

  vt: bigint;
  vq: bigint;
  rt: bigint;
  rq: bigint;
  complete: boolean;
  totalFeeBps: bigint;

  initialPrice: bigint;
  peakPrice: bigint;
  peakSlot: number;
  peakRealSol: bigint;
  troughSincePeak: bigint;
  troughSlot: number;
  creatorSoldSincePeak: bigint;

  totalTrades: number;
  totalBuySol: bigint;
  totalSellSol: bigint;
  uniqueBuyers: Set<string>;
  recentTrades: RecentTrade[];

  cooldownUntilSlot: number;
  timesEntered: number;
}

interface HoldingState {
  mint: string;
  tokenAmount: bigint;
  costLamports: bigint;
  entrySlot: number;
  entryPrice: bigint;
  entryRealSol: bigint;
  entryPeakPrice: bigint;
  peakNetReturnBps: number;
  exitRetries: number;
}

interface PendingOrderState {
  order: Order;
  decidedSlot: number;
  targetPeakPrice: bigint;
}

interface Candidate {
  mint: string;
  score: number;
  rq: bigint;
  peakPrice: bigint;
}

// -----------------------------------------------------------------------------
// Bonding Curve Math (Exact BigInt)
// -----------------------------------------------------------------------------

function spotPrice(vt: bigint, vq: bigint): bigint {
  if (vt <= 0n || vq <= 0n) return 0n;
  return (vq * PRICE_SCALE) / vt;
}

function estimateSellNetLamports(
  tokens: bigint,
  vt: bigint,
  vq: bigint,
  rq: bigint,
  totalFeeBps: bigint,
  txFee: bigint,
): bigint {
  if (tokens <= 0n || vt <= 0n || vq <= 0n || rq <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  const capped = gross > rq ? rq : gross;
  const curveFee = (capped * totalFeeBps) / BPS;
  const totalDeductions = curveFee + txFee;
  return capped > totalDeductions ? capped - totalDeductions : 0n;
}

// -----------------------------------------------------------------------------
// Bot Engine
// -----------------------------------------------------------------------------

class ContrarianReclaimBot {
  hello: HelloMessage;
  txFee: bigint;
  fallbackFeeBps: bigint;

  cash: bigint;
  peakEquity: bigint;
  batchCount = 0;
  nextClientId = 1;

  mints = new Map<string, MintState>();
  holdings = new Map<string, HoldingState>();
  pending = new Map<string, PendingOrderState>();

  constructor(hello: HelloMessage) {
    this.hello = hello;
    this.txFee = BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports);
    this.fallbackFeeBps = BigInt(hello.fees.protocol_bps_fallback + hello.fees.creator_bps_fallback);
    this.cash = BigInt(hello.capital.lamports);
    this.peakEquity = this.cash;
  }

  private allocClientId(): string {
    const id = `o${this.nextClientId}`;
    this.nextClientId += 1;
    return id;
  }

  private getOrCreateMint(mint: string, slot: number): MintState {
    let m = this.mints.get(mint);
    if (m === undefined) {
      m = {
        mint,
        creator: null,
        createdSlot: null,
        firstSeenSlot: slot,
        lastEventSlot: slot,
        reservesSlot: slot,
        vt: 0n,
        vq: 0n,
        rt: 0n,
        rq: 0n,
        complete: false,
        totalFeeBps: this.fallbackFeeBps,
        initialPrice: 0n,
        peakPrice: 0n,
        peakSlot: slot,
        peakRealSol: 0n,
        troughSincePeak: 0n,
        troughSlot: slot,
        creatorSoldSincePeak: 0n,
        totalTrades: 0,
        totalBuySol: 0n,
        totalSellSol: 0n,
        uniqueBuyers: new Set<string>(),
        recentTrades: [],
        cooldownUntilSlot: 0,
        timesEntered: 0,
      };
      this.mints.set(mint, m);
    }
    return m;
  }

  private updateWaveExtremes(m: MintState, slot: number): void {
    const p = spotPrice(m.vt, m.vq);
    if (p <= 0n) return;
    if (m.initialPrice === 0n) {
      m.initialPrice = p;
    }
    if (p >= m.peakPrice) {
      m.peakPrice = p;
      m.peakSlot = slot;
      if (m.rq > m.peakRealSol) m.peakRealSol = m.rq;
      m.troughSincePeak = p;
      m.troughSlot = slot;
      m.creatorSoldSincePeak = 0n;
    } else if (m.troughSincePeak === 0n || p < m.troughSincePeak) {
      m.troughSincePeak = p;
      m.troughSlot = slot;
    }
    if (m.rq > m.peakRealSol) {
      m.peakRealSol = m.rq;
    }
  }

  private hasPendingForMint(mint: string, side?: 'buy' | 'sell'): boolean {
    for (const p of this.pending.values()) {
      if (p.order.mint === mint && (side === undefined || p.order.side === side)) {
        return true;
      }
    }
    return false;
  }

  private committedPositionCount(): number {
    const active = new Set<string>(this.holdings.keys());
    for (const p of this.pending.values()) {
      if (p.order.side === 'buy') active.add(p.order.mint);
    }
    return active.size;
  }

  private freeCashLamports(): bigint {
    let free = this.cash;
    for (const p of this.pending.values()) {
      free -= this.txFee;
      if (p.order.side === 'buy') {
        free -= BigInt(p.order.quote_lamports);
      }
    }
    return free;
  }

  private computeEquityLamports(): bigint {
    let equity = this.cash;
    for (const h of this.holdings.values()) {
      const m = this.mints.get(h.mint);
      if (m === undefined || m.complete) {
        equity += h.costLamports;
        continue;
      }
      equity += estimateSellNetLamports(h.tokenAmount, m.vt, m.vq, m.rq, m.totalFeeBps, this.txFee);
    }
    return equity;
  }

  private pruneStaleMints(slot: number): void {
    for (const [mint, m] of this.mints) {
      if (this.holdings.has(mint) || this.hasPendingForMint(mint)) continue;
      if (m.complete || slot - m.lastEventSlot > PARAMS.pruneIdleSlots) {
        this.mints.delete(mint);
      }
    }
  }

  onBatch(batch: BatchMessage): Order[] {
    this.batchCount += 1;
    const slot = batch.slot;

    // 1. Reconcile fills and pending orders
    for (const f of batch.fills) {
      const pend = this.pending.get(f.client_id);
      this.pending.delete(f.client_id);

      const m = this.mints.get(f.mint);
      if (m !== undefined && (f.reason === 'token_complete' || f.client_id.startsWith('_complete_'))) {
        m.complete = true;
      }
      if (f.side === 'buy' && f.status === 'filled') {
        if (m !== undefined) {
          m.timesEntered += 1;
        }
        const tok = BigInt(f.token_amount);
        const cost = BigInt(f.quote_lamports);
        const existing = this.holdings.get(f.mint);
        const entryPrice = tok > 0n ? (cost * PRICE_SCALE) / tok : m ? spotPrice(m.vt, m.vq) : 0n;
        if (existing === undefined) {
          this.holdings.set(f.mint, {
            mint: f.mint,
            tokenAmount: tok,
            costLamports: cost,
            entrySlot: f.slot,
            entryPrice,
            entryRealSol: m ? m.rq : 0n,
            entryPeakPrice: pend ? pend.targetPeakPrice : m ? m.peakPrice : entryPrice,
            peakNetReturnBps: 0,
            exitRetries: 0,
          });
        } else {
          existing.tokenAmount += tok;
          existing.costLamports += cost;
        }
      } else if (f.side === 'sell') {
        if (f.status === 'filled') {
          if (m !== undefined) {
            m.cooldownUntilSlot = f.slot + PARAMS.mintCooldownSlots;
          }
        } else {
          // Sell failed or rejected (e.g., max_slippage / failed_tx): increment retry counter
          const h = this.holdings.get(f.mint);
          if (h !== undefined) {
            h.exitRetries += 1;
          }
        }
      }
    }

    // 2. Sync authoritative account state
    this.cash = BigInt(batch.account.cash_lamports);
    const liveMints = new Set<string>();
    for (const pos of batch.account.positions) {
      const tok = BigInt(pos.token_amount);
      if (tok <= 0n) continue;
      liveMints.add(pos.mint);
      const cost = BigInt(pos.cost_lamports);
      const h = this.holdings.get(pos.mint);
      if (h === undefined) {
        const m = this.mints.get(pos.mint);
        const curPrice = m ? spotPrice(m.vt, m.vq) : 0n;
        this.holdings.set(pos.mint, {
          mint: pos.mint,
          tokenAmount: tok,
          costLamports: cost,
          entrySlot: slot,
          entryPrice: curPrice,
          entryRealSol: m ? m.rq : 0n,
          entryPeakPrice: m ? m.peakPrice : curPrice,
          peakNetReturnBps: 0,
          exitRetries: 0,
        });
      } else {
        h.tokenAmount = tok;
        h.costLamports = cost;
      }
    }
    for (const mint of Array.from(this.holdings.keys())) {
      if (!liveMints.has(mint)) {
        this.holdings.delete(mint);
      }
    }

    // 3. Apply marks
    for (const mk of batch.marks) {
      const m = this.getOrCreateMint(mk.mint, mk.slot);
      if (mk.slot < m.reservesSlot) continue;
      m.vt = BigInt(mk.virtual_token_reserves);
      m.vq = BigInt(mk.virtual_quote_reserves);
      m.rt = BigInt(mk.real_token_reserves);
      m.rq = BigInt(mk.real_quote_reserves);
      m.reservesSlot = mk.slot;
      this.updateWaveExtremes(m, mk.slot);
    }

    // 4. Apply chain events and track active mints touched by trades in this batch
    const activeTradeMints = new Set<string>();
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        const m = this.getOrCreateMint(ev.mint, ev.slot);
        m.creator = ev.creator;
        m.createdSlot = ev.slot;
        m.lastEventSlot = ev.slot;
        m.reservesSlot = ev.slot;
        m.vt = BigInt(ev.virtual_token_reserves);
        m.vq = BigInt(ev.virtual_quote_reserves);
        m.rt = BigInt(ev.real_token_reserves);
        m.rq = 0n;
        const cFee = BigInt(ev.creator_fee_bps);
        m.totalFeeBps = BigInt(this.hello.fees.protocol_bps_fallback) + cFee;
        this.updateWaveExtremes(m, ev.slot);
      } else if (ev.event === 'TradeEvent') {
        const m = this.getOrCreateMint(ev.mint, ev.slot);
        m.creator = ev.creator;
        m.lastEventSlot = ev.slot;
        m.reservesSlot = ev.slot;
        m.vt = BigInt(ev.virtual_token_reserves);
        m.vq = BigInt(ev.virtual_quote_reserves);
        m.rt = BigInt(ev.real_token_reserves);
        m.rq = BigInt(ev.real_quote_reserves);
        m.totalTrades += 1;

        const pFee = BigInt(ev.fee_basis_points);
        const cFee = BigInt(ev.creator_fee_basis_points);
        if (pFee > 0n || cFee > 0n) {
          m.totalFeeBps = pFee + cFee;
        }

        const sol = BigInt(ev.quote_amount);
        if (ev.is_buy) {
          m.totalBuySol += sol;
          if (m.uniqueBuyers.size < PARAMS.maxTrackedBuyers) {
            m.uniqueBuyers.add(ev.user);
          }
        } else {
          m.totalSellSol += sol;
          if (m.creator !== null && ev.user === m.creator) {
            m.creatorSoldSincePeak += sol;
          }
        }

        m.recentTrades.push({
          slot: ev.slot,
          isBuy: ev.is_buy,
          sol,
          user: ev.user,
        });
        if (m.recentTrades.length > PARAMS.recentWindowSize) {
          m.recentTrades.shift();
        }

        this.updateWaveExtremes(m, ev.slot);
        activeTradeMints.add(ev.mint);
      } else {
        const m = this.getOrCreateMint(ev.mint, ev.slot);
        m.complete = true;
        m.lastEventSlot = ev.slot;
      }
    }

    // 5. Update portfolio equity & drawdown circuit breaker
    const equity = this.computeEquityLamports();
    if (equity > this.peakEquity) {
      this.peakEquity = equity;
    }
    const drawdownBps =
      this.peakEquity > 0n ? Number(((this.peakEquity - equity) * BPS) / this.peakEquity) : 0;
    const circuitTripped = drawdownBps >= PARAMS.portfolioDrawdownLimitBps;

    const orders: Order[] = [];
    const maxOrders = this.hello.caps.max_orders_per_batch;
    let freeCash = this.freeCashLamports();

    // 6. Exits first (deterministic order by mint)
    const heldMints = Array.from(this.holdings.keys()).sort();
    for (const mint of heldMints) {
      if (orders.length >= maxOrders) break;
      if (this.hasPendingForMint(mint, 'sell')) continue;
      const h = this.holdings.get(mint);
      const m = this.mints.get(mint);
      if (h === undefined || h.tokenAmount <= 0n || m === undefined || m.complete) continue;
      if (freeCash < this.txFee) continue;

      const netVal = estimateSellNetLamports(
        h.tokenAmount,
        m.vt,
        m.vq,
        m.rq,
        m.totalFeeBps,
        this.txFee,
      );
      const netReturnBps =
        h.costLamports > 0n
          ? Number(((netVal - h.costLamports) * BPS) / h.costLamports)
          : 0;
      if (netReturnBps > h.peakNetReturnBps) {
        h.peakNetReturnBps = netReturnBps;
      }

      const curPrice = spotPrice(m.vt, m.vq);
      const heldSlots = slot - h.entrySlot;
      const quietSlots = slot - m.lastEventSlot;

      let shouldExit = false;
      let isUrgent = false;

      // Exit 1: Mean-reversion take profit
      if (netReturnBps >= PARAMS.takeProfitNetBps) {
        shouldExit = true;
      } else if (
        netReturnBps >= PARAMS.reclaimTargetNetBps &&
        h.entryPeakPrice > h.entryPrice &&
        curPrice > h.entryPrice
      ) {
        const gap = h.entryPeakPrice - h.entryPrice;
        const reclaimed = curPrice - h.entryPrice;
        if (reclaimed * BPS >= gap * PARAMS.reclaimGapShareBps) {
          shouldExit = true;
        }
      }

      // Exit 2: Trailing profit lock
      if (
        !shouldExit &&
        h.peakNetReturnBps >= PARAMS.trailArmNetBps &&
        netReturnBps <= h.peakNetReturnBps - PARAMS.trailPullbackBps
      ) {
        shouldExit = true;
      }

      // Exit 3: Hard invalidation stop-loss or reserve drain
      if (!shouldExit && netReturnBps <= PARAMS.hardStopNetBps) {
        shouldExit = true;
        isUrgent = true;
      }
      if (
        !shouldExit &&
        h.entryRealSol > 0n &&
        m.rq * BPS < h.entryRealSol * PARAMS.reserveDrainStopBps
      ) {
        shouldExit = true;
        isUrgent = true;
      }

      // Exit 4: Portfolio drawdown emergency cut
      if (!shouldExit && circuitTripped && netReturnBps <= PARAMS.emergencyCutNetBps) {
        shouldExit = true;
        isUrgent = true;
      }

      // Exit 5: Time decay / stagnation
      if (!shouldExit && heldSlots >= PARAMS.maxHoldSlots) {
        shouldExit = true;
        isUrgent = netReturnBps < 0;
      }
      if (
        !shouldExit &&
        quietSlots >= PARAMS.staleQuietSlots &&
        netReturnBps < PARAMS.staleMinReturnBps
      ) {
        shouldExit = true;
        isUrgent = true;
      }

      if (shouldExit) {
        const slippage =
          h.exitRetries > 0
            ? PARAMS.retryExitSlippageBps
            : isUrgent
              ? PARAMS.stopExitSlippageBps
              : PARAMS.takeProfitSlippageBps;
        const order: SellOrder = {
          side: 'sell',
          client_id: this.allocClientId(),
          mint,
          token_amount: h.tokenAmount.toString(),
          max_slippage_bps: slippage,
        };
        orders.push(order);
        this.pending.set(order.client_id, {
          order,
          decidedSlot: slot,
          targetPeakPrice: h.entryPeakPrice,
        });
        freeCash -= this.txFee;
      }
    }

    // 7. Entries: evaluate contrarian washout-reclaim setups on active mints
    let committed = this.committedPositionCount();
    const maxPositions = this.hello.caps.max_open_positions;
    if (!circuitTripped && committed < maxPositions && orders.length < maxOrders) {
      const candidates: Candidate[] = [];
      for (const mint of activeTradeMints) {
        const cand = this.evaluateContrarianCandidate(mint, slot);
        if (cand !== null) {
          candidates.push(cand);
        }
      }

      // Deterministic ranking: highest score first, lexicographical mint tie-breaker
      candidates.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
      });

      const equityCap = (equity * PARAMS.maxPositionEquityBps) / BPS;
      const capBps = BigInt(this.hello.caps.max_order_bps_of_real_reserve);

      for (const cand of candidates) {
        if (committed >= maxPositions || orders.length >= maxOrders) break;
        const maxCurveBuy = (cand.rq * capBps) / BPS;
        const availableSpend = freeCash - PARAMS.minCashReserveLamports - this.txFee;
        if (availableSpend < PARAMS.minOrderLamports) break;

        let buyAmt = maxCurveBuy;
        if (buyAmt > equityCap) buyAmt = equityCap;
        if (buyAmt > availableSpend) buyAmt = availableSpend;
        if (buyAmt < PARAMS.minOrderLamports) continue;

        const order: BuyOrder = {
          side: 'buy',
          client_id: this.allocClientId(),
          mint: cand.mint,
          quote_lamports: buyAmt.toString(),
          max_slippage_bps: PARAMS.buySlippageBps,
        };
        orders.push(order);
        this.pending.set(order.client_id, {
          order,
          decidedSlot: slot,
          targetPeakPrice: cand.peakPrice,
        });
        committed += 1;
        freeCash -= buyAmt + this.txFee;
      }
    }

    // 8. Periodic deterministic pruning of stale inactive curves
    if (this.batchCount % PARAMS.pruneIntervalBatches === 0) {
      this.pruneStaleMints(slot);
    }

    return orders;
  }

  private evaluateContrarianCandidate(mint: string, slot: number): Candidate | null {
    const m = this.mints.get(mint);
    if (m === undefined || m.complete) return null;
    if (this.holdings.has(mint) || this.hasPendingForMint(mint)) return null;
    if (slot < m.cooldownUntilSlot || m.timesEntered >= PARAMS.maxEntriesPerMint) return null;

    // Curve depth & fee hygiene
    if (m.rq < PARAMS.minRealSolLamports || m.rq > PARAMS.maxRealSolLamports) return null;
    if (m.totalFeeBps > PARAMS.maxCurveFeeBps) return null;

    const curPrice = spotPrice(m.vt, m.vq);
    if (curPrice <= 0n || m.peakPrice <= 0n || m.initialPrice <= 0n) return null;

    // Phase A: Real prior momentum spike (we intentionally skipped chasing it)
    if (m.uniqueBuyers.size < PARAMS.minUniqueBuyers) return null;
    if (m.totalBuySol < PARAMS.minCumulativeBuySol) return null;

    const hadPriceSurge =
      m.peakPrice * BPS >= m.initialPrice * (BPS + PARAMS.minPriorRiseBps);
    const hadDeepPeak = m.peakRealSol >= PARAMS.altDeepPeakRealSol;
    if (!hadPriceSurge && !hadDeepPeak) return null;

    const slotsSincePeak = slot - m.peakSlot;
    if (slotsSincePeak < PARAMS.minSlotsAfterPeak || slotsSincePeak > PARAMS.maxSlotsAfterPeak) {
      return null;
    }

    // Phase B: Sniper capitulation flush with intact core liquidity
    if (curPrice >= m.peakPrice) return null;
    const ddFromPeakBps = Number(((m.peakPrice - curPrice) * BPS) / m.peakPrice);
    if (
      ddFromPeakBps < PARAMS.minDrawdownFromPeakBps ||
      ddFromPeakBps > PARAMS.maxDrawdownFromPeakBps
    ) {
      return null;
    }

    if (m.peakRealSol > 0n) {
      if (m.rq * BPS < m.peakRealSol * PARAMS.minLiquidityRetentionBps) return null;
      if (m.creatorSoldSincePeak * BPS > m.peakRealSol * PARAMS.maxCreatorDumpBps) return null;
    }

    // Phase C: Sell exhaustion & micro-reclaim confirmation
    const recent = m.recentTrades;
    if (recent.length < 4) return null;

    const lastTrade = recent[recent.length - 1];
    // Require the current slot to show a real non-creator buyer absorbing the curve
    if (!lastTrade.isBuy) return null;
    if (m.creator !== null && lastTrade.user === m.creator) return null;
    if (lastTrade.sol < PARAMS.minReclaimBuyLamports) return null;

    // Verify genuine sell pressure preceded this absorption print
    let priorSellSol = 0n;
    let priorBuySol = 0n;
    let priorSellCount = 0;
    const recentUsers = new Set<string>();
    for (let i = 0; i < recent.length - 1; i++) {
      const t = recent[i];
      recentUsers.add(t.user);
      if (t.isBuy) {
        priorBuySol += t.sol;
      } else {
        priorSellSol += t.sol;
        priorSellCount += 1;
      }
    }
    recentUsers.add(lastTrade.user);
    if (recentUsers.size < PARAMS.minDistinctRecentUsers) return null;
    if (priorSellCount < 2 || priorSellSol * 10n < priorBuySol * 8n) return null;

    // Confirm stabilization off local trough (not still free-falling, not already mooned)
    if (m.troughSincePeak <= 0n || curPrice <= m.troughSincePeak) return null;
    const bounceBps = Number(((curPrice - m.troughSincePeak) * BPS) / m.troughSincePeak);
    if (
      bounceBps < PARAMS.minBounceFromTroughBps ||
      bounceBps > PARAMS.maxBounceFromTroughBps
    ) {
      return null;
    }

    // Composite deterministic score favoring sweet-spot ~22% washout, high reserve retention, broad crowd
    const idealDdDistance = Math.abs(ddFromPeakBps - 2200);
    const ddScore = Math.max(0, 1800 - idealDdDistance);
    const retentionBps =
      m.peakRealSol > 0n ? Number((m.rq * BPS) / m.peakRealSol) : 7000;
    const crowdScore = Math.min(m.uniqueBuyers.size, 32) * 45;
    const depthSol = Number(m.rq / (LAMPORTS_PER_SOL / 10n)); // tenths of SOL
    const depthScore = Math.min(depthSol, 300) * 3;
    const absorptionBonus = Number(
      lastTrade.sol > LAMPORTS_PER_SOL ? 300n : (lastTrade.sol * 300n) / LAMPORTS_PER_SOL,
    );

    const score = ddScore + Math.floor(retentionBps / 10) + crowdScore + depthScore + absorptionBonus;

    return {
      mint,
      score,
      rq: m.rq,
      peakPrice: m.peakPrice,
    };
  }
}

// -----------------------------------------------------------------------------
// NDJSON Wire Loop (stdin -> stdout)
// -----------------------------------------------------------------------------

async function* readNdjsonLines(
  stream: AsyncIterable<Uint8Array | string>,
): AsyncGenerator<string> {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let parts: Uint8Array[] = [];
  let size = 0;

  const flush = (tail: Uint8Array): string => {
    let buf: Uint8Array = tail;
    if (parts.length > 0) {
      buf = new Uint8Array(size);
      let offset = 0;
      for (const p of parts) {
        buf.set(p, offset);
        offset += p.byteLength;
      }
      buf.set(tail, offset);
    }
    parts = [];
    size = 0;
    if (buf.byteLength > 0 && buf[buf.byteLength - 1] === 0x0d) {
      buf = buf.subarray(0, buf.byteLength - 1);
    }
    return decoder.decode(buf);
  };

  for await (const chunk of stream) {
    const bytes = typeof chunk === 'string' ? encoder.encode(chunk) : chunk;
    let start = 0;
    for (;;) {
      const nl = bytes.indexOf(0x0a, start);
      if (nl === -1) break;
      const piece = bytes.subarray(start, nl);
      if (size + piece.byteLength > MAX_HARNESS_LINE_BYTES) {
        throw new Error(`Harness line exceeded ${MAX_HARNESS_LINE_BYTES} bytes`);
      }
      size += piece.byteLength;
      yield flush(piece);
      start = nl + 1;
    }
    if (start < bytes.byteLength) {
      const rest = new Uint8Array(bytes.subarray(start));
      size += rest.byteLength;
      if (size > MAX_HARNESS_LINE_BYTES) {
        throw new Error(`Harness line exceeded ${MAX_HARNESS_LINE_BYTES} bytes`);
      }
      parts.push(rest);
    }
  }
  if (size > 0) {
    yield flush(new Uint8Array(0));
  }
}

async function writeReplyLine(line: string): Promise<void> {
  const ok = process.stdout.write(line);
  if (!ok) {
    await new Promise<void>((resolve) => {
      process.stdout.once('drain', resolve);
    });
  }
}

async function main(): Promise<void> {
  const encoder = new TextEncoder();
  let bot: ContrarianReclaimBot | null = null;
  let batches = 0;

  for await (const line of readNdjsonLines(process.stdin)) {
    if (line.trim() === '') continue;
    const raw: unknown = JSON.parse(line);
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new Error('Harness message must be a JSON object');
    }
    const msg = raw as HelloMessage | BatchMessage | DoneMessage;

    if (msg.type === 'hello') {
      if (bot !== null) {
        throw new Error('Received duplicate hello');
      }
      if (msg.protocol !== PROTOCOL) {
        throw new Error(`Unsupported protocol: ${String(msg.protocol)}`);
      }
      bot = new ContrarianReclaimBot(msg);
    } else if (msg.type === 'batch') {
      if (bot === null) {
        throw new Error('Received batch before hello');
      }
      if (
        !Number.isSafeInteger(msg.seq) ||
        !Number.isSafeInteger(msg.slot) ||
        !Array.isArray(msg.events) ||
        !Array.isArray(msg.marks) ||
        !Array.isArray(msg.fills) ||
        typeof msg.account !== 'object' ||
        msg.account === null ||
        !Array.isArray(msg.account.positions)
      ) {
        throw new Error(`Malformed batch message at seq ${String(msg.seq)}`);
      }
      const orders = bot.onBatch(msg);
      if (orders.length > bot.hello.caps.max_orders_per_batch) {
        throw new Error(
          `Batch ${msg.seq}: ${orders.length} orders exceeds cap ${bot.hello.caps.max_orders_per_batch}`,
        );
      }
      const reply: ReplyMessage = {
        type: 'reply',
        seq: msg.seq,
        orders,
      };
      const text = JSON.stringify(reply);
      if (encoder.encode(text).byteLength > MAX_BOT_LINE_BYTES) {
        // Safety fallback: trim orders until under wire limit and keep pending map consistent
        while (reply.orders.length > 0 && encoder.encode(JSON.stringify(reply)).byteLength > MAX_BOT_LINE_BYTES) {
          const dropped = reply.orders.pop();
          if (dropped !== undefined) {
            bot.pending.delete(dropped.client_id);
          }
        }
        await writeReplyLine(`${JSON.stringify(reply)}\n`);
      } else {
        await writeReplyLine(`${text}\n`);
      }
      batches += 1;
    } else if (msg.type === 'done') {
      if (bot === null) {
        throw new Error('Received done before hello');
      }
      return;
    } else {
      throw new Error(`Unknown harness message type: ${String((raw as { type?: unknown }).type)}`);
    }
  }

  throw new Error(
    bot === null
      ? 'Input ended before hello'
      : `Input ended before done (after ${batches} batches)`,
  );
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
