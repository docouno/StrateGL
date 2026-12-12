import { readFile, readdir } from 'node:fs/promises';
import { chromium } from '@playwright/test';

const files = await readdir('/probe/bundle');
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.route('http://localhost/**', async (route) => {
    const file = new URL(route.request().url()).pathname.slice(1);
    if (!file) {
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
    }
    if (!files.includes(file)) {
      return route.abort();
    }
    return route.fulfill({
      contentType: 'text/javascript',
      body: await readFile('/probe/bundle/' + file),
    });
  });
  await page.goto('http://localhost/');
  const report = await page.evaluate(async () => (await import('/receiver.js')).run());
  console.log(JSON.stringify(report, null, 2));
} finally {
  await browser.close();
}
