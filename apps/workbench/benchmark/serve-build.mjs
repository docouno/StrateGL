import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export async function serveBuild(page, assets) {
  await page.route('https://workbench.test/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    const file = pathname === '/' ? '/index.html' : pathname;
    if (pathname !== '/' && !/^\/assets\/[\w.-]+\.(js|css)$/.test(file)) {
      return route.fulfill({ status: 404 });
    }
    const body = await readFile(new URL('../dist' + file, import.meta.url));
    assets.set(file, createHash('sha256').update(body).digest('hex'));
    const contentType =
      pathname === '/' ? 'text/html' : file.endsWith('.js') ? 'text/javascript' : 'text/css';
    return route.fulfill({ body, contentType });
  });
}
