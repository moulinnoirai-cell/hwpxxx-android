// Protocol-level self-test of the multi-session overlay in tests/preview-server.mjs (HTTP only: no browser, no Studio bundle).
// It checks the MOCK's isolation rules that the browser workspace tests rely on. It proves nothing about Java/EditorSession.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
let server, base, volume, seq = 0;
const free = () => new Promise(resolve => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const ctl = async (p, body) => { const r = await fetch(base + p, body === undefined ? {} : { method: 'POST', body }); const t = await r.text(); return t[0] === '{' || t[0] === '[' ? JSON.parse(t) : t; };
const call = async (view, op, args = {}) => { const r = await fetch(base + '/__native', { method: 'POST', headers: view ? { 'x-view': view } : {}, body: JSON.stringify({ id: ++seq, op, args }) }); return (await r.json()).reply; };
const A = 'aaaaaaaa-0000-4000-8000-00000000000a', B = 'bbbbbbbb-0000-4000-8000-00000000000b', C = 'cccccccc-0000-4000-8000-00000000000c';
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const save = async (view, id, target, bytes, shaOf) => {
  const begin = await call(view, 'beginSave', { id, target, replace: true, studio: true, format: path.extname(target).slice(1), length: bytes.length, sha: shaOf }); if (!begin.ok) return begin;
  assert.equal((await call(view, 'saveChunk', { token: begin.data, seq: 0, base64: bytes.toString('base64') })).ok, true);
  return call(view, 'finishSave', { token: begin.data });
};
const listing = async view => (await call(view, 'scan')).ok;

before(async () => {
  const port = await free(); base = `http://127.0.0.1:${port}`;
  server = spawn('node', [path.join(here, 'preview-server.mjs'), String(port)], { stdio: ['ignore', 'pipe', 'inherit'] });
  const line = await new Promise(resolve => server.stdout.once('data', d => resolve(String(d))));
  volume = line.split('sandbox ')[1].trim();
  await ctl('/__grant?1'); await ctl('/__config?strict=1');
});
after(() => server.kill());

test('slots are per session in strict mode (one EditorSession each), the legacy tag-less session keeps its own', async () => {
  const file = path.join(volume, 'Documents/주간 업무회의록.hwp');
  assert.equal((await call(B, 'read', { id: sha(Buffer.from(file)) })).ok, false, 'B has no source handle before it scanned itself');
  for (const v of [A, B, '']) assert.equal((await call(v, 'scan')).ok, true);
  const read = async v => (await call(v, 'read', { id: sha(Buffer.from(file)) })).data;
  const ra = await read(A), rb = await read(B), rl = await read('');
  assert.ok(ra && rb && rl);
  // strict: one upload slot per session; before the overlay this was global and the 2nd begin failed
  const bytes = Buffer.alloc(16, 1);
  const b1 = await call(A, 'beginSave', { id: ra.meta.id, target: file, replace: true, studio: true, format: 'hwp', length: 16, sha: ra.sha });
  const b2 = await call(B, 'beginSave', { id: rb.meta.id, target: file, replace: true, studio: true, format: 'hwp', length: 16, sha: rb.sha });
  assert.equal(b1.ok && b2.ok, true);
  assert.equal((await call(A, 'beginSave', { id: ra.meta.id, target: file, replace: true, studio: true, format: 'hwp', length: 16, sha: ra.sha })).ok, false, 'same session: slot still single');
  assert.equal((await call(B, 'saveChunk', { token: b1.data, seq: 0, base64: bytes.toString('base64') })).ok, false, 'a session cannot feed another session\'s upload token');
  assert.equal((await call('', 'saveChunk', { token: b2.data, seq: 0, base64: bytes.toString('base64') })).ok, false, 'legacy session cannot either');
  await call(A, 'abortSave'); await call(B, 'abortSave');
  for (const r of [ra, rb, rl]) await call(r === ra ? A : r === rb ? B : '', 'release', { token: r.token });
});

test('blob urls carry the owner tag and answer 403 to every other session', async () => {
  const file = path.join(volume, 'Documents/주간 업무회의록.hwp'), id = sha(Buffer.from(file));
  await call(A, 'scan');
  const r = (await call(A, 'read', { id })).data;
  assert.match(r.url, new RegExp(`^/document/${r.token}\\?view=${A}$`));
  assert.equal((await fetch(base + r.url)).status, 200);
  assert.equal((await fetch(base + r.url.replace(A, B))).status, 403);
  assert.equal((await fetch(base + `/document/${r.token}`)).status, 403);
  assert.equal((await call(B, 'release', { token: r.token })).ok, true); // release of a foreign token is a no-op, not a free of A's blob
  assert.equal((await fetch(base + r.url)).status, 200, 'B could not free A\'s blob');
  await call(A, 'release', { token: r.token });
  assert.equal((await fetch(base + r.url)).status, 403);
});

test('picked/open-request handles belong to one session', async () => {
  await ctl(`/__pick?view=${A}&name=picked.hwp`, fs.readFileSync(path.join(here, 'fixtures/blank.hwp')));
  assert.equal((await call(B, 'pickFile', { kind: 'document' })).data, null, 'B has no pick queued');
  const picked = (await call(A, 'pickFile', { kind: 'document' })).data; assert.ok(picked?.id);
  assert.equal((await call(B, 'read', { id: picked.id })).ok, false, 'B cannot read A\'s picked handle');
  assert.equal((await call(A, 'read', { id: picked.id })).ok, true);
});

test('recovery drafts are private per tab uuid, survive /__restart, and are not listable across tabs', async () => {
  const put = async (view, id, name, text) => { const bytes = Buffer.from(text.padEnd(16, '.')); const t = (await call(view, 'beginDraft', { id, name, format: 'hwp', length: bytes.length, path: '/x/' + name })).data; await call(view, 'saveChunk', { token: t, seq: 0, base64: bytes.toString('base64') }); return (await call(view, 'finishDraft', { token: t })).data.key; };
  const ka = await put(A, 'doc-a', 'same.hwp', 'draft of A'), kb = await put(B, 'doc-b', 'same.hwp', 'draft of B');
  assert.notEqual(ka, kb);
  await ctl('/__restart');
  assert.deepEqual((await call(A, 'listDrafts')).data.map(d => d.key), [ka]);
  assert.deepEqual((await call(B, 'listDrafts')).data.map(d => d.key), [kb]);
  assert.deepEqual((await call(C, 'listDrafts')).data, []);
  assert.equal((await call(C, 'readDraft', { key: ka })).ok, false);
  assert.equal((await call(B, 'readDraft', { key: ka })).ok, false);
  assert.equal((await call(A, 'discardDraft', { key: ka })).ok, true);
  assert.deepEqual((await call(B, 'listDrafts')).data.map(d => d.key), [kb], 'discard in A leaves B');
});

test('shared FileStore: the second handle of one file is refused and the first save stays on disk', async () => {
  const file = path.join(volume, 'Documents/업무 인수인계서.hwpx'), id = sha(Buffer.from(file));
  await call(A, 'scan'); await call(B, 'scan');
  const ra = (await call(A, 'read', { id })).data, rb = (await call(B, 'read', { id })).data;
  assert.equal(ra.sha, rb.sha);
  const first = Buffer.from('first-save-bytes-A'), second = Buffer.from('second-save-bytes-B');
  const sa = await save(A, ra.meta.id, file, first, ra.sha); assert.equal(sa.ok, true, JSON.stringify(sa));
  const sb = await save(B, rb.meta.id, file, second, rb.sha); assert.equal(sb.ok, false); assert.match(sb.error, /다른 앱|바뀌었/);
  assert.deepEqual(fs.readFileSync(file), first);
});

test('fonts are shared and broadcast to the other sessions only', async () => {
  const font = Buffer.concat([Buffer.from([0, 1, 0, 0]), Buffer.alloc(64, 7)]);
  const frames = [];
  const sse = async (view) => { const r = await fetch(`${base}/__events?view=${view}`); const reader = r.body.getReader(); (async () => { const dec = new TextDecoder(); for (;;) { const { value, done } = await reader.read(); if (done) return; for (const m of dec.decode(value).split('\n\n')) if (m.startsWith('data: ')) frames.push({ view, ...JSON.parse(m.slice(6)) }); } })(); return reader; };
  const readers = [await sse(A), await sse(B)];
  await ctl(`/__pickfont?family=QA%20Shared&style=Regular&weight=400`, font);
  assert.equal((await call(A, 'fontImport')).ok, true);
  await new Promise(r => setTimeout(r, 300));
  assert.deepEqual(frames.filter(f => f.name === 'fontsChanged').map(f => f.view), [B]);
  for (const f of [A, B, C]) assert.equal((await call(f, 'fontList')).data.faces.length, 1, 'catalog shared by ' + f);
  readers.forEach(r => r.cancel());
});

test('split and recovery close tokens act only on the target pane', async () => {
  assert.equal((await call(A, 'workspaceState')).ok, false);
  await ctl(`/__workspace?enable=1&panes=${A},${B}&waiting=${C}`);
  const frames = [];
  const reader = (await fetch(`${base}/__events?view=${B}`)).body.getReader();
  const readFrames = (async () => {
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const {value, done} = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, {stream: true});
      const chunks = buffer.split('\n\n');
      buffer = chunks.pop();
      for (const chunk of chunks) if (chunk.startsWith('data: ')) frames.push(JSON.parse(chunk.slice(6)));
    }
  })();
  const latestToken = () => frames.filter(frame => frame.kind === 'call').at(-1)?.args[0];
  const tick = () => new Promise(resolve => setTimeout(resolve, 150));
  try {
    await call(B, 'workspaceUpdate', {title: 'private B', dirty: true});
    assert.equal((await call(A, 'workspaceState')).data.title, '새 문서');
    assert.equal((await call(B, 'workspaceState')).data.title, 'private B');
    assert.equal((await call(C, 'workspaceState')).ok, false, 'pending owner has no active session');
    await call(A, 'workspaceSplit', {enabled: false});
    await tick();
    const token = latestToken();
    assert.ok(token);
    await call(A, 'workspaceCloseResult', {token, allow: true});
    await call(B, 'workspaceCloseResult', {token: 'unknown', allow: true});
    assert.deepEqual((await ctl('/__workspace')).rejected.map(row => row.reason), ['wrong origin', 'unknown token']);
    await call(B, 'workspaceCloseResult', {token, allow: false});
    assert.deepEqual((await ctl('/__workspace')).visible, [A, B]);

    await ctl(`/__workspace?focus=${B}`);
    await ctl(`/__workspace?recover=${C}`);
    await tick();
    assert.notEqual(latestToken(), token);
    await call(B, 'workspaceCloseResult', {token: latestToken(), allow: false});
    assert.deepEqual((await ctl('/__workspace')).waiting, [C]);
    await ctl(`/__workspace?recover=${C}`);
    await tick();
    await call(B, 'workspaceCloseResult', {token: latestToken(), allow: true});
    const replaced = await ctl('/__workspace');
    assert.deepEqual(replaced.visible, [A, C]);
    assert.equal(replaced.activeId, C);
    assert.deepEqual(replaced.waiting, []);
    assert.equal((await call(B, 'workspaceCloseResult', {token: latestToken(), allow: true})).ok, false);
    assert.deepEqual(replaced.problems, []);
  } finally {
    await reader.cancel();
    await readFrames;
    await ctl('/__workspace?disable=1');
  }
});

