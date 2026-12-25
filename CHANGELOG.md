# Changelog

All notable changes to Decibel Limiter are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).
The version is the one in `extension/manifest.json`.

## [Unreleased]

### Changed

- New icon: the bars are cut level at the ceiling, and the dark tips are the peaks held back.

## [1.7.0] - 2026-12-25

### Added

- Fine-tune, in Settings and one tap from the main screen: loud passages, recovery speed, Even volume strength and
  quiet boost limit. Recovery accepts any value again, not only Fast, Normal and Slow.
- A live graph in the popup: what the page plays against what you hear, with the ceiling as a line you can drag.

### Fixed

- Everything played up to 1.7 dB over the ceiling, in every scenario and on both audio paths: the browser compressor
  that ran after the limiter as a safety net adds makeup gain of its own.
- Loud passages started much louder than what came before them. Only peaks were limited, so a scream or dense music
  could sit right at the ceiling. Sustained loudness is now limited too, from the first moment.
- Even volume could turn background hiss up by as much as 31 dB. The boost now has a limit and ignores hiss.
- The level meter missed short peaks between two readings.
- The level meter showed silence while sound was playing when the page had a second, paused player.
- On the Fullscreen-friendly path, a player that was already sounding could play a few milliseconds at full volume
  at the moment the limiter took it over.
- One corrupt sample in an audio file (an infinite value) left the player silent until protection was turned off
  and on again.

### Changed

- One sound engine for both audio paths, in the limiter worklet. The browser's compressors are gone.
- The audio path is chosen in Settings. The main screen only shows which one is protecting the tab.

## [1.6.1] - 2026-12-24

### Fixed

- The warning that a video's audio can't be limited (badge `!`) went back to `HQ` once the extension had been idle for
  about 30 seconds or the video was paused, and never showed on players that attach their DRM keys after playback starts.
- In Edge, that warning said no setting could avoid it. There is one, `edge://flags/#edge-playready-drm-win10`, and the
  popup now opens it.

### Project

- Store screenshots and promo art show the 1.6 popup.

## [1.6.0] - 2026-12-24

### Added

- Best quality works on several tabs at once. Tabs no longer take it from each other, and "Best quality on another
  tab" is gone.
- A clear warning (badge `!` and a notice in the popup) when a video's audio can't be limited because hardware DRM
  sends it straight to the sound card. In Chrome it has a button to the browser setting that avoids it. The badge
  used to say `HQ` while nothing was being limited. Chrome turned hardware DRM on by default on Windows in version 143.
- The popup says when a page has to be reloaded because it was open before the extension was installed or updated.
- On Best quality, the player's fullscreen button makes the window fullscreen too. F11 is no longer needed.

### Fixed

- Moving a tab from one site to another kept the first site's settings, even when the second one had its own saved,
  and saving there overwrote them.
- Opening the popup only to look at it could rewrite the site's saved settings.

### Changed

- The popup is slightly taller so every scenario fits, and its status line says what is protecting the tab right now.

### Project

- Real tab capture tests that need no global hotkey (`tests/e2e/capture.spec.mjs`).

## 1.5.3 - 2026-12

Published on the Chrome Web Store without a GitHub release.

### Added

- The first-run tour can be skipped: "Skip tour" on every step (and Escape). Skipping counts as seen, so it
  doesn't come back. While the tour is open, keyboard and screen-reader focus stay inside it.

### Fixed

- Best quality could get stuck on another tab: forcing it on the current tab did nothing. One tab that didn't
  answer (an `alert()` or "Leave site?" dialog, a hung page, a page paused in DevTools) blocked every later Best
  quality change until the browser restarted.
- Moving to the next video on YouTube (or any single-page site) turned Best quality off, and it could then jump
  to another tab on its own.
- Forcing Best quality on a tab where it couldn't start took it away from the tab that had it, leaving no tab with
  it. Now the current tab keeps it and the popup says "Best quality couldn't start here — tap to retry".
- After the service worker restarted, the tab that still had Best quality showed "paused", was limited twice and
  couldn't get Best quality back.
