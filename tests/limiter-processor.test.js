/**
 * Minimal, framework-free self-check for the pure lookahead limiter (extension/js/limiter-processor.js).
 * Run with: node tests/limiter-processor.test.js
 */
import assert from 'assert';
await import('../extension/js/limiter-processor.js');
await import('../extension/js/presets.js');
const { LookaheadLimiter, LOOKAHEAD_BLOCKS, resolveLimiterParams } = globalThis.DLLimiterProcessor;
const { SCENARIO_PRESETS, applyScenario } = globalThis.DLPresets;

const SAMPLE_RATE = 48000;
const BLOCK_SIZE = 128;
const ceilingOf = params => 10 ** (params.limitDB / 20);

/** Builds a single-channel block filled with a constant amplitude. */
function makeBlock(amplitude) {
  return [new Float32Array(BLOCK_SIZE).fill(amplitude)];
}

// --- A loud signal from the first block must also respect the ceiling ---
{
  const limiter = new LookaheadLimiter(4);
  const params = resolveLimiterParams({ limitDB: -20, limiterStrength: 'normal' }, SAMPLE_RATE, BLOCK_SIZE);
  const emitted = run(limiter, new Array(8).fill(1), params);
  let maxOutput = 0;
  for (const block of emitted) {
    for (let i = 0; i < block.length; i++) maxOutput = Math.max(maxOutput, Math.abs(block[i]));
  }
  assert.ok(maxOutput <= ceilingOf(params) + 1e-6,
    `startup output must respect the ceiling (${ceilingOf(params)}), got ${maxOutput}`);
}

/** Runs a sequence of amplitudes through the limiter, collecting every emitted block. */
function run(limiter, amplitudes, params) {
  const emitted = [];
  for (const amp of amplitudes) {
    const out = limiter.process(makeBlock(amp), params);
    if (out) emitted.push(out[0].slice()); // returned buffers are recycled on the next call
  }
  return emitted;
}

// --- The core guarantee: output must NEVER exceed the ceiling, even right at a sudden peak ---
{
  const limiter = new LookaheadLimiter(4);
  const params = resolveLimiterParams({ limitDB: -20, limiterStrength: 'normal' }, SAMPLE_RATE, BLOCK_SIZE);

  // Quiet audio, then a sudden loud spike well above the ceiling, then quiet again.
  const amplitudes = [0.05, 0.05, 0.05, 0.05, 0.05, 0.9, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05];
  const emitted = run(limiter, amplitudes, params);

  let maxOutput = 0;
  for (const block of emitted) {
    for (let i = 0; i < block.length; i++) maxOutput = Math.max(maxOutput, Math.abs(block[i]));
  }
  assert.ok(maxOutput <= ceilingOf(params) + 1e-6, `output must never exceed the ceiling (${ceilingOf(params)}), got ${maxOutput}`);
}

// --- Lookahead actually pre-ducks: gain during the spike's own block must already be near target ---
{
  const limiter = new LookaheadLimiter(4);
  const params = resolveLimiterParams({ limitDB: -20, limiterStrength: 'normal' }, SAMPLE_RATE, BLOCK_SIZE);
  const targetGainForSpike = Math.min(1, ceilingOf(params) / 0.9);

  const amplitudes = [0.05, 0.05, 0.05, 0.05, 0.05, 0.9, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05];
  for (const amp of amplitudes) limiter.process(makeBlock(amp), params);

  // Because of the lookahead, the gain should have been clamped near the
  // spike's required value for several blocks — not just reacting afterwards.
  assert.ok(Math.abs(10 ** (limiter.gainDB / 20) - targetGainForSpike) < 0.05,
    `lookahead should pre-duck to close to the spike's target gain (${targetGainForSpike}), got ${10 ** (limiter.gainDB / 20)}`);
}