test('legacy (tag-less) protocol is unchanged: no view field in logs, shim without SSE', async () => {
  await ctl('/__logclear');
  await call('', 'status');
  const log = await ctl('/__log?view=');
  assert.deepEqual(log.ops.map(o => ['view' in o, o.op]), [[false, 'status']]);
  const plain = await (await fetch(base + '/__mock.js')).text(), tagged = await (await fetch(base + `/__mock.js?view=${A}`)).text();
  assert.ok(!plain.includes('EventSource') && !plain.includes('x-view'));
  assert.ok(tagged.includes('EventSource') && tagged.includes('x-view'));
  // synchronous capability (EditorSession.Bridge.workspaceEnabled stand-in): untagged legacy = false, tagged = true ONLY when the controller was enabled before the page was served
  const cap = async (tag, enabled) => { const src = await (await fetch(base + '/__mock.js' + (tag ? `?view=${tag}` : ''))).text(); const w = {}; new Function('window', 'fetch', 'EventSource', src)(w, () => new Promise(() => {}), function () {}); return w.OfflineNative.workspaceEnabled(); };
  assert.equal(await cap(''), false); assert.equal(await cap(A), false, 'tagged but no controller');
  await ctl(`/__workspace?enable=1&panes=${A},${B}`);
  assert.equal(await cap(''), false, 'untagged stays legacy even with a controller enabled'); assert.equal(await cap(A), true);
  await ctl('/__workspace?disable=1');
  assert.equal(await cap(A), false);
  assert.equal((await fetch(base + '/__mock.js?view=../x')).status, 400);
});

