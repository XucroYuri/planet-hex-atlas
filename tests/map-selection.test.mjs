import assert from 'node:assert/strict';
import test from 'node:test';
import { AtlasMap } from '../web/js/map.js';

function harness() {
  const pending = new Map(), selections = [];
  const map = Object.assign(Object.create(AtlasMap.prototype), {
    hits: [], geo: (x, y) => [x, y],
    details: x => new Promise(resolve => pending.set(x, resolve)),
    repaint() {}, onChange() {}, onSelect: value => { selections.push(value); map.setSelection(value); },
  });
  return { map, pending, selections };
}

test('map never replaces a later user selection or camera move with an older tile response', async () => {
  for (const after of ['new-selection', 'clear', 'move', 'another-pick']) {
    const { map, pending, selections } = harness();
    const first = map.selectAt(1, 1);
    const previous = { type: 'cell', cell: { id: 'old' } };
    const latest = { type: 'city', item: ['new'] };
    let second;
    if (after === 'new-selection') map.setSelection(latest);
    if (after === 'clear') map.setSelection(null);
    if (after === 'move') map.changed();
    if (after === 'another-pick') second = map.selectAt(2, 2);
    pending.get(1)(previous);
    await first;
    assert.equal(selections.length, 0, after);
    if (second) {
      pending.get(2)(latest);
      await second;
      assert.deepEqual(selections, [latest]);
    } else if (after !== 'move') assert.equal(map.selected, after === 'clear' ? null : latest);
  }
});

test('newest map pick wins for every completion order', async () => {
  for (const order of [[1, 2, 3], [1, 3, 2], [2, 1, 3], [2, 3, 1], [3, 1, 2], [3, 2, 1]]) {
    const { map, pending, selections } = harness();
    const promises = [1, 2, 3].map(id => map.selectAt(id, id));
    for (const id of order) pending.get(id)({ type: 'cell', cell: { id } });
    await Promise.all(promises);
    assert.deepEqual(selections.map(value => value.cell.id), [3]);
  }
});

test('switching projections preserves the selected place and center; world resets both camera coordinates', () => {
  const { map } = harness();
  map.minScale = 1.5;
  const selection = { type: 'city', item: ['Shanghai'] };
  map.setSelection(selection);
  for (const lat of [-90, -45, 0, 31.23, 90]) for (const lon of [-180, 0, 121.47, 179.999]) {
    for (const zoom of [1.5, 3, 38, 290]) {
      map.focus(lat, lon, zoom);
      const anchor = { ...map.camera };
      for (const mode of ['globe', 'flat', 'globe']) {
        map.setProjection(mode);
        assert.equal(map.camera.lat, anchor.lat);
        assert.equal(map.camera.lon, anchor.lon);
        assert.equal(map.selected, selection);
        assert.equal(map.camera.scale, mode === 'flat' ? zoom : Math.min(zoom, map.minScale * 2.1));
      }
      map.world('globe');
      assert.deepEqual(map.camera, { lat: 21, lon: 66, scale: map.minScale });
    }
  }
});
