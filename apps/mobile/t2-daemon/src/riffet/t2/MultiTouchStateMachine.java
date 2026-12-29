package riffet.t2;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Pure-Java 0..9 pointer slot state machine enforcing Android {@code MotionEvent} invariants,
 * scoped to a single {@code displayId}. Zero Android SDK dependencies so every transition,
 * {@code BATCH} coalescing rule, and 500 ms lease watchdog can be unit-tested offline on host JVM.
 *
 * <ul>
 *   <li>Stable {@code PointerProperties.id == slot} emitted in ascending slot order (0..9).</li>
 *   <li>0 -> 1 finger emits {@code ACTION_DOWN} and records shared {@code gestureDownTime}.</li>
 *   <li>k -> k+1 finger emits {@code ACTION_POINTER_DOWN | (idx << 8)} with all k+1 fingers.</li>
 *   <li>Moves carry all active fingers; consecutive moves in a {@code BATCH} coalesce into
 *       a single {@code ACTION_MOVE}.</li>
 *   <li>k -> k-1 (k >= 2) emits {@code ACTION_POINTER_UP | (idx << 8)} with all k fingers
 *       (lifting finger pressure=0) BEFORE removing the slot from the active table.</li>
 *   <li>1 -> 0 emits {@code ACTION_UP} (pressure=0) and clears {@code gestureDownTime}.</li>
 * </ul>
 */
public final class MultiTouchStateMachine {
    public static final int MAX_SLOTS = 10;
    public static final long DEFAULT_LEASE_MS = 500L;

    // Frozen Android MotionEvent constants (pure ints so this class runs on desktop JVM).
    public static final int ACTION_DOWN = 0;
    public static final int ACTION_UP = 1;
    public static final int ACTION_MOVE = 2;
    public static final int ACTION_CANCEL = 3;
    public static final int ACTION_POINTER_DOWN = 5;
    public static final int ACTION_POINTER_UP = 6;
    public static final int ACTION_POINTER_INDEX_SHIFT = 8;

    public static final int BATCH_DOWN = 1;
    public static final int BATCH_MOVE = 2;
    public static final int BATCH_UP = 3;

    public interface Clock {
        long uptimeMillis();
    }

    public interface EventSink {
        boolean emit(
            int displayId,
            long downTime,
            long eventTime,
            int action,
            int pointerCount,
            int[] pointerIds,
            float[] xs,
            float[] ys,
            float[] pressures
        );
    }

    public static final class BatchOp {
        public final int kind;
        public final int slot;
        public final float x;
        public final float y;
        public final boolean hasCoords;

        public BatchOp(int kind, int slot, float x, float y, boolean hasCoords) {
            this.kind = kind;
            this.slot = slot;
            this.x = x;
            this.y = y;
            this.hasCoords = hasCoords;
        }
    }

    private int displayId;
    private final Clock clock;
    private final EventSink sink;

    private final boolean[] active = new boolean[MAX_SLOTS];
    private final float[] slotX = new float[MAX_SLOTS];
    private final float[] slotY = new float[MAX_SLOTS];
    private int activeCount = 0;
    private long gestureDownTime = 0L;
    private long lastActivityMs = 0L;
    private volatile long leaseMs;
    private Object inputOwner;
    private int legacyGestures;

    // Pre-allocated scratch buffers (never leave synchronized methods).
    private final int[] emitIds = new int[MAX_SLOTS];
    private final float[] emitXs = new float[MAX_SLOTS];
    private final float[] emitYs = new float[MAX_SLOTS];
    private final float[] emitPressures = new float[MAX_SLOTS];

    private long injectedEvents = 0L;
    private long ignoredMoves = 0L;
    private long watchdogReleases = 0L;
    private long invalidOps = 0L;

    public MultiTouchStateMachine(int displayId, long leaseMs, Clock clock, EventSink sink) {
        this.displayId = Math.max(0, displayId);
        this.leaseMs = clampLeaseMs(leaseMs);
        this.clock = clock;
        this.sink = sink;
        this.lastActivityMs = clock.uptimeMillis();
    }

