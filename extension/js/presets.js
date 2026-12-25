/**
 * Single source of truth for scenarios, strength presets, and config helpers.
 * Loaded via importScripts (background), <script> (popup, offscreen) or as the
 * first content script.
 * @module presets
 */
(function (root) {
  /**
   * Named recovery speeds after a loud moment (dB/s). Keys are stored in configs; 'custom' means
   * the user's own limiterRelease.
   */
  const STRENGTH_PRESETS = Object.freeze({
    soft: { release: 15 },
    normal: { release: 8 },
    strong: { release: 4 }
  });

  /**
   * Scenario presets — sound only. Power, global scope and the audio path stay the
   * user's choice (the path depends on their player/fullscreen needs, not the content).
   * loudnessMargin: how far under the ceiling (dB) sustained loud sound is held, 0 = peaks only.
   * levelingAmount: % of the distance to an even level that is corrected. levelingBoost: most dB
   * quiet parts are turned up. Music keeps its dynamics: no leveling, only dense loud parts are tamed.
   */
  const SCENARIO_PRESETS = Object.freeze({
    night: { limitDB: -26, limiterStrength: 'strong', loudnessMargin: 7, levelingEnabled: true, levelingAmount: 80, levelingBoost: 12 },
    balanced: { limitDB: -20, limiterStrength: 'normal', loudnessMargin: 6, levelingEnabled: true, levelingAmount: 70, levelingBoost: 12 },
    social: { limitDB: -30, limiterStrength: 'strong', loudnessMargin: 7, levelingEnabled: true, levelingAmount: 90, levelingBoost: 16 },
    music: { limitDB: -12, limiterStrength: 'soft', loudnessMargin: 6, levelingEnabled: false, levelingAmount: 70, levelingBoost: 12 }
  });

  /** Allowed range of every fine-tune number: the popup's sliders and validation share it. */
  const TUNE_RANGES = Object.freeze({
    loudnessMargin: [0, 15],
    limiterRelease: [1, 40],
    levelingAmount: [0, 100],
    levelingBoost: [0, 24]
  });

  const DEFAULT_CONFIG = Object.freeze({
    enabled: false,
    limitDB: -20,
    audioPath: 'capture',
    captureEnabled: false,
    scenario: 'balanced',
    limiterStrength: 'normal',
    limiterRelease: 8,
    loudnessMargin: 6,
    levelingEnabled: true,
    levelingAmount: 70,
    levelingBoost: 12,
    global: false
  });

  const AUDIO_PATHS = new Set(['capture', 'element']);
  const SCENARIOS = new Set(['night', 'balanced', 'social', 'music', 'custom']);

  /** Apply a scenario's sound settings over cfg; power, scope and audio path stay as they are. */
  function applyScenario(cfg, scenario) {
    const base = SCENARIO_PRESETS[scenario];
    return migrateConfig(base ? { ...cfg, ...base, scenario } : { ...cfg, scenario: 'custom' });
  }

  /** Whether this config should run tabCapture (Best quality). */
  function wantsCapture(cfg) {
    if (!cfg?.enabled) return false;
    return (cfg.audioPath || (cfg.captureEnabled ? 'capture' : 'element')) !== 'element';
  }

  /**
   * Options of every limiter AudioWorkletNode, on both audio paths.
   * Stereo in, whatever the media has: the destination mixes 5.1 down to stereo by adding channels
   * together, and doing that *after* the limiter went up to 7.7 dB over the ceiling.
   * The first config travels with the node, so the worklet limits from its first block. Firefox
   * refuses a content script's own objects there (DataCloneError): cloneInto hands them to the page.
   */
  function limiterNodeOptions(config) {
    const own = { config };
    const processorOptions = typeof cloneInto === 'function' ? cloneInto(own, window) : own;
    return { channelCount: 2, channelCountMode: 'explicit', processorOptions };
  }

  /** Normalize any stored/incoming config (also migrates removed options). */
  function migrateConfig(raw) {
    if (!raw || typeof raw !== 'object') return { ...DEFAULT_CONFIG };
    const cfg = { ...DEFAULT_CONFIG, ...raw };
    delete cfg.limiterFloor; // removed setting — the brickwall ceiling always overrode it
    // Ceiling must stay a real dBFS value in range: imported files and old storage are untrusted,
    // and anything above 0 dBFS would silently switch protection off.
    cfg.limitDB = Number.isFinite(cfg.limitDB) ? Math.max(-60, Math.min(0, cfg.limitDB)) : DEFAULT_CONFIG.limitDB;
    // Unknown or removed paths ('auto' always behaved like capture) → Best quality.
    if (!AUDIO_PATHS.has(cfg.audioPath)) cfg.audioPath = 'capture';
    if (!SCENARIOS.has(cfg.scenario)) cfg.scenario = 'custom';
    // Settings saved up to 1.6.1 have no loudness or Even volume numbers: take them from their
    // scenario, or from the scenario their old levelingProfile was named after.
    const saved = SCENARIO_PRESETS[cfg.scenario] ?? SCENARIO_PRESETS[raw.levelingProfile] ?? DEFAULT_CONFIG;
    delete cfg.levelingProfile;
    // A named recovery speed wins over the number; anything else is the user's own number.
    if (Object.hasOwn(STRENGTH_PRESETS, cfg.limiterStrength)) {
      cfg.limiterRelease = STRENGTH_PRESETS[cfg.limiterStrength].release;
    } else {
      cfg.limiterStrength = 'custom';
    }
    for (const [key, [min, max]] of Object.entries(TUNE_RANGES)) {
      const value = Number.isFinite(raw[key]) || key === 'limiterRelease' ? cfg[key] : saved[key];
      cfg[key] = Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : DEFAULT_CONFIG[key];
    }
    if (typeof cfg.levelingEnabled !== 'boolean') {
      cfg.levelingEnabled = cfg.scenario !== 'music' && cfg.scenario !== 'custom'
        ? true
        : !!raw.levelingEnabled;
    }
    cfg.captureEnabled = wantsCapture(cfg);
    return cfg;
  }

  function normalizeHost(hostname) {
    if (!hostname) return null;
    const h = String(hostname).toLowerCase().replace(/\.$/, '');
    return h.startsWith('www.') ? h.slice(4) : h;
  }

  function hostFromUrl(url) {
    try {
      const u = new URL(url);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      return normalizeHost(u.hostname);
    } catch {
      return null;
    }
  }

  const api = {
    STRENGTH_PRESETS,
    SCENARIO_PRESETS,
    TUNE_RANGES,
    DEFAULT_CONFIG,
    AUDIO_PATHS,
    SCENARIOS,
    applyScenario,
    wantsCapture,
    limiterNodeOptions,
    migrateConfig,
    normalizeHost,
    hostFromUrl
  };

  root.DLPresets = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
