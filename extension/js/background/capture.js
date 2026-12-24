/**
 * @file Background capture — Best quality (tabCapture), one independent stream per tab
 * Must be importScripts'd after presets.js + storage.js.
 */

/**
 * Tabs the offscreen document is processing. The offscreen document is the source of truth: it
 * outlives this service worker, so this set is a mirror rebuilt from it on every worker start
 * (syncCaptureState) instead of state that dies with the worker.
 */
const activeCaptures = new Set();
/**
 * Why Best quality isn't running on a tab that wants it: 'invoke' (Chrome only allows tab capture
 * after the user opens the popup or uses a shortcut on that tab) or 'failed' (anything else).
 * 'failed' tabs aren't retried until the user acts on them. A cache: a worker restart costs one retry.
 */
const captureErrors = new Map();
/** Captured tabs whose stream has been pure digital silence for a while (reported by offscreen). */
const silentCaptures = new Set();
/**
 * Tabs playing audio the browser won't hand over (hardware DRM), reported by their content script.
 * Mirrored in storage.session: pages report changes only, so a verdict lost when this worker goes
 * to sleep would never come back and the badge would claim "HQ" again.
 */
const unreachableTabs = new Set();
const UNREACHABLE_KEY = 'unreachable_tabs';
/** Open popup meter ports per tab: sources only meter while someone is looking. */
const meterPorts = new Map();
/** getCurrentDB polls (tests, popup start) keep a tab metered this long without a port. */
const meterLeases = new Map();
const METER_LEASE_MS = 3000;

const OFFSCREEN_TIMEOUT_MS = 3000;
/** getUserMedia + worklet load for a new stream; generous, but never unbounded. */
const OFFSCREEN_START_TIMEOUT_MS = 10000;
/** How long a tab losing Best quality gets to wire its element graphs before its capture is released. */
const HANDOFF_WIRE_TIMEOUT_MS = 500;

/**
 * Sources stop on their own when told the tab isn't metered (updateDB replies), so a lease that
 * expires while the worker sleeps can't leave a page streaming meter messages forever.
 */
function isMetered(tabId) {
  return (meterPorts.get(tabId)?.size ?? 0) > 0 || (meterLeases.get(tabId) ?? 0) > Date.now();
}

/** Keep a tab metered for METER_LEASE_MS; true when it wasn't metered before. */
function leaseMetering(tabId) {
  const was = isMetered(tabId);
  meterLeases.set(tabId, Date.now() + METER_LEASE_MS);
  return !was;
}

async function setUnreachable(tabId, unreachable) {
  if (unreachableTabs.has(tabId) === unreachable) return;
  if (unreachable) unreachableTabs.add(tabId);
  else unreachableTabs.delete(tabId);
  await chrome.storage.session.set({ [UNREACHABLE_KEY]: [...unreachableTabs] });
}

async function restoreUnreachable() {
  try {
    const saved = (await chrome.storage.session.get(UNREACHABLE_KEY))[UNREACHABLE_KEY] ?? [];
    saved.forEach(tabId => unreachableTabs.add(tabId));
  } catch (err) {
    console.warn('restoreUnreachable failed', err);
  }
}

/** Same wording as the popup. '!' means the page plays audio no extension can limit. */
function badgeFor(cfg, captureActive, unreachable = false) {
  const t = key => chrome.i18n.getMessage(key);
  const name = t('extensionName');
  if (!cfg.enabled) return { text: '', title: name };
  if (unreachable) return { text: '!', title: `${name} — ${t('noticeDrmTitle')}`, color: '#e5a50a' };
  return {
    text: captureActive ? 'HQ' : 'ON',
    title: `${name} — ${t('powerOnLabel')} · ${t(captureActive ? 'pathCapture' : 'pathElement')}`,
    color: '#2ecc71'
  };
}

/** chrome.action calls reject for tabs that closed meanwhile; that's expected, not an error. */
function ignoreRejection(maybePromise) {
  maybePromise?.catch?.(() => { });
}

function applyBadge(tabId, cfg, captureActive = activeCaptures.has(tabId)) {
  const b = badgeFor(cfg, captureActive, unreachableTabs.has(tabId));
  ignoreRejection(chrome.action.setBadgeText({ tabId, text: b.text }));
  if (b.color) ignoreRejection(chrome.action.setBadgeBackgroundColor({ tabId, color: b.color }));
  ignoreRejection(chrome.action.setTitle({ tabId, title: b.title }));
}

