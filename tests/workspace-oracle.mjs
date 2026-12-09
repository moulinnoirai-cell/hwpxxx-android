// Preview-server model for the two-pane native contract.
const MAX_TABS = 2;

export class WorkspaceOracle {
  constructor(visible = [], waiting = []) {
    if (visible.length > MAX_TABS) throw new Error('at most two visible panes');
    this.ids = [...visible];
    this.activeId = visible[0] ?? null;
    this.waiting = [...waiting];
    this.meta = new Map(visible.map(id => [id, this.blank()]));
  }

  blank(title = '새 문서') { return {title, dirty: false, encrypted: false, ready: false}; }
  get primaryId() { return this.ids[0] ?? null; }
  get secondaryId() { return this.ids[1] ?? null; }
  get split() { return this.ids.length === MAX_TABS; }
  visible() { return [...this.ids]; }
  has(id) { return this.ids.includes(id); }

  setActive(id) {
    if (!this.has(id) || this.activeId === id) return false;
    this.activeId = id;
    return true;
  }

  splitWith(id) {
    if (this.ids.length !== 1 || this.has(id) || this.waiting.includes(id)) return false;
    this.ids.push(id);
    this.meta.set(id, this.blank());
    this.activeId = id;
    return true;
  }

  otherId(id) { return this.has(id) ? this.ids.find(other => other !== id) ?? null : null; }

  removeConfirmed(id, recoveryId = null) {
    if (!this.has(id)) return false;
    if (recoveryId) {
      const waitingIndex = this.waiting.indexOf(recoveryId);
      if (waitingIndex < 0) return false;
      this.waiting.splice(waitingIndex, 1);
      this.ids[this.ids.indexOf(id)] = recoveryId;
      this.meta.set(recoveryId, this.blank('복구 문서'));
    } else this.ids = this.ids.filter(other => other !== id);
    this.meta.delete(id);
    if (this.activeId === id) this.activeId = recoveryId || this.primaryId;
    return true;
  }

  update(id, value) {
    if (!this.has(id)) return false;
    const current = this.meta.get(id);
    this.meta.set(id, {
      title: String(value.title || current.title).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ').slice(0, 120).trim() || current.title,
      dirty: value.dirty === true, encrypted: value.encrypted === true, ready: value.ready === true,
    });
    return true;
  }

  snapshot(id) {
    return {enabled: true, selfId: id, activeId: this.activeId, split: this.split,
      ...this.meta.get(id), pendingRecovery: this.waiting.length};
  }

  checkInvariants() {
    const issues = [];
    const all = [...this.ids, ...this.waiting];
    if (new Set(all).size !== all.length) issues.push('duplicate owner');
    if (this.ids.length > MAX_TABS || this.meta.size !== this.ids.length) issues.push('invalid pane count');
    if (this.ids.length ? !this.has(this.activeId) : this.activeId !== null) issues.push('invalid active pane');
    return issues;
  }
}
