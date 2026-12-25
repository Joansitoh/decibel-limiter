import { test, expect } from './fixtures.mjs';

/** Real tab capture (see allowCapture in fixtures.mjs). Tones are near-inaudible on purpose. */
test.use({ allowCapture: true });

const TONE_DB = -46;

async function openTone(context, origin, activeTabId) {
  const page = await context.newPage();
  await page.goto(`${origin}/test-audio.html`);
  await page.evaluate(db => {
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    gain.gain.value = 10 ** (db / 20);
    osc.connect(gain).connect(ctx.destination); // Web Audio only: the element path can't see it
    osc.start();
  }, TONE_DB);
  await page.bringToFront();
  return { page, tabId: await activeTabId() };
}

const hqConfig = (tabId, limitDB) => ({
  type: 'setConfig', tabId, enabled: true, audioPath: 'capture', limitDB, scenario: 'custom', levelingEnabled: false,
  loudnessMargin: 0 // peaks only: a tone sits exactly at the ceiling
});

test('two tabs have Best quality at once, each with its own ceiling', async ({
  context, fixtureServer, extMessage, activeTabId
}) => {
  const a = await openTone(context, fixtureServer.origin, activeTabId);
  const b = await openTone(context, fixtureServer.origin, activeTabId);
  expect((await extMessage(hqConfig(a.tabId, -20))).captureActive).toBe(true);
  expect((await extMessage(hqConfig(b.tabId, -55))).captureActive).toBe(true);
  expect((await extMessage({ type: 'getConfig', tabId: a.tabId })).captureActive).toBe(true);

  const level = tabId => async () => Math.round((await extMessage({ type: 'getCurrentDB', tabId })).db ?? -999);
  await expect.poll(level(a.tabId)).toBe(TONE_DB); // under its ceiling: untouched
  await expect.poll(level(b.tabId)).toBe(-55); // limited to its own ceiling

  await b.page.close();
  await expect.poll(level(a.tabId)).toBe(TONE_DB); // closing one leaves the other alone
});

test('player fullscreen on a captured tab fills the screen and gives the window back', async ({
  context, fixtureServer, extMessage, activeTabId
}) => {
  const { page, tabId } = await openTone(context, fixtureServer.origin, activeTabId);
  expect((await extMessage(hqConfig(tabId, -20))).captureActive).toBe(true);
  await page.bringToFront();
  const windowState = () => context.serviceWorkers()[0].evaluate(async id =>
    (await chrome.windows.get((await chrome.tabs.get(id)).windowId)).state, tabId);
  const before = await windowState();
  await page.evaluate(() => document.body.addEventListener('click', () => document.body.requestFullscreen(), { once: true }));
  await page.click('body');
  await expect.poll(windowState).toBe('fullscreen');
  await expect.poll(() => page.evaluate(() => innerWidth === screen.width && innerHeight === screen.height)).toBe(true);
  await page.evaluate(() => document.exitFullscreen());
  await expect.poll(windowState).toBe(before);
});

test('a captured tab that goes digitally silent is reported once and recovers', async ({
  context, fixtureServer, extMessage, activeTabId
}) => {
  const { page, tabId } = await openTone(context, fixtureServer.origin, activeTabId);
  await page.evaluate(() => {
    const ctx = window.__second = new AudioContext();
    return ctx.suspend();
  });
  expect((await extMessage(hqConfig(tabId, -20))).captureActive).toBe(true);
  const silent = () => context.serviceWorkers()[0].evaluate(id => silentCaptures.has(id), tabId);
  await page.waitForTimeout(5000);
  expect(await silent()).toBe(false); // a tone is playing
  await page.goto(`${fixtureServer.origin}/test-audio.html?quiet`);
  await expect.poll(silent, { timeout: 10_000 }).toBe(true);
  // Silence alone is not a problem: without a DRM video playing nothing is flagged.
  expect((await extMessage({ type: 'getConfig', tabId })).unreachable).toBe(false);
});

