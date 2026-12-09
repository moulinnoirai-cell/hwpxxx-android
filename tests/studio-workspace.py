#!/usr/bin/env python3
"""Multi-document workspace contract tests: several INDEPENDENT real-Studio realms (one per tab) against the multi-session native MOCK.

  python3 tests/studio-workspace.py --allow-old-bundle [--only name,name]      realm-isolation scenarios against the current bundle
  python3 tests/studio-workspace.py --workspace                                 additionally enables the workspace-oracle controller (needs workspace-tabs.mjs in the assets)

REAL: production Studio bundle/WASM, real studio-host.js, the real workspace-tabs.mjs DOM in the real #menu-bar (Chromium), strict production CSP (no bypass),
      real keyboard/mouse, independent WASM re-open of every file.
MOCK: OfflineNative (tests/preview-server.mjs, one session per view tag, synchronous workspaceEnabled()) and the WorkspaceModel oracle (tests/workspace-oracle.mjs).
      ?view=<id> exists only in this test shim; the Android WebView gets no query URI.
UNPROVEN HERE (device only, reported NOT RUN, never passed): Android native two-WebView attachment, EditorSession/WebView lifecycle, picker request routing, native crypto, physical DeX.
Without workspace-tabs.mjs in the assets only the realm scenarios may run, and only with --allow-old-bundle (they do not exercise the pane controls).
Assertions are never relaxed to get a pass.
"""
import argparse
import json
import os
import sys
import time
import traceback
import urllib.parse
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import workspace_harness as wh  # noqa: E402
from workspace_harness import Realm, World, inspect_file, sha, PASSWORD, TABS  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402

ROOT = wh.ROOT
QA = ROOT / '.qa'
QA.mkdir(exist_ok=True)
FAIL_DIR = QA / 'studio-workspace-failures'
FAIL_DIR.mkdir(exist_ok=True)
for old in FAIL_DIR.glob('*'):
    old.unlink()
ap = argparse.ArgumentParser()
ap.add_argument('--only', default='')
ap.add_argument('--allow-old-bundle', action='store_true')
ap.add_argument('--workspace', action='store_true')
ap.add_argument('--root-announced-build', action='store_true', help='required: root has announced a built bundle + wired workspace module; never run this earlier')
ARGS = ap.parse_args()
MODULE = wh.workspace_module_present()
assert (ROOT / 'app/src/main/assets/studio/index.html').is_file(), 'Build the shared Studio first: node scripts/build-studio.mjs'
if not ARGS.root_announced_build:
    sys.exit('NOT RUN: pass --root-announced-build only after root announced the built assets (no runs against unannounced/old bundles).')
if ARGS.workspace and not MODULE:
    sys.exit('NOT RUN: --workspace needs workspace-tabs.mjs in app/src/main/assets (the root has not delivered the new module/assets yet).')
if not MODULE and not ARGS.allow_old_bundle:
    sys.exit('NOT RUN: no workspace-tabs.mjs in the assets. Realm-only scenarios can run with --allow-old-bundle once the coordinator asks for it.')

HWPX_NAME, HWP_NAME, TABLE_NAME = '프로젝트 일정.hwpx', '주간 업무회의록.hwp', '업무 인수인계서.hwpx'
HWPX, HWP, TABLE = 'Download/' + HWPX_NAME, 'Documents/' + HWP_NAME, 'Documents/' + TABLE_NAME
FONT_FILE = Path('/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf')

RESULTS = {'environment': 'Chromium + production Studio bundle/WASM + strict CSP + MOCK multi-session OfflineNative' + (' + MOCK workspace oracle + real workspace-tabs.mjs DOM' if ARGS.workspace else '') + ' (JS/DOM contract only; Android two-WebView/lifecycle/picker routing and physical DeX unproven)',
           'workspaceModule': MODULE, 'mode': 'workspace' if ARGS.workspace else 'realms-only', 'scenarios': [], 'skipped': []}
RESULTS['skipped'] += [
    {'name': 'native_two_webview_attachment_lifecycle_picker_routing', 'reason': 'DEVICE ONLY: Android native two-WebView attachment, lifecycle and picker request routing are not exercised by Chromium + mock native'},
    {'name': 'physical_dex_hardware', 'reason': 'DEVICE ONLY: no Samsung DeX hardware available'},
    {'name': 'native_crypto_private_state', 'reason': 'DEVICE ONLY: AndroidKeystore encryption of history/recovery; the mock models the protocol only'},
]
pw = sync_playwright().start()
browser = pw.chromium.launch(executable_path=os.environ.get('PLAYWRIGHT_CHROMIUM_EXECUTABLE', '/usr/bin/chromium'), args=['--no-sandbox'])
world = World()
SCENARIOS = []


