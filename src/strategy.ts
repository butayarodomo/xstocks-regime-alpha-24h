import { BPS, type BarsBatchT, type BarsState, type BuyInput, type OrderInput, type SellInput } from '../vendor/makefun-bars.ts';
import { estimateRoundTripCost, sizePositionQuoteUnits } from './execution.ts';
import { CausalHourlyAggregator, classifyMarketSession } from './hourly.ts';
import { computePawap, lastEma, pearsonCorr, realizedVolBps, rollingZScore } from './indicators.ts';
import { rankAssets } from './regime.ts';
import { RiskManager } from './risk.ts';
import { safeDiv, UNIVERSE_SYMBOLS, type HourlyIndicators, type PositionMeta } from './types.ts';

const MAX_SLIPPAGE_BPS = 80;
const MR_WINDOW = 45;
const MR_Z_THRESHOLD = -2.0;
const MR_MIN_DIP_BPS = 55;
const MR_TARGET_BPS = 98;
const MR_HARD_STOP_BPS = 175;
const TREND_RET60_MIN_BPS = 45;
const TREND_RET180_MIN_BPS = 85;
const TREND_RET180_MAX_BPS = 240;
const TREND_TRAIL_BPS = 155;
const TARGET_MIN_TRADES = 22;

/**
 * Hybrid Adaptive Multi-Timeframe Strategy (Strategy E):
 * - Layer 1: Completed UTC 1h candles (+15m warm-start) -> 7-state regime & 4-asset dynamic ranking
 * - Layer 2: 1m execution with Multi-Hour Trend Continuation + Regime-Gated Dislocation Mean Reversion
 * - Full cost/impact awareness, 3-tier drawdown protection, and 20-trade compliance pacer
 */
export class HybridAdaptiveBot {
  readonly aggregator = new CausalHourlyAggregator();
  readonly risk = new RiskManager();
  private readonly posMeta = new Map<string, PositionMeta>();
  private readonly lastExitSeq = new Map<string, number>();
  private readonly prevCloses = new Map<string, number>();

  onHello(state: BarsState): void {
    this.risk.onHello(state.cash);
  }