    public static long clampLeaseMs(long ms) {
        if (ms <= 0L) return DEFAULT_LEASE_MS;
        return Math.max(100L, Math.min(ms, 30_000L));
    }

    public synchronized void setDisplayId(int newDisplayId) {
        int clamped = Math.max(0, newDisplayId);
        if (clamped != this.displayId) {
            if (activeCount > 0) {
                releaseAll(displayId == 0);
            }
            this.displayId = clamped;
        }
    }

    public synchronized int getDisplayId() {
        return displayId;
    }

    public synchronized void setLeaseMs(long ms) {
        this.leaseMs = clampLeaseMs(ms);
    }

    public long getLeaseMs() {
        return leaseMs;
    }

    // Tap and drag span sleeps. Reserve their display without locking out the watchdog.
    synchronized boolean beginLegacyGesture() {
        if (inputOwner != null) return false;
        legacyGestures++;
        return true;
    }

    synchronized void endLegacyGesture() {
        legacyGestures--;
    }

    synchronized boolean legacyPointer(int action, float x, float y) {
        if (inputOwner != null) return false;
        switch (action) {
            case ACTION_DOWN: return down(0, x, y);
            case ACTION_MOVE: return move(0, x, y);
            case ACTION_UP: return up(0, x, y);
            case ACTION_CANCEL: return releaseAll(true);
            default: return false;
        }
    }

    /** Socket identity stays local to this display. A second client cannot steal a held gesture. */
    public synchronized boolean beginInput(Object owner, long lease) {
        if (owner == null || inputOwner != null || legacyGestures != 0 || activeCount != 0) return false;
        inputOwner = owner;
        setLeaseMs(lease);
        return true;
    }

    /** Both the command and teardown share the same lock as the watchdog and slot table. */
    public synchronized String inputLine(Object owner, String line, int width, int height, int scale) {
        if (inputOwner == null || inputOwner != owner) return "ERR NOT_OWNER";
        if ("FINISH CANCEL".equals(line) || "FINISH UP".equals(line)) {
            int count = endInput(owner, "FINISH CANCEL".equals(line));
            return count < 0 ? "ERR RELEASE_FAILED" : "RELEASED " + count;
        }
        String reply = executeLine(line, width, height, scale);
        if ("BYE".equals(reply)) endInput(owner, false);
        return reply;
    }

    /** Detach before acknowledging. A late disconnect after a new handshake must do nothing. */
    public synchronized int endInput(Object owner, boolean cancel) {
        if (inputOwner == null || inputOwner != owner) return -1;
        int count = activeCount;
        try {
            return releaseAll(cancel) ? count : -1;
        } finally {
            inputOwner = null;
            setLeaseMs(DEFAULT_LEASE_MS);
        }
    }

    public synchronized int getActiveCount() {
        return activeCount;
    }

    public synchronized long getInjectedEvents() {
        return injectedEvents;
    }

    public synchronized long getIgnoredMoves() {
        return ignoredMoves;
    }

    public synchronized long getWatchdogReleases() {
        return watchdogReleases;
    }

    public synchronized long getInvalidOps() {
        return invalidOps;
    }

    public synchronized long getLastActivityMs() {
        return lastActivityMs;
    }

    public synchronized boolean isSlotActive(int slot) {
        return slot >= 0 && slot < MAX_SLOTS && active[slot];
    }

    /** Returns the highest inactive slot index, or -1 if all 10 slots are active. */
    public synchronized int findFreeHighSlot() {
        for (int s = MAX_SLOTS - 1; s >= 0; s--) {
            if (!active[s]) return s;
        }
        return -1;
    }

    public synchronized void touchActivity() {
        lastActivityMs = clock.uptimeMillis();
    }

