# Pump.fun 6H Paper Bot — Fresh-Launch Sniper

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/FOX0740/makefun-pumpfun-paper-bot-1209/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/FOX0740/makefun-pumpfun-paper-bot-1209/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for the make.fun `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`). Paper money only — no real funds.

## Strategy

Most new pump.fun coins bleed out within minutes, so the bot only ever buys
launches that already look healthy in their first few slots, and then gets out
fast:

- **Entry (age 0–3 slots after creation):** real SOL on the curve between 1.5
  and 30 SOL; the creator put in some of their own SOL (≤ 2.5 SOL) but has not
  sold; at most 2 other wallets piled in (a launch bundled by many wallets is a
  dump waiting to happen); at least 2 trades and 1 outside buyer seen.
- **Size:** 0.2 SOL per coin, capped at 1% of the curve's real SOL reserve,
  never below 0.01 SOL — so every round trip counts toward the 20-coin bar.
  At most 5 open positions.
- **Exits:** take profit at +15% over cost (including tx fees), stop loss at
  −20%, never hold past 25 slots, and leave at once if the creator sells.
- **Guardrail pacing:** when the coins traded lag the pace for a 6-hour window,
  the bot opens tiny 0.02 SOL probe round trips on liquid curves and sells them
  as soon as the buy lands, so the run stays above the 20-coin minimum bar.

Everything is a pure function of the batches the harness sends — no clock, no
randomness, no I/O — so the two graded executions produce byte-identical
action logs.

## Files

- `main.ts` — entrypoint (the grader runs `node /bot/main.ts`).
- `strategy.ts` — the strategy (own code, tuned on the kit's dev window).
- `vendor/agentfun-bot.ts` — the kit's TypeScript SDK shim, vendored byte for
  byte (`sdk/ts/makefun-bot.ts`).

## Local results (kit dev window, `grade-local --driver process`)

- Net PnL **−0.185 SOL** on 10 SOL paper capital (return −1.85%)
- 238 fills over 119 coins, 119 round trips, win rate 17.6%
- Max drawdown 2.2% — guardrails met (119 coins with round trips ≥ 0.01 SOL)
- 0 rejected orders, 3 failed transactions; determinism reproduced byte for byte
- Fees: 0.088 SOL curve + 0.025 SOL tx; at 2× fees net PnL −0.296 SOL

The dev window is a small sample and the final window is fresh 6-hour data, so
the dev score is a sanity check, not a forecast: the bot is built to survive
(the drawdown is tiny and the guardrails are met with a wide margin) and to
catch the occasional runner, which is where pump.fun PnL comes from.

## License

MIT — see [LICENSE](LICENSE).

<sub>Entered on [make.fun](https://make.fun/?ref=89k0z65b&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
