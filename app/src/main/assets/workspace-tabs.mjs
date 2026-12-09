// Android pane controls in Studio's existing menu and status bars.
const ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const TOKEN = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_TITLE = 120;
const titleText = value => Array.from(String(value)).slice(0, MAX_TITLE).join('');

export function normalizeSnapshot(value) {
  if (value?.enabled !== true || !ID.test(value.selfId) || !ID.test(value.activeId)) return null;
  if (value.split !== true && value.activeId !== value.selfId) return null;
  return {
    selfId: value.selfId,
    activeId: value.activeId,
    split: value.split === true,
    title: titleText(value.title || '새 문서'),
    dirty: value.dirty === true,
    encrypted: value.encrypted === true,
    ready: value.ready === true,
    pendingRecovery: Number.isSafeInteger(value.pendingRecovery) && value.pendingRecovery > 0 ? value.pendingRecovery : 0,
  };
}

export function documentState(state) {
  const ready = state?.hasDocument === true;
  return {
    title: ready ? titleText(String(state.fileName || '').trim()) : '',
    dirty: ready && state.dirty === true,
    encrypted: ready && state.encrypted === true,
    ready,
  };
}

const CSS = `
#menu-bar .ws-pane{display:flex;align-items:center;flex:1 1 0;min-width:0;align-self:stretch;gap:6px;margin:0 6px 0 8px;overflow:hidden}
#menu-bar .ws-pane.is-active{box-shadow:inset 0 -2px 0 var(--color-primary-dark,#2a55b8)}
#menu-bar .ws-title{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}
#menu-bar .ws-dirty{color:var(--color-primary-dark,#2a55b8)}
#menu-bar .ws-btn{all:unset;box-sizing:border-box;display:flex;align-items:center;justify-content:center;flex:none;width:24px;height:22px;border:1px solid transparent;border-radius:var(--radius-sm,3px);cursor:pointer;color:var(--color-text-muted,inherit)}
#menu-bar .ws-btn:hover,#menu-bar .ws-btn:focus-visible,#menu-bar .ws-btn[aria-pressed="true"]{border-color:var(--accent-hover,#6b8fd6);background:var(--ui-accent-bg,#e8effc);color:var(--color-primary-dark,#2a55b8)}
#menu-bar .ws-btn:focus-visible{outline:2px solid var(--color-primary-dark,#2a55b8);outline-offset:-2px}
#menu-bar .ws-btn svg{width:14px;height:14px;pointer-events:none}
#status-bar .ws-recovery{flex:none;font:inherit;color:inherit;background:transparent;border:1px solid var(--ui-border-light,#c4c9d2);border-radius:3px;cursor:pointer}
@media (max-width:767px) and (hover:none) and (pointer:coarse){#menu-bar .ws-btn{width:32px;height:32px}}
`;

function splitIcon(doc) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const frame = doc.createElementNS(ns, 'rect');
  for (const [key, value] of Object.entries({x: 2, y: 3, width: 12, height: 10, rx: 1})) frame.setAttribute(key, value);
  const divider = doc.createElementNS(ns, 'path');
  divider.setAttribute('d', 'M8 3v10');
  svg.append(frame, divider);
  return svg;
}

