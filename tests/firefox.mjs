// Runs the Firefox build in a real, headless, muted Firefox and measures what reaches the speakers.
// Usage: npm run test:firefox [-- popup.png]   (setup: CONTRIBUTING.md, "Getting Firefox for the test"). No dependencies.
import { spawn, execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { addTap, wav } from './output-tap.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const firefox = [process.env.FIREFOX_BIN, path.join(process.env.LOCALAPPDATA ?? '', 'decibel-limiter-tests/firefox/firefox.exe'),
  'C:/Program Files/Mozilla Firefox/firefox.exe', '/usr/bin/firefox', '/Applications/Firefox.app/Contents/MacOS/firefox']
  .find(p => p && existsSync(p));
if (!firefox) throw new Error('Firefox not found: set FIREFOX_BIN (see CONTRIBUTING.md, "Getting Firefox for the test")');

const CEILING = -20;
const sleep = ms => new Promise(done => setTimeout(done, ms));

execFileSync(process.execPath, [path.join(root, 'scripts/build-firefox.mjs')]);
const temp = mkdtempSync(path.join(os.tmpdir(), 'dl-firefox-'));
const addon = path.join(temp, 'addon');
const profile = mkdtempSync(path.join(temp, 'profile-'));
addTap(path.join(root, 'dist/firefox'), addon);
// WebDriver may not open moz-extension: pages, so the test copy opens its own popup in a tab.
appendFileSync(path.join(addon, 'js/background/main.js'), "\nchrome.tabs.create({ url: 'popup.html', active: false });\n");
writeFileSync(path.join(profile, 'user.js'), Object.entries({
  'media.autoplay.default': 0,
  'media.autoplay.blocking_policy': 0,
  'media.volume_scale': '0.0', // silent speakers; the audio graph is untouched
  'browser.shell.checkDefaultBrowser': false,
  'datareporting.policy.dataSubmissionEnabled': false
}).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join('\n'));

const sounds = {
  '/stereo.wav': wav(2, () => 0.9),
  '/surround.wav': wav(6, c => (c === 3 ? 0 : 0.5)) // same tone in every channel: the worst downmix
};
const server = http.createServer((req, res) => {
  const body = sounds[req.url.split('?')[0]];
  res.writeHead(200, { 'content-type': body ? 'audio/wav' : 'text/html' });
  res.end(body ?? '<!doctype html><title>test</title>');
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const origin = `http://127.0.0.1:${server.address().port}`;

const browser = spawn(firefox, ['--headless', '--no-remote', '--remote-debugging-port', '0', '--profile', profile],
  { env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' } }); // to look inside the popup
let ws;
try {
  const endpoint = await new Promise((done, fail) => {
    let log = '';
    browser.stderr.on('data', chunk => {
      log += chunk;
      const m = /WebDriver BiDi listening on (ws:\S+)/.exec(log);
      if (m) done(m[1]);
    });
    browser.on('exit', code => fail(new Error(`Firefox exited (${code})\n${log}`)));
    setTimeout(() => fail(new Error(`Firefox did not start\n${log}`)), 30_000).unref();
  });
  ws = new WebSocket(`${endpoint}/session`);
  await new Promise((done, fail) => { ws.onopen = done; ws.onerror = fail; });
  let id = 0;
  const waiting = new Map();
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    const job = waiting.get(msg.id);
    if (!job) return;
    waiting.delete(msg.id);
    if (msg.type === 'error') job.fail(new Error(`${job.method}: ${msg.message}`));
    else job.done(msg.result);
  };
  const send = (method, params = {}) => new Promise((done, fail) => {
    waiting.set(++id, { method, done, fail });
    setTimeout(() => fail(new Error(`${method}: no answer in 15 s`)), 15_000).unref();
    ws.send(JSON.stringify({ id, method, params }));
  });
  /** Runs an async function body in a tab and returns its JSON result. */
  const run = async (context, body, arg = null) => {
    const r = await send('script.callFunction', {
      functionDeclaration: `async arg => JSON.stringify(await (async () => { ${body} })())`,
      arguments: [{ type: 'string', value: JSON.stringify(arg) }], awaitPromise: true, target: { context }, userActivation: true
    });
    if (r.type === 'exception') throw new Error(r.exceptionDetails.text);
    return r.result.value === undefined ? undefined : JSON.parse(r.result.value);
  };
  const open = async url => {
    const { context } = await send('browsingContext.create', { type: 'tab' });
    await send('browsingContext.navigate', { context, url, wait: 'complete' });
    return context;
  };

  const { capabilities } = await send('session.new', { capabilities: {} });
  console.log(`Firefox ${capabilities.browserVersion}`);
  await send('webExtension.install', { extensionData: { type: 'path', path: addon } });
  const page = await open(origin);

  const message = msg => run(page, `return new Promise(done => {
    document.addEventListener('dl-reply', e => done(JSON.parse(e.detail)), { once: true });
    document.dispatchEvent(new CustomEvent('dl-message', { detail: arg }));
    setTimeout(done, 1000, null);
  })`, msg);
  const dB = peak => 20 * Math.log10(peak);
  const check = (ok, text) => {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${text}`);
    if (!ok) process.exitCode = 1;
  };

  // The content script loads a moment after the add-on is installed.
  for (let i = 0; !(await message({ type: 'getConfig' })); i++) if (i > 10) throw new Error('the extension does not answer');
  await message({ type: 'setConfig', enabled: true, limitDB: CEILING, scenario: 'custom', levelingEnabled: false, loudnessMargin: 0 });
  for (const sound of Object.keys(sounds)) {
    // A second player that never plays: it must not hide the level of the first one.
    await run(page, `document.body.innerHTML = '';
      delete document.documentElement.dataset.dlPeak;
      document.dispatchEvent(new Event('dl-reset-peak'));
      for (const n of [1, 2]) {
        const el = Object.assign(new Audio(JSON.parse(arg) + '?' + n), { loop: true });
        document.body.append(el);
        if (n === 1) await el.play();
        else await new Promise(done => { el.oncanplaythrough = done; el.load(); });
      }`, sound);
    await sleep(3000);
    const levels = [];
    for (let i = 0; i < 10; i++) {
      levels.push(await message({ type: 'getCurrentDB' }));
      await sleep(100);
    }
    const heard = levels.filter(l => l?.db !== null).length;
    const out = dB(await run(page, 'return Number(document.documentElement.dataset.dlPeak)'));
    check(out <= CEILING + 0.01 && out > CEILING - 1, `${sound}: ${out.toFixed(2)} dBFS reach the speakers, ceiling ${CEILING}`);
    check(heard >= 8, `${sound}: meter shows sound in ${heard} of 10 readings, last ${JSON.stringify(levels.at(-1))}`);
  }

  const { contexts } = await send('browsingContext.getTree');
  const popup = contexts.find(c => c.url.endsWith('/popup.html')).context;
  const text = await run(popup, 'return document.body.innerText');
  check(text.length > 100, `popup renders (${text.length} characters)`);
  if (process.argv[2]) {
    const { data } = await send('browsingContext.captureScreenshot', { context: popup });
    writeFileSync(process.argv[2], Buffer.from(data, 'base64'));
  }
} finally {
  ws?.close();
  browser.removeAllListeners('exit');
  browser.kill();
  server.close();
  await sleep(1500);
  rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
