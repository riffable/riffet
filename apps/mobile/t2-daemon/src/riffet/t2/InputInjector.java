package riffet.t2;

import android.os.SystemClock;
import android.view.InputDevice;
import android.view.InputEvent;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;
import android.view.MotionEvent;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.OutputStreamWriter;
import java.lang.reflect.Method;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.BooleanSupplier;
import java.util.function.Supplier;

/**
 * Injects single-touch, 10-slot concurrent multi-touch, and key events directly to a target
 * {@code displayId} via shell UID 2000's {@code InputManagerGlobal} / {@code InputManager}.
 *
 * <p>Backed by per-display {@link MultiTouchStateMachine} instances, zero-GC pre-allocated
 * {@link MotionEvent.PointerProperties} / {@link MotionEvent.PointerCoords} pools, and a 500 ms
 * lease watchdog that gracefully lifts held pointers if a client stalls or dies.
 */
final class InputInjector {
    private static final int INJECT_MODE_ASYNC = 0;
    private static final int INJECT_MODE_WAIT_FOR_RESULT = 1;

    private final Object inputManager;
    private final Method injectMethod;
    private final Method setDisplayIdMethod;
    private final AndroidMotionSink motionSink;

    /** Per-display 0..9 pointer slot state machines (main and virtual displays stay isolated). */
    private final Map<Integer, MultiTouchStateMachine> machines = new HashMap<>();
    private final Thread watchdogThread;
    private volatile boolean running = true;

    InputInjector() throws Exception {
        Object mgr = null;
        try {
            Class<?> img = Class.forName("android.hardware.input.InputManagerGlobal");
            mgr = img.getMethod("getInstance").invoke(null);
        } catch (Throwable ignored) {
            Class<?> im = Class.forName("android.hardware.input.InputManager");
            mgr = im.getMethod("getInstance").invoke(null);
        }
        if (mgr == null) throw new IllegalStateException("InputManager instance unavailable");
        this.inputManager = mgr;
        this.injectMethod = mgr.getClass().getMethod("injectInputEvent", InputEvent.class, int.class);
        Method setDisplay = null;
        try {
            setDisplay = InputEvent.class.getMethod("setDisplayId", int.class);
        } catch (Throwable ignored) {
            // Pre-API 29 or hidden method absent.
        }
        this.setDisplayIdMethod = setDisplay;
        this.motionSink = new AndroidMotionSink();

        this.watchdogThread = new Thread(this::watchdogLoop, "riffet-t2-mt-watchdog");
        this.watchdogThread.setDaemon(true);
        this.watchdogThread.start();
    }

    /** Zero-GC MotionEvent sink backed by pre-allocated 10-slot property/coord pools. */
    private final class AndroidMotionSink implements MultiTouchStateMachine.EventSink {
        private final Object poolLock = new Object();
        private final MotionEvent.PointerProperties[] propPool =
            new MotionEvent.PointerProperties[MultiTouchStateMachine.MAX_SLOTS];
        private final MotionEvent.PointerCoords[] coordPool =
            new MotionEvent.PointerCoords[MultiTouchStateMachine.MAX_SLOTS];
        private final MotionEvent.PointerProperties[][] propSlices =
            new MotionEvent.PointerProperties[MultiTouchStateMachine.MAX_SLOTS + 1][];
        private final MotionEvent.PointerCoords[][] coordSlices =
            new MotionEvent.PointerCoords[MultiTouchStateMachine.MAX_SLOTS + 1][];

        AndroidMotionSink() {
            for (int i = 0; i < MultiTouchStateMachine.MAX_SLOTS; i++) {
                MotionEvent.PointerProperties p = new MotionEvent.PointerProperties();
                p.id = i;
                p.toolType = MotionEvent.TOOL_TYPE_FINGER;
                propPool[i] = p;

                MotionEvent.PointerCoords c = new MotionEvent.PointerCoords();
                c.size = 0.08f;
                c.touchMajor = 18.0f;
                c.touchMinor = 18.0f;
                coordPool[i] = c;
            }
            for (int k = 1; k <= MultiTouchStateMachine.MAX_SLOTS; k++) {
                propSlices[k] = new MotionEvent.PointerProperties[k];
                coordSlices[k] = new MotionEvent.PointerCoords[k];
                for (int i = 0; i < k; i++) {
                    propSlices[k][i] = propPool[i];
                    coordSlices[k][i] = coordPool[i];
                }
            }
        }

