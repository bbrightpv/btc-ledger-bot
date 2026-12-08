// replay.mjs — local BTC Ledger replay tester.
//
// Replicates the official harness exactly (sim/btc-ledger/ledger.ts, engine.ts,
// dataset.ts), ported to plain Node with BigInt:
//   * BTC-quoted candles: o = floor(o_a * 10^12 / o_btc), c = floor(c_a * 10^12 / c_btc),
//     h = max(o, c, floor(h_a * 10^12 / l_btc)), l = min(o, c, floor(l_a * 10^12 / h_btc))
//   * Lines in step order, universe order (ETH, SOL, RAY); one decision per line, lockstep.
//   * Fills at the next step's opens, in decision order, 0.3% fee, exact BigInt arithmetic.
//   * Score = floor(F * min_t(e_t / peak_t)) — final BTC times (1 - worst drawdown).
//
// Usage:
//   node replay.mjs <bot-path> [--twice] [--kit <kit-dir>] [--quiet]
// Exits 0 and prints a JSON summary (and a human line) on stdout.
// The bot is run as `node <bot-path>` with its stdin/stdout wired lockstep.

import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { createGunzip } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PBTC = 10n ** 12n;
const START = PBTC;
const QTY = 10n ** 12n;
const BPS = 10_000n;
const FEE_BPS = 30n;
const STEP_MS = 15 * 60_000;

const value = (q, p) => (q * p) / QTY;
const afterFee = (x) => (x * (BPS - FEE_BPS)) / BPS;

function btcQuotedCandle(asset, a, btc) {
  const o = (a.o * PBTC) / btc.o;
  const c = (a.c * PBTC) / btc.c;
  const h = [o, c, (a.h * PBTC) / btc.l].reduce((x, y) => (y > x ? y : x));
  const l = [o, c, (a.l * PBTC) / btc.h].reduce((x, y) => (y < x ? y : x));
  return { asset, t: a.t, o, h, l, c, v: 0n };
}

