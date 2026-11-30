/**
 * @file Background capture — exclusive Best quality + soft handoff
 * Must be importScripts'd after presets.js + storage.js.
 */

/**
 * Tab the offscreen document is processing (at most one entry). The offscreen document is the
 * source of truth: it outlives this service worker, so this map is a mirror rebuilt from it on
 * every worker start (syncCaptureState) instead of state that dies with the worker.
 */
const activeCaptures = new Map();
/**
 * Tabs where tabCapture failed (no invocation on that page yet, restricted page…). Passive
 * rebalances skip them so they stop retrying on every tab event; the user acting on the tab
 * (popup, shortcut) forces a retry. A cache: losing it on a worker restart costs one retry.
 */
const captureBlocked = new Set();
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

function hqOwner() {
  return activeCaptures.keys().next().value ?? null;
}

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

/** Same path wording as the popup: active / on another tab (really) / paused / Fullscreen-friendly. */
function badgeFor(cfg, captureActive) {
  const t = key => chrome.i18n.getMessage(key);
  const name = t('extensionName');
  if (!cfg.enabled) return { text: '', title: name };
  let pathKey = 'pathElement';
  if (captureActive) pathKey = 'pathCapture';
  else if (self.DLPresets.wantsCapture(cfg)) pathKey = activeCaptures.size ? 'statusPathStandby' : 'statusPathPaused';
  return {
    text: captureActive ? 'HQ' : 'ON',
    title: `${name} — ${t('powerOnLabel')} · ${t(pathKey)}`,
    color: '#2ecc71'
  };
}

/** chrome.action calls reject for tabs that closed meanwhile; that's expected, not an error. */
function ignoreRejection(maybePromise) {
  maybePromise?.catch?.(() => { });
}

function applyBadge(tabId, cfg, captureActive = activeCaptures.has(tabId)) {
  const b = badgeFor(cfg, captureActive);
  ignoreRejection(chrome.action.setBadgeText({ tabId, text: b.text }));
  if (b.color) ignoreRejection(chrome.action.setBadgeBackgroundColor({ tabId, color: b.color }));
  ignoreRejection(chrome.action.setTitle({ tabId, title: b.title }));
}

/**
 * Push config + runtime state (Best quality owner?, popup metering?) to every frame of a tab.
 * Resolves when the content script answered or the timeout passed — never later.
 */
function pushConfigToTab(tabId, cfg, captureActive = activeCaptures.has(tabId), timeoutMs = undefined) {
  return chromeAsync.sendMessageTab(tabId, {
    type: 'setConfig',
    ...cfg,
    captureActive,
    metering: isMetered(tabId)
  }, timeoutMs);
}

/** Badge + content state for one tab after ownership settled. The content push is not awaited. */
async function refreshTab(tabId) {
  try {
    const cfg = await getTabConfig(tabId);
    const active = activeCaptures.has(tabId);
    applyBadge(tabId, cfg, active);
    void pushConfigToTab(tabId, cfg, active);
  } catch (_) { /* tab gone */ }
}

