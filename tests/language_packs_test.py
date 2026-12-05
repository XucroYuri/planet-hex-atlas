"""Check generated language packs and the build-time response to translation loops."""
import hashlib
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'pipeline'))
from language_packs import EXTRA, TOKENS, checked_translation, compiled_entries, dictionaries, locale_overrides


def test():
    base, studio = dictionaries()
    yearbook = '国家统计局 中国统计年鉴'
    assert base[yearbook] == 'National Bureau of Statistics of China · China Statistical Yearbook'
    assert yearbook not in studio and not any(v.lower().startswith(('http:', 'https:')) for v in studio.values())
    for unit in ['WEB ', 'வ்வ்', 'কথা ', 'лето ', '試す', 'Wortfolge ']:
        for count in [10, 16, 40]:
            loop = unit * count
            assert checked_translation('Retry', loop) == 'Retry'
            assert checked_translation(loop, loop) == loop
    swahili_loop = 'Utafiti wa ' * 5 + 'Utafiti'
    assert checked_translation('Estimated R&D spend', swahili_loop) == 'Estimated R&D spend'
    message = {'推进 {years} 年': 'Advance {years} years'}
    for bad in [None, 'WEB ' * 16]:
        assert compiled_entries('de', message, {'Advance': 'Weiter', 'years': bad}, {}) == message
    for valid in ['{year}–{last}', '{name} ({unit})', '{type}: {count}', '0' * 60, '─' * 60, 'GDP × 10 / km²']:
        assert checked_translation('label', valid) == valid
    source = {'{n} 个值': '{n} values', '重试': 'Retry'}
    cache = {'values': 'WEB ' * 16, 'Retry': 'zurück'}
    assert compiled_entries('de', source, cache, {'重试': 'Erneut versuchen'}) == {'{n} 个值': '{n} values', '重试': 'Erneut versuchen'}
    try:
        compiled_entries('de', {'{n} 个值': '{n} values'}, {}, {'{n} 个值': '{n} {n} Werte'})
    except ValueError:
        pass
    else:
        raise AssertionError('Repeated placeholder in a correction was accepted')
    overrides = locale_overrides()
    for path in sorted((ROOT / 'web/locales').glob('*.json')):
        pack = json.loads(path.read_bytes())
        locale = pack['locale']
        vocabulary = base | studio if locale in EXTRA else studio
        if locale in EXTRA:
            assert list(pack['entries']) == list(vocabulary), (locale, 'generated key order')
            assert pack['englishHash'] == hashlib.sha256(json.dumps(vocabulary, sort_keys=True).encode()).hexdigest()
            assert path.read_text() == json.dumps(pack, ensure_ascii=False, separators=(',', ':')) + '\n'
        for key, value in overrides.get(locale, {}).items():
            assert key in vocabulary and pack['entries'].get(key) == value, (locale, key)
            assert sorted(TOKENS.findall(value)) == sorted(TOKENS.findall(vocabulary[key])), (locale, key)
        assert pack.get('overrideKeys', []) == list(overrides.get(locale, {})), locale
        for key, value in pack['entries'].items():
            if key in vocabulary:
                assert checked_translation(vocabulary[key], value) == value, (locale, key)
    print('Language packs preserve corrected source names, actions, placeholders and meaningful repetition.')


if __name__ == '__main__':
    test()
