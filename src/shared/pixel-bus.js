// Pixel bus: binary pixel payloads travel between the service worker and the
// offscreen document via IndexedDB, NOT chrome.runtime messaging.
//
// Why: chrome.runtime.sendMessage silently drops ArrayBuffers sent from an
// extension service worker — the receiver gets an empty object ({}) instead
// of the pixels. Verified empirically: a 6.4MB ArrayBuffer sent SW->offscreen
// arrived as {bytes:0, mean:0}. IndexedDB structured-clones binary data
// reliably, so payloads go through IDB and only the lookup key travels in
// the message. Keys are namespaced 'px:'.
// Deletion rule: OUTPUTS are deleted on read (pixelTake, single-use — the
// service worker takes each result once). INPUTS are only read (pixelPeek):
// a worker attempt that fails (crash, OOM, timeout) must not consume the
// input, or the fallback/retry's read fails with "not found" (1.3.0
// Firefox bug: the worker took the detect input, failed, and the
// in-process fallback re-ran the handler on the deleted key). Inputs are
// dropped by the pipeline finally (pxKeys) after the stage settles, so
// peeking leaks nothing.
//
// Large payloads (>8MB) are chunked: a single huge IDB value can hit
// QuotaExceeded (e.g. 4000x6000x4 = 96MB). Small payloads use one record.
//
// Atomicity (audit M20): chunk records are generation-scoped
// (`px:key@g<gen>#i`) and the manifest at `px:key` ({chunks, bytes, gen})
// is swapped LAST, in one put. A re-put therefore never destroys the old
// payload: readers holding the old manifest keep reading the old
// generation's chunks, a failed re-put leaves the old payload intact
// (its half-written new chunks are cleaned up / swept), and the swap is
// the single atomic commit point. Superseded generations are NOT deleted
// by the put — a concurrent reader may still be reading them — the
// age-gated orphan sweep reclaims them.
// pixelTake claims atomically: one readwrite transaction checks and
// marks/deletes the manifest, so two concurrent takes cannot both win
// (IDB serializes readwrite transactions on the store). For a chunked
// payload the claim writes a tombstone ({..., claimed}) instead of
// deleting, so a chunk-read failure can restore the manifest and the
// payload stays takeable; on success the tombstone and chunks are
// deleted, conditionally, so a re-put that landed meanwhile is untouched.
// Legacy records (pre-generation: chunks at `px:key#i`, manifest without
// gen) are still readable/takeable/droppable.
import { openDb, idbGet, idbPut, idbDel, idbKeys, MODELS_STORE } from './contracts.js';

let dbPromise = null;
function db() {
  // Reset on reject: a failed openDb (e.g. onblocked during a version upgrade)
  // must not poison every later call until the extension reloads.
  if (!dbPromise) dbPromise = openDb().catch(e => { dbPromise = null; throw e; });
  return dbPromise;
}

const prefix = key => 'px:' + key;
const CHUNK_BYTES = 8 * 1024 * 1024;
// Orphan chunks younger than this may belong to an in-flight put (chunks
// written, manifest not yet swapped) or a reader still holding the
// superseded manifest, so the sweep leaves them. A single put writes its
// chunks sequentially in seconds even at the 96MB example size, and a
// read likewise; one hour is orders of magnitude past either, while
// still reclaiming a crashed run's payload the same day.
const ORPHAN_MAX_AGE_MS = 60 * 60 * 1000;

// Generation id: fixed-width base36 timestamp (so the sweep can age a
// chunk from its key alone, without materializing 8MB to read a stamp)
// + counter + random suffix (same-millisecond puts in two contexts).
let genCounter = 0;
function newGen() {
  const t = Date.now().toString(36).padStart(9, '0');
  const c = (genCounter++).toString(36);
  const r = Math.random().toString(36).slice(2, 6);
  return t + c + r;
}
function genTimeMs(gen) {
  if (typeof gen !== 'string' || gen.length < 9) return null;
  const t = parseInt(gen.slice(0, 9), 36);
  return Number.isFinite(t) ? t : null;
}
const chunkId = (key, gen, i) => gen ? `${prefix(key)}@g${gen}#${i}` : `${prefix(key)}#${i}`;

