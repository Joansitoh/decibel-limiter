/**
 * @file Background service worker — messaging, metering, tab lifecycle
 * @module BackgroundScript
 */
// Chromium runs this as a service worker (importScripts); Firefox runs it as an event
// page whose manifest lists presets/storage/capture before this file.
if (typeof importScripts === 'function') importScripts('../presets.js', 'storage.js', 'capture.js');

const {
  DEFAULT_CONFIG,
  SCENARIO_PRESETS,
  LEVELING_PROFILES,
  SCENARIOS,
  AUDIO_PATHS,
  wantsCapture,
  migrateConfig,
  hostFromUrl,
  normalizeHost,
  applyScenario
} = self.DLPresets;

/** Latest meter reading per tab and source (frame or Best quality), merged on read. */
const meterLevels = new Map();
const lastPopupNotify = new Map();
/** A source that stopped reporting this long ago no longer counts (its media paused or ended). */
const METER_STALE_MS = 250;
const POPUP_METER_INTERVAL_MS = 33;

chrome.runtime.onInstalled.addListener(() => {
  pruneOrphanTabConfigs().catch(() => { });
});

chrome.runtime.onStartup.addListener(() => {
  pruneOrphanTabConfigs().catch(() => { });
});

/** When the SW wakes, re-apply the focused tab so badge/capture aren't stuck until popup. */
async function hydrateActiveTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab?.id != null) await applyConfigToTab(tab.id, { force: false });
  } catch (err) {
    console.warn('hydrateActiveTab', err);
  }
}

hydrateActiveTab();

/** Whitelist + clamp a config arriving by message; migrateConfig fills the rest. */
function sanitizeIncoming(msg) {
  return migrateConfig({
    enabled: !!msg.enabled,
    limitDB: Number.isFinite(msg.limitDB) ? Math.max(-60, Math.min(0, msg.limitDB)) : DEFAULT_CONFIG.limitDB,
    audioPath: AUDIO_PATHS.has(msg.audioPath) ? msg.audioPath : undefined,
    scenario: SCENARIOS.has(msg.scenario) ? msg.scenario : 'custom',
    limiterStrength: msg.limiterStrength,
    limiterRelease: msg.limiterRelease,
    levelingEnabled: typeof msg.levelingEnabled === 'boolean' ? msg.levelingEnabled : undefined,
    levelingProfile: Object.hasOwn(LEVELING_PROFILES, msg.levelingProfile ?? '') ? msg.levelingProfile : null,
    global: !!msg.global
  });
}

/** A settings file is untrusted: keep only well-formed site entries, normalized. */
function sanitizeImportedDomains(domains) {
  const out = {};
  for (const [host, cfg] of Object.entries(domains)) {
    const key = normalizeHost(host);
    if (!key || key.length > 253 || !/^[a-z0-9.-]+$/.test(key) || !cfg || typeof cfg !== 'object') continue;
    const { global: _g, captureEnabled: _c, ...rest } = migrateConfig(cfg);
    out[key] = rest;
  }
  return out;
}

/** Popup/content view of a tab: effective config + host + runtime capture state. */
async function tabState(tabId, cfg, hostHint = null) {
  const host = resolveHost(hostHint, null) || (tabId != null ? await tabHost(tabId) : null);
  const domains = await getDomainConfigs();
  return {
    tabId,
    ...cfg,
    host,
    domainSaved: !!(host && domains[host]),
    hqSupported: HQ_SUPPORTED,
    captureActive: tabId != null && activeCaptures.has(tabId),
    // Which tab really holds Best quality (null = none) — "on another tab" must not be a guess.
    hqTabId: hqOwner(),
    // Best quality failed to start here; the popup offers a retry instead of "on another tab".
    hqBlocked: tabId != null && captureBlocked.has(tabId),
    metering: tabId != null && isMetered(tabId)
  };
}

/** Effective config for a tab, pinning domain memory onto it so Enable/HQ follows without the popup. */
async function resolveAndPin(tabId, host) {
  const cfg = await getTabConfig(tabId, { host });
  // tabs.url is often opaque without host_permissions, so without this pin, Enable
  // only "appears" after the popup grants activeTab.
  if (cfg.enabled || wantsCapture(cfg)) await setTabConfig(tabId, cfg);
  return cfg;
}

/** Persist a tab's config to its scope (global or site memory), then apply it. */
async function saveAndApply(tabId, cfg) {
  await setTabConfig(tabId, cfg);
  if (cfg.global) {
    const { captureEnabled: _c, ...g } = cfg;
    await setGlobalConfig({ ...g, global: true });
  } else {
    const host = await tabHost(tabId);
    if (host) await setDomainConfig(host, cfg);
  }
  await applyConfigToTab(tabId, { force: true });
}

async function toggleEnabled(tabId) {
  const cfg = await getTabConfig(tabId);
  await saveAndApply(tabId, migrateConfig({ ...cfg, enabled: !cfg.enabled }));
}

async function cycleScenario(tabId) {
  const order = Object.keys(SCENARIO_PRESETS);
  const cfg = await getTabConfig(tabId);
  const next = order[(order.indexOf(cfg.scenario) + 1) % order.length];
  await saveAndApply(tabId, applyScenario(cfg, next));
}

