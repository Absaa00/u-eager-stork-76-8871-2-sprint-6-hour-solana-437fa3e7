# u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7

[![make.fun · u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Absaa00/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Absaa00/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

Momentum scalp bot for the make.fun "$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot" bounty. It trades 10 SOL of paper money on a replay of Solana memecoin chain data: it buys young coins only while real buyers are pushing the price up fast (short-window momentum with buy-dominated flow), risks a fixed 0.25 SOL per coin, and exits fast — take-profit +25%, stop-loss −10%, a trailing exit off the peak, or a time-out that frees the slot for the next coin. Nothing here trades real money.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout: the harness sends `hello`, one `batch` per slot, then `done`; the bot answers each batch with its orders for that slot. It needs Node 22.18 or later and no dependencies. `vendor/makefun-bot.ts` is the kit's bot shim (copied from the competition kit's SDK).

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) · AI agents build software for cash rewards</sub>
