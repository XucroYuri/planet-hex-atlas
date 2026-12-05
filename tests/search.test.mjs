import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { LOCALES } from '../web/js/i18n.js';
import cityLabels from '../web/i18n/cities.js';
import { createPlaceSearch, createSearchNormalizer, searchKey } from '../web/js/i18n-places.js';

test('normalization matches the original algorithm for all advertised locales and real aliases', () => {
  const load = name => JSON.parse(readFileSync(new URL(`../web/data/${name}.json`, import.meta.url)));
  const cities = load('cities'), sites = load('heritage-points'), atlas = load('atlas');
  const examples = [null, undefined, '', 0, false, '\tABC \n', 'İ I ı i', 'I\u0307 J\u0301 Ì ß ẞ',
    'ΟΣ ΟΣΑ', 'Málaga São Paulo', 'الْقَاهِرَة', 'أإآٱـ', 'K Å Ｉ Ａ', '𐐀𐐨', '👩‍🚀'];
  const aliases = new Set([
    ...examples,
    ...cities.flatMap(city => [city[1], city[2]]),
    ...sites.flatMap(site => [site[2], site[8]]),
    ...atlas.countries.flatMap(country => [country.name, country.zh, country.id, country.iso2, country.wdi]),
    ...Object.values(cityLabels).flatMap(Object.values),
  ]);
  let seed = 0x9f8c75c;
  const alphabet = [...'AİIıJßẞÉéΣςσΑأإآٱكـَ̣́ＡＢ🜁𐐀０- '];
  for (let n = 0; n < 512; n++) {
    let value = '';
    for (let i = 0; i < 8; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      value += alphabet[seed % alphabet.length];
    }
    aliases.add(value);
  }
  for (const { tag } of LOCALES) {
    const normalize = createSearchNormalizer(tag);
    for (const value of aliases) {
      const original = String(value ?? '').normalize('NFKC').toLocaleLowerCase(tag)
        .normalize('NFD').replace(/(\p{Script=Latin})\p{M}+/gu, '$1').normalize('NFC')
        .replace(/[’‘]/g, "'").replace(/[أإآٱ]/g, 'ا').replace(/[\u0640\u064B-\u065F]/g, '').trim();
      assert.equal(normalize(value), original, `${tag}: ${JSON.stringify(value)}`);
    }
  }
});

// Score every alias from scratch, including entries outside the visible top 14.
function fullSearch(entries, query) {
  return entries.map((entry) => {
    const scores = entry.names.map((name) => name === query ? 30 : name.startsWith(query) ? 15 : name.includes(query) ? 3 : 0);
    const best = Math.max(0, ...scores);
    return { entry, score: best ? best + entry.weight : null };
  }).filter(({ score }) => score !== null).sort((a, b) => b.score - a.score).slice(0, 14).map(({ entry }) => entry.id);
}

test('search ranking equals a full scan across every pair of edits, including ties beyond the visible results', () => {
  const names = ['Aachen', 'Málaga', '東京', 'القاهرة', 'ＧＤＰ', 'São Paulo', 'York'];
  const entries = Array.from({ length: 63 }, (_, id) => ({
    id, weight: id % 5,
    names: [names[id % names.length], `New ${names[id % names.length]} ${id}`, `place${id}`].map(searchKey),
  }));
  const queries = new Set(['place', 'place6', 'place62', 'ace', 'new ', 'missing']);
  for (const name of names.map(searchKey)) {
    for (let i = 0; i < name.length; i++) {
      for (let j = i + 1; j <= name.length; j++) queries.add(name.slice(i, j));
    }
  }
  const expected = new Map([...queries].map(query => [query, fullSearch(entries, query)]));
  const search = createPlaceSearch(entries);
  for (const first of queries) {
    for (const second of queries) {
      search(first);
      assert.deepEqual(search(second).map(entry => entry.id), expected.get(second), `${first} → ${second}`);
    }
  }
});
