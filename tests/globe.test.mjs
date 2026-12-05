import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { near, tileKey, unpack, wrap } from '../web/js/data.js';
import { Globe } from '../web/js/globe.js';
import { AtlasMap } from '../web/js/map.js';

const globe = Object.create(Globe.prototype);
const RAD = Math.PI / 180;
const VIEWPORTS = [[320, 480], [390, 844], [844, 390], [1280, 720], [2560, 360]];

function seededRandom(seed) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

function mapAt([width, height], lat, lon, zoom = 1) {
  const minScale = Math.min(width / 368, height / 190);
  return { width, height, minScale, camera: { lat, lon, scale: minScale * zoom } };
}

function direction(lat, lon) {
  const phi = lat * RAD, lambda = lon * RAD;
  const cos = Math.cos(phi);
  return [cos * Math.cos(lambda), cos * Math.sin(lambda), Math.sin(phi)];
}

function dot(a, b) {
  return a.reduce((sum, component, i) => sum + component * b[i], 0);
}

function assertClose(actual, expected, tolerance, label) {
  const error = Math.hypot(...expected.map((component, i) => actual[i] - component));
  assert.ok(error <= tolerance, `${label}: got ${actual}, expected ${expected}, error ${error}`);
}

function assertGeo([lat, lon], label) {
  assert.ok(lat >= -90 && lat <= 90, `${label}: latitude ${lat}`);
  assert.ok(lon >= -180 && lon < 180, `${label}: longitude ${lon}`);
}

function screenPoint(map, east, north) {
  const { x, y, radius } = globe.geometry(map);
  return [x + radius * east, y - radius * north];
}

function checkProjection(map, point, label) {
  const { lat, lon } = map.camera;
  const unit = direction(...point);
  const depth = dot(unit, direction(lat, lon));
  const screen = globe.project(map, ...point);
  // Allow for independent evaluation of the depth cutoff in floating point.
  if (depth < .015 - 1e-12) {
    assert.deepEqual(screen, [Infinity, Infinity], label);
  } else if (depth > .015 + 1e-12) {
    const east = dot(unit, direction(0, lon + 90));
    const north = dot(unit, direction(lat + 90, lon));
    assertClose(screen, screenPoint(map, east, north), 1e-9, label);
    const recovered = globe.inverse(map, ...screen);
    assertGeo(recovered, label);
    assertClose(direction(...recovered), unit, 1e-11, label);
    return recovered;
  }
}

test('seeded globe projections agree with an orthonormal camera frame and round-trip in the visible cap', () => {
  const random = seededRandom(0x5eedc0de);
  for (let i = 0; i < 1024; i++) {
    const latitude = i % 8 === 0 ? 90 : i % 8 === 1 ? -90 : 180 * random() - 90;
    const map = mapAt(VIEWPORTS[i % VIEWPORTS.length], latitude, 360 * random() - 180, 1 + 1.1 * random());
    const point = [Math.asin(2 * random() - 1) / RAD, 360 * random() - 180];
    checkProjection(map, point, `project sample ${i}`);

    const angle = 2 * Math.PI * random();
    const depth = .016 + .984 * random();
    const distance = Math.sqrt(1 - depth ** 2);
    const screen = screenPoint(map, distance * Math.cos(angle), distance * Math.sin(angle));
    const recovered = globe.inverse(map, ...screen);
    assertGeo(recovered, `inverse sample ${i}`);
    assertClose(globe.project(map, ...recovered), screen, 1e-9, `inverse sample ${i}`);
  }
});

test('the overlay cutoff hides the back and a narrow front band while the full disk can be picked', () => {
  const map = mapAt(VIEWPORTS[1], 0, 0);
  for (const depth of [-1, -1e-8, 0, 1e-8, .015 - 1e-8]) {
    assert.deepEqual(globe.project(map, 0, Math.acos(depth) / RAD), [Infinity, Infinity], `depth ${depth}`);
  }
  for (const depth of [.015 + 1e-8, .8, 1]) {
    const actual = globe.project(map, 0, Math.acos(depth) / RAD);
    assertClose(actual, screenPoint(map, Math.sqrt(1 - depth ** 2), 0), 1e-9, `depth ${depth}`);
  }
  const inBand = globe.inverse(map, ...screenPoint(map, Math.sqrt(1 - .01 ** 2), 0));
  assertGeo(inBand, 'front band');
  assertClose(inBand, [0, Math.acos(.01) / RAD], 1e-9, 'front band');

  // A real pointer coordinate at the north rim used to return [NaN, NaN].
  const productionMap = { ...mapAt(VIEWPORTS[0], 21, 66), projection: 'globe', globe };
  const northRim = AtlasMap.prototype.geo.call(productionMap, 160, 128);
  assertClose(northRim, [69, -114], 1e-9, '320 × 480 north rim');
  assert.deepEqual(AtlasMap.prototype.geo.call(productionMap, 160, 127.99), [NaN, NaN]);

  const random = seededRandom(0x385b3c47);
  for (let i = 0; i < 128; i++) {
    const lat = 180 * random() - 90, lon = 360 * random() - 180;
    const view = mapAt(VIEWPORTS[i % VIEWPORTS.length], lat, lon, 1 + 1.1 * random());
    const angle = 2 * Math.PI * random();
    const east = Math.cos(angle), north = Math.sin(angle);
    const label = `rim sample ${i}`;
    const picked = globe.inverse(view, ...screenPoint(view, east, north));
    assertGeo(picked, label);
    // The square root that restores depth amplifies tangency roundoff.
    assert.ok(Math.abs(dot(direction(...picked), direction(lat, lon))) < 2e-7, label);
    const outside = screenPoint(view, east * (1 + 1e-7), north * (1 + 1e-7));
    assert.deepEqual(globe.inverse(view, ...outside), [NaN, NaN], label);
  }
});

