# xstocks-regime-alpha-24h

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/butayarodomo/xstocks-regime-alpha-24h/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/butayarodomo/xstocks-regime-alpha-24h/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Deterministic multi-timeframe quantitative trading bot for Solana tokenized US equities (`NVDAX`, `QQQX`, `SPYX`, `TSLAX`) speaking `agent-fun/bars-replay/v1`. Combines causal 1-hour regime detection and 4-asset dynamic scoring with 1-minute trend continuation, regime-gated dislocation mean reversion, constant-product pool-impact cost gating, multi-tier drawdown protection, and 24-hour race-horizon pacing.

## Run it

```sh
node main.ts
```

Run tests and local verification:

```sh
node --test tests/bot.test.ts
node /path/to/kit/cli/makefun.mjs grade-local --kit /path/to/kit --bot . --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=0g79nxv3&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
