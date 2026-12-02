import { BPS, USDC_RAW, type BarsState } from '../vendor/makefun-bars.ts';
import { clampNum, type CostEstimate } from './types.ts';

/**
 * Estimate fee, modelled slippage, and constant-product pool impact in bps
 * for a round trip of `notionalQuoteUnits` against the latest known `c_depth`.
 */
export function estimateRoundTripCost(
  state: BarsState,
  symbol: string,
  notionalQuoteUnits: bigint,
): CostEstimate {
  const feeBps = state.hello.fees.fee_bps;
  const slipBps = state.hello.fees.slippage_bps;
  const depth = state.depthAt(symbol);

  let impactBps = 12;
  if (depth !== null && depth.length > 0 && notionalQuoteUnits > 0n) {
    const spend = (notionalQuoteUnits * (BPS - BigInt(feeBps))) / BPS;
    const spendUsd = Number(spend) / Number(USDC_RAW);
    let invSum = 0;
    for (const d of depth) {
      const dUsd = Number(d) / 1e6;
      if (dUsd > 0) invSum += spendUsd / dUsd;
    }
    impactBps = invSum * 10_000;
  }

  // Round trip incurs entry fee + entry slip + entry impact + exit impact + exit slip + exit fee
  const roundTripBps = 2 * feeBps + 2 * slipBps + 2 * impactBps;
  return {
    notionalQuoteUnits,
    feeBps,
    slippageBps: slipBps,
    impactBps,
    roundTripBps,
  };
}

/** Compute volatility- and drawdown-adjusted buy notional obeying cash and max_weight_bps caps. */
export function sizePositionQuoteUnits(
  state: BarsState,
  symbol: string,
  targetFraction: number,
  volBps: number,
  availableCash: bigint,
  ddScale: number,
  correlationPenalty: number,
): bigint {
  if (availableCash <= 0n || state.equity <= 0n || ddScale <= 0) return 0n;

  // Slightly dampen size if 1m/1h volatility is elevated, boost cautiously when low-vol
  const volFactor = volBps > 0 ? clampNum(18 / Math.max(8, volBps), 0.65, 1.05) : 1.0;
  const effectiveFrac = clampNum(targetFraction * volFactor * ddScale * correlationPenalty, 0.05, 0.48);

  const desired = BigInt(Math.floor(Number(state.equity) * effectiveFrac));
  const weightRoom = state.weightRoom(symbol);
  let slice = desired < weightRoom ? desired : weightRoom;
  if (availableCash < slice) slice = availableCash;

  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  if (slice < minNotional) return 0n;
  return slice;
}
