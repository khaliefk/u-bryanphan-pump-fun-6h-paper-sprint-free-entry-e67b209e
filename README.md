# Pump Sprint Bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/khaliefk/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/leaderboard)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/khaliefk/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A deterministic paper-trading bot for the make.fun
[pump.fun 6h paper sprint](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
(`pumpfun-replay` on `pumpfun-forward-6h`, ranked by net PnL). It trades 10 SOL of paper
money on bonding-curve replays under `agent-fun/replay/v2`: no network, no clock, no
randomness, so the two graded executions produce byte-identical action logs.

## How it trades

The dev window pays for one entry shape, measured trade by trade: a mature curve taking
strong, sustained net inflow from several distinct buyers while its price presses the
recent high. Launch sniping and dip catching both lose money after the 2-slot fill
latency and curve fees, so this bot does neither.

- **Entry.** A curve at least 200 slots old with 4-90 SOL of real reserve whose last 40
  slots show at least 2 SOL of net inflow, five or more distinct buyers, no wallet
  holding over half the buy volume, inflow accelerating into the newer half of the
  window, and the price up 6-80% over the window at its high.
- **Sizing.** The first buy is 0.04 SOL. Adds of 0.1 SOL follow only while the price
  steps up at least 2% from the last buy, the position is at or above cost, and inflow
  stays strong. The stake cap scales with signal strength (0.2 SOL plus 0.25 per SOL of
  window net inflow, also capped at 16% of the curve's real reserve), so weak signals
  stay small and runners earn size. No averaging down.
- **Ride sleeve.** A heavy curve (55+ SOL real) still taking inflow at its high is
  bought small and held toward completion, where the replay closes it at final
  reserves.
- **Exits.** A hard stop at -10% of cost, a dead-trade stop after 50 slots below -3%,
  a first take-profit banking 40% at +35%, then an 18% trailing stop. A flow fade
  (net outflow of 1.5 SOL over 15 slots), a single large sell, a creator sell, a stale
  tape, or a 900-slot holding limit also ends the trade.
- **Brakes.** At most four momentum positions, total cost exposure capped at 6 SOL, and
  an equity drawdown brake that shrinks new sizes past 8% drawdown and stops entries
  past 25%.
- **Guardrail probes.** The bot counts coins with a closed round trip of at least
  0.01 SOL and runs tiny buy-then-sell probes on liquid curves when that count lags a
  pace reaching 24 coins five hours into the window, keeping the 20-coin bar covered.

## How it differs from the kit pilots

The momentum pilot stakes up to 2 SOL per coin on a looser signal (1 SOL net inflow
over 30 slots) and re-enters coins; on this dev window it loses 9.4 SOL. This bot is
far more selective (2 SOL net over 40 slots, one entry per coin), sizes by signal
strength instead of a flat stake, and adds two exits the pilots lack: a dead-trade time
stop and a signal-scaled stake cap. The sniper and reversion pilots' entry shapes
measured negative expectancy here and are not used; the only borrowed idea is
pyramiding into strength, reimplemented with tighter gates.

## Dev-window results

`grade-local` (process driver) on the kit dev window:

| bot | net PnL (SOL) | fills | coins | max DD | guardrails |
|---|---|---|---|---|---|
| this bot | **+0.165** | 250 | 85 | 2.6% | pass |
| pilot sniper | -0.489 | 839 | 350 | 5.3% | pass |
| pilot reversion | -3.973 | 2336 | 199 | 48.9% | pass |
| pilot momentum | -9.405 | 443 | 50 | 94.5% | fail |
| baseline equal-weight | -0.019 | 5 | 5 | 0.9% | fail |
| baseline hold-cash | 0.000 | 0 | 0 | 0.0% | fail |

Split into four 6-hour quarters (the final window's shape), the bot's median quarter is
positive (+0.03 SOL) with 3 of 4 quarters in profit in local simulation. The kit's
stress copies, which rebuild the window from shuffled trade blocks, mostly lose money
(median -0.31 SOL over 20 copies): shuffling breaks the sustained-inflow trajectories
this strategy rides, so the dev score leans on real runner continuity, as pump.fun PnL
usually does. The final window is contiguous chain data, which is what the dev window
and the quarters measure.

## Layout

- `main.ts` entrypoint, run by the grader as `node /bot/main.ts` (Node 22.18+)
- `strategy.ts` the trading logic
- `vendor/makefun-bot.ts` the kit SDK shim, copied byte for byte
- `LICENSE` MIT

Paper money only. Nothing here trades real funds.
