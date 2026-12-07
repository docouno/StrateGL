import { expect, test } from '@playwright/test';

test('creates a WebGL 2 context and clears the framebuffer', async ({ page }) => {
  await page.setContent('<canvas width="4" height="4"></canvas>');

  const error = await page.evaluate(() => {
    const gl = document.querySelector('canvas')?.getContext('webgl2');
    if (!gl) {
      throw new Error('Chromium could not create a WebGL 2 context.');
    }

    gl.clearColor(0.25, 0.5, 0.75, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    return gl.getError();
  });

  expect(error).toBe(0);
});
