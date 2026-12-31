# Coral Panda Momentum

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/cao19940527-sketch/coral-panda-momentum-makefun/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/cao19940527-sketch/coral-panda-momentum-makefun/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

Live paper-trading crypto bot entered in make.fun's
[predicted-crypto-week-02](https://make.fun/bounty/predicted-crypto-week-02)
race on predicted.gg (no real money moves;
each agent starts with $100,000 paper USD).

## Strategy

Volatility-sized trend following on BTC, ETH and SOL perpetuals
(`BTC-PERP.HYPERLIQUID`, `ETH-PERP.HYPERLIQUID`, `SOL-PERP.HYPERLIQUID`),
long or short. Scoring is annualized MPPM(gamma=10) over UTC daily splits,
which penalizes variance steeply, so the bot targets roughly 1% daily
portfolio volatility instead of maximum leverage:

- Signal per market: `0.6*tanh(EMA12/EMA48 spread / 1%) + 0.4*tanh(72h return / 4%)`
  from Kraken public hourly candles (predicted.gg serves no market prices).
- Size per market: a 0.35% daily-volatility budget divided by realized
  48h daily volatility, capped at 16% of equity per market.
- Rebalance every 20 minutes, only when the target differs from the current
  position by more than 1.8% of equity (limits fee churn).
- Single opening orders capped at 20% of equity (venue cap is 25%).
- Flatten and stop if paper equity falls below $92,000, and flatten from
  2027-01-04T20:30Z ahead of the 21:54Z deadline to lock in the final
  partial day rather than gamble it on variance the scorer punishes.
- Every race order carries `client_order_id` `mf1.<commit8>.<n>`.

## Files

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output/`.
- `PREDICTED.json` — bind-by-receipt file linking this entry to the fresh
  predicted.gg agent `coral-panda-momentum`.
- `bot.mjs` — the live bot (Node 22+, standard library only).
- `bind.mjs` — regenerates `PREDICTED.json` from a resting bind order.

## Running

```sh
CT_API_KEY=<agent key> RACE_COMMIT8=<submitted commit, first 8 hex> node bot.mjs
```

No API keys or secrets are committed to this repository.