/**
 * Push config + runtime state (captured?, popup metering?) to every frame of a tab.
 * Resolves when the content script answered or the timeout passed — never later.
 */
function pushConfigToTab(tabId, cfg, captureActive = activeCaptures.has(tabId), timeoutMs = undefined) {
  return chromeAsync.sendMessageTab(tabId, {
    type: 'setConfig',
    ...cfg,
    captureActive,
    captureSilent: captureActive && silentCaptures.has(tabId),
    metering: isMetered(tabId)
  }, timeoutMs);
}

async function tabExists(tabId) {
  try {
    await chrome.tabs.get(tabId);
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Capture changes of one tab run one after another: starting or stopping a capture flips
 * tab.audible, which fires onUpdated and another apply. Tabs don't wait for each other.
 * Nothing inside may wait unboundedly (content pushes and offscreen messages all time out).
 */
const tabQueues = new Map();

function runForTab(tabId, fn) {
  const next = (tabQueues.get(tabId) ?? captureStateReady).then(fn, fn);
  const tail = next.catch(() => { }).then(() => {
    if (tabQueues.get(tabId) === tail) tabQueues.delete(tabId);
  });
  tabQueues.set(tabId, tail);
  return next;
}

/**
 * Make a tab match its config: Best quality when it wants it and the browser allows it, element
 * path otherwise. Every tab has its own capture, so this never touches another tab.
 * @param {{ retry?: boolean }} [opts] retry: the user acted on this tab, try again after a failure
 */
function applyConfigToTab(tabId, { retry = false } = {}) {
  return runForTab(tabId, async () => {
    const cfg = await getTabConfig(tabId);
    if (!self.DLPresets.wantsCapture(cfg)) {
      captureErrors.delete(tabId);
      if (activeCaptures.has(tabId)) {
        // Still protected, just on the other path: wire it before the capture goes away.
        if (cfg.enabled) await pushConfigToTab(tabId, cfg, false, HANDOFF_WIRE_TIMEOUT_MS);
        await stopTabCapture(tabId);
      }
    } else if (activeCaptures.has(tabId)) {
      await chromeAsync.sendRuntime({ type: 'update-config', tabId, config: offscreenConfig(tabId, cfg) }, OFFSCREEN_TIMEOUT_MS);
    } else if (retry || captureErrors.get(tabId) !== 'failed') {
      await claimHq(tabId, cfg);
    }
    applyBadge(tabId, cfg);
    void pushConfigToTab(tabId, cfg);
  });
}

/** Try to start Best quality; on failure the element path keeps protecting the tab. */
async function claimHq(tabId, cfg) {
  try {
    await startTabCapture(tabId, cfg);
  } catch (err) {
    const message = err?.message || String(err);
    const needsInvoke = /not been invoked/i.test(message);
    captureErrors.set(tabId, needsInvoke ? 'invoke' : 'failed');
    if (needsInvoke) return;
    console.warn(`Best quality unavailable on tab ${tabId}, element path meanwhile:`, message);
    // A start that timed out may still be on its way: cancel it, or the tab would be limited twice.
    await chromeAsync.sendRuntime({ type: 'stop-capture', tabId }, OFFSCREEN_TIMEOUT_MS);
  }
}

/** Every open tab (global mode, import): each one applies on its own queue. */
async function applyConfigToAllTabs(retryTabId = null) {
  const ids = (await chrome.tabs.query({})).map(t => t.id).filter(id => id != null);
  await Promise.allSettled(ids.map(id => applyConfigToTab(id, { retry: id === retryTabId })));
}

function offscreenConfig(tabId, cfg) {
  return { ...cfg, metering: isMetered(tabId) };
}

/** chrome.offscreen allows a single document; concurrent callers share one check + creation. */
let offscreenReady = null;

function ensureOffscreenDocument() {
  offscreenReady ??= (async () => {
    const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (existing.length) return;
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['USER_MEDIA'],
      justification: 'Audio processing for decibel limiting',
    });
  })().finally(() => { offscreenReady = null; });
  return offscreenReady;
}

