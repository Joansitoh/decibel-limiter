import { test, expect } from './fixtures.mjs';

function finiteDb(sample) {
  const v = [sample?.averageDB, sample?.db].find(x => typeof x === 'number' && Number.isFinite(x));
  return v != null && v > -80 ? v : null;
}

test.describe('Decibel Limiter live', () => {
  test('popup UI loads', async ({ context, extensionId }) => {
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    await expect(popup.locator('#mainToggle')).toBeVisible();
    await expect(popup.locator('#statusLine')).toBeVisible();
  });

  test('first-run tour can be skipped and stays dismissed', async ({ context, extensionId }) => {
    const url = `chrome-extension://${extensionId}/popup.html`;
    const popup = await context.newPage();
    await popup.goto(url);
    const tour = popup.locator('#coachmark');
    await expect(tour).toBeVisible();
    await expect(popup.locator('#coachmarkNext')).toBeFocused();
    await expect(popup.locator('#homeView')).toHaveJSProperty('inert', true);

    await popup.locator('#coachmarkSkip').click();
    await expect(tour).toBeHidden();
    await expect(popup.locator('#homeView')).toHaveJSProperty('inert', false);
    await expect(popup.locator('#mainToggle')).toBeFocused();

    // Skipping counts as seen: the tour doesn't come back on the next open.
    await popup.reload();
    await expect(popup.locator('#mainToggle')).toBeVisible();
    await expect(tour).toBeHidden();

    // Escape also skips, from any step.
    await popup.evaluate(() => chrome.storage.local.remove('seenWhatsNew'));
    await popup.reload();
    await expect(tour).toBeVisible();
    await popup.locator('#coachmarkNext').click();
    await expect(popup.locator('#coachmarkSkip')).toBeVisible();
    await popup.keyboard.press('Escape');
    await expect(tour).toBeHidden();
    expect(await popup.evaluate(() => chrome.storage.local.get('seenWhatsNew'))).toHaveProperty('seenWhatsNew');
  });

  test('fine-tune sliders are saved and a scenario brings its own values back', async ({ context, extensionId }) => {
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    await popup.locator('#coachmarkSkip').click();
    await popup.locator('#tuneButton').click();
    await popup.locator('#tune-limiterRelease').fill('23');
    await popup.locator('#tune-loudnessMargin').fill('0');
    await expect(popup.locator('#tune-limiterRelease-value')).toHaveText('23 dB/s');

    const saved = () => popup.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const { limiterRelease, loudnessMargin, scenario } = await chrome.runtime.sendMessage({ type: 'getConfig', tabId: tab.id });
      return { limiterRelease, loudnessMargin, scenario };
    });
    await expect.poll(saved).toEqual({ limiterRelease: 23, loudnessMargin: 0, scenario: 'custom' });
    await popup.reload();
    await expect(popup.locator('#tune-limiterRelease')).toHaveValue('23');

    await popup.locator('[data-scenario="night"]').click();
    await expect.poll(saved).toEqual({ limiterRelease: 4, loudnessMargin: 7, scenario: 'night' });
    // Even volume off: its two sliders do nothing, so they can't be moved.
    await popup.locator('#evenVolumeToggle').click();
    await expect(popup.locator('#tune-levelingAmount')).toBeDisabled();
  });

  test('element path meters live audio from test page', async ({
    context,
    fixtureServer,
    extMessage,
    activeTabId
  }) => {
    const page = await context.newPage();
    const url = `${fixtureServer.origin}/test-audio.html`;
    await page.goto(url);

    await page.click('#btnStart');
    await expect(page.locator('#btnStop')).toBeEnabled();
    await page.waitForFunction(() => window.__DL_TEST?.isRunning?.() === true);
    await page.bringToFront();

    const tabId = await activeTabId();

    await extMessage({
      type: 'setConfig',
      tabId,
      enabled: true,
      audioPath: 'element',
      limitDB: -20,
      scenario: 'balanced',
      levelingEnabled: true
    });

    await page.bringToFront();
    await page.click('body');

    await expect
      .poll(async () => finiteDb(await extMessage({ type: 'getCurrentDB', tabId })), {
        timeout: 25_000
      })
      .not.toBeNull();

    const cfg = await extMessage({ type: 'getConfig', tabId });
    expect(cfg.enabled).toBe(true);
    expect(cfg.audioPath).toBe('element');
    expect(cfg.captureActive).toBe(false);
  });

  test('best-quality preference soft-handoffs when tabCapture unavailable', async ({
    context,
    fixtureServer,
    extMessage,
    activeTabId
  }) => {
    // tabCapture often cannot start under Playwright; product soft-handoffs to element path.
    const page = await context.newPage();
    const url = `${fixtureServer.origin}/test-audio.html`;
    await page.goto(url);
    await page.click('#btnStart');
    await page.waitForFunction(() => window.__DL_TEST?.isRunning?.() === true);
    await page.bringToFront();

    const tabId = await activeTabId();
    await extMessage({
      type: 'setConfig',
      tabId,
      enabled: true,
      audioPath: 'capture',
      limitDB: -20,
      scenario: 'balanced'
    });

    await page.bringToFront();
    await page.click('body');

    const cfg = await extMessage({ type: 'getConfig', tabId });
    expect(cfg.enabled).toBe(true);
    expect(cfg.captureEnabled).toBe(true);

    await expect
      .poll(async () => finiteDb(await extMessage({ type: 'getCurrentDB', tabId })), {
        timeout: 25_000
      })
      .not.toBeNull();
  });
});
