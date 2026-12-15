import { defineConfig } from '@playwright/test';
import process from 'node:process';
import { ignoredFiles } from './groups.js';

export default defineConfig({
  testDir: '.',
  testIgnore: ignoredFiles(process.env.WEBGL_GROUP),
  // Load the shipped ESM directly. Mixed static and dynamic imports can otherwise
  // reuse Playwright's CommonJS transform of the same workspace bundle.
  build: { external: ['**/packages/strategl/dist/**'] },
  workers: 1,
  updateSnapshots: 'none',
  snapshotPathTemplate: '{testDir}/baselines/{arg}{ext}',
  expect: {
    timeout: 15_000,
    toHaveScreenshot: { threshold: 0, maxDiffPixels: 0, animations: 'disabled' },
  },
  reporter: 'list',
  use: {
    browserName: 'chromium',
    headless: true,
    viewport: { width: 1280, height: 720 },
    deviceScaleFactor: 1,
    launchOptions: {
      args: ['--use-gl=angle', '--use-angle=swiftshader'],
    },
  },
});