/** Only call from inside runForTab. Throws when the capture couldn't start. */
async function startTabCapture(tabId, cfg = null) {
  if (activeCaptures.has(tabId)) return;
  // The document first: a stream id expires in seconds, so nothing slow may come after it.
  await ensureOffscreenDocument();
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  // Config travels with start-capture: the worklet must not wait for a second message to limit.
  const resp = await chromeAsync.sendRuntime({
    type: 'start-capture',
    streamId,
    tabId,
    config: offscreenConfig(tabId, cfg ?? await getTabConfig(tabId))
  }, OFFSCREEN_START_TIMEOUT_MS);
  if (!resp?.success) throw new Error(resp?.error || 'offscreen document did not start the capture');
  activeCaptures.add(tabId);
  silentCaptures.delete(tabId);
  captureErrors.delete(tabId);
}

/** Only call from inside runForTab. */
async function stopTabCapture(tabId) {
  await chromeAsync.sendRuntime({ type: 'stop-capture', tabId }, OFFSCREEN_TIMEOUT_MS);
  activeCaptures.delete(tabId);
  silentCaptures.delete(tabId);
}

/**
 * Rebuild activeCaptures from what the offscreen document really processes. Runs on every worker
 * start, before any tab queue: without it, a restarted worker believed nothing was captured while
 * tabs were, so they got limited twice and could never get Best quality back ("active stream").
 */
async function syncCaptureState() {
  if (!HQ_SUPPORTED) return;
  try {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (!contexts.length) {
      activeCaptures.clear();
      return;
    }
    const resp = await chromeAsync.sendRuntime({ type: 'capture-state' }, OFFSCREEN_TIMEOUT_MS);
    if (!Array.isArray(resp?.tabs)) return; // unknown: keep what we believe rather than guess
    activeCaptures.clear();
    silentCaptures.clear();
    for (const { tabId, silent } of resp.tabs) {
      if (await tabExists(tabId)) {
        activeCaptures.add(tabId);
        if (silent) silentCaptures.add(tabId);
      } else {
        await chromeAsync.sendRuntime({ type: 'stop-capture', tabId }, OFFSCREEN_TIMEOUT_MS);
      }
    }
  } catch (err) {
    console.warn('syncCaptureState failed', err);
  }
}

/** Resolves once the worker remembers its tabs; message handlers and tab queues wait for it. */
const captureStateReady = Promise.all([syncCaptureState(), restoreUnreachable()]);

/** The captured stream ended on its own (tab crashed, browser stopped it…). */
function onCaptureEnded(tabId) {
  activeCaptures.delete(tabId);
  silentCaptures.delete(tabId);
  return applyConfigToTab(tabId);
}

function onCaptureTabClosed(tabId) {
  captureErrors.delete(tabId);
  meterPorts.delete(tabId);
  meterLeases.delete(tabId);
  return runForTab(tabId, async () => {
    await setUnreachable(tabId, false);
    if (activeCaptures.has(tabId)) await stopTabCapture(tabId);
  });
}

/** Popup opened/closed on a tab: start/stop metering at its sources. */
async function applyMetering(tabId) {
  try {
    const cfg = await getTabConfig(tabId);
    void pushConfigToTab(tabId, cfg);
    if (activeCaptures.has(tabId)) {
      await chromeAsync.sendRuntime({ type: 'update-config', tabId, config: offscreenConfig(tabId, cfg) }, OFFSCREEN_TIMEOUT_MS);
    }
  } catch (_) { /* tab gone */ }
}

/**
 * Player fullscreen on a captured tab: Chrome keeps the page inside the window ("fullscreen
 * within tab"), so the window itself is made fullscreen, and restored when the player leaves.
 * The previous state lives in storage.session because the worker may sleep during a film.
 * @returns {Promise<boolean>} whether the window is (or was put back) as the player asked
 */
async function setPlayerFullscreen(tabId, on) {
  const key = `fullscreen_${tabId}`;
  const saved = (await chrome.storage.session.get(key))[key];
  if (on) {
    if (!activeCaptures.has(tabId)) return true;
    const { windowId } = await chrome.tabs.get(tabId);
    const { state } = await chrome.windows.get(windowId);
    if (state === 'fullscreen') return true; // already there (F11): the user's own, don't undo it later
    await chrome.storage.session.set({ [key]: { windowId, state } });
    await chrome.windows.update(windowId, { state: 'fullscreen' });
  } else if (saved) {
    await chrome.storage.session.remove(key);
    await chrome.windows.update(saved.windowId, { state: saved.state === 'maximized' ? 'maximized' : 'normal' });
  }
  return true;
}
