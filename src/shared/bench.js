// Benchmark log: one entry per finished pipeline run (full run only —
// cache hits are ~1s and not comparable, so they are not recorded).
// Stored in chrome.storage.local under BENCH_KEY, capped at BENCH_MAX
// entries (oldest dropped). The Settings Debug section copies the log
// as a Markdown table for future benchmarking (compare runs across
// builds, devices, and fixes).
export const BENCH_KEY = 'ct-bench-log';
export const BENCH_MAX = 100;

// One entry: t = ISO timestamp, v = extension version, br = browser
// ('Firefox'/'Chrome'), host = image host, img = 'WxH', blk = text
// block count, ocr = OCR engine id, be = backend, tier = capture tier,
// then one ms number per pipeline stage. Missing stages are 0.
// Serialise recordBenchRun writes through a promise chain: two runs
// finishing at once (foreground + pre-translate overlap) would otherwise
// both read the same stored array and one entry would be lost on set.
// NOTE (2026-12-14 audit L10): the chain is per-JS-context, and that
// is sufficient only because the service worker is the SOLE writer —
// foreground and pre-translate both run there and share this chain
// (verified: the only recordBenchRun caller is service-worker.js;
// options.js only reads/formats/clears). Do not add a writer in
// another context without changing the storage shape (e.g. one key
// per entry): cross-context read-modify-write would lose entries.
let benchWriteChain = Promise.resolve();

export async function recordBenchRun(entry) {
  const run = benchWriteChain.then(async () => {
    try {
      const stored = await chrome.storage.local.get(BENCH_KEY);
      const arr = Array.isArray(stored[BENCH_KEY]) ? stored[BENCH_KEY] : [];
      arr.push(entry);
      await chrome.storage.local.set({ [BENCH_KEY]: arr.slice(-BENCH_MAX) });
    } catch { /* benchmark logging must never fail a run */ }
  });
  // Keep the chain alive even if a queued write ever rejects.
  benchWriteChain = run.catch(() => {});
  return run;
}

export async function readBenchLog() {
  try {
    const stored = await chrome.storage.local.get(BENCH_KEY);
    return Array.isArray(stored[BENCH_KEY]) ? stored[BENCH_KEY] : [];
  } catch { return []; }
}

export async function clearBenchLog() {
  try { await chrome.storage.local.remove(BENCH_KEY); } catch { /* ignore */ }
}

const num = v => (Number.isFinite(v) ? Math.round(v) : 0);

// One Markdown table cell (2026-12-14 audit L10): host/backend/etc.
// were interpolated raw, so a '|' or newline in any field broke the
// table's columns. Escape pipes, flatten line breaks.
const cell = v => String(v == null ? '' : v).replace(/\r\n|\r|\n/g, ' ').replace(/\|/g, '\\|');

// Markdown table: one row per run, one column per stage, so runs can be
// compared side by side (before/after a fix, phone vs computer).
export function formatBenchTable(entries) {
  const head = '| Date | Ver | Browser | Host | Image | Blocks | OCR eng | Backend | Tier | Cap | Det | Blk | OCR | Tr | Mask | Inp | Ren | Total |';
  const sep = '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|';
  const rows = (entries || []).map(raw => {
    const e = (raw && typeof raw === 'object') ? raw : {}; // corrupt-storage null entry (reaudit LOW)
    const d = String(e.t || '').slice(0, 16).replace('T', ' ');
    return `| ${cell(d)} | ${cell(e.v)} | ${cell(e.br)} | ${cell(e.host)} | ${cell(e.img)} | ${num(e.blk)} | ${cell(e.ocr)} | ${cell(e.be)} | ${cell(e.tier)} | ${num(e.cap)} | ${num(e.det)} | ${num(e.blkMs)} | ${num(e.ocrMs)} | ${num(e.tr)} | ${num(e.mask)} | ${num(e.inp)} | ${num(e.ren)} | ${num(e.total)} |`;
  });
  return [head, sep, ...rows].join('\n');
}
