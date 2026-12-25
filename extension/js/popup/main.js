/**
 * Popup app orchestrator — wires events; UI/config live in sibling modules.
 */
import { readTheme } from './theme.js';
import {
  COACHMARK_STEPS,
  THEME_KEY,
  applyTheme,
  clampDB,
  METER_MIN_DB,
  METER_MAX_DB,
  WHATS_NEW_VERSION,
  WHATS_NEW_STORAGE_KEY,
  cacheElements,
  localize,
  setPathHelpOpen,
  setSettingsOpen,
  paintCeiling,
  applyEnableUI,
  applyPathUI,
  applyDomainChip,
  applyStatusLine,
  applyNotice,
  applyGlobalToggleUI,
  applyLevelingUI,
  updateThemeButtons,
  applyTuneUI,
  updateScenarioButtons,
  updatePathSelector,
  syncAllUI,
  bindTooltips,
  showCoachmarkStep,
  positionCoachmark,
  endCoachmark,
  isCoachmarkOpen,
  renderMeter,
  Plot,
  setGainVisible
} from './ui.js';
import {
  identifyActiveTab,
  readStoredConfig,
  persistConfig,
  retryCapture,
  requestTabStatus,
  requestCurrentDB
} from './config.js';

const {
  applyScenario,
  migrateConfig,
  wantsCapture
} = self.DLPresets;

/** How often the open popup re-reads the tab's state (capture started, DRM detected…). */
const STATUS_POLL_MS = 1500;
/** No level for this long: the media paused or ended (sources stop reporting then). */
const LEVEL_STALE_MS = 300;
/** The browser setting that makes DRM audio go through the browser again. Only an extension can link to these. */
const DRM_FLAG_URLS = {
  drm: 'chrome://flags/#enable-hardware-secure-decryption',
  drmEdge: 'edge://flags/#edge-playready-drm-win10'
};

class Popup {
  constructor() {
    this.tabId = null;
    this.host = null;
    this.domainSaved = false;
    this.captureActive = false;
    this.hqError = null;
    this.unreachable = false;
    /** false = our content script isn't on the page (tab older than the extension). */
    this.pageReached = null;
    this.config = migrateConfig({});
    this.currentDB = null;
    this.currentGainDB = null;
    this.plot = null;
    this.levelAt = -Infinity;
    this.lastRender = 0;
    this.displayedDB = null;
    this.dragging = false;
    this.elements = {};
    this.coachmarkStepIndex = 0;
    this.gainVisible = { value: false };
    this.saving = null;
    this.saveQueued = false;

    document.addEventListener('DOMContentLoaded', () => this.init());
  }

  async init() {
    this.elements = cacheElements();
    this.plot = new Plot(this.elements.plot);
    // Best quality is Chromium-only (tabCapture); elsewhere the element path is the only one.
    if (!chrome.tabCapture) this.hideHqUI();
    localize(this.elements);
    updateThemeButtons(this.elements);
    this.bindUIEvents();
    this.bindFader();
    await this.identifyTab();
    this.connectMeter();
    await this.loadConfig();
    await this.startWantedCapture();
    this.pollStatus();
    this.requestDB();
    this.startMeterLoop();
    this.checkWhatsNew();
    this.maybeShowReview();
  }

  hideHqUI() {
    const { pathStatus, pathSelector } = this.elements;
    [pathStatus, pathSelector, pathSelector.previousElementSibling, document.getElementById('pathNote')]
      .forEach(el => { el.hidden = true; });
  }

  uiCtx() {
    return {
      elements: this.elements,
      config: this.config,
      host: this.host,
      domainSaved: this.domainSaved,
      status: this.statusArgs(),
      hq: this.hqState()
    };
  }

  /** 'off' (not wanted) | 'active' | 'failed' | 'waiting' (wanted, not running yet) */
  hqState() {
    if (!wantsCapture(this.config)) return 'off';
    if (this.captureActive) return 'active';
    return this.hqError === 'failed' ? 'failed' : 'waiting';
  }

  /** The one thing worth telling the user now, or null. Most serious first. */
  notice() {
    if (!this.config.enabled) return null;
    // Edge plays DRM through PlayReady, which bypasses the browser whatever Chrome's flag says.
    if (this.unreachable) return navigator.userAgent.includes('Edg/') ? 'drmEdge' : 'drm';
    if (this.captureActive || !this.host) return null;
    if (this.pageReached === false) return 'reload';
    return this.hqState() === 'failed' ? 'failed' : null;
  }