  onBatch(state: BarsState, batch: BarsBatchT): OrderInput[] {
    // 1. Fold exact confirmed fills and track closed-trade outcomes
    let batchFills = 0;
    const closedPnls: number[] = [];
    for (const f of batch.fills) {
      if (f.status === 'filled') {
        batchFills++;
        if (f.side === 'sell') {
          const meta = this.posMeta.get(f.symbol);
          if (!state.positions.has(f.symbol)) {
            this.posMeta.delete(f.symbol);
            this.lastExitSeq.set(f.symbol, state.seq);
          } else if (meta) {
            meta.partialTaken = true;
          }
          const gross = Number(f.notional_quote_units);
          if (gross > 0) closedPnls.push(gross);
        }
      }
    }
    this.risk.addConfirmedFills(batchFills);
    this.risk.recordBatchFills(state, closedPnls);

    // 2. Push causal 1m bars into hourly & 15m aggregator
    for (const bar of batch.bars) {
      const o = Number(bar.o) / 1e7;
      const h = Number(bar.h) / 1e7;
      const l = Number(bar.l) / 1e7;
      const c = Number(bar.c) / 1e7;
      const prevC = this.prevCloses.get(bar.symbol);
      const moved = o !== c || h !== l || (prevC !== undefined && prevC !== c);
      this.prevCloses.set(bar.symbol, c);

      const depthUsdc = bar.c_depth.length > 0 ? BigInt(bar.c_depth[0]!) : 800_000_000_000n;
      this.aggregator.pushMinute(bar.symbol, { t: bar.t, o, h, l, c, depthUsdc, moved });
    }

    const snap = this.risk.evaluate(state);
    if (state.warmingUp) return [];

    const scoredSeq = Math.max(0, state.seq - state.warmupBars);
    if (scoredSeq < 45) return [];

    const orders: OrderInput[] = [];
    const session = classifyMarketSession(batch.t);
    const inRegularUs = session === 'ACTIVE_REGULAR';

    // 3. Layer 1: Hourly indicators & dynamic 4-asset ranking
    const hourlyList: HourlyIndicators[] = [];
    const rtCostMap = new Map<string, number>();
    for (const sym of UNIVERSE_SYMBOLS) {
      const ind = this.aggregator.computeIndicators(sym);
      if (ind) hourlyList.push(ind);
      const est = estimateRoundTripCost(state, sym, 400_000_000n);
      rtCostMap.set(sym, est.roundTripBps);
    }
    const rankings = rankAssets(hourlyList, rtCostMap);
    const rankingBySym = new Map(rankings.map((r) => [r.symbol, r]));

    // 4. Manage exits on currently held positions first
    for (const [sym, held] of state.positions) {
      const minPts = this.aggregator.getMinutes(sym);
      if (minPts.length === 0) continue;
      const closes = minPts.map((m) => m.c);
      const c = closes[closes.length - 1]!;
      const meta = this.posMeta.get(sym) ?? {
        openSeq: state.seq,
        peakPrice: c,
        mode: 'TREND',
        partialTaken: false,
        targetBps: MR_TARGET_BPS,
      };
      if (c > meta.peakPrice) meta.peakPrice = c;
      this.posMeta.set(sym, meta);

      const curVal = Number(state.value(sym, held.qty));
      const cost = Number(held.cost);
      const pnlBps = cost > 0 ? (curVal / cost - 1) * 10_000 : 0;
      const trailBps = meta.peakPrice > 0 ? ((meta.peakPrice - c) / meta.peakPrice) * 10_000 : 0;
      const age = state.seq - meta.openSeq;

      let sellFull = false;
      if (snap.forceLiquidate) {
        sellFull = true;
      } else if (meta.mode === 'PACE') {
        if (age >= 6) sellFull = true;
      } else if (meta.mode === 'MR') {
        const zInfo = rollingZScore(closes, MR_WINDOW);
        if (pnlBps <= -MR_HARD_STOP_BPS) sellFull = true;
        else if (pnlBps >= meta.targetBps) sellFull = true;
        else if (c >= zInfo.mean && pnlBps >= 48) sellFull = true;
        else if (age >= 110 && pnlBps >= 42) sellFull = true;
        else if (age >= 165 && pnlBps > -30) sellFull = true;
        else if (snap.inPreFlattenZone && pnlBps >= 43) sellFull = true;
      } else {
        const e25 = lastEma(closes.slice(-75), 25);
        const e90 = lastEma(closes.slice(-240), 90);
        if (pnlBps <= -MR_HARD_STOP_BPS) sellFull = true;
        else if (meta.partialTaken && (trailBps >= 85 || pnlBps <= 18 || (e25 < e90 * 0.9992 && pnlBps >= 25))) sellFull = true;
        else if (pnlBps >= 95 && trailBps >= TREND_TRAIL_BPS) sellFull = true;
        else if (age >= 60 && e25 < e90 * 0.998 && pnlBps > 45) sellFull = true;
        else if (age >= 100 && e25 < e90 * 0.995) sellFull = true;
        else if (snap.inPreFlattenZone && pnlBps >= 43) sellFull = true;
      }

      if (sellFull) {
        orders.push({ side: 'sell', symbol: sym, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput);
        this.posMeta.delete(sym);
        this.lastExitSeq.set(sym, state.seq);
      } else if (meta.mode !== 'PACE' && !meta.partialTaken && pnlBps >= 82 && held.qty >= 2n) {
        const partialQty = (held.qty * 35n) / 100n;
        const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
        if (partialQty > 0n && state.value(sym, partialQty) >= minNotional * 2n) {
          orders.push({ side: 'sell', symbol: sym, qty: partialQty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput);
          meta.partialTaken = true;
        }
      }
    }

    if (!snap.allowNewEntries) {
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    // 5. Macro benchmark breadth from QQQX & SPYX
    const qPts = this.aggregator.getMinutes('QQQX');
    const sPts = this.aggregator.getMinutes('SPYX');
    const retN = (pts: readonly { c: number }[], lookback: number) => {
      if (pts.length < lookback) return 0;
      const old = pts[pts.length - lookback]!.c;
      const cur = pts[pts.length - 1]!.c;
      return safeDiv(cur - old, old, 0) * 10_000;
    };
    const qRet120 = retN(qPts, 120);
    const sRet120 = retN(sPts, 120);
    const macroBear = qRet120 < -75 || sRet120 < -75;
    const macroBull = qRet120 >= 15 && sRet120 >= 5;

    // Cross-asset correlation check against currently held positions
    const heldSymbols = [...state.positions.keys()];
    const corrWithHeld = (sym: string): number => {
      if (heldSymbols.length === 0) return 0;
      const targetPts = this.aggregator.getMinutes(sym);
      if (targetPts.length < 30) return 0;
      const rA: number[] = [];
      for (let i = targetPts.length - 25; i < targetPts.length; i++) {
        rA.push(safeDiv(targetPts[i]!.c - targetPts[i - 1]!.c, targetPts[i - 1]!.c, 0));
      }
      let maxC = 0;
      for (const hs of heldSymbols) {
        const hPts = this.aggregator.getMinutes(hs);
        if (hPts.length < 30) continue;
        const rB: number[] = [];
        for (let i = hPts.length - 25; i < hPts.length; i++) {
          rB.push(safeDiv(hPts[i]!.c - hPts[i - 1]!.c, hPts[i - 1]!.c, 0));
        }
        const cVal = Math.abs(pearsonCorr(rA, rB));
        if (cVal > maxC) maxC = cVal;
      }
      return maxC;
    };

    // 6. Layer 2: 1m Entry Signals gated by Hourly Regime & Expected Net Edge
    interface EntryCandidate {
      symbol: string;
      score: number;
      mode: 'TREND' | 'MR';
      targetFrac: number;
      targetBps: number;
      volBps: number;
    }
    const candidates: EntryCandidate[] = [];

    for (const sym of UNIVERSE_SYMBOLS) {
      if (state.positions.has(sym)) continue;
      if (state.seq - (this.lastExitSeq.get(sym) ?? -999) < 8) continue;
      const minPts = this.aggregator.getMinutes(sym);
      if (minPts.length < MR_WINDOW) continue;

      const closes = minPts.map((m) => m.c);
      const moved = minPts.map((m) => m.moved);
      const c = closes[closes.length - 1]!;
      const prev = closes[closes.length - 2]!;
      const ret60 = retN(minPts, 60);
      const ret120 = retN(minPts, 120);
      const ret180 = retN(minPts, 180);
      const volBps = realizedVolBps(closes.slice(-30));
      const rankInfo = rankingBySym.get(sym);
      const rtCost = rankInfo?.rtCostBps ?? 40;
      const hourlyRegime = rankInfo?.regime ?? 'CONSOLIDATING';

      // Signal A: Regime-Gated Dislocation Mean Reversion
      const bearCut = inRegularUs ? 55 : 80;
      if (!macroBear && hourlyRegime !== 'ABNORMALLY_VOLATILE' && ret120 > -bearCut && ret180 > -(bearCut + 25)) {
        const zInfo = rollingZScore(closes, MR_WINDOW);
        const pawap = computePawap(closes, moved, MR_WINDOW);
        const pawapDistBps = safeDiv(pawap - c, c, 0) * 10_000;
        const effectiveDist = Math.max(zInfo.distBps, 0.5 * (zInfo.distBps + pawapDistBps));
        const reqDip = Math.max(inRegularUs ? MR_MIN_DIP_BPS + 8 : MR_MIN_DIP_BPS, rtCost + 12);
        const expectedEdgeBps = effectiveDist - rtCost;

        if (zInfo.z <= MR_Z_THRESHOLD && effectiveDist >= reqDip && expectedEdgeBps >= 12 && c >= prev) {
          candidates.push({
            symbol: sym,
            score: expectedEdgeBps + 65 + (rankInfo ? rankInfo.compositeScore * 0.2 : 0),
            mode: 'MR',
            targetFrac: 0.45,
            targetBps: MR_TARGET_BPS,
            volBps,
          });
          continue;
        }
      }

      // Signal B: Multi-Hour Trend Continuation Pullback (strongest on trending days & US opens)
      if (macroBull && hourlyRegime !== 'BEARISH' && closes.length >= 180) {
        const e25 = lastEma(closes.slice(-75), 25);
        const e90 = lastEma(closes.slice(-240), 90);
        const distFastBps = safeDiv(c - e25, e25, 0) * 10_000;
        const expectedMoveBps = Math.min(180, ret180 * 0.85);

        if (
          e25 > e90 * 1.0012 &&
          ret60 >= TREND_RET60_MIN_BPS &&
          ret180 >= TREND_RET180_MIN_BPS &&
          ret180 <= TREND_RET180_MAX_BPS &&
          distFastBps >= -25 &&
          distFastBps <= 15 &&
          expectedMoveBps > rtCost + 15 &&
          c >= prev
        ) {
          candidates.push({
            symbol: sym,
            score: ret180 * 0.45 + (rankInfo ? rankInfo.compositeScore * 0.25 : 0),
            mode: 'TREND',
            targetFrac: 0.42,
            targetBps: 140,
            volBps,
          });
        }
      }
    }

    candidates.sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol));

    let availableCash = state.cash;
    let openSlots = state.positions.size;
    const maxSlots = Math.min(2, state.hello.caps.max_open_positions);

    for (const cand of candidates) {
      if (openSlots >= maxSlots || orders.length >= state.hello.caps.max_orders_per_bar) break;
      const cCorr = corrWithHeld(cand.symbol);
      const corrPenalty = cCorr > 0.78 ? 0.78 : 1.0;
      const slice = sizePositionQuoteUnits(
        state,
        cand.symbol,
        cand.targetFrac,
        cand.volBps,
        availableCash,
        snap.ddScale,
        corrPenalty,
      );
      if (slice <= 0n) continue;

      orders.push({
        side: 'buy',
        symbol: cand.symbol,
        notional_quote_units: slice,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      } satisfies BuyInput);
      const pts = this.aggregator.getMinutes(cand.symbol);
      const lastPrice = pts[pts.length - 1]!.c;
      this.posMeta.set(cand.symbol, {
        openSeq: state.seq,
        peakPrice: lastPrice,
        mode: cand.mode,
        partialTaken: false,
        targetBps: cand.targetBps,
      });
      availableCash -= slice;
      openSlots++;
    }

    // 7. Minimum-20-Trade Compliance Pacer (activates only late in window if fills < 22)
    if (
      scoredSeq >= 1120 &&
      scoredSeq < 1395 &&
      snap.confirmedFills + orders.length < TARGET_MIN_TRADES &&
      orders.length === 0 &&
      scoredSeq % 14 === 0 &&
      availableCash >= 2_000_000n &&
      state.positions.size < state.hello.caps.max_open_positions
    ) {
      const pacerTarget = (['QQQX', 'TSLAX', 'NVDAX', 'SPYX'] as const).find(
        (s) => !state.positions.has(s) && state.close(s) !== null && state.weightRoom(s) >= 1_800_000n,
      );
      if (pacerTarget) {
        const capWeight = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
        const pacerNotional = capWeight >= 1_800_000n ? 1_800_000n : capWeight;
        if (pacerNotional >= BigInt(state.hello.fees.min_notional_quote_units)) {
          orders.push({
            side: 'buy',
            symbol: pacerTarget,
            notional_quote_units: pacerNotional,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          } satisfies BuyInput);
          const pts = this.aggregator.getMinutes(pacerTarget);
          this.posMeta.set(pacerTarget, {
            openSeq: state.seq,
            peakPrice: pts[pts.length - 1]?.c ?? 0,
            mode: 'PACE',
            partialTaken: true,
            targetBps: 0,
          });
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  }
}
