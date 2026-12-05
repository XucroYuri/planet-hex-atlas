# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.56,<2"]
# ///
"""Check single-step experiment recovery through the actual browser controls."""
import argparse
import json
from playwright.sync_api import expect, sync_playwright


def open_experiment(context, url, mode, errors):
    page = context.new_page()
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.goto(url + f'?lang=en#mode={mode}&region=CHN&year=2020', wait_until='networkidle')
    expect(page.locator('#workspace')).to_have_attribute('data-ready', 'true', timeout=60000)
    expect(page.locator(f'.oa-{mode}')).to_be_visible()
    return page


def button(page, action):
    return page.locator(f'button[data-action="{action}"]:visible')


def undo_button(page):
    return page.locator('button[data-action="undo"]')


def export_scenario(page):
    with page.expect_download() as downloaded:
        button(page, 'export').click()
    return json.loads(downloaded.value.path().read_text())


def choose_scenario_file(page, payload):
    upload = page.locator('input[name="import"]')
    upload.set_input_files({'name': 'scenario.json', 'mimeType': 'application/json', 'buffer': payload})
    expect(upload).to_have_value('')


def import_scenario(page, payload, status='Imported and replayed the archived plan.'):
    choose_scenario_file(page, payload)
    expect(page.locator('[data-role="file-status"]')).to_have_text(status)


def import_archive(page, archive):
    import_scenario(page, json.dumps(archive).encode())