    public synchronized boolean down(int slot, float x, float y) {
        if (slot < 0 || slot >= MAX_SLOTS) {
            invalidOps++;
            return false;
        }
        long now = clock.uptimeMillis();
        lastActivityMs = now;
        return downLocked(slot, x, y, now);
    }

    public synchronized boolean move(int slot, float x, float y) {
        if (slot < 0 || slot >= MAX_SLOTS) {
            invalidOps++;
            return false;
        }
        long now = clock.uptimeMillis();
        lastActivityMs = now;
        if (!active[slot]) {
            ignoredMoves++;
            return true;
        }
        slotX[slot] = x;
        slotY[slot] = y;
        return emitMoveLocked(now);
    }

    public synchronized boolean up(int slot) {
        return up(slot, false, 0f, 0f);
    }

    public synchronized boolean up(int slot, float x, float y) {
        return up(slot, true, x, y);
    }

    private synchronized boolean up(int slot, boolean hasCoords, float x, float y) {
        if (slot < 0 || slot >= MAX_SLOTS) {
            invalidOps++;
            return false;
        }
        long now = clock.uptimeMillis();
        lastActivityMs = now;
        return upLocked(slot, hasCoords, x, y, now);
    }

    /**
     * Atomically applies a batch of pointer operations. Adjacent MOVE operations (including
     * DOWN on an already-active slot) are coalesced into a single {@code ACTION_MOVE}.
     */
    public synchronized boolean batch(List<BatchOp> ops) {
        long now = clock.uptimeMillis();
        lastActivityMs = now;
        if (ops == null || ops.isEmpty()) return true;

        boolean allOk = true;
        boolean pendingMove = false;

        for (int i = 0; i < ops.size(); i++) {
            BatchOp op = ops.get(i);
            if (op == null || op.slot < 0 || op.slot >= MAX_SLOTS) {
                invalidOps++;
                allOk = false;
                continue;
            }
            if (op.kind == BATCH_MOVE) {
                if (!active[op.slot]) {
                    ignoredMoves++;
                } else {
                    slotX[op.slot] = op.x;
                    slotY[op.slot] = op.y;
                    pendingMove = true;
                }
            } else if (op.kind == BATCH_DOWN) {
                if (active[op.slot]) {
                    // Idempotent downgrade to MOVE within the batch.
                    slotX[op.slot] = op.x;
                    slotY[op.slot] = op.y;
                    pendingMove = true;
                } else {
                    if (pendingMove && activeCount > 0) {
                        if (!emitMoveLocked(now)) return false;
                        pendingMove = false;
                    }
                    allOk &= downLocked(op.slot, op.x, op.y, now);
                }
            } else if (op.kind == BATCH_UP) {
                if (!active[op.slot]) {
                    // Idempotent no-op.
                    continue;
                }
                if (pendingMove && activeCount > 0) {
                    if (!emitMoveLocked(now)) return false;
                    pendingMove = false;
                }
                allOk &= upLocked(op.slot, op.hasCoords, op.x, op.y, now);
            } else {
                invalidOps++;
                allOk = false;
            }
        }

        if (pendingMove && activeCount > 0) {
            if (!emitMoveLocked(now)) return false;
        }
        return allOk;
    }

    public synchronized boolean releaseAll(boolean cancel) {
        if (activeCount == 0) return true;
        long now = clock.uptimeMillis();
        if (cancel) {
            int count = snapshotLocked(-1);
            for (int i = 0; i < count; i++) emitPressures[i] = 0.0f;
            boolean ok = emitLocked(ACTION_CANCEL, count, now);
            clearAllLocked();
            return ok;
        }
        boolean allOk = true;
        // Lift from highest slot down to lowest so remaining pointers stay valid until last UP.
        for (int s = MAX_SLOTS - 1; s >= 0 && activeCount > 0; s--) {
            if (active[s]) {
                allOk &= upLocked(s, false, 0f, 0f, now);
            }
        }
        return allOk;
    }