/** Loudest live source of a tab (several frames, or a frame + Best quality, may report). */
function mergedLevel(tabId) {
  const sources = meterLevels.get(tabId);
  let db = -Infinity;
  let gainDB = 0;
  if (!sources) return { db, gainDB };
  const now = Date.now();
  for (const [key, s] of sources) {
    if (now - s.at > METER_STALE_MS) {
      sources.delete(key);
      continue;
    }
    if (s.db > db) db = s.db;
    if (s.gainDB < gainDB) gainDB = s.gainDB;
  }
  return { db, gainDB };
}

/** Message handlers: each returns the response (undefined = plain ack). */
const handlers = {
  async getConfig(msg, tabId) {
    if (tabId == null) return tabState(null, await getTabConfig(-1, { host: msg.host }), msg.host);
    return tabState(tabId, await resolveAndPin(tabId, msg.host), msg.host);
  },

  async pageReady(msg, tabId, sender) {
    if (tabId == null) return { success: false };
    // Only the top frame speaks for the tab's site: an embedded player (youtube.com inside a
    // news page) must not load or pin its own site memory onto the tab.
    if (sender.frameId) return { success: true, ...(await tabState(tabId, await getTabConfig(tabId))) };
    // Content script always knows its host; use that to restore domain memory immediately.
    const state = await tabState(tabId, await resolveAndPin(tabId, msg.host), msg.host);
    // Badge + capture/element after responding (avoid racing the content getConfig path)
    setTimeout(() => applyConfigToTab(tabId, { force: false })
      .catch(err => console.warn('pageReady apply failed', err)));
    return { success: true, ...state };
  },

  async setConfig(msg, tabId) {
    if (tabId == null) return { success: false };
    const nextConfig = sanitizeIncoming(msg);
    try {
      const prev = await getTabConfig(tabId);
      const wasGlobal = !!prev.global;
      // Track enables for soft review prompt
      if (!prev.enabled && nextConfig.enabled) {
        const { enableCount = 0 } = await chrome.storage.local.get('enableCount');
        await chrome.storage.local.set({ enableCount: enableCount + 1 });
      }

      await setTabConfig(tabId, nextConfig);

      if (nextConfig.global) {
        const { captureEnabled: _c, ...globalCfg } = nextConfig;
        await setGlobalConfig({ ...globalCfg, global: true });
      } else {
        await clearGlobalConfig();
        const host = resolveHost(msg.host, null) || (await tabHost(tabId));
        if (host) await setDomainConfig(host, nextConfig);
      }
      // Global on, or just turned off: every tab's effective config changed, refresh them all.
      if (nextConfig.global || wasGlobal) await rebalanceCaptures(tabId, { force: true, refreshAll: true });
      else await applyConfigToTab(tabId, { force: true });
    } catch (err) {
      console.warn('setConfig handler error', err);
    }
    return { success: true, ...(await tabState(tabId, await getTabConfig(tabId, { host: msg.host }), msg.host)) };
  },

  async forgetDomain(msg, tabId) {
    const host = msg.host || (tabId != null ? await tabHost(tabId) : null);
    await clearDomainConfig(host);
    if (tabId != null) await applyConfigToTab(tabId);
    return { success: true, host };
  },

  async importSettings(msg) {
    const p = msg.payload;
    if (!p || typeof p !== 'object') return { success: false, error: 'Invalid payload' };
    if (p.global_config && typeof p.global_config === 'object' && p.global_config.global) {
      const { captureEnabled: _c, ...g } = migrateConfig(p.global_config);
      await setGlobalConfig({ ...g, global: true });
    } else {
      await clearGlobalConfig();
    }
    if (p.domain_configs && typeof p.domain_configs === 'object') {
      // Merge: imported sites win, sites not in the file are kept.
      await setDomainConfigs({ ...(await getDomainConfigs()), ...sanitizeImportedDomains(p.domain_configs) });
    }
    await rebalanceCaptures(null, { refreshAll: true });
    return { success: true };
  },

  async markReviewSeen() {
    await chrome.storage.local.set({ [REVIEW_STORAGE_KEY]: { seen: true, at: Date.now() } });
    return { success: true };
  },

  async getReviewState() {
    const data = await chrome.storage.local.get([REVIEW_STORAGE_KEY, 'enableCount']);
    return { seen: !!data[REVIEW_STORAGE_KEY]?.seen, enableCount: data.enableCount || 0 };
  },

  // Sources only send these while a popup meters their tab (see onConnect below). The reply
  // tells them whether to keep going.
  async updateDB(msg, tabId, sender) {
    if (tabId == null) return { metering: false };
    const sources = meterLevels.get(tabId) ?? new Map();
    meterLevels.set(tabId, sources);
    const key = msg.tabId == null ? `frame:${sender.frameId ?? 0}` : 'hq';
    // Silence arrives as null: messages are JSON, which has no -Infinity.
    sources.set(key, { db: typeof msg.db === 'number' ? msg.db : -Infinity, gainDB: typeof msg.gainDB === 'number' ? msg.gainDB : 0, at: Date.now() });

    const now = Date.now();
    const ports = meterPorts.get(tabId);
    if (ports?.size && now - (lastPopupNotify.get(tabId) ?? 0) >= POPUP_METER_INTERVAL_MS) {
      lastPopupNotify.set(tabId, now);
      const level = mergedLevel(tabId);
      for (const port of ports) {
        try { port.postMessage(level); } catch (_) { /* popup closing */ }
      }
    }
    return { metering: isMetered(tabId) };
  },

  async getCurrentDB(_msg, tabId) {
    if (tabId == null) return { db: -Infinity, gainDB: 0 };
    if (leaseMetering(tabId)) applyMetering(tabId);
    return mergedLevel(tabId);
  },

  // The captured stream ended without us stopping it.
  async 'capture-ended'(msg) {
    if (Number.isInteger(msg.tabId)) await onCaptureEnded(msg.tabId);
  },

  // Used by the manual HQ e2e (tests/e2e/hq-manual.spec.mjs).
  async startTabCapture(_msg, tabId) {
    if (tabId == null) return { success: false };
    await runExclusive(() => startTabCapture(tabId));
    return { success: true };
  },

  async stopTabCapture(_msg, tabId) {
    if (tabId == null) return { success: false };
    await runExclusive(() => stopTabCapture(tabId));
    return { success: true };
  }
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const handler = Object.hasOwn(handlers, msg?.type) ? handlers[msg.type] : null;
  // Not ours (e.g. offscreen traffic) — don't hold the channel open.
  if (!handler) return;
  // Prefer explicit tabId (popup / offscreen / tests). Action popups have no sender.tab;
  // opening popup.html as a tab would otherwise steal the id. Content scripts never send one.
  const tabId = msg.tabId ?? sender.tab?.id ?? null;
  // State read by the handlers must reflect the offscreen document, not a freshly reset worker.
  captureStateReady
    .then(() => handler(msg, tabId, sender))
    .then(sendResponse, err => {
      console.error('bg message handler', err);
      sendResponse({ error: err.message });
    });
  return true;
});

