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
assert(presets.migrateConfig({ ...music, levelingEnabled: true }).levelingAmount > 0,
  'enabling Even volume after Music really levels');
assert(presets.applyScenario({ enabled: true, audioPath: 'element', global: true }, 'night').audioPath === 'element',
  'scenario keeps the user audio path');
assert(presets.applyScenario({ enabled: true, global: true }, 'night').enabled === true &&
  presets.applyScenario({ enabled: true, global: true }, 'night').global === true, 'scenario keeps power + scope');
assert(presets.migrateConfig({ audioPath: 'auto' }).audioPath === 'capture', 'removed Auto path migrates to capture');
{
  const own = presets.migrateConfig({ limiterStrength: 'custom', limiterRelease: 14 });
  assert(own.limiterStrength === 'custom' && own.limiterRelease === 14, "the user's own recovery speed is kept");
}
assert(presets.migrateConfig({ limiterStrength: 'strong', limiterRelease: 30 }).limiterRelease === 4,
  'a named recovery speed wins over the number');
{
  // What 1.6.1 stored for Night, and for a custom setup based on Social.
  const { loudnessMargin, levelingAmount, levelingBoost } = presets.SCENARIO_PRESETS.social;
  const night = presets.migrateConfig({ scenario: 'night', levelingProfile: 'night', levelingEnabled: true });
  assert(night.levelingAmount === presets.SCENARIO_PRESETS.night.levelingAmount && !('levelingProfile' in night),
    'settings from 1.6.1 get the numbers of their scenario');
  const custom = presets.migrateConfig({ scenario: 'custom', levelingProfile: 'social', levelingEnabled: true });
  assert(custom.loudnessMargin === loudnessMargin && custom.levelingAmount === levelingAmount &&
    custom.levelingBoost === levelingBoost, 'custom settings from 1.6.1 get the numbers of their old profile');
  const tuned = presets.migrateConfig({ scenario: 'custom', loudnessMargin: 99, levelingAmount: -5, levelingBoost: '7' });
  assert(tuned.loudnessMargin === 15 && tuned.levelingAmount === 0 && tuned.levelingBoost === presets.DEFAULT_CONFIG.levelingBoost,
    'fine-tune numbers from files are clamped');
}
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

function loadWorkerScripts({ offscreenTabs = [] } = {}) {
  const captureCalls = [];
  // What the offscreen document really processes (survives "worker restarts" between sandboxes).
  const offscreen = { tabs: new Set(offscreenTabs) };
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
      },
      session: {
        _data: {},
        async get(key) { return { [key]: this._data[key] }; },
        async set(obj) { Object.assign(this._data, obj); },
        async remove(key) { delete this._data[key]; }
      }
    },
    windows: {
      state: 'maximized',
      async get(id) { return { id, state: this.state }; },
      async update(_id, { state }) { this.state = state; }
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
        if (msg.type === 'start-capture') offscreen.tabs.add(msg.tabId);
        if (msg.type === 'stop-capture') offscreen.tabs.delete(msg.tabId);
        return { success: true, tabs: [...offscreen.tabs].map(tabId => ({ tabId, silent: false })) };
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
    '\n;self.__capture = { applyConfigToTab, applyConfigToAllTabs, activeCaptures, captureErrors, unreachableTabs, applyBadge, captureStateReady, isMetered, setPlayerFullscreen };'
  );

  return { sandbox, chrome, captureCalls, offscreen, hangingTabs };
}

/** Resolves the promise's value, or 'TIMEOUT' if it takes longer than ms. */
const within = (p, ms) => Promise.race([p, new Promise(r => setTimeout(() => r('TIMEOUT'), ms))]);

const { sandbox, chrome, captureCalls, offscreen, hangingTabs } = loadWorkerScripts();
await sandbox.__capture.captureStateReady;
assert(!!sandbox.__storage?.getTabConfig, 'getTabConfig wired');
assert(!!sandbox.__capture?.applyConfigToTab, 'applyConfigToTab wired');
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

// --- Best quality is per tab: tabs never take it from each other ---
const cap = sandbox.__capture;
await cap.applyConfigToTab(1);
await cap.applyConfigToTab(2);
assert(cap.activeCaptures.has(1) && cap.activeCaptures.has(2) && offscreen.tabs.size === 2,
  'two tabs have Best quality at the same time');
assert(chrome.action.badges.get(1) === 'HQ' && chrome.action.badges.get(2) === 'HQ', 'both show the HQ badge');
captureCalls.length = 0;
await cap.applyConfigToTab(2, { retry: true });
assert(!captureCalls.some(c => c.type === 'getMediaStreamId') && captureCalls.some(c => c.type === 'update-config' && c.tabId === 2),
  'a tab already captured only gets its new config (asking again fails with "active stream")');

