/**
 * Extension icons: white is what you hear, cut level at the ceiling; dark is what is held back.
 * Each size has its own grid so every edge falls on a whole pixel. Writes extension/icons/icon<size>.png.
 * Run: node scripts/icons.mjs, then npm run store-art (the art shows the icon).
 */
import path from 'path';
import { fileURLToPath } from 'url';
import { chromium } from '@playwright/test';

const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../extension/icons');

// bars: [top of the white part, top of the dark part or null], left to right. 16 px only has room for three.
const SIZES = {
  16: { corner: 4, x: 3, width: 2, gap: 2, bottom: 13, cut: 6, radius: 0, bars: [[9, null], [7, 2], [7, 4]] },
  32: { corner: 8, x: 5, width: 4, gap: 2, bottom: 27, cut: 12, radius: 1, bars: [[18, null], [14, 8], [14, 4], [14, 9]] },
  48: { corner: 11, x: 6, width: 6, gap: 4, bottom: 41, cut: 18, radius: 2, bars: [[27, null], [21, 12], [21, 7], [21, 14]] },
  128: { corner: 30, x: 18, width: 17, gap: 8, bottom: 110, cut: 49, radius: 5, bars: [[72, null], [56, 32], [56, 18], [56, 38]] }
};

const browser = await chromium.launch({ channel: 'chromium' });
const page = await browser.newPage();
for (const [size, { corner, x, width, gap, bottom, cut, radius, bars }] of Object.entries(SIZES)) {
  const rect = (i, top, end, fill) =>
    `<rect x="${x + i * (width + gap)}" y="${top}" width="${width}" height="${end - top}" rx="${radius}" fill="${fill}"/>`;
  await page.setViewportSize({ width: Number(size), height: Number(size) });
  await page.setContent(`<style>body{margin:0}svg{display:block}</style>
    <svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><rect width="${size}" height="${size}" rx="${corner}" fill="#ff7a14"/>
    ${bars.map(([white, dark], i) => rect(i, white, bottom, '#fff') + (dark === null ? '' : rect(i, dark, cut, '#1a0c02'))).join('')}</svg>`);
  await page.screenshot({ path: path.join(outDir, `icon${size}.png`), omitBackground: true });
}
await browser.close();
