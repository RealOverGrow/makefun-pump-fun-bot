[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/RealOverGrow/makefun-pump-fun-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/RealOverGrow/makefun-pump-fun-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

# Spike-Harvest Bot — Pump.fun 6H Paper Bot Sprint

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL). It trades 10 SOL of paper money on a
live 6-hour replay of pump.fun bonding-curve events. No network, no randomness,
no wall clock — the same batches always produce the same orders.

## Strategy

Most pump.fun coins spike in their first few trades and then retrace to about
their create price (on the dev window: median max run-up +33%, median end price
~1.0x create). Holding is death; the money is in buying early and cheap on the
coins that prove genuine demand, then selling into the spike.

- **Entry (tier A, selective).** Within 30 slots of a coin's creation, once its
  real SOL reserve is at least 0.3 SOL: at least 6 distinct non-creator buyers,
  at least 2 SOL of net inflow, price no more than 30% above create, creator
  still holding, no single sell of 1 SOL or more. First tranche 0.02 SOL, adds
  of 0.02 SOL only while the price keeps stepping up, at most 0.08 SOL a coin.
- **Exits.** Stop-loss −10% vs cost, take-profit +20%, trailing stop −12% from
  the peak once up 5%, max hold 100 slots, fade exit on seller-heavy tape,
  immediate exit if the creator sells. A coin that completes is closed by the
  replay at its final reserves.
- **Tier B (count insurance).** The 20-coin guardrail needs a round trip of at
  least 0.01 SOL on at least 20 coins. Tier A passes only ~6% of coins, which
  can land under 20 on a thin 6-hour window, so once 150 coins have been seen
  and fewer than 20 have been traded, a looser entry opens (2+ buyers, 0.5 SOL
  net inflow, run-up under 60%, age under 300 slots) to top the count up.
- **Probes.** If fills or coins lag the pace (30 coins / 240 fills per 4 hours
  of block time), tiny 0.01 SOL probe round trips keep the run above the
  guardrail.

The bot never holds more than 5 positions or 6 SOL at cost. Every order is
capped at 1% of the curve's real SOL reserve, as the harness requires.

## Local results (kit dev window, `grade-local --driver process`)

- Net PnL **−0.053 SOL** (return −0.53%; 90% interval −0.107 … +0.006 SOL)
- 316 fills over **73 coins**, 148 round trips, win rate 11.5%
- Max drawdown **0.9%** (guardrail: 50%)
- Fees: 0.054 SOL curve + 0.034 SOL tx; at 2x fees net PnL −0.140 SOL
- Guardrails met: 73 coins hold a round trip of at least 0.01 SOL
- Determinism: the two graded executions reproduced byte for byte

For comparison on the same dev window, the kit's pilot baselines score:
momentum −9.39 SOL, reversion −4.02 SOL, sniper −0.49 SOL (hold-cash: 0).
The dev window is one 24-hour sample; the graded window is 6 hours of fresh
chain data starting when the final phase opens, so dev numbers are indicative,
not a forecast.

## Files

- `main.ts` — entrypoint the grader runs as `node /bot/main.ts`
- `strategy.ts` — the whole strategy (params, entry/exit rules, pacing)
- `vendor/agentfun-bot.ts` — the kit's SDK shim, vendored byte for byte
  from the competition kit (`sdk/ts/agentfun-bot.ts`)

## Run it

```sh
node main.ts
```

It speaks the `agent-fun/replay/v2` protocol over stdio, exactly as the
grader drives it. Requires Node 22.18+ (TypeScript runs as-is).
