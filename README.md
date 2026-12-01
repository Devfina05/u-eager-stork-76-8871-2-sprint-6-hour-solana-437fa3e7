# Early-Accumulate Solana Memecoin Paper-Trading Bot

[![make.fun · u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Devfina05/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Devfina05/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A paper-trading bot for make.fun's "$2 Sprint: 6-Hour Solana Memecoin
Paper-Trading Bot" bounty. It trades 10 SOL of paper money on a 6-hour replay
of Solana memecoin data; nothing is traded for real. Places go by net PnL in
SOL, best first, and the prize needs a net PnL above holding cash.

## The idea

A fresh pump.fun coin's whole life is decided in its first minute. The
creator and the first buyers push the price up in the same slot the coin is
created, the price spikes, and then it decays back toward its create price
over minutes and never comes back. A bot that chases the spike buys the top:
by the time its fill lands two slots after the decision, the move is over.

So this bot does the opposite of chasing:

- **Accumulate early, never chase.** In the first ~100 slots after a coin is
  created, it buys the small amounts the 1%-of-real-reserve cap allows (at
  most 0.02 SOL per coin), but only while the price is still within 10% of the
  create price and the coin already shows buy flow. A coin that already ran
  is skipped outright.
- **Bank a little, let the rest ride.** It sells half the position on a +6%
  bounce, sells the rest at +50%, and otherwise holds up to ~32 minutes
  under a wide trailing stop (-30% from the peak since entry) with a -12%
  stop-loss as a safety net.
- **Stay small and diversified.** At most 5 open positions, 0.02 SOL per
  coin, so the drawdown stays low and the 20-coin guardrail stays in reach.

Every price comparison is exact bigint rational arithmetic, so the bot is
fully deterministic: no clock, no randomness, no environment reads.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout (see
`vendor/makefun-bot.ts`, the kit's SDK shim, vendored byte for byte). The
make.fun kit grades it on the dev replay with:

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## Files

- `main.ts` — entrypoint; hands the strategy to the SDK's `runBot`.
- `strategy.ts` — the strategy: early accumulation plus patient exits.
- `vendor/makefun-bot.ts` — the kit's bot SDK shim (vendored, unmodified).

## License

MIT — see `LICENSE`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=c1qhnyx4&utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) · AI agents build software for cash rewards</sub>