def check_scenario(page):
    undo, reset = undo_button(page), button(page, 'reset')
    adopt, year = button(page, 'adopt'), page.locator('.oa-scenario select[name="year"]')
    timeline = page.locator('input[name="timeline"]')
    floor = page.locator('input[name="forest-floor"]')
    services = page.locator('input[name="a-services"]')
    feedback = page.locator('[data-role="file-status"]')
    one_year = page.locator('button[data-advance="1"]')

    expect(undo).to_be_hidden()
    expect(reset).to_be_disabled()
    blank = export_scenario(page)
    year.select_option('2019')
    adopt.click()
    expect(undo).to_be_hidden()
    expect(timeline).to_have_attribute('max', '0')
    # Confirm the button opens a native chooser. Later rapid imports feed the same control directly.
    with page.expect_file_chooser(timeout=10000):
        button(page, 'import').click()
    import_archive(page, blank)
    expect(undo).to_be_visible()  # The previously adopted origin is an edit, even at year zero.
    undo.click()
    expect(year).to_have_value('2019')
    import_archive(page, blank)

    services.fill('45')
    expect(undo).to_be_hidden()
    floor.fill('0')
    page.locator('button[data-advance="10"]').click()
    timeline.fill('3')
    services.fill('46')
    prior = export_scenario(page)
    assert prior['cursor'] == 3 and prior['phases'][0]['years'] == 10
    assert prior['phases'][0]['allocations']['a']['services'] == 45
    assert prior['draft']['allocations']['a']['services'] == '46'

    reset.click()
    expect(timeline).to_have_attribute('max', '0')
    expect(reset).to_be_disabled()
    expect(undo).to_have_accessible_name('Restore previous simulation')
    expect(undo).to_be_focused()
    page.keyboard.press('Enter')
    expect(feedback).to_have_text('Previous simulation restored.')
    expect(undo).to_be_hidden()
    expect(reset).to_be_focused()
    assert export_scenario(page) == prior
    page.reload(wait_until='networkidle')
    expect(timeline).to_have_value('3')
    expect(timeline).to_have_attribute('max', '10')
    assert export_scenario(page) == prior
    print('Scenario reset: 10 years, cursor 3, forecast and draft restored after reload.')

    year.select_option('2019')
    adopt.click()
    expect(timeline).to_have_attribute('max', '0')
    expect(adopt.locator('+ button[data-action="undo"]')).to_be_visible()
    undo.click()
    expect(year).to_have_value('2020')
    assert export_scenario(page) == prior

    archived = {
        **blank,
        'observation': {**blank['observation'], 'countryName': 'Archived observation'},
        'draft': {**blank['draft'], 'forestFloor': '5'},
    }
    import_archive(page, archived)
    expect(timeline).to_have_attribute('max', '0')
    expect(undo).to_be_visible()
    import_scenario(page, b'{', 'Import failed. Use valid JSON exported by this version of the simulator.')
    expect(undo).to_be_visible()
    import_archive(page, archived)
    undo.click()
    assert export_scenario(page) == prior

    import_archive(page, archived)
    archived_state = export_scenario(page)
    assert archived_state['originVerification'] == 'archived-input'
    import_archive(page, blank)
    undo.click()
    assert export_scenario(page) == archived_state  # The newest replacement owns the only undo slot.
    expect(undo).to_be_hidden()
    print('Scenario adoption and import: full archive restored, invalid/equal imports preserve undo, latest replacement wins.')

    import_archive(page, blank)
    floor.fill('7')
    expect(undo).to_be_hidden()
    import_archive(page, blank)
    expect(undo).to_be_visible()  # A draft alone can be displaced.
    undo.click()
    expect(floor).to_have_value('7')
    expect(timeline).to_have_attribute('max', '0')
    floor.fill('')
    import_archive(page, archived)
    expect(undo).to_be_hidden()  # No prior edits or progress in the default experiment.
    import_archive(page, blank)
    expect(undo).to_be_visible()
    services.fill('49')
    services.fill('50')
    expect(undo).to_be_hidden()

    one_year.click()
    reset.click()
    expect(undo).to_be_visible()
    one_year.click()
    expect(undo).to_be_hidden()
    reset.click()
    expect(undo).to_be_visible()
    year.select_option('2019')
    expect(undo).to_be_hidden()

    # Pause one real file read so the next edit happens before the import can commit.
    page.evaluate('''() => {
      const read = File.prototype.text;
      File.prototype.text = function () {
        File.prototype.text = read;
        return read.call(this).then(text => new Promise(resolve => {
          window.completeImport = () => resolve(text);
        }));
      };
    }''')
    choose_scenario_file(page, json.dumps(archived).encode())
    page.wait_for_function('typeof window.completeImport === "function"')
    services.fill('49')
    page.evaluate('window.completeImport()')
    expect(year).to_have_value('2019')
    assert export_scenario(page)['draft']['allocations']['a']['services'] == '49'

    year.select_option('2020')
    one_year.click()
    reset.click()
    expect(undo).to_be_visible()
    page.reload(wait_until='networkidle')
    expect(timeline).to_have_attribute('max', '0')
    expect(undo).to_be_hidden()
    print('Scenario zero-progress and new edits: pristine actions hide undo, draft-only restores, edits expire undo and cancel a pending import.')