def scenario(function):
    SCENARIOS.append(function)
    return function


def realms(h, labels, viewport=(960, 900), strict=True, extra=None, blank=True):
    """Fresh shared volume, optional workspace oracle for these panes, then one booted realm per label. Three-realm isolation runs with synthetic independent sessions."""
    world.reset(strict, extra)
    if ARGS.workspace and len(labels) <= 2:
        world.enable_workspace(*[TABS[l] for l in labels])
    h['realms'] = [Realm(browser, world, label, viewport) for label in labels]
    for realm in h['realms']:
        realm.boot(blank)
    return h['realms']


def relaunch(h, blank=False):
    """Process death: every EditorSession dies, native transient state is lost, per-tab private drafts survive."""
    old = h['realms']
    for r in old:
        r.assert_safe()
        r.close()
    world.ctl('/__restart')
    h['realms'] = [Realm(browser, world, r.label, r.viewport, tag=r.tag).boot(blank=blank) for r in old]
    return h['realms']


def assert_all_safe(h):
    for r in h.get('realms', []):
        r.assert_safe()


def targets(view, op='beginSave'):
    return [o['args']['target'] for o in world.ops(view, op) if o['ok']]


# ---------------------------------------------------------------------------------------------------- W2
def split_pair_equivalent(h, width):
    a, b = realms(h, ['A', 'B'], (width, 900))
    for r in (a, b):
        r.ev(f'window.__realmLabel = {json.dumps(r.label)}')
    assert a.ev('window.__realmLabel') == 'A' and b.ev('window.__realmLabel') == 'B'
    geometry = []
    for r in (a, b):
        geometry.append(r.ev("""(() => { const bar = document.querySelector('#menu-bar').getBoundingClientRect(), tool = document.querySelector('#menu-bar .menu-item[data-menu=tool]').getBoundingClientRect();
          return {barHeight: bar.height, toolLeft: tool.left, toolWidth: tool.width, overflowX: document.documentElement.scrollWidth - innerWidth, host: !!document.querySelector('.android-host-config'), keys: Object.keys(window.rhwpStudio.android.getState()).sort()}; })()"""))
    assert geometry[0] == geometry[1], ('contexts differ', geometry)
    assert geometry[0]['host'], geometry[0]
    RESULTS.setdefault('observations', {})[f'split{width}_menu_row_overflowX_px'] = geometry[0]['overflowX']  # compared with the legacy row in geometry_case
    a.open_doc(HWPX_NAME)
    b.open_doc(HWP_NAME)
    a.type_marker('ALPHA-SPLIT ')
    assert b.state()['dirty'] is False and b.state()['fileName'] == HWP_NAME, b.state()
    b.type_marker('BETA-SPLIT ')
    assert a.state()['fileName'] == HWPX_NAME and a.state()['dirty'] is True
    assert_all_safe(h)


@scenario
def split_960_two_realms_have_equivalent_contexts(h):
    """Two realms at the 960px split width: same menu row geometry, same host config, own JS realm; editing one never marks the other"""
    split_pair_equivalent(h, 960)


@scenario
def split_640_two_realms_have_equivalent_contexts(h):
    """Same at 640px per pane (DeX 1280 split): equivalent contexts and independent dirty state; baseline overflow compared separately"""
    split_pair_equivalent(h, 640)