// Chrome refuses until the user invokes the extension on that tab; the others are not affected.
const realGetStreamId = chrome.tabCapture.getMediaStreamId;
const refuse = message => { chrome.tabCapture.getMediaStreamId = async () => { throw new Error(message); }; };
refuse('Extension has not been invoked for the current page (see activeTab permission).');
await cap.applyConfigToTab(3);
assert(cap.captureErrors.get(3) === 'invoke' && chrome.action.badges.get(3) === 'ON', 'not invoked yet: element path, badge ON');
assert(cap.activeCaptures.has(1) && cap.activeCaptures.has(2), 'a tab that cannot start leaves the others alone');
chrome.tabCapture.getMediaStreamId = realGetStreamId;
await cap.applyConfigToTab(3);
assert(cap.activeCaptures.has(3) && !cap.captureErrors.has(3), 'it starts by itself once Chrome allows it');

// Other failures aren't retried on every tab event, only when the user acts.
chrome.tabs._tabs.set(5, { id: 5, url: 'https://youtube.com/watch?v=e', active: false, audible: false });
refuse('boom');
await cap.applyConfigToTab(5);
chrome.tabCapture.getMediaStreamId = realGetStreamId;
await cap.applyConfigToTab(5);
assert(!cap.activeCaptures.has(5), 'a real failure is not retried passively');
await cap.applyConfigToTab(5, { retry: true });
assert(cap.activeCaptures.has(5), 'the user acting on the tab retries it');

// Unresponsive tab (alert() open): it must not hold up any other tab, nor its own capture.
chrome.tabs._tabs.set(9, { id: 9, url: 'https://youtube.com/watch?v=h', active: false, audible: false });
hangingTabs.add(9);
const unblocked = await within(cap.applyConfigToAllTabs(), 3000);
assert(unblocked !== 'TIMEOUT' && cap.activeCaptures.has(9), 'a tab that never answers does not block anything');
hangingTabs.delete(9);
for (const id of [5, 9]) { // closed without their onRemoved: main.js isn't loaded yet
  chrome.tabs._tabs.delete(id);
  cap.activeCaptures.delete(id);
  offscreen.tabs.delete(id);
}

assert(chrome.storage.local._data.domain_configs['youtube.com'].audioPath === 'capture',
  'failed captures never rewrite site memory');

// --- Player fullscreen on a captured tab takes the window with it, and gives it back ---
await cap.setPlayerFullscreen(2, true);
assert(chrome.windows.state === 'fullscreen', 'captured player fullscreen makes the window fullscreen');
await cap.setPlayerFullscreen(2, false);
assert(chrome.windows.state === 'maximized', 'leaving it restores the window');
chrome.windows.state = 'fullscreen';
await cap.setPlayerFullscreen(2, true);
await cap.setPlayerFullscreen(2, false);
assert(chrome.windows.state === 'fullscreen', "the user's own F11 fullscreen is not undone");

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

assert(offscreen.tabs.size === 0, 'global switch-off releases every capture');

// Leaving global mode: tabs whose own config is off must be told too (not just badge).
await ask({ type: 'setConfig', tabId: 2, enabled: true, global: true, audioPath: 'element' });
chrome.tabs._tabs.set(4, { id: 4, url: 'https://example.com/', active: false, audible: false });
chrome.storage.local._data.tab_cfg_4 = presets.migrateConfig({ enabled: false });
chrome.tabs.pushed.length = 0;
await ask({ type: 'setConfig', tabId: 2, enabled: true, global: false, audioPath: 'element' });
assert(chrome.tabs.pushed.some(p => p.tabId === 4 && p.msg.enabled === false), 'leaving global mode pushes off-state to disabled tabs');

// Audio that bypasses the browser (hardware DRM) must never look protected.
await ask({ type: 'setConfig', tabId: 2, enabled: true, global: false, audioPath: 'capture' });
assert(chrome.action.badges.get(2) === 'HQ', 'badge HQ while captured');
await ask({ type: 'mediaReachability', unreachable: true }, { tab: { id: 2 }, frameId: 0 });
assert(chrome.action.badges.get(2) === '!' && (await ask({ type: 'getConfig', tabId: 2 })).unreachable === true,
  'unreachable audio replaces the HQ badge and reaches the popup');
assert(chrome.storage.session._data.unreachable_tabs?.includes(2), 'the verdict outlives the worker');
await ask({ type: 'mediaReachability', unreachable: false }, { tab: { id: 2 }, frameId: 0 });
assert(chrome.action.badges.get(2) === 'HQ', 'the badge comes back with the audio');