// --- Quiet audio under the ceiling passes through essentially untouched (gain stays at 1) ---
{
  const limiter = new LookaheadLimiter(4);
  const params = resolveLimiterParams({ limitDB: -20, limiterStrength: 'normal' }, SAMPLE_RATE, BLOCK_SIZE);
  const emitted = run(limiter, new Array(20).fill(0.02), params);
  for (const block of emitted) {
    for (let i = 0; i < block.length; i++) assert.ok(Math.abs(block[i] - 0.02) < 1e-6, 'quiet audio under the ceiling must not be attenuated');
  }
}

// --- Extreme peaks still respect a very low ceiling ---
{
  const limiter = new LookaheadLimiter(4);
  const params = resolveLimiterParams({ limitDB: -60, limiterStrength: 'soft' }, SAMPLE_RATE, BLOCK_SIZE);
  const emitted = run(limiter, new Array(8).fill(1), params);
  let maxOutput = 0;
  for (const block of emitted) {
    for (let i = 0; i < block.length; i++) maxOutput = Math.max(maxOutput, Math.abs(block[i]));
  }
  assert.ok(maxOutput <= ceilingOf(params) + 1e-6,
    `extreme peaks must respect the ceiling (${ceilingOf(params)}), got ${maxOutput}`);
}

// --- Silence produces silence, unity gain ---
{
  const limiter = new LookaheadLimiter(4);
  const params = resolveLimiterParams({ limitDB: -20, limiterStrength: 'normal' }, SAMPLE_RATE, BLOCK_SIZE);
  const emitted = run(limiter, new Array(10).fill(0), params);
  for (const block of emitted) for (let i = 0; i < block.length; i++) assert.strictEqual(block[i], 0);
  assert.strictEqual(limiter.gainDB, 0, 'silence must not trigger any gain change');
}

// --- A corrupt sample (NaN, ±Infinity) is played as silence and doesn't break what follows ---
for (const bad of [Infinity, -Infinity, NaN]) {
  const limiter = new LookaheadLimiter();
  const params = resolveLimiterParams({ limitDB: -20 }, SAMPLE_RATE, BLOCK_SIZE);
  let last;
  for (let b = 0; b < 4000; b++) {
    const block = makeBlock(0.3);
    if (b === 100) block[0][5] = bad;
    const out = limiter.process(block, params);
    if (!out) continue;
    assert.ok(out[0].every(x => Math.abs(x) <= ceilingOf(params) + 1e-6), `${bad}: every sample stays finite and under the ceiling`);
    last = out[0][0];
  }
  assert.ok(Math.abs(last - ceilingOf(params)) < 1e-6, `${bad}: the sound after it is still there, got ${last}`);
}

// --- Steady state recycles buffers instead of allocating per block ---
{
  const limiter = new LookaheadLimiter(4);
  const params = resolveLimiterParams({ limitDB: -20 }, SAMPLE_RATE, BLOCK_SIZE);
  const seen = new Set();
  for (let i = 0; i < 50; i++) {
    const out = limiter.process(makeBlock(0.5), params);
    if (out) seen.add(out[0]);
  }
  assert.ok(seen.size <= 6, `expected a small recycled buffer set, got ${seen.size} distinct buffers`);
}

// --- Whole-engine checks on a signal: quiet bed, a dense loud passage, quiet bed again ---
const dB = x => 20 * Math.log10(x);
const rms = (samples, from, to) => {
  let sum = 0;
  for (let i = Math.round(from * SAMPLE_RATE); i < Math.round(to * SAMPLE_RATE); i++) sum += samples[i] ** 2;
  return dB(Math.sqrt(sum / ((to - from) * SAMPLE_RATE)));
};
const LATENCY = (LOOKAHEAD_BLOCKS * BLOCK_SIZE) / SAMPLE_RATE;

/** Runs input samples through the engine; the output is aligned with the input (latency removed). */
function render(input, config) {
  const limiter = new LookaheadLimiter();
  const params = resolveLimiterParams(config, SAMPLE_RATE, BLOCK_SIZE);
  const out = new Float32Array(input.length);
  let at = 0;
  for (let i = 0; i + BLOCK_SIZE <= input.length; i += BLOCK_SIZE) {
    const block = limiter.process([input.subarray(i, i + BLOCK_SIZE)], params);
    if (block) { out.set(block[0], at); at += BLOCK_SIZE; }
  }
  return out;
}