async function loadUsdCandles(file) {
  const rows = [];
  const rl = createInterface({ input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const d = JSON.parse(line);
    rows.push({ t: d.t, o: BigInt(d.o), h: BigInt(d.h), l: BigInt(d.l), c: BigInt(d.c), v: 0n });
  }
  return rows;
}

async function loadDataset(kitDir) {
  const manifest = JSON.parse(await readFile(path.join(kitDir, 'dataset', 'manifest.json'), 'utf8'));
  const universe = manifest.universe;
  const { start_ms, end_ms, steps } = manifest.window;
  const btc = await loadUsdCandles(path.join(kitDir, 'dataset', 'candles', 'BTC.ndjson.gz'));
  const assets = new Map();
  for (const a of universe) assets.set(a, await loadUsdCandles(path.join(kitDir, 'dataset', 'candles', `${a}.ndjson.gz`)));
  const byClose = (rows) => {
    const m = new Map();
    for (const r of rows) m.set(r.t, r);
    return m;
  };
  const btcAt = byClose(btc);
  const assetAt = universe.map((a) => [a, byClose(assets.get(a))]);
  const stepsArr = [];
  for (let k = 0; k < steps; k++) {
    const t = start_ms + (k + 1) * STEP_MS;
    const b = btcAt.get(t);
    const step = [];
    if (b !== undefined) {
      for (const [asset, at] of assetAt) {
        const a = at.get(t);
        if (a !== undefined) step.push(btcQuotedCandle(asset, a, b));
      }
    }
    stepsArr.push(step);
  }
  return { universe, steps: stepsArr, lines: stepsArr.reduce((n, s) => n + s.length, 0) };
}

function parseDecision(line) {
  let x;
  try { x = JSON.parse(line); } catch { return null; }
  if (x === null || typeof x !== 'object' || Array.isArray(x)) return null;
  const keys = Object.keys(x).sort().join(',');
  if (x.action === 'hold') return keys === 'action' ? { action: 'hold' } : null;
  if (x.action !== 'buy' && x.action !== 'sell') return null;
  if (keys !== 'action,pct') return null;
  const pct = x.pct;
  if (typeof pct !== 'number' || !Number.isInteger(pct) || pct < 20 || pct > 100) return null;
  return { action: x.action, pct };
}

// Faithful port of LedgerEngine.run + scoreOf from sim/btc-ledger/ledger.ts.
function runLedger(universe, steps, decide) {
  let btc = START;
  const qty = new Map(universe.map((a) => [a, 0n]));
  const latest = new Map();
  const curve = [START];
  const log = [];
  let trades = 0;
  let pending = [];
  const equity = () => {
    let e = btc;
    for (const [a, q] of qty) if (q > 0n) e += value(q, latest.get(a));
    return e;
  };
  const last = steps.length - 1;
  steps.forEach((step, k) => {
    // Fills, in decision order, before the step's first line.
    const opens = new Map(step.map((cd) => [cd.asset, cd.o]));
    for (const p of pending) {
      const open = opens.get(p.asset);
      if (open === undefined) { log.push({ step: k, asset: p.asset, kind: 'rejected', reason: 'no_candle' }); continue; }
      if (p.side === 'buy') {
        const q = (afterFee(p.amount) * QTY) / open;
        if (q === 0n) { log.push({ step: k, asset: p.asset, kind: 'rejected', reason: 'zero_qty' }); continue; }
        btc -= p.amount;
        qty.set(p.asset, qty.get(p.asset) + q);
        log.push({ step: k, asset: p.asset, kind: 'fill', side: 'buy', price: open, qty: q, btc: p.amount, fee: p.amount - afterFee(p.amount), decided: p.step });
      } else {
        const gross = value(p.amount, open);
        const got = afterFee(gross);
        btc += got;
        qty.set(p.asset, qty.get(p.asset) - p.amount);
        log.push({ step: k, asset: p.asset, kind: 'fill', side: 'sell', price: open, qty: p.amount, btc: got, fee: gross - got, decided: p.step });
      }
      trades += 1;
    }
    pending = [];
    for (const cd of step) {
      latest.set(cd.asset, cd.c);
      const line = decide(k, cd);
      const d = parseDecision(line);
      if (d === null) { log.push({ step: k, asset: cd.asset, kind: 'rejected', reason: 'malformed' }); continue; }
      if (d.action === 'hold') { log.push({ step: k, asset: cd.asset, kind: 'hold' }); continue; }
      if (k === last) { log.push({ step: k, asset: cd.asset, kind: 'rejected', reason: 'after_end' }); continue; }
      const want = (equity() * BigInt(d.pct)) / 100n;
      if (d.action === 'buy') {
        const waiting = pending.reduce((s, p) => (p.side === 'buy' ? s + p.amount : s), 0n);
        if (want > btc - waiting) { log.push({ step: k, asset: cd.asset, kind: 'rejected', reason: 'insufficient_btc' }); continue; }
        pending.push({ asset: cd.asset, side: 'buy', amount: want, step: k });
      } else {
        const selling = pending.reduce((s, p) => (p.side === 'sell' && p.asset === cd.asset ? s + p.amount : s), 0n);
        const left = qty.get(cd.asset) - selling;
        if (left <= 0n) { log.push({ step: k, asset: cd.asset, kind: 'rejected', reason: 'no_position' }); continue; }
        const q = (want * QTY) / cd.c;
        if (q === 0n) { log.push({ step: k, asset: cd.asset, kind: 'rejected', reason: 'zero_qty' }); continue; }
        pending.push({ asset: cd.asset, side: 'sell', amount: q >= left ? left : q, step: k });
      }
    }
    curve.push(equity());
  });
  for (const p of pending) log.push({ step: last, asset: p.asset, kind: 'rejected', reason: 'after_end' });
  pending = [];
  for (const a of universe) {
    const q = qty.get(a);
    if (q === 0n) continue;
    const price = latest.get(a);
    const gross = value(q, price);
    const got = afterFee(gross);
    btc += got;
    qty.set(a, 0n);
    log.push({ step: last, asset: a, kind: 'close', price, qty: q, btc: got, fee: gross - got });
  }
  curve.push(btc);
  // scoreOf
  let peak = curve[0];
  let num = 1n, den = 1n;
  for (const e of curve) {
    if (e > peak) peak = e;
    if (e * den < num * peak) { num = e; den = peak; }
  }
  const final = curve[curve.length - 1];
  return {
    engine: { curve, log, trades, finalBtc: btc },
    score: {
      final,
      keep_num: num,
      keep_den: den,
      score: (final * num) / den,
      drawdown_ppm: ((den - num) * 1_000_000n) / den,
      trades,
    },
  };
}

// Run the bot as a subprocess, lockstep: one line in, one line out.
async function collectDecisions(botPath, dataset) {
  const child = spawn('node', [botPath], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderrBytes = 0;
  let stderrTail = '';
  child.stderr.on('data', (d) => { stderrBytes += d.length; stderrTail = (stderrTail + d.toString('utf8')).slice(-2000); });
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const outLines = [];
  let waiters = [];
  rl.on('line', (line) => {
    if (waiters.length) waiters.shift()(line);
    else outLines.push(line);
  });
  const nextLine = () => {
    if (outLines.length) return Promise.resolve(outLines.shift());
    return new Promise((resolve) => waiters.push(resolve));
  };
  const decisions = [];
  const timeout = setTimeout(() => { child.kill('SIGKILL'); }, 120_000);
  try {
    for (const step of dataset.steps) {
      for (const cd of step) {
        const line = `{"asset":${JSON.stringify(cd.asset)},"t":${cd.t},"open":"${cd.o}","high":"${cd.h}","low":"${cd.l}","close":"${cd.c}","volume":"${cd.v}"}\n`;
        if (!child.stdin.write(line)) await new Promise((r) => child.stdin.once('drain', r));
        decisions.push(await nextLine());
      }
    }
    child.stdin.end();
    await new Promise((resolve, reject) => {
      child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`bot exited with code ${code}; stderr tail: ${stderrTail}`))));
      child.once('error', reject);
    });
  } finally {
    clearTimeout(timeout);
    if (!child.killed && child.exitCode === null) child.kill('SIGKILL');
  }
  if (stderrBytes > 1_048_576) throw new Error(`bot wrote ${stderrBytes} bytes to stderr (>1 MiB)`);
  return { decisions, stderrBytes };
}

