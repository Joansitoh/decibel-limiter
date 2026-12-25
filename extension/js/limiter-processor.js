/**
 * @file The whole sound engine, in one AudioWorkletProcessor on the audio rendering thread. The
 * node reads the input, delays it by the lookahead, and writes the gain-adjusted result.
 *
 * Why lookahead: a limiter that reacts only *after* seeing a loud sample always lets that sample
 * through before the gain catches up ("gets loud, then backs off"). Here the gain a block needs is
 * known, and already reached, before that block is played.
 *
 * Why not only peaks: a scream and calm speech can share the same peak and sound 15 dB apart. So
 * three things ask for a gain and the lowest wins: the peak ceiling, a cap on sustained loudness
 * (RMS), and Even volume. One gain, one node: nothing after it can push the sound over the ceiling
 * (a native DynamicsCompressor adds automatic makeup gain and did exactly that until 1.6.1).
 * @module LimiterProcessor
 */

/** Exact zeros for this long = nothing is arriving. Real soundtracks keep some noise in quiet scenes. */
const SILENCE_SECONDS = 4;

/** Lookahead delay in render quanta: ~21 ms @48kHz. Audio and video stay in sync for the eye. */
const LOOKAHEAD_BLOCKS = 8;
/** Same delay in time at any sample rate (a 96 kHz context has blocks half as long). */
const LOOKAHEAD_SECONDS = 0.0213;

/** Even volume aims this far under the ceiling (RMS): room for the peaks of normal speech. */
const LEVEL_TARGET_BELOW_CEILING_DB = 6;
/** Under this level Even volume never turns the sound up: it would only raise hiss. */
const LEVEL_GATE_DB = -60;

/** Power (mean square) → dB, with a floor instead of -Infinity. */
const powerToDb = power => (power > 1e-12 ? 10 * Math.log10(power) : -120);

/**
 * @param {Object} config - already normalized by migrateConfig() in presets.js
 * @param {number} sampleRateHz
 * @param {number} [blockSize=128]
 */
function resolveLimiterParams(config, sampleRateHz, blockSize = 128) {
  const num = (value, fallback) => (Number.isFinite(value) ? value : fallback);
  const limitDB = num(config.limitDB, -20);
  const margin = num(config.loudnessMargin, 0);
  const blockSeconds = blockSize / sampleRateHz;
  return {
    limitDB,
    /** RMS that sustained sound may reach; Infinity = peaks only. */
    loudnessDB: margin > 0 ? limitDB - margin : Infinity,
    levelTargetDB: limitDB - LEVEL_TARGET_BELOW_CEILING_DB,
    levelAmount: config.levelingEnabled ? num(config.levelingAmount, 0) / 100 : 0,
    levelBoostDB: num(config.levelingBoost, 0),
    releaseDbPerBlock: num(config.limiterRelease, 8) * blockSeconds,
    blockSeconds
  };
}

/**
 * Lookahead limiter + leveler on fixed-size blocks (AudioWorklet render quanta).
 * Pure besides its own buffers, so it's directly unit-testable in plain Node.
 */
class LookaheadLimiter {
  /** @param {number} [lookaheadBlocks] */
  constructor(lookaheadBlocks = LOOKAHEAD_BLOCKS) {
    this.lookaheadBlocks = lookaheadBlocks;
    // Loudness is measured over half the lookahead and the gain is smoothed over the rest, so the
    // reduction for a loud passage is complete when its first sample plays. smooth must stay
    // <= lookahead - power + 1 for that (and <= lookahead for the peak guarantee).
    this.powerRing = new Float64Array(Math.max(1, lookaheadBlocks >> 1));
    this.gainRing = new Float64Array(lookaheadBlocks - this.powerRing.length + 1);
    /** Recycled slots — the audio thread must not allocate per block (GC pauses = clicks). */
    this.pool = [];
    this.reset();
  }

  reset() {
    /** @type {Array<{block: Float32Array[], needDB: number}>} */
    this.pending = [];
    this.emitted = null;
    this.powerRing.fill(0);
    this.gainRing.fill(0);
    this.tick = 0;
    /** Gain before smoothing, dB. Can be positive: Even volume turns quiet parts up. */
    this.gainDB = 0;
    this.lastAppliedGain = 1;
    this.hasEmitted = false;
  }

