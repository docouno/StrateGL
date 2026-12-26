import { expect, it } from 'vitest';
import { defaultSettings, parseSettings, serializeSettings } from './settings';

it('opens a clean URL in the 10k overview with side-by-side previews and ports', () => {
  expect(parseSettings('')).toMatchObject({
    scene: 'prisms-10k',
    pack: 'prisms',
    mode: 'isometric',
    drawer: 'closed',
    night: true,
    mono: false,
    labels: true,
    names: 'base',
    motion: 'system',
    preview: 'both',
    previewTheme: 'inherit',
    lit: false,
    debug: { footprint: false, ports: true, origin: false },
  });
  expect(serializeSettings(defaultSettings)).toBe('');
});

it('scopes placement to one preset independently of the projection', () => {
  const scene = '?scene=placement-modes';
  for (const placement of ['continuous', 'docked']) {
    const query = scene + '&placement=' + placement + '&mode=plan';
    const settings = parseSettings(query);
    expect(settings).toMatchObject({ scene: 'placement-modes', placement, mode: 'plan' });
    expect(serializeSettings(settings)).toBe(query);
    expect(serializeSettings({ ...settings, scene: 'nested-graph' })).toBe(
      '?scene=nested-graph&mode=plan',
    );
  }
  for (const suffix of [
    '',
    '&placement=separated',
    '&placement=plan',
    '&placement=docked&placement=docked',
  ]) {
    const settings = parseSettings(scene + suffix);
    expect(settings.placement).toBe('separated');
    expect(serializeSettings(settings)).toBe(scene);
  }
  expect(parseSettings('?scene=shared-corridors&placement=docked')).toEqual({
    ...defaultSettings,
    scene: 'shared-corridors',
  });
  expect(
    serializeSettings({ ...parseSettings('?scene=placement&edit=0&lod=0'), scene: 'nested-graph' }),
  ).toBe('?scene=nested-graph');
});

it('scopes overlay-regions edition, access and cache parameters to that preset', () => {
  const query = '?scene=overlay-regions&edition=v2&access=restricted&cache=tight&mode=plan';
  const settings = parseSettings(query);
  expect(settings).toMatchObject({
    scene: 'overlay-regions',
    edition: 'v2',
    access: 'restricted',
    cache: 'tight',
    mode: 'plan',
  });
  expect(serializeSettings(settings)).toBe(query);
  expect(serializeSettings({ ...settings, scene: 'precomputed' })).toBe(
    '?scene=precomputed&mode=plan',
  );
  expect(parseSettings('?scene=precomputed&edition=v2&access=restricted&cache=tight')).toEqual({
    ...defaultSettings,
    scene: 'precomputed',
  });
  expect(
    parseSettings('?scene=overlay-regions&edition=v3&access=revoked&cache=small'),
  ).toMatchObject({
    scene: 'overlay-regions',
    edition: 'v1',
    access: 'all',
    cache: 'default',
  });
});

it.each(['labels-sparse', 'labels-dense', 'labels-regions', 'precomputed', 'overlay-regions'])(
  'restores the %s map with labels hidden and defaults a malformed flag to visible',
  (scene) => {
    const query = '?scene=' + scene + '&labels=0&names=multilingual';
    const settings = parseSettings(query);
    expect(settings).toMatchObject({ scene, labels: false, names: 'multilingual' });
    expect(serializeSettings(settings)).toBe(query);
    expect(parseSettings(query + '&labels=1').labels).toBe(true);
    expect(parseSettings('?labels=false').labels).toBe(true);
    expect(parseSettings(query + '&names=multilingual').names).toBe('base');
    expect(parseSettings('?names=unknown').names).toBe('base');
    expect(serializeSettings(parseSettings('?names=base'))).toBe('');
  },
);

it('round trips every field and canonicalizes order independently of URL order', () => {
  const query =
    '?debug=origin,ports,footprint&lit=1&previewTheme=light&preview=plan&motion=allow&mono=1&night=0&drawer=assets&pack=prisms&mode=plan&scene=far-coords';
  const settings = parseSettings(query);
  expect(settings).toMatchObject({
    scene: 'far-coords',
    mode: 'plan',
    drawer: 'assets',
    night: false,
    mono: true,
    motion: 'allow',
    preview: 'plan',
    previewTheme: 'light',
    lit: true,
    debug: { footprint: true, ports: true, origin: true },
  });
  const result = serializeSettings(settings);
  expect(result).toBe(
    '?scene=far-coords&mode=plan&drawer=assets&night=0&mono=1&motion=allow&preview=plan&previewTheme=light&lit=1&debug=footprint%2Cports%2Corigin',
  );
  expect(parseSettings(result)).toEqual(settings);
});

it('defaults invalid and repeated fields independently and keeps the explicit empty overlay', () => {
  expect(
    parseSettings('?scene=far-coords&mode=plan&mode=plan&drawer=side&night=true&unused=1'),
  ).toEqual({ ...defaultSettings, scene: 'far-coords' });
  for (const debug of ['none,origin', 'origin,origin', 'bogus', '']) {
    expect(parseSettings('?debug=' + debug).debug).toEqual(defaultSettings.debug);
  }
  const empty = parseSettings('?debug=none');
  expect(empty.debug).toEqual({ footprint: false, ports: false, origin: false });
  expect(serializeSettings(empty)).toBe('?debug=none');
});

it('uses the placement flags only on the editable fixture', () => {
  const query = '?scene=placement&mode=plan&edit=0&lod=0';
  const settings = parseSettings(query);
  expect(settings).toMatchObject({ scene: 'placement', edit: false, lod: false });
  expect(serializeSettings(settings)).toBe(query);
  expect(parseSettings(query + '&edit=0&lod=invalid')).toMatchObject({ edit: true, lod: true });
  expect(parseSettings('?edit=0&lod=0')).toEqual(defaultSettings);
});

it.each([
  'shared-corridors',
  'precomputed',
  'spatial-summaries',
  'lod-regions',
  'lod-uneven',
  'lod-deep',
  'lod-flat-100k',
])('round trips the LOD preset %s', (scene) => {
  const query = '?scene=' + scene + '&mode=plan&motion=reduce';
  expect(serializeSettings(parseSettings(query))).toBe(query);
});

it.each(['routed-plan', 'mermaid-flowchart', 'drakon'])(
  'canonicalizes %s in plan and retains map preferences',
  (name) => {
    const plan = parseSettings('?scene=' + name + '&mode=isometric&labels=0&names=multilingual');
    expect(plan).toMatchObject({
      scene: name,
      mode: 'plan',
      labels: false,
      names: 'multilingual',
    });
    const search = '?scene=' + name + '&mode=plan&labels=0&names=multilingual';
    expect(serializeSettings({ ...plan, mode: 'isometric' })).toBe(search);
    expect(parseSettings(search)).toEqual(plan);
    expect(parseSettings('?scene=' + name).mode).toBe('plan');
  },
);