    /**
     * Watchdog check: if any slot is held and inactivity exceeded {@code leaseMs},
     * gracefully releases all slots and returns {@code true}.
     */
    public synchronized boolean checkLeaseOnce() {
        if (activeCount <= 0) return false;
        long now = clock.uptimeMillis();
        if (now - lastActivityMs > leaseMs) {
            watchdogReleases++;
            // A stalled main-screen session must not commit the press as a click.
            releaseAll(displayId == 0 && inputOwner != null);
            lastActivityMs = now;
            return true;
        }
        return false;
    }

    private boolean downLocked(int slot, float x, float y, long now) {
        if (active[slot]) {
            // Idempotent downgrade: never double-emit ACTION_DOWN / ACTION_POINTER_DOWN.
            slotX[slot] = x;
            slotY[slot] = y;
            return emitMoveLocked(now);
        }
        if (activeCount == 0) {
            gestureDownTime = now;
            active[slot] = true;
            slotX[slot] = x;
            slotY[slot] = y;
            activeCount = 1;
            int count = snapshotLocked(-1);
            return emitLocked(ACTION_DOWN, count, now);
        }
        active[slot] = true;
        slotX[slot] = x;
        slotY[slot] = y;
        activeCount++;
        int actionIndex = snapshotAndFindIndexLocked(slot, -1);
        int action = ACTION_POINTER_DOWN | (actionIndex << ACTION_POINTER_INDEX_SHIFT);
        return emitLocked(action, activeCount, now);
    }

    private boolean upLocked(int slot, boolean hasCoords, float x, float y, long now) {
        if (!active[slot]) {
            return true;
        }
        if (hasCoords) {
            slotX[slot] = x;
            slotY[slot] = y;
        }
        if (activeCount == 1) {
            snapshotLocked(slot);
            boolean ok = emitLocked(ACTION_UP, 1, now);
            clearAllLocked();
            return ok;
        }
        // Non-last pointer: emit ACTION_POINTER_UP with ALL k pointers first, THEN remove slot.
        int actionIndex = snapshotAndFindIndexLocked(slot, slot);
        int action = ACTION_POINTER_UP | (actionIndex << ACTION_POINTER_INDEX_SHIFT);
        boolean ok = emitLocked(action, activeCount, now);
        active[slot] = false;
        activeCount--;
        return ok;
    }

    private boolean emitMoveLocked(long now) {
        int count = snapshotLocked(-1);
        if (count <= 0) return true;
        if (emitLocked(ACTION_MOVE, count, now)) return true;
        // The original gesture no longer owns the stream. Do not deliver more actions from
        // this batch, or let STATS report a hold after the system has dropped the pointer.
        clearAllLocked();
        return false;
    }

    private int snapshotLocked(int zeroPressureSlot) {
        int idx = 0;
        for (int s = 0; s < MAX_SLOTS; s++) {
            if (!active[s]) continue;
            emitIds[idx] = s;
            emitXs[idx] = slotX[s];
            emitYs[idx] = slotY[s];
            emitPressures[idx] = (s == zeroPressureSlot) ? 0.0f : 1.0f;
            idx++;
        }
        return idx;
    }

    private int snapshotAndFindIndexLocked(int targetSlot, int zeroPressureSlot) {
        int idx = 0;
        int found = 0;
        for (int s = 0; s < MAX_SLOTS; s++) {
            if (!active[s]) continue;
            if (s == targetSlot) found = idx;
            emitIds[idx] = s;
            emitXs[idx] = slotX[s];
            emitYs[idx] = slotY[s];
            emitPressures[idx] = (s == zeroPressureSlot) ? 0.0f : 1.0f;
            idx++;
        }
        return found;
    }

    private boolean emitLocked(int action, int count, long eventTime) {
        long downTime = gestureDownTime > 0L ? gestureDownTime : eventTime;
        long clampedEventTime = Math.max(downTime, eventTime);
        injectedEvents++;
        return sink.emit(
            displayId, downTime, clampedEventTime, action, count,
            emitIds, emitXs, emitYs, emitPressures
        );
    }

