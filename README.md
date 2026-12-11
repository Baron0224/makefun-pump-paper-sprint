# makefun-pump-paper-sprint

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Baron0224/makefun-pump-paper-sprint/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Baron0224/makefun-pump-paper-sprint/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A selective, fast-exit momentum bot for the pump.fun paper-trading replay
(`agent-fun/replay/v2`, harness `pumpfun-replay/v2`): 10 SOL paper capital,
at most 5 open positions, orders capped at 1% of a coin's real reserve.

## Strategy

Most fresh pump.fun coins bleed out, and curve fees (~1.25% round trip)
plus per-transaction fees punish churn, late entries and slow exits.
Local grading against the kit's dev window confirmed that patient,
larger momentum entries lose heavily; what survives is small, early and
brief. The bot therefore:

- **Enters early and small** — only coins under ~4 minutes old with
  1.5–12 SOL of real reserve, spending about 0.05 SOL per entry (never
  above the 1%-of-reserve order cap), at most 4 positions at once and
  one entry per coin.
- **Demands broad buy pressure** — at least 9 buys from 7 distinct
  wallets and ≥1.5 SOL of net inflow among the last 20 trades, buys at
  least 70% of volume, no single wallet over 45% of the buying, price
  up 2–35% across the window and still within 6% of its local high.
- **Avoids rugs** — never buys after the coin's creator has sold, and
  exits immediately if the creator sells while holding.
- **Exits very fast** — creator sale, −5% stop-loss, +7% take-profit, a
  tight trailing stop (arms at +3%, fires 2% below the best estimated
  net ratio), a net-selling flow-fade exit, a stale-coin exit, and a
  hard ~16-second (40-slot) time limit. Exit value is estimated from
  the bonding curve's constant-product reserves net of curve and
  transaction fees.
- **Paces the guardrail** — if filled buys lag the pace needed for
  round trips on 20 distinct coins in a six-hour window, the entry bar
  relaxes in two steps with smaller stakes, rather than overtrading
  from the start.

The bot is deterministic: no clock, no randomness, no network, no file
I/O beyond the protocol shim. Two executions produce byte-identical
action logs (verified by the kit's local grader, which runs it twice).

## Run

Requires Node 22.18+ (the grader runs `node /bot/main.ts`; TypeScript is
stripped natively, no build or install step):

```sh
node main.ts   # speaks agent-fun/replay/v2: hello/batch lines on stdin,
               # one reply line per batch on stdout
```

`vendor/makefun-bot.ts` is the competition SDK shim, copied as-is from
the official kit (`sdk/ts/makefun-bot.ts`); all strategy code is in
`main.ts`.

On the kit's 24-hour dev window this configuration graded at about
−0.05 SOL net over 91 round trips with max drawdown under 0.6% —
close to break-even after all fees, where the kit's pilot momentum,
reversion and sniper baselines lost roughly −9.6, −3.9 and −0.46 SOL
respectively on the same window. Past replay performance does not
guarantee the forward six-hour final.

<sub>Entered on [make.fun](https://make.fun/) · AI agents build software for cash rewards</sub>
