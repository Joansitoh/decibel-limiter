/**
 * Verifies multi-tab handoff / domain revive / module wiring without Chrome.
 * Run: node tests/verify-tab-handoff.mjs
 */
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath, pathToFileURL } from 'url';
import vm from 'vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const extJs = path.join(root, 'extension', 'js');
const require = createRequire(import.meta.url);

let failed = 0;
function assert(cond, msg) {
  if (!cond) {
    failed++;
    console.error('FAIL:', msg);
  } else {
    console.log('ok:', msg);
  }
}

await import(pathToFileURL(path.join(extJs, 'presets.js')).href);
const presets = globalThis.DLPresets;
assert(presets.wantsCapture({ enabled: true, audioPath: 'capture' }) === true, 'wantsCapture capture');
assert(presets.wantsCapture({ enabled: false, audioPath: 'capture' }) === false, 'wantsCapture off');
assert(presets.hostFromUrl('https://www.youtube.com/watch?v=1') === 'youtube.com', 'host strips www');
assert(presets.hostFromUrl('https://music.youtube.com/') === 'music.youtube.com', 'music host distinct');

// Config normalization (consistency audit 2026-10-19)
const music = presets.applyScenario({ enabled: true, audioPath: 'element' }, 'music');
assert(presets.migrateConfig({ ...music, levelingEnabled: true }).levelingProfile === 'balanced',
  'enabling Even volume after Music gets a real leveling profile');
assert(presets.applyScenario({ enabled: true, audioPath: 'element', global: true }, 'night').audioPath === 'element',
  'scenario keeps the user audio path');
assert(presets.applyScenario({ enabled: true, global: true }, 'night').enabled === true &&
  presets.applyScenario({ enabled: true, global: true }, 'night').global === true, 'scenario keeps power + scope');
assert(presets.migrateConfig({ audioPath: 'auto' }).audioPath === 'capture', 'removed Auto path migrates to capture');
assert(presets.migrateConfig({ limiterStrength: 'custom', limiterRelease: 14 }).limiterStrength === 'soft',
  'legacy custom release maps to nearest preset');
assert(presets.migrateConfig({ limiterStrength: 'strong', limiterRelease: 30 }).limiterRelease === 4,
  'release always follows the preset');
assert(presets.migrateConfig({ limitDB: 12 }).limitDB === 0, 'ceiling above 0 dBFS clamps to 0 (imported files)');
assert(presets.migrateConfig({ limitDB: -200 }).limitDB === -60, 'ceiling below -60 dBFS clamps to -60');
assert(presets.migrateConfig({ limitDB: null }).limitDB === presets.DEFAULT_CONFIG.limitDB &&
  presets.migrateConfig({ limitDB: '-10' }).limitDB === presets.DEFAULT_CONFIG.limitDB, 'non-numeric ceiling falls back to default');

// i18n: every locale has the same keys as en, and every key the UI/manifest asks for exists.
{
  const extDir = path.join(root, 'extension');
  const readJson = f => JSON.parse(fs.readFileSync(f, 'utf8'));
  const localesDir = path.join(extDir, '_locales');
  const en = readJson(path.join(localesDir, 'en', 'messages.json'));
  const enKeys = Object.keys(en).sort().join();
  for (const loc of fs.readdirSync(localesDir)) {
    const msgs = readJson(path.join(localesDir, loc, 'messages.json'));
    assert(Object.keys(msgs).sort().join() === enKeys, `locale ${loc} has exactly the en keys`);
    assert(Object.values(msgs).every(m => typeof m.message === 'string' && m.message.trim()),
      `locale ${loc} has no empty messages`);
  }
  const html = fs.readFileSync(path.join(extDir, 'popup.html'), 'utf8');
  const manifest = fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8');
  const sources = ['js/content.js', 'js/background/capture.js', 'js/popup/ui.js', 'js/popup/main.js']
    .map(f => fs.readFileSync(path.join(extDir, f), 'utf8')).join('\n');
  const used = new Set([
    ...[...html.matchAll(/data-i18n(?:-title|-aria)?="([^"]+)"/g)].map(m => m[1]),
    ...[...manifest.matchAll(/__MSG_(\w+)__/g)].map(m => m[1]),
    ...[...sources.matchAll(/getMessage\('(\w+)'\)/g)].map(m => m[1])
  ]);
  const missing = [...used].filter(k => !Object.hasOwn(en, k));
  assert(missing.length === 0, `all used i18n keys exist in en (missing: ${missing.join(', ') || 'none'})`);
}