        @Override
        public boolean emit(
            int displayId,
            long downTime,
            long eventTime,
            int action,
            int pointerCount,
            int[] pointerIds,
            float[] xs,
            float[] ys,
            float[] pressures
        ) {
            if (pointerCount < 1 || pointerCount > MultiTouchStateMachine.MAX_SLOTS) return false;
            synchronized (poolLock) {
                MotionEvent.PointerProperties[] props = propSlices[pointerCount];
                MotionEvent.PointerCoords[] coords = coordSlices[pointerCount];
                for (int i = 0; i < pointerCount; i++) {
                    props[i].id = pointerIds[i];
                    props[i].toolType = MotionEvent.TOOL_TYPE_FINGER;
                    coords[i].x = xs[i];
                    coords[i].y = ys[i];
                    coords[i].pressure = pressures[i];
                    coords[i].size = 0.08f;
                    coords[i].touchMajor = 18.0f;
                    coords[i].touchMinor = 18.0f;
                }
                MotionEvent ev = MotionEvent.obtain(
                    downTime,
                    eventTime,
                    action,
                    pointerCount,
                    props,
                    coords,
                    0,
                    0,
                    1.0f,
                    1.0f,
                    0,
                    0,
                    InputDevice.SOURCE_TOUCHSCREEN,
                    0
                );
                try {
                    // An outside DOWN can end the app's touch stream without notifying the overlay.
                    // Ask the dispatcher whether this MOVE still has a target. An async enqueue
                    // would succeed even after the app stopped receiving every subsequent MOVE.
                    // FINISH acknowledges dispatcher acceptance of the release, not just enqueue.
                    int masked = action & MotionEvent.ACTION_MASK;
                    int mode = (displayId == 0 && masked == MotionEvent.ACTION_MOVE)
                        || masked == MotionEvent.ACTION_CANCEL || masked == MotionEvent.ACTION_POINTER_UP
                        || masked == MotionEvent.ACTION_UP
                        ? INJECT_MODE_WAIT_FOR_RESULT : INJECT_MODE_ASYNC;
                    return inject(ev, displayId, mode);
                } finally {
                    ev.recycle();
                }
            }
        }

        boolean emitSingle(int displayId, long downTime, long eventTime, int action, float x, float y) {
            float pressure = (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL)
                ? 0.0f : 1.0f;
            synchronized (poolLock) {
                MotionEvent.PointerProperties[] props = propSlices[1];
                MotionEvent.PointerCoords[] coords = coordSlices[1];
                props[0].id = 0;
                props[0].toolType = MotionEvent.TOOL_TYPE_FINGER;
                coords[0].x = x;
                coords[0].y = y;
                coords[0].pressure = pressure;
                coords[0].size = 0.08f;
                coords[0].touchMajor = 18.0f;
                coords[0].touchMinor = 18.0f;
                MotionEvent ev = MotionEvent.obtain(
                    downTime,
                    eventTime,
                    action,
                    1,
                    props,
                    coords,
                    0,
                    0,
                    1.0f,
                    1.0f,
                    0,
                    0,
                    InputDevice.SOURCE_TOUCHSCREEN,
                    0
                );
                try {
                    return inject(ev, displayId);
                } finally {
                    ev.recycle();
                }
            }
        }
    }

    private MultiTouchStateMachine machineFor(int displayId) {
        int id = Math.max(0, displayId);
        synchronized (machines) {
            MultiTouchStateMachine m = machines.get(id);
            if (m == null) {
                m = new MultiTouchStateMachine(
                    id, MultiTouchStateMachine.DEFAULT_LEASE_MS, SystemClock::uptimeMillis, motionSink
                );
                machines.put(id, m);
            }
            return m;
        }
    }

