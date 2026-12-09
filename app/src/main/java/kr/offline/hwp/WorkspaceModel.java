package kr.offline.hwp;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Pattern;

/** Two visible document panes and an ordered list of unopened recovery owners. UI thread only. */
public final class WorkspaceModel {
    public static final int MAX_TABS = 2;
    static final int LEGACY_MAX_TABS = 8;
    public static final int MAX_TITLE = 120;
    private static final Pattern UUID_RE = Pattern.compile("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}");

    public static String canonicalId(String id) {
        if (id == null || id.length() != 36 || !UUID_RE.matcher(id).matches()) return null;
        return id.toLowerCase(java.util.Locale.ROOT);
    }

    public static final class Document {
        public final String title;
        public final boolean dirty, encrypted, ready;

        Document(String title, boolean dirty, boolean encrypted, boolean ready) {
            this.title = title;
            this.dirty = dirty;
            this.encrypted = encrypted;
            this.ready = ready;
        }
    }

    /** On disk, tabIds lists all known owners. Version 1 can also supply historical focus order. */
    public static final class State {
        public final List<String> tabIds, recentIds;
        public final String activeId, primaryId, secondaryId;
        public final boolean split;

        public State(List<String> tabIds, String activeId, String primaryId, String secondaryId, boolean split, List<String> recentIds) {
            this.tabIds = Collections.unmodifiableList(new ArrayList<>(tabIds));
            this.recentIds = Collections.unmodifiableList(new ArrayList<>(recentIds));
            this.activeId = activeId;
            this.primaryId = primaryId;
            this.secondaryId = secondaryId;
            this.split = split;
        }
    }

    static State validate(State state) {
        Set<String> owners = new HashSet<>();
        for (String id : state.tabIds) {
            if (id == null || !id.equals(canonicalId(id)) || !owners.add(id)) throw new IllegalArgumentException("owner id");
        }
        if (!owners.contains(state.primaryId) || !owners.contains(state.activeId)
                || (state.secondaryId != null && (!owners.contains(state.secondaryId) || state.secondaryId.equals(state.primaryId)))
                || state.split != (state.secondaryId != null)
                || !(state.activeId.equals(state.primaryId) || state.activeId.equals(state.secondaryId))) {
            throw new IllegalArgumentException("pane assignment");
        }
        Set<String> recent = new HashSet<>();
        for (String id : state.recentIds) {
            if (!owners.contains(id) || !recent.add(id)) throw new IllegalArgumentException("recent id");
        }
        return state;
    }

    private final Map<String, Document> documents = new LinkedHashMap<>();
    private final Set<String> pending = new LinkedHashSet<>();
    private String active, primary, secondary;
    private long revision;

    /** Pick the saved active and other visible pane first, then older or newly discovered owners. */
    public static WorkspaceModel recover(State saved, List<String> discovered, boolean discoveryComplete) {
        Set<String> ordered = new LinkedHashSet<>();
        if (saved != null) {
            ordered.add(saved.activeId);
            ordered.add(saved.primaryId);
            if (saved.secondaryId != null) ordered.add(saved.secondaryId);
            ordered.addAll(saved.recentIds);
            ordered.addAll(saved.tabIds);
        }
        if (discoveryComplete) ordered.retainAll(new HashSet<>(discovered));
        ordered.addAll(discovered);
        WorkspaceModel model = new WorkspaceModel();
        if (ordered.isEmpty()) return model;

        List<String> ids = new ArrayList<>(ordered);
        model.active = model.primary = ids.get(0);
        if (ids.size() >= MAX_TABS) {
            model.secondary = ids.get(1);
            if (saved != null && model.secondary.equals(saved.primaryId)) {
                model.primary = ids.get(1);
                model.secondary = ids.get(0);
            }
        }
        for (String id : model.visibleIds()) model.documents.put(id, opening("복구 문서"));
        model.pending.addAll(ids.subList(model.size(), ids.size()));
        return model;
    }

    public State exportState() {
        List<String> owners = visibleIds();
        owners.addAll(pending);
        return new State(owners, active, primary, secondary, isSplit(), Collections.emptyList());
    }