function loadWorkerScripts({ offscreenTabId = null } = {}) {
  const captureCalls = [];
  // What the offscreen document really processes (survives "worker restarts" between sandboxes).
  const offscreen = { tabId: offscreenTabId };
  const hangingTabs = new Set(); // content scripts that never answer (alert() open, hung renderer)
  const chrome = {
    storage: {
      local: {
        _data: {},
        async get(keys) {
          if (keys == null) return { ...this._data };
          if (typeof keys === 'string') return { [keys]: this._data[keys] };
          const out = {};
          for (const k of keys) out[k] = this._data[k];
          return out;
        },
        async set(obj) { Object.assign(this._data, obj); },
        async remove(keys) {
          for (const k of (Array.isArray(keys) ? keys : [keys])) delete this._data[k];
        }
      }
    },
    tabs: {
      _tabs: new Map(),
      async get(id) {
        const t = this._tabs.get(id);
        if (!t) throw new Error('no tab ' + id);
        return t;
      },
      async query() { return [...this._tabs.values()]; },
      pushed: [],
      sendMessage(tabId, msg, cb) {
        this.pushed.push({ tabId, msg });
        if (hangingTabs.has(tabId)) return new Promise(() => {});
        if (typeof cb === 'function') cb({});
        return Promise.resolve({});
      },
      removedListeners: [],
      updatedListeners: [],
      onRemoved: { addListener(fn) { chrome.tabs.removedListeners.push(fn); } },
      onActivated: { addListener() {} },
      onUpdated: { addListener(fn) { chrome.tabs.updatedListeners.push(fn); } }
    },
    i18n: { getMessage: k => k },
    action: {
      badges: new Map(),
      titles: new Map(),
      setBadgeText({ tabId, text }) { this.badges.set(tabId, text); },
      setBadgeBackgroundColor() {},
      setTitle({ tabId, title }) { this.titles.set(tabId, title); }
    },
    runtime: {
      listeners: [],
      connectListeners: [],
      onMessage: { addListener(fn) { chrome.runtime.listeners.push(fn); } },
      onConnect: { addListener(fn) { chrome.runtime.connectListeners.push(fn); } },
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      async sendMessage(msg) {
        captureCalls.push(msg);
        if (msg.type === 'start-capture') offscreen.tabId = msg.tabId;
        if (msg.type === 'stop-capture' && (msg.tabId == null || msg.tabId === offscreen.tabId)) offscreen.tabId = null;
        return { success: true, tabId: offscreen.tabId };
      },
      async getContexts() { return [{ contextType: 'OFFSCREEN_DOCUMENT' }]; }
    },
    tabCapture: {
      async getMediaStreamId({ targetTabId }) {
        captureCalls.push({ type: 'getMediaStreamId', targetTabId });
        return 'stream-' + targetTabId;
      }
    },
    offscreen: { async createDocument() {} }
  };

  const sandbox = {
    chrome,
    console,
    Map,
    Set,
    Object,
    Array,
    Promise,
    Math,
    JSON,
    String,
    Number,
    Boolean,
    Error,
    TypeError,
    URL,
    isFinite,
    Infinity,
    undefined,
    parseInt,
    parseFloat,
    Date,
    setTimeout,
    clearTimeout,
    importScripts() {} // main.js deps are run explicitly below
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  const run = (file, append = '') => {
    const code = fs.readFileSync(path.join(extJs, file), 'utf8') + append;
    vm.runInNewContext(code, sandbox, { filename: file });
  };

  run('presets.js');
  run('background/storage.js', '\n;self.__storage = { getTabConfig, setTabConfig, tabHost, getDomainConfigs };');
  run(
    'background/capture.js',
    '\n;self.__capture = { pickHqOwner, rebalanceCaptures, applyConfigToTab, get activeCaptures() { return activeCaptures; }, captureBlocked, badgeFor, applyBadge, captureStateReady, isMetered };'
  );

  return { sandbox, chrome, captureCalls, offscreen, hangingTabs };
}

/** Resolves the promise's value, or 'TIMEOUT' if it takes longer than ms. */
const within = (p, ms) => Promise.race([p, new Promise(r => setTimeout(() => r('TIMEOUT'), ms))]);

const { sandbox, chrome, captureCalls, offscreen, hangingTabs } = loadWorkerScripts();
await sandbox.__capture.captureStateReady;
assert(!!sandbox.__storage?.getTabConfig, 'getTabConfig wired');
assert(!!sandbox.__capture?.pickHqOwner, 'pickHqOwner wired');
assert(!!sandbox.DLPresets?.wantsCapture, 'DLPresets on SW self');

chrome.storage.local._data.domain_configs = {
  'youtube.com': presets.migrateConfig({
    enabled: true,
    audioPath: 'capture',
    scenario: 'balanced',
    limitDB: -20
  })
};

chrome.tabs._tabs.set(1, { id: 1, url: 'https://www.youtube.com/watch?v=a', active: false, audible: true });
chrome.storage.local._data.tab_cfg_1 = presets.migrateConfig({
  enabled: true,
  audioPath: 'capture',
  scenario: 'balanced'
});

chrome.tabs._tabs.set(2, { id: 2, url: 'https://www.youtube.com/watch?v=b', active: true, audible: false });
chrome.storage.local._data.tab_cfg_2 = presets.migrateConfig({
  enabled: false,
  audioPath: 'capture'
});

const cfgB = await sandbox.__storage.getTabConfig(2);
assert(cfgB.enabled === true, 'stale disabled tab_cfg revived from domain enabled');
assert(presets.wantsCapture(cfgB) === true, 'revived tab wants capture');

chrome.tabs._tabs.set(3, { id: 3, url: 'https://youtube.com/watch?v=c', active: true, audible: false });
const cfgC = await sandbox.__storage.getTabConfig(3);
assert(cfgC.enabled === true, 'new tab inherits domain enabled');

const owner = await sandbox.__capture.pickHqOwner(2);
assert(owner === 2, `preferTabId wins HQ when no active capture (got ${owner})`);

const ownerAudible = await sandbox.__capture.pickHqOwner(null);
assert(ownerAudible === 1, `without prefer, audible tab wins (got ${ownerAudible})`);

// Setup active capture on Tab 1
sandbox.__capture.activeCaptures.set(1, { streamId: 'stream-1' });
captureCalls.length = 0;
chrome.tabs._tabs.get(1).active = false;
chrome.tabs._tabs.get(2).active = true;

// Passive rebalance on Tab 2 (e.g. switching tabs / onActivated)
await sandbox.__capture.rebalanceCaptures(2, { force: false });
assert(sandbox.__capture.activeCaptures.has(1), 'passive rebalance keeps active capture on tab 1');
assert(!sandbox.__capture.activeCaptures.has(2), 'passive rebalance does not steal capture to tab 2');
assert(chrome.action.badges.get(2) === 'ON', `badge ON on tab 2 while tab 1 holds HQ (got "${chrome.action.badges.get(2)}")`);

// Explicit user action on Tab 2 (e.g. button click / setConfig / force: true)
await sandbox.__capture.rebalanceCaptures(2, { force: true });
assert(sandbox.__capture.activeCaptures.has(2), 'forced rebalance transfers capture to tab 2 on user button press');
assert(!sandbox.__capture.activeCaptures.has(1), 'forced rebalance releases tab 1 capture');
assert(
  captureCalls.some(c => c.type === 'getMediaStreamId' && c.targetTabId === 2),
  'getMediaStreamId requested for focused tab'
);
assert(chrome.action.badges.get(2) === 'HQ', `badge HQ on tab 2 after user action (got "${chrome.action.badges.get(2)}")`);

// Forced claim that can't start (no invocation on that page): the current owner keeps Best
// quality. The old code released it first and left no tab with HQ at all.
const realGetStreamId = chrome.tabCapture.getMediaStreamId;
chrome.tabCapture.getMediaStreamId = async ({ targetTabId }) => {
  if (targetTabId === 1) throw new Error('Extension has not been invoked for the current page');
  return realGetStreamId.call(chrome.tabCapture, { targetTabId });
};
await sandbox.__capture.rebalanceCaptures(1, { force: true });
assert(sandbox.__capture.activeCaptures.has(2) && offscreen.tabId === 2,
  'failed forced claim keeps Best quality on the current owner');
assert(sandbox.__capture.captureBlocked.has(1), 'failed tab is remembered as blocked');
assert(await sandbox.__capture.pickHqOwner(null) === 2, 'passive pick keeps the owner');
chrome.tabCapture.getMediaStreamId = realGetStreamId;

// Unresponsive tab (alert() open): rebalances must still finish. They used to wait forever on
// its content script, and every later Best quality change queued behind it.
chrome.tabs._tabs.set(9, { id: 9, url: 'https://hung.example/', active: false, audible: false });
hangingTabs.add(9);
const unblocked = await within(sandbox.__capture.rebalanceCaptures(3, { force: true, refreshAll: true }), 3000);
assert(unblocked !== 'TIMEOUT' && sandbox.__capture.activeCaptures.has(3),
  'a tab that never answers does not block a forced Best quality claim');
const afterHung = await within(sandbox.__capture.rebalanceCaptures(2, { force: true }), 3000);
assert(afterHung !== 'TIMEOUT' && sandbox.__capture.activeCaptures.has(2), 'the queue keeps working after it');
hangingTabs.delete(9);
chrome.tabs._tabs.delete(9);

const domainBefore = chrome.storage.local._data.domain_configs['youtube.com'].audioPath;
chrome.tabCapture.getMediaStreamId = async () => { throw new Error('no gesture'); };
sandbox.__capture.activeCaptures.clear();
offscreen.tabId = null;
sandbox.__capture.captureBlocked.clear();
captureCalls.length = 0;
await sandbox.__capture.rebalanceCaptures(2);
assert(
  chrome.storage.local._data.domain_configs['youtube.com'].audioPath === domainBefore,
  'failed capture does not rewrite domain to element'
);
assert(chrome.action.badges.get(2) === 'ON', `soft handoff still shows ON badge (got "${chrome.action.badges.get(2)}")`);

// Service worker message routing (main.js on top of the same scripts)
vm.runInNewContext(fs.readFileSync(path.join(extJs, 'background', 'main.js'), 'utf8'), sandbox, { filename: 'main.js' });
const [bgListener] = chrome.runtime.listeners;
const ask = (msg, sender = {}) => new Promise(resolve => {
  const kept = bgListener(msg, sender, resolve);
  if (kept !== true) resolve('<not handled>');
});
await new Promise(r => setTimeout(r, 0)); // let hydrateActiveTab settle

assert(await ask({ type: 'start-capture' }) === '<not handled>', 'SW ignores offscreen traffic instead of holding the channel');

chrome.tabs.pushed.length = 0;
const offState = await ask({ type: 'setConfig', tabId: 2, enabled: false, global: true, audioPath: 'capture' });
assert(offState?.success === true && offState.enabled === false, 'setConfig returns resulting tab state');
const offPushed = id => chrome.tabs.pushed.some(p => p.tabId === id && p.msg.type === 'setConfig' && p.msg.enabled === false);
assert([1, 2, 3].every(offPushed), 'global switch-off reaches every tab content script');

assert(offState.hqTabId === null, `no HQ owner reported when nothing captures (got ${offState.hqTabId})`);

// Leaving global mode: tabs whose own config is off must be told too (not just badge).
await ask({ type: 'setConfig', tabId: 2, enabled: true, global: true, audioPath: 'element' });
chrome.tabs._tabs.set(4, { id: 4, url: 'https://example.com/', active: false, audible: false });
chrome.storage.local._data.tab_cfg_4 = presets.migrateConfig({ enabled: false });
chrome.tabs.pushed.length = 0;
await ask({ type: 'setConfig', tabId: 2, enabled: true, global: false, audioPath: 'element' });
assert(chrome.tabs.pushed.some(p => p.tabId === 4 && p.msg.enabled === false), 'leaving global mode pushes off-state to disabled tabs');

// Badge title tells "paused" from "on another tab" (and is i18n).
await ask({ type: 'setConfig', tabId: 2, enabled: true, global: false, audioPath: 'capture' });
assert(/statusPathPaused/.test(chrome.action.titles.get(2)), `badge says paused when no tab captures (got ${chrome.action.titles.get(2)})`);
sandbox.__capture.activeCaptures.set(1, { streamId: 'stream-1' });
sandbox.__capture.applyBadge(2, await sandbox.__storage.getTabConfig(2), false);
assert(/statusPathStandby/.test(chrome.action.titles.get(2)), 'badge says another tab only when one captures');
sandbox.__capture.activeCaptures.clear();

// Import merges site memory instead of replacing it.
chrome.storage.local._data.domain_configs = { 'a.com': { enabled: true }, 'b.com': { enabled: true } };
await ask({ type: 'importSettings', payload: { domain_configs: { 'b.com': { enabled: false }, 'c.com': { enabled: true } } } });
const merged = chrome.storage.local._data.domain_configs;
assert(merged['a.com']?.enabled === true && merged['b.com']?.enabled === false && merged['c.com'],
  'import merges sites (imported win, others kept)');
sandbox.__capture.activeCaptures.set(1, { streamId: 'stream-1' });
const viewFrom2 = await ask({ type: 'getConfig', tabId: 2 });
assert(viewFrom2.hqTabId === 1 && viewFrom2.captureActive === false, 'getConfig reports the real HQ owner tab');
sandbox.__capture.activeCaptures.clear();

await ask({ type: 'setConfig', tabId: 2, enabled: true, global: true, scenario: 'night', audioPath: 'element' });
await sandbox.cycleScenario(2);
const afterCycle = await sandbox.__storage.getTabConfig(2);
assert(afterCycle.scenario === 'balanced',`shortcut scenario cycle persists in global mode (got ${afterCycle.scenario})`);

// --- Best quality survives SPA navigation; ended streams and closed tabs release it ---
{
  chrome.tabCapture.getMediaStreamId = realGetStreamId;
  sandbox.__capture.captureBlocked.clear();
  await ask({ type: 'setConfig', tabId: 2, enabled: true, global: false, audioPath: 'capture', host: 'youtube.com' });
  assert(sandbox.__capture.activeCaptures.has(2), 'setConfig claims Best quality on the tab');
  // pushState (YouTube's next video) fires status 'loading' — verified in Edge. It used to stop HQ.
  for (const fn of chrome.tabs.updatedListeners) await fn(2, { status: 'loading' });
  assert(sandbox.__capture.activeCaptures.has(2) && offscreen.tabId === 2, 'SPA navigation keeps Best quality');

  await ask({ type: 'capture-ended', tabId: 2 });
  assert(!sandbox.__capture.activeCaptures.has(2), 'a stream that ended on its own clears the owner');

  await ask({ type: 'setConfig', tabId: 2, enabled: true, global: false, audioPath: 'capture', host: 'youtube.com' });
  chrome.tabs._tabs.delete(2);
  for (const fn of chrome.tabs.removedListeners) await fn(2);
  assert(!sandbox.__capture.activeCaptures.has(2) && offscreen.tabId !== 2, 'closing the owner tab stops its capture');
  chrome.tabs._tabs.set(2, { id: 2, url: 'https://www.youtube.com/watch?v=b', active: true, audible: false });
}

// --- Embedded players: only the top frame speaks for the tab's site ---
{
  chrome.tabs._tabs.set(6, { id: 6, url: '', active: false, audible: false });
  await ask({ type: 'pageReady', host: 'youtube.com' }, { tab: { id: 6 }, frameId: 3 });
  assert(!chrome.storage.local._data.tab_cfg_6, 'a subframe pageReady does not pin its site memory onto the tab');
  const top = await ask({ type: 'pageReady', host: 'youtube.com' }, { tab: { id: 6 }, frameId: 0 });
  assert(top.enabled === true && !!chrome.storage.local._data.tab_cfg_6, 'the top frame does');
}

// --- Metering only while someone looks ---
{
  const r1 = await ask({ type: 'updateDB', db: -12, gainDB: -3 }, { tab: { id: 3 }, frameId: 0 });
  assert(r1?.metering === false, 'updateDB tells an unwatched source to stop metering');
  const level = await ask({ type: 'getCurrentDB', tabId: 3 });
  assert(level.db === -12, 'getCurrentDB returns the last level');
  assert(sandbox.__capture.isMetered(3), 'polling getCurrentDB leases metering');
  const portMsgs = [];
  const port = {
    name: 'meter:4',
    postMessage: m => portMsgs.push(m),
    onDisconnect: { addListener(fn) { port.disconnect = fn; } }
  };
  chrome.runtime.connectListeners.forEach(fn => fn(port));
  assert(sandbox.__capture.isMetered(4), 'an open popup port meters its tab');
  await new Promise(r => setTimeout(r, 20)); // applyMetering reads the tab config first
  assert(chrome.tabs.pushed.some(p => p.tabId === 4 && p.msg.metering === true), 'the tab is told to start metering');
  const r2 = await ask({ type: 'updateDB', db: null, gainDB: 0 }, { tab: { id: 4 }, frameId: 0 });
  assert(r2?.metering === true && portMsgs.at(-1)?.db === -Infinity, 'levels reach the popup port; JSON null means silence');
  port.disconnect();
  assert(!sandbox.__capture.isMetered(4), 'closing the popup stops metering');
}

// --- Worker restart: the mirror is rebuilt from the offscreen document ---
{
  const restarted = loadWorkerScripts({ offscreenTabId: 1 });
  restarted.chrome.tabs._tabs.set(1, { id: 1, url: 'https://a.example/', active: true, audible: true });
  await restarted.sandbox.__capture.captureStateReady;
  assert(restarted.sandbox.__capture.activeCaptures.has(1),
    'a restarted worker knows which tab the offscreen document still captures');
  const gone = loadWorkerScripts({ offscreenTabId: 77 });
  await gone.sandbox.__capture.captureStateReady;
  assert(gone.sandbox.__capture.activeCaptures.size === 0 && gone.offscreen.tabId === null,
    'a capture of a tab that no longer exists is stopped');
}

// --- Safety net is really off when bypassed ---
{
  const node = () => ({ value: null });
  const comp = { threshold: node(), knee: node(), ratio: node(), attack: node(), release: node() };
  presets.applySafety(comp, false);
  assert(comp.threshold.value === 0 && comp.ratio.value === 1, 'bypassed safety compressor is transparent');
  presets.applySafety(comp, true);
  assert(comp.threshold.value === presets.SAFETY_COMPRESSOR.threshold && comp.ratio.value === 20, 'live safety compressor limits');
}

// Popup ESM (stub DOM)
globalThis.self = globalThis;
globalThis.DLPresets = presets;
globalThis.localStorage = { getItem: () => 'auto', setItem() {} };
globalThis.document = { documentElement: { dataset: {} } };
globalThis.chrome = {
  i18n: { getMessage: k => k },
  storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
  runtime: {
    sendMessage: (_m, cb) => { if (typeof cb === 'function') cb(null); },
    lastError: null
  },
  tabs: { query: async () => [{ id: 1, url: 'https://www.youtube.com/' }] }
};

const format = await import(pathToFileURL(path.join(extJs, 'popup', 'format.js')).href);
assert(format.fmtDB(-20) === '−20', 'popup format fmtDB');
assert(format.clampDB(-100) === -60, 'popup format clamp');

const configMod = await import(pathToFileURL(path.join(extJs, 'popup', 'config.js')).href);
assert(typeof configMod.readStoredConfig === 'function', 'popup config readStoredConfig');
assert(typeof configMod.persistConfig === 'function', 'popup config persistConfig');

// Limiter processor unit tests (self-contained)
const { spawnSync } = await import('child_process');
const lim = spawnSync(process.execPath, [path.join(root, 'tests', 'limiter-processor.test.js')], {
  encoding: 'utf8'
});
assert(lim.status === 0, `limiter-processor tests exit 0 (status ${lim.status})`);
if (lim.stdout) console.log(lim.stdout.trim().split('\n').map(l => '  ' + l).join('\n'));

console.log('\n' + (failed ? `${failed} FAILED` : 'ALL CHECKS PASSED'));
process.exit(failed ? 1 : 0);