test('only splitting creates another pane and delivered files coalesce per owner', async () => {
  await ctl(`/__workspace?enable=1&panes=${A}`);
  for (const command of ['workspaceNew', 'workspaceOpenRecent', 'workspaceSelect', 'workspaceMove']) {
    assert.equal((await call(A, command)).ok, false);
  }
  assert.deepEqual((await ctl('/__workspace')).visible, [A]);
  await call(A, 'workspaceSplit', {enabled: true});
  const opened = await ctl('/__workspace'), right = opened.secondaryId;
  assert.equal(opened.visible.length, 2);
  await call(right, 'workspaceSplit', {enabled: true});
  assert.deepEqual((await ctl('/__workspace')).visible, opened.visible);
  const bytes = fs.readFileSync(path.join(here, 'fixtures/blank.hwp'));
  await ctl(`/__openrequest?view=${right}&name=first.hwp`, bytes);
  await ctl(`/__openrequest?view=${right}&name=last.hwp`, bytes);
  assert.deepEqual((await call(A, 'takeOpenRequests')).data, {file: null, skipped: 0});
  const delivery = (await call(right, 'takeOpenRequests')).data;
  assert.equal(delivery.skipped, 1);
  assert.equal(delivery.file.name, 'last.hwp');
  assert.equal((await call(A, 'read', {id: delivery.file.id})).ok, false);
  assert.equal((await call(right, 'read', {id: delivery.file.id})).ok, true);
  await call(A, 'workspaceFocus');
  await call(A, 'workspaceSplit', {enabled: false});
  assert.equal((await ctl('/__workspace')).pendingCloseTokens, 1);
  await ctl('/__workspace?disable=1');
});