async function wantsCaptureTab(tabId) {
  try {
    return self.DLPresets.wantsCapture(await getTabConfig(tabId));
  } catch (_) {
    return false; // tab gone
  }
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
 * Pick the single Best-quality owner among tabs that want capture:
 * 1. force + preferTabId (the user acted on that tab: popup or shortcut) wins;
 * 2. otherwise the current owner keeps it while it's alive and still wants it, so switching or
 *    opening tabs never disrupts what is playing;
 * 3. otherwise preferTabId, then the best-scoring candidate (audible +100, active +50).
 * Tabs that already failed to capture are not candidates until the user acts on them.
 */
async function pickHqOwner(preferTabId = null, { force = false } = {}) {
  if (force && preferTabId != null && await wantsCaptureTab(preferTabId)) return preferTabId;

  const current = hqOwner();
  if (current != null && await tabExists(current) && await wantsCaptureTab(current)) return current;

  const tabs = (await chrome.tabs.query({})).filter(t => t.id != null && !captureBlocked.has(t.id));
  const wants = await Promise.all(tabs.map(t => wantsCaptureTab(t.id)));
  const candidates = tabs.filter((_, i) => wants[i]);
  if (preferTabId != null && candidates.some(t => t.id === preferTabId)) return preferTabId;

  let best = null;
  let bestScore = -1;
  for (const tab of candidates) {
    const score = (tab.audible ? 100 : 0) + (tab.active ? 50 : 0);
    if (score > bestScore) {
      bestScore = score;
      best = tab.id;
    }
  }
  return best;
}

/**
 * Every ownership change runs through this one queue. Starting or stopping a capture flips
 * tab.audible, which fires onUpdated and another rebalance; run concurrently, they raced.
 * Nothing inside may wait unboundedly (content pushes and offscreen messages all time out),
 * otherwise one stuck step would freeze Best quality for the life of the worker.
 */
let rebalanceChain = Promise.resolve();

function runExclusive(fn) {
  const next = rebalanceChain.then(fn, fn);
  rebalanceChain = next.catch(() => { });
  return next;
}

/** @returns {Promise<{owner: number|null, failedTabId: number|null}>} */
function rebalanceCaptures(preferTabId = null, opts = {}) {
  return runExclusive(() => doRebalance(preferTabId, opts));
}

async function doRebalance(preferTabId = null, { force = false, refreshAll = false } = {}) {
  const before = hqOwner();
  const owner = await pickHqOwner(preferTabId, { force });

  let claimed = true;
  if (owner == null) await releaseHq();
  else claimed = await claimHq(owner, { force });
  const after = hqOwner();

  // A new owner changes every tab: badges tell "on another tab" from "paused", and each tab's
  // element graphs must know whether they are the live path or the transparent standby.
  const ids = refreshAll || before !== after
    ? (await chrome.tabs.query({})).map(t => t.id)
    : [preferTabId, owner, after];
  await Promise.all([...new Set(ids)].filter(id => id != null).map(refreshTab));
  return { owner: after, failedTabId: claimed ? null : owner };
}

/** Start (or refresh) Best quality on the chosen owner. False when the capture couldn't start. */
async function claimHq(owner, { force = false } = {}) {
  const cfg = await getTabConfig(owner);
  // Pin the (possibly site-derived) config to this tab so the next activation sees the same.
  try { await setTabConfig(owner, cfg); } catch (_) { /* ignore */ }

  if (activeCaptures.has(owner)) {
    await chromeAsync.sendRuntime({ type: 'update-config', config: offscreenConfig(owner, cfg) }, OFFSCREEN_TIMEOUT_MS);
    return true;
  }
  if (!force && captureBlocked.has(owner)) return false;

  try {
    await startTabCapture(owner, cfg);
    return true;
  } catch (err) {
    // Soft handoff: the previous owner (if any) keeps Best quality, this tab keeps the HQ
    // preference and is protected by its element graphs; opening the popup here retries.
    captureBlocked.add(owner);
    console.warn(`Best quality unavailable on tab ${owner}, element path meanwhile:`, err?.message || err);
    await syncCaptureState(); // a start that timed out may still have gone through
    return false;
  }
}

/** Give up Best quality entirely (no tab wants it). */
async function releaseHq() {
  for (const id of [...activeCaptures.keys()]) {
    await handOffToElements(id);
    await stopTabCapture(id);
  }
}

/**
 * Tell a tab that is about to lose its capture to wire its element graphs *now*, while the
 * capture still covers it. The overlap limits twice for a moment (quieter, safe); the opposite
 * order left the tab unprotected until the content script caught up.
 */
async function handOffToElements(tabId) {
  try {
    await pushConfigToTab(tabId, await getTabConfig(tabId), false, HANDOFF_WIRE_TIMEOUT_MS);
  } catch (_) { /* tab gone */ }
}

function offscreenConfig(tabId, cfg) {
  return { ...cfg, metering: isMetered(tabId) };
}

async function applyConfigToTab(tabId, { force = false } = {}) {
  const cfg = await getTabConfig(tabId);
  // Candidate or current owner: ownership may change, so it goes through the serialized queue.
  if (self.DLPresets.wantsCapture(cfg) || activeCaptures.has(tabId)) return rebalanceCaptures(tabId, { force });
  applyBadge(tabId, cfg, false);
  void pushConfigToTab(tabId, cfg, false);
  return { owner: hqOwner(), failedTabId: null };
}

/** chrome.offscreen allows a single document; concurrent callers share one creation. */
let offscreenCreating = null;

async function ensureOffscreenDocument() {
  const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (existing.length) return;
  offscreenCreating ??= chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['USER_MEDIA'],
    justification: 'Audio processing for decibel limiting',
  }).finally(() => { offscreenCreating = null; });
  await offscreenCreating;
}