  #takeSlot(channels, frames) {
    const slot = this.pool.pop();
    if (slot && slot.block.length === channels && slot.block[0].length === frames) return slot;
    return { block: Array.from({ length: channels }, () => new Float32Array(frames)), needDB: 0 };
  }

  /** The highest gain (dB) a block with this peak and power may get. */
  #neededGain(peak, power, params) {
    this.powerRing[this.tick % this.powerRing.length] = power;
    let sum = 0;
    for (let i = 0; i < this.powerRing.length; i++) sum += this.powerRing[i];
    const level = powerToDb(sum / this.powerRing.length);

    let need = 0;
    if (params.levelAmount > 0) {
      need = level < LEVEL_GATE_DB
        ? Math.max(0, this.gainDB) // a pause: keep the gain, so the next word doesn't fade in
        : Math.min(params.levelBoostDB, params.levelAmount * (params.levelTargetDB - level));
    }
    // ponytail: plain RMS, no K-weighting; add the two BS.1770 filters if bass gets cut too much.
    need = Math.min(need, params.loudnessDB - level);
    if (peak > 0) need = Math.min(need, params.limitDB - 20 * Math.log10(peak));
    return need;
  }

  /**
   * @param {Float32Array[]} block - one render quantum, one Float32Array per channel (same length)
   * @param {ReturnType<typeof resolveLimiterParams>} params
   * @returns {Float32Array[]|null} the delayed, gain-adjusted block to emit — valid only until the
   *   next call (its buffers are recycled) — or null while the lookahead buffer is still filling
   *   (caller should emit silence)
   */
  process(block, params) {
    const frames = block[0].length;
    if (this.emitted) {
      this.pool.push(this.emitted);
      this.emitted = null;
    }
    // Copy the block before buffering: the audio thread reuses input buffers
    // between process() calls, so holding the reference would read NEW audio
    // instead of the retained samples when the block is finally emitted.
    const slot = this.#takeSlot(block.length, frames);
    let peak = 0;
    let power = 0;
    for (let ch = 0; ch < block.length; ch++) {
      const channel = block[ch];
      const kept = slot.block[ch];
      let sum = 0;
      for (let i = 0; i < frames; i++) {
        const abs = Math.abs(channel[i]);
        // NaN or ±Infinity (a corrupt float file reaches us as is) is played as silence: no gain
        // brings it under the ceiling, and one Infinity used to turn the gain into NaN for good.
        if (abs < Infinity) {
          kept[i] = channel[i];
          if (abs > peak) peak = abs;
          sum += abs * abs;
        } else {
          kept[i] = 0;
        }
      }
      if (sum > power) power = sum; // the loudest channel decides
    }
    slot.needDB = this.#neededGain(peak, power / frames, params);
    this.pending.push(slot);

    // The gain must already suit every block still waiting in the lookahead window — that's what
    // brings the reduction in *before* the loud block is actually output.
    let target = Infinity;
    for (let i = 0; i < this.pending.length; i++) target = Math.min(target, this.pending[i].needDB);
    const gap = target - this.gainDB;
    // ATTACK: straight to the safe gain. RELEASE: the chosen speed. Even volume adds to it, a lot
    // when the gap is big: a scream must not leave seconds of near silence behind. Without Even
    // volume it stays constant, or music would swell between drum hits.
    const catchUp = params.levelAmount * (1.5 * gap + 8 * Math.max(0, gap - 8) ** 2) * params.blockSeconds;
    this.gainDB = gap < 0 ? target : this.gainDB + Math.min(gap, params.releaseDbPerBlock + catchUp);

    // Moving average: turns the attack step into a short fade. Every value in it was set after the
    // block now emitted arrived, so each one, and their mean, is safe for that block.
    this.gainRing[this.tick % this.gainRing.length] = this.gainDB;
    this.tick++;
    if (this.pending.length <= this.lookaheadBlocks) return null; // still filling the lookahead buffer at startup

    let smoothed = 0;
    for (let i = 0; i < this.gainRing.length; i++) smoothed += this.gainRing[i];
    const endGain = Math.pow(10, smoothed / this.gainRing.length / 20);
    // Avoid a unity-gain leak on the first emitted block after startup/reset.
    const startGain = this.hasEmitted ? this.lastAppliedGain : endGain;
    this.lastAppliedGain = endGain;
    this.hasEmitted = true;

    const out = this.pending.shift();
    const outFrames = out.block[0].length;
    for (let ch = 0; ch < out.block.length; ch++) {
      const channel = out.block[ch];
      // Linear ramp across the block: click-free.
      for (let i = 0; i < outFrames; i++) channel[i] *= startGain + (endGain - startGain) * (i / outFrames);
    }
    this.emitted = out;
    return out.block;
  }
}

