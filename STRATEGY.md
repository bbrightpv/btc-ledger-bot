# STRATEGY.md — BTC Ledger bot

## Idea in one paragraph

A slow, diversified trend-follower on BTC-quoted prices. Each of ETH, SOL and
RAY is traded only when its own trend against BTC is up; positions are small
(20% of total holdings each, at most three at once), exits are slow too, and a
trailing stop plus an 8-hour post-sell cooldown keep the bot from churning.
The practice window (Dec 1–4, 2026) was a steady BTC sell-off, so a
buy-and-hold of the three alts scored best there — this bot deliberately gives
up some of that to survive the opposite regime, a BTC rally, where
buy-and-hold loses ~16% of score.

## How it decides, per candle line

State kept per asset: the closes so far, whether a position is held, the
pending order, the peak close since entry, and the step of the last sell. A
small exact mirror of the replay's ledger (BTC balance, quantities, pending
orders, latest closes) gives total holdings E and the free BTC, so a buy never
asks for more BTC than is free. All prices are BigInt; no float is used.

**Entry** (asset not held, fewer than 3 positions open, no re-buy within 32
steps = 8h of a sell of this asset, at least 96 closes seen):

- 8-close average above the 96-close average (2h trend above the 24h trend),
  and clearing it by 0.2% (see the margin note below),
- close above the close 8 steps ago (2h momentum positive),
- then buy 20% of total holdings (capped at the free BTC; skipped if the
  affordable percent is below 20).

**Entry margin (added after the first local grading).** The fast average must
clear the slow one by 0.2% before an entry. On a flat trend the two averages
sit within noise of each other, and entries taken there only paid fees on the
falling stress windows. Tested on the practice window plus time-reversed and
inverted stress windows (see backtest.md): the margin lifts the worst case
from 0.9542 to 0.9573 while the practice score is unchanged (1.0198 to
1.0197), with fewer trades on the falling windows (10 to 8 reversed, 12 to 10
inverted). Larger margins keep lifting the worst case only by trading less
and less (at 1.0% the bot makes 2–5 trades and converges on holding, which
scores exactly 1.0 on every window), so the margin is kept small on purpose;
an earlier 12-hour warm-up idea was rejected because it scored worse on both
the practice window (1.0107) and the worst case (0.9461).

**Exit** (asset held): sell the whole position (100%) when either

- the 8-close average falls below the 96-close average (trend reversed), or
- the close falls more than 5% below the highest close since entry
  (trailing stop).

Otherwise hold. Orders decided on a line fill at that asset's next candle open
with the 0.3% fee; an order on the last step never fills.

## Why these parameters

Four numbers, all chosen for robustness rather than the best practice-window
fit (see backtest.md):

| Parameter | Value | Reason |
|---|---|---|
| Fast / slow average | 8 / 96 closes (2h / 24h) | Slow enough to ignore 15-minute noise (step volatility ~0.3–0.5%); fast enough to react within a day |
| Momentum lookback | 8 closes (2h) | Confirms the trend is still moving, not just above average |
| Entry margin | 0.2% (fast must clear slow by this much) | Filters flat-trend entries that only paid fees on falling windows; worst case 0.9542 to 0.9573, practice unchanged |
| Buy size | 20% of holdings | Small enough that three positions leave 40% in BTC; a single bad asset cannot sink the run |
| Max positions | 3 | Diversified across the whole universe |
| Trailing stop | 5% | Wider than the assets' 15-minute noise, tighter than their multi-day drawdowns |
| Re-buy cooldown | 32 steps (8h) | Stops whipsaw re-entry right after an exit; worth ~+0.002 practice score and ~+0.008 worst-case score in testing |

## What it does not do

- No shorting (the protocol has none) and no leverage.
- No look-ahead: every decision uses only closes up to and including the
  current line.
- No fitting to the practice window's direction: the same rules are symmetric
  — in a falling market they keep the bot mostly in BTC.
- No randomness, clock, network or external state: the same candles always
  give the same decisions (verified: two runs, byte-identical answers).

## Known limits

- Entries only start after 96 closes (24h), so the first day of a trend is
  missed. That is the price of the slow filter.
- If an asset has no candle at a step, its pending order is rejected by the
  replay; the bot's mirror reverts its held flag on the asset's next line.
- In a long, steady rally of BTC against all three assets the bot sits mostly
  in BTC and scores near 1.0 (small fee/loss drag from the few trades it does
  take); it cannot profit from a BTC rally, only avoid losing to it.
