// Gold Bank Pine worker (DEV, 2026-12-25): runs the exact published
// Pine script in PineTS (LuxAlgo, AGPL-3.0) off the main thread.
// Script copy goldbank.pine.txt = published original + 6-site
// logic-identical engine-compatibility rewrite + fvg_enable default
// true (renderer toggle hides the layer; no input-override API).
import { PineTS } from "./pinets.js";

const WORKER = "https://goldfeed.athena-analytics.workers.dev";
const TF = { "1m": "1", "5m": "5", "15m": "15", "30m": "30", "1h": "60", "4h": "240", "1d": "D", "1w": "W", "1M": "M" };
const REV = { "1": "1m", "5": "5m", "15": "15m", "30": "30m", "60": "1h", "240": "4h", "D": "1d", "1D": "1d", "1440": "1d", "W": "1w", "M": "1M", "12M": "1d" };
const SECS = { "1m": 60, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600, "4h": 14400, "1d": 86400, "1w": 604800, "1M": 2592000 };
const LIMIT = { "1w": 200, "1M": 100 };

let pineSrc = null;
const candleCache = {}; // tf -> {at, bars}
const resultCache = {}; // tf -> {key, result}
let queue = Promise.resolve();

async function loadCandles(tf) {
  const hit = candleCache[tf];
  if (hit && Date.now() - hit.at < 45000) return hit.bars;
  const limit = LIMIT[tf] || 2000;
  const workerTf = tf === "1M" ? "1mn" : tf;
  const r = await fetch(WORKER + "/candles?timeframe=" + workerTf + "&limit=" + limit);
  if (!r.ok) throw new Error("candles " + tf + " HTTP " + r.status);
  let raw = await r.json();
  const last = raw[raw.length - 1];
  // Drop trailing flat stub bar (holiday close, volume 1).
  if (last && last.open === last.high && last.high === last.low && last.low === last.close && last.tickVolume <= 1)
    raw = raw.slice(0, -1);
  const bars = raw.map(x => ({ open: x.open, high: x.high, low: x.low, close: x.close, volume: x.tickVolume, openTime: Date.parse(x.time) }));
  candleCache[tf] = { at: Date.now(), bars };
  return bars;
}