- When a captured stream ended on its own, the extension kept showing HQ on that tab.
- Fullscreen-friendly path: cross-origin media without CORS went silent, a page whose CSP blocks the limiter
  worklet went silent, and media wired while audio playback wasn't allowed yet stayed silent until the next click.
  Those are now left playing instead.
- Embedded players (iframes) weren't protected on the Fullscreen-friendly path. Videos added later inside a
  component's shadow DOM were missed.
- "Off" wasn't fully off on the Fullscreen-friendly path: the −3 dBFS safety compressor kept working.
- Changing settings while a tab is losing Best quality no longer leaves it unprotected for a moment: the element
  path takes over before the capture is released.
- Imported settings files are validated per site before they are saved.

### Changed

- Level metering only runs while the popup is open. Every protected media element used to send about 40 messages
  per second to the extension, even while paused.
- Fewer wake-ups and DOM scans across tabs: only a change of Best quality owner refreshes every tab.
- The audio engine is created only on pages that actually play media.
- After an extension update, pages opened before it keep the protection they had until they reload, instead of
  failing quietly.
- The "Rate" link opens Microsoft Edge Add-ons when the extension was installed from there.

### Project

- Releases include a Microsoft Edge Add-ons package (`decibel-limiter-<version>-edge.zip`).
- Unit checks for the Best quality queue (unresponsive tabs, failed claims, worker restart, SPA navigation,
  ended streams), subframe site memory, metering and the safety bypass.

## [1.5.2] - 2026-11-12

### Fixed

- Firefox: DRM players (Prime Video, Netflix) failed to start with protection on. Media elements are now only
  routed through the limiter once their DRM keys are attached, or once they are known to be unencrypted.
- Imported settings files and old stored settings can no longer set a ceiling outside −60…0 dBFS. A value above
  0 dBFS would have silently turned protection off.
- On Firefox, the "Rate" prompt linked to the Chrome Web Store; it now opens Firefox Add-ons.

### Changed

- The status line says "Even volume" instead of the ambiguous "Evening volume".
- Updated GSAP (popup animations) from 3.12.5 to 3.15.1.
- The Chromium manifest declares `minimum_chrome_version: 116`, the first version with every API the extension uses.
- Removed an unused font file from the package.

### Project

- Open-source groundwork: contributing guide with an AI-assisted contributions policy, `AGENTS.md`, code of conduct,
  security policy, issue and PR templates, CI, automatic GitHub releases, architecture docs, and third-party
  license notices.

## 1.5.1 - 2026-11-03

### Fixed

- Firefox packaging for Firefox Add-ons: declare data collection permissions (none), final add-on ID, and ship
  unminified sources.

## 1.5.0 - 2026-10-31

### Added

- Firefox support (Fullscreen-friendly path only; Firefox has no tab capture).
- Scenarios: Night, Balanced, Social and Music, plus an optional "Even volume" leveling stage.
- Best quality path (whole-tab capture) as the default, with Fullscreen-friendly as a per-site choice.
- Per-site memory, "Apply to all sites", settings export and import.
- Keyboard shortcuts: Alt+Shift+D toggles protection, Alt+Shift+S cycles scenarios.
- Light, dark and automatic themes; Spanish translation.

### Changed

- Real lookahead limiter in an AudioWorklet: peaks are reduced before they are played instead of after.
- Recovery after a peak is a preset (Fast, Normal, Slow) instead of a free value.

### Fixed

- Only one tab holds Best quality at a time; rebalancing between tabs is serialized so a click can't be lost, and
  other tabs stay protected through the element path.

## 1.4.x and earlier

See the [git history](https://github.com/Joansitoh/decibel-limiter/commits/main).

[Unreleased]: https://github.com/Joansitoh/decibel-limiter/compare/v1.7.0...HEAD
[1.7.0]: https://github.com/Joansitoh/decibel-limiter/compare/v1.6.1...v1.7.0
[1.6.1]: https://github.com/Joansitoh/decibel-limiter/compare/v1.6.0...v1.6.1
[1.6.0]: https://github.com/Joansitoh/decibel-limiter/compare/v1.5.2...v1.6.0
[1.5.2]: https://github.com/Joansitoh/decibel-limiter/releases/tag/v1.5.2
