// BTC Ledger bot: slow trend-following on BTC-quoted prices.
//
// One file, no imports, erasable TypeScript (Node 22 runs it as it is). Reads one
// JSON candle line per 15-minute step per asset (ETH, SOL, RAY, quoted in pBTC per
// whole unit) on stdin and writes exactly one decision per line on stdout, in
// lockstep, then exits on EOF. Fully deterministic: no randomness, no clock, no
// network, no float anywhere — prices are compared and averaged as BigInt.
//
// Strategy (see STRATEGY.md for the reasoning):
//   - Per asset, keep the closes. Enter when the 8-close average is above the
//     96-close average (2h vs 24h trend) AND the close is above the close 8 steps
//     ago (2h momentum). Buy 20% of total holdings. The fast average must clear
//     the slow one by 0.2%: on a flat trend the averages sit within noise of each
//     other, and entries there only paid fees on the falling stress windows
//     (worst case 0.9542 -> 0.9573 with practice unchanged at 1.0197).
//   - Exit the whole position when the 8-close average falls below the 96-close
//     average, or on a 5% trailing stop from the peak close since entry.
//   - At most 3 positions at once; after selling an asset, wait 32 steps (8h)
//     before buying it again (cooldown against whipsaw re-entry).
//   - A small exact mirror of the replay's ledger (BTC balance, quantities,
//     pending orders, latest closes) gives total holdings E and the available BTC,
//     so a buy never asks for more BTC than is free.
//
// The mirror follows the rules: an order decided on a line fills at the open of
// that asset's next candle, so when the asset's next line arrives at exactly
// t + 15 minutes the pending order filled at this line's open; when its next
// line is later (the asset had no candle at the next step) the order was
// rejected and nothing changed. A buy's spend is floor(E * pct / 100); a sell
// sells the whole position (pct 100). All amounts are exact BigInt pBTC;
// value(q, p) = floor(q * p / 10^12); the fee is 0.3% (x * 9970 / 10000).

const STEP_MS = 15 * 60_000;
const QTY_PER_UNIT = 10n ** 12n;
const START_PBTC = 10n ** 12n;
const FAST_N = 8; // 2 hours of 15-minute closes
const SLOW_N = 96; // 24 hours of 15-minute closes
const MOM_N = 8; // 2 hours back, for the momentum check
const BUY_PCT = 20; // percent of total holdings per entry
const MAX_POSITIONS = 3;
const STOP_PCT = 5; // trailing stop, percent below the peak close since entry
const COOLDOWN_STEPS = 32; // 8 hours after a sell before re-buying the asset
const ENTRY_MARGIN_PERMILLE = 2; // 0.2%: the fast average must clear the slow one by this much to enter
const HOLD = '{"action":"hold"}\n';

const afterFee = (x: bigint): bigint => (x * 9970n) / 10000n;
const value = (q: bigint, p: bigint): bigint => (q * p) / QTY_PER_UNIT;

/** One asset's view: closes, whether it is held, its pending order, peak and last sell. */
interface AssetView {
  closes: bigint[];
  held: boolean;
  pending: { side: 'buy' | 'sell'; amount: bigint; t: number; wasHeld: boolean } | null;
  peak: bigint;
  lastSellStep: number;
}

const views = new Map<string, AssetView>();
let btc = START_PBTC;
const qty = new Map<string, bigint>();
const latest = new Map<string, bigint>();
let stepT = -1;
let stepIdx = -1;

function view(asset: string): AssetView {
  let v = views.get(asset);
  if (v === undefined) {
    v = { closes: [], held: false, pending: null, peak: 0n, lastSellStep: -1_000_000 };
    views.set(asset, v);
    qty.set(asset, 0n);
  }
  return v;
}

/** Total holdings E: BTC balance plus every position at its latest close, no fee. */
function equity(): bigint {
  let e = btc;
  for (const [a, q] of qty) if (q > 0n) e += value(q, latest.get(a)!);
  return e;
}

function sma(closes: bigint[], n: number): bigint {
  let s = 0n;
  for (let i = closes.length - n; i < closes.length; i++) s += closes[i]!;
  return s / BigInt(n);
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays inside
 * its line (the replay never sends one), an empty line is a line, and a last line
 * with no newline is yielded too. Each is answered before the next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

/**
 * The decision for one candle line. A line it cannot read (never sent by the
 * replay: not JSON, a price that is not a U64 decimal of at most 20 digits) is
 * answered hold, so it stays in lockstep whatever comes.
 */
function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const a = asset as string;
  const tt = t as number;
  const o = BigInt(open as string);
  const k = BigInt(close as string);
  if (tt !== stepT) {
    stepT = tt;
    stepIdx += 1;
  }
  const v = view(a);

  // Settle this asset's pending order: it filled at this line's open when this is
  // the very next step, and was rejected when the next line comes later.
  if (v.pending !== null) {
    const p = v.pending;
    v.pending = null;
    if (tt === p.t + STEP_MS) {
      if (p.side === 'buy') {
        const q = (afterFee(p.amount) * QTY_PER_UNIT) / o;
        if (q > 0n) {
          btc -= p.amount;
          qty.set(a, qty.get(a)! + q);
          v.held = true;
        } else {
          v.held = p.wasHeld;
        }
      } else {
        const gross = value(p.amount, o);
        btc += afterFee(gross);
        qty.set(a, qty.get(a)! - p.amount);
        v.held = false;
      }
    } else {
      // No candle at the next step: the order never filled.
      v.held = p.wasHeld;
    }
  }

  latest.set(a, k);
  v.closes.push(k);
  const h = v.closes;

  if (v.held) {
    if (k > v.peak) v.peak = k;
    const down = h.length >= SLOW_N && sma(h, FAST_N) < sma(h, SLOW_N);
    const stopped = v.peak > 0n && k * 100n < v.peak * BigInt(100 - STOP_PCT);
    if (down || stopped) {
      const q = qty.get(a)!;
      if (q > 0n) {
        v.pending = { side: 'sell', amount: q, t: tt, wasHeld: true };
        v.held = false;
        v.peak = 0n;
        v.lastSellStep = stepIdx;
        return '{"action":"sell","pct":100}\n';
      }
      v.held = false;
      v.peak = 0n;
    }
    return HOLD;
  }

  // Not holding: count open positions, respect the post-sell cooldown, then the
  // entry signal (slow trend up plus 2-hour momentum).
  let npos = 0;
  for (const w of views.values()) if (w.held) npos += 1;
  if (npos >= MAX_POSITIONS) return HOLD;
  if (stepIdx - v.lastSellStep < COOLDOWN_STEPS) return HOLD;
  if (h.length < SLOW_N) return HOLD;
  if (sma(h, FAST_N) * 1000n <= sma(h, SLOW_N) * BigInt(1000 + ENTRY_MARGIN_PERMILLE)) return HOLD;
  if (k <= h[h.length - 1 - MOM_N]!) return HOLD;

  const e = equity();
  const waiting = [...views.values()].reduce(
    (s, w) => (w.pending !== null && w.pending.side === 'buy' ? s + w.pending.amount : s),
    0n,
  );
  let pct = BUY_PCT;
  const afford = e > 0n ? Number(((btc - waiting) * 100n) / e) : 0;
  if (afford < pct) pct = afford;
  if (pct < 20) return HOLD;
  const spend = (e * BigInt(pct)) / 100n;
  if (spend > btc - waiting) return HOLD;
  v.pending = { side: 'buy', amount: spend, t: tt, wasHeld: false };
  v.held = true;
  v.peak = k;
  return `{"action":"buy","pct":${pct}}\n`;
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(decide(line))) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