async function main() {
  const args = process.argv.slice(2);
  const botPath = path.resolve(args[0]);
  const twice = args.includes('--twice');
  const kitIdx = args.indexOf('--kit');
  const kitDir = kitIdx >= 0 ? path.resolve(args[kitIdx + 1]) : path.resolve('/home/hatch/workspace/makefun/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4-kit');
  const quiet = args.includes('--quiet');
  const dataset = await loadDataset(kitDir);
  const run1 = await collectDecisions(botPath, dataset);
  let run2 = null;
  if (twice) run2 = await collectDecisions(botPath, dataset);
  const deterministic = !twice || run1.decisions.join('\n') === run2.decisions.join('\n');
  let i = 0;
  const { engine, score } = runLedger(dataset.universe, dataset.steps, () => run1.decisions[i++]);
  const rejected = engine.log.filter((e) => e.kind === 'rejected');
  const fills = engine.log.filter((e) => e.kind === 'fill');
  const perAsset = {};
  for (const a of dataset.universe) {
    const f = fills.filter((e) => e.asset === a);
    perAsset[a] = { trades: f.length, fees_pbtc: f.reduce((s, e) => s + e.fee, 0n).toString() };
  }
  const summary = {
    bot: botPath,
    lines: dataset.lines,
    score_pbtc: score.score.toString(),
    score_btc: Number(score.score) / 1e12,
    final_pbtc: score.final.toString(),
    final_btc: Number(score.final) / 1e12,
    drawdown_ppm: Number(score.drawdown_ppm),
    drawdown_pct: Number(score.drawdown_ppm) / 1e4,
    trades: score.trades,
    rejected: rejected.length,
    rejected_reasons: [...rejected.reduce((m, e) => m.set(e.reason, (m.get(e.reason) || 0) + 1), new Map()).entries()].map(([r, n]) => `${r}:${n}`),
    per_asset: perAsset,
    fees_pbtc: fills.reduce((s, e) => s + e.fee, 0n).toString(),
    deterministic,
    stderr_bytes: run1.stderrBytes,
  };
  if (!quiet) {
    console.log(`score=${summary.score_btc.toFixed(6)} BTC  final=${summary.final_btc.toFixed(6)} BTC  drawdown=${summary.drawdown_pct.toFixed(3)}%  trades=${summary.trades}  rejected=${summary.rejected}  deterministic=${deterministic}`);
  }
  console.log(JSON.stringify(summary));
}

main().catch((e) => { console.error('replay failed:', e.message); process.exit(1); });
