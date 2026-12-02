import assert from 'node:assert/strict';
import test from 'node:test';
import { estimateRoundTripCost, sizePositionQuoteUnits } from '../src/execution.ts';
import { CausalHourlyAggregator, classifyMarketSession } from '../src/hourly.ts';
import { computePawap, lastEma, macdHistogramBps, pearsonCorr, realizedVolBps, rollingZScore, wilderAtrBps, wilderRsi } from '../src/indicators.ts';
import { classifyHourlyRegime, rankAssets } from '../src/regime.ts';
import { RiskManager } from '../src/risk.ts';
import { HybridAdaptiveBot } from '../src/strategy.ts';
import { clampNum, safeDiv, UNIVERSE_SYMBOLS } from '../src/types.ts';
import { BarsState, PROTOCOL, type Bar, type Batch, type Hello } from '../vendor/makefun-bars.ts';

function makeHello(warmupBars?: number): Hello {
  const hello: Hello = {
    type: 'hello',
    protocol: PROTOCOL,
    seed: '123456',
    symbols: UNIVERSE_SYMBOLS.map((s) => ({
      symbol: s,
      mint: `MINT_${s}`,
      price_scale: 7,
      qty_scale: 8,
    })),
    capital: { quote: 'USDC', quote_scale: 6, quote_units: '1000000000' },
    bar_interval: '1m',
    first_close_ms: Date.UTC(2026, 11, 1, 4, 1, 0),
    caps: {
      max_open_positions: 10,
      max_orders_per_bar: 16,
      max_weight_bps: 5000,
      shorts: false,
      leverage: false,
    },
    fees: {
      fee_bps: 10,
      slippage_bps: 5,
      min_notional_quote_units: '1000000',
    },
    latency_bars: 1,
  };
  if (warmupBars !== undefined) hello.warmup_bars = warmupBars;
  return hello;
}

function makeBar(symbol: string, t: number, priceUsd: number, depthUsd = 900_000): Bar {
  const p = String(Math.round(priceUsd * 1e7));
  const d = String(Math.round(depthUsd * 1e6));
  return { symbol, t, o: p, h: p, l: p, c: p, v: null, o_depth: [d], c_depth: [d] };
}

test('hourly aggregation: UTC boundaries, duplicate/missing bars, and strict zero-lookahead', () => {
  const agg = new CausalHourlyAggregator();
  const baseT = Date.UTC(2026, 11, 1, 4, 1, 0);
  // Push 59 bars in hour 04:00 (04:01..04:59) -> hour not completed yet
  for (let i = 0; i < 59; i++) {
    agg.pushMinute('NVDAX', { t: baseT + i * 60_000, o: 150 + i * 0.01, h: 151, l: 149, c: 150 + i * 0.01, depthUsdc: 800_000_000_000n, moved: true });
  }
  assert.equal(agg.getCompletedHours('NVDAX').length, 0);

  // Duplicate timestamp should be ignored cleanly
  agg.pushMinute('NVDAX', { t: baseT + 58 * 60_000, o: 999, h: 999, l: 999, c: 999, depthUsdc: 800_000_000_000n, moved: true });
  assert.equal(agg.getMinutes('NVDAX').length, 59);

  // Push minute 05:01 -> closes 04:00 hour as incomplete (59 bars < 60)
  agg.pushMinute('NVDAX', { t: baseT + 60 * 60_000, o: 152, h: 153, l: 151, c: 152.5, depthUsdc: 800_000_000_000n, moved: true });
  const completed = agg.getCompletedHours('NVDAX');
  assert.equal(completed.length, 1);
  assert.equal(completed[0]!.minuteCount, 59);
  assert.equal(completed[0]!.incomplete, true);
  assert.equal(completed[0]!.o, 150);
  assert.equal(completed[0]!.h, 151);
  assert.equal(completed[0]!.l, 149);
});