  /**
   * Opening the popup invokes the extension on this tab, which is exactly what tabCapture needed
   * when the SW tried Best quality on its own (site memory, tab switch).
   */
  async startWantedCapture() {
    if (!['waiting', 'failed'].includes(this.hqState())) return;
    const resp = await retryCapture(this.tabId, this.host);
    if (resp) this.applyRuntime(resp);
  }

  async pollStatus() {
    const resp = this.saving ? null : await requestTabStatus(this.tabId, this.host);
    // A save that started meanwhile will bring fresher state than this answer.
    if (resp && !this.saving) this.applyRuntime(resp);
    setTimeout(() => this.pollStatus(), STATUS_POLL_MS);
  }

  /** Runtime state only: never touches the settings being edited. */
  applyRuntime(resp) {
    this.applyCaptureState(resp);
    applyPathUI(this.elements, this.config, this.hqState());
    applyStatusLine(this.elements, this.statusArgs(), true);
    applyNotice(this.elements, this.notice());
  }

  /** Runtime capture fields from a SW tab-state response. */
  applyCaptureState(resp) {
    this.captureActive = !!resp.captureActive;
    this.hqError = resp.hqError ?? null;
    this.unreachable = !!resp.unreachable;
    if (resp.pageReached !== undefined) this.pageReached = resp.pageReached;
  }

  statusArgs() {
    return {
      enabled: this.config.enabled,
      levelingEnabled: this.config.levelingEnabled,
      unprotected: ['drm', 'drmEdge', 'reload'].includes(this.notice())
    };
  }

  refreshUI() {
    syncAllUI(this.uiCtx());
    applyNotice(this.elements, this.notice());
  }

  async identifyTab() {
    const { tabId, host } = await identifyActiveTab();
    this.tabId = tabId;
    this.host = host;
    applyDomainChip(this.elements, {
      host: this.host,
      domainSaved: this.domainSaved,
      global: this.config.global
    });
  }

  async loadConfig() {
    const cfg = await readStoredConfig(this.tabId, this.host);
    this.config = migrateConfig(cfg);
    this.host = cfg.host || this.host || null;
    this.domainSaved = !!cfg.domainSaved;
    this.applyCaptureState(cfg);
    this.refreshUI();
  }

  /**
   * Coalesced save: one SW round-trip in flight, only the latest state queued.
   * Fader/slider drags fire per pixel; each save rebalances every tab in the SW.
   */
  saveConfig() {
    if (this.saving) {
      this.saveQueued = true;
      return this.saving;
    }
    this.saving = (async () => {
      try {
        do {
          this.saveQueued = false;
          this.config = migrateConfig(this.config);
          const resp = await persistConfig(this.tabId, this.config, this.host);
          // A newer edit is queued — this response is already stale.
          if (resp && !this.saveQueued) this.applySaveResponse(resp);
        } while (this.saveQueued);
      } finally {
        this.saving = null;
      }
    })();
    return this.saving;
  }

  applySaveResponse(resp) {
    this.host = resp.host || this.host;
    this.domainSaved = !!resp.domainSaved;
    this.applyCaptureState(resp);
    applyDomainChip(this.elements, {
      host: this.host,
      domainSaved: this.domainSaved,
      global: this.config.global
    });
    if (resp.audioPath && resp.audioPath !== this.config.audioPath) {
      this.config.audioPath = resp.audioPath;
      this.config.captureEnabled = !!resp.captureEnabled;
      updatePathSelector(this.elements, this.config.audioPath);
    }
    this.applyRuntime(resp);
  }

  setLimit(db) {
    const next = Math.round(clampDB(db));
    if (next === this.config.limitDB) return;
    this.config.limitDB = next;
    this.config.scenario = 'custom';
    paintCeiling(this.elements, this.config.limitDB);
    updateScenarioButtons(this.elements, 'custom');
    this.saveConfig();
  }

