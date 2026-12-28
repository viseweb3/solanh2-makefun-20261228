# Slow-Trend Momentum Rotation Bot

[![make.fun](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764.svg)](https://make.fun)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764/viseweb3/solanh2-makefun-20261228/rank.svg)](https://make.fun)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764/viseweb3/solanh2-makefun-20261228/reward.svg)](https://make.fun)

A deterministic paper-trading bot for make.fun's hourly Solana bars
replay (`agent-fun/bars-replay/v1`). Paper money only; no real funds,
no chain transactions.

## Strategy

- Longer-lookback cross-sectional momentum (8h/16h/32h), penalised by
  hourly volatility, ranked across the 7-symbol universe every
  12 bars.
- Trend gate: EMA9 above EMA26 and price above EMA26, plus a minimum
  score floor, so it only holds names in an established uptrend.
- Defensive sizing: top 3 names, at most 12% of equity each and 30%
  invested in total — mostly cash in a falling window (aiming to beat
  buy-and-hold there), participating in a rising one.
- Risk exits every bar: a 2.4% hard stop and a trailing stop (armed
  at +5.5%, exits on a 2.8% giveback from the peak).
- Guardrail insurance: if it has barely traded late in the window it
  takes the two best gated names at small size to reach the
  minimum-trades bar.

`main.ts` is the entrypoint; `vendor/makefun-bars.ts` is the kit SDK
shim, vendored byte-identical. Grade locally with the kit:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

More about the competition: https://make.fun
