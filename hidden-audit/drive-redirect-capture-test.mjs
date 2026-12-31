// Drive auto/pre redirect capture (James live 2.6.1): auto
// drive-viewer requested lh3.google.com/u/0/d/<id>=w1920, the
// background tab redirected to lh3.googleusercontent.com/rd-d/<token>,
// and the lone-picture check demanded same origin, so it threw
// "image not found on page" and tipped right-click — while manual
// right-click page-fetch of the googleusercontent copy worked.
// Run: node hidden-audit/drive-redirect-capture-test.mjs
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};

const content = readFileSync(new URL('../src/content/content.js', import.meta.url), 'utf8');
const sw = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');

// Extract the real mainImagePixels and run it against a fake
// background-tab image document.
const a = content.indexOf('async function mainImagePixels(');
const b = content.indexOf('\n  // Multi-pic:', a);
if (a < 0 || b < 0) throw new Error('extract mainImagePixels failed');
const fnSrc = content.slice(a, b);

const ID = '1rBTYYbhaAoytXQltjBZBd_9nxtBtWuB0';
const requested = 'https://lh3.google.com/u/0/d/' + ID + '=w1920-h962-iv1?auditContext=prefetch';
const rd = 'https://lh3.googleusercontent.com/rd-d/ALs6j_TOKEN=w1920-h962';

function runCase({ loneSrc, pageUrl, want }) {
  const im = {
    isConnected: true, complete: true, naturalWidth: 1084, naturalHeight: 1600,
    src: loneSrc, currentSrc: loneSrc,
  };
  const sandbox = {
    URL, location: new URL(pageUrl),
    allImages: () => [im],
    pickVisibleCopy: (list) => list[0] || null,
    realSrc: (x) => x.src,
    elementIdentitySrc: (x) => x.src,
    sameSrcUrl: (x, y) => x === y,
    imageIdentity: () => '',
    mainImgEl: null,
    captureElementPixels: async (x) => ({ dataUrl: 'data:image/webp;base64,AA', w: x.naturalWidth, h: x.naturalHeight }),
  };
  vm.createContext(sandbox);
  vm.runInContext(fnSrc + '\nglobalThis.__run = mainImagePixels;', sandbox);
  return sandbox.__run(want);
}

const ok = await runCase({ loneSrc: rd, pageUrl: rd, want: requested }).catch(e => e);
check('Drive rd-d redirect lone picture accepted', ok && ok.w === 1084 && ok.h === 1600);

const unrelated = await runCase({
  loneSrc: 'https://example.com/other.jpg',
  pageUrl: 'https://example.com/other.jpg',
  want: requested,
}).catch(e => e);
check('lone unrelated picture still rejected', /image not found/.test(String(unrelated && unrelated.message)));

const notDrive = await runCase({
  loneSrc: rd, pageUrl: rd,
  want: 'https://example.com/d/' + ID + '=w1920',
}).catch(e => e);
check('rd-d accepted only for Google Drive request', /image not found/.test(String(notDrive && notDrive.message)));

// SW: Drive claim fetch goes to googleusercontent host like manual,
// and the right-click tip never fires for a Drive picture.
check('page-fetch uses fetchSrc', sw.includes("{ type: 'ct/fetch-image-bytes', srcUrl: fetchSrc,"));
check('worker-fetch uses fetchSrc', sw.includes('await fetchImagePixels(fetchSrc, tabUrl,'));
check('lh3.google.com rewritten to googleusercontent', sw.includes("fu.hostname = 'lh3.googleusercontent.com';"));
check('no right-click tip for Drive', /bypassTip = \(serverRefused[^)]*drivePicId\(info\.src/.test(sw));

console.log(failures ? failures + ' FAIL' : 'ALL PASS');
process.exit(failures ? 1 : 0);
