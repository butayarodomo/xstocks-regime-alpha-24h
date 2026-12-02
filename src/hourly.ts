import { lastEma, macdHistogramBps, realizedVolBps, wilderAtrBps, wilderRsi } from './indicators.ts';
import { safeDiv, type HourlyBar, type HourlyIndicators, type MarketSessionKind, type MinutePoint } from './types.ts';

const MS_PER_HOUR = 3_600_000;
const MS_PER_15M = 900_000;

/**
 * Pure deterministic New York (America/New_York) offset calculation from UTC epoch ms.
 * Uses US DST rules (second Sunday in March 02:00 local -> first Sunday in November 02:00 local)
 * with zero wall-clock or OS timezone dependence.
 */
export function toNewYorkComponents(utcMs: number): {
  year: number;
  month: number;
  day: number;
  weekday: number; // 0=Sun..6=Sat
  hour: number;
  minute: number;
} {
  const probe = new Date(utcMs);
  const year = probe.getUTCFullYear();

  // Compute UTC timestamp of DST start (2nd Sunday of March at 07:00 UTC = 02:00 EST)
  const mar1 = new Date(Date.UTC(year, 2, 1, 7, 0, 0));
  const marFirstSunOffset = (7 - mar1.getUTCDay()) % 7;
  const dstStartUtc = Date.UTC(year, 2, 1 + marFirstSunOffset + 7, 7, 0, 0);

  // Compute UTC timestamp of DST end (1st Sunday of November at 06:00 UTC = 02:00 EDT)
  const nov1 = new Date(Date.UTC(year, 10, 1, 6, 0, 0));
  const novFirstSunOffset = (7 - nov1.getUTCDay()) % 7;
  const dstEndUtc = Date.UTC(year, 10, 1 + novFirstSunOffset, 6, 0, 0);

  const isDst = utcMs >= dstStartUtc && utcMs < dstEndUtc;
  const offsetMs = isDst ? -4 * MS_PER_HOUR : -5 * MS_PER_HOUR;
  const ny = new Date(utcMs + offsetMs);
  return {
    year: ny.getUTCFullYear(),
    month: ny.getUTCMonth() + 1,
    day: ny.getUTCDate(),
    weekday: ny.getUTCDay(),
    hour: ny.getUTCHours(),
    minute: ny.getUTCMinutes(),
  };
}

/** Fixed & observed NYSE full-day holiday calendar check (year-agnostic core holidays + 2026 Thanksgiving). */
function isNyseHolidayDate(year: number, month: number, day: number): boolean {
  const key = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  // Core 2025-2027 NYSE holidays
  const holidays = new Set([
    '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25',
    '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
  ]);
  return holidays.has(key);
}

/** Classify a bar close timestamp (ms) into the xstocks-24x5 NY session taxonomy. */
export function classifyMarketSession(utcCloseMs: number): MarketSessionKind {
  // Use bar open timestamp (close - 1 min) for boundary consistency
  const sampleMs = Math.max(0, utcCloseMs - 60_000);
  const ny = toNewYorkComponents(sampleMs);
  if (ny.weekday === 6) return 'WEEKEND_CLOSED';
  if (ny.weekday === 5 && ny.hour >= 20) return 'WEEKEND_CLOSED';
  if (ny.weekday === 0 && ny.hour < 20) return 'WEEKEND_CLOSED';

  // Full-day NYSE holiday closure runs 20:00 NY evening before through 20:00 NY on holiday
  if (isNyseHolidayDate(ny.year, ny.month, ny.day) && ny.hour < 20) return 'HOLIDAY_CLOSED';
  const nextDay = toNewYorkComponents(sampleMs + 4 * MS_PER_HOUR);
  if (isNyseHolidayDate(nextDay.year, nextDay.month, nextDay.day) && ny.hour >= 20) return 'HOLIDAY_CLOSED';

  const mins = ny.hour * 60 + ny.minute;
  if (ny.weekday >= 1 && ny.weekday <= 5) {
    if (mins >= 9 * 60 + 30 && mins < 16 * 60) return 'ACTIVE_REGULAR';
    if (mins >= 4 * 60 && mins < 9 * 60 + 30) return 'ACTIVE_PREMARKET';
  }
  return 'ACTIVE_EXTENDED';
}

interface ActiveBucket {
  startMs: number;
  o: number;
  h: number;
  l: number;
  c: number;
  count: number;
  activeMoves: number;
  depthSum: number;
  lastMinuteT: number;
}

/**
 * Strict causal multi-horizon bar builder.
 * Only COMPLETED UTC hourly candles (and completed 15m warm-start blocks) are exposed
 * to Layer 1 so unfinished hourly highs/lows/closes never leak as completed hourly data.
 */
export class CausalHourlyAggregator {
  private readonly completedHours = new Map<string, HourlyBar[]>();
  private readonly activeHour = new Map<string, ActiveBucket>();
  private readonly completed15m = new Map<string, HourlyBar[]>();
  private readonly active15m = new Map<string, ActiveBucket>();
  private readonly minutes = new Map<string, MinutePoint[]>();