let seed = 1;
const noise = () => { seed = (seed * 16807) % 2147483647; return (seed / 2147483647) * 2 - 1; };
const LOUD_FROM = 2;
const LOUD_TO = 3.5;
const program = Float32Array.from({ length: SAMPLE_RATE * 6 }, (_, i) => {
  const t = i / SAMPLE_RATE;
  return noise() * (t >= LOUD_FROM && t < LOUD_TO ? 0.95 : 0.03);
});

for (const [name, preset] of Object.entries(SCENARIO_PRESETS)) {
  const config = applyScenario({ enabled: true }, name);
  const out = render(program, config);
  const ceiling = 10 ** (preset.limitDB / 20);
  assert.ok(out.every(x => Math.abs(x) <= ceiling + 1e-6), `${name}: nothing goes over the ceiling`);

  // "It gets loud, then backs off": the first moments must be as quiet as the rest of the passage.
  const start = rms(out, LOUD_FROM, LOUD_FROM + 0.02);
  const settled = rms(out, LOUD_TO - 0.5, LOUD_TO - 0.1);
  assert.ok(start <= settled + 1, `${name}: a loud passage starts at its settled level (${start.toFixed(1)} vs ${settled.toFixed(1)} dB)`);
  assert.ok(settled <= preset.limitDB - preset.loudnessMargin + 0.5,
    `${name}: sustained sound stays its margin under the ceiling, got ${settled.toFixed(1)}`);

  // Afterwards the quiet part comes back instead of staying buried.
  const before = rms(out, 1.5, 1.9);
  const after = rms(out, LOUD_TO + 1 + LATENCY, LOUD_TO + 1.3);
  assert.ok(after > before - 3, `${name}: quiet sound is back 1 s later (${after.toFixed(1)} vs ${before.toFixed(1)} dB)`);
}

// --- Even volume brings quiet and loud sound together, and never raises hiss ---
{
  const config = { limitDB: -20, limiterRelease: 8, levelingEnabled: true, levelingAmount: 80, levelingBoost: 12 };
  const tone = amp => Float32Array.from({ length: SAMPLE_RATE * 4 }, (_, i) => amp * Math.sin((2 * Math.PI * 440 * i) / SAMPLE_RATE));
  const level = (amp, cfg) => rms(render(tone(amp), cfg), 3, 3.9);
  assert.ok(level(0.05, config) - level(0.01, config) < 6, 'a 14 dB difference shrinks to less than 6');
  assert.ok(Math.abs(level(0.01, { ...config, levelingBoost: 4 }) - (dB(0.01 / Math.SQRT2) + 4)) < 0.1, 'the boost limit is respected');
  assert.ok(Math.abs(level(0.0005, config) - dB(0.0005 / Math.SQRT2)) < 0.1, 'hiss is left alone');
}

// --- Music: the sound between drum hits must not swell faster than the chosen recovery speed ---
{
  const limiter = new LookaheadLimiter();
  const params = resolveLimiterParams(applyScenario({ enabled: true }, 'music'), SAMPLE_RATE, BLOCK_SIZE);
  const gains = [];
  for (let b = 0; b < 375 * 4; b++) {
    const inHit = (b * BLOCK_SIZE / SAMPLE_RATE) % 0.5 < 0.08;
    limiter.process(makeBlock(inHit ? 0.9 : 0.15), params);
    if (b > 375) gains.push(dB(limiter.lastAppliedGain));
  }
  const swell = Math.max(...gains) - Math.min(...gains);
  assert.ok(swell <= 0.5 * 15, `music swells at most 15 dB/s between hits, got ${swell.toFixed(1)} dB`);
}

console.log('limiter-processor.test.js: all checks passed');