function extract(plots, mainBars, tf) {
  const boxes = (plots.__boxes__?.data?.[0]?.value || []).filter(b => !b._deleted && b.left != null && b.top != null);
  const labels = (plots.__labels__?.data?.[0]?.value || []).filter(l => !l._deleted && l.x != null && l.text);
  const lines = (plots.__lines__?.data?.[0]?.value || []).filter(l => !l._deleted && l.x1 != null);
  const tables = (plots.__tables__?.data?.[0]?.value || []).filter(t => !t._deleted);
  const secs = SECS[tf] || 3600;

  // Zone boxes come in triples: main (bg alpha 1A, no text, left =
  // formation), buy/sell activity (alpha 80, half-height), label
  // (alpha 1A, text, left = last bar). Pair by top/bottom.
  const mains = {}, activity = [];
  for (const b of boxes) {
    if (!b.text && /1A$/i.test(b.bgcolor || "")) mains[b.top.toFixed(4) + "|" + b.bottom.toFixed(4)] = b;
    else if (!b.text && /80$/i.test(b.bgcolor || "")) activity.push(b);
  }
  const zones = [], fvgs = [];
  for (const b of boxes) {
    if (!b.text) continue;
    const m = b.text.match(/^(.+?) \(TAP: (\d+)\)\n([\d.]+[KMB]?) \((\d+)%\)/);
    if (m) {
      const main = mains[b.top.toFixed(4) + "|" + b.bottom.toFixed(4)];
      const left = main ? main.left : b.left;
      const avg = (b.top + b.bottom) / 2;
      let buyBars = 0, sellBars = 0;
      for (const a of activity) {
        if (Math.abs(a.left - left) > 1000) continue;
        if (Math.abs(a.top - b.top) < 0.01 && Math.abs(a.bottom - avg) < 0.01)
          buyBars = Math.max(0, Math.round((a.right - a.left) / 1000 / secs));
        if (Math.abs(a.top - avg) < 0.01 && Math.abs(a.bottom - b.bottom) < 0.01)
          sellBars = Math.max(0, Math.round((a.right - a.left) / 1000 / secs));
      }
      const volNum = parseFloat(m[3]) * (/K$/.test(m[3]) ? 1000 : /M$/.test(m[3]) ? 1e6 : 1);
      zones.push({
        side: /089981/i.test(b.bgcolor || "") ? "demand" : "supply",
        top: b.top, bottom: b.bottom, avg, time: Math.round(left / 1000),
        quality: m[1], taps: parseInt(m[2], 10), volume: Math.round(volNum),
        volPct: parseInt(m[4], 10), buyBars, sellBars
      });
    } else if (/FVG/.test(b.text)) {
      fvgs.push({ dir: /BULL/.test(b.text) ? 1 : -1, top: b.top, bottom: b.bottom, time: Math.round(b.left / 1000) });
    }
  }

  // BOS/CHoCH labels: x is bar_index into mainBars.
  const events = labels
    .filter(l => /^(BOS|CHoCH)/.test(l.text))
    .slice(-40)
    .map(l => {
      const idx = Math.min(l.x, mainBars.length - 1);
      const t2 = Math.round((mainBars[idx]?.openTime || 0) / 1000);
      const dir = /089981|6, 114, 96|10, 191, 161/i.test(l.textcolor || "") ? 1 : -1;
      // Matching structure line: same level, ends near label bar.
      let t1 = t2 - 20 * secs;
      for (const ln of lines) {
        if (Math.abs(ln.y1 - l.y) < 0.05 && Math.abs(ln.y2 - l.y) < 0.05 && Math.abs(ln.x2 / 1000 - t2) <= secs)
          t1 = Math.round(ln.x1 / 1000);
      }
      return { dir, type: l.text, level: l.y, t1, t2 };
    });

  // MTF scanner table -> dirs for 5M/15M/1H/4H/1D + overall text.
  let mtf = null;
  if (tables.length && tables[0].cells) {
    const rows = tables[0].cells.map(r => r.map(c => c ? c.text : null));
    const dirs = [];
    let overall = null;
    for (const row of rows) {
      if (!row[0] || !row[1]) continue;
      if (/OVERALL/i.test(row[0])) overall = row[1];
      else dirs.push(/BULL/i.test(row[1]) ? 1 : /BEAR/i.test(row[1]) ? -1 : 0);
    }
    if (dirs.length) mtf = { dirs: dirs.slice(0, 5), overall };
  }
  return { zones, fvgs, events, mtf };
}

async function runTf(tf) {
  if (!pineSrc) pineSrc = await (await fetch("./goldbank.pine.txt")).text();
  const main = await loadCandles(tf);
  const key = main.length + "|" + (main[main.length - 1]?.openTime || 0);
  const hit = resultCache[tf];
  if (hit && hit.key === key && Date.now() - hit.at < 45000) return hit.result;
  const provider = {
    async getMarketData(tickerId, timeframe) {
      const name = REV[timeframe];
      return name ? loadCandles(name) : main;
    },
    async getSymbolInfo() {
      // mintick mandatory: without it TAP tolerance is NaN, TAPs all 0.
      return { ticker: "XAUUSD", tickerid: "XAUUSD", prefix: "", type: "forex", currency: "USD",
        timezone: "Etc/UTC", mintick: 0.01, minmove: 1, pricescale: 100, pointvalue: 1,
        mincontract: 0.01, session: "24x7", volumetype: "tick" };
    },
    configure() {}
  };
  const t0 = Date.now();
  const p = new PineTS(provider, "XAUUSD", TF[tf] || "60");
  const res = await p.run(pineSrc);
  const out = extract(res.plots, main, tf);
  out.tf = tf; out.ms = Date.now() - t0; out.bars = main.length;
  out.lastBarTime = Math.round((main[main.length - 1]?.openTime || 0) / 1000);
  resultCache[tf] = { key, at: Date.now(), result: out };
  return out;
}

self.onmessage = e => {
  const { id, tf } = e.data || {};
  queue = queue.then(async () => {
    try {
      const result = await runTf(tf);
      self.postMessage({ id, ok: true, result });
    } catch (err) {
      self.postMessage({ id, ok: false, tf, error: String(err && err.message || err) });
    }
  });
};
