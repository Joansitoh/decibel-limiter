/**
 * @file Offscreen document — Best quality (tabCapture) path
 * Loaded after presets.js (see offscreen.html). Runs one independent audio graph per captured
 * tab; the service worker mirrors which tabs those are and asks again (capture-state) whenever
 * it restarts.
 * @module OffscreenAudioProcessor
 */

const { applyLeveling, applySafety, levelingProfileFor } = self.DLPresets;

const HANDLED = new Set(['start-capture', 'stop-capture', 'update-config', 'capture-state']);
const RESUME_TIMEOUT_MS = 1000;

/**
 * One captured tab. Each has its own AudioContext, so closing it frees everything at once and a
 * problem in one tab's graph can't touch another tab's sound.
 */
class CaptureSession {
  constructor(tabId, config) {
    this.tabId = tabId;
    this.config = { enabled: false, metering: false, ...config };
    /** Pure digital silence for a while: paused, or audio that never reaches the browser. */
    this.silent = false;
    this.closed = false;
  }

  async open(streamId) {
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId
        }
      }
    });
    if (this.closed) throw new Error('stopped while starting');
    const ctx = this.ctx = new AudioContext();
    await ctx.audioWorklet.addModule(chrome.runtime.getURL('js/limiter-processor.js'));

    // Worklet node first: if it can't be created, nothing has been routed yet.
    this.limiter = new AudioWorkletNode(ctx, 'limiter-processor');
    this.leveling = ctx.createDynamicsCompressor();
    this.makeup = ctx.createGain();
    this.safety = ctx.createDynamicsCompressor();
    this.limiter.port.onmessage = event => this.#onWorklet(event.data);

    // source → leveling → makeup → lookahead → safety → dest
    ctx.createMediaStreamSource(this.stream)
      .connect(this.leveling)
      .connect(this.makeup)
      .connect(this.limiter)
      .connect(this.safety)
      .connect(ctx.destination);
    this.applyConfig();

    // The captured tab is silent locally while captured: a suspended context would mute it.
    // resume() never settles while autoplay is blocked; bounded so the start fails instead.
    if (ctx.state !== 'running') {
      await Promise.race([ctx.resume(), new Promise(resolve => setTimeout(resolve, RESUME_TIMEOUT_MS))]);
    }
    if (ctx.state !== 'running') throw new Error(`AudioContext is ${ctx.state}`);
    if (this.closed) throw new Error('stopped while starting');

    // Fires when the stream ends without us stopping it (tab crashed, browser revoked it).
    this.stream.getAudioTracks()[0]?.addEventListener('ended', () => processor.onEnded(this), { once: true });
    // The system can suspend a running context (sleep, audio device gone): the tab would stay mute.
    ctx.addEventListener('statechange', () => {
      if (!this.closed && ctx.state !== 'running' && ctx.state !== 'closed') ctx.resume().catch(() => { });
    });
  }

  close() {
    this.closed = true;
    this.stream?.getTracks().forEach(track => track.stop());
    if (this.ctx && this.ctx.state !== 'closed') this.ctx.close().catch(() => { });
  }

  applyConfig(config = null) {
    if (config && typeof config === 'object') this.config = { ...this.config, ...config };
    if (!this.limiter) return;
    const on = this.config.enabled !== false;
    this.limiter.port.postMessage({
      type: 'config',
      config: { ...this.config, meter: !!this.config.metering, watchSilence: true }
    });
    applyLeveling(this.leveling, this.makeup, on ? levelingProfileFor(this.config) : null);
    applySafety(this.safety, on);
  }

  #onWorklet(data) {
    if (this.closed) return;
    if (typeof data.silent === 'boolean') {
      this.silent = data.silent;
      chrome.runtime.sendMessage({ type: 'capture-silent', tabId: this.tabId, silent: data.silent }).catch(() => { });
      return;
    }
    if (!this.config.metering) return;
    chrome.runtime.sendMessage({
      type: 'updateDB',
      db: Number.isFinite(data.db) ? data.db : null, // messages are JSON: silence travels as null
      gainDB: data.gain > 0 ? 20 * Math.log10(data.gain) : 0,
      tabId: this.tabId
    }).then(resp => {
      // The service worker says nobody is looking any more (lease expired while it slept).
      if (resp?.metering === false && !this.closed) this.applyConfig({ metering: false });
    }, () => { /* worker restarting */ });
  }
}

class OffscreenAudioProcessor {
  /** @type {Map<number, CaptureSession>} running, or still starting (so a stop can cancel it) */
  #sessions = new Map();
  /** @type {Set<CaptureSession>} */
  #running = new Set();

  constructor() {
    chrome.runtime.onMessage.addListener(this.#onMessage);
    window.addEventListener('pagehide', () => [...this.#sessions.keys()].forEach(id => this.#stop(id)));
  }

  #onMessage = (message, _sender, sendResponse) => {
    // Ignore other extension traffic (updateDB, pageReady…) so their senders aren't left hanging.
    if (!HANDLED.has(message?.type)) return;
    (async () => {
      try {
        switch (message.type) {
          case 'start-capture':
            await this.#start(message.streamId, message.tabId, message.config);
            break;
          case 'stop-capture':
            this.#stop(message.tabId);
            break;
          case 'update-config':
            this.#sessions.get(message.tabId)?.applyConfig(message.config);
            break;
          case 'capture-state':
            break;
        }
        sendResponse({ success: true, tabs: [...this.#running].map(({ tabId, silent }) => ({ tabId, silent })) });
      } catch (error) {
        console.error('Offscreen message handler error:', error);
        sendResponse({ error: error.message || String(error) });
      }
    })();
    // Must return true *synchronously* so sendResponse stays valid after awaits.
    return true;
  };

  async #start(streamId, tabId, config) {
    this.#stop(tabId);
    const session = new CaptureSession(tabId, config);
    this.#sessions.set(tabId, session);
    try {
      await session.open(streamId);
      this.#running.add(session);
    } catch (error) {
      session.close();
      if (this.#sessions.get(tabId) === session) this.#sessions.delete(tabId);
      throw new Error(`Failed to start tab capture: ${error?.message || error}`, { cause: error });
    }
  }

  #stop(tabId) {
    const session = this.#sessions.get(tabId);
    if (!session) return;
    this.#sessions.delete(tabId);
    this.#running.delete(session);
    session.close();
  }

  onEnded(session) {
    if (session.closed) return;
    this.#stop(session.tabId);
    chrome.runtime.sendMessage({ type: 'capture-ended', tabId: session.tabId }).catch(() => { });
  }
}

const processor = new OffscreenAudioProcessor();
