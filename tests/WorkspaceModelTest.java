package kr.offline.hwp;

import java.util.*;

public final class WorkspaceModelTest {
    private static int checks;
    private static UUID uuid(int n) { return new UUID(0, n); }
    private static String id(int n) { return uuid(n).toString(); }
    private static void yes(boolean result, String what) {
        if (!result) throw new AssertionError(what);
        checks++;
    }
    private static void eq(Object actual, Object expected, String what) {
        yes(Objects.equals(actual, expected), what + " expected=" + expected + " actual=" + actual);
    }

    private static void invariants(WorkspaceModel model) {
        List<String> visible = model.visibleIds();
        eq(visible.size(), model.size(), "every document is visible");
        yes(model.size() <= WorkspaceModel.MAX_TABS, "two-pane cap");
        eq(model.isSplit(), model.size() == 2, "split iff two documents");
        yes(model.isEmpty() ? model.activeId() == null : visible.contains(model.activeId()), "active is visible");
        yes(Collections.disjoint(visible, model.pendingIds()), "pending recovery has no editor");
        for (String id : visible) yes(model.document(id) != null, "visible pane has metadata");
    }

    private static void panesAndMetadata() {
        WorkspaceModel m = new WorkspaceModel();
        invariants(m);
        yes(m.createFirst(uuid(1)), "first pane");
        yes(!m.createFirst(uuid(2)), "cannot create another single pane");
        yes(!m.splitWithNewDocument(uuid(2), id(9)), "unknown origin rejected");
        yes(!m.splitWithNewDocument(uuid(1), id(1)), "duplicate rejected");
        yes(m.splitWithNewDocument(uuid(2), id(1)), "split opens right");
        eq(m.visibleIds(), List.of(id(1), id(2)), "left stays and right opens");
        eq(m.activeId(), id(2), "right receives focus");
        yes(!m.splitWithNewDocument(uuid(3), id(2)) && !m.createFirst(uuid(3)), "cannot open a third pane");
        long revision = m.persistentRevision();
        yes(m.update(id(1), "  <문서>\n\u202e.hwp ", true, true, true), "local state reported");
        eq(m.document(id(1)).title, "<문서>  .hwp", "control and bidi characters sanitized");
        yes(m.document(id(1)).dirty && m.document(id(1)).encrypted && !m.document(id(2)).ready, "metadata isolated");
        yes(!m.update(id(1), "<문서>  .hwp", true, true, true) && !m.update(id(3), "foreign", true, true, true), "duplicate and foreign updates ignored");
        yes(m.update(id(2), "😀".repeat(121), false, false, true), "long astral title updated");
        eq(m.document(id(2)).title, "😀".repeat(120), "no split surrogate");
        eq(m.persistentRevision(), revision, "document metadata stays out of layout revision");
        yes(m.setActive(id(1)) && !m.setActive(id(1)) && !m.setActive(id(9)), "only visible panes can take focus");
        eq(m.otherId(m.activeId()), id(2), "collapse targets the other pane");
        yes(m.removeConfirmed(id(2)), "close consent collapses");
        eq(m.visibleIds(), List.of(id(1)), "active remains");
        yes(m.document(id(1)).dirty, "neighbour retained");
        yes(m.splitWithNewDocument(uuid(3), id(1)), "can split again");
        yes(m.removeConfirmed(id(1)), "right pane can be kept");
        eq(m.visibleIds(), List.of(id(3)), "right becomes primary");
        yes(m.removeConfirmed(id(3)) && !m.removeConfirmed(id(3)), "last owner closes once");
        invariants(m);
    }