/** Only call from inside runExclusive. Throws when the capture couldn't start. */
async function startTabCapture(tabId, cfg = null) {
  if (activeCaptures.has(tabId)) return;
  // Stream id first: it fails fast (no invocation, restricted page, tab still captured) while the
  // current owner still has Best quality. Releasing first used to leave no tab with HQ at all.
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  await ensureOffscreenDocument();
  for (const prev of activeCaptures.keys()) await handOffToElements(prev);

  // Config travels with start-capture: a stream id expires in seconds, so the worklet must not
  // wait for a second message to get enabled/limitDB.
  const resp = await chromeAsync.sendRuntime({
    type: 'start-capture',
    streamId,
    tabId,
    config: offscreenConfig(tabId, cfg ?? await getTabConfig(tabId))
  }, OFFSCREEN_START_TIMEOUT_MS);
  if (!resp?.success) throw new Error(resp?.error || 'offscreen document did not start the capture');

  // The offscreen document runs one stream: the new one replaced (and released) any other.
  activeCaptures.clear();
  activeCaptures.set(tabId, { streamId });
  captureBlocked.delete(tabId);
}

/** Only call from inside runExclusive. */
async function stopTabCapture(tabId) {
  await chromeAsync.sendRuntime({ type: 'stop-capture', tabId }, OFFSCREEN_TIMEOUT_MS);
  activeCaptures.delete(tabId);
}

/**
 * Rebuild activeCaptures from what the offscreen document really processes. Runs on every worker
 * start: without it, a restarted worker believed nothing was captured while the old tab was, so
 * that tab got limited twice and could never get Best quality back ("active stream" error).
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
    if (resp?.error) return; // unknown: keep what we believe rather than guess
    const tabId = Number.isInteger(resp?.tabId) ? resp.tabId : null;
    if (tabId != null && activeCaptures.has(tabId) && activeCaptures.size === 1) return;
    activeCaptures.clear();
    if (tabId == null) return;
    if (await tabExists(tabId)) activeCaptures.set(tabId, { restored: true });
    else await chromeAsync.sendRuntime({ type: 'stop-capture', tabId }, OFFSCREEN_TIMEOUT_MS);
  } catch (err) {
    console.warn('syncCaptureState failed', err);
  }
}

/** Resolves once the mirror is rebuilt; message handlers wait for it before reading state. */
const captureStateReady = runExclusive(syncCaptureState);

/** The captured stream ended on its own (tab crashed, browser stopped it…). */
function onCaptureEnded(tabId) {
  return runExclusive(async () => {
    if (!activeCaptures.has(tabId)) return null;
    activeCaptures.delete(tabId);
    return doRebalance(null, { refreshAll: true });
  });
}

function onCaptureTabClosed(tabId) {
  captureBlocked.delete(tabId);
  meterPorts.delete(tabId);
  meterLeases.delete(tabId);
  return runExclusive(async () => {
    if (!activeCaptures.has(tabId)) return null;
    await stopTabCapture(tabId);
    return doRebalance(null, { refreshAll: true });
  });
}

/** Popup opened/closed on a tab: start/stop metering at its sources. */
async function applyMetering(tabId) {
  try {
    const cfg = await getTabConfig(tabId);
    void pushConfigToTab(tabId, cfg);
    if (activeCaptures.has(tabId)) {
      await chromeAsync.sendRuntime({ type: 'update-config', config: offscreenConfig(tabId, cfg) }, OFFSCREEN_TIMEOUT_MS);
    }
  } catch (_) { /* tab gone */ }
}