/** Loudest sample of a block, continuing from `peak`. */
function blockPeak(block, peak) {
  for (let ch = 0; ch < block.length; ch++) {
    const channel = block[ch];
    for (let i = 0; i < channel.length; i++) {
      const abs = Math.abs(channel[i]);
      if (abs > peak) peak = abs;
    }
  }
  return peak;
}

// Exported for the plain-Node unit test. Harmless in the AudioWorkletGlobalScope.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { LOOKAHEAD_BLOCKS, resolveLimiterParams, LookaheadLimiter };
}
if (typeof globalThis !== 'undefined') {
  globalThis.DLLimiterProcessor = { LOOKAHEAD_BLOCKS, resolveLimiterParams, LookaheadLimiter };
}

// `AudioWorkletProcessor`/`registerProcessor`/`sampleRate` only exist inside an
// AudioWorkletGlobalScope — guard so this file can also be `require()`d by tests.
if (typeof AudioWorkletProcessor !== 'undefined') {
  class LimiterProcessor extends AudioWorkletProcessor {
    constructor(options) {
      super();
      // The first config comes with the node (see limiterNodeOptions in presets.js): a port message
      // can land a few blocks late, and until then a new graph passed its sound through unlimited.
      this.config = { enabled: false, ...options?.processorOptions?.config };
      this.params = resolveLimiterParams(this.config, sampleRate);
      this.limiter = new LookaheadLimiter(Math.max(LOOKAHEAD_BLOCKS, Math.round((LOOKAHEAD_SECONDS * sampleRate) / 128)));
      this.blockCounter = 0;
      this.meterIn = 0;
      this.meterOut = 0;
      this.silentBlocks = 0;
      this.silenceBlocks = Math.round((SILENCE_SECONDS * sampleRate) / 128);
      // Report metering/gain back to the main thread roughly every 25ms (~40Hz),
      // fast enough for a smooth level meter in the popup.
      this.reportEveryNBlocks = Math.max(1, Math.round((sampleRate / 128) * 0.025));

      this.port.onmessage = event => {
        if (event.data?.type === 'config') {
          const wasEnabled = this.config.enabled;
          this.config = { ...this.config, ...event.data.config };
          this.params = resolveLimiterParams(this.config, sampleRate);
          // Dropping any buffered lookahead audio on enable/disable avoids a
          // stale chunk suddenly flushing out with the wrong gain applied.
          if (wasEnabled !== this.config.enabled) this.limiter.reset();
        }
      };
    }

    /** Edge-triggered: one message when the input goes digitally silent, one when it comes back. */
    watchSilence(input) {
      for (let ch = 0; ch < input.length; ch++) {
        const channel = input[ch];
        for (let i = 0; i < channel.length; i++) {
          if (channel[i] === 0) continue;
          if (this.silentBlocks >= this.silenceBlocks) this.port.postMessage({ silent: false });
          this.silentBlocks = 0;
          return;
        }
      }
      if (this.silentBlocks < this.silenceBlocks && ++this.silentBlocks === this.silenceBlocks) {
        this.port.postMessage({ silent: true });
      }
    }

    process(inputs, outputs) {
      const input = inputs[0];
      const output = outputs[0];
      if (input && this.config.watchSilence) this.watchSilence(input);
      if (!input || !input.length || !output || !output.length) return true;

      const outBlock = this.config.enabled ? this.limiter.process(input, this.params) : null;

      for (let ch = 0; ch < output.length; ch++) {
        if (outBlock) {
          output[ch].set(outBlock[ch] ?? outBlock[0]);
        } else if (!this.config.enabled) {
          // Bypass: passthrough at unity gain while disabled.
          output[ch].set(input[ch] ?? input[0]);
        } else {
          output[ch].fill(0); // still filling the lookahead buffer at startup
        }
      }

      // Metering only while a popup shows this tab (config.meter): reporting all the time kept
      // ~40 messages/s per media element flowing through the page and the service worker, even
      // for paused media.
      if (this.config.meter) {
        // Peaks since the last report, not of one block: a short hit between two reports counts.
        this.meterIn = blockPeak(input, this.meterIn);
        this.meterOut = blockPeak(output, this.meterOut);
        if (++this.blockCounter >= this.reportEveryNBlocks) {
          this.port.postMessage({
            db: this.meterOut > 0 ? 20 * Math.log10(this.meterOut) : -Infinity,
            inDb: this.meterIn > 0 ? 20 * Math.log10(this.meterIn) : -Infinity,
            gain: this.config.enabled ? this.limiter.lastAppliedGain : 1
          });
          this.blockCounter = 0;
          this.meterIn = 0;
          this.meterOut = 0;
        }
      }

      return true;
    }
  }

  registerProcessor('limiter-processor', LimiterProcessor);
}
