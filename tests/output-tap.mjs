// Test helpers: a copy of the extension that also measures what it sends to the speakers.
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** Runs before content.js in the same world: listens to whatever is connected to a destination. */
function tap() {
  const connect = AudioNode.prototype.connect;
  let peak = 0;
  AudioNode.prototype.connect = function (to, ...rest) {
    if (to instanceof AudioDestinationNode) {
      const mix = new GainNode(this.context, { channelCount: 2, channelCountMode: 'explicit' }); // same downmix as the speakers
      const split = new ChannelSplitterNode(this.context, { numberOfOutputs: 2 });
      connect.call(this, mix);
      connect.call(mix, split);
      for (const channel of [0, 1]) {
        const meter = new AnalyserNode(this.context, { fftSize: 32768 }); // 0.7 s: no gaps between reads
        connect.call(split, meter, channel);
        const samples = new Float32Array(meter.fftSize);
        setInterval(() => {
          meter.getFloatTimeDomainData(samples);
          for (const x of samples) if (!(Math.abs(x) <= peak)) peak = Math.abs(x);
          document.documentElement.dataset.dlPeak = peak;
        }, 200);
      }
    }
    return connect.call(this, to, ...rest);
  };
  document.addEventListener('dl-reset-peak', () => { peak = 0; });
  // Lets the test page talk to the background, which takes the tab from the sender.
  document.addEventListener('dl-message', async ({ detail }) => {
    const reply = await chrome.runtime.sendMessage(JSON.parse(detail));
    document.dispatchEvent(new CustomEvent('dl-reply', { detail: JSON.stringify(reply ?? null) }));
  });
}

/** Copies the extension from `from` to `to`, with the tap in it. The repo is never modified. */
export function addTap(from, to) {
  cpSync(from, to, { recursive: true });
  const file = path.join(to, 'manifest.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  manifest.content_scripts.forEach(script => script.js.unshift('js/tap.js'));
  writeFileSync(file, JSON.stringify(manifest, null, 2));
  writeFileSync(path.join(to, 'js/tap.js'), `(${tap})();\n`);
}

/** 4 s, 48 kHz, 16-bit WAV: a 440 Hz sine, `amplitude(channel)` loud. */
export function wav(channels, amplitude) {
  const rate = 48000;
  const frames = rate * 4;
  const buf = Buffer.alloc(68 + frames * channels * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(buf.length - 8, 4); buf.write('WAVEfmt ', 8); buf.writeUInt32LE(40, 16);
  buf.writeUInt16LE(0xfffe, 20); buf.writeUInt16LE(channels, 22); buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * channels * 2, 28); buf.writeUInt16LE(channels * 2, 32); buf.writeUInt16LE(16, 34);
  buf.writeUInt16LE(22, 36); buf.writeUInt16LE(16, 38); buf.writeUInt32LE(channels === 6 ? 0x3f : 3, 40);
  buf.write('0100000000001000800000aa00389b71', 44, 'hex'); // PCM
  buf.write('data', 60); buf.writeUInt32LE(frames * channels * 2, 64);
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) {
      buf.writeInt16LE(Math.round(amplitude(c) * 32767 * Math.sin(2 * Math.PI * 440 * i / rate)), 68 + (i * channels + c) * 2);
    }
  }
  return buf;
}