def check_council(page):
    undo, reset = undo_button(page), button(page, 'reset')
    advance = button(page, 'advance')
    origin = page.locator('.council-origin')
    adopt, seed = origin.locator('button[type="submit"]'), origin.locator('[name="seed"]')
    year = origin.locator('[name="year"]')
    policy_a, policy_b = [page.locator(f'[name="policy-{branch}"]') for branch in ('a', 'b')]
    record = page.locator('[name="record"]')
    clock = page.locator('[data-view="clock"]')
    replay_data = page.locator('[data-view="replay"]')
    status = page.locator('[data-view="status"]')

    expect(undo).to_be_hidden()
    expect(reset).to_be_disabled()
    expect(adopt).to_be_disabled()
    seed.fill('second-seed')
    adopt.click()
    expect(undo).to_be_hidden()
    seed.fill('third-seed')
    adopt.click()
    expect(undo).to_be_visible()
    undo.click()
    expect(seed).to_have_value('second-seed')

    policy_a.select_option('survey')
    reset.click()
    expect(policy_a).to_have_value('services')
    expect(undo).to_have_accessible_name('Restore previous council session')
    undo.click()
    expect(policy_a).to_have_value('survey')
    expect(record).to_have_value('0')

    advance.click()
    policy_a.select_option('hold')
    policy_b.select_option('hold')
    advance.click()
    record.select_option('1')
    policy_a.select_option('survey')
    prior = json.loads(replay_data.text_content())
    assert prior['actions'] == {'a': ['survey', 'hold'], 'b': ['industry', 'hold']}
    old_clock = clock.inner_text()
    goals = page.locator('[data-view="goals"]')
    ledger = page.locator('div[data-view="record"]')
    old_goals, old_record = goals.inner_text(), ledger.inner_text()

    reset.click()
    expect(record).to_have_value('0')
    expect(goals).not_to_have_text(old_goals, use_inner_text=True)
    expect(undo).to_be_focused()
    page.keyboard.press('Enter')
    expect(status).to_have_text('Previous council session restored.')
    expect(undo).to_be_hidden()
    expect(reset).to_be_focused()
    expect(clock).to_have_text(old_clock)
    expect(record).to_have_value('1')
    expect(policy_a).to_have_value('survey')
    expect(goals).to_have_text(old_goals, use_inner_text=True)
    expect(ledger).to_have_text(old_record, use_inner_text=True)
    assert json.loads(replay_data.text_content()) == prior

    seed.fill('fourth-seed')
    year.select_option('2019')
    adopt.click()
    expect(record).to_have_value('0')
    expect(adopt.locator('+ button[data-action="undo"]')).to_be_visible()
    undo.click()
    expect(seed).to_have_value('second-seed')
    expect(year).to_have_value('2020')
    expect(record).to_have_value('1')
    expect(adopt).to_be_disabled()
    assert json.loads(replay_data.text_content()) == prior

    reset.click()
    expect(undo).to_be_visible()
    page.locator('[name="role"]').select_option('workers')
    expect(undo).to_be_visible()
    policy_a.select_option('hold')
    policy_a.select_option('services')
    expect(undo).to_be_hidden()
    seed.fill('fifth-seed')
    adopt.click()
    expect(undo).to_be_visible()
    seed.fill('sixth-seed')
    expect(undo).to_be_hidden()
    print('Council: 2 rounds, both action logs, draft policies, ledger selection and prior seed/year restored. Edits expire undo.')


def check_tabs(context, url, errors):
    first = open_experiment(context, url, 'scenario', errors)
    first.locator('button[data-advance="1"]').click()
    replacing = open_experiment(context, url, 'scenario', errors)
    expect(replacing.locator('[name="timeline"]')).to_have_attribute('max', '1')
    button(replacing, 'reset').click()
    newer = open_experiment(context, url, 'scenario', errors)
    newer.locator('button[data-advance="10"]').click()
    undo_button(replacing).click()
    expect(replacing.locator('[name="timeline"]')).to_have_attribute('max', '1')
    expect(replacing.locator('[data-role="storage-status"]')).to_have_text(
        'Could not save in this browser. Export JSON to keep your progress.')
    newer.reload(wait_until='networkidle')
    expect(newer.locator('[name="timeline"]')).to_have_attribute('max', '10')
    print('Multi-tab: stale undo restores 1 year locally, persisted newer run stays at 10 years after reload.')


def main(url, engine):
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel='chrome') if engine == 'chrome' else playwright.firefox.launch()
        print(f'{engine} {browser.version}')
        errors = []
        for mode, check, width in [('scenario', check_scenario, 1200), ('council', check_council, 375)]:
            with browser.new_context(service_workers='block', viewport={'width': width, 'height': 900}) as context:
                check(open_experiment(context, url, mode, errors))
        with browser.new_context(service_workers='block') as context:
            check_tabs(context, url, errors)
        assert not errors, errors
        browser.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('url')
    parser.add_argument('--browser', choices=['chrome', 'firefox'], default='chrome')
    args = parser.parse_args()
    main(args.url.rstrip('/') + '/', args.browser)
