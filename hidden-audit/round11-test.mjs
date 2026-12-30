// Round-11 HIGH regressions (both trees; A5/C branch-only in
// origin, checked wherever present):
// A1 token viewer filmstrip claimed while preview loading /
//    thumbnail-only: largest in-viewport incl. loading is the
//    candidate; below main-sized floor or loading waits.
// A2 viewerRetryAt from previous picture blocked flipped-to src.
// A3 largest-main proof: opacity/offscreen copy won, thumbnail
//    proved as main. Exclude copyHidden + offscreen, main floor.
// A4 flip to queued Drive pre left obsolete source auto running.
// A5 branch force-load single-flight (main parity).
// B1 popup permission decline kept optimistic whitelist add.
// B2 Tier1 render-only quota debt unawaited.
// C branch Baberu partial-delete fallback kept garble: surface
//    file-state errors, OOM keeps.
// D1 force-load scroll cap restarted at top every refire:
//    resume window/container offsets.
// D2 unknown-dimension eligible picture counted neither
//    unresolved nor blocked: mirror host eligibility.
// Run: node hidden-audit/round11-test.mjs
import { readFileSync } from 'node:fs';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};
const sw = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');
const content = readFileSync(new URL('../src/content/content.js', import.meta.url), 'utf8');
const popup = readFileSync(new URL('../src/ui/popup.js', import.meta.url), 'utf8');
const branch = /hayai/i.test(sw);

// A1 + A2
{
  const at = content.indexOf('const fireViewer = () => {');
  const seg = at >= 0 ? content.slice(at, at + 2600) : '';
  check('A1 candidate incl loading, in-viewport, opaque', at >= 0 &&
    !seg.includes('!(im.naturalWidth > 0)) return false') &&
    seg.includes('r.top >= vh') && seg.includes('parseFloat(cs.opacity) !== 0'));
  check('A1 loading/below-floor main waits, no thumb claim',
    seg.includes('!(mainEl.naturalWidth > 0)') &&
    seg.includes('Math.max(mr.width, mr.height) < ctMainFloor()'));
  check('A2 src change resets viewerRetryAt',
    /src !== (viewerSeenSrc|viewerAttemptSrc)[\s\S]{0,220}viewerRetryAt = 0/.test(content.slice(at, at + 4200)));
}

// A3 functional
{
  const at = content.indexOf('function largestDisplayedImageEl');
  const end = content.indexOf('function findMainImage', at);
  const src = content.slice(at, end);
  const mk = (w, h, o = {}) => ({
    isConnected: true, complete: o.complete !== false, _hidden: !!o.hidden,
    getBoundingClientRect: () => ({ width: w, height: h,
      top: o.top || 0, left: o.left || 0,
      bottom: (o.top || 0) + h, right: (o.left || 0) + w }),
  });
  const run = (imgs) => new Function('allImages', 'copyHidden', 'window',
    src + '; return largestDisplayedImageEl();')(
    () => imgs, (im) => im._hidden, { innerWidth: 1200, innerHeight: 900 });
  const thumb = mk(200, 200);
  const main = mk(900, 1200);
  check('A3 thumbnail alone never proves as main', run([thumb]) === null);
  check('A3 main beats thumbnail', run([thumb, main]) === main);
  check('A3 opacity/hidden large copy excluded',
    run([main, mk(1100, 1400, { hidden: true })]) === main);
  check('A3 offscreen large copy excluded',
    run([main, mk(1100, 1400, { top: 2000 })]) === main);
  const slice = mk(800, 100);
  check('A3 main-sized slice still qualifies', run([thumb, slice]) === slice);
  check('A3 loading main still largest (wait/miss)',
    run([thumb, mk(900, 1200, { complete: false })]) !== thumb);
}

// A4
{
  const at = sw.indexOf('sameDrivePic(driveJob0.url, picNorm)');
  const seg = at >= 0 ? sw.slice(at, at + 1800) : '';
  check('A4 flip to queued pre cancels obsolete source auto only',
    at >= 0 && seg.includes('isObsoleteSourceAuto') &&
    seg.includes('r.auto && !r.drivePre && !r.cancelled') &&
    seg.includes('await cancelRunsWhere(isObsoleteSourceAuto'));
  check('A4 cancel before queueing pending',
    seg.indexOf('cancelRunsWhere(isObsoleteSourceAuto') <
    seg.indexOf('queueDriveSwitchPending'));
}

// A5
check('A5 force-load single-flight wrapper',
  content.includes('let forceLoadInflight = null;') &&
  content.includes('if (forceLoadInflight) return forceLoadInflight;') &&
  content.includes('forceLoadAllImagesInner()'));

// B1
{
  const at = popup.indexOf('const canRequest');
  const seg = at >= 0 ? popup.slice(at, at + 2400) : '';
  check('B1 decline rolls back whitelist add', at >= 0 &&
    seg.includes('if (canRequest && !granted)') &&
    seg.includes('wl2.delete(host);') &&
    seg.includes('} else wl2.add(host);'));
}

// B2
check('B2 Tier1 render-only quota debt awaited',
  sw.includes('await onWorkDone(); }\n    return { ...renderRes,') &&
  !/[^t] onWorkDone\(\);/.test(sw.slice(sw.indexOf('async function renderFromTier1'),
    sw.indexOf('async function renderFromTier1') + 5200)));

// C (branch)
if (branch) {
  const off = readFileSync(new URL('../src/offscreen/offscreen.js', import.meta.url), 'utf8');
  const at = off.indexOf("await ensureModel('ocr-baberu'); baberuReady = true;");
  const seg = at >= 0 ? off.slice(at, at + 1200) : '';
  check('C partial-delete file-state errors surface, OOM keeps',
    at >= 0 && seg.includes('!isOom(e)') &&
    seg.includes('missing chunk') && seg.includes('corrupt') &&
    seg.includes('integrity check') && seg.includes('throw e;') &&
    seg.includes('fallbackKept = true'));
}

// D1
check('D1 window scroll resumes from saved offset',
  content.includes('let curY = resumeWindowY;') &&
  content.includes('resumeWindowY = y + vh'));
check('D1 container scroll resumes from saved offset',
  content.includes('let boxCurY = boxResumeY;') &&
  content.includes('boxResume.y = y + boxVh') &&
  content.includes('boxResume.done = true'));
check('D1 resume kept on truncation, cleared on completion',
  content.includes('if (scrollTruncated || scrollAborted || tailLeft)') &&
  content.includes('forceLoadResume = { href: ctPageKey()') &&
  content.includes('else if (!hiddenPartial) forceLoadResume = null;'));

// D2
{
  const at = content.indexOf('const eligibleUnknownDim');
  const seg = at >= 0 ? content.slice(at, at + 900) : '';
  check('D2 unknown-dimension eligible mirrors host eligibility',
    at >= 0 && seg.includes('hostEligible && !(r.width > 0 && r.height > 0)') &&
    seg.includes('eligibleUnknownDim && Math.max(r.width, r.height) > 0') &&
    seg.includes('nUnresolved++') && seg.includes('nBlockedBig++') &&
    seg.includes('eligibleUnknownDim)'));
}

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
