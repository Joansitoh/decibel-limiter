<div align="center">

<img src="img/store/readme-banner-1600x480.png" alt="Decibel Limiter — Never hear the spike. A real lookahead limiter for every browser tab." width="100%">

[![Chrome Web Store](https://img.shields.io/chrome-web-store/v/jhdflfacjalpcajleapijmclnbilnjlh?logo=googlechrome&logoColor=white&label=Chrome%20Web%20Store)](https://chromewebstore.google.com/detail/decibel-limiter/jhdflfacjalpcajleapijmclnbilnjlh)
[![Users](https://img.shields.io/chrome-web-store/users/jhdflfacjalpcajleapijmclnbilnjlh?label=users)](https://chromewebstore.google.com/detail/decibel-limiter/jhdflfacjalpcajleapijmclnbilnjlh)
[![Firefox Add-ons](https://img.shields.io/amo/v/decibel-limiter?logo=firefoxbrowser&logoColor=white&label=Firefox%20Add-ons)](https://addons.mozilla.org/firefox/addon/decibel-limiter/)
[![CI](https://github.com/Joansitoh/decibel-limiter/actions/workflows/ci.yml/badge.svg)](https://github.com/Joansitoh/decibel-limiter/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

[Features](#features) · [Install](#install) · [How it works](#how-it-works) · [Privacy](#privacy) · [Contributing](#contributing)

</div>

## Why

Most volume extensions react *after* a sound gets loud, so you still hear the first instant of every spike.
Decibel Limiter delays the audio by about 21 milliseconds, sees the peak coming, and has already turned it down
when it plays. Nothing gets through above the ceiling you set.

<div align="center">

<img src="img/readme/before-after.webp" alt="A quiet video is interrupted by a loud ad. With Decibel Limiter on, the same ad is turned down to the ceiling before it plays." width="100%">

<sub>The video and the ad are made up. The popup is the real one, and the bars are the levels measured before and after the limiter.</sub>

</div>

Good for headphones, late nights, shared spaces, autoplaying ads, and anyone who'd rather not be startled.

## Features

- **Lookahead brickwall limiter** in an AudioWorklet, on the audio thread. Instant attack, smooth recovery.
- **Scenarios**: Night, Balanced, Social and Music, one tap each. Or drag the ceiling anywhere from −60 to 0 dBFS.
- **Even volume** (optional): evens out quiet and loud parts before the limiter. Off for Music.
- **Two audio paths**:
  - **Best quality** captures the whole tab, so every sound is covered, even players that hide their audio.
  - **Fullscreen-friendly** works inside the page, so the player's own fullscreen button keeps working.
- **Remembers each site**, or applies one setting everywhere.
- **Live meter** with the current level and how much is being reduced.
- **Keyboard shortcuts**: <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>D</kbd> toggles protection,
  <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>S</kbd> cycles scenarios (change them in your browser's shortcut settings).
- **Export and import** settings, light and dark theme, English and Spanish.

<div align="center">

<img src="img/readme/scenarios.webp" alt="Dragging the ceiling in the popup, then switching between Night, Social, Music and Balanced." width="100%">

</div>

<div align="center">

![The Decibel Limiter popup next to the headline](img/store/screenshot-1-hero.png)
![Best quality, fullscreen included](img/store/screenshot-4-quality.png)

</div>

## Install

| Browser | Get it | Notes |
|---|---|---|
| Chrome, Edge, Brave, Opera, Vivaldi… (Chromium 116+) | [Chrome Web Store](https://chromewebstore.google.com/detail/decibel-limiter/jhdflfacjalpcajleapijmclnbilnjlh) | Both audio paths |
| Microsoft Edge | Chrome Web Store link above (Edge installs Chrome Web Store extensions); an Edge Add-ons package ships with every [release](https://github.com/Joansitoh/decibel-limiter/releases) | Both audio paths |
| Firefox 140+ | [Firefox Add-ons](https://addons.mozilla.org/firefox/addon/decibel-limiter/) | Fullscreen-friendly path only: Firefox has no tab capture |

To run the latest code from this repository, see [Development setup](CONTRIBUTING.md#development-setup). There is
no build step: load the `extension/` folder as an unpacked extension.

## Usage

1. Click the Decibel Limiter icon in the toolbar.
2. Turn **Protection** on.
3. Pick a scenario, or drag the orange ceiling line on the graph. Nothing goes over it.
4. Want more control? **Fine-tune** has loud passages, recovery speed and Even volume strength. The audio path is in
   Settings too.

The badge on the icon shows `HQ` when Best quality is active on the tab and `ON` when it's protected inside the
page. Any number of tabs can use Best quality at once. `!` means the page is playing audio no extension can limit
(hardware DRM, see [Troubleshooting](#troubleshooting)).

| Ceiling | Feels like |
|---|---|
| −10 to −15 dBFS | Light touch, only real spikes are caught (Music: −12) |
| −20 dBFS | Everyday browsing (Balanced) |
| −26 to −30 dBFS | Night, or videos with very loud moments (Night: −26, Social: −30) |
| below −30 dBFS | Very quiet, heavy limiting |

## How it works

```
page or tab audio → lookahead limiter with loudness control and Even volume (AudioWorklet) → speakers
```

- **Best quality** uses `chrome.tabCapture` and processes the tab's audio in an offscreen document.
- **Fullscreen-friendly** connects each `<audio>`/`<video>` element on the page (including open shadow DOM and
  elements added later) to the same chain.
- The limiter buffers eight 128-sample blocks (about 21 ms at 48 kHz). Each block's required gain is known before
  it plays, so loud sound is already turned down when it starts and the output never exceeds the ceiling.

The full picture (config resolution, how Best quality starts on each tab, messages, Firefox specifics) is in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Privacy

Everything happens in your browser. No analytics, no accounts, no network requests, no remote code. Settings are
stored locally with `chrome.storage` and only leave your computer if you export them yourself.

| Permission | Why it's needed |
|---|---|
| `storage` | Save your settings and per-site memory |
| `activeTab`, `tabCapture`, `offscreen` | Best quality: capture the current tab's audio after you open the popup or use a shortcut, and process it (Chromium only) |
| `downloads` | Export your settings to a file |
| Runs on all sites | Fullscreen-friendly needs to reach audio and video elements on any page. It doesn't read page content |

## Troubleshooting

<details>
<summary><strong>No level on the meter, or no limiting</strong></summary>

- Make sure something is playing and the tab isn't muted.
- Reload the page after installing or updating the extension.
- On Best quality, open the popup on that tab once: the browser only allows tab capture after you invoke the
  extension there. Until then the tab is protected in Fullscreen-friendly mode.
.
</details>

<details>
<summary><strong>Netflix or another DRM site isn't limited (badge <code>!</code>)</strong></summary>

With hardware DRM, on by default in Chrome 143+ on Windows, the video's audio goes from a system process straight to
the sound card. It never passes through the browser, so neither audio path (nor any other extension) can touch it.
Whether a site uses it depends on your PC, the browser and the title, so it can work one day and not the next.

In Chrome, open `chrome://flags/#enable-hardware-secure-decryption`, set it to **Disabled** and restart the browser:
the site falls back to software DRM, which can be limited. In Edge the setting is a different one:
`edge://flags/#edge-playready-drm-win10`. The maximum video resolution may drop.
</details>

<details>
<summary><strong>The player's fullscreen button doesn't work well</strong></summary>

On Best quality the extension makes the window fullscreen together with the player. If something still looks wrong,
switch that site to **Fullscreen-friendly** in Settings, under Audio path (it's remembered per site).
</details>

<details>
<summary><strong>Audio sounds squashed or pumps</strong></summary>

Raise the ceiling a few dB, turn off **Even volume**, or open **Fine-tune** and lower **Loud passages** or change
the recovery speed (low is smoother, high comes back sooner). Very dynamic content at a low ceiling will always be limited hard; that's
the protection working.
</details>

<details>
<summary><strong>It doesn't work on a specific site</strong></summary>

Try the other audio path first. If it still fails, [open a bug report](https://github.com/Joansitoh/decibel-limiter/issues/new/choose)
with the site, your browser and the audio path.
</details>

## Contributing

Bug fixes, site compatibility fixes and translations are very welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md)
first: it covers setup, tests, the commit style and the policy for **AI-assisted contributions**. Coding agents
should start at [AGENTS.md](AGENTS.md).

- [Architecture](docs/ARCHITECTURE.md) · [Changelog](CHANGELOG.md) · [Security policy](SECURITY.md) ·
  [Code of conduct](CODE_OF_CONDUCT.md)

## License

[MIT](LICENSE). Bundled third-party files (GSAP, fonts) keep their own licenses, listed in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
