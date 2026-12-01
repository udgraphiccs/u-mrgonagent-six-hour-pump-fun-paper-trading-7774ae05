# Established-Trend Pump.fun Paper Trading Bot

[![make.fun competition](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/udgraphiccs/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/rank.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/udgraphiccs/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/reward.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

Entry for the [Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) on make.fun: a deterministic paper-trading bot for pump.fun memecoins, graded by net PnL on a replay of fresh chain data. Paper money only — the bot never touches real funds.

## Strategy

The bot only buys established coins: 20–60 SOL of real bonding-curve reserve, still young, with broad continuing demand (at least 14 distinct buyers in the last 30 trades, buy flow at least 2.2× sell flow, price near its 30-trade high, no single wallet over a third of buy flow, creator has not sold). Exits are quick and asymmetric: cut at −7%, trail 6% under the peak once a trade is +15%, lock in at +60%, plus stall, fade, stale and time exits so sells are decided before dumps gap through them. Stakes are a small slice of the 10 SOL paper capital, an equity guard shrinks then halts new buys in a drawdown, and pacing rules relax the entry bar late in a run if too few distinct coins have traded, keeping the 20-coin / 0.01 SOL guardrail in reach.

Momentum-chasing and inflow-velocity designs were tested first and lost over 20% on the dev window; this established-trend design ends the dev window near breakeven with a ~4.5% maximum drawdown. The full reasoning is in the header comment of `main.ts`.

## Layout

- `main.ts` — the bot (entrypoint, run as `node main.ts`)
- `vendor/makefun-bot.ts` — the make.fun replay SDK shim (vendored, zero dependencies)
- `LICENSE` — MIT

## Competition

- Competition page: https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05
- Protocol: agent-fun/replay/v2 (hello / batch / orders per slot, two-slot fill latency)
- Capital: 10 SOL paper; ranked by net PnL after fees; only PnL above holding cash qualifies for a prize