test('consecutive delivery of the same SAF URI preserves the source handle for Save As', async () => {
  const bytes = fs.readFileSync(path.join(here, 'fixtures/blank.hwp'));
  const uri = encodeURIComponent('content://provider/document/same-file');
  const deliver = name => ctl(`/__openrequest?view=${A}&uri=${uri}&name=${name}`, bytes);
  await deliver('same.hwp');
  const first = (await call(A, 'takeOpenRequests')).data.file;
  await deliver('first.hwp');
  await deliver('last.hwp');
  const repeated = (await call(A, 'takeOpenRequests')).data;
  assert.equal(repeated.file.id, first.id);
  assert.equal(repeated.file.uriKey, first.uriKey);
  assert.equal(repeated.file.name, 'last.hwp');
  assert.equal(repeated.skipped, 1);
  assert.equal((await call(A, 'read', {id: first.id})).ok, true);
  assert.deepEqual((await call(A, 'takeOpenRequests')).data, {file: null, skipped: 0});
  const target = path.join(volume, 'Documents/delivered-copy.hwp');
  const begin = await call(A, 'beginSave', {id: first.id, target, studio: true, format: 'hwp', length: bytes.length});
  assert.equal(begin.ok, true);
  assert.equal((await call(A, 'saveChunk', {token: begin.data, seq: 0, base64: bytes.toString('base64')})).ok, true);
  assert.equal((await call(A, 'finishSave', {token: begin.data})).ok, true);
  assert.deepEqual(fs.readFileSync(target), bytes);
});