# ---------------------------------------------------------------------------------------------------- W1 + W4
@scenario
def three_realms_edit_separately_and_ctrl_s_writes_each_file_independently(h):
    """3 realms, hwpx+hwp+hwpx, different typed text: each realm reads only its own document; Ctrl+S (out of order) writes only its own file; every file re-read by a separate WASM"""
    a, b, c = realms(h, ['A', 'B', 'C'])
    plan = {'A': (a, HWPX_NAME, HWPX, 'hwpx', 'MARK-ALPHA'), 'B': (b, HWP_NAME, HWP, 'hwp', 'MARK-BRAVO'), 'C': (c, TABLE_NAME, TABLE, 'hwpx', 'MARK-CHARLIE')}
    originals = {}
    for key, (r, name, rel, fmt, marker) in plan.items():
        originals[key] = (world.volume / rel).read_bytes()
        state = r.open_doc(name)
        assert state['fileName'] == name and state['format'] == fmt and not state['dirty'], (key, state)
    for key, (r, name, rel, fmt, marker) in plan.items():
        r.type_marker(marker + ' ')
    for key, (r, name, rel, fmt, marker) in plan.items():
        assert r.state()['dirty'] is True and r.state()['fileName'] == name, (key, r.state())
        assert all((world.volume / p[2]).read_bytes() == originals[k] for k, p in plan.items()), 'nothing may be written before Ctrl+S'
    done = set()
    for key in ['B', 'A', 'C']:  # out of order on purpose
        r = plan[key][0]
        r.page.bring_to_front()
        r.page.keyboard.press('Control+s')
        r.wait_state(dirty=False)
        done.add(key)
        for other in 'ABC':
            assert plan[other][0].state()['dirty'] is (other not in done), f'after saving {sorted(done)}: {other} dirty state is wrong'
    for key, (r, name, rel, fmt, marker) in plan.items():
        saved = inspect_file(world.volume / rel)
        assert saved['format'] == fmt and saved['text'].startswith(marker), (key, saved['text'][:40])
        assert not any(p[4] in saved['text'] for k, p in plan.items() if k != key), ('another realm\'s text leaked into', key)
        begins = world.ops(r.tag, 'beginSave')
        assert [o['args']['target'] for o in begins] == [str(world.volume / rel)], (key, begins)
        assert begins[0]['args']['sha'] == sha(originals[key]), 'conditional on its OWN handle baseline'
        reads = {o['args']['id'] for o in world.ops(r.tag, 'read')}
        assert reads == {sha(str(world.volume / rel).encode())}, ('realm read a document that is not its own', key, reads)
        backups = [p for p in (world.volume / rel).parent.glob('*_백업_*') if p.name.startswith(Path(name).stem)]
        assert len(backups) == 1 and backups[0].read_bytes() == originals[key], (key, 'backup of ORIGINAL')
    assert_all_safe(h)


# ---------------------------------------------------------------------------------------------------- W3
@scenario
def switching_focus_keeps_undo_caret_and_save_target(h):
    """Interleave A and B: caret box and undo history stay with their realm, Ctrl+Z in A never touches B, Ctrl+S after switching writes the realm's own file"""
    a, b = realms(h, ['A', 'B'])
    a.open_doc(HWPX_NAME)
    b.open_doc(HWP_NAME)
    a.type_marker('UNDOA1xyz ')
    caret_a = a.caret_box()
    b.page.bring_to_front()
    b.type_marker('KEEPB1xyz ')
    caret_b = b.caret_box()
    a.page.bring_to_front()
    assert a.caret_box() == caret_a, ('A caret moved while B was active', caret_a, a.caret_box())
    for _ in range(12):
        a.page.keyboard.press('Control+z')
    a.sleep(0.4)
    b.page.bring_to_front()
    assert b.caret_box() == caret_b and b.state()['dirty'] is True, 'A\'s undo reached B'
    a.page.bring_to_front()
    a.page.keyboard.type('POSTA ')
    a.wait_state(dirty=True)
    a.page.keyboard.press('Control+s')
    a.wait_state(dirty=False)
    b.page.bring_to_front()
    b.page.keyboard.press('Control+s')
    b.wait_state(dirty=False)
    ta, tb = inspect_file(world.volume / HWPX)['text'], inspect_file(world.volume / HWP)['text']
    assert 'UNDOA1xyz' not in ta and 'POSTA' in ta, ('A: undo did not apply or redo path wrong', ta[:60])
    assert 'KEEPB1xyz' in tb and 'POSTA' not in tb and 'UNDOA1' not in tb, ('B lost its edit or got A\'s', tb[:60])
    assert targets(a.tag) == [str(world.volume / HWPX)] and targets(b.tag) == [str(world.volume / HWP)], (targets(a.tag), targets(b.tag))
    b.page.keyboard.press('Control+z')  # B's own undo still works after all that
    b.wait_state(dirty=True)
    assert_all_safe(h)