    private static void legacyRecovery() {
        List<String> owners = List.of(id(1), id(2), id(3), id(4), id(5), id(6), id(7), id(8));
        WorkspaceModel.State legacy = new WorkspaceModel.State(owners, id(7), id(2), id(7), true, List.of(id(7), id(5)));
        WorkspaceModel all = WorkspaceModel.recover(legacy, owners, true);
        eq(all.visibleIds(), List.of(id(2), id(7)), "old split positions kept");
        eq(all.activeId(), id(7), "old active kept");
        eq(all.pendingIds(), List.of(id(5), id(1), id(3), id(4), id(6), id(8)), "all excess owners queued in priority order");
        yes(!all.setActive(id(5)) && !all.update(id(5), "pending", true, true, true), "pending metadata cannot masquerade as open");
        yes(!all.replaceConfirmed(id(7), id(1 + 8)), "unknown recovery cannot replace");
        List<String> unchanged = all.exportState().tabIds;
        eq(all.exportState().tabIds, unchanged, "leaving recovery for later changes no owner");
        yes(all.replaceConfirmed(id(7), id(5)), "confirmed recovery opens in the same pane");
        eq(all.visibleIds(), List.of(id(2), id(5)), "neighbour stays");
        eq(all.activeId(), id(5), "replacement receives focus");
        eq(all.document(id(5)).title, "복구 문서", "recovering title");
        yes(all.removePending(id(6)) && !all.removePending(id(2)), "discard can remove only an explicitly selected waiting owner");
        yes(all.removeConfirmed(id(2)), "collapse leaves pending alone");
        eq(all.pendingIds(), List.of(id(1), id(3), id(4), id(8)), "pending remains after collapse");
        WorkspaceModel restarted = WorkspaceModel.recover(all.exportState(), all.exportState().tabIds, true);
        eq(restarted.visibleIds(), List.of(id(5), id(1)), "startup opens a second recovery if available");

        WorkspaceModel filtered = WorkspaceModel.recover(legacy, List.of(id(4), id(7), id(9)), true);
        eq(filtered.activeId(), id(7), "active is prioritized even when neighbour has no draft");
        eq(filtered.visibleIds(), List.of(id(7), id(4)), "only recovery owners show");
        eq(filtered.pendingIds(), List.of(id(9)), "unlisted disk owner preserved");
        eq(WorkspaceModel.recover(legacy, List.of(id(6)), true).visibleIds(), List.of(id(6)), "one owner yields one pane");
        yes(WorkspaceModel.recover(legacy, List.of(), true).isEmpty(), "zero recovery yields no restored document");
        WorkspaceModel unknown = WorkspaceModel.recover(legacy, List.of(id(9)), false);
        eq(new HashSet<>(unknown.exportState().tabIds), new HashSet<>(List.of(id(1), id(2), id(3), id(4), id(5), id(6), id(7), id(8), id(9))), "failed discovery drops no saved id");
        restarted.deferUnavailable(id(1));
        eq(restarted.visibleIds(), List.of(id(5)), "failed WebView leaves just the working pane");
        yes(restarted.isPending(id(1)), "failed recovery owner can be retried");
        yes(!restarted.openPendingInEmptyWorkspace(id(1)), "open pane requires guarded replacement");
        restarted.deferUnavailable(id(5));
        yes(restarted.openPendingInEmptyWorkspace(id(1)), "recovery can retry if neither WebView survived");
        eq(restarted.visibleIds(), List.of(id(1)), "retry starts only one WebView");
        for (WorkspaceModel model : List.of(all, restarted, filtered, unknown)) invariants(model);
    }

    private static void repeatedSplitAndReplace() {
        WorkspaceModel model = WorkspaceModel.recover(null, List.of(id(1), id(2), id(3), id(4), id(5)), true);
        for (int i = 0; i < 100; i++) {
            String active = model.visibleIds().get(i % 2);
            model.setActive(active);
            yes(model.removeConfirmed(model.otherId(active)), "collapse");
            eq(model.activeId(), active, "collapse keeps active");
            yes(model.splitWithNewDocument(uuid(i + 100), active), "resplit");
            invariants(model);
        }
        eq(model.pendingIds(), List.of(id(3), id(4), id(5)), "repeated changes never consume recovery");
    }

    public static void main(String[] args) {
        panesAndMetadata();
        legacyRecovery();
        repeatedSplitAndReplace();
        System.out.println("WorkspaceModelTest OK (" + checks + " checks)");
    }
}
