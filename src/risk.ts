import type { BarsState } from '../vendor/makefun-bars.ts';
import { clampNum, safeDiv } from './types.ts';

export const EXPECTED_RACE_BARS = 1440;
export const HARD_MAX_DD_LIMIT = 0.25;
export const INTERNAL_SOFT_DD = 0.045;
export const INTERNAL_STRICT_DD = 0.08;
export const INTERNAL_HARD_DD = 0.115;

export interface RiskSnapshot {
  equity: bigint;
  peakEquity: bigint;
  drawdown: number;
  ddScale: number;
  allowNewEntries: boolean;
  forceLiquidate: boolean;
  confirmedFills: number;
  remainingBars: number;
  inLateNoEntryZone: boolean;
  inPreFlattenZone: boolean;
}

/**
 * Portfolio risk, drawdown circuit breaker, confirmed-fill counter, and 24h race-horizon manager.
 */
export class RiskManager {
  private peakEquity = 0n;
  private confirmedFills = 0;
  private consecutiveLosses = 0;
  private cooldownUntilSeq = -1;

  onHello(startCapital: bigint): void {
    this.peakEquity = startCapital;
    this.confirmedFills = 0;
    this.consecutiveLosses = 0;
    this.cooldownUntilSeq = -1;
  }

  recordBatchFills(state: BarsState, realizedPnlsByClose: readonly number[]): void {
    const seq = state.seq;
    // Note: fills on the latest batch came from previous bar's decisions
    for (const p of realizedPnlsByClose) {
      if (p < 0) {
        this.consecutiveLosses++;
        if (this.consecutiveLosses >= 3) {
          this.cooldownUntilSeq = Math.max(this.cooldownUntilSeq, seq + 20);
        }
      } else if (p > 0) {
        this.consecutiveLosses = 0;
      }
    }
  }

  addConfirmedFills(count: number): void {
    this.confirmedFills += count;
  }

  getConfirmedFills(): number {
    return this.confirmedFills;
  }

  evaluate(state: BarsState): RiskSnapshot {
    if (state.equity > this.peakEquity) {
      this.peakEquity = state.equity;
    }
    const dd = this.peakEquity > 0n ? safeDiv(Number(this.peakEquity - state.equity), Number(this.peakEquity), 0) : 0;
    const drawdown = clampNum(dd, 0, 1);

    let ddScale = 1.0;
    if (drawdown >= INTERNAL_HARD_DD) ddScale = 0;
    else if (drawdown >= INTERNAL_STRICT_DD) ddScale = 0.45;
    else if (drawdown >= INTERNAL_SOFT_DD) ddScale = 0.68;

    const scoredSeq = Math.max(0, state.seq - state.warmupBars);
    const remainingBars = Math.max(0, EXPECTED_RACE_BARS - 1 - scoredSeq);
    const inLateNoEntryZone = scoredSeq >= 1405;
    const inPreFlattenZone = scoredSeq >= 1437;

    const allowNewEntries =
      !state.warmingUp &&
      drawdown < INTERNAL_HARD_DD &&
      !inLateNoEntryZone &&
      state.seq >= this.cooldownUntilSeq;

    return {
      equity: state.equity,
      peakEquity: this.peakEquity,
      drawdown,
      ddScale,
      allowNewEntries,
      forceLiquidate: drawdown >= INTERNAL_HARD_DD,
      confirmedFills: this.confirmedFills,
      remainingBars,
      inLateNoEntryZone,
      inPreFlattenZone,
    };
  }
}