// Validate a manifest record (audit L15): chunks/bytes must be integers
// consistent with each other (chunks === ceil(bytes / CHUNK_BYTES) is
// the writer's invariant), so a corrupt manifest fails with a clear
// error instead of allocating from an untrusted `bytes` or looping over
// a fractional/huge chunk count. Returns 'small' | 'chunked'.
function manifestKind(key, rec) {
  if (rec.chunks === undefined && rec.data !== undefined) {
    if (!(rec.data instanceof ArrayBuffer)) {
      throw new Error(`pixel payload "${key}" is corrupt: data is not an ArrayBuffer`);
    }
    return 'small';
  }
  const { chunks, bytes, gen } = rec;
  if (!Number.isInteger(chunks) || chunks < 1 ||
      !Number.isInteger(bytes) || bytes < 1 ||
      chunks !== Math.ceil(bytes / CHUNK_BYTES) ||
      (gen !== undefined && (typeof gen !== 'string' || !/^[a-z0-9]+$/.test(gen)))) {
    throw new Error(`pixel payload "${key}" is corrupt: bad manifest chunks=${chunks} bytes=${bytes}`);
  }
  return 'chunked';
}

async function deleteChunks(d, key, rec) {
  if (!rec || rec.chunks === undefined) return;
  let kind;
  try { kind = manifestKind(key, rec); } catch { return; }
  if (kind !== 'chunked') return;
  for (let i = 0; i < rec.chunks; i++) {
    try { await idbDel(d, chunkId(key, rec.gen, i)); } catch { /* already gone */ }
  }
}

/** Store an ArrayBuffer (or view) under key for the other side to take. */
export async function pixelPut(key, buffer) {
  const d = await db();
  let ab;
  if (buffer instanceof ArrayBuffer) {
    ab = buffer;
  } else if (ArrayBuffer.isView(buffer)) {
    // Slice views so a byteOffset/larger backing store can't leak through.
    ab = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
  } else {
    throw new Error('pixelPut expects an ArrayBuffer or typed-array view');
  }
  if (ab.byteLength <= CHUNK_BYTES) {
    // One record, one put: atomic. Any previous chunked generation's
    // chunks become orphans for the sweep (deleting them here could
    // break a reader still holding the old manifest).
    await idbPut(d, { id: prefix(key), data: ab, gen: newGen(), at: Date.now() });
    return;
  }
  const gen = newGen();
  const n = Math.ceil(ab.byteLength / CHUNK_BYTES);
  const u8 = new Uint8Array(ab);
  try {
    for (let i = 0; i < n; i++) {
      const start = i * CHUNK_BYTES;
      const end = Math.min(ab.byteLength, start + CHUNK_BYTES);
      // slice() copies — each chunk is an independent ArrayBuffer.
      await idbPut(d, { id: chunkId(key, gen, i), data: u8.slice(start, end).buffer });
    }
    // Commit point: swap the manifest only once every chunk is stored.
    // Until here the previous payload (if any) is fully readable.
    await idbPut(d, { id: prefix(key), chunks: n, bytes: ab.byteLength, gen, at: Date.now() });
  } catch (e) {
    // Failed re-put: remove the half-written new generation best-effort
    // (the sweep catches the rest); the old payload was never touched.
    for (let i = 0; i < n; i++) {
      try { await idbDel(d, chunkId(key, gen, i)); } catch { /* sweep will get it */ }
    }
    throw e;
  }
}

// Read and reassemble the chunks a manifest points at. Verifies every
// chunk exists, is an ArrayBuffer, and the total matches the manifest
// before allocating the output.
async function readChunks(d, key, rec) {
  const parts = [];
  let total = 0;
  for (let i = 0; i < rec.chunks; i++) {
    const cre = await idbGet(d, chunkId(key, rec.gen, i));
    if (!cre || !(cre.data instanceof ArrayBuffer)) {
      throw new Error(`pixel payload "${key}" is missing chunk ${i} of ${rec.chunks}`);
    }
    const u8 = new Uint8Array(cre.data);
    parts.push(u8);
    total += u8.length;
  }
  if (total !== rec.bytes) {
    throw new Error(`pixel payload "${key}" reassembled to ${total} bytes but should be ${rec.bytes}`);
  }
  const buf = new Uint8Array(rec.bytes);
  let off = 0;
  for (const u8 of parts) { buf.set(u8, off); off += u8.length; }
  return buf.buffer;
}

/**
 * Read the payload for key WITHOUT deleting it. For INPUTS (worker
 * handlers): a failed attempt must leave the input for the fallback or
 * retry. Throws if missing, same as pixelTake. A concurrent re-put does
 * not disturb the read: the manifest read first pins one generation.
 */
export async function pixelPeek(key) {
  const d = await db();
  const rec = await idbGet(d, prefix(key));
  if (!rec) throw new Error(`pixel payload "${key}" not found in transfer store`);
  if (rec.claimed) throw new Error(`pixel payload "${key}" not found in transfer store`);
  return manifestKind(key, rec) === 'small' ? rec.data : readChunks(d, key, rec);
}