    private List<MultiTouchStateMachine> snapshotMachines() {
        synchronized (machines) {
            return new ArrayList<>(machines.values());
        }
    }

    private long computeWatchdogPollMs() {
        long minLease = MultiTouchStateMachine.DEFAULT_LEASE_MS;
        synchronized (machines) {
            for (MultiTouchStateMachine m : machines.values()) {
                long l = m.getLeaseMs();
                if (l < minLease) minLease = l;
            }
        }
        return Math.max(10L, Math.min(50L, minLease / 4L));
    }

    private void watchdogLoop() {
        while (running) {
            try {
                Thread.sleep(computeWatchdogPollMs());
            } catch (InterruptedException ignored) {
                break;
            }
            if (!running) break;
            mtCheckLease();
        }
    }

    boolean inject(InputEvent event, int displayId) {
        return inject(event, displayId, INJECT_MODE_ASYNC);
    }

    private boolean inject(InputEvent event, int displayId, int mode) {
        try {
            if (setDisplayIdMethod != null) {
                setDisplayIdMethod.invoke(event, displayId);
            }
            Object res = injectMethod.invoke(inputManager, event, mode);
            return Boolean.TRUE.equals(res);
        } catch (Throwable t) {
            return false;
        }
    }

    boolean tap(int displayId, float x, float y, long holdMs) throws InterruptedException {
        MultiTouchStateMachine sm = machineFor(displayId);
        if (!sm.beginLegacyGesture()) return false;
        try {
            return tap(sm, displayId, x, y, holdMs);
        } finally {
            sm.endLegacyGesture();
        }
    }

    private boolean tap(MultiTouchStateMachine sm, int displayId, float x, float y, long holdMs)
        throws InterruptedException {
        long clampedHold = Math.max(0L, Math.min(holdMs, 5000L));
        if (sm.getActiveCount() == 0) {
            long downTime = SystemClock.uptimeMillis();
            if (!motionSink.emitSingle(displayId, downTime, downTime, MotionEvent.ACTION_DOWN, x, y)) {
                return false;
            }
            if (clampedHold > 0L) Thread.sleep(clampedHold);
            long upTime = SystemClock.uptimeMillis();
            return motionSink.emitSingle(displayId, downTime, upTime, MotionEvent.ACTION_UP, x, y);
        }
        int freeSlot = sm.findFreeHighSlot();
        if (freeSlot < 0) return false;
        if (!sm.down(freeSlot, x, y)) return false;
        try {
            sleepWithKeepalive(sm, clampedHold);
        } finally {
            sm.up(freeSlot, x, y);
        }
        return true;
    }

    /**
     * Legacy single-finger real-time pointer lane, mapped onto {@code slot 0} of the display's
     * {@link MultiTouchStateMachine} for 100% backward compatibility.
     */
    boolean pointerDown(int displayId, float x, float y) {
        return machineFor(displayId).legacyPointer(MotionEvent.ACTION_DOWN, x, y);
    }

    boolean pointerMove(int displayId, float x, float y) {
        return machineFor(displayId).legacyPointer(MotionEvent.ACTION_MOVE, x, y);
    }

    boolean pointerUp(int displayId, float x, float y) {
        return machineFor(displayId).legacyPointer(MotionEvent.ACTION_UP, x, y);
    }

    boolean pointerCancel(int displayId, float x, float y) {
        return machineFor(displayId).legacyPointer(MotionEvent.ACTION_CANCEL, x, y);
    }

    // -------------------------------------------------------------------------
    // 10-slot concurrent multi-touch API (mt_input lane)
    // -------------------------------------------------------------------------

    boolean mtDown(int displayId, int slot, float x, float y) {
        return machineFor(displayId).down(slot, x, y);
    }