// Site memory follows the site, not the tab.
chrome.tabs._tabs.set(8, { id: 8, url: '', active: false, audible: false });
chrome.storage.local._data.domain_configs = {
  'youtube.com': presets.migrateConfig({ enabled: true, scenario: 'balanced' }),
  'netflix.com': presets.migrateConfig({ enabled: true, scenario: 'night', limitDB: -26 }),
  'quiet.com': presets.migrateConfig({ enabled: false })
};
const visit = host => ask({ type: 'pageReady', host }, { tab: { id: 8 }, frameId: 0 });
await visit('youtube.com');
assert((await visit('netflix.com')).scenario === 'night', 'moving to another remembered site loads its own settings');
assert((await visit('quiet.com')).enabled === false && (await sandbox.__storage.getTabConfig(8)).enabled === false,
  'a site remembered as off is off, also later when the worker cannot see the URL');
await visit('youtube.com');
assert((await visit('new.example')).enabled === true, 'a site without memory keeps the tab settings');
chrome.tabs._tabs.delete(8);

// Import merges site memory instead of replacing it.
chrome.storage.local._data.domain_configs = { 'a.com': { enabled: true }, 'b.com': { enabled: true } };
await ask({ type: 'importSettings', payload: { domain_configs: { 'b.com': { enabled: false }, 'c.com': { enabled: true } } } });
const merged = chrome.storage.local._data.domain_configs;
assert(merged['a.com']?.enabled === true && merged['b.com']?.enabled === false && merged['c.com'],
  'import merges sites (imported win, others kept)');

await ask({ type: 'setConfig', tabId: 2, enabled: true, global: true, scenario: 'night', audioPath: 'element' });
await sandbox.cycleScenario(2);
const afterCycle = await sandbox.__storage.getTabConfig(2);
assert(afterCycle.scenario === 'balanced',`shortcut scenario cycle persists in global mode (got ${afterCycle.scenario})`);

// --- Best quality survives SPA navigation; ended streams and closed tabs release it ---
{
  chrome.tabCapture.getMediaStreamId = realGetStreamId;
  await ask({ type: 'setConfig', tabId: 2, enabled: true, global: false, audioPath: 'capture', host: 'youtube.com' });
  assert(sandbox.__capture.activeCaptures.has(2), 'setConfig claims Best quality on the tab');
  // pushState (YouTube's next video) fires status 'loading' — verified in Edge. It used to stop HQ.
  for (const fn of chrome.tabs.updatedListeners) await fn(2, { status: 'loading' });
  assert(sandbox.__capture.activeCaptures.has(2) && offscreen.tabs.has(2), 'SPA navigation keeps Best quality');

  offscreen.tabs.delete(2);
  refuse('Extension has not been invoked for the current page');
  await ask({ type: 'capture-ended', tabId: 2 });
  assert(!sandbox.__capture.activeCaptures.has(2) && chrome.action.badges.get(2) === 'ON',
    'a stream that ended on its own falls back to the element path');
  chrome.tabCapture.getMediaStreamId = realGetStreamId;

  await ask({ type: 'setConfig', tabId: 2, enabled: true, global: false, audioPath: 'capture', host: 'youtube.com' });
  chrome.tabs._tabs.delete(2);
  for (const fn of chrome.tabs.removedListeners) await fn(2);
  assert(!sandbox.__capture.activeCaptures.has(2) && !offscreen.tabs.has(2), 'closing a captured tab stops its capture');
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
  await ask({ type: 'updateDB', db: null, gainDB: 0, source: 1 }, { tab: { id: 3 }, frameId: 0 });
  assert((await ask({ type: 'getCurrentDB', tabId: 3 })).db === -12, 'a paused second player in the frame does not hide the one that plays');
  assert(presets.limiterNodeOptions({ enabled: true }).channelCountMode === 'explicit' &&
    presets.limiterNodeOptions({ enabled: true }).processorOptions.config.enabled === true,
  'limiter nodes mix down to stereo before limiting and start with their config');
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
  const restarted = loadWorkerScripts({ offscreenTabs: [1, 4] });
  for (const id of [1, 4]) restarted.chrome.tabs._tabs.set(id, { id, url: 'https://a.example/', active: true, audible: true });
  await restarted.sandbox.__capture.captureStateReady;
  assert([1, 4].every(id => restarted.sandbox.__capture.activeCaptures.has(id)),
    'a restarted worker knows every tab the offscreen document still captures');
  const gone = loadWorkerScripts({ offscreenTabs: [77] });
  await gone.sandbox.__capture.captureStateReady;
  assert(gone.sandbox.__capture.activeCaptures.size === 0 && gone.offscreen.tabs.size === 0,
    'a capture of a tab that no longer exists is stopped');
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