test('the popup status never claims protection it cannot see', async ({ context, extensionId, fixtureServer, extMessage, activeTabId }) => {
  const { tabId } = await openTone(context, fixtureServer.origin, activeTabId);
  await extMessage(hqConfig(tabId, -20));
  const sw = context.serviceWorkers()[0];
  // No content script there: what a tab opened before installing the extension looks like.
  const page = await context.newPage();
  await page.goto('chrome://version');
  await page.bringToFront();
  const bareTab = await activeTabId();
  expect(await sw.evaluate(id => chromeAsync.pingTab(id), bareTab)).toBe(false);
  expect(await sw.evaluate(id => chromeAsync.pingTab(id), tabId)).toBe(true);

  const popup = await context.newPage();
  await popup.addInitScript(id => { chrome.tabs.query = async () => [{ id, url: 'http://127.0.0.1/' }]; }, tabId);
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await expect(popup.locator('#pathStatus')).toHaveClass(/enabled/);
  await expect(popup.locator('#notice')).toBeHidden();
  await sw.evaluate(id => unreachableTabs.add(id), tabId);
  await expect(popup.locator('#notice')).toBeVisible();
  await expect(popup.locator('#noticeAction')).toBeVisible();
  await expect(popup.locator('#pathLabel')).not.toBeEmpty();
});

/** What hardware DRM looks like from here: a video with DRM keys "plays", and we hear only zeros. */
async function playSilentDrm(page, { keysFirst = true } = {}) {
  await page.evaluate(async early => {
    const access = await navigator.requestMediaKeySystemAccess('org.w3.clearkey', [{
      initDataTypes: ['cenc'], audioCapabilities: [{ contentType: 'audio/mp4; codecs="mp4a.40.2"' }]
    }]);
    const keys = await access.createMediaKeys();
    const rate = 8000, bytes = rate * 60; // 60 s of 8-bit silence
    const wav = new Uint8Array(44 + bytes).fill(128, 44);
    const view = new DataView(wav.buffer);
    const ascii = (at, s) => [...s].forEach((c, i) => { wav[at + i] = c.charCodeAt(0); });
    ascii(0, 'RIFF'); view.setUint32(4, 36 + bytes, true); ascii(8, 'WAVEfmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, rate, true); view.setUint32(28, rate, true);
    view.setUint16(32, 1, true); view.setUint16(34, 8, true); ascii(36, 'data'); view.setUint32(40, bytes, true);
    const el = document.body.appendChild(document.createElement('audio'));
    el.src = URL.createObjectURL(new Blob([wav], { type: 'audio/wav' }));
    if (early) await el.setMediaKeys(keys);
    await el.play();
    if (!early) await el.setMediaKeys(keys);
  }, keysFirst);
}

/** Chrome does this by itself after ~30 s idle. */
async function stopServiceWorker(context, extensionId) {
  const page = await context.newPage();
  await page.goto('chrome://serviceworker-internals');
  await expect(page.locator('body')).toContainText(extensionId);
  await page.locator('[data-command="stop"]').first().click();
  await expect(page.locator('body')).toContainText('STOPPED');
  await page.close();
}

test('the DRM warning survives the service worker going to sleep', async ({
  context, extensionId, fixtureServer, extMessage, activeTabId
}) => {
  const page = await context.newPage();
  await page.goto(`${fixtureServer.origin}/test-audio.html?quiet`);
  await page.bringToFront();
  const tabId = await activeTabId();
  expect((await extMessage(hqConfig(tabId, -20))).captureActive).toBe(true);
  await playSilentDrm(page);
  const state = async () => {
    const { captureActive, unreachable } = await extMessage({ type: 'getConfig', tabId });
    return { captureActive, unreachable };
  };
  await expect.poll(state).toEqual({ captureActive: true, unreachable: true });
  await stopServiceWorker(context, extensionId);
  expect(await state()).toEqual({ captureActive: true, unreachable: true });

  // Pausing to look at the popup must not hide it either; the video going away does.
  await page.evaluate(() => document.querySelector('audio:last-of-type').pause());
  await page.waitForTimeout(500);
  expect(await state()).toEqual({ captureActive: true, unreachable: true });
  await page.reload();
  await expect.poll(state).toEqual({ captureActive: true, unreachable: false });
});

test('DRM keys attached after playback started are noticed too', async ({
  context, fixtureServer, extMessage, activeTabId
}) => {
  const page = await context.newPage();
  await page.goto(`${fixtureServer.origin}/test-audio.html?quiet`);
  await page.bringToFront();
  const tabId = await activeTabId();
  await extMessage(hqConfig(tabId, -20));
  await playSilentDrm(page, { keysFirst: false });
  await expect.poll(async () => (await extMessage({ type: 'getConfig', tabId })).unreachable).toBe(true);
});