test('multiple turns in camera and target longitudes preserve projection and canonical inverse longitude', () => {
  const centerMap = mapAt(VIEWPORTS[1], 21, -720);
  assertClose(globe.inverse(centerMap, ...screenPoint(centerMap, 0, 0)), [21, 0], 1e-10, 'camera at -720°');

  const lon = 170.25;
  const point = [28, -176.5];
  const screen = globe.project(mapAt(VIEWPORTS[1], 21, lon), ...point);
  // Quarter-degree offsets remain exactly representable even for the large aliases.
  for (const turns of [-(2 ** 40), -9, -2, 0, 1, 12, 2 ** 40]) {
    const map = mapAt(VIEWPORTS[1], 21, lon + 360 * turns);
    assertClose(globe.project(map, ...point), screen, 1e-9, `camera turns ${turns}`);
    assertClose(globe.project(map, point[0], point[1] - 360 * turns), screen, 1e-9, `target turns ${-turns}`);
    const recovered = globe.inverse(map, ...screen);
    assertGeo(recovered, `camera turns ${turns}`);
    assertClose(recovered, point, 1e-10, `camera turns ${turns}`);
  }
});

test('the inverse resolves near-pole latitudes and returns equivalent directions at the poles', () => {
  for (const sign of [-1, 1]) {
    const map = mapAt(VIEWPORTS[1], sign * 45, 66);
    for (const latitude of [sign * (90 - 1e-7), sign * 90]) {
      for (const longitude of [-177, 94]) {
        const recovered = globe.inverse(map, ...globe.project(map, latitude, longitude));
        assertGeo(recovered, `pole ${latitude}/${longitude}`);
        assertClose(direction(...recovered), direction(latitude, longitude), 2e-12, `pole ${latitude}/${longitude}`);
      }
    }
    const poleCamera = mapAt(VIEWPORTS[1], sign * 90, -179);
    const center = globe.inverse(poleCamera, ...screenPoint(poleCamera, 0, 0));
    assertGeo(center, 'polar camera');
    assertClose(direction(...center), direction(sign * 90, -179), 2e-12, 'polar camera');
  }
});

test('nonfinite angles and pixels cannot produce valid globe or tile picks', () => {
  const map = mapAt(VIEWPORTS[0], 21, 66);
  for (const bad of [NaN, Infinity, -Infinity]) {
    assert.ok(Number.isNaN(wrap(bad)));
    assert.ok(Number.isNaN(near(bad, 66)));
    assert.ok(Number.isNaN(near(66, bad)));
    assert.equal(AtlasMap.prototype.placeCell.call(map, 3, bad, 66), null);
    assert.equal(AtlasMap.prototype.placeCell.call(map, 3, 21, bad), null);
    assert.deepEqual(globe.project(map, bad, 66), [NaN, NaN]);
    assert.deepEqual(globe.project(map, 21, bad), [NaN, NaN]);
    assert.deepEqual(globe.inverse(map, bad, 240), [NaN, NaN]);
    assert.deepEqual(globe.inverse(map, 160, bad), [NaN, NaN]);
    for (const camera of [mapAt(VIEWPORTS[0], bad, 66), mapAt(VIEWPORTS[0], 21, bad)]) {
      assert.deepEqual(globe.inverse(camera, ...screenPoint(camera, 0, 0)), [NaN, NaN]);
    }
  }
});

