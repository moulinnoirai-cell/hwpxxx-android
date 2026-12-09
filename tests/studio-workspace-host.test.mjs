import test, {before, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {runInNewContext} from 'node:vm';
import {WorkspaceOracle} from './workspace-oracle.mjs';
import {createRequire} from 'node:module';
import {fileURLToPath, pathToFileURL} from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const assets = path.join(repo, 'app/src/main/assets');
const tabs = await import(pathToFileURL(path.join(assets, 'workspace-tabs.mjs')).href);
const read = name => fs.readFileSync(path.join(assets, name), 'utf8');
const A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', B = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';

test('normalizeSnapshot accepts only the pane’s own state and validates the active assignment', () => {
  const snapshot = {enabled: true, selfId: A, activeId: B, split: true, title: '<보고서>', pendingRecovery: 2, ready: true};
  assert.deepEqual(tabs.normalizeSnapshot(snapshot), {
    selfId: A, activeId: B, split: true, title: '<보고서>', dirty: false, encrypted: false, ready: true, pendingRecovery: 2,
  });
  for (const bad of [null, {...snapshot, selfId: '../x'}, {...snapshot, activeId: 'unknown'}, {...snapshot, split: false}, {...snapshot, enabled: false}]) {
    assert.equal(tabs.normalizeSnapshot(bad), null);
  }
  assert.equal(tabs.normalizeSnapshot({...snapshot, title: 'x'.repeat(500)}).title.length, 120);
});

test('document state excludes native handles and reports just name, dirty, encryption and readiness', () => {
  assert.deepEqual(tabs.documentState({hasDocument: true, fileName: ' 보고서.hwp ', dirty: true, encrypted: true, fileHandle: {secret: 1}}),
    {title: '보고서.hwp', dirty: true, encrypted: true, ready: true});
  assert.deepEqual(tabs.documentState({hasDocument: false}), {title: '', dirty: false, encrypted: false, ready: false});
});

test('new and open stay in place; recent delegates only the same-source check', async () => {
  const calls = [];
  const global = {
    OfflineNative: {workspaceEnabled: () => true, postMessage: message => {
      const call = JSON.parse(message);
      calls.push(call);
      global.NativeReply(call.id, {ok: true, data: call.args.id === 'already-open'});
    }},
    document: {readyState: 'loading', addEventListener() {}},
    navigator: {}, setTimeout, clearTimeout,
    HTMLInputElement: class { click() {} },
  };
  global.window = global;
  runInNewContext(read('studio-host.js'), global);
  const host = global.AndroidStudioHost;
  assert.equal(host.startupState, 'ready');
  assert.equal(host.workspace.enabled, true);
  assert.equal(host.workspace.newDocument(), false);
  assert.equal(host.workspace.openDocument(), false);
  assert.equal(await host.workspace.openRecent('already-open'), true);
  assert.equal(await host.workspace.openRecent('other-document'), false);
  assert.deepEqual(calls.map(({op, args}) => [op, args.id]), [
    ['matchRecentSource', 'already-open'], ['matchRecentSource', 'other-document'],
  ]);
});

test('incoming duplicate by URI or handle skips the Studio consumer and keeps the editable handle', async () => {
  const notice = {}, original = {id: 'saf:opened', uriKey: 'first-uri', name: 'source.hwp'};
  const ops = [];
  const global = {
    OfflineNative: {postMessage: message => {
      const {id, op} = JSON.parse(message);
      ops.push(op);
      const data = op === 'recentOpen' ? original : {file: null, skipped: 0};
      global.NativeReply(id, {ok: true, data});
    }},
    document: {
      readyState: 'loading', addEventListener() {}, querySelector() { return null; },
      getElementById: () => notice, documentElement: {classList: {contains: () => false}},
      createElement: () => ({addEventListener() {}}), body: {append() {}},
    },
    navigator: {}, setTimeout, clearTimeout,
    HTMLInputElement: class { click() {} },
  };
  global.window = global;
  runInNewContext(read('studio-host.js'), global);
  const host = global.AndroidStudioHost;
  const handle = await host.recent.open('source');
  const state = {hasDocument: true, fileHandle: handle, dirty: true};
  let launches = 0;
  global.launchQueue.setConsumer(() => { launches++; });
  await host.onReady({android: {getState: () => state}});
  await host.launch({...original, id: 'saf:other-handle'});
  await host.launch({...original, uriKey: 'aliased-uri'});
  assert.equal(launches, 0);
  assert.equal(notice.textContent, '이미 열려 있는 문서예요.');
  assert.equal(state.fileHandle, handle);
  assert.equal(state.dirty, true);
  assert.equal(ops.includes('read'), false);
  await host.launch({...original, id: 'saf:other-document', uriKey: 'other-uri'});
  assert.equal(launches, 1);
});

test('DOM uses text nodes and the bridge derives authority from the originating pane', () => {
  const module = read('workspace-tabs.mjs'), host = read('studio-host.js');
  for (const source of [module, host]) {
    assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document.write|createContextualFragment/);
    assert.doesNotMatch(source, /createElement\(['"]iframe|<iframe/i);
  }
  assert.doesNotMatch(module, /workspace\w+['"],\s*\{[^}]*(origin|selfId)/);
  assert.doesNotMatch(module + host, /workspace(?:New|OpenRecent|Select|Move|InitialDone)/);
});

// ───────────────────────────── browser harness ─────────────────────────────
const requireNode = createRequire(import.meta.url);
function loadChromium() {
  const modules = process.env.PLAYWRIGHT_NODE_MODULES;
  const candidates = ['playwright-core', 'playwright', ...(modules ? [path.join(modules, 'playwright-core'), path.join(modules, 'playwright')] : [])];
  for (const name of candidates) { try { return requireNode(name).chromium; } catch { /* next */ } }
  return null;
}
const chromiumType = loadChromium();
const chromePath = [process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE, '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].filter(Boolean).find(file => fs.existsSync(file));
const browserSkip = process.env.STUDIO_WORKSPACE_NO_BROWSER === '1' ? 'browser disabled' : !chromiumType ? 'playwright is not installed' : !chromePath ? 'no chromium binary found' : false;
const studioSrc = path.resolve(process.env.STUDIO_WORKSPACE_SRC || path.join(repo, '.build/studio-workspace-src'), 'rhwp-studio');
const studioSkip = browserSkip || (!fs.existsSync(path.join(studioSrc, 'src/hwpxxx/android-host.ts')) ? `patched Studio source not found at ${studioSrc} (set STUDIO_WORKSPACE_SRC)`
  : !/workspace/.test(fs.readFileSync(path.join(studioSrc, 'src/hwpxxx/android-host.ts'), 'utf8')) ? 'Studio source does not contain patch 0115' : false);

let browser = null, vite = null, studioUrl = null;
const freePort = () => new Promise((resolve, reject) => { const server = net.createServer(); server.listen(0, '127.0.0.1', () => { const {port} = server.address(); server.close(() => resolve(port)); }); server.on('error', reject); });

async function startVite() {
  const port = await freePort(), cache = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-vite-'));
  const viteEntry = pathToFileURL(path.join(studioSrc, 'node_modules/vite/dist/node/index.js')).href;
  const script = `
import {createServer} from ${JSON.stringify(viteEntry)};
const root=${JSON.stringify(studioSrc)};
const stub={name:'hwpctrl-stub',resolveId(id){return id==='@rhwp/hwpctrl/studio-plugin'?'\\0hwpctrl-stub':null},load(id){return id==='\\0hwpctrl-stub'?'export const hwpctrlStudioPlugin=null':null}};
const server=await createServer({configFile:false,plugins:[stub],root,cacheDir:${JSON.stringify(cache)},
 define:{__APP_VERSION__:'"test"',__RHWP_DISABLE_EXTERNAL_WEBFONTS__:'true',__RHWP_HWPCTRL__:'false',__RHWP_AI__:'false'},
 resolve:{alias:{'@':root+'/src','@wasm':root+'/../pkg'}},
 optimizeDeps:{noDiscovery:true,entries:[],include:['canvaskit-wasm']},
 server:{host:'127.0.0.1',port:${port},strictPort:true,fs:{allow:[root,root+'/../pkg']}}});
await server.listen();`;
  const log = [];
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {stdio: ['ignore', 'pipe', 'pipe']});
  child.stdout.on('data', d => log.push(String(d))); child.stderr.on('data', d => log.push(String(d)));
  const url = `http://127.0.0.1:${port}`, deadline = Date.now() + 90000;
  for (;;) {
    try { const response = await fetch(url + '/index.html'); if (response.ok) break; } catch { /* retry */ }
    if (child.exitCode !== null || Date.now() > deadline) throw new Error('Studio dev server failed: ' + log.join('').slice(-2000));
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return {child, url, cache};
}

before(async () => {
  if (browserSkip) return;
  browser = await chromiumType.launch({executablePath: chromePath, args: ['--no-sandbox']});
  if (!studioSkip) { vite = await startVite(); studioUrl = vite.url; }
});
after(async () => {
  await browser?.close();
  if (vite) { vite.child.kill(); fs.rmSync(vite.cache, {recursive: true, force: true}); }
});

class FakeNative {
  constructor({workspace = true, views = 1, pending = []} = {}) {
    this.workspace = workspace;
    this.model = new WorkspaceOracle(views > 1 ? [A, B] : [A], pending);
    this.views = new Map();
    this.log = [];
    this.closeWaiters = new Map();
  }

  async broadcast() {
    await Promise.all(this.model.visible().map(id => this.views.get(id)?.emit('workspaceChanged', this.model.snapshot(id))));
  }

  async close(origin, target) {
    const token = randomUUID(), view = this.views.get(target);
    const decision = new Promise(resolve => this.closeWaiters.set(token, {target, resolve}));
    await view.callClose(token);
    if (await decision) this.model.removeConfirmed(target);
    await this.broadcast();
    return this.model.snapshot(origin);
  }

  async handle(origin, op, args) {
    this.log.push({origin, op, args});
    const snapshot = () => this.model.snapshot(origin);
    switch (op) {
      case 'workspaceReady':
        if (!this.workspace) throw new Error('workspace unavailable');
        return snapshot();
      case 'workspaceState': case 'workspaceShowRecovery': return snapshot();
      case 'workspaceSplit':
        if (args.enabled && !this.model.split) this.model.splitWith(B);
        else if (!args.enabled && this.model.split) return this.close(origin, this.model.otherId(this.model.activeId));
        await this.broadcast(); return snapshot();
      case 'workspaceUpdate':
        this.model.update(origin, args);
        await this.broadcast(); return snapshot();
      case 'workspaceCloseResult': {
        const waiter = this.closeWaiters.get(args.token);
        if (!waiter || waiter.target !== origin) throw new Error('닫기 요청을 찾지 못했어요.');
        this.closeWaiters.delete(args.token);
        waiter.resolve(args.allow === true);
        return snapshot();
      }
      case 'matchRecentSource': return false; // no pane holds the recent source: the command opens in place
      case 'takeOpenRequests': return {file: null, skipped: 0};
      case 'status': return {permission: true, connectedFolders: [], volumes: [{path: '/sdcard', name: '내장 저장공간'}], version: 'test'};
      case 'listDrafts': case 'recentList': return [];
      case 'fontList': return {revision: '0'.repeat(64), faces: []};
      case 'historyList': return {entries: [], unreadable: 0};
      case 'scan': return {limited: false, cancelled: false};
      case 'exit': return this.workspace ? this.close(origin, origin) : true;
      default: return true;
    }
  }

  ops(op, origin) { return this.log.filter(row => row.op === op && (!origin || row.origin === origin)); }
}

// capability: 'true' (native exposes workspaceEnabled()===true), 'false' (method present, returns false), 'absent' (old fake/legacy harness: no method)
const STUB = capability => `
(() => {
  window.__ops = [];
  window.OfflineNative = {postMessage(message) {
    const {id, op, args} = JSON.parse(message); window.__ops.push({op, args});
    window.__nativePost(op, JSON.stringify(args ?? {})).then(reply => window.NativeReply(id, JSON.parse(reply)));
  }${capability === 'absent' ? '' : `, workspaceEnabled() { return ${capability === 'true'}; }`}};
})();`;

const FAKE_PAGE = menu => `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>fake studio</title>
<style>
:root{--color-bg-light:#f1f3f6;--ui-border-light:#c4c9d2;--font-size-md:13px;--radius-sm:3px;--color-text-muted:#555;--accent-hover:#6b8fd6;--ui-accent-bg:#e8effc;--color-primary-dark:#2a55b8}
body{margin:0;font-family:system-ui}
${menu.css}
.modal-overlay{position:fixed;inset:0;background:#0003}
</style></head><body>
${menu.html}
<div id="sb-message"></div><textarea id="editor" rows="3"></textarea>
<script>
window.__studio = Object.assign({dirty:false, name:'', has:true, confirmResult:true, executed:[], confirmCalls:0, confirmDelay:0, executeResult:{ok:true}, executeDelay:40}, window.__studioInit || {});
window.rhwpStudio = {
  fonts:{setProvider(){},getState(){return {}}},
  // Install a consumer to let the shell finish polling its empty incoming queue.

  // like the real automation host the command may be dispatched LATER (readiness/middleware), after execute() has already returned a promise
  automation:{async execute(id, params, options){
    await new Promise(r => setTimeout(r, window.__studio.executeDelay));
    window.__studio.executed.push({id, params, options});
    if (id === 'file:open' && window.__studio.executeResult.ok) Promise.resolve().then(() => window.showOpenFilePicker()).catch(() => {});
    return window.__studio.executeResult;
  }},
  android:{
    getState(){const s=window.__studio; return {hasDocument:s.has, fileName:s.name, dirty:s.dirty, encrypted:false, format:'hwp', fileHandle:null};},
    async confirmClose(){const s=window.__studio; s.confirmCalls++; if(s.confirmDelay) await new Promise(r=>setTimeout(r,s.confirmDelay)); return s.confirmResult;},
    async flushRecovery(){return {ok:true}},
    setSaveGuard(){},
  },
};
window.launchQueue.setConsumer(() => {});
</script></body></html>`;

function menuFromStudio() {
  // Use Studio's real menu markup + CSS when the patched source is available, so heights/placement are measured on the real row.
  if (!studioSkip) {
    const index = fs.readFileSync(path.join(studioSrc, 'index.html'), 'utf8');
    const html = /<nav id="menu-bar"[\s\S]*?<\/nav>/.exec(index)?.[0];
    const css = ['menu-bar.css', 'responsive.css'].map(name => fs.readFileSync(path.join(studioSrc, 'src/styles', name), 'utf8')).join('\n');
    if (html) return {html, css};
  }
  const titles = ['파일', '편집', '보기', '입력', '서식', '쪽', '표', '도구'];
  return {
    html: `<nav id="menu-bar" aria-label="주 메뉴">${titles.map((title, i) => `<div class="menu-item" data-menu="${['file', 'edit', 'view', 'insert', 'format', 'page', 'table', 'tool'][i]}"><span class="menu-title">${title}</span></div>`).join('')}<button type="button" id="toolbox-basic-toggle" class="menu-command menu-toolbox-toggle active" aria-label="기본 도구 상자 접기"></button></nav>`,
    css: '#menu-bar{display:flex;align-items:center;padding:0 8px;height:28px;flex-shrink:0;background:var(--color-bg-light)}.menu-item{flex:0 0 auto}.menu-title{display:block;padding:0 14px}.menu-toolbox-toggle{width:24px;height:22px;margin-left:auto;flex:0 0 24px}',
  };
}

/** One WebView-like view of a tab: its own page, own selfId, own host. */
async function openView(native, tabId, {target = 'fake', width = 1280, height = 800, capability = native.workspace ? 'true' : 'absent', init = ''} = {}) {
  const context = await browser.newContext({viewport: {width, height}});
  const page = await context.newPage();
  const errors = [], consoleErrors = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  await page.exposeFunction('__nativePost', async (op, json) => {
    try { return JSON.stringify({ok: true, data: await native.handle(tabId, op, JSON.parse(json))}); }
    catch (error) { return JSON.stringify({ok: false, error: String(error?.message || error)}); }
  });
  await page.route('**/android-fonts.mjs', route => route.fulfill({contentType: 'text/javascript', body: 'export async function installAndroidFonts(){return {refresh(){}}}'}));
  await page.route('**/workspace-tabs.mjs', route => route.fulfill({contentType: 'text/javascript', body: read('workspace-tabs.mjs')}));
  await page.addInitScript(STUB(capability) + init + read('studio-host.js'));
  if (target === 'fake') {
    await page.route('http://fake.test/index.html', route => route.fulfill({contentType: 'text/html', body: FAKE_PAGE(menuFromStudio())}));
    await page.goto('http://fake.test/index.html');
    await page.waitForFunction('!!window.rhwpStudio?.android && window.AndroidStudioHost?.startupState === "ready"');
  } else {
    await page.goto(studioUrl + '/index.html');
    await page.waitForFunction('!!window.rhwpStudio?.android', null, {timeout: 90000});
  }
  const view = {
    tabId, page, errors, consoleErrors, context,
    emit: (name, data) => page.evaluate(([n, d]) => window.NativeEvent(n, d), [name, data]),
    callClose: async token => { await page.waitForFunction(() => typeof window.AndroidWorkspaceCloseRequest === 'function', null, {timeout: 30000}); return page.evaluate(token => { void window.AndroidWorkspaceCloseRequest(token); }, token); },
    strip: () => page.locator('#menu-bar .ws-pane'),
    close: () => context.close(),
  };
  native.views.set(tabId, view);
  return view;
}
async function until(fn, message, timeout = 8000) {
  const end = Date.now() + timeout; let last;
  for (;;) { last = await fn(); if (last) return last; if (Date.now() > end) assert.fail('timeout: ' + message); await new Promise(resolve => setTimeout(resolve, 50)); }
}
const withWorkspace = (name, options, fn, skip = browserSkip) => test(name, {skip, timeout: 180000}, async () => {
  const {target = 'fake', width = 960, views = 1, workspace = true, capability, pending} = options;
  const native = new FakeNative({workspace, views, pending}), opened = [];
  try {
    for (const id of native.model.visible()) {
      opened.push(await openView(native, id, {target, width, capability}));
    }
    if (workspace) for (const view of opened) await view.strip().waitFor({timeout: 60000});
    await fn(native, ...opened);
  } finally {
    for (const view of opened) await view.close().catch(() => {});
  }
});

for (const capability of ['absent', 'false']) {
  withWorkspace(`legacy host (${capability}) emits no workspace operations`, {workspace: false, capability}, async (native, view) => {
    assert.equal(await view.strip().count(), 0);
    assert.equal(await view.page.evaluate(() => AndroidStudioHost.workspace.enabled), false);
    assert.equal(await view.page.evaluate(() => typeof AndroidWorkspaceCloseRequest), 'undefined');
    assert.equal(await view.page.evaluate(() => document.querySelector('[data-menu=tool]').nextElementSibling.id), 'toolbox-basic-toggle');
    assert.deepEqual(native.log.filter(entry => entry.op.startsWith('workspace')), []);
    assert.deepEqual(view.errors, []);
  });
}

withWorkspace('a failed split handshake keeps in-place commands available', {workspace: false, capability: 'true'}, async (native, view) => {
  await until(async () => (await view.page.textContent('#sb-message')).includes('화면 나누기 기능'), 'split error notice');
  assert.equal(await view.strip().count(), 0);
  assert.deepEqual(await view.page.evaluate(async () => {
    const host = AndroidStudioHost.workspace;
    return [host.newDocument(), host.openDocument(), await host.openRecent('id')];
  }), [false, false, false]);
  assert.equal(native.ops('workspaceReady').length, 1);
});

withWorkspace('geometry, accessible title and pending recovery action in their existing rows', {views: 2, width: 640, pending: [randomUUID()]}, async (native, a, b) => {
  const bar = a.page.locator('#menu-bar');
  assert.equal(await a.strip().locator('button').count(), 1);
  assert.equal(await bar.getByRole('tablist').count(), 0);
  const row = await a.strip().evaluate(element => {
    const box = element.getBoundingClientRect(), bar = element.parentNode.getBoundingClientRect();
    return {inside: box.top >= bar.top && box.bottom <= bar.bottom, after: element.previousElementSibling.dataset.menu, before: element.nextElementSibling.id};
  });
  assert.deepEqual(row, {inside: true, after: 'tool', before: 'toolbox-basic-toggle'});
  await b.page.evaluate(() => { window.__studio.name = '<파일.hwp>'; window.__studio.dirty = true; });
  await until(async () => (await b.page.locator('.ws-title').getAttribute('aria-label')).includes('저장하지 않은 변경사항'), 'B dirty label');
  assert.match(await b.page.locator('.ws-title').textContent(), /<파일.hwp>.*●/);
  assert.doesNotMatch(await a.page.locator('.ws-title').textContent(), /파일/);
  native.model.setActive(B);
  await native.broadcast();
  assert.match(await b.strip().getAttribute('class'), /is-active/);
  assert.doesNotMatch(await a.strip().getAttribute('class'), /is-active/);
  await b.page.getByRole('button', {name: '대기 복구 문서 (1)'}).click();
  await until(() => native.ops('workspaceShowRecovery', B).length === 1, 'native recovery list requested');
});

withWorkspace('split-off consults the other pane once for cancel and for consent', {views: 2}, async (native, a, b) => {
  const split = a.page.getByRole('button', {name: '한 문서만 보기'});
  await b.page.evaluate(() => { window.__studio.confirmResult = false; });
  await split.click();
  await until(() => native.ops('workspaceCloseResult', B).length === 1, 'cancel reply');
  assert.deepEqual(native.model.visible(), [A, B]);
  assert.equal(native.model.activeId, A);
  await b.page.evaluate(() => { window.__studio.confirmResult = true; });
  await split.click();
  await a.page.getByRole('button', {name: '두 문서 나란히 보기'}).waitFor();
  assert.deepEqual(native.model.visible(), [A]);
  assert.equal(native.ops('workspaceCloseResult', A).length, 0);
  assert.equal(await b.page.evaluate('window.__studio.confirmCalls'), 2);
});

withWorkspace('close hook rejects malformed or replayed tokens and preserves a document behind a picker', {views: 2}, async (native, a, b) => {
  await b.page.evaluate(() => { window.showOpenFilePicker().catch(() => {}); });
  await b.page.locator('dialog[open]').waitFor();
  await b.page.evaluate(() => {
    for (const token of ['bad token', 'same-token', 'same-token']) void window.AndroidWorkspaceCloseRequest(token);
  });
  await until(() => native.ops('workspaceCloseResult', B).length === 1, 'one legitimate reply');
  assert.equal(native.ops('workspaceCloseResult', B)[0].args.allow, false);
  assert.equal(await b.page.evaluate('window.__studio.confirmCalls'), 0);
  assert.deepEqual(native.model.visible(), [A, B]);
});

withWorkspace('real Studio requests save confirmation and then opens the picker in the same realm', {target: 'studio'}, async (native, view) => {
  // The startup blank document must finish initializing (its last step marks it clean) before typing, or the edit races that reset.
  await view.page.waitForFunction(() => window.rhwpStudio?.android?.getState().hasDocument && !document.documentElement.classList.contains('rhwp-busy'), null, {timeout: 60000});
  await view.page.waitForTimeout(1500);
  await view.page.locator('#scroll-container').click();
  await view.page.keyboard.type('keep');
  await until(() => view.page.evaluate(() => rhwpStudio.android.getState().dirty), 'dirty document');
  const dispatch = id => view.page.evaluate(id => rhwpStudio.automation.execute(id, {}, {allowDialog: true}), id);
  for (const id of ['file:new-doc', 'file:open']) {
    assert.equal((await dispatch(id)).ok, true);
    const prompt = await view.page.locator('.modal-overlay').first().innerText({timeout: 30000}).catch(error => 'no modal: ' + error.message);
    await view.page.locator('.modal-overlay').getByRole('button', {name: '취소'}).click();
    const state = await view.page.evaluate(() => rhwpStudio.android.getState());
    assert.equal(state.dirty, true, `${id} after cancel: ${JSON.stringify(state).slice(0, 400)} / prompt: ${String(prompt).replace(/\s+/g, ' ').slice(0, 200)}`);
  }
  assert.equal((await dispatch('file:open')).ok, true);
  await view.page.locator('.modal-overlay').getByRole('button', {name: '저장 안 함'}).click();
  await view.page.locator('dialog.android-host-dialog[open]').waitFor();
  await view.page.evaluate(() => AppBack());
  assert.deepEqual(native.model.visible(), [A]);
  assert.equal(native.ops('workspaceNew').length, 0);
  assert.deepEqual(view.errors, []);
}, studioSkip);