// One readwrite transaction on the manifest record: fn(rec) returns
// {value, put} / {value, del:true} / {value} (no write). Resolves with
// value only after the transaction commits, so the check-and-write is
// atomic against concurrent claims/re-puts in any context.
function manifestTx(d, key, fn) {
  return new Promise((resolve, reject) => {
    const tx = d.transaction(MODELS_STORE, 'readwrite');
    const store = tx.objectStore(MODELS_STORE);
    const rq = store.get(prefix(key));
    let value;
    rq.onsuccess = () => {
      let out;
      try { out = fn(rq.result || null); } catch (e) { tx.abort(); reject(e); return; }
      value = out.value;
      if (out.del) store.delete(prefix(key));
      else if (out.put) store.put(out.put);
    };
    rq.onerror = () => reject(rq.error);
    tx.oncomplete = () => resolve(value);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('pixel manifest transaction aborted'));
  });
}

/**
 * Read + delete the payload for key. For OUTPUTS (service worker takes
 * each result once). Throws if missing — a missing payload means the
 * handoff broke, and failing loud beats feeding zeros downstream.
 * Concurrent takes: exactly one wins the claim; the other throws
 * not-found, as the single-use contract requires.
 */
export async function pixelTake(key) {
  const d = await db();
  const claimId = newGen();
  const claimed = await manifestTx(d, key, (rec) => {
    if (!rec || rec.claimed) return { value: null };
    const kind = manifestKind(key, rec); // throws on corrupt manifest
    if (kind === 'small') {
      // Data rides in the manifest record: delete + return is the whole
      // take, atomic in this transaction.
      return { value: { kind, buffer: rec.data }, del: true };
    }
    return {
      value: { kind, rec },
      put: { ...rec, claimed: claimId, at: Date.now() },
    };
  });
  if (!claimed) throw new Error(`pixel payload "${key}" not found in transfer store`);
  if (claimed.kind === 'small') return claimed.buffer;
  const rec = claimed.rec;
  let buffer;
  try {
    buffer = await readChunks(d, key, rec);
  } catch (e) {
    // Restore the manifest (only if it is still our tombstone — a re-put
    // that landed meanwhile owns the key now) so the payload stays
    // takeable instead of being destroyed by a transient read failure.
    try {
      await manifestTx(d, key, (cur) => {
        if (cur && cur.claimed === claimId) {
          const { claimed: _drop, ...rest } = cur;
          return { value: null, put: rest };
        }
        return { value: null };
      });
    } catch { /* best effort; sweep reclaims a stale tombstone */ }
    throw e;
  }
  // Delete our tombstone conditionally (a re-put owns the key if the
  // manifest changed), then the claimed generation's chunks. A failed
  // delete must not lose the payload we just read.
  try {
    await manifestTx(d, key, (cur) =>
      cur && cur.claimed === claimId ? { value: null, del: true } : { value: null });
  } catch { /* best effort */ }
  await deleteChunks(d, key, rec);
  return buffer;
}

/**
 * Sweep orphaned chunk records (audit L15): chunks whose manifest is
 * gone, points at a different generation, or is a stale claim tombstone
 * (taker died mid-read). Age-gated by the generation timestamp in the
 * chunk key, so an in-flight put / in-progress read is never swept.
 * Reaudit SH-2: the stale-claim exemption frees ONLY the claimed
 * generation — it used to bypass the age gate for every chunk under
 * the key, so a fresh re-put's chunks (manifest not yet swapped) were
 * deleted under a stale tombstone and the put then committed a
 * manifest pointing at missing chunks. Legacy chunks (no generation,
 * no timestamp) are swept only when the manifest is absent or is a
 * stale legacy claim: on a generation mismatch a reader may still
 * hold the pre-update legacy manifest mid-peek. A complete payload
 * whose manifest is unclaimed and older than the orphan age is also
 * reclaimed (reaudit LOW: crash before the run record leaked it
 * until quota pressure) — payloads are run-scoped transfers, and
 * the sweep only runs from orphan recovery. Best-effort, never
 * throws. Returns the number of records deleted.
 */
