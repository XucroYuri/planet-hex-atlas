import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { near } from '../web/js/data.js';
import { AtlasMap, placesInView } from '../web/js/map.js';

const read = name => JSON.parse(readFileSync(new URL(`../web/data/${name}.json`, import.meta.url)));
const cities = read('cities');
const sites = [...read('sites'), ...read('heritage-points')];
const boundarySites = [-90, -88, -2, 0, 2, 88, 90].flatMap(lat =>
  [-180, -178, -2, 0, 2, 178, 180].flatMap(lon => [-1e-12, 0, 1e-12].flatMap(offset =>
    lon + offset >= -180 && lon + offset <= 180 ? [[null, 0, '', '', lat, lon + offset]] : [])));
test('pointer selection matches the nearest visible marker including circular edges and last-drawn ties', () => {
  const hits = [{x: 6, y: 8, radius: 10}, {x: -6, y: -8, radius: 10}, {x: 10, y: 0, radius: 10}];
  const map = { hits };
  assert.equal(AtlasMap.prototype.markAt.call(map, 0, 0), hits[2]);
  for (let i = 0; i < 128; i++) hits.push({x: (i * 71 % 101) / 2, y: (i * 53 % 139) / 2, radius: [4, 7.5, 10][i % 3]});
  const points = hits.flatMap(({x, y, radius}) => [[x, y], [x + radius, y], [x - radius, y], [x, y + radius], [x + radius, y + radius]]);
  for (const [x, y] of [...points, [NaN, 0], [Infinity, 0], [-1000, -1000]]) {
    let expected, nearest = Infinity;
    for (const hit of hits) {
      const distance = Math.hypot(x - hit.x, y - hit.y);
      if (distance <= hit.radius && distance <= nearest) { expected = hit; nearest = distance; }
    }
    assert.equal(AtlasMap.prototype.markAt.call(map, x, y), expected);
  }
});

const inside = (place, { camera: { lat, lon, scale }, width, height }) => {
  const x = width / 2 + (near(place[5], lon) - lon) * scale;
  const y = height / 2 - (place[4] - lat) * scale;
  return x > -16 && x < width + 16 && y > -16 && y < height + 16;
};

// The bucket index may include extra points, but must keep every visible point
// in its original order, since overlapping markers use first-come priority.
test('spatial buckets preserve visible records and order at the date line, poles and zoom thresholds', () => {
  let seed = 0x1d09fc9;
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
  const views = [];
  for (const lat of [-90, -89.999, -60, 0, 60, 89.999, 90]) {
    for (const lon of [-180, -179.9999, 0, 179.9999, 180]) {
      views.push({ projection: 'flat', camera: { lat, lon, scale: 32 }, width: 1000, height: 680 });
    }
  }
  for (let i = 0; i < 100; i++) views.push({
    projection: 'flat', camera: { lat: -90 + 180 * random(), lon: -180 + 360 * random(), scale: 32 + 258 * random() },
    width: 320 + 1680 * random(), height: 320 + 880 * random(),
  });
  for (const rows of [cities, read('overview').cities]) {
    assert.ok(rows.every((city, index) => index === 0 || city[6] <= rows[index - 1][6]), 'city population order');
  }
  for (const view of views) for (const places of [cities, sites, boundarySites]) {
    const expected = places.filter(place => inside(place, view));
    const actual = placesInView(places, view).filter(place => inside(place, view));
    assert.deepEqual(actual, expected, JSON.stringify(view));
  }
  const view = { projection: 'globe', camera: { lat: 0, lon: 0, scale: 200 }, width: 1000, height: 680 };
  assert.equal(placesInView(cities, view), cities);
  view.projection = 'flat';
  view.camera.scale = 31.999;
  assert.equal(placesInView(cities, view), cities);
  view.camera.scale = 32;
  view.width = 10000;
  assert.equal(placesInView(cities, view), cities);
});