# ---------------------------------------------------------------------------------------------------- W5
@scenario
def same_file_in_two_realms_second_save_refused_first_preserved(h):
    """One file opened by two realms (two native handles): A saves, B's later save is refused with a visible error, disk keeps A's save, B stays dirty and can Save As a copy"""
    a, b = realms(h, ['A', 'B'])
    original = (world.volume / HWPX).read_bytes()
    a.open_doc(HWPX_NAME)
    b.open_doc(HWPX_NAME)
    a.type_marker('FIRST-SAVE-A ')
    b.type_marker('SECOND-SAVE-B ')
    a.page.keyboard.press('Control+s')
    a.wait_state(dirty=False)
    first = (world.volume / HWPX).read_bytes()
    assert first != original and 'FIRST-SAVE-A' in inspect_file(world.volume / HWPX)['text']
    b.page.bring_to_front()
    b.page.keyboard.press('Control+s')
    b.take_alert('다른 앱')
    b.take_console_error('저장 실패')
    assert b.state()['dirty'] is True, 'refused save must keep B dirty'
    assert (world.volume / HWPX).read_bytes() == first, 'the conflicting second handle must never overwrite the first save'
    assert 'SECOND-SAVE-B' not in inspect_file(world.volume / HWPX)['text']
    refused = [o for o in world.ops(b.tag, 'finishSave') if not o['ok']]
    assert len(refused) == 1 and '다른 앱' in refused[0]['error'], refused
    b.page.keyboard.press('Control+Shift+s')
    b.confirm_studio_filename()
    b.choose_destination('qa-b-copy.hwpx', ['Documents'])
    b.wait_state(dirty=False)
    assert 'SECOND-SAVE-B' in inspect_file(world.volume / 'Documents/qa-b-copy.hwpx')['text'] and (world.volume / HWPX).read_bytes() == first
    assert a.state()['dirty'] is False
    assert_all_safe(h)


# ---------------------------------------------------------------------------------------------------- W8
@scenario
def font_catalog_is_shared_but_document_style_state_is_isolated(h):
    """Importing a font in A reaches B by the native fontsChanged broadcast without B opening any dialog; bold on A's selection is not bold in B"""
    if not FONT_FILE.is_file():
        RESULTS['skipped'].append({'name': 'font_catalog_is_shared_but_document_style_state_is_isolated', 'reason': 'NOT RUN: ' + str(FONT_FILE) + ' missing on this machine'})
        return
    a, b = realms(h, ['A', 'B'])
    a.open_doc(HWPX_NAME)
    b.open_doc(TABLE_NAME)
    assert b.ev('window.rhwpStudio.fonts.getState().count') == 0
    family = '워크스페이스 공유 글꼴'
    world.ctl('/__pickfont?family=' + urllib.parse.quote(family), FONT_FILE.read_bytes())
    a.page.get_by_role('button', name='Android · 글꼴').click()
    a.host_dialog().get_by_role('button', name='글꼴 가져오기').click()
    a.host_dialog().get_by_text(family).wait_for(timeout=15000)
    a.page.keyboard.press('Escape')
    a.host_dialog().wait_for(state='detached', timeout=10000)
    b.wait("(() => { const f = window.rhwpStudio.fonts.getState(); return f.active && f.count >= 1 && f.lastError === null; })()", 30, 'B registered the shared font without any user action')
    assert not b.host_dialog().count(), 'B never opened the font manager'
    assert [o for o in world.ops(b.tag, 'fontImport')] == [], 'B imported nothing itself'
    for r in (a, b):
        r.click_document()
        r.page.keyboard.press('Control+Home')
    a.page.bring_to_front()
    a.page.keyboard.press('Control+a')
    a.page.keyboard.press('Control+b')
    a.wait("document.querySelector('#btn-bold').classList.contains('active')", 10, 'A bold')
    b.page.bring_to_front()
    b.page.keyboard.press('Control+a')
    b.sleep(0.3)
    assert not b.ev("document.querySelector('#btn-bold').classList.contains('active')"), 'A\'s style state leaked into B'
    a.page.bring_to_front()
    assert a.ev("document.querySelector('#btn-bold').classList.contains('active')"), 'A lost its bold state'
    assert_all_safe(h)