  pushMinute(symbol: string, point: MinutePoint): void {
    const minList = this.minutes.get(symbol) ?? [];
    // Guard against duplicate or out-of-order timestamps
    if (minList.length > 0 && point.t <= minList[minList.length - 1]!.t) {
      return;
    }
    minList.push(point);
    if (minList.length > 720) minList.shift();
    this.minutes.set(symbol, minList);

    const openMs = point.t - 60_000;
    const hrStart = Math.floor(openMs / MS_PER_HOUR) * MS_PER_HOUR;
    const b15Start = Math.floor(openMs / MS_PER_15M) * MS_PER_15M;

    this.foldBucket(this.activeHour, this.completedHours, symbol, hrStart, 60, point, 200);
    this.foldBucket(this.active15m, this.completed15m, symbol, b15Start, 15, point, 200);
  }

  private foldBucket(
    activeMap: Map<string, ActiveBucket>,
    doneMap: Map<string, HourlyBar[]>,
    symbol: string,
    bucketStart: number,
    expectedMinutes: number,
    point: MinutePoint,
    maxKeep: number,
  ): void {
    const cur = activeMap.get(symbol);
    const depthUsd = Number(point.depthUsdc) / 1e6;
    if (!cur) {
      activeMap.set(symbol, {
        startMs: bucketStart,
        o: point.o,
        h: point.h,
        l: point.l,
        c: point.c,
        count: 1,
        activeMoves: point.moved ? 1 : 0,
        depthSum: depthUsd,
        lastMinuteT: point.t,
      });
      return;
    }
    if (cur.startMs !== bucketStart) {
      const doneList = doneMap.get(symbol) ?? [];
      doneList.push({
        hourStartMs: cur.startMs,
        o: cur.o,
        h: cur.h,
        l: cur.l,
        c: cur.c,
        minuteCount: cur.count,
        activeMoves: cur.activeMoves,
        incomplete: cur.count < expectedMinutes,
        session: classifyMarketSession(cur.lastMinuteT),
        avgDepthUsdc: safeDiv(cur.depthSum, cur.count, 0),
      });
      if (doneList.length > maxKeep) doneList.shift();
      doneMap.set(symbol, doneList);

      activeMap.set(symbol, {
        startMs: bucketStart,
        o: point.o,
        h: point.h,
        l: point.l,
        c: point.c,
        count: 1,
        activeMoves: point.moved ? 1 : 0,
        depthSum: depthUsd,
        lastMinuteT: point.t,
      });
      return;
    }
    if (point.h > cur.h) cur.h = point.h;
    if (point.l < cur.l) cur.l = point.l;
    cur.c = point.c;
    cur.count++;
    if (point.moved) cur.activeMoves++;
    cur.depthSum += depthUsd;
    cur.lastMinuteT = point.t;
  }

  getMinutes(symbol: string): readonly MinutePoint[] {
    return this.minutes.get(symbol) ?? [];
  }

  getCompletedHours(symbol: string): readonly HourlyBar[] {
    return this.completedHours.get(symbol) ?? [];
  }

  getCompleted15m(symbol: string): readonly HourlyBar[] {
    return this.completed15m.get(symbol) ?? [];
  }

  /** Compute causal Layer-1 hourly indicators strictly from completed bars (with 15m fallback during early hours). */
  computeIndicators(symbol: string): HourlyIndicators | null {
    const hrs = this.getCompletedHours(symbol);
    const b15 = this.getCompleted15m(symbol);
    const series = hrs.length >= 4 ? hrs : b15;
    const mins = this.getMinutes(symbol);
    if (series.length === 0 && mins.length === 0) return null;

    const closes = series.length >= 2 ? series.map((b) => b.c) : mins.map((m) => m.c);
    const highs = series.length >= 2 ? series.map((b) => b.h) : mins.map((m) => m.h);
    const lows = series.length >= 2 ? series.map((b) => b.l) : mins.map((m) => m.l);
    const n = closes.length;
    const lastC = closes[n - 1]!;

    const e3 = lastEma(closes, 3);
    const e6 = lastEma(closes, 6);
    const e12 = lastEma(closes, 12);
    const e24 = lastEma(closes, 24);
    const e12Prev = n > 3 ? lastEma(closes.slice(0, n - 3), 12) : e12;
    const emaSlope3hBps = safeDiv(e12 - e12Prev, e12Prev, 0) * 10_000;

    const ret = (k: number) => (n > k ? safeDiv(lastC - closes[n - 1 - k]!, closes[n - 1 - k]!, 0) * 10_000 : 0);
    const donWin = series.slice(Math.max(0, series.length - 24));
    const donHigh = donWin.length > 0 ? Math.max(...donWin.map((b) => b.h)) : lastC;
    const donLow = donWin.length > 0 ? Math.min(...donWin.map((b) => b.l)) : lastC;

    const activeRatio =
      series.length > 0
        ? series.reduce((s, b) => s + safeDiv(b.activeMoves, Math.max(1, b.minuteCount), 0), 0) / series.length
        : 0;

    return {
      symbol,
      completedHours: hrs.length,
      close: lastC,
      ema3: e3,
      ema6: e6,
      ema12: e12,
      ema24: e24,
      emaSlope3hBps,
      macdHist: macdHistogramBps(closes),
      rsi7: wilderRsi(closes, 7),
      rsi14: wilderRsi(closes, 14),
      atr14Bps: wilderAtrBps(highs, lows, closes, 14),
      realizedVolBps: realizedVolBps(closes.slice(Math.max(0, n - 24))),
      ret1hBps: ret(1),
      ret3hBps: ret(3),
      ret6hBps: ret(6),
      ret12hBps: ret(12),
      ret24hBps: ret(24),
      donchianHigh24: donHigh,
      donchianLow24: donLow,
      activityRatio: activeRatio,
    };
  }
}