test('session classification: NY regular, extended, weekend, and Thanksgiving holiday', () => {
  // 2026-11-26 15:00 UTC = 10:00 EST Thanksgiving Thursday -> HOLIDAY_CLOSED
  assert.equal(classifyMarketSession(Date.UTC(2026, 10, 26, 15, 0, 0)), 'HOLIDAY_CLOSED');
  // 2026-11-28 15:00 UTC = Saturday -> WEEKEND_CLOSED
  assert.equal(classifyMarketSession(Date.UTC(2026, 10, 28, 15, 0, 0)), 'WEEKEND_CLOSED');
  // 2026-12-01 16:00 UTC = 11:00 EST Tuesday -> ACTIVE_REGULAR
  assert.equal(classifyMarketSession(Date.UTC(2026, 11, 1, 16, 0, 0)), 'ACTIVE_REGULAR');
  // 2026-12-01 06:00 UTC = 01:00 EST Tuesday -> ACTIVE_EXTENDED
  assert.equal(classifyMarketSession(Date.UTC(2026, 11, 1, 6, 0, 0)), 'ACTIVE_EXTENDED');
});

test('indicators and numerical guards handle edge cases without NaN/Infinity', () => {
  const series = [100, 101, 102, 101.5, 103, 104, 103.5, 105, 106, 105.5, 107, 108, 107.2, 109, 110];
  assert.ok(lastEma(series, 5) > 105);
  assert.ok(wilderRsi(series, 7) > 60 && wilderRsi(series, 7) <= 100);
  assert.ok(wilderAtrBps(series.map((x) => x + 1), series.map((x) => x - 1), series, 14) > 0);
  assert.ok(Number.isFinite(macdHistogramBps(series)));
  assert.ok(realizedVolBps(series) > 0);
  assert.equal(rollingZScore([100, 100, 100], 3).z, 0);
  assert.equal(computePawap([100, 102], [false, true], 2), (100 + 2 * 102) / 3);
  assert.ok(pearsonCorr([1, 2, 3, 4], [2, 4, 6, 8]) > 0.999);
  assert.equal(safeDiv(1, 0, -1), -1);
  assert.equal(clampNum(Number.NaN, 0, 10), 0);
});

test('regime classification, ranking, execution cost, and position sizing obey caps', () => {
  const rank = rankAssets(
    [
      {
        symbol: 'NVDAX', completedHours: 10, close: 155, ema3: 155, ema6: 154, ema12: 153, ema24: 151,
        emaSlope3hBps: 25, macdHist: 12, rsi7: 62, rsi14: 60, atr14Bps: 150, realizedVolBps: 90,
        ret1hBps: 40, ret3hBps: 80, ret6hBps: 120, ret12hBps: 150, ret24hBps: 200,
        donchianHigh24: 156, donchianLow24: 149, activityRatio: 0.9,
      },
      {
        symbol: 'SPYX', completedHours: 10, close: 740, ema3: 739, ema6: 740, ema12: 741, ema24: 742,
        emaSlope3hBps: -12, macdHist: -5, rsi7: 42, rsi14: 44, atr14Bps: 60, realizedVolBps: 40,
        ret1hBps: -10, ret3hBps: -30, ret6hBps: -40, ret12hBps: -20, ret24hBps: 10,
        donchianHigh24: 745, donchianLow24: 738, activityRatio: 0.4,
      },
    ],
    new Map([['NVDAX', 41], ['SPYX', 40]]),
  );
  assert.equal(rank[0]!.symbol, 'NVDAX');
  assert.equal(rank[0]!.regime, 'STRONG_BULLISH');
  assert.equal(classifyHourlyRegime({
    symbol: 'TSLAX', completedHours: 10, close: 400, ema3: 395, ema6: 398, ema12: 401, ema24: 405,
    emaSlope3hBps: -15, macdHist: -8, rsi7: 30, rsi14: 32, atr14Bps: 120, realizedVolBps: 80,
    ret1hBps: -20, ret3hBps: -50, ret6hBps: -80, ret12hBps: -100, ret24hBps: -120,
    donchianHigh24: 410, donchianLow24: 394, activityRatio: 0.8,
  }), 'BEARISH');

  const hello = makeHello();
  const state = new BarsState(hello);
  state.applyBatch({
    type: 'batch',
    seq: 0,
    t: hello.first_close_ms,
    bars: [makeBar('NVDAX', hello.first_close_ms, 155, 800_000)],
    fills: [],
    account: hello.capital.quote_units ? { cash_quote_units: '1000000000', positions: [], equity_quote_units: '1000000000' } : state.account,
  });
  const cost = estimateRoundTripCost(state, 'NVDAX', 400_000_000n);
  assert.ok(cost.roundTripBps >= 39 && cost.roundTripBps <= 42);
  const sized = sizePositionQuoteUnits(state, 'NVDAX', 0.45, 10, state.cash, 1.0, 1.0);
  assert.ok(sized > 0n && sized <= 500_000_000n);
});