export async function pixelSweepOrphans(now = Date.now()) {
  let d;
  try { d = await db(); } catch { return 0; }
  let keys;
  try { keys = await idbKeys(d); } catch { return 0; }
  // Group chunk keys by base key: px:<key>@g<gen>#<i> or legacy px:<key>#<i>.
  const byBase = new Map();
  const manifestBases = new Set();
  for (const k of keys) {
    if (typeof k !== 'string' || !k.startsWith('px:')) continue;
    const m = /^(px:.+?)(?:@g([a-z0-9]+))?#(\d+)$/.exec(k);
    if (!m) { manifestBases.add(k); continue; }
    const base = m[1];
    if (!byBase.has(base)) byBase.set(base, []);
    byBase.get(base).push({ id: k, gen: m[2] || null });
  }
  let deleted = 0;
  const bases = new Set([...byBase.keys(), ...manifestBases]);
  for (const base of bases) {
    const chunks = byBase.get(base) || [];
    let rec = null;
    try { rec = await idbGet(d, base); } catch { continue; }
    const staleClaim = !!(rec && rec.claimed &&
      Number.isFinite(rec.at) && now - rec.at > ORPHAN_MAX_AGE_MS);
    // Complete orphaned payload: unclaimed manifest older than the
    // orphan age. Delete conditionally (same generation + stamp +
    // still unclaimed) so a re-put/take that landed during the
    // sweep owns the key; its chunks then sweep as orphans below /
    // next pass. The claimed generation's chunks are freed by the
    // same age logic as any superseded generation.
    const stalePayload = !!(rec && !rec.claimed &&
      Number.isFinite(rec.at) && now - rec.at > ORPHAN_MAX_AGE_MS);
    if (stalePayload) {
      try {
        const gone = await manifestTx(d, base.slice(3), (cur) =>
          cur && !cur.claimed && (cur.gen || null) === (rec.gen || null)
            && cur.at === rec.at
            ? { value: true, del: true } : { value: false });
        if (gone) { deleted++; rec = null; }
      } catch { /* best effort */ }
    }
    // A fresh claim's chunks are live (taker mid-read) even if the
    // generation itself is old; only a stale claim frees them.
    const liveGen = rec && rec.chunks !== undefined && !staleClaim ? (rec.gen || null) : undefined;
    for (const c of chunks) {
      const isLive = liveGen !== undefined && c.gen === liveGen;
      if (isLive) continue;
      // Stale claim frees its own generation immediately; every
      // other generation stays age-gated (SH-2).
      const claimedGen = staleClaim && c.gen === (rec.gen || null);
      if (claimedGen) {
        try { await idbDel(d, c.id); deleted++; } catch { /* best effort */ }
        continue;
      }
      if (c.gen === null) {
        // Legacy chunk: no timestamp to age-gate. Sweep only when
        // no live manifest can still reference it (absent, or the
        // stale legacy claim handled above).
        if (!rec) {
          try { await idbDel(d, c.id); deleted++; } catch { /* best effort */ }
        }
        continue;
      }
      const t = genTimeMs(c.gen);
      if (t !== null && now - t <= ORPHAN_MAX_AGE_MS) continue;
      try { await idbDel(d, c.id); deleted++; } catch { /* best effort */ }
    }
    if (staleClaim) {
      // The tombstone's chunks are gone (above); drop the tombstone too,
      // conditionally in case a re-put landed during the sweep.
      try {
        await manifestTx(d, base.slice(3), (cur) =>
          cur && cur.claimed === rec.claimed ? { value: null, del: true } : { value: null });
      } catch { /* best effort */ }
    }
  }
  return deleted;
}

/**
 * 1.4.0 (m5): delete every staged pixel payload belonging to one dead
 * run. Called by orphan recovery (failOrphanedRun) after background
 * death, where the pipeline finally never ran. Keys are matched by
 * prefix 'px:' AND containing the runId — that covers manifests
 * (px:key, where the key embeds the runId) and chunk records
 * (px:key#i / px:key@g<gen>#i, which also contain it). Model records
 * (non-px: ids in the same models store) are never touched, and the
 * page-cache is a separate store, also untouched. Also sweeps orphaned
 * chunks generally (crash before the run record, keys not embedding a
 * runId — audit L15), age-gated so live payloads are safe.
 * Best-effort, never throws.
 */
export async function pixelPruneRun(runId) {
  if (runId) {
    let d;
    try { d = await db(); } catch { return; }
    let keys;
    try { keys = await idbKeys(d); } catch { return; }
    for (const k of keys) {
      if (typeof k === 'string' && k.startsWith('px:') && k.includes(runId)) {
        try { await idbDel(d, k); } catch { /* best effort */ }
      }
    }
  }
  await pixelSweepOrphans();
}

/** Best-effort delete (cleanup after a failed/cancelled run). Deletes chunks too. */
export async function pixelDrop(key) {
  let d;
  try { d = await db(); } catch { return; }
  try {
    const rec = await idbGet(d, prefix(key));
    if (!rec) return;
    // Delete the manifest only if it is still the record we read (same
    // generation): a re-put that landed meanwhile owns the key, and its
    // payload must not be dropped by this stale cleanup. The superseded
    // generation's chunks become sweep orphans.
    const dropped = await manifestTx(d, key, (cur) => {
      const same = cur && (cur.gen || null) === (rec.gen || null) &&
        (cur.claimed || null) === (rec.claimed || null) &&
        (cur.chunks || 0) === (rec.chunks || 0);
      return same ? { value: true, del: true } : { value: false };
    });
    if (dropped) await deleteChunks(d, key, rec);
  } catch { /* best effort */ }
}