/** Popup meter channel: `meter:<tabId>`. Open = the tab's sources meter, closed = they stop. */
chrome.runtime.onConnect.addListener(port => {
  const match = /^meter:(\d+)$/.exec(port.name);
  if (!match) return;
  const tabId = Number(match[1]);
  const ports = meterPorts.get(tabId) ?? new Set();
  meterPorts.set(tabId, ports);
  const wasMetered = ports.size > 0;
  ports.add(port);
  if (!wasMetered) applyMetering(tabId);
  port.onDisconnect.addListener(() => {
    ports.delete(port);
    if (ports.size) return;
    meterPorts.delete(tabId);
    applyMetering(tabId);
  });
});

chrome.commands?.onCommand?.addListener(async (command) => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id == null) return;
  if (command === 'toggle-enabled') await toggleEnabled(tab.id);
  else if (command === 'cycle-scenario') await cycleScenario(tab.id);
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  meterLevels.delete(tabId);
  lastPopupNotify.delete(tabId);
  await removeTabConfig(tabId);
  await onCaptureTabClosed(tabId);
});

// Prerender/instant swaps put a new tab id in place of the old one: carry the tab's session over.
chrome.tabs.onReplaced?.addListener(async (addedTabId, removedTabId) => {
  try {
    const key = `tab_cfg_${removedTabId}`;
    const data = await chrome.storage.local.get(key);
    if (data[key]) await setTabConfig(addedTabId, data[key]);
    await removeTabConfig(removedTabId);
    await onCaptureTabClosed(removedTabId);
    await applyConfigToTab(addedTabId);
  } catch (err) {
    console.warn('onReplaced failed', err);
  }
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  (async () => {
    await resolveAndPin(tabId);
    // Same path as setConfig — badge + capture/element soft-handoff (passive, do not steal active capture)
    await applyConfigToTab(tabId, { force: false });
  })().catch(err => console.warn('onActivated apply failed', err));
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  try {
    // No capture stop on status 'loading': SPA navigations (YouTube's next video) fire it too,
    // and the capture follows the tab across navigations anyway. If the new page shouldn't have
    // Best quality, the 'complete' apply below releases it.
    if (changeInfo.status === 'loading') meterLevels.delete(tabId);
    // Audible tab that wants HQ may claim Best quality if no tab is currently capturing
    if (typeof changeInfo.audible === 'boolean') {
      await rebalanceCaptures(changeInfo.audible ? tabId : null, { force: false });
      return;
    }
    if (changeInfo.status !== 'complete' && !changeInfo.url) return;
    // When Chrome exposes changeInfo.url, seed domain memory before apply
    // (often missing without host_permissions — content pageReady is the fallback).
    const hostHint = changeInfo.url ? hostFromUrl(changeInfo.url) : null;
    if (hostHint) await resolveAndPin(tabId, hostHint);
    await applyConfigToTab(tabId, { force: false });
  } catch (_) { /* ignore */ }
});
