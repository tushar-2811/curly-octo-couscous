#!/usr/bin/env node
/* eslint-disable no-console -- a command-line script: its progress log is console output */
/**
 * Renders scenes.html to out/ontenure-launch.mp4 (1920x1080, 30 fps, H.264, yuv420p) and a
 * 1280x720 poster PNG.
 *
 * It starts headless Chrome, talks to it over the DevTools protocol (Node's global WebSocket),
 * calls window.setTime(t) for every frame, takes a PNG screenshot and pipes it into ffmpeg.
 *
 *   node render.mjs                       # full render
 *   node render.mjs --domain example.com  # another domain on the end card
 *   node render.mjs --frames 28.5,0,10    # only PNG stills at these seconds, into out/frames/
 *
 * Env: CHROME=/path/to/chrome, FFMPEG=/path/to/ffmpeg
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, rmSync, mkdtempSync, readdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'out');
const FPS = 30;
const W = 1920;
const H = 1080;
const POSTER_T = 28.5; // seconds: the end card, with the call to action fully in

const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const domain = arg('domain');
const stills = arg('frames');

const log = (...m) => console.log(`[render ${new Date().toISOString().slice(11, 19)}]`, ...m);
const fail = (msg) => {
  console.error(`[render] ERROR: ${msg}`);
  process.exit(1);
};

// chrome-headless-shell (cached by Playwright) first: on macOS, full Chrome's new headless mode
// stopped answering screenshots partway through a render; the shell does not.
const playwrightShells = (() => {
  const base = join(homedir(), 'Library/Caches/ms-playwright');
  try {
    return readdirSync(base)
      .filter((d) => d.startsWith('chromium_headless_shell-'))
      .sort()
      .reverse()
      .flatMap((d) => [
        join(base, d, 'chrome-headless-shell-mac-arm64/chrome-headless-shell'),
        join(base, d, 'chrome-headless-shell-mac-x64/chrome-headless-shell'),
        join(base, d, 'chrome-headless-shell-linux64/chrome-headless-shell'),
      ]);
  } catch {
    return [];
  }
})();
const CHROME_CANDIDATES = [
  process.env.CHROME,
  ...playwrightShells,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);
const chromePath = CHROME_CANDIDATES.find((p) => existsSync(p));
if (!chromePath) fail('Chrome not found. Set CHROME=/path/to/chrome.');
const ffmpegPath =
  process.env.FFMPEG ||
  (existsSync('/opt/homebrew/bin/ffmpeg') ? '/opt/homebrew/bin/ffmpeg' : 'ffmpeg');
if (typeof WebSocket === 'undefined') fail('This needs Node 22+ (global WebSocket).');

mkdirSync(OUT, { recursive: true });

// ── Chrome ───────────────────────────────────────────────────────────────────────────────
const profile = mkdtempSync(join(tmpdir(), 'ontenure-video-'));
const port = 9300 + Math.floor(Math.random() * 500);
log(`starting ${chromePath} on port ${port}`);
const chrome = spawn(
  chromePath,
  [
    ...(chromePath.includes('headless-shell') ? [] : ['--headless=new']),
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    `--window-size=${W},${H}`,
    '--force-device-scale-factor=1',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--font-render-hinting=none',
    // Keep the page rendering at full speed: without these, headless Chrome on macOS treats the
    // page as hidden after a moment and stops answering screenshots.
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-features=CalculateNativeWinOcclusion',
    'about:blank',
  ],
  { stdio: ['ignore', 'ignore', 'pipe'] },
);
let chromeErr = '';
chrome.stderr.on('data', (d) => (chromeErr += d));
const cleanup = () => {
  if (chrome.exitCode === null && !chrome.killed) chrome.kill('SIGKILL');
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch (e) {
    console.error(
      `[render] warning: could not remove the temp Chrome profile ${profile}: ${e.message}`,
    );
  }
};
process.on('exit', cleanup);
process.on('SIGINT', () => process.exit(130));

async function pageWsUrl() {
  let lastErr;
  for (let i = 0; i < 100; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((x) => x.type === 'page');
      if (page) return page.webSocketDebuggerUrl;
    } catch (e) {
      // Chrome is still starting and not listening yet: retry, and report the last error if it never does.
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  fail(
    `Chrome did not start (${lastErr?.message ?? 'no page target'}).\n${chromeErr.slice(-2000)}`,
  );
}

const ws = new WebSocket(await pageWsUrl());
await new Promise((res, rej) => {
  ws.onopen = res;
  ws.onerror = () => rej(new Error('DevTools socket failed'));
});
let nextId = 1;
const pending = new Map();
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { res, rej, method } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) rej(new Error(`${method}: ${msg.error.message}`));
    else res(msg.result);
  }
};
const send = (method, params = {}) =>
  new Promise((res, rej) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      rej(new Error(`${method}: no answer from Chrome after 30 s`));
    }, 30_000);
    pending.set(id, {
      res: (v) => (clearTimeout(timer), res(v)),
      rej: (e) => (clearTimeout(timer), rej(e)),
      method,
    });
    ws.send(JSON.stringify({ id, method, params }));
  });
const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails)
    throw new Error(
      `page error: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`,
    );
  return r.result.value;
};

await send('Page.enable');
await send('Runtime.enable');
await send('Page.bringToFront');
await send('Emulation.setFocusEmulationEnabled', { enabled: true });
await send('Emulation.setDeviceMetricsOverride', {
  width: W,
  height: H,
  deviceScaleFactor: 1,
  mobile: false,
});
const url =
  pathToFileURL(join(HERE, 'scenes.html')).href +
  (domain ? `?domain=${encodeURIComponent(domain)}` : '');
log(`loading ${url}`);
await send('Page.navigate', { url });
for (
  let i = 0;
  i < 100 &&
  !(await evaluate(
    'typeof window.setTime === "function" && document.readyState === "complete"',
  ).catch(() => false));
  i++
) {
  await new Promise((r) => setTimeout(r, 100));
}
await evaluate('document.fonts.ready.then(() => true)');
const fonts = await evaluate(
  `[...document.fonts].filter(f => f.status === 'loaded').map(f => f.family + ' ' + f.weight)`,
);
if (!fonts.some((f) => f.startsWith('Inter')))
  fail(`Inter did not load (loaded: ${fonts.join(', ') || 'none'})`);
log(`fonts loaded: ${fonts.join(', ')}`);
const duration = await evaluate('window.DURATION');

const shoot = async (t) => {
  // Headless Chrome only answers captureScreenshot after a new frame is drawn. On static
  // stretches nothing changes between frames, so flip one invisible pixel every frame.
  await evaluate(`window.setTime(${t});
    (() => {
      let el = document.getElementById('__tick');
      if (!el) {
        el = document.createElement('div');
        el.id = '__tick';
        el.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;z-index:99999;pointer-events:none';
        document.body.appendChild(el);
      }
      // Same color as the scene behind it, give or take one shade, so it can't be seen.
      const top = [...document.querySelectorAll('.scene')].filter((x) => x.style.visibility === 'visible').pop();
      const dark = top && top.classList.contains('dark');
      const odd = ${Math.round(t * FPS)} % 2 === 1;
      el.style.background = dark ? (odd ? 'rgb(1,1,1)' : 'rgb(0,0,0)') : (odd ? 'rgb(254,254,254)' : 'rgb(255,255,255)');
    })(); true`);
  const { data } = await send('Page.captureScreenshot', {
    format: 'png',
    clip: { x: 0, y: 0, width: W, height: H, scale: 1 },
    captureBeyondViewport: false,
  });
  return Buffer.from(data, 'base64');
};

// ── Stills only ──────────────────────────────────────────────────────────────────────────
if (stills) {
  const dir = join(OUT, 'frames');
  mkdirSync(dir, { recursive: true });
  for (const t of stills.split(',').map(Number)) {
    const file = join(dir, `t${t.toFixed(2)}.png`);
    writeFileSync(file, await shoot(t));
    log(`wrote ${file}`);
  }
  process.exit(0);
}

// ── Video ────────────────────────────────────────────────────────────────────────────────
const mp4 = join(OUT, 'ontenure-launch.mp4');
const total = Math.round(duration * FPS);
log(`rendering ${total} frames (${duration}s at ${FPS} fps) to ${mp4}`);
// Frames go to a temp folder first; ffmpeg encodes them once Chrome is done. (Piping PNGs into
// a running ffmpeg stalled headless Chrome's screenshots on macOS.)
const framesDir = mkdtempSync(join(tmpdir(), 'ontenure-frames-'));
const run = (argv) =>
  new Promise((res, rej) => {
    const p = spawn(ffmpegPath, argv, { stdio: ['ignore', 'inherit', 'inherit'] });
    p.on('error', (e) => rej(new Error(`ffmpeg failed to start: ${e.message}`)));
    p.on('close', (c) => (c === 0 ? res() : rej(new Error(`ffmpeg exited with ${c}`))));
  });

const started = Date.now();
let poster;
for (let f = 0; f < total; f++) {
  const t = f / FPS;
  const png = await shoot(t);
  if (Math.abs(t - POSTER_T) < 1e-6) poster = png;
  writeFileSync(join(framesDir, `f${String(f).padStart(5, '0')}.png`), png);
  if (f % 90 === 0)
    log(
      `frame ${f}/${total} (t=${t.toFixed(1)}s, ${((Date.now() - started) / 1000).toFixed(0)}s elapsed)`,
    );
}
if (!poster) poster = await shoot(POSTER_T);
cleanup(); // Chrome is no longer needed
log(`frames done in ${((Date.now() - started) / 1000).toFixed(0)}s, encoding`);
await run([
  '-y',
  '-loglevel',
  'error',
  '-nostdin',
  '-framerate',
  String(FPS),
  '-i',
  join(framesDir, 'f%05d.png'),
  '-c:v',
  'libx264',
  '-preset',
  'slow',
  '-crf',
  '18',
  '-tune',
  'animation',
  '-pix_fmt',
  'yuv420p',
  '-profile:v',
  'high',
  '-level',
  '4.1',
  '-r',
  String(FPS),
  '-movflags',
  '+faststart',
  mp4,
]).catch((e) => fail(e.message));
rmSync(framesDir, { recursive: true, force: true });
log(`video done in ${((Date.now() - started) / 1000).toFixed(0)}s`);

// Poster: the end card, scaled to 1280x720.
const posterSrc = join(OUT, '.poster-1080.png');
writeFileSync(posterSrc, poster);
const posterOut = join(OUT, 'ontenure-launch-poster.png');
await run([
  '-y',
  '-loglevel',
  'error',
  '-nostdin',
  '-i',
  posterSrc,
  '-vf',
  'scale=1280:720:flags=lanczos',
  posterOut,
]).catch((e) => fail(e.message));
rmSync(posterSrc, { force: true });
log(`wrote ${mp4}`);
log(`wrote ${posterOut}`);
process.exit(0);