    boolean mtMove(int displayId, int slot, float x, float y) {
        return machineFor(displayId).move(slot, x, y);
    }

    boolean mtUp(int displayId, int slot) {
        return machineFor(displayId).up(slot);
    }

    boolean mtUp(int displayId, int slot, float x, float y) {
        return machineFor(displayId).up(slot, x, y);
    }

    boolean mtBatch(int displayId, List<MultiTouchStateMachine.BatchOp> ops) {
        return machineFor(displayId).batch(ops);
    }

    boolean mtReleaseAll(int displayId, boolean cancel) {
        return machineFor(displayId).releaseAll(cancel);
    }

    void mtReleaseAllDisplays(boolean cancel) {
        for (MultiTouchStateMachine sm : snapshotMachines()) {
            sm.releaseAll(cancel);
        }
    }

    boolean mtCheckLease() {
        boolean anyReleased = false;
        for (MultiTouchStateMachine sm : snapshotMachines()) {
            if (sm.checkLeaseOnce()) {
                anyReleased = true;
            }
        }
        return anyReleased;
    }

    boolean mtCheckLease(int displayId) {
        return machineFor(displayId).checkLeaseOnce();
    }

    Map<String, Object> mtStats(int displayId) {
        return machineFor(displayId).statsMap();
    }

    /**
     * Claim the display before acknowledging. Only this socket may finish its own gesture.
     */
    void serveMtSocket(
        Socket s,
        BufferedReader in,
        String target,
        int displayId,
        long leaseMs,
        int coordScale,
        int initW,
        int initH,
        int initRot,
        BooleanSupplier isRunning,
        Supplier<int[]> liveSize
    ) {
        MultiTouchStateMachine machine = machineFor(displayId);
        try (BufferedWriter out = new BufferedWriter(
                 new OutputStreamWriter(s.getOutputStream(), StandardCharsets.UTF_8))) {
            if (!machine.beginInput(s, leaseMs)) {
                out.write("{\"ok\":false,\"code\":\"DEVICE_BUSY\",\"message\":\"Display input is busy\"}\n");
                out.flush();
                return;
            }
            Map<String, Object> ack = new LinkedHashMap<>();
            ack.put("ok", true);
            ack.put("role", "mt_input");
            ack.put("finishAckV1", true);
            ack.put("target", target);
            ack.put("displayId", displayId);
            ack.put("width", initW);
            ack.put("height", initH);
            ack.put("displayWidth", initW);
            ack.put("displayHeight", initH);
            ack.put("rotation", initRot);
            ack.put("leaseMs", machine.getLeaseMs());
            ack.put("maxSlots", MultiTouchStateMachine.MAX_SLOTS);
            ack.put("coordScale", coordScale);
            out.write(MiniJson.stringify(ack));
            out.write('\n');
            out.flush();

            String line;
            while (isRunning.getAsBoolean() && (line = in.readLine()) != null) {
                int[] dims = liveSize.get();
                String reply = machine.inputLine(s, line, dims[0], dims[1], coordScale);
                if (reply != null) {
                    out.write(reply);
                    out.write('\n');
                    out.flush();
                    if ("BYE".equals(reply) || reply.startsWith("RELEASED ") ||
                        "ERR RELEASE_FAILED".equals(reply) || "ERR NOT_OWNER".equals(reply)) break;
                }
            }
        } catch (Throwable ignored) {
            // Multi-touch peer disconnected.
        } finally {
            machine.endInput(s, true);
        }
    }

    boolean drag(int displayId, float[] xs, float[] ys, long durationMs) throws InterruptedException {
        MultiTouchStateMachine sm = machineFor(displayId);
        if (!sm.beginLegacyGesture()) return false;
        try {
            return drag(sm, displayId, xs, ys, durationMs);
        } finally {
            sm.endLegacyGesture();
        }
    }