test('longitude wrapping and nearest aliases are periodic across representable turns and ties', () => {
  const random = seededRandom(0xb422dd01);
  // Binary fractions and bounded turns keep the test inputs and aliases exact.
  const sampleLongitude = () => (Math.floor(random() * 360 * 1024) / 1024 - 180) + 360 * (Math.floor(41 * random()) - 20);
  const canonical = (lon) => lon - 360 * Math.floor((lon + 180) / 360);
  for (let i = 0; i < 512; i++) {
    const lon = sampleLongitude(), center = sampleLongitude();
    const shifted = lon + 360 * (Math.floor(41 * random()) - 20);
    assert.equal(wrap(lon), canonical(lon));
    assert.equal(wrap(shifted), wrap(lon));
    assert.equal(wrap(wrap(lon)), wrap(lon));
    const nearest = near(shifted, center);
    assert.equal(nearest, center + canonical(lon - center));
    assert.ok(nearest >= center - 180 && nearest < center + 180);
    assert.equal(wrap(nearest), wrap(lon));
    assert.equal(near(center + 180, center), center - 180);
    const lat = 180 * random() - 90;
    assert.equal(tileKey(lat, shifted), tileKey(lat, lon));
  }
});

test('20-degree tiles own their lower edges with the poles clamped and the dateline wrapped', () => {
  const step = 2 ** -10;
  function adjacent(value, up) {
    if (value === 0) return up ? Number.MIN_VALUE : -Number.MIN_VALUE;
    const f = new Float64Array([value]);
    const bits = new BigUint64Array(f.buffer);
    bits[0] += (value > 0) === up ? 1n : -1n;
    return f[0];
  }
  for (let col = 0; col < 18; col++) {
    const edge = -180 + 20 * col;
    assert.equal(tileKey(0, edge - step), `4-${(col + 17) % 18}`);
    assert.equal(tileKey(0, edge), `4-${col}`);
    assert.equal(tileKey(0, edge + step), `4-${col}`);
    assert.equal(tileKey(0, adjacent(edge, false)), `4-${(col + 17) % 18}`);
    assert.equal(tileKey(0, adjacent(edge, true)), `4-${col}`);
  }
  assert.equal(tileKey(0, 180), '4-0');
  assert.equal(tileKey(0, adjacent(180, false)), '4-17');
  assert.equal(tileKey(0, adjacent(180, true)), '4-0');
  for (let row = 0; row < 9; row++) {
    const edge = -90 + 20 * row;
    if (row > 0) assert.equal(tileKey(edge - step, 0), `${row - 1}-9`);
    assert.equal(tileKey(adjacent(edge, false), 0), `${Math.max(0, row - 1)}-9`);
    assert.equal(tileKey(adjacent(edge, true), 0), `${row}-9`);
    assert.equal(tileKey(edge, 0), `${row}-9`);
    assert.equal(tileKey(edge + step, 0), `${row}-9`);
  }
  assert.equal(tileKey(90, 0), '8-9');
});

test('published H3 cells keep their tile, nearest boundary aliases and identity after a visible round trip', () => {
  const context = {};
  runInNewContext(readFileSync(new URL('../web/vendor/h3.js', import.meta.url), 'utf8'), context);
  const { h3 } = context;
  const previous = globalThis.h3;
  globalThis.h3 = h3;
  try {
    const random = seededRandom(0xf23c7b19);
    const cameras = [mapAt(VIEWPORTS[1], 58, 174), mapAt(VIEWPORTS[3], -53, -178)];
    const tiles = [[2, 'world'], [3, '0-0'], [3, '8-17'], [4, '0-17'], [4, '4-9'], [4, '8-0']];
    for (const [level, name] of tiles) {
      const bytes = readFileSync(new URL(`../web/data/h${level}/${name}.bin`, import.meta.url));
      const cells = unpack(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      const samples = new Set([0, cells.length - 1]);
      const polar = new Set([-90, 90].map(pole => h3.latLngToCell(pole, 0, level)));
      for (let i = 0; i < 64; i++) samples.add(Math.floor(random() * cells.length));
      if (level === 2) {
        for (const id of polar) {
          const i = cells.findIndex(cell => cell.id === id);
          assert.ok(i >= 0, `missing polar H3 cell ${id}`);
          samples.add(i);
        }
      }
      for (const i of samples) {
        const { id, lat, lon } = cells[i];
        if (level > 2) assert.equal(tileKey(lat, lon), name, id);
        for (const camera of cameras) {
          const recovered = checkProjection(camera, [lat, lon], id);
          if (recovered) assert.equal(h3.latLngToCell(...recovered, level), id);
        }

        const boundary = h3.cellToBoundary(id);
        const start = near(boundary[0][1], lon);
        let center = start;
        for (const [, longitude] of [...boundary.slice(1), boundary[0]]) {
          const nearest = near(longitude, center);
          assert.ok(Math.abs(nearest - center) <= 180 + 1e-10, id);
          const turns = (nearest - longitude) / 360;
          assert.ok(Math.abs(turns - Math.round(turns)) < 1e-12, id);
          center = nearest;
        }
        const winding = Math.abs(center - start) / 360;
        assert.ok(Math.abs(winding - (polar.has(id) ? 1 : 0)) < 1e-12, id);
      }
    }
  } finally {
    if (previous === undefined) delete globalThis.h3;
    else globalThis.h3 = previous;
  }
});
