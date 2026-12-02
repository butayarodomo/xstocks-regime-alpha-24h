import { clampNum, safeDiv } from './types.ts';

/** Compute full EMA series; returns empty array on empty input. */
export function emaSeries(values: readonly number[], period: number): number[] {
  if (values.length === 0 || period <= 0) return [];
  const k = 2 / (period + 1);
  const out: number[] = [values[0]!];
  for (let i = 1; i < values.length; i++) {
    const prev = out[i - 1]!;
    out.push(values[i]! * k + prev * (1 - k));
  }
  return out;
}

/** Compute latest EMA value cleanly. */
export function lastEma(values: readonly number[], period: number): number {
  if (values.length === 0 || period <= 0) return 0;
  const k = 2 / (period + 1);
  let e = values[0]!;
  for (let i = 1; i < values.length; i++) {
    e = values[i]! * k + e * (1 - k);
  }
  return Number.isFinite(e) ? e : 0;
}

/** Wilder RSI over closes; defaults to 50 when series is shorter than period + 1. */
export function wilderRsi(closes: readonly number[], period: number): number {
  if (closes.length <= period || period <= 0) return 50;
  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i]! - closes[i - 1]!;
    if (diff > 0) gainSum += diff;
    else lossSum -= diff;
  }
  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i]! - closes[i - 1]!;
    const g = diff > 0 ? diff : 0;
    const l = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
  }
  if (avgLoss <= 0) return avgGain > 0 ? 100 : 50;
  const rs = avgGain / avgLoss;
  return clampNum(100 - 100 / (1 + rs), 0, 100);
}

/** Wilder ATR in basis points of latest close. */
export function wilderAtrBps(
  highs: readonly number[],
  lows: readonly number[],
  closes: readonly number[],
  period: number,
): number {
  const n = closes.length;
  if (n < 2) return 0;
  const trs: number[] = [];
  for (let i = 1; i < n; i++) {
    const h = highs[i]!;
    const l = lows[i]!;
    const pc = closes[i - 1]!;
    const tr = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    trs.push(Number.isFinite(tr) && tr >= 0 ? tr : 0);
  }
  const span = Math.min(period, trs.length);
  let atr = trs.slice(0, span).reduce((a, b) => a + b, 0) / span;
  for (let i = span; i < trs.length; i++) {
    atr = (atr * (period - 1) + trs[i]!) / period;
  }
  return safeDiv(atr, closes[n - 1]!, 0) * 10_000;
}

/** MACD histogram (fast=12, slow=26, signal=9) scaled in bps of price. */
export function macdHistogramBps(closes: readonly number[]): number {
  if (closes.length < 4) return 0;
  const fast = emaSeries(closes, 12);
  const slow = emaSeries(closes, 26);
  const macdLine = fast.map((f, i) => f - slow[i]!);
  const sig = emaSeries(macdLine, 9);
  const lastPrice = closes[closes.length - 1]!;
  return safeDiv(macdLine[macdLine.length - 1]! - sig[sig.length - 1]!, lastPrice, 0) * 10_000;
}

/** Sample standard deviation of a numeric series. */
export function sampleStdev(values: readonly number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  let ss = 0;
  for (const x of values) {
    const d = x - mean;
    ss += d * d;
  }
  return Math.sqrt(ss / (values.length - 1));
}

/** Realized return volatility in basis points over a price window. */
export function realizedVolBps(closes: readonly number[]): number {
  if (closes.length < 3) return 0;
  const rets: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    const prev = closes[i - 1]!;
    if (prev > 0) rets.push((closes[i]! - prev) / prev);
  }
  return sampleStdev(rets) * 10_000;
}

/** Rolling Z-score of latest observation relative to trailing window. */
export function rollingZScore(values: readonly number[], lookback: number): { mean: number; z: number; distBps: number } {
  const n = values.length;
  if (n === 0) return { mean: 0, z: 0, distBps: 0 };
  const slice = values.slice(Math.max(0, n - lookback));
  const mean = slice.reduce((a, b) => a + b, 0) / slice.length;
  const sd = sampleStdev(slice);
  const cur = values[n - 1]!;
  const z = sd > 1e-12 ? (cur - mean) / sd : 0;
  const distBps = safeDiv(mean - cur, cur, 0) * 10_000;
  return { mean, z, distBps };
}

/**
 * Pool-activity-weighted average price (PAWAP): weights active-movement bars higher
 * when volume (`bar.v`) is null on on-chain pool-state bars.
 */
export function computePawap(
  closes: readonly number[],
  moved: readonly boolean[],
  lookback: number,
): number {
  const start = Math.max(0, closes.length - lookback);
  let wSum = 0;
  let pSum = 0;
  for (let i = start; i < closes.length; i++) {
    const w = moved[i] ? 2.0 : 1.0;
    wSum += w;
    pSum += closes[i]! * w;
  }
  return safeDiv(pSum, wSum, closes[closes.length - 1] ?? 0);
}

/** Pearson correlation between two equal-length return series. */
export function pearsonCorr(xs: readonly number[], ys: readonly number[]): number {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return 0;
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < n; i++) {
    sx += xs[i]!;
    sy += ys[i]!;
  }
  const mx = sx / n;
  const my = sy / n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i++) {
    const ax = xs[i]! - mx;
    const ay = ys[i]! - my;
    num += ax * ay;
    dx += ax * ax;
    dy += ay * ay;
  }
  const denom = Math.sqrt(dx * dy);
  return denom > 1e-12 ? clampNum(num / denom, -1, 1) : 0;
}