# ---------------------------------------------------------------------------------------------------- W9
@scenario
def encrypted_password_never_crosses_realms_and_no_plaintext_draft(h):
    """Password typed in A only: B opening the same file is prompted again and stays on its own document; the password never appears in any native call; A's draft is not visible to B"""
    if not (wh.QA_FIXTURES / 'qa-locked.hwpx').is_file():
        RESULTS['skipped'].append({'name': 'encrypted_password_never_crosses_realms_and_no_plaintext_draft', 'reason': 'NOT RUN: .qa/fixtures/qa-locked.hwpx missing'})
        return
    a, b = realms(h, ['A', 'B'])
    locked = world.volume / 'Documents/암호 문서.hwpx'
    assert inspect_file(locked)['openError'], 'fixture must really be encrypted'
    a.open_doc('암호 문서', wait=False)
    a.studio_dialog().first.wait_for(timeout=30000)
    a.page.locator('.dialog-wrap input[type=password]').first.fill(PASSWORD)
    a.page.keyboard.press('Enter')
    a.wait_state(hasDocument=True, encrypted=True)
    a.type_marker('GEHEIM-A ')
    b.page.bring_to_front()
    b.open_doc('암호 문서', wait=False)
    b.studio_dialog().first.wait_for(timeout=30000)
    assert b.page.locator('.dialog-wrap input[type=password]').count() >= 1, 'B must ask for the password itself'
    assert b.page.locator('.dialog-wrap input[type=password]').first.input_value() == '', 'password prefilled in B'
    b.page.locator('.dialog-wrap input[type=password]').first.fill('wrong-password')
    b.page.keyboard.press('Enter')
    b.sleep(1.5)
    assert b.state()['fileName'] == '새 문서.hwp' and b.state()['encrypted'] is not True, ('B opened the protected file without the password', b.state())
    a.page.bring_to_front()
    flush = a.ev('window.rhwpStudio.android.flushRecovery()')
    log = json.dumps(world.log()['ops'], ensure_ascii=False)
    assert PASSWORD not in log, 'the password reached a native call'
    assert not [o for o in world.ops(a.tag, 'beginDraft') if not o['args']['encrypted']], 'an encrypted document must never produce a plaintext draft'
    drafts = a.ev("AndroidStudioHost.recovery.listDrafts().then(ds => ds.map(d => ({encrypted: d.encrypted, data: Array.from(d.data)})))")
    probe = QA / 'tmp-ws-encrypted-draft.hwp'
    if drafts:  # allowed ONLY as real ciphertext
        for draft in drafts:
            probe.write_bytes(bytes(draft['data']))
            assert draft['encrypted'] is True and inspect_file(probe)['openError'], 'a draft of an encrypted document must be real ciphertext'
        probe.unlink()
        RESULTS['encryptedRecovery'] = 'ciphertext draft (mock protocol; native crypto is device-only)'
    else:
        assert flush.get('ok') is not True, flush
        RESULTS['encryptedRecovery'] = 'blocked fail-closed: ' + json.dumps(flush)
    assert b.ev("AndroidStudioHost.request('listDrafts').then(rows => rows.length)") == 0, 'A\'s recovery draft is visible to B'
    assert_all_safe(h)


# ---------------------------------------------------------------------------------------------------- W10
@scenario
def per_tab_recovery_with_same_file_name_stays_private_across_restart(h):
    """A and B hold different documents both named same-name.hwpx; each realm's private draft is restored only into its own tab after process death, a third tab sees none"""
    extra = {'Documents/same-name.hwpx': wh.FIXTURES / '문서.hwpx', 'Download/same-name.hwpx': wh.FIXTURES / 'table.hwpx'}
    a, b = realms(h, ['A', 'B'], extra=extra)
    a.open_doc('same-name', folder='Documents')
    b.open_doc('same-name', folder='Download')
    assert a.state()['fileName'] == b.state()['fileName'] == 'same-name.hwpx'
    a.type_marker('DRAFT-ONLY-A ')
    b.type_marker('DRAFT-ONLY-B ')
    for r in (a, b):
        assert r.ev('window.rhwpStudio.android.flushRecovery()') == {'ok': True}
    sessions = world.log()['sessions']
    da, db = sessions[a.tag]['drafts'], sessions[b.tag]['drafts']
    assert len(da) == len(db) == 1, ('each tab owns exactly one private draft', da, db)
    assert [d['name'] for d in da + db] == ['same-name.hwpx'] * 2, 'both drafts carry the same display name'
    assert da[0]['key'] != db[0]['key'], ('same file name must not collapse two tabs onto one recovery key', da[0]['key'])
    assert da[0]['docId'] != db[0]['docId'], 'draft identities must differ'
    a2, b2 = relaunch(h)
    for r in (a2, b2):
        r.studio_dialog().locator('.dialog-title').filter(has_text='문서 복구').wait_for(timeout=30000)
        assert r.studio_dialog().get_by_role('button', name='복구', exact=True).count() == 1, 'exactly its own draft is offered'
    # third tab, same server: never offered anything
    c = Realm(browser, world, 'C', (960, 900))
    h['realms'].append(c)
    c.boot(blank=True)
    assert c.studio_dialog().count() == 0, 'a tab without drafts was offered another tab\'s recovery'
    a2.studio_dialog().get_by_role('button', name='복구', exact=True).click()
    a2.wait_state(hasDocument=True, dirty=True)
    a2.page.keyboard.press('Control+s')
    if a2.studio_dialog().count():
        a2.confirm_studio_filename()
    a2.choose_destination('qa-restored-a.hwp', ['Documents'])  # recovered documents are HWP drafts: saved only as a copy, extension kept
    a2.wait_state(dirty=False)
    restored = inspect_file(world.volume / 'Documents/qa-restored-a.hwp')['text']
    assert 'DRAFT-ONLY-A' in restored and 'DRAFT-ONLY-B' not in restored, restored[:60]
    assert b2.ev("AndroidStudioHost.request('listDrafts').then(rows => rows.length)") == 1, 'restoring in A removed/consumed B\'s draft'
    b2.studio_dialog().get_by_role('button', name='삭제').click()
    b2.sleep(0.5)
    assert b2.ev("AndroidStudioHost.request('listDrafts').then(rows => rows.length)") == 0
    assert (world.volume / 'Documents/same-name.hwpx').read_bytes() == (wh.FIXTURES / '문서.hwpx').read_bytes() and (world.volume / 'Download/same-name.hwpx').read_bytes() == (wh.FIXTURES / 'table.hwpx').read_bytes(), 'originals must stay untouched'
    assert_all_safe(h)