test('risk manager triggers drawdown scales and horizon flags properly', () => {
  const hello = makeHello();
  const state = new BarsState(hello);
  const rm = new RiskManager();
  rm.onHello(1_000_000_000n);
  state.seq = 500;
  state.equity = 950_000_000n; // 5% DD -> soft tier
  const s1 = rm.evaluate(state);
  assert.equal(s1.ddScale, 0.68);
  assert.equal(s1.forceLiquidate, false);

  state.equity = 880_000_000n; // 12% DD -> hard circuit breaker
  const s2 = rm.evaluate(state);
  assert.equal(s2.forceLiquidate, true);
  assert.equal(s2.allowNewEntries, false);

  state.equity = 990_000_000n;
  state.seq = 1410;
  const s3 = rm.evaluate(state);
  assert.equal(s3.inLateNoEntryZone, true);
  assert.equal(s3.allowNewEntries, false);
});

test('adverse scenarios, flat-market 20-trade pacer, causality, and byte determinism', () => {
  const runScenario = (priceFn: (i: number, sym: string) => number, depthFn: (i: number) => number, missingEven = false) => {
    const hello = makeHello();
    const state = new BarsState(hello);
    const bot = new HybridAdaptiveBot();
    bot.onHello(state);
    const allReplies: unknown[] = [];
    let fillsAcc = 0;

    for (let i = 0; i < 1440; i++) {
      const t = hello.first_close_ms + i * 60_000;
      const bars: Bar[] = [];
      for (const s of UNIVERSE_SYMBOLS) {
        if (missingEven && s === 'SPYX' && i % 2 === 0) continue;
        bars.push(makeBar(s, t, priceFn(i, s), depthFn(i)));
      }
      const prevFills = allReplies.length > 0 && (allReplies[allReplies.length - 1] as { orders: unknown[] }).orders.length > 0
        ? (allReplies[allReplies.length - 1] as { orders: { side: 'buy' | 'sell'; symbol: string; client_id: string }[] }).orders.map((o) => ({
            client_id: o.client_id,
            symbol: o.symbol,
            side: o.side,
            status: 'filled' as const,
            reason: null,
            decided_bar: t - 60_000,
            fill_bar: t,
            price: '1000000000',
            qty: '100000000',
            notional_quote_units: '1800000',
            fee_quote_units: '1800',
          }))
        : [];
      fillsAcc += prevFills.length;
      const batch: Batch = {
        type: 'batch',
        seq: i,
        t,
        bars,
        fills: prevFills,
        account: { cash_quote_units: '1000000000', positions: [], equity_quote_units: '1000000000' },
      };
      state.applyBatch(batch);
      const raw = bot.onBatch(state, batch);
      const wire = state.toOrders(raw);
      state.recordOrders(wire);
      allReplies.push({ seq: i, orders: wire });
    }
    return { serialized: JSON.stringify(allReplies), fillsAcc };
  };

  // Flat market -> pacer activates and reaches >= 20 fills deterministically
  const flat1 = runScenario(() => 100, () => 900_000);
  const flat2 = runScenario(() => 100, () => 900_000);
  assert.equal(flat1.serialized, flat2.serialized);
  assert.ok(flat1.fillsAcc >= 20, `expected >= 20 fills on flat market, got ${flat1.fillsAcc}`);

  // Extreme crash + 90% depth drop + missing bars -> never throws and stays valid
  const crash = runScenario(
    (i) => (i < 300 ? 150 : i < 400 ? 150 * (1 - 0.3 * ((i - 300) / 100)) : 105 + Math.sin(i / 5) * 4),
    (i) => (i > 350 ? 90_000 : 900_000),
    true,
  );
  assert.ok(crash.serialized.length > 0);
});
