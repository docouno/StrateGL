import { expect, type Page } from '@playwright/test';

export const examples = [
  { text: 'Київ 7', kind: 0 },
  { text: 'Ёж', kind: 0 },
  { text: 'Ґанок', kind: 0 },
  { text: 'Ўскраіна', kind: 0 },
  { text: '北京', kind: 3, wrong: '京北' },
  { text: '東京駅', kind: 3, wrong: '□□□' },
  { text: 'とうきょう', kind: 3 },
  { text: '서울', kind: 3 },
  { text: '👩‍🚀', kind: 4, wrong: '👩🚀' },
  { text: 'Gate 👩‍🚀 2', kind: 4 },
  { text: '👩🏽‍🚀', kind: 4 },
  { text: 'A❤️B', kind: 4 },
  { text: 'محطة A 12', kind: 4, rtl: true, wrong: 'محطة A 21' },
  { text: 'Gate 12 محطة', kind: 4 },
  { text: '12 • محطة A', kind: 4, rtl: true },
  { text: 'سلام', kind: 4, rtl: true, wrong: 'س\u200cل\u200cا\u200cم' },
  { text: 'لا', kind: 4, rtl: true },
  { text: 'A\u0301', kind: 4, wrong: '' },
  { text: '  محطة A 12  ', kind: 4, rtl: true },
];

// A runtime fixture has a different document and inherits the browser's
// default serif face unless we explicitly transfer the map's CSS and language.
export async function captureFonts(page: Page) {
  const client = await page.context().newCDPSession(page);
  try {
    await client.send('DOM.enable');
    await client.send('CSS.enable');
    const typography = await page.evaluate(async (examples) => {
      const surface = document.querySelector<HTMLElement>('.graph-host canvas, #host')!;
      const stack = getComputedStyle(surface).fontFamily;
      const language = surface.closest<HTMLElement>('[lang]')?.lang ?? '';
      const group = document.createElement('div');
      group.id = 'font-probes';
      group.style.cssText = 'position:fixed;inset:0;z-index:-1;white-space:pre';
      group.lang = language;
      const probes = [32, 36].flatMap((size) =>
        examples.map(({ text }) => {
          const span = document.createElement('span');
          span.textContent = text;
          span.dir = 'auto';
          span.style.font = size + 'px ' + stack;
          group.append(span);
          return { span, text, size };
        }),
      );
      document.body.append(group);
      await document.fonts.ready;
      const ctx = document.createElement('canvas').getContext('2d')!;
      ctx.textAlign = 'left';
      const lines = probes.map(({ span, text, size }) => {
        const direction = getComputedStyle(span).direction === 'rtl' ? 'rtl' : 'ltr';
        ctx.direction = direction;
        ctx.font = span.style.font;
        const m = ctx.measureText(text);
        return {
          text,
          size,
          direction,
          width: m.width,
          left: m.actualBoundingBoxLeft,
          right: m.actualBoundingBoxRight,
          ascent: m.actualBoundingBoxAscent,
          descent: m.actualBoundingBoxDescent,
        };
      });
      return { stack, language, documentLanguage: document.documentElement.lang, lines };
    }, examples);
    const { root } = await client.send('DOM.getDocument');
    const { nodeIds } = await client.send('DOM.querySelectorAll', {
      nodeId: root.nodeId,
      selector: '#font-probes span',
    });
    expect(nodeIds).toHaveLength(typography.lines.length);
    const faces = await Promise.all(
      nodeIds.map(async (nodeId) => {
        const { fonts } = await client.send('CSS.getPlatformFontsForNode', { nodeId });
        expect(fonts.length).toBeGreaterThan(0);
        return fonts.sort((a, b) => a.postScriptName.localeCompare(b.postScriptName));
      }),
    );
    return { ...typography, faces };
  } finally {
    await client.detach();
    await page.evaluate(() => document.getElementById('font-probes')?.remove());
  }
}

export async function restoreFonts(page: Page, expected: Awaited<ReturnType<typeof captureFonts>>) {
  await page.evaluate(({ stack, language, documentLanguage }) => {
    document.documentElement.lang = documentLanguage;
    const { host } = window.runtimeLab;
    host.lang = language;
    host.style.fontFamily = stack;
  }, expected);
  expect(await captureFonts(page)).toEqual(expected);
}
