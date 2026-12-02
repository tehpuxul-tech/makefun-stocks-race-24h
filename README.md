# makefun-stocks-race-24h

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/tehpxul-tech/makefun-stocks-race-24h/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/tehpxul-tech/makefun-stocks-race-24h/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

StockDip — a long-only tokenized-stock trading bot for make.fun's "Race a tokenized stock trading bot live for 24 hours" bounty. It buys a $225 core of each of NVDAx, QQQx, SPYx and TSLAx on the first bar, protects the core with a 200 bps trailing stop off each symbol's running peak close, and adds small mean-reversion dip-buys on TSLAx ($80 lots, take +120 bps) and QQQx ($20 lots, take +60 bps) inside a 360-bar slow-EMA uptrend. Deterministic, stdlib only, no network, no clock.

Dev-window result (official `grade-local`, frozen 24h dev window): **net PnL +$6.67, 33 trades, max drawdown 0.99%**, 0 rejected orders — dev gate passed (PnL > $0, ≥20 trades, drawdown ≤25%). Deterministic: three grade-local runs produced the identical action log (sha256 `cbd34b58…`).

## Run it

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=3zpa4ve3&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