    public int size() { return documents.size(); }
    public boolean isEmpty() { return documents.isEmpty(); }
    public String activeId() { return active; }
    public String primaryId() { return primary; }
    public String secondaryId() { return secondary; }
    public boolean isSplit() { return secondary != null; }
    public long persistentRevision() { return revision; }
    public Document document(String id) { return documents.get(id); }
    public List<String> pendingIds() { return new ArrayList<>(pending); }
    public int pendingCount() { return pending.size(); }
    public boolean isPending(String id) { return pending.contains(id); }

    public List<String> visibleIds() {
        List<String> ids = new ArrayList<>(MAX_TABS);
        if (primary != null) ids.add(primary);
        if (secondary != null) ids.add(secondary);
        return ids;
    }

    public boolean createFirst(UUID uuid) {
        String id = uuid.toString();
        if (!isEmpty() || pending.contains(id)) return false;
        active = primary = id;
        documents.put(id, opening("새 문서"));
        revision++;
        return true;
    }

    public boolean openPendingInEmptyWorkspace(String id) {
        if (!isEmpty() || !pending.remove(id)) return false;
        active = primary = id;
        documents.put(id, opening("복구 문서"));
        revision++;
        return true;
    }

    public boolean splitWithNewDocument(UUID uuid, String originId) {
        String id = uuid.toString();
        if (primary == null || !primary.equals(originId) || size() != 1 || documents.containsKey(id) || pending.contains(id)) return false;
        active = secondary = id;
        documents.put(id, opening("새 문서"));
        revision++;
        return true;
    }

    public boolean setActive(String id) {
        if (!documents.containsKey(id) || id.equals(active)) return false;
        active = id;
        revision++;
        return true;
    }

    public String otherId(String id) {
        if (primary != null && primary.equals(id)) return secondary;
        return secondary != null && secondary.equals(id) ? primary : null;
    }

    /** Replaces the closed owner in the same pane. Its recovery moves out of the waiting list only here. */
    public boolean replaceConfirmed(String id, String recoveryId) {
        if (!documents.containsKey(id) || !pending.remove(recoveryId)) return false;
        documents.remove(id);
        documents.put(recoveryId, opening("복구 문서"));
        if (id.equals(primary)) primary = recoveryId;
        if (id.equals(secondary)) secondary = recoveryId;
        if (id.equals(active)) active = recoveryId;
        revision++;
        return true;
    }

    public boolean removeConfirmed(String id) {
        if (documents.remove(id) == null) return false;
        active = primary = otherId(id);
        secondary = null;
        revision++;
        return true;
    }

    /** A pane that could not create a WebView can be retried from the recovery list. */
    public void deferUnavailable(String id) {
        if (removeConfirmed(id)) pending.add(id);
    }

    public boolean removePending(String id) {
        if (!pending.remove(id)) return false;
        revision++;
        return true;
    }

    public boolean update(String id, String title, boolean dirty, boolean encrypted, boolean ready) {
        Document before = document(id);
        if (before == null) return false;
        String name = sanitize(title);
        if (name.isEmpty() || (!ready && !before.ready)) name = before.title;
        if (before.title.equals(name) && before.dirty == dirty && before.encrypted == encrypted && before.ready == ready) return false;
        documents.put(id, new Document(name, dirty, encrypted, ready));
        return true;
    }

    private static Document opening(String title) { return new Document(title, false, false, false); }

    static String sanitize(String title) {
        if (title == null) return "";
        StringBuilder sb = new StringBuilder();
        int count = 0;
        for (int i = 0; i < title.length() && count < MAX_TITLE; ) {
            int cp = title.codePointAt(i); i += Character.charCount(cp);
            int type = Character.getType(cp);
            if (type == Character.CONTROL || type == Character.FORMAT || type == Character.LINE_SEPARATOR || type == Character.PARAGRAPH_SEPARATOR
                    || type == Character.SURROGATE || type == Character.UNASSIGNED || type == Character.PRIVATE_USE) cp = ' ';
            sb.appendCodePoint(cp); count++;
        }
        return sb.toString().trim();
    }
}
