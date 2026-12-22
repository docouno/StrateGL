import { diagramReadingZoom, type Footprint, type Port } from 'strategl/layout';

export function roundUp(n: number) {
  return Math.ceil(n * 8) / 8;
}

export function paddedMeasure(measure: (text: string) => Footprint) {
  const padding = 12 / diagramReadingZoom;
  return (text: string): Footprint => {
    const [w, h] = measure(text);
    return [roundUp(w + padding), roundUp(h + padding)];
  };
}

export function port(id: string, side: Port['side'], u: number, v: number): Port {
  return { id, side, u, v, z: 0 };
}
