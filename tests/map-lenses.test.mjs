import assert from 'node:assert/strict';
import test from 'node:test';
import { AtlasMap } from '../web/js/map.js';
import { LOCAL_LENSES } from '../web/js/data.js';
import { buildScale } from '../web/js/scales.js';

const population = LOCAL_LENSES.find(lens => lens.id === 'gridPop');
const elevation = LOCAL_LENSES.find(lens => lens.id === 'height');
const makeTile = level => ({ cells: Array.from({ length: 50 }, (_, i) => ({
  pop: (118 - 25 * level) * (i + 1) ** 2, elevation: (level * 20 + i * 43) % 1600 - 600, land: 1,
})) });

function mapWithTiles() {
  const recolors = [];
  const drawn = [];
  const globe = {
    invalidate() { this.dirty = true; },
    draw(map) { drawn.push({ classifier: map.classifier, level: map.level, dirty: this.dirty }); this.dirty = false; },
  };
  const map = Object.assign(Object.create(AtlasMap.prototype), {
    projection: 'globe', level: 2, camera: { scale: 1 },
    data: new Map([[2, 'world'], [3, 'detail'], [4, 'detail']].map(([level, name]) => [`${level}/${name}`, makeTile(level)])),
    visibleTiles: level => level === 2 ? ['world'] : ['detail'],
    onScale: scale => recolors.push(scale), onChange() {}, repaint() {}, globe,
  });
  return { map, recolors, drawn };
}

const signature = ({ method, domain, breaks, counts }) => [method, domain, breaks, counts];

test('projection and resolution changes classify the cells they render', () => {
  for (const lens of [population, elevation]) {
    const { map, recolors, drawn } = mapWithTiles();
    map.setLens(lens);
    for (const [level, zoom] of [[4, 38], [3, 12], [2, 1], [3, 20], [4, 71]]) {
      map.projection = 'flat';
      map.camera.scale = zoom;
      const tiles = map.currentTiles([0, 0, 1, 1]);
      assert.equal(map.level, level);
      const expected = buildScale(tiles[0].cells.map(cell => lens === population ? cell.pop : cell.elevation), lens,
        { preferQuantile: true, sampleLimit: 900, zeroClass: lens === population });
      assert.deepEqual(signature(map.classifier), signature(expected));
      map.projection = 'globe';
      map.globe.dirty = false;
      map.draw();
      assert.equal(map.level, 2);
      const world = map.data.get('2/world');
      const globeScale = buildScale(world.cells.map(cell => lens === population ? cell.pop : cell.elevation), lens,
        { preferQuantile: true, sampleLimit: 900, zeroClass: lens === population });
      assert.deepEqual(signature(map.classifier), signature(globeScale));
      assert.equal(drawn.at(-1).classifier, map.classifier);
      if (level !== 2) {
        assert.equal(drawn.at(-1).dirty, true);
        assert.equal(recolors.at(-1), map.classifier);
      }
    }
  }
});

test('scheduled rescaling invalidates the globe and leaves subsequently selected lenses alone', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { map, recolors } = mapWithTiles();
  for (const lens of [population, elevation]) {
    map.setLens(lens);
    map.globe.dirty = false;
    map.scheduleGridScale();
    t.mock.timers.tick(280);
    assert.equal(recolors.at(-1), map.classifier);
    assert.equal(map.globe.dirty, true);
    const recorded = recolors.length;
    map.scheduleGridScale();
    const result = map.setLens({ id: 'life', code: 'SP.DYN.LE00.IN', scale: 'linear' }, new Map([['A', 67], ['B', 80]]));
    map.globe.dirty = false;
    t.mock.timers.tick(280);
    assert.strictEqual(map.classifier, result);
    assert.equal(recolors.length, recorded);
    assert.equal(map.globe.dirty, false);

    map.setLens(lens);
    map.scheduleGridScale();
    map.projection = 'flat';
    map.camera.scale = map.level === 4 ? 12 : 38;
    map.currentTiles([0, 0, 1, 1]);
    assert.equal(recolors.length, recorded + 1);
    t.mock.timers.tick(280);
    assert.equal(recolors.length, recorded + 1);
  }
});

test('display options repaint every time and invalidate the globe texture only when the grid changes', () => {
  for (const projection of ['globe', 'flat']) {
    const { map } = mapWithTiles();
    map.projection = projection;
    map.options = { grid: true, labels: true, art: true, sites: new Set() };
    const classifier = map.setLens(population);
    let invalidations = 0;
    let repaints = 0;
    map.globe.invalidate = () => { invalidations++; };
    map.repaint = () => { repaints++; };
    function apply(options, gridChanged) {
      const before = invalidations;
      const frames = repaints;
      map.setOptions(options);
      assert.equal(invalidations - before, Number(gridChanged));
      assert.equal(repaints - frames, 1);
      assert.deepEqual(map.options, options);
      assert.strictEqual(map.classifier, classifier);
    }

    // The UI reuses its options object and mutates both booleans and the site set in place.
    const options = { ...map.options, sites: new Set() };
    apply(options, false);
    for (const key of ['labels', 'art', 'grid']) {
      for (const enabled of [false, true]) {
        options[key] = enabled;
        apply(options, key === 'grid');
        apply(options, false);
      }
    }
    options.sites.add(0);
    apply(options, false);
    options.sites.clear();
    apply(options, false);
    const replacement = { ...options, grid: false, sites: new Set([1, 3]) };
    apply(replacement, true);
    replacement.grid = true;
    apply(replacement, true);
  }
});
