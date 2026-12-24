/**
 * @file Content script — element-path limiting (Fullscreen-friendly path, and the protection of
 * tabs that want Best quality before the browser allows capturing them).
 * Runs after presets.js in every frame, so embedded players are covered too.
 * @module ContentScript
 */

const { applyLeveling, applySafety, levelingProfileFor } = self.DLPresets;

/**
 * Gecko: createMediaElementSource() marks the element audio-captured and
 * HTMLMediaElement.setMediaKeys() then throws NotSupportedError, so DRM players
 * (Prime Video, Netflix…) fail to start. Capturing after keys are attached is allowed.
 * getBrowserInfo is Firefox-only.
 */
const CAPTURE_BLOCKS_EME = typeof browser !== 'undefined'
  && typeof browser.runtime?.getBrowserInfo === 'function';

/** Media events that (re)try wiring a not-yet-wired element. */
const WIRE_EVENTS = CAPTURE_BLOCKS_EME
  ? ['play', 'playing', 'canplay', 'timeupdate']
  : ['play', 'playing'];

/** A player that just resumed after a pause still looks silent for a moment: confirm before warning. */
const UNREACHABLE_CONFIRM_MS = 2500;

/** Only the top frame speaks for the tab's site (site memory, pageReady). */
const IS_TOP_FRAME = window === window.top;

function safe(fn) {
  try { fn(); } catch (err) { console.error(err); }
}

/** After the extension is updated or reloaded, this script is orphaned and chrome.* throws. */
function extensionAlive() {
  try {
    return !!chrome.runtime?.id;
  } catch (_) {
    return false;
  }
}