# ---------------------------------------------------------------------------------------------------- two-pane controls
if MODULE and ARGS.workspace:
    SPLIT = '[data-ws-action="split"]'
    PANE = '#menu-bar > .ws-pane'

    def layout():
        return world.ctl('/__workspace')

    def wait_layout(predicate):
        for _ in range(100):
            state = layout()
            if predicate(state):
                return state
            time.sleep(.1)
        raise AssertionError(f'workspace layout did not settle: {state}')

    def save_prompt(realm):
        dialog = realm.studio_dialog()
        dialog.get_by_text('저장하지 않은 변경사항').wait_for(timeout=20000)
        return dialog

    def menu_geometry(realm):
        return realm.ev("""(() => {
          const bar = document.querySelector('#menu-bar'), y = bar.getBoundingClientRect();
          const pane = bar.querySelector('.ws-pane'), tools = bar.querySelector('[data-menu=tool]');
          const p = pane?.getBoundingClientRect(), t = tools.getBoundingClientRect();
          return {height: y.height, top: p?.top, bottom: p?.bottom, rowTop: y.top, rowBottom: y.bottom,
            toolsLeft: t.left, placed: !!pane && tools.nextElementSibling === pane && pane.nextElementSibling?.id === 'toolbox-basic-toggle',
            overflow: document.documentElement.scrollWidth - innerWidth};
        })()""")

    def geometry_case(h, width):
        world.reset()
        legacy = Realm(browser, world, 'A', (width, 900)).boot()
        h['realms'] = [legacy]
        base = menu_geometry(legacy)
        assert legacy.page.locator(PANE).count() == 0
        legacy.assert_safe()
        legacy.close()
        world.enable_workspace(TABS['A'])
        pane = Realm(browser, world, 'A', (width, 900)).boot()
        h['realms'] = [pane]
        pane.page.locator(PANE).wait_for()
        geometry = menu_geometry(pane)
        assert abs(geometry['height'] - base['height']) <= .5 and geometry['placed'], (base, geometry)
        assert geometry['top'] >= geometry['rowTop'] - .5 and geometry['bottom'] <= geometry['rowBottom'] + .5, geometry
        assert abs(geometry['toolsLeft'] - base['toolsLeft']) <= .5 and geometry['overflow'] <= base['overflow'] + .5, (base, geometry)
        assert pane.page.locator(PANE + ' button').count() == 1
        assert pane.page.get_by_role('tablist').count() == 0
        assert pane.page.locator(SPLIT).get_attribute('aria-label') == '두 문서 나란히 보기'

    @scenario
    def pane_controls_keep_the_960_menu_row(h):
        geometry_case(h, 960)

    @scenario
    def pane_controls_keep_the_640_menu_row(h):
        geometry_case(h, 640)

    @scenario
    def split_creates_one_right_pane_and_active_marker_follows_native_focus(h):
        a, = realms(h, ['A'])
        a.page.locator(SPLIT).click()
        right = wait_layout(lambda state: state['split'])['secondaryId']
        assert right and layout()['visible'] == [a.tag, right]
        b = Realm(browser, world, 'B', tag=right).boot()
        h['realms'].append(b)
        b.page.locator(PANE + '.is-active').wait_for()
        world.ctl('/__workspace?focus=' + a.tag)
        a.page.locator(PANE + '.is-active').wait_for()
        b.page.locator(PANE + '.is-active').wait_for(state='detached')
        a.ev("AndroidStudioHost.request('workspaceSplit', {enabled: true})")
        assert layout()['visible'] == [a.tag, right]
        for key in ('Control+Tab', 'Control+t', 'Control+w'):
            a.page.keyboard.press(key)
        assert layout()['visible'] == [a.tag, right]
        assert_all_safe(h)

    @scenario
    def close_other_pane_cancels_discards_or_saves_only_that_document(h):
        a, b = realms(h, ['A', 'B'])
        a.open_doc(HWP_NAME)
        a.wait_state(fileName=HWP_NAME)
        a.type_marker('KEEP-A ')
        b.open_doc(HWPX_NAME)
        b.wait_state(fileName=HWPX_NAME)
        b.type_marker('DISCARD-B ')
        original = (world.volume / HWPX).read_bytes()
        a.page.locator(SPLIT).click()
        save_prompt(b).get_by_role('button', name='취소').click()
        b.wait("!document.querySelector('.modal-overlay')")
        state = wait_layout(lambda state: not state['pendingCloseTokens'])
        assert state['visible'] == [a.tag, b.tag] and state['activeId'] == a.tag
        assert a.state()['dirty'] and b.state()['dirty']
        a.page.locator(SPLIT).click()
        save_prompt(b).get_by_role('button', name='저장 안 함').click()
        a.wait("document.querySelector('[data-ws-action=split]').getAttribute('aria-pressed') === 'false'")
        assert (world.volume / HWPX).read_bytes() == original and a.state()['dirty']
        a.page.locator(SPLIT).click()
        right = wait_layout(lambda state: state['split'])['secondaryId']
        reopened = Realm(browser, world, 'B2', tag=right).boot()
        h['realms'].append(reopened)
        reopened.open_doc(HWPX_NAME)
        reopened.wait_state(fileName=HWPX_NAME)
        reopened.type_marker('SAVE-B ')
        world.ctl('/__workspace?focus=' + a.tag)
        a.page.locator(SPLIT).click()
        save_prompt(reopened).get_by_role('button', name='저장', exact=True).click()
        a.wait("document.querySelector('[data-ws-action=split]').getAttribute('aria-pressed') === 'false'")
        text = inspect_file(world.volume / HWPX)['text']
        assert 'SAVE-B' in text and 'DISCARD-B' not in text and 'KEEP-A' not in text
        assert a.state()['dirty'] and not targets(a.tag)

    @scenario
    def new_open_recent_and_delivery_replace_only_the_originating_pane(h):
        a, b = realms(h, ['A', 'B'])
        a.open_doc(HWP_NAME)
        a.wait_state(fileName=HWP_NAME)
        b.open_doc(HWPX_NAME)
        b.wait_state(fileName=HWPX_NAME)
        b.wait("AndroidStudioHost.request('recentList').then(rows => rows.some(row => row.fileName === '프로젝트 일정.hwpx'))")
        recent = b.ev("AndroidStudioHost.request('recentList')")
        b.type_marker('KEEP-B ')
        b.wait("document.querySelector('.ws-dirty')?.hidden === false")
        dispatch = lambda command, params=None: b.page.evaluate(
            "([id, params]) => rhwpStudio.automation.execute(id, params, {allowDialog:true})",
            [command, params])
        for command in ('file:new-doc', 'file:open'):
            assert dispatch(command)['ok']
            save_prompt(b).get_by_role('button', name='취소').click()
            b.wait_state(fileName=HWPX_NAME, dirty=True)
        assert dispatch('file:new-doc')['ok']
        save_prompt(b).get_by_role('button', name='저장 안 함').click()
        b.wait_state(fileName='새 문서.hwp', dirty=False)
        b.open_doc(TABLE_NAME)
        b.wait_state(fileName=TABLE_NAME)
        entry = next(row for row in recent if row['fileName'] == HWPX_NAME)
        b.type_marker('BEFORE-RECENT ')
        assert dispatch('file:open-recent', {'id': entry['id']})['ok']
        save_prompt(b).get_by_role('button', name='저장 안 함').click()
        b.wait_state(fileName=HWPX_NAME, dirty=False)
        b.type_marker('BEFORE-DELIVERY ')
        def deliver():
            world.ctl('/__openrequest?view=' + b.tag + '&name=incoming.hwp', (wh.FIXTURES / '문서.hwp').read_bytes())
        deliver()
        save_prompt(b).get_by_role('button', name='취소').click()
        b.wait("document.querySelector('#sb-message')?.textContent.includes('열지 않았어요')")
        b.wait_state(fileName=HWPX_NAME, dirty=True)
        deliver()
        save_prompt(b).get_by_role('button', name='저장 안 함').click()
        b.wait_state(fileName='incoming.hwp', dirty=False)
        assert a.state()['fileName'] == HWP_NAME and layout()['visible'] == [a.tag, b.tag]
        assert not [op for op in world.ops(b.tag) if op['op'] in ('workspaceNew', 'workspaceOpenRecent')]
        assert_all_safe(h)

    @scenario
    def pending_recovery_remains_reachable_after_cancelling(h):
        world.reset()
        world.enable_workspace(TABS['A'], TABS['B'], waiting=[TABS['C'], TABS['D']])
        a = Realm(browser, world, 'A').boot()
        h['realms'] = [a]
        a.type_marker('RECOVERY-GUARD ')
        a.page.get_by_role('button', name='대기 복구 문서 (2)').click()
        world.ctl('/__workspace?recover=' + TABS['C'])
        save_prompt(a).get_by_role('button', name='취소').click()
        a.wait("!document.querySelector('.modal-overlay')")
        cancelled = wait_layout(lambda state: not state['pendingCloseTokens'])
        assert cancelled['waiting'] == [TABS['C'], TABS['D']]
        assert a.state()['dirty'] and cancelled['visible'] == [TABS['A'], TABS['B']]
        world.ctl('/__workspace?recover=' + TABS['C'])
        save_prompt(a).get_by_role('button', name='저장 안 함').click()
        replaced = wait_layout(lambda state: state['activeId'] == TABS['C'])
        assert replaced['visible'] == [TABS['C'], TABS['B']] and replaced['waiting'] == [TABS['D']]
        replacement = Realm(browser, world, 'C').boot()
        h['realms'].append(replacement)
        replacement.page.get_by_role('button', name='대기 복구 문서 (1)').wait_for()
        assert_all_safe(h)