    private void clearAllLocked() {
        for (int s = 0; s < MAX_SLOTS; s++) {
            active[s] = false;
        }
        activeCount = 0;
        gestureDownTime = 0L;
    }

    /**
     * Parses and executes one compact text or NDJSON command line.
     *
     * @return response line (without trailing {@code \n}) when a reply is expected
     *         (e.g. {@code PONG <seq> <uptime_ms>}, {@code STATS}, {@code BYE}, or error),
     *         or {@code null} for fire-and-forget touch commands.
     */
    public String executeLine(String rawLine, int displayWidth, int displayHeight, int coordScale) {
        if (rawLine == null) return null;
        String line = rawLine.trim();
        if (line.isEmpty()) return null;

        if (line.charAt(0) == '{') {
            return executeJsonLine(line, displayWidth, displayHeight, coordScale);
        }

        String normalized = line.replace(';', ' ').replace('|', ' ');
        String[] tok = normalized.split("\\s+");
        if (tok.length == 0 || tok[0].isEmpty()) return null;
        String cmd = tok[0].toUpperCase();

        try {
            switch (cmd) {
                case "DOWN":
                case "D": {
                    if (tok.length < 4) return "ERR INVALID_ARGS DOWN";
                    int slot = Integer.parseInt(tok[1]);
                    float x = scaleCoord(Float.parseFloat(tok[2]), displayWidth, coordScale);
                    float y = scaleCoord(Float.parseFloat(tok[3]), displayHeight, coordScale);
                    down(slot, x, y);
                    return null;
                }
                case "MOVE":
                case "M": {
                    if (tok.length < 4) return "ERR INVALID_ARGS MOVE";
                    int slot = Integer.parseInt(tok[1]);
                    float x = scaleCoord(Float.parseFloat(tok[2]), displayWidth, coordScale);
                    float y = scaleCoord(Float.parseFloat(tok[3]), displayHeight, coordScale);
                    return move(slot, x, y) ? null : "ERR MOVE_REJECTED";
                }
                case "UP":
                case "U": {
                    if (tok.length < 2) return "ERR INVALID_ARGS UP";
                    int slot = Integer.parseInt(tok[1]);
                    if (tok.length >= 4) {
                        float x = scaleCoord(Float.parseFloat(tok[2]), displayWidth, coordScale);
                        float y = scaleCoord(Float.parseFloat(tok[3]), displayHeight, coordScale);
                        up(slot, x, y);
                    } else {
                        up(slot);
                    }
                    return null;
                }
                case "BATCH": {
                    if (tok.length < 2) return "ERR INVALID_ARGS BATCH";
                    int count = Integer.parseInt(tok[1]);
                    if (count < 0 || count > 64) return "ERR INVALID_BATCH_COUNT";
                    List<BatchOp> ops = new ArrayList<>(count);
                    int p = 2;
                    for (int i = 0; i < count && p < tok.length; i++) {
                        String sub = tok[p++].toUpperCase();
                        if ("D".equals(sub) || "DOWN".equals(sub)) {
                            if (p + 2 >= tok.length) return "ERR TRUNCATED_BATCH_DOWN";
                            int slot = Integer.parseInt(tok[p++]);
                            float x = scaleCoord(Float.parseFloat(tok[p++]), displayWidth, coordScale);
                            float y = scaleCoord(Float.parseFloat(tok[p++]), displayHeight, coordScale);
                            ops.add(new BatchOp(BATCH_DOWN, slot, x, y, true));
                        } else if ("M".equals(sub) || "MOVE".equals(sub)) {
                            if (p + 2 >= tok.length) return "ERR TRUNCATED_BATCH_MOVE";
                            int slot = Integer.parseInt(tok[p++]);
                            float x = scaleCoord(Float.parseFloat(tok[p++]), displayWidth, coordScale);
                            float y = scaleCoord(Float.parseFloat(tok[p++]), displayHeight, coordScale);
                            ops.add(new BatchOp(BATCH_MOVE, slot, x, y, true));
                        } else if ("U".equals(sub) || "UP".equals(sub)) {
                            if (p >= tok.length) return "ERR TRUNCATED_BATCH_UP";
                            int slot = Integer.parseInt(tok[p++]);
                            ops.add(new BatchOp(BATCH_UP, slot, 0f, 0f, false));
                        } else {
                            return "ERR UNKNOWN_BATCH_OP " + sub;
                        }
                    }
                    if (ops.size() != count) return "ERR BATCH_COUNT_MISMATCH";
                    return batch(ops) ? null : "ERR BATCH_REJECTED";
                }
                case "RELEASE_ALL": {
                    boolean cancel = tok.length >= 2 && "CANCEL".equalsIgnoreCase(tok[1]);
                    return releaseAll(cancel) ? null : "ERR RELEASE_FAILED";
                }
                case "PING": {
                    String seq = tok.length >= 2 ? tok[1] : "0";
                    touchActivity();
                    return "PONG " + seq + " " + clock.uptimeMillis();
                }
                case "HB":
                case "HEARTBEAT": {
                    touchActivity();
                    return null;
                }
                case "STATS": {
                    return MiniJson.stringify(statsMap());
                }
                case "QUIT":
                case "CLOSE": {
                    return releaseAll(false) ? "BYE" : "ERR RELEASE_FAILED";
                }
                default:
                    return "ERR UNKNOWN_CMD " + cmd;
            }
        } catch (NumberFormatException nfe) {
            return "ERR BAD_NUMBER " + nfe.getMessage();
        }
    }

