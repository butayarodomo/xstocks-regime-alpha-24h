/**
 * Core domain types and numerical safety utilities for the xStocks 24h trading engine.
 * All code uses Node 22 erasable TypeScript syntax (no enums, no parameter properties).
 */

export const UNIVERSE_SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
export type AssetSymbol = (typeof UNIVERSE_SYMBOLS)[number];

export type MarketSessionKind = 'ACTIVE_REGULAR' | 'ACTIVE_PREMARKET' | 'ACTIVE_EXTENDED' | 'HOLIDAY_CLOSED' | 'WEEKEND_CLOSED';

export type HourlyRegime =
  | 'STRONG_BULLISH'
  | 'WEAK_BULLISH'
  | 'CONSOLIDATING'
  | 'OVEREXTENDED'
  | 'WEAKENING'
  | 'BEARISH'
  | 'ABNORMALLY_VOLATILE';

export type TradeMode = 'TREND' | 'MR' | 'PACE';

export interface MinutePoint {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  depthUsdc: bigint;
  moved: boolean;
}

export interface HourlyBar {
  hourStartMs: number;
  o: number;
  h: number;
  l: number;
  c: number;
  minuteCount: number;
  activeMoves: number;
  incomplete: boolean;
  session: MarketSessionKind;
  avgDepthUsdc: number;
}

export interface HourlyIndicators {
  symbol: string;
  completedHours: number;
  close: number;
  ema3: number;
  ema6: number;
  ema12: number;
  ema24: number;
  emaSlope3hBps: number;
  macdHist: number;
  rsi7: number;
  rsi14: number;
  atr14Bps: number;
  realizedVolBps: number;
  ret1hBps: number;
  ret3hBps: number;
  ret6hBps: number;
  ret12hBps: number;
  ret24hBps: number;
  donchianHigh24: number;
  donchianLow24: number;
  activityRatio: number;
}

export interface AssetRanking {
  symbol: string;
  regime: HourlyRegime;
  compositeScore: number;
  momentumScore: number;
  trendQualityScore: number;
  relativeStrengthScore: number;
  liquidityScore: number;
  volatilityScore: number;
  activityScore: number;
  rtCostBps: number;
}

export interface PositionMeta {
  openSeq: number;
  peakPrice: number;
  mode: TradeMode;
  partialTaken: boolean;
  targetBps: number;
}

export interface CostEstimate {
  notionalQuoteUnits: bigint;
  feeBps: number;
  slippageBps: number;
  impactBps: number;
  roundTripBps: number;
}

export function isFinitePositive(x: number): boolean {
  return Number.isFinite(x) && x > 0;
}

export function safeDiv(num: number, den: number, fallback = 0): number {
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return fallback;
  const out = num / den;
  return Number.isFinite(out) ? out : fallback;
}

export function clampNum(x: number, lo: number, hi: number): number {
  if (!Number.isFinite(x)) return lo;
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}