def run_all():
    wanted = {x for x in ARGS.only.split(',') if x}
    failed = 0
    for function in SCENARIOS:
        name = function.__name__
        if wanted and name not in wanted:
            continue
        started, holder = time.time(), {}
        try:
            function(holder)
            RESULTS['scenarios'].append({'name': name, 'passed': True, 'seconds': round(time.time() - started, 1), 'doc': (function.__doc__ or '').strip()})
            print(f'PASS: {name} - {(function.__doc__ or "").strip()}', flush=True)
        except BaseException as error:  # noqa: BLE001 - report every failure and continue
            failed += 1
            artifact = {'error': ''.join(traceback.format_exception_only(type(error), error)).strip(), 'trace': traceback.format_exc()}
            for r in holder.get('realms', []):
                try:
                    r.page.screenshot(path=str(FAIL_DIR / f'{name}-{r.label}.png'))
                    artifact[r.label] = {'console': r.console, 'pageErrors': r.page_errors, 'external': r.external, 'badHttp': r.bad_http, 'dialogs': r.dialogs,
                                         'nativeLog': world.log(r.tag)['ops'][-40:],
                                         'visibleDialogs': r.ev("[...document.querySelectorAll('dialog[open], .dialog-wrap, [role=alert]')].map(d => d.innerText.slice(0, 300))")}
                except Exception as inner:  # noqa: BLE001
                    artifact[r.label + '-artifactError'] = str(inner)
            (FAIL_DIR / f'{name}.json').write_text(json.dumps(artifact, ensure_ascii=False, indent=2))
            RESULTS['scenarios'].append({'name': name, 'passed': False, 'seconds': round(time.time() - started, 1), 'error': artifact['error'], 'doc': (function.__doc__ or '').strip()})
            print(f'FAIL: {name}: {artifact["error"]}', flush=True)
        finally:
            for r in holder.get('realms', []):
                try:
                    r.close()
                except Exception:  # noqa: BLE001
                    pass
    return failed


if __name__ == '__main__':
    failed = 0
    try:
        failed = run_all()
    finally:
        RESULTS['failed'] = failed
        (QA / 'studio-workspace-results.json').write_text(json.dumps(RESULTS, ensure_ascii=False, indent=2))
        browser.close()
        pw.stop()
        world.close()
    total = len(RESULTS['scenarios'])
    print(f'\n{total - failed}/{total} scenarios passed; NOT RUN (never counted as passes): {[x["name"] for x in RESULTS["skipped"]]}; failures in {FAIL_DIR}')
    sys.exit(1 if failed else 0)