  toggleLeveling() {
    this.config.levelingEnabled = !this.config.levelingEnabled;
    this.config.scenario = 'custom';
    applyLevelingUI(this.elements, this.config.levelingEnabled);
    applyTuneUI(this.elements, this.config);
    applyStatusLine(this.elements, this.statusArgs(), true);
    updateScenarioButtons(this.elements, 'custom');
    this.saveConfig();
  }

  bindFader() {
    const { fader, plot, limitHandle } = this.elements;

    const setFromY = clientY => {
      const r = plot.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, 1 - (clientY - r.top) / r.height));
      this.setLimit(METER_MIN_DB + frac * (METER_MAX_DB - METER_MIN_DB));
    };

    fader.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      this.dragging = true;
      fader.setPointerCapture(e.pointerId);
      limitHandle.focus({ preventScroll: true });
      setFromY(e.clientY);
      e.preventDefault();
    });
    fader.addEventListener('pointermove', e => {
      if (this.dragging) setFromY(e.clientY);
    });
    const end = e => {
      if (!this.dragging) return;
      this.dragging = false;
      try { fader.releasePointerCapture(e.pointerId); } catch (_) { /* ignore */ }
    };
    fader.addEventListener('pointerup', end);
    fader.addEventListener('pointercancel', end);

    limitHandle.addEventListener('keydown', e => {
      const cur = this.config.limitDB;
      const step = e.shiftKey ? 5 : 1;
      let next = null;
      switch (e.key) {
        case 'ArrowUp':
        case 'ArrowRight': next = cur + step; break;
        case 'ArrowDown':
        case 'ArrowLeft': next = cur - step; break;
        case 'PageUp': next = cur + 5; break;
        case 'PageDown': next = cur - 5; break;
        case 'Home': next = METER_MIN_DB; break;
        case 'End': next = METER_MAX_DB; break;
      }
      if (next === null) return;
      e.preventDefault();
      this.setLimit(next);
    });
  }

  bindUIEvents() {
    const el = this.elements;

    el.mainToggle.addEventListener('click', () => {
      this.config.enabled = !this.config.enabled;
      this.config.captureEnabled = wantsCapture(this.config);
      applyEnableUI(el, this.config.enabled, true);
      applyStatusLine(el, this.statusArgs(), true);
      applyNotice(el, this.notice());
      this.saveConfig();
    });

    el.noticeAction?.addEventListener('click', async () => {
      const kind = this.notice();
      if (DRM_FLAG_URLS[kind]) {
        chrome.tabs.create({ url: DRM_FLAG_URLS[kind] });
      } else if (kind === 'reload') {
        await chrome.tabs.reload(this.tabId);
        window.close();
      } else if (kind === 'failed') {
        await this.startWantedCapture();
      }
    });

    el.infoButton?.addEventListener('click', () => setSettingsOpen(el, true));
    el.tuneButton.addEventListener('click', () => setSettingsOpen(el, true));
    el.closeSettings?.addEventListener('click', () => setSettingsOpen(el, false));

    const closePathHelp = () => setPathHelpOpen(el, false);
    el.pathStatus.addEventListener('click', () => setPathHelpOpen(el, true));
    el.pathHelpClose?.addEventListener('click', closePathHelp);
    el.pathHelpGotIt?.addEventListener('click', closePathHelp);
    el.pathHelpScrim?.addEventListener('click', closePathHelp);

    el.coachmarkNext?.addEventListener('click', () => this.advanceCoachmark());
    el.coachmarkSkip?.addEventListener('click', () => this.skipCoachmark());
    // Escape skips the tour, like closing any dialog.
    document.addEventListener('keydown', e => {
      if (e.key !== 'Escape' || !isCoachmarkOpen(el)) return;
      e.preventDefault();
      e.stopPropagation();
      this.skipCoachmark();
    }, true);
    window.addEventListener('resize', () => positionCoachmark(el, this.coachmarkStepIndex));

    el.scenarioSelector?.addEventListener('click', e => {
      const btn = e.target.closest('[data-scenario]');
      if (!btn) return;
      this.config = applyScenario(this.config, btn.dataset.scenario);
      this.refreshUI();
      this.saveConfig();
    });

    const setTheme = choice => {
      try { localStorage.setItem(THEME_KEY, choice); } catch (_) { /* ignore */ }
      applyTheme(choice);
      updateThemeButtons(el);
    };
    el.themeSelector?.addEventListener('click', e => {
      const btn = e.target.closest('[data-theme-choice]');
      if (btn) setTheme(btn.dataset.themeChoice);
    });

    el.pathSelector?.addEventListener('click', e => {
      const btn = e.target.closest('[data-path]');
      if (!btn) return;
      // Path is independent of the scenario.
      this.config.audioPath = btn.dataset.path;
      this.config.captureEnabled = wantsCapture(this.config);
      updatePathSelector(el, this.config.audioPath);
      applyPathUI(el, this.config, this.hqState());
      applyStatusLine(el, this.statusArgs(), true);
      this.saveConfig();
    });

    el.tuneInputs.forEach(input => input.addEventListener('input', () => {
      const key = input.dataset.tune;
      this.config[key] = Number(input.value);
      if (key === 'limiterRelease') this.config.limiterStrength = 'custom';
      this.config.scenario = 'custom';
      applyTuneUI(el, this.config);
      updateScenarioButtons(el, 'custom');
      this.saveConfig();
    }));

    el.globalToggle?.addEventListener('click', () => {
      this.config.global = !this.config.global;
      applyGlobalToggleUI(el, this.config.global);
      applyDomainChip(el, {
        host: this.host,
        domainSaved: this.domainSaved,
        global: this.config.global
      });
      this.saveConfig();
    });

    el.evenVolumeToggle?.addEventListener('click', () => this.toggleLeveling());

    el.forgetDomain?.addEventListener('click', async () => {
      await chrome.runtime.sendMessage({ type: 'forgetDomain', tabId: this.tabId, host: this.host });
      await this.loadConfig();
    });

    const flashBtn = (btn, ok, detail) => {
      if (!btn) return;
      const prev = btn.dataset.labelPrev || btn.textContent;
      btn.dataset.labelPrev = prev;
      btn.title = detail || '';
      btn.textContent = ok ? '✓' : '!';
      btn.disabled = !!ok;
      setTimeout(() => {
        btn.textContent = prev;
        btn.disabled = false;
      }, 1400);
    };

    el.exportBtn?.addEventListener('click', async () => {
      const btn = el.exportBtn;
      try {
        // Popup can read storage directly — no dependency on the service worker.
        const data = await chrome.storage.local.get(['global_config', 'domain_configs']);
        const payload = {
          version: 1,
          exportedAt: new Date().toISOString(),
          theme: readTheme(),
          global_config: data.global_config ?? null,
          domain_configs: data.domain_configs ?? {}
        };
        const json = JSON.stringify(payload, null, 2);
        const stamp = new Date().toISOString().slice(0, 10);
        const filename = `decibel-limiter-settings-${stamp}.json`;
        const url =
          'data:application/json;charset=utf-8,' + encodeURIComponent(json);

        if (chrome.downloads?.download) {
          await new Promise((resolve, reject) => {
            chrome.downloads.download(
              { url, filename, saveAs: true },
              id => {
                const err = chrome.runtime.lastError;
                if (err) reject(new Error(err.message));
                else if (id == null) reject(new Error('Download blocked'));
                else resolve(id);
              }
            );
          });
        } else {
          const a = document.createElement('a');
          a.href = url;
          a.download = filename;
          a.style.display = 'none';
          document.body.appendChild(a);
          a.click();
          a.remove();
        }
        flashBtn(btn, true);
      } catch (err) {
        console.warn('Export failed', err);
        flashBtn(btn, false, String(err?.message || err));
      }
    });

    el.importBtn?.addEventListener('click', () => el.importFile?.click());
    el.importFile?.addEventListener('change', async () => {
      const file = el.importFile.files?.[0];
      if (!file) return;
      const btn = el.importBtn;
      try {
        const text = await file.text();
        const payload = JSON.parse(text);
        if (!payload || typeof payload !== 'object') throw new Error('Invalid file');
        // SW validates, writes storage and pushes the result to open tabs.
        const resp = await chrome.runtime.sendMessage({ type: 'importSettings', payload });
        if (!resp?.success) throw new Error(resp?.error || 'Import failed');
        if (['auto', 'light', 'dark'].includes(payload.theme)) setTheme(payload.theme);
        await this.loadConfig();
        flashBtn(btn, true);
      } catch (err) {
        console.warn('Import failed', err);
        flashBtn(btn, false, String(err?.message || err));
      }
      el.importFile.value = '';
    });

    const dismissReview = () => {
      chrome.runtime.sendMessage({ type: 'markReviewSeen' });
      if (el.reviewPrompt) el.reviewPrompt.hidden = true;
    };
    el.reviewDismiss?.addEventListener('click', dismissReview);
    document.getElementById('reviewDismissBackdrop')?.addEventListener('click', dismissReview);
    el.reviewLink?.addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'markReviewSeen' });
    });

    bindTooltips();
  }

  /**
   * Meter channel to the SW: while it is open the tab's sources report levels; once the popup
   * closes they stop (they used to stream ~40 messages/s per media element all the time).
   * The popup never registers runtime.onMessage, so it can't hijack anyone's replies.
   */
  connectMeter() {
    let port;
    try {
      port = chrome.runtime.connect({ name: `meter:${this.tabId}` });
    } catch (_) {
      return;
    }
    port.onMessage.addListener(msg => this.applyLevel(msg));
    // The SW restarted (or is updating): reconnect while this popup is open.
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      setTimeout(() => this.connectMeter(), 250);
    });
  }

  /** Levels arrive as JSON, where silence (-Infinity) becomes null. */
  applyLevel(msg) {
    if (!msg) return;
    this.levelAt = performance.now();
    if ('db' in msg) this.currentDB = typeof msg.db === 'number' ? msg.db : -Infinity;
    if (typeof msg.gainDB === 'number') this.currentGainDB = msg.gainDB;
    if (this.config.enabled) this.plot.add(typeof msg.inDb === 'number' ? msg.inDb : -Infinity, this.currentDB ?? -Infinity);
  }

  async checkWhatsNew() {
    const data = await chrome.storage.local.get(WHATS_NEW_STORAGE_KEY);
    if (data[WHATS_NEW_STORAGE_KEY] === WHATS_NEW_VERSION) return;
    setSettingsOpen(this.elements, false);
    this.coachmarkStepIndex = -1;
    this.showCoachmark();
  }

  async maybeShowReview() {
    const resp = await chrome.runtime.sendMessage({ type: 'getReviewState' });
    if (!resp || resp.seen || (resp.enableCount || 0) < 5) return;
    if (this.elements.reviewPrompt) this.elements.reviewPrompt.hidden = false;
  }

  showCoachmark() {
    showCoachmarkStep({
      elements: this.elements,
      coachmarkStepIndex: this.coachmarkStepIndex,
      setSettingsOpenFn: open => setSettingsOpen(this.elements, open)
    });
    if (this.coachmarkStepIndex >= 0) {
      requestAnimationFrame(() => positionCoachmark(this.elements, this.coachmarkStepIndex));
    }
  }

  advanceCoachmark() {
    this.coachmarkStepIndex += 1;
    this.showCoachmark();
  }

  skipCoachmark() {
    this.coachmarkStepIndex = COACHMARK_STEPS.length;
    endCoachmark(this.elements, open => setSettingsOpen(this.elements, open));
  }

  async requestDB() {
    this.applyLevel(await requestCurrentDB(this.tabId));
  }

  startMeterLoop() {
    const step = (now) => {
      requestAnimationFrame(step);
      const isActive = this.config.enabled;
      const live = isActive && now - this.levelAt < LEVEL_STALE_MS;
      const raw = live ? this.currentDB : null;
      let target = (raw === null || !isFinite(raw)) ? null : raw;
      if (target === null) this.displayedDB = null;
      else if (this.displayedDB === null || !isFinite(this.displayedDB)) this.displayedDB = target;
      else if (target > this.displayedDB) this.displayedDB = target;
      else {
        const dt = now - (this.lastRender || now);
        this.displayedDB = Math.max(target, this.displayedDB - (dt / 1000) * 45);
      }
      this.lastRender = now;
      renderMeter(this.elements, {
        displayDB: this.displayedDB,
        isActive: live,
        currentGainDB: this.currentGainDB,
        setGainVisible: show => setGainVisible(this.elements, this.gainVisible, show)
      });
      this.plot.tick(now, this.config.limitDB, live);
    };
    requestAnimationFrame(step);
  }
}

new Popup();
