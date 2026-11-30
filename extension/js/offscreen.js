/**
 * @file Offscreen document — Best quality (tabCapture) path
 * Loaded after presets.js (see offscreen.html). Runs at most one captured stream; the service
 * worker mirrors which tab that is and asks again (capture-state) whenever it restarts.
 * @module OffscreenAudioProcessor
 */

const { applyLeveling, applySafety, levelingProfileFor } = self.DLPresets;

const HANDLED = new Set(['start-capture', 'stop-capture', 'update-config', 'capture-state']);
const RESUME_TIMEOUT_MS = 1000;

class OffscreenAudioProcessor {
  /** @type {{tabId:number, stream:MediaStream, ctx:AudioContext, limiter:AudioWorkletNode, leveling:DynamicsCompressorNode, makeup:GainNode, safety:DynamicsCompressorNode}|null} */
  #session = null;
  /** Bumped by every start/stop: a start still awaiting getUserMedia knows it was superseded. */
  #generation = 0;
  #config = {
    enabled: false,
    limitDB: -20,
    limiterStrength: 'normal',
    levelingEnabled: false,
    levelingProfile: null,
    metering: false
  };

  constructor() {
    chrome.runtime.onMessage.addListener(this.#onMessage);
    window.addEventListener('pagehide', () => this.#stop());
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
            if (message.tabId == null || message.tabId === this.#session?.tabId) this.#stop();
            break;
          case 'update-config':
            this.#updateConfig(message.config);
            break;
          case 'capture-state':
            break;
        }
        sendResponse({ success: true, tabId: this.#session?.tabId ?? null });
      } catch (error) {
        console.error('Offscreen message handler error:', error);
        sendResponse({ error: error.message || String(error) });
      }
    })();
    // Must return true *synchronously* so sendResponse stays valid after awaits.
    return true;
  };

  /**
   * Build the new graph completely before touching the current one: if anything fails, the tab
   * that has Best quality now keeps it, protected, instead of nobody having it.
   */
  async #start(streamId, tabId, config) {
    const generation = ++this.#generation;
    if (config && typeof config === 'object') this.#config = { ...this.#config, ...config };

    const next = { tabId, stream: null, ctx: null, limiter: null, leveling: null, makeup: null, safety: null };
    try {
      next.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          mandatory: {
            chromeMediaSource: 'tab',
            chromeMediaSourceId: streamId
          }
        }
      });
      next.ctx = new AudioContext();
      await next.ctx.audioWorklet.addModule(chrome.runtime.getURL('js/limiter-processor.js'));

      // Worklet node first: if it can't be created, nothing has been routed yet.
      next.limiter = new AudioWorkletNode(next.ctx, 'limiter-processor');
      next.leveling = next.ctx.createDynamicsCompressor();
      next.makeup = next.ctx.createGain();
      next.safety = next.ctx.createDynamicsCompressor();
      next.limiter.port.onmessage = event => this.#handleMeter(next, event.data);

      // source → leveling → makeup → lookahead → safety → dest
      next.ctx.createMediaStreamSource(next.stream)
        .connect(next.leveling)
        .connect(next.makeup)
        .connect(next.limiter)
        .connect(next.safety)
        .connect(next.ctx.destination);
      this.#applyConfig(next);

      // The captured tab is silent locally while captured: a suspended context would mute it.
      // resume() never settles while autoplay is blocked; bounded so the start fails instead.
      if (next.ctx.state !== 'running') {
        await Promise.race([next.ctx.resume(), new Promise(resolve => setTimeout(resolve, RESUME_TIMEOUT_MS))]);
      }
      if (next.ctx.state !== 'running') throw new Error(`AudioContext is ${next.ctx.state}`);
      if (generation !== this.#generation) throw new Error('superseded by a newer start/stop');
    } catch (error) {
      this.#teardown(next);
      throw new Error(`Failed to start tab capture: ${error?.message || error}`, { cause: error });
    }

    const [track] = next.stream.getAudioTracks();
    // Fires when the stream ends without us stopping it (tab crashed, browser revoked it).
    track?.addEventListener('ended', () => this.#onEnded(next), { once: true });

    const previous = this.#session;
    this.#session = next;
    this.#teardown(previous);
  }

  #stop() {
    this.#generation++;
    const previous = this.#session;
    this.#session = null;
    this.#teardown(previous);
  }

  #teardown(session) {
    if (!session) return;
    session.stream?.getTracks().forEach(track => track.stop());
    session.ctx?.close().catch(() => { });
  }

  #onEnded(session) {
    if (this.#session !== session) return;
    this.#session = null;
    this.#teardown(session);
    chrome.runtime.sendMessage({ type: 'capture-ended', tabId: session.tabId }).catch(() => { });
  }

  #updateConfig(newConfig) {
    if (!newConfig || typeof newConfig !== 'object') return;
    this.#config = { ...this.#config, ...newConfig };
    this.#applyConfig(this.#session);
  }

  #applyConfig(session) {
    if (!session) return;
    const on = this.#config.enabled !== false;
    session.limiter.port.postMessage({ type: 'config', config: { ...this.#config, meter: !!this.#config.metering } });
    applyLeveling(session.leveling, session.makeup, on ? levelingProfileFor(this.#config) : null);
    applySafety(session.safety, on);
  }

  #handleMeter(session, { db, gain }) {
    if (this.#session !== session || !this.#config.metering) return;
    chrome.runtime.sendMessage({
      type: 'updateDB',
      db: Number.isFinite(db) ? db : null, // messages are JSON: silence travels as null
      gainDB: gain > 0 ? 20 * Math.log10(gain) : 0,
      tabId: session.tabId
    }).then(resp => {
      // The service worker says nobody is looking any more (lease expired while it slept).
      if (resp && resp.metering === false && this.#session === session) this.#updateConfig({ metering: false });
    }, () => { /* worker restarting */ });
  }
}

new OffscreenAudioProcessor();
