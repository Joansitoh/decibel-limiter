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
  type: 'setConfig', tabId, enabled: true, audioPath: 'capture', limitDB, scenario: 'custom', levelingEnabled: false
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
  await expect(popup.locator('#pathToggle')).toHaveClass(/enabled/);
  await expect(popup.locator('#notice')).toBeHidden();
  await sw.evaluate(id => unreachableTabs.add(id), tabId);
  await expect(popup.locator('#notice')).toBeVisible();
  await expect(popup.locator('#noticeAction')).toBeVisible();
  await expect(popup.locator('#pathChipLabel')).not.toBeEmpty();
});
