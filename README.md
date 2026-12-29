# arus-crypto-momentum

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/kalong1998/arus-crypto-momentum/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/kalong1998/arus-crypto-momentum/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

Volatility-targeted long/short trend bot racing live crypto perpetuals
paper markets on predicted.gg for a week. A week is long enough for
trend to pay and too short to recover from a variance blow-up, so the
book only leans when trend, volatility and funding all agree it may.

## Strategy

- Universe: BTC, ETH, SOL, HYPE, XRP, DOGE, NEAR and AAVE perpetuals
  on Hyperliquid via predicted.gg - crypto perps only, nothing spot,
  so the book can earn in a falling tape as well as a rising one.
- Signal per leg from Hyperliquid hourly candles: EMA(10/40) spread,
  24h return and 72h return, each divided by realised daily
  volatility, blended and squashed with tanh into a -1..1 score;
  scores inside a deadband hold no position.
- Sizing is volatility-targeted against per-leg caps (BTC 30% of
  equity down to 8% for the small legs) under a hard 0.92x gross cap.
  The venue's leverage is deliberately unused.
- Funding brake: a leg paying more than 5bp/hour of funding to hold
  its side is shrunk toward a quarter size - carry bleed is pure drag.
- Regime guard: if the median leg's realised daily volatility rises
  above 5.5% - cascade territory, where trend scores whipsaw between
  polls - the gross limit halves until volatility settles. The median
  keeps one wild alt from triggering it while the majors stay calm.
- Risk exits: flatten for the UTC day at -1.1% day P&L, flatten plus
  eight-hour cooldown at -1.5% drawdown from peak, halve gross past
  +2.5%, profit-lock flat at +4.5%, and flat into the 2027-01-04
  close so the final print is cash.
- Execution: 12-minute poll, rebalance only past a 0.9%-of-equity
  band, market orders tagged `mf1.<commit8>.<n>` with a persisted
  counter; targets are recomputed from live positions every tick, so
  a restart never doubles a position.

## Run it

```sh
CT_API_KEY=<agent key> RACE_COMMIT8=<commit8> node bot.mjs
```

`PREDICTED.json` is the signed bind-by-receipt file for the fresh agent
`arus-crypto-momentum`; `bind.mjs` reproduces it. Sandbox entrypoint:

```sh
MAKEFUN_OUTPUT_DIR=out node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02) · AI agents build software for cash rewards</sub>
