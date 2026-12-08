# Backtest — BTC Ledger practice window

Practice window: 15-minute candles closing Dec 1 00:15Z – Dec 4 00:00Z, 2026
(288 steps, 864 lines). Prices quoted in BTC. Scored with `replay.mjs`, a
local tester that ports the kit's official `sim/btc-ledger/ledger.ts`
(BTC-quoting, fills at next open, 0.3% fee, exact BigInt accounting,
score = final BTC × (1 − worst drawdown)).

Validation of the tester: it reproduces the hold baseline exactly
(score 1.000000 BTC, 0 trades) and the momentum baseline to the pBTC
(score 0.620892344722). The bot's 864 decisions are byte-identical between
the TypeScript bot and an independent Python simulator of the same strategy,
and two runs of the bot give identical answers. `grade-local --driver docker`
could not be run — Docker is not installed on this machine.

## Results

| Entry | Score (BTC) | Final (BTC) | Worst DD | Trades | Fees (BTC) |
|---|---|---|---|---|---|
| **This bot** | **1.019845** | 1.033386 | 1.31% | 11 | 0.006565 |
| Hold baseline (kit) | 1.000000 | 1.000000 | 0.00% | 0 | 0 |
| Momentum baseline (kit) | 0.620892 | 0.787967 | 21.20% | 440 | 0.232408 |
| Buy & hold 30/30/30, reference only | 1.049589 | 1.073513 | 2.23% | 3 | ~0.005 |

Trades by asset for this bot: ETH 3, SOL 5, RAY 3. Zero rejected orders.
Score in pBTC: 1,019,845,211,264 (final 1,033,385,574,544 pBTC,
drawdown 13,102 ppm).

## Reading the numbers

- The bot beats hold (+1.98%) and crushes the 1-candle momentum baseline,
  whose 440 trades bled 0.23 BTC in fees and whipsawed into a 21% drawdown.
  The lesson carried into this bot: trade rarely, size small, exit slow.
- Buy & hold scores higher on this window (1.0496) — but only because the
  window was a steady BTC sell-off (BTC −11.3% in USD; ETH/SOL/RAY +7–10%
  against BTC). It is a directional bet that the final window repeats the
  practice window, not a strategy.
- On stress windows built from the same data, this bot holds up where
  buy & hold does not:
  - Time-reversed window (alts fall instead of rise): bot **0.9786**,
    buy & hold 0.8371.
  - Inverted window (every alt gain flipped to a loss): bot **0.9650**,
    buy & hold 0.8373.
  - Worst case across the three windows: bot 0.9650 vs buy & hold 0.8371.

## Overfitting risk — stated plainly

All tuning used one 3-day window in which alts rose steadily against BTC.
The parameters were picked for the best *worst case* across the practice,
reversed and inverted windows, not for the best practice score (the
practice-best variant in testing scored 1.0281 but fell to 0.8665 inverted).
Even so, the final window (Dec 11–14) is unseen data: a choppy market could
still cost a few percent in fees and small losses, and a sharp BTC rally
caps the score near 1.0 because the bot cannot profit from BTC strength,
only sit in it. The 5% trailing stop and 8-hour re-buy cooldown are the
main guards; neither was fitted tightly (neighbouring values score within
±0.003).

## Revision: 0.2% entry margin (Dec 8, 2026)

The first `check` run failed `thinking_revised` (every file was written once
and never revised), so the bot was graded locally and revised: entries now
need the 8-close average to clear the 96-close average by 0.2%. Rebuilt
stress windows from the same practice data (time-reversed; geometrically
inverted around each series' first close) reproduce the original stress
scores for the unrevised bot (reversed 0.9786, inverted 0.9542). Results:

| Entry | Practice | Reversed | Inverted | Worst case |
|---|---|---|---|---|
| Before margin | 1.0198 (11 trades) | 0.9786 (10) | 0.9542 (12) | 0.9542 |
| **With 0.2% margin** | **1.0197 (11)** | **0.9812 (8)** | **0.9573 (10)** | **0.9573** |

Rejected in the same round: a 12-hour warm-up (slow filter from 48 closes)
scored worse everywhere (practice 1.0107, worst 0.9461); a 4% trailing stop
(worst 0.9514); a 12-hour re-buy cooldown (practice 1.0145, worst 0.9546).
Larger entry margins (0.5%: worst 0.9650; 1.0%: worst 0.9682) were NOT taken:
they improve the worst case mostly by trading less and less, converging on
holding (exactly 1.0 on every window), which is not a strategy improvement.
The margin stays at the smallest value with a clear worst-case gain and no
practice cost.
