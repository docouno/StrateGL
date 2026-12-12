interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface Entry extends Rect {
  id: number;
  visited: number;
}

// Cap the cell count independently of backing dimensions and the number of
// references per item independently of its projected size. A near-camera
// envelope can cover the entire screen.
const SIDE_LIMIT = 64;
const CELL_PX = 64;
const MAX_CELLS = 16;

/** Reusable broad phase for closed CSS rectangles. Cell zero holds large items. */
export function createGrid() {
  let heads = new Int32Array(0);
  const links: number[] = [];
  const items: Entry[] = [];
  let columns = 0;
  let rows = 0;
  let scale = 0;
  let count = 0;
  let end = 0;
  let query = 0;
  let x0 = 0;
  let y0 = 0;
  let width = 0;

  function range({ left, top, right, bottom }: Rect, gap: number): number {
    x0 = Math.min(columns - 1, Math.max(0, Math.floor((left - gap) * scale)));
    y0 = Math.min(rows - 1, Math.max(0, Math.floor((top - gap) * scale)));
    const x1 = Math.min(columns - 1, Math.max(0, Math.floor((right + gap) * scale)));
    const y1 = Math.min(rows - 1, Math.max(0, Math.floor((bottom + gap) * scale)));
    width = x1 - x0 + 1;
    return width * (y1 - y0 + 1);
  }

  function cellAt(j: number): number {
    return 1 + (y0 + Math.floor(j / width)) * columns + x0 + (j % width);
  }

  function link(cell: number, entry: number): void {
    links[end] = entry;
    links[end + 1] = heads[cell]!;
    heads[cell] = end;
    end += 2;
  }

  return {
    reset(width: number, height: number): void {
      scale = 1 / Math.max(CELL_PX, width / SIDE_LIMIT, height / SIDE_LIMIT);
      columns = Math.floor(width * scale) + 1;
      rows = Math.floor(height * scale) + 1;
      const length = 1 + columns * rows;
      if (heads.length < length) {
        heads = new Int32Array(length * 2);
      }
      heads.fill(-1, 0, length);
      count = end = query = 0;
    },
    add(left: number, top: number, right: number, bottom: number, id: number): void {
      const row = count++;
      const item = (items[row] ??= { left, top, right, bottom, id, visited: 0 });
      item.left = left;
      item.top = top;
      item.right = right;
      item.bottom = bottom;
      item.id = id;
      item.visited = 0;
      const cells = range(item, 0);
      if (cells > MAX_CELLS) {
        link(0, row);
        return;
      }
      for (let j = 0; j < cells; j++) {
        link(cellAt(j), row);
      }
    },
    some(rect: Rect, gap: number, test?: (id: number) => boolean): boolean {
      query++;
      const cells = range(rect, gap);
      const left = rect.left - gap;
      const top = rect.top - gap;
      const right = rect.right + gap;
      const bottom = rect.bottom + gap;
      for (let j = -1; j < cells; j++) {
        const cell = j < 0 ? 0 : cellAt(j);
        for (let i = heads[cell]!; i >= 0; i = links[i + 1]!) {
          const item = items[links[i]!]!;
          if (item.visited === query) {
            continue;
          }
          item.visited = query;
          if (
            item.left <= right &&
            item.right >= left &&
            item.top <= bottom &&
            item.bottom >= top &&
            (!test || test(item.id))
          ) {
            return true;
          }
        }
      }
      return false;
    },
  };
}
