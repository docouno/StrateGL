import { createExperimentalLodBackend, createViewportCamera, type ViewMode } from 'strategl';
import { city, frontier, threshold, type Cut } from './city.js';
import { paint, register, type Appearance, type Method } from './scene.js';
import './lab.css';

const data = city();
const single = new URLSearchParams(location.search).has('single');
const app = document.getElementById('root')!;
const select = (name: string, items: string[]) =>
  `<label>${name}<select name="${name}">${items.map((s) => `<option>${s}</option>`).join('')}</select></label>`;
const side = (index: number) => `<section><canvas></canvas><div class="lod-side">
${select('Summary', index ? ['tile', 'blocks'] : ['blocks', 'tile'])}
${select('Transition', ['bbox', 'full', 'bayer', 'swap'])}
<output></output></div></section>`;
app.innerHTML = `<main class="lod-lab ${single ? 'lod-single' : ''}">
<header><strong>StrateGL · LOD</strong><small>${data.count.toLocaleString('en-US')} objects</small>
${select('View', ['isometric', 'plan'])}${select('Theme', ['dark', 'light'])}${select('Pack', ['prisms', 'roofs'])}
<label>Pitch <input type="range" min="0.22" max="14" step="0.01" value="3"><output></output></label>
<label><input type="checkbox" checked> Scrub</label>
<label>Mix <input type="range" min="0" max="1" step="0.01" value="0.5"></label>
<button>Reset</button><a href="/">Workbench ↗</a></header>
<article>${side(0)}${single ? '' : side(1)}</article></main>`;
const [pitch, scrub, mix] = Array.from(app.querySelectorAll('input')) as [
  HTMLInputElement,
  HTMLInputElement,
  HTMLInputElement,
];
const output = app.querySelector('header output')!;
const [mode, theme, skin] = Array.from(app.querySelectorAll('header select')) as [
  HTMLSelectElement,
  HTMLSelectElement,
  HTMLSelectElement,
];
const panels = Array.from(app.querySelectorAll('section'));
let centerU = 202,
  centerV = 110;
function zoom(view: ViewMode, value: number) {
  return view === 'plan' ? value : (2 * value) / Math.sqrt(1.25);
}

function panel(section: HTMLElement) {
  const canvas = section.querySelector('canvas')!;
  const caption = section.querySelector('output')!;
  const [format, method] = Array.from(section.querySelectorAll('select')) as [
    HTMLSelectElement,
    HTMLSelectElement,
  ];
  const camera = createViewportCamera();
  const backend = createExperimentalLodBackend(canvas, {
    invalidate: refresh,
    onStateChange(state) {
      if (state === 'failed') {
        throw backend.error ?? new Error('Renderer failed');
      }
    },
  });
  const install = register(backend, data);
  let current: Cut | undefined, from: Cut | undefined;
  let start = 0;
  let previousLook = '';
  function prepare(look: Appearance) {
    const w = canvas.clientWidth,
      h = canvas.clientHeight;
    if (canvas.width !== Math.round(w * devicePixelRatio)) {
      canvas.width = Math.round(w * devicePixelRatio);
    }
    if (canvas.height !== Math.round(h * devicePixelRatio)) {
      canvas.height = Math.round(h * devicePixelRatio);
    }
    camera.resize(w, h);
    camera.setViewMode(look.mode);
    install(look);
    const key = JSON.stringify(look);
    if (key !== previousLook) {
      current = from = undefined;
      previousLook = key;
    }
  }
  function frame(
    value: number,
    u: number,
    v: number,
    look: Appearance,
    transition: Method,
    progress: number | null,
    beforeDraw?: () => void,
  ) {
    camera.flyTo({ centerU: u, centerV: v, zoom: zoom(look.mode, value) }, 0);
    let a: Cut, b: Cut, t: number;
    if (progress !== null) {
      // Hold the camera fixed while inspecting both sides of the nearest gate.
      a = frontier(data.roots, camera, look.format, undefined, undefined, threshold * 1.05);
      b = frontier(data.roots, camera, look.format, undefined, undefined, threshold * 0.95);
      t = progress;
      current = from = undefined;
    } else {
      b = frontier(data.roots, camera, look.format, current?.open);
      const now = performance.now();
      if (
        current &&
        (current.open.size !== b.open.size || [...b.open].some((id) => !current!.open.has(id)))
      ) {
        from = current;
        start = now;
      }
      current = b;
      t = transition === 'swap' ? 1 : Math.min(1, (now - start) / 180);
      if (t >= 1) {
        from = undefined;
      }
      a = from ?? b;
      if (from) {
        refresh();
      }
    }
    beforeDraw?.();
    const clip = paint(backend, camera, canvas, look.theme, transition, a, b, t);
    return { a, b, clip };
  }
  function update() {
    if (backend.state !== 'ready' || !canvas.clientWidth || !canvas.clientHeight) {
      return;
    }
    const look = {
      mode: mode.value,
      theme: theme.value,
      skin: skin.value,
      format: format.value,
    } as Appearance;
    prepare(look);
    const { a, b, clip } = frame(
      +pitch.value,
      centerU,
      centerV,
      look,
      method.value as Method,
      scrub.checked ? +mix.value : null,
    );
    caption.textContent = `${clip ? a.instances + ' → ' : ''}${b.instances} rows · ${b.open.size} open · ${b.deferred} deferred`;
  }
  canvas.onpointerdown = (e) => canvas.setPointerCapture(e.pointerId);
  canvas.onpointermove = (e) => {
    if (!canvas.hasPointerCapture(e.pointerId)) {
      return;
    }
    camera.panBy(e.movementX, e.movementY);
    centerU = camera.centerU;
    centerV = camera.centerV;
    refresh();
  };
  canvas.onwheel = (e) => {
    e.preventDefault();
    scrub.checked = false;
    pitch.value = String(+pitch.value * Math.exp(-e.deltaY * 0.001));
    refresh();
  };
  return { prepare, frame, canvas, update, backend };
}
let pending = false;
function refresh() {
  if (single || pending) {
    return;
  }
  pending = true;
  requestAnimationFrame(() => {
    pending = false;
    output.textContent = (+pitch.value).toFixed(2) + ' px';
    mix.disabled = !scrub.checked;
    for (const view of views) {
      view.update();
    }
  });
}
const views = panels.map(panel);
app.oninput = (e) => {
  if (e.target === pitch) {
    scrub.checked = false;
  }
  refresh();
};
app.querySelector('button')!.onclick = () => {
  centerU = 202;
  centerV = 110;
  pitch.value = '3';
  mix.value = '.5';
  scrub.checked = true;
  refresh();
};
if (single) {
  Object.assign(window, { lod: views[0] });
} else {
  new ResizeObserver(refresh).observe(app.querySelector('article')!);
}
