import { expect, it, vi } from 'vitest';
import { LabelTexture } from '../src/render/webgl-label-texture.js';
import { GLResources, WebGL2Error } from '../src/render/webgl-resources.js';

const uninterrupted = () => false;

function setup(channels: 1 | 4) {
  const gl = {
    TEXTURE_2D: 3553,
    UNSIGNED_BYTE: 5121,
    RED: 6403,
    RGBA: 6408,
    R8: 33321,
    RGBA8: 32856,
    UNPACK_ROW_LENGTH: 3314,
    NO_ERROR: 0,
    getError: vi.fn(() => 0),
    pixelStorei: vi.fn(),
    texImage2D: vi.fn(),
    texSubImage2D: vi.fn(),
  };
  const resources = new GLResources(gl as unknown as WebGL2RenderingContext);
  const texture = new LabelTexture(resources, {}, channels);
  const pixels = new Uint8Array(1024 * 1024 * channels);
  return { gl, texture, pixels };
}

it('addresses R8 glyphs by row stride and skips all transfer work on a resident frame', () => {
  const { gl, texture, pixels } = setup(1);
  expect(gl.texImage2D).toHaveBeenCalledWith(
    gl.TEXTURE_2D,
    0,
    gl.R8,
    1024,
    1024,
    0,
    gl.RED,
    gl.UNSIGNED_BYTE,
    null,
  );
  const tiles = [{ slot: 255, cells: 1, version: 0 }];
  texture.upload({ pixels, tiles }, uninterrupted);
  texture.upload({ pixels, tiles }, uninterrupted);
  expect(gl.texSubImage2D).toHaveBeenCalledTimes(1);
  const call: unknown[] = gl.texSubImage2D.mock.calls[0]!;
  expect(call[8]).toBe(pixels);
  expect([...call.slice(0, 8), call[9]]).toEqual([
    gl.TEXTURE_2D,
    0,
    960,
    960,
    64,
    64,
    gl.RED,
    gl.UNSIGNED_BYTE,
    960 * 1024 + 960,
  ]);
  expect(gl.pixelStorei.mock.calls).toEqual([
    [gl.UNPACK_ROW_LENGTH, 1024],
    [gl.UNPACK_ROW_LENGTH, 0],
  ]);
  expect(gl.getError).toHaveBeenCalledTimes(2);
  pixels[960 * 1024 + 960] = 241;
  tiles[0]!.version++;
  texture.upload({ pixels, tiles }, uninterrupted);
  texture.upload({ pixels, tiles }, uninterrupted);
  expect(gl.texSubImage2D).toHaveBeenCalledTimes(2);
});

it('does not publish an interrupted transfer or reuse partially overwritten runs', () => {
  const { gl, texture, pixels } = setup(4);
  const run = { slot: 17, cells: 3, version: 3 };
  const kept = { slot: 0, cells: 1, version: 4 };
  const original = { pixels, tiles: [run, kept] };
  texture.upload(original, uninterrupted);
  const call: unknown[] = gl.texSubImage2D.mock.calls[0]!;
  expect(call[8]).toBe(pixels);
  expect([...call.slice(0, 8), call[9]]).toEqual([
    gl.TEXTURE_2D,
    0,
    64,
    64,
    192,
    64,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    (64 * 1024 + 64) * 4,
  ]);

  const replacement = {
    pixels,
    tiles: [kept, { slot: 18, cells: 1, version: 5 }, { slot: 32, cells: 1, version: 6 }],
  };
  gl.texSubImage2D
    .mockClear()
    .mockReturnValueOnce(undefined)
    .mockImplementationOnce(() => {
      throw new Error('interrupted');
    });
  expect(() => texture.upload(replacement, uninterrupted)).toThrow('interrupted');
  expect(gl.pixelStorei).toHaveBeenLastCalledWith(gl.UNPACK_ROW_LENGTH, 0);
  expect(gl.texSubImage2D).toHaveBeenCalledTimes(2);
  texture.upload(original, uninterrupted);
  expect(gl.texSubImage2D).toHaveBeenCalledTimes(3);

  gl.getError.mockReturnValueOnce(1285);
  expect(() => texture.upload(replacement, uninterrupted)).toThrow(WebGL2Error);
  expect(gl.pixelStorei).toHaveBeenLastCalledWith(gl.UNPACK_ROW_LENGTH, 0);
  gl.texSubImage2D.mockClear();
  texture.upload(replacement, uninterrupted);
  texture.upload(replacement, uninterrupted);
  expect(gl.texSubImage2D).toHaveBeenCalledTimes(2);
});

it('stops at the first revoked tile and retries every unconfirmed slot', () => {
  const { gl, texture, pixels } = setup(4);
  const page = { pixels, tiles: [0, 4].map((slot) => ({ slot, cells: 2, version: 1 })) };
  let interrupted = true;
  const cancelled = () => interrupted;
  texture.upload(page, cancelled);
  expect(gl.pixelStorei).not.toHaveBeenCalled();
  interrupted = false;
  gl.texSubImage2D.mockImplementationOnce(() => {
    interrupted = true;
  });
  texture.upload(page, cancelled);
  expect(gl.texSubImage2D).toHaveBeenCalledOnce();
  expect(gl.pixelStorei).toHaveBeenLastCalledWith(gl.UNPACK_ROW_LENGTH, 0);
  expect(gl.getError).toHaveBeenCalledOnce();
  texture.upload(page, uninterrupted);
  texture.upload(page, uninterrupted);
  expect(gl.texSubImage2D).toHaveBeenCalledTimes(3);
  expect(gl.getError).toHaveBeenCalledTimes(2);
});