    @SuppressWarnings("unchecked")
    private String executeJsonLine(String line, int displayWidth, int displayHeight, int coordScale) {
        Map<String, Object> req;
        try {
            req = MiniJson.parseObject(line);
        } catch (Throwable t) {
            return "{\"ok\":false,\"code\":\"INVALID_JSON\"}";
        }
        String op = MiniJson.str(req, "op");
        boolean hasId = req.containsKey("id");
        long id = MiniJson.longVal(req, "id", 0L);
        if (op == null) {
            return hasId ? "{\"id\":" + id + ",\"ok\":false,\"code\":\"MISSING_OP\"}" : null;
        }
        switch (op.toLowerCase()) {
            case "down": {
                int s = MiniJson.intVal(req, "s", MiniJson.intVal(req, "slot", -1));
                float x = scaleCoord(floatVal(req, "x", 0f), displayWidth, coordScale);
                float y = scaleCoord(floatVal(req, "y", 0f), displayHeight, coordScale);
                down(s, x, y);
                return hasId ? "{\"id\":" + id + ",\"ok\":true}" : null;
            }
            case "move": {
                int s = MiniJson.intVal(req, "s", MiniJson.intVal(req, "slot", -1));
                float x = scaleCoord(floatVal(req, "x", 0f), displayWidth, coordScale);
                float y = scaleCoord(floatVal(req, "y", 0f), displayHeight, coordScale);
                if (!move(s, x, y)) {
                    return hasId ? "{\"id\":" + id + ",\"ok\":false,\"code\":\"MOVE_REJECTED\"}" : null;
                }
                return hasId ? "{\"id\":" + id + ",\"ok\":true}" : null;
            }
            case "up": {
                int s = MiniJson.intVal(req, "s", MiniJson.intVal(req, "slot", -1));
                if (req.containsKey("x") && req.containsKey("y")) {
                    float x = scaleCoord(floatVal(req, "x", 0f), displayWidth, coordScale);
                    float y = scaleCoord(floatVal(req, "y", 0f), displayHeight, coordScale);
                    up(s, x, y);
                } else {
                    up(s);
                }
                return hasId ? "{\"id\":" + id + ",\"ok\":true}" : null;
            }
            case "batch": {
                Object raw = req.get("ops");
                if (raw instanceof List) {
                    List<Object> list = (List<Object>) raw;
                    List<BatchOp> ops = new ArrayList<>(list.size());
                    for (Object item : list) {
                        if (!(item instanceof List)) continue;
                        List<Object> tup = (List<Object>) item;
                        if (tup.size() < 2) continue;
                        String k = String.valueOf(tup.get(0)).toUpperCase();
                        int s = ((Number) tup.get(1)).intValue();
                        if ("D".equals(k) || "DOWN".equals(k)) {
                            if (tup.size() < 4) continue;
                            float x = scaleCoord(((Number) tup.get(2)).floatValue(), displayWidth, coordScale);
                            float y = scaleCoord(((Number) tup.get(3)).floatValue(), displayHeight, coordScale);
                            ops.add(new BatchOp(BATCH_DOWN, s, x, y, true));
                        } else if ("M".equals(k) || "MOVE".equals(k)) {
                            if (tup.size() < 4) continue;
                            float x = scaleCoord(((Number) tup.get(2)).floatValue(), displayWidth, coordScale);
                            float y = scaleCoord(((Number) tup.get(3)).floatValue(), displayHeight, coordScale);
                            ops.add(new BatchOp(BATCH_MOVE, s, x, y, true));
                        } else if ("U".equals(k) || "UP".equals(k)) {
                            ops.add(new BatchOp(BATCH_UP, s, 0f, 0f, false));
                        }
                    }
                    if (!batch(ops)) {
                        return hasId ? "{\"id\":" + id + ",\"ok\":false,\"code\":\"BATCH_REJECTED\"}" : null;
                    }
                }
                return hasId ? "{\"id\":" + id + ",\"ok\":true}" : null;
            }
            case "release_all": {
                boolean cancel = MiniJson.boolVal(req, "cancel", false);
                if (!releaseAll(cancel)) {
                    return hasId ? "{\"id\":" + id + ",\"ok\":false,\"code\":\"RELEASE_FAILED\"}" : null;
                }
                return hasId ? "{\"id\":" + id + ",\"ok\":true}" : null;
            }
            case "hb":
            case "heartbeat": {
                touchActivity();
                return hasId ? "{\"id\":" + id + ",\"ok\":true}" : null;
            }
            case "ping": {
                touchActivity();
                long seq = MiniJson.longVal(req, "seq", id);
                Map<String, Object> r = new LinkedHashMap<>();
                r.put("ok", true);
                r.put("op", "pong");
                r.put("seq", seq);
                r.put("uptimeMs", clock.uptimeMillis());
                return MiniJson.stringify(r);
            }
            case "stats": {
                return MiniJson.stringify(statsMap());
            }
            case "quit":
            case "close": {
                return releaseAll(false) ? "BYE" : "ERR RELEASE_FAILED";
            }
            default:
                return hasId ? "{\"id\":" + id + ",\"ok\":false,\"code\":\"UNKNOWN_OP\"}" : null;
        }
    }

    public synchronized Map<String, Object> statsMap() {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("ok", true);
        m.put("displayId", displayId);
        m.put("activeSlots", activeCount);
        m.put("injectedEvents", injectedEvents);
        m.put("ignoredMoves", ignoredMoves);
        m.put("watchdogReleases", watchdogReleases);
        m.put("invalidOps", invalidOps);
        m.put("leaseMs", leaseMs);
        m.put("uptimeMs", clock.uptimeMillis());
        return m;
    }

    private static float floatVal(Map<String, Object> m, String key, float def) {
        Object v = m.get(key);
        if (v instanceof Number) return ((Number) v).floatValue();
        if (v instanceof String) {
            try { return Float.parseFloat(((String) v).trim()); } catch (NumberFormatException ignored) {}
        }
        return def;
    }

    public static float scaleCoord(float raw, int span, int coordScale) {
        if (coordScale <= 0) return raw;
        if (span <= 1) return 0f;
        float clamped = Math.max(0f, Math.min(raw, (float) coordScale));
        return (clamped * (span - 1)) / (float) coordScale;
    }
}
