# Second-Wind Surfer

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/hitomiinaraa/pump-paper-9d39e815/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/hitomiinaraa/pump-paper-9d39e815/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for make.fun's pump.fun replay template.
Paper money only; no real funds are traded.

## Strategy

Most fresh bonding curves die quietly. A few catch a second wind: many
distinct buyers arrive, buy volume dominates the recent tape, and the real
SOL reserve climbs while price holds near its high. Second-Wind Surfer waits
for that pattern instead of sniping launches:

- **Entry filters.** A coin must be young (under 20 minutes), hold a real
  reserve between 2.5 and 42 SOL, show at least 16 trades from 18 distinct
  buyers, have buys making up at least 74% of the last 45 seconds of volume
  with at least 1 SOL of net inflow, and be near its price and reserve highs.
  A coin whose creator has sold is never bought.
- **Scale-in sizing.** The per-order cap is 1% of the reserve, so the bot
  adds capped chunks over successive batches toward a modest target that
  grows with reserve depth and signal score, stopping if price runs more
  than 15% past the first decision. Buy slippage is tight (200 bps): a
  rejected order costs nothing, chasing a spike costs plenty.
- **Exits.** Winners run behind a wide trailing stop. Positions are cut when
  the creator sells, price falls 45% from average cost, the reserve bleeds
  17% from its peak, or the trade stalls. At most five positions are open,
  a coin can be re-entered once after a cooldown, and size shrinks if
  equity approaches the drawdown guardrail.
- **Pace guard.** If too few distinct coins have traded for the time
  elapsed, the entry filters loosen in two steps so the 20-coin round-trip
  guardrail stays reachable in a quiet window.

Everything is decided from event timestamps and slot numbers: no clock, no
randomness, no network, so two runs of the same tape agree byte for byte.

## Run / grade

The entrypoint is `main.ts` (Node 22.18+, TypeScript run as-is), speaking
the `agent-fun/replay/v2` line protocol on stdin/stdout through the vendored
shim in `vendor/makefun-bot.ts`. With the competition kit unpacked:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process --worktree
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process --worktree --stress 20
```

Entered on [make.fun](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
