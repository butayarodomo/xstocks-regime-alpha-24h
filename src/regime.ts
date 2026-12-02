import { clampNum, safeDiv, type AssetRanking, type HourlyIndicators, type HourlyRegime } from './types.ts';

/** Classify an asset into one of the seven canonical hourly market regimes. */
export function classifyHourlyRegime(ind: HourlyIndicators): HourlyRegime {
  if (ind.realizedVolBps > 220 || ind.atr14Bps > 320) {
    return 'ABNORMALLY_VOLATILE';
  }
  const alignedBull = ind.ema3 > ind.ema6 && ind.ema6 > ind.ema12 && ind.ema12 >= ind.ema24 * 0.999;
  const alignedBear = ind.ema3 < ind.ema6 && ind.ema6 < ind.ema12 && ind.ema12 <= ind.ema24 * 1.001;

  if (ind.rsi14 >= 74 || (ind.ret3hBps >= 260 && ind.rsi7 >= 78)) {
    return 'OVEREXTENDED';
  }
  if (alignedBull && ind.emaSlope3hBps >= 8 && ind.ret3hBps > 20) {
    return 'STRONG_BULLISH';
  }
  if (alignedBear && ind.emaSlope3hBps <= -8 && ind.ret3hBps < -20) {
    return 'BEARISH';
  }
  if (ind.ema6 >= ind.ema12 && ind.emaSlope3hBps >= 0 && ind.ret6hBps >= 0) {
    return 'WEAK_BULLISH';
  }
  if (ind.ema3 < ind.ema6 && (ind.macdHist < 0 || ind.ret3hBps < -15)) {
    return 'WEAKENING';
  }
  return 'CONSOLIDATING';
}

/**
 * Dynamic 4-asset selection scorer combining:
 *  25% multi-horizon momentum, 20% trend quality, 15% relative strength,
 *  15% liquidity/cost quality, 15% volatility-adjusted opportunity, 10% activity confirmation.
 */
export function rankAssets(
  indicators: readonly HourlyIndicators[],
  rtCostBySymbol: ReadonlyMap<string, number>,
): AssetRanking[] {
  if (indicators.length === 0) return [];
  const avgRet =
    indicators.reduce((s, x) => s + 0.5 * x.ret3hBps + 0.5 * x.ret6hBps, 0) / indicators.length;

  const rankings: AssetRanking[] = indicators.map((ind) => {
    const regime = classifyHourlyRegime(ind);
    const rtCost = rtCostBySymbol.get(ind.symbol) ?? 42;

    const multiMom = 0.45 * ind.ret1hBps + 0.35 * ind.ret3hBps + 0.20 * ind.ret6hBps;
    const momentumScore = clampNum(50 + multiMom * 0.35, 0, 100);

    const emaSpreadBps = safeDiv(ind.ema3 - ind.ema12, ind.ema12, 0) * 10_000;
    const trendQualityScore = clampNum(
      50 + emaSpreadBps * 0.4 + ind.emaSlope3hBps * 0.6 + ind.macdHist * 0.5,
      0,
      100,
    );

    const ownBlend = 0.5 * ind.ret3hBps + 0.5 * ind.ret6hBps;
    const relStrengthBps = ownBlend - avgRet;
    const relativeStrengthScore = clampNum(50 + relStrengthBps * 0.45, 0, 100);

    const liquidityScore = clampNum(100 - (rtCost - 30) * 2.5, 0, 100);
    const oppRatio = safeDiv(Math.max(ind.atr14Bps, ind.realizedVolBps), Math.max(1, rtCost), 1);
    const volatilityScore =
      regime === 'ABNORMALLY_VOLATILE'
        ? 25
        : clampNum(oppRatio * 22, 0, 100);
    const activityScore = clampNum(ind.activityRatio * 100, 0, 100);

    const compositeScore =
      0.25 * momentumScore +
      0.20 * trendQualityScore +
      0.15 * relativeStrengthScore +
      0.15 * liquidityScore +
      0.15 * volatilityScore +
      0.10 * activityScore;

    return {
      symbol: ind.symbol,
      regime,
      compositeScore,
      momentumScore,
      trendQualityScore,
      relativeStrengthScore,
      liquidityScore,
      volatilityScore,
      activityScore,
      rtCostBps: rtCost,
    };
  });

  rankings.sort((a, b) => b.compositeScore - a.compositeScore || a.symbol.localeCompare(b.symbol));
  return rankings;
}
