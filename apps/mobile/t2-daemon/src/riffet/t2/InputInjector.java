package riffet.t2;

import android.os.SystemClock;
import android.view.InputDevice;
import android.view.InputEvent;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;
import android.view.MotionEvent;

import java.lang.reflect.Method;
import java.util.HashMap;
import java.util.Map;

/**
 * Injects touch and key events directly to a target `displayId` via shell UID 2000's
 * `InputManagerGlobal` / `InputManager.injectInputEvent` without disturbing the main display.
 */
final class InputInjector {
    private static final int INJECT_MODE_ASYNC = 0;

    private final Object inputManager;
    private final Method injectMethod;
    private final Method setDisplayIdMethod;
    /** Active gesture's DOWN time per display, so a drag's MOVE/UP share one MotionEvent timeline. */
    private final Map<Integer, Long> pointerDownTime = new HashMap<>();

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
        this.setDisplayIdMethod = InputEvent.class.getMethod("setDisplayId", int.class);
    }

    boolean inject(InputEvent event, int displayId) {
        try {
            setDisplayIdMethod.invoke(event, displayId);
            Object res = injectMethod.invoke(inputManager, event, INJECT_MODE_ASYNC);
            return Boolean.TRUE.equals(res);
        } catch (Throwable t) {
            return false;
        }
    }

    boolean tap(int displayId, float x, float y, long holdMs) throws InterruptedException {
        long downTime = SystemClock.uptimeMillis();
        MotionEvent down = obtainTouch(downTime, downTime, MotionEvent.ACTION_DOWN, x, y);
        boolean ok1 = inject(down, displayId);
        down.recycle();
        if (!ok1) return false;
        if (holdMs > 0) Thread.sleep(Math.min(holdMs, 5000L));
        long upTime = SystemClock.uptimeMillis();
        MotionEvent up = obtainTouch(downTime, upTime, MotionEvent.ACTION_UP, x, y);
        boolean ok2 = inject(up, displayId);
        up.recycle();
        return ok2;
    }

    /**
     * Real-time pointer lane. All four phases are synchronized on this injector and share the
     * DOWN timestamp recorded for the display, so a browser-driven drag is one continuous gesture
     * with no per-event sleep. Coordinates are already in physical pixels.
     */
    synchronized boolean pointerDown(int displayId, float x, float y) {
        long downTime = SystemClock.uptimeMillis();
        pointerDownTime.put(displayId, downTime);
        MotionEvent down = obtainTouch(downTime, downTime, MotionEvent.ACTION_DOWN, x, y);
        boolean ok = inject(down, displayId);
        down.recycle();
        return ok;
    }

    synchronized boolean pointerMove(int displayId, float x, float y) {
        long downTime = currentDownTime(displayId);
        long now = SystemClock.uptimeMillis();
        MotionEvent move = obtainTouch(downTime, now, MotionEvent.ACTION_MOVE, x, y);
        boolean ok = inject(move, displayId);
        move.recycle();
        return ok;
    }

    synchronized boolean pointerUp(int displayId, float x, float y) {
        long downTime = currentDownTime(displayId);
        long now = SystemClock.uptimeMillis();
        MotionEvent up = obtainTouch(downTime, now, MotionEvent.ACTION_UP, x, y);
        boolean ok = inject(up, displayId);
        up.recycle();
        pointerDownTime.remove(displayId);
        return ok;
    }

    synchronized boolean pointerCancel(int displayId, float x, float y) {
        long downTime = currentDownTime(displayId);
        long now = SystemClock.uptimeMillis();
        MotionEvent cancel = obtainTouch(downTime, now, MotionEvent.ACTION_CANCEL, x, y);
        boolean ok = inject(cancel, displayId);
        cancel.recycle();
        pointerDownTime.remove(displayId);
        return ok;
    }

    private long currentDownTime(int displayId) {
        Long t = pointerDownTime.get(displayId);
        // A MOVE/UP without a preceding DOWN on this lane (reconnect / lost event) still gets a
        // valid monotonic timeline rather than a zero downTime.
        return t != null ? t : SystemClock.uptimeMillis();
    }

    boolean drag(int displayId, float[] xs, float[] ys, long durationMs) throws InterruptedException {
        int n = Math.min(xs.length, ys.length);
        if (n < 2) return false;
        long downTime = SystemClock.uptimeMillis();
        MotionEvent down = obtainTouch(downTime, downTime, MotionEvent.ACTION_DOWN, xs[0], ys[0]);
        boolean ok = inject(down, displayId);
        down.recycle();
        if (!ok) return false;

        int steps = Math.max(n - 1, 1);
        long stepDelay = Math.max(8L, Math.min(durationMs, 5000L) / steps);
        for (int i = 1; i < n; i++) {
            Thread.sleep(stepDelay);
            long now = SystemClock.uptimeMillis();
            MotionEvent move = obtainTouch(downTime, now, MotionEvent.ACTION_MOVE, xs[i], ys[i]);
            inject(move, displayId);
            move.recycle();
        }
        long upTime = SystemClock.uptimeMillis();
        MotionEvent up = obtainTouch(downTime, upTime, MotionEvent.ACTION_UP, xs[n - 1], ys[n - 1]);
        boolean okUp = inject(up, displayId);
        up.recycle();
        return okUp;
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

    /** True when the whole string is printable ASCII (0x20..0x7E) plus tabs/newlines? Keep strict. */
    static boolean isAsciiPrintable(String text) {
        if (text == null || text.isEmpty()) return false;
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            if (c < 0x20 || c > 0x7E) return false;
        }
        return true;
    }

    private static MotionEvent obtainTouch(long downTime, long eventTime, int action, float x, float y) {
        MotionEvent.PointerProperties[] props = new MotionEvent.PointerProperties[] { new MotionEvent.PointerProperties() };
        props[0].id = 0;
        props[0].toolType = MotionEvent.TOOL_TYPE_FINGER;
        MotionEvent.PointerCoords[] coords = new MotionEvent.PointerCoords[] { new MotionEvent.PointerCoords() };
        coords[0].x = x;
        coords[0].y = y;
        coords[0].pressure = (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL)
            ? 0.0f : 1.0f;
        coords[0].size = 1.0f;
        return MotionEvent.obtain(
            downTime, eventTime, action, 1, props, coords,
            0, 0, 1.0f, 1.0f, 0, 0, InputDevice.SOURCE_TOUCHSCREEN, 0
        );
    }
}