class Limiter {
  #audioCtx = null;
  /** Resolves true once the limiter worklet is loaded in #audioCtx, false if it can't be. */
  #workletReady = null;
  #failed = false;
  /** @type {Set<{el: HTMLMediaElement, silent: boolean, limiter: AudioWorkletNode, leveling: DynamicsCompressorNode, makeup: GainNode, safety: DynamicsCompressorNode}>} */
  #graphs = new Set();
  /** Elements claimed for wiring. MediaElementSource can't be undone, so this only grows. */
  #processed = new WeakSet();
  /** Claimed elements waiting for the AudioContext to run (wiring into a suspended one mutes them). */
  #pending = new Set();
  /** In-flight wiring, so a handoff push can answer once the graphs exist. */
  #wiring = new Set();
  /** Elements that fired `encrypted` (DRM) — Gecko-only bookkeeping. */
  #encrypted = new WeakSet();
  /** Elements seen playing with DRM keys attached (#checkReachability). Pages rarely have more than one. */
  #drmElements = new Set();
  /** Any `encrypted` seen on this page: elements without MediaKeys may get them later. */
  #emePage = false;
  #config = {
    enabled: false,
    limitDB: -20,
    limiterStrength: 'normal',
    levelingEnabled: false,
    levelingProfile: null
  };
  /** Runtime: this tab is being captured, so element graphs stay transparent. */
  #captureActive = false;
  /** Runtime: the capture has heard nothing but digital silence for a while. */
  #captureSilent = false;
  /** Last verdict sent to the worker, see #checkReachability. */
  #unreachable = false;
  #unreachableTimer = null;
  /** This player made its window fullscreen through the worker. */
  #windowFullscreen = false;
  /** A popup is showing this tab's meter. */
  #metering = false;
  /** Last state applied: limiting live on the element path (enabled and not owned by HQ). */
  #live = false;
  #observer = null;
  #observedRoots = new WeakSet();
  #toastTimer = null;
  /** Aborting it removes every listener this script added (orphaned script cleanup). */
  #listeners = new AbortController();

  init() {
    const opts = { capture: true, signal: this.#listeners.signal };
    window.addEventListener('click', this.#onGesture, opts);
    window.addEventListener('keydown', this.#onGesture, opts);
    // Media events don't bubble, but the capture phase sees every light-DOM element, including
    // ones the observer never scanned. Shadow-DOM elements get per-element listeners instead.
    WIRE_EVENTS.forEach(t => window.addEventListener(t, this.#onMediaEvent, opts));
    // `encrypted` doesn't bubble; capture phase still sees it (light DOM only — see #watchElement).
    if (CAPTURE_BLOCKS_EME) window.addEventListener('encrypted', this.#onEncrypted, opts);
    if (IS_TOP_FRAME) document.addEventListener('fullscreenchange', this.#onFullscreen, opts);
    // timeupdate: a player may attach its DRM keys after it started playing, which fires nothing.
    ['playing', 'timeupdate', 'pause', 'ended', 'emptied', 'volumechange'].forEach(t =>
      window.addEventListener(t, ({ target }) => {
        this.#noteDrm(target);
        this.#checkReachability();
      }, opts));
    chrome.runtime.onMessage.addListener(this.#onMessage);
    this.#requestConfig();
  }

  /** @returns {Promise<void>} settles when elements wired by this update are in the graph */
  updateConfig(config) {
    const {
      enabled, limitDB, limiterStrength, limiterRelease,
      captureActive, captureSilent, levelingEnabled, levelingProfile, metering
    } = config;

    if (typeof enabled === 'boolean') this.#config.enabled = enabled;
    if (typeof limitDB === 'number') this.#config.limitDB = limitDB;
    if (typeof limiterStrength === 'string') this.#config.limiterStrength = limiterStrength;
    if (Number.isFinite(limiterRelease)) this.#config.limiterRelease = limiterRelease;
    if (typeof levelingEnabled === 'boolean') this.#config.levelingEnabled = levelingEnabled;
    if (levelingProfile !== undefined) this.#config.levelingProfile = levelingProfile;
    if (typeof captureActive === 'boolean') this.#captureActive = captureActive;
    if (typeof captureSilent === 'boolean') this.#captureSilent = captureSilent;
    if (typeof metering === 'boolean') this.#metering = metering;

    this.#graphs.forEach(g => this.#applyGraph(g));

    const live = this.#config.enabled && !this.#captureActive;
    // Full DOM walk only on the off→live edge: pushes arrive on every tab event, and new media
    // after that is found by the observer and the window-level media listeners.
    if (live && !this.#live) {
      this.#observe(document.documentElement);
      this.#scanDom(document);
    }
    this.#live = live;
    this.#checkReachability();
    return Promise.allSettled([...this.#wiring]).then(() => { });
  }

  /**
   * Live: limiter on, leveling per profile, safety net on. Otherwise every node is transparent:
   * protection off, or this tab captured by Best quality (never limit twice).
   * ponytail: MediaElementSource can't be undone, so bypassed graphs stay wired until reload.
   */
  #applyGraph(g) {
    const live = this.#config.enabled && !this.#captureActive;
    g.limiter.port.postMessage({
      type: 'config',
      config: { ...this.#config, enabled: live, meter: live && this.#metering, watchSilence: live }
    });
    applyLeveling(g.leveling, g.makeup, live ? levelingProfileFor(this.#config) : null);
    applySafety(g.safety, live);
  }

  /**
   * Hardware DRM (Widevine L1 / PlayReady, on by default in Chrome 143+ on Windows) plays its sound
   * from a Media Foundation process straight to the sound card: tab capture and Web Audio both get
   * digital silence while the user hears full volume. No extension can limit that, so say so
   * instead of showing "HQ". Verdict: a DRM element plays audibly, yet its path hears only zeros.
   * Once reached it holds through pauses (people pause to look at the popup) until sound arrives.
   */
  #checkReachability(confirmed = false) {
    if (!extensionAlive()) return;
    this.#drmElements.forEach(el => { if (!el.isConnected) this.#drmElements.delete(el); });
    const audible = el => !el.paused && !el.ended && !el.muted && el.volume > 0 && !!el.mediaKeys;
    const suspect = this.#unreachable ? el => el.isConnected && !!el.mediaKeys : audible;
    const unreachable = this.#config.enabled && (this.#captureActive
      ? this.#captureSilent && [...this.#drmElements].some(suspect)
      : [...this.#graphs].some(g => g.silent && suspect(g.el)));
    if (!unreachable || confirmed) {
      clearTimeout(this.#unreachableTimer);
      this.#unreachableTimer = null;
    }
    if (unreachable === this.#unreachable) return;
    if (unreachable && !confirmed) {
      this.#unreachableTimer ??= setTimeout(() => this.#checkReachability(true), UNREACHABLE_CONFIRM_MS);
      return;
    }
    this.#unreachable = unreachable;
    chrome.runtime.sendMessage({ type: 'mediaReachability', unreachable }).catch(() => { });
  }

  /** Captured tab: Chrome keeps player fullscreen inside the window, so ask for the window too. */
  #onFullscreen = async () => {
    const on = !!document.fullscreenElement;
    if (!extensionAlive() || (on ? !this.#captureActive : !this.#windowFullscreen)) return;
    this.#windowFullscreen = on;
    const resp = await chrome.runtime.sendMessage({ type: 'playerFullscreen', on }).catch(() => null);
    if (on && !resp?.success && document.fullscreenElement) this.#showFullscreenHint();
  };

  /** Created on first use only: an idle AudioContext still holds an audio output stream. */
  #ensureContext() {
    if (this.#audioCtx || this.#failed) return this.#audioCtx;
    try {
      const ctx = new AudioContext();
      this.#audioCtx = ctx;
      this.#workletReady = ctx.audioWorklet
        .addModule(chrome.runtime.getURL('js/limiter-processor.js'))
        .then(() => true, err => {
          // Strict page CSPs can block the worklet: then elements are left untouched (audible,
          // unprotected) instead of routed into a graph that can't output anything.
          console.warn('Decibel Limiter: limiter worklet unavailable on this page', err);
          this.#failed = true;
          return false;
        });
      ctx.addEventListener('statechange', () => {
        if (ctx.state === 'running') this.#flushPending();
      });
    } catch (err) {
      console.warn('Decibel Limiter: AudioContext unavailable', err);
      this.#failed = true;
    }
    return this.#audioCtx;
  }

  #onGesture = () => {
    if (!extensionAlive()) return this.#orphan();
    if (this.#audioCtx?.state === 'suspended') this.#audioCtx.resume().catch(() => { });
  };

  #onMediaEvent = event => {
    if (!extensionAlive()) return this.#orphan();
    this.#noteDrm(event.target);
    this.#connectElement(event.target);
  };

  #noteDrm(el) {
    if (el instanceof HTMLMediaElement && el.mediaKeys) this.#drmElements.add(el);
  }

  /**
   * The extension was updated or reloaded: this copy can no longer talk to it. Stop finding
   * new media, but leave existing graphs as they are — the page keeps the protection it had
   * until it reloads, rather than going loud mid-playback.
   */
  #orphan() {
    this.#listeners.abort();
    this.#observer?.disconnect();
    this.#pending.clear();
  }

  #showFullscreenHint() {
    const ID = 'dl-fullscreen-hint';
    const host = document.fullscreenElement ?? document.body ?? document.documentElement;
    let toast = document.getElementById(ID);
    if (!toast) {
      toast = document.createElement('div');
      toast.id = ID;
      toast.setAttribute('role', 'status');
      toast.textContent = chrome.i18n.getMessage('fullscreenHint');
      toast.style.cssText = [
        'position:fixed', 'left:50%', 'bottom:24px', 'translate:-50% 0',
        'margin:0', 'padding:12px 18px', 'border:none', 'border-radius:10px',
        'max-width:min(420px, 90vw)', 'background:#191a20', 'color:#eef0f5',
        'font:500 13px/1.45 system-ui, sans-serif', 'text-align:center',
        'box-shadow:0 8px 28px rgba(0,0,0,0.45)', 'z-index:2147483647',
        'pointer-events:none'
      ].join(';');
    }
    if (toast.parentElement !== host) host.appendChild(toast);
    clearTimeout(this.#toastTimer);
    this.#toastTimer = setTimeout(() => toast.remove(), 5000);
  }

  #canWireNow(el) {
    return this.#config.enabled && !this.#captureActive && this.#safeToCapture(el) && this.#hasAudibleSource(el);
  }

  #connectElement(el) {
    if (!(el instanceof HTMLMediaElement) || this.#processed.has(el)) return;
    if (!this.#canWireNow(el)) return; // media events retry later
    if (!this.#ensureContext()) return;
    this.#processed.add(el);
    const job = this.#workletReady.then(ok => {
      // Worklet blocked: leave the element alone for good (claimed, so no retries).
      if (ok) this.#wireWhenRunning(el);
    }).finally(() => this.#wiring.delete(job));
    this.#wiring.add(job);
  }

  /**
   * An element routed into a suspended AudioContext plays silence. Wait until the context runs
   * (autoplay allowed, or the next gesture resumes it) instead of muting the page.
   */
  #wireWhenRunning(el) {
    if (this.#audioCtx.state === 'running') {
      this.#wireElement(el);
      return;
    }
    this.#pending.add(el);
    this.#audioCtx.resume().catch(() => { });
  }

  #flushPending() {
    const ready = [...this.#pending];
    this.#pending.clear();
    ready.forEach(el => this.#wireElement(el));
  }

  #wireElement(el) {
    if (!this.#canWireNow(el)) {
      // State flipped while the worklet loaded: un-claim so a later enable / HQ release can wire it.
      this.#processed.delete(el);
      this.#watchElement(el);
      return;
    }
    const ctx = this.#audioCtx;
    try {
      // Every node first, the MediaElementSource last: once it exists the element only plays
      // through this graph, so nothing that can still throw may come after it.
      const limiter = new AudioWorkletNode(ctx, 'limiter-processor');
      const leveling = ctx.createDynamicsCompressor();
      const makeup = ctx.createGain();
      const safety = ctx.createDynamicsCompressor();
      const source = ctx.createMediaElementSource(el);

      // source → leveling → makeup → lookahead limiter → safety → dest
      source.connect(leveling).connect(makeup).connect(limiter).connect(safety).connect(ctx.destination);
      const graph = { el, limiter, leveling, makeup, safety, silent: false };
      limiter.port.onmessage = ({ data }) => {
        if (typeof data.silent !== 'boolean') return this.#handleMeter(data);
        graph.silent = data.silent;
        this.#checkReachability();
      };
      this.#graphs.add(graph);
      this.#applyGraph(graph);
      this.#unwatchElement(el);
    } catch (_) {
      // The page already routes this element through its own MediaElementSource: leave it alone.
    }
  }

  /**
   * createMediaElementSource() outputs silence for cross-origin media fetched without CORS, so
   * wiring it would mute the element. Those (and elements with no source yet) are left alone;
   * blob: (MSE players), same-origin and CORS-enabled media are safe.
   */
  #hasAudibleSource(el) {
    if (el.srcObject) return true;
    const src = el.currentSrc || el.src;
    if (!src) return false;
    let url;
    try {
      url = new URL(src, location.href);
    } catch (_) {
      return false;
    }
    if (url.protocol === 'blob:' || url.protocol === 'data:') return true;
    return url.origin === location.origin || el.crossOrigin !== null;
  }

  /**
   * Gecko only: is capturing `el` now guaranteed not to break a later setMediaKeys()?
   * - MediaKeys already attached → yes (Gecko allows audio capture of EME media).
   * - DRM seen on the element or page → wait for its MediaKeys.
   * - HAVE_FUTURE_DATA without `encrypted` → clear media. Gecko dispatches `encrypted`
   *   right after `loadedmetadata`, so HAVE_METADATA alone is too early to tell.
   */
  #safeToCapture(el) {
    if (!CAPTURE_BLOCKS_EME || el.mediaKeys) return true;
    if (this.#emePage || this.#encrypted.has(el)) return false;
    return el.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA;
  }

  #onEncrypted = event => {
    this.#emePage = true;
    if (event.target instanceof HTMLMediaElement) this.#encrypted.add(event.target);
  };

  /** One pass over the subtree; descends into (and observes) open shadow roots. */
  #scanDom(root) {
    if (!root) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    for (let node = root; node; node = walker.nextNode()) {
      if (node instanceof HTMLMediaElement) {
        this.#watchElement(node);
        this.#connectElement(node);
      }
      if (node.shadowRoot) {
        this.#observe(node.shadowRoot);
        safe(() => this.#scanDom(node.shadowRoot));
      }
    }
  }

  #watchElement(el) {
    if (this.#processed.has(el)) return;
    const opts = { capture: true, signal: this.#listeners.signal };
    // Same listener reference → re-watching is a no-op. Removed once wired. Needed for
    // shadow-DOM elements, whose media events never reach the window listeners.
    WIRE_EVENTS.forEach(t => el.addEventListener(t, this.#onMediaEvent, opts));
    // Window capture misses `encrypted` inside shadow roots; listen on the element too.
    if (CAPTURE_BLOCKS_EME) el.addEventListener('encrypted', this.#onEncrypted, opts);
  }

  #unwatchElement(el) {
    WIRE_EVENTS.forEach(t => el.removeEventListener(t, this.#onMediaEvent, true));
    if (CAPTURE_BLOCKS_EME) el.removeEventListener('encrypted', this.#onEncrypted, true);
  }

  /** Document and every open shadow root found: a document observer can't see inside those. */
  #observe(root) {
    if (!root || this.#observedRoots.has(root)) return;
    this.#observedRoots.add(root);
    this.#observer ??= new MutationObserver(muts => {
      if (!this.#live) return;
      for (const m of muts) {
        for (const node of m.addedNodes) {
          if (node.nodeType === Node.ELEMENT_NODE) this.#scanDom(node);
        }
      }
    });
    safe(() => this.#observer.observe(root, { childList: true, subtree: true }));
  }

  #handleMeter({ db, gain }) {
    if (!this.#metering || !this.#live) return;
    if (!extensionAlive()) return this.#orphan();
    chrome.runtime.sendMessage({
      type: 'updateDB',
      db: Number.isFinite(db) ? db : null, // messages are JSON: silence travels as null
      gainDB: gain > 0 ? 20 * Math.log10(gain) : 0
    }).then(resp => {
      // The service worker says nobody is looking any more (lease expired while it slept).
      if (resp?.metering === false) this.updateConfig({ metering: false });
    }, () => { /* worker restarting */ });
  }

  #onMessage = (msg, _sender, sendResponse) => {
    if (msg?.type === 'ping') {
      sendResponse({ alive: true });
      return;
    }
    if (msg?.type !== 'setConfig') return;
    // Answer once newly wired graphs exist: the worker waits for that before releasing this
    // tab's capture on a Best quality handoff (bounded by its own timeout).
    this.updateConfig(msg).then(() => sendResponse({ success: true }));
    return true;
  };

  async #requestConfig() {
    // Pass hostname — background often cannot read tab.url without host_permissions.
    // Subframes ask for the tab's config without a host: an embedded player's site must not
    // decide (or overwrite) the tab's site memory.
    const msg = IS_TOP_FRAME ? { type: 'pageReady', host: location.hostname || '' } : { type: 'getConfig' };
    try {
      const resp = await chrome.runtime.sendMessage(msg);
      if (resp && !resp.error && resp.success !== false) this.updateConfig(resp);
    } catch (_) {
      // Worker unreachable right now: the next setConfig push configures this frame.
    }
  }
}

new Limiter().init();
