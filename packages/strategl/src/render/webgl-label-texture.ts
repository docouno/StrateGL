import { LABEL_ATLAS_SIZE, LABEL_CELL, type LabelPage } from './label-batch.js';
import type { GLResources } from './webgl-resources.js';

const COLUMNS = LABEL_ATLAS_SIZE / LABEL_CELL;

/** Residency is local to one renderer generation. The caller binds the texture. */
export class LabelTexture {
  private readonly versions = new Float64Array(COLUMNS * COLUMNS).fill(-1);
  private readonly format: number;

  constructor(
    private readonly resources: GLResources,
    readonly texture: WebGLTexture,
    private readonly channels: 1 | 4,
  ) {
    const { gl } = resources;
    this.format = channels === 1 ? gl.RED : gl.RGBA;
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      channels === 1 ? gl.R8 : gl.RGBA8,
      LABEL_ATLAS_SIZE,
      LABEL_ATLAS_SIZE,
      0,
      this.format,
      gl.UNSIGNED_BYTE,
      null,
    );
    resources.check('Allocate label texture');
  }

  upload({ pixels, tiles }: LabelPage, isInterrupted: () => boolean): void {
    const { versions, resources } = this;
    const { gl } = resources;
    let dirty = false;
    try {
      for (let i = 0; i < tiles.length; i++) {
        const { slot, cells, version } = tiles[i]!;
        const end = slot + cells;
        let j = slot;
        while (j < end && versions[j] === version) {
          j++;
        }
        if (j === end) {
          continue;
        }
        if (!dirty) {
          if (isInterrupted()) {
            return;
          }
          gl.pixelStorei(gl.UNPACK_ROW_LENGTH, LABEL_ATLAS_SIZE);
          dirty = true;
        }
        if (isInterrupted()) {
          return;
        }
        // A shorter replacement can overlap only part of an old run. Invalidate
        // every touched cell even if a later upload aborts the submission.
        versions.fill(-1, slot, end);
        const x = (slot % COLUMNS) * LABEL_CELL;
        const y = Math.floor(slot / COLUMNS) * LABEL_CELL;
        gl.texSubImage2D(
          gl.TEXTURE_2D,
          0,
          x,
          y,
          cells * LABEL_CELL,
          LABEL_CELL,
          this.format,
          gl.UNSIGNED_BYTE,
          pixels,
          (y * LABEL_ATLAS_SIZE + x) * this.channels,
        );
        if (isInterrupted()) {
          return;
        }
      }
    } finally {
      if (dirty) {
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
      }
    }
    if (dirty && !isInterrupted()) {
      // One error check per changed page, none on a resident frame.
      resources.check('Upload label tiles');
      if (isInterrupted()) {
        return;
      }
      for (let i = 0; i < tiles.length; i++) {
        const { slot, cells, version } = tiles[i]!;
        versions.fill(version, slot, slot + cells);
      }
    }
  }
}