    private boolean drag(MultiTouchStateMachine sm, int displayId, float[] xs, float[] ys, long durationMs)
        throws InterruptedException {
        int n = Math.min(xs.length, ys.length);
        if (n < 2) return false;
        int steps = Math.max(n - 1, 1);
        long stepDelay = Math.max(8L, Math.min(durationMs, 5000L) / steps);

        if (sm.getActiveCount() == 0) {
            long downTime = SystemClock.uptimeMillis();
            if (!motionSink.emitSingle(displayId, downTime, downTime, MotionEvent.ACTION_DOWN, xs[0], ys[0])) {
                return false;
            }
            for (int i = 1; i < n; i++) {
                Thread.sleep(stepDelay);
                long now = SystemClock.uptimeMillis();
                motionSink.emitSingle(displayId, downTime, now, MotionEvent.ACTION_MOVE, xs[i], ys[i]);
            }
            long upTime = SystemClock.uptimeMillis();
            return motionSink.emitSingle(
                displayId, downTime, upTime, MotionEvent.ACTION_UP, xs[n - 1], ys[n - 1]
            );
        }

        int freeSlot = sm.findFreeHighSlot();
        if (freeSlot < 0) return false;
        if (!sm.down(freeSlot, xs[0], ys[0])) return false;
        try {
            for (int i = 1; i < n; i++) {
                sleepWithKeepalive(sm, stepDelay);
                sm.move(freeSlot, xs[i], ys[i]);
            }
        } finally {
            sm.up(freeSlot, xs[n - 1], ys[n - 1]);
        }
        return true;
    }

    private static void sleepWithKeepalive(MultiTouchStateMachine sm, long totalMs)
        throws InterruptedException {
        long remaining = totalMs;
        while (remaining > 0L) {
            long slice = Math.min(remaining, 80L);
            Thread.sleep(slice);
            sm.touchActivity();
            remaining -= slice;
        }
    }

    boolean key(int displayId, int keyCode) throws InterruptedException {
        long now = SystemClock.uptimeMillis();
        KeyEvent down = new KeyEvent(now, now, KeyEvent.ACTION_DOWN, keyCode, 0, 0,
            KeyCharacterMap.VIRTUAL_KEYBOARD, 0, 0, InputDevice.SOURCE_KEYBOARD);
        boolean ok1 = inject(down, displayId);
        Thread.sleep(25L);
        long upNow = SystemClock.uptimeMillis();
        KeyEvent up = new KeyEvent(now, upNow, KeyEvent.ACTION_UP, keyCode, 0, 0,
            KeyCharacterMap.VIRTUAL_KEYBOARD, 0, 0, InputDevice.SOURCE_KEYBOARD);
        boolean ok2 = inject(up, displayId);
        return ok1 && ok2;
    }

    /**
     * Injects ASCII text as key events targeted at {@code displayId}. Every character is mapped
     * before any event is sent, so an unmappable character (e.g. CJK) fails cleanly with
     * {@code false} without leaving a partial string in the focused field.
     */
    boolean text(int displayId, String text) {
        if (text == null || text.isEmpty()) return false;
        KeyCharacterMap kcm = KeyCharacterMap.load(KeyCharacterMap.VIRTUAL_KEYBOARD);
        char[] chars = text.toCharArray();
        KeyEvent[][] perChar = new KeyEvent[chars.length][];
        int total = 0;
        for (int i = 0; i < chars.length; i++) {
            KeyEvent[] events = kcm.getEvents(new char[] { chars[i] });
            if (events == null || events.length == 0) return false;
            perChar[i] = events;
            total += events.length;
        }
        if (total == 0) return false;
        for (KeyEvent[] events : perChar) {
            for (KeyEvent event : events) {
                if (!inject(event, displayId)) return false;
            }
        }
        return true;
    }

    /** True when the whole string is printable ASCII (0x20..0x7E). */
    static boolean isAsciiPrintable(String text) {
        if (text == null || text.isEmpty()) return false;
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            if (c < 0x20 || c > 0x7E) return false;
        }
        return true;
    }

    void close() {
        running = false;
        watchdogThread.interrupt();
        mtReleaseAllDisplays(true);
    }
}