export async function installWorkspace({request, subscribe, studio, announce, hasDialog, isOpeningDocument, document: doc = globalThis.document, window: win = globalThis}) {
  let snapshot = normalizeSnapshot(await request('workspaceReady', {}));
  if (!snapshot) throw new Error('작업 공간 상태를 확인하지 못했어요.');
  const selfId = snapshot.selfId;
  const fail = error => announce(String(error?.message || error));
  const strip = doc.createElement('div');
  strip.className = 'ws-pane';
  const title = doc.createElement('span'), name = doc.createElement('span'), dirty = doc.createElement('span');
  title.className = 'ws-title';
  title.setAttribute('role', 'group');
  dirty.className = 'ws-dirty';
  dirty.setAttribute('aria-hidden', 'true');
  dirty.textContent = ' ●';
  title.append(name, dirty);
  const split = doc.createElement('button');
  split.type = 'button';
  split.className = 'ws-btn';
  split.dataset.wsAction = 'split';
  split.append(splitIcon(doc));
  split.addEventListener('mousedown', event => { if (event.button === 0) event.preventDefault(); });
  const recovery = doc.createElement('button');
  recovery.type = 'button';
  recovery.className = 'ws-recovery';
  strip.append(title, split);

  function render() {
    const {split: divided, activeId, title: fileName, ready, encrypted, pendingRecovery} = snapshot;
    const active = selfId === activeId;
    const label = divided ? '한 문서만 보기' : '두 문서 나란히 보기';
    split.title = label;
    split.setAttribute('aria-label', label);
    split.setAttribute('aria-pressed', String(divided));
    strip.classList.toggle('is-active', divided && active);
    name.textContent = fileName;
    title.title = fileName;
    title.setAttribute('aria-label', [
      fileName, snapshot.dirty && '저장하지 않은 변경사항', encrypted && '암호 문서',
      !ready && '여는 중', divided && active && '작업 중인 칸',
    ].filter(Boolean).join(', '));
    dirty.hidden = !snapshot.dirty;
    recovery.hidden = !pendingRecovery;
    recovery.textContent = pendingRecovery ? `대기 복구 문서 (${pendingRecovery})` : '';
  }
  function apply(raw) {
    const next = normalizeSnapshot(raw);
    if (!next || next.selfId !== selfId) return;
    snapshot = next;
    render();
  }
  const send = (op, args = {}) => request(op, args).then(apply);
  const refresh = () => send('workspaceState').catch(() => {});
  split.addEventListener('click', () => send('workspaceSplit', {enabled: !snapshot.split}).catch(fail));
  recovery.addEventListener('click', () => send('workspaceShowRecovery').catch(fail));

  function place() {
    const bar = doc.getElementById('menu-bar');
    if (!bar) return;
    const tools = bar.querySelector('.menu-item[data-menu="tool"]');
    if (tools && tools.nextElementSibling !== strip) tools.after(strip);
    const status = doc.getElementById('sb-message');
    if (status && status.nextElementSibling !== recovery) status.after(recovery);
  }
  const observer = new win.MutationObserver(place);
  observer.observe(doc.documentElement, {childList: true, subtree: true});
  const style = doc.createElement('style');
  style.textContent = CSS;
  doc.head.append(style);
  render();
  place();
  const offChanged = subscribe('workspaceChanged', apply);
  const offResume = subscribe('resume', refresh);
  void refresh();

  let last = '', updating = false;
  async function checkState() {
    if (updating) return;
    const state = documentState(studio.android.getState());
    if (isOpeningDocument()) state.ready = false;
    const key = JSON.stringify(state);
    if (key === last) return;
    updating = true;
    try { await send('workspaceUpdate', state); last = key; }
    catch { /* Retry on the next poll. */ }
    finally { updating = false; }
  }
  const timer = win.setInterval(checkState, 400);
  void checkState();

  const answered = new Set();
  win.AndroidWorkspaceCloseRequest = async token => {
    if (typeof token !== 'string' || !TOKEN.test(token) || answered.has(token)) return;
    answered.add(token);
    if (answered.size > 64) answered.delete(answered.values().next().value);
    let allow = false;
    if (!hasDialog()) {
      try { allow = (await studio.android.confirmClose()) === true; }
      catch { /* Keep the pane open. */ }
    }
    await request('workspaceCloseResult', {token, allow}).catch(fail);
  };
  return {
    dispose() {
      offChanged(); offResume(); observer.disconnect(); win.clearInterval(timer);
      strip.remove(); recovery.remove(); style.remove();
      delete win.AndroidWorkspaceCloseRequest;
    },
  };
}
