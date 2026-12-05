import assert from 'node:assert/strict';
import test from 'node:test';
import { Globe } from '../web/js/globe.js';

const WIDTH = 2048, HEIGHT = 1024;
const context = { createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }), putImageData() {} };
const texture = Uint8ClampedArray.from({ length: WIDTH * HEIGHT * 4 }, (_, i) => (Math.imul(i, 0x9e3779b9) >>> 21) ^ i);
const inverseTexture = Uint8ClampedArray.from(texture, value => 255 - value);

// Full direct orthographic resampling: independent of the optimized lookup table.
function reference(diameter, lat, lon, source) {
  const image = new Uint8ClampedArray(diameter * diameter * 4), radius = diameter / 2;
  const phi = lat * (Math.PI / 180), sin = Math.sin(phi), cos = Math.cos(phi);
  for (let row = 0; row < diameter; row++) {
    const b = (radius - row - .5) / radius, half = Math.sqrt(1 - b * b);
    const start = Math.max(0, Math.ceil(radius * (1 - half) - .5));
    const end = Math.min(diameter, Math.floor(radius * (1 + half) - .5) + 1);
    for (let col = start; col < end; col++) {
      const a = (col + .5 - radius) / radius;
      const depth = Math.fround(Math.sqrt(Math.max(0, 1 - b * b - a * a)));
      const light = Math.fround(.78 + .25 * depth + .09 * b - .07 * a);
      const u = (WIDTH + (lon / 360 + .5 + Math.atan2(a, depth * cos - b * sin) / (2 * Math.PI)) * WIDTH) % WIDTH;
      const v = Math.min(HEIGHT - 1, Math.max(0, Math.floor((.5 - Math.asin(Math.min(1, Math.max(-1, b * cos + depth * sin))) / Math.PI) * HEIGHT)));
      const src = 4 * (v * WIDTH + Math.floor(u)), dest = 4 * (row * diameter + col);
      const rim = Math.max(0, .18 - depth) * 42;
      image[dest] = source[src] * light + rim;
      image[dest + 1] = source[src + 1] * light + rim * 1.5;
      image[dest + 2] = source[src + 2] * light + rim * 1.8;
      image[dest + 3] = 255;
    }
  }
  return image;
}

test('CPU projection equals direct resampling across cache, texture and size changes', () => {
  const globe = Object.assign(Object.create(Globe.prototype), {
    raster: { width: 32, height: 32, getContext: () => context }, pixels: texture,
  });
  let seed = 0x29a04fa6;
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32; };
  for (const diameter of [32, 33, 64, 127, 256, 430]) {
    const latitudes = [0, 0, 0, 0, 21, 22, 21, 21, 21, -90, -90, -90, -90, 90, 90, 90];
    const boundaries = [-180, 180, -180 + 2 ** -45, 180 - 2 ** -45, -600, 600];
    for (const [i, lat] of latitudes.entries()) {
      const lon = boundaries[i] ?? 360 * random() - 180;
      globe.shadeSphere(diameter, lat, lon);
      assert.deepEqual(globe.image.data, reference(diameter, lat, lon, globe.pixels), `${diameter}: ${lat}, ${lon}`);
    }
    // A new underlying texture must be reflected even when the latitude is cached.
    globe.pixels = inverseTexture;
    globe.shadeSphere(diameter, 90, 179.999);
    assert.deepEqual(globe.image.data, reference(diameter, 90, 179.999, globe.pixels));
    globe.pixels = texture;
  }
});
