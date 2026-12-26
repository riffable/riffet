package riffet.t2;

import android.content.Context;
import android.os.Looper;
import android.view.Display;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.OutputStreamWriter;
import java.lang.reflect.Method;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Riffet R4/T2 shell-privilege background VirtualDisplay daemon (Apache-2.0).
 *
 * Launched via:
 *   CLASSPATH=/data/local/tmp/riffet-t2.dex app_process / riffet.t2.T2Daemon --token <hex> [--width 1080 --height 2340 --dpi 420]
 *
 * Binds `127.0.0.1:0`, prints `RIFFET_T2_READY <json>` on stdout, requires first-line `auth`
 * handshake matching `--token`, and serves NDJSON commands (`ping`, `launch`, `capture`, `tap`,
 * `drag`, `key`, `text`, `rotate`, `action`, `shutdown`). Every op accepts optional
 * `target: "virtual"` (the hidden display, default) or `"main"` (foreground displayId 0).
 */
public final class T2Daemon {
    /** Hardware/global keys that must reach display 0 even when the caller targets the virtual screen. */
    private static final int KEYCODE_POWER = 26;
    private static final int KEYCODE_VOLUME_UP = 24;
    private static final int KEYCODE_VOLUME_DOWN = 25;
    private static final int KEYCODE_VOLUME_MUTE = 164;
    private static final int KEYCODE_WAKEUP = 224;
    private static final int KEYCODE_PASTE = 279;

    private final String token;
    private final Context context;
    private final VirtualScreen screen;
    private final InputInjector input;
    private final long startedAtMs = System.currentTimeMillis();
    private volatile boolean running = true;
    private ServerSocket serverSocket;

    /** Monotonic VS2 streamId; incremented for every encoder start and masked to u16. */
    private final AtomicInteger streamIdSeq = new AtomicInteger(0);
    /** Single active media push stream; a new media socket replaces and closes the old one. */
    private volatile MediaSession activeMedia;
    private final Object mediaLock = new Object();
    /** Single active RFR1 rawframe push stream; coexists independently with VS2 H.264 media. */
    private volatile RawFrameSession activeRawFrame;
    private volatile Socket activeRawFrameSocket;
    private final Object rawFrameLock = new Object();
    private final AtomicBoolean cleanedUp = new AtomicBoolean(false);

    /** Lazily created on the first main-target op; its mirror itself is lazy until capture. */
    private volatile MainScreen mainScreen;
    private final Object mainLock = new Object();

    private T2Daemon(String token, Context context, VirtualScreen screen, InputInjector input) {
        this.token = token;
        this.context = context;
        this.screen = screen;
        this.input = input;
    }

    private MainScreen mainScreen() {
        MainScreen existing = mainScreen;
        if (existing != null) return existing;
        synchronized (mainLock) {
            if (mainScreen == null) mainScreen = new MainScreen(context);
            return mainScreen;
        }
    }

    public static void main(String[] args) throws Exception {
        String token = null;
        int width = 1080;
        int height = 2340;
        int dpi = 420;
        for (int i = 0; i < args.length; i++) {
            switch (args[i]) {
                case "--token": if (i + 1 < args.length) token = args[++i]; break;
                case "--width": if (i + 1 < args.length) width = Integer.parseInt(args[++i]); break;
                case "--height": if (i + 1 < args.length) height = Integer.parseInt(args[++i]); break;
                case "--dpi": if (i + 1 < args.length) dpi = Integer.parseInt(args[++i]); break;
                default: break;
            }
        }
        if (token == null || token.length() < 16) {
            System.err.println("ERROR: --token (>=16 chars) is required");
            System.exit(2);
        }

        try {
            if (Looper.getMainLooper() == null) {
                Looper.prepareMainLooper();
            }
            Context sysCtx = new ShellContext();
            VirtualScreen screen = new VirtualScreen(
                sysCtx,
                Math.max(360, Math.min(width, 2160)),
                Math.max(360, Math.min(height, 3840)),
                Math.max(120, Math.min(dpi, 640))
            );
            InputInjector input = new InputInjector();
            T2Daemon daemon = new T2Daemon(token, sysCtx, screen, input);
            daemon.serve();
        } catch (Throwable t) {
            System.err.println("T2_FATAL: " + t.getClass().getName() + ": " + t.getMessage());
            t.printStackTrace(System.err);
            System.exit(1);
        }
    }

    private void serve() throws Exception {
        serverSocket = new ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"));
        int port = serverSocket.getLocalPort();

        // Probe input injection readiness (no-op key probe or touch check).
        boolean inputReady = true;
        try {
            input.tap(screen.displayId, -10f, -10f, 1L);
        } catch (Throwable ignored) {
            inputReady = false;
        }

        MainScreen ms = mainScreen();
        ms.registerDisplayListener(this::onMainDisplayChanged);

        Map<String, Object> ready = new LinkedHashMap<>();
        ready.put("port", port);
        ready.put("displayId", screen.displayId);
        ready.put("width", screen.width);
        ready.put("height", screen.height);
        ready.put("dpi", screen.dpi);
        ready.put("trusted", screen.trusted);
        ready.put("ownFocus", screen.ownFocus);
        ready.put("frameReady", screen.hasFrame());
        ready.put("inputReady", inputReady);
        ready.put("vstreamV2", true);
        ready.put("rfr1V1", true);
        ready.put("mtInputV1", true);
        ready.put("rotation", ms.rotation());
        System.out.println("RIFFET_T2_READY " + MiniJson.stringify(ready));
        System.out.flush();

        Runtime.getRuntime().addShutdownHook(new Thread(this::cleanup));

        while (running) {
            Socket client;
            try {
                client = serverSocket.accept();
            } catch (Throwable ignored) {
                break;
            }
            // Control / media / input roles run on independent threads so a long-lived binary
            // media push never blocks the NDJSON control session or the real-time input lane.
            Thread conn = new Thread(() -> handleConnection(client), "riffet-t2-conn");
            conn.setDaemon(true);
            conn.start();
        }
        cleanup();
    }

    /** Reads the mandatory first JSON line, verifies the token and routes by {@code op}. */
    private void handleConnection(Socket client) {
        try {
            try { client.setTcpNoDelay(true); } catch (Throwable ignored) {}
            try (Socket s = client;
                 BufferedReader in = new BufferedReader(
                     new InputStreamReader(s.getInputStream(), StandardCharsets.UTF_8))) {
                String firstLine = in.readLine();
                if (firstLine == null) return;
                Map<String, Object> first;
                try {
                    first = MiniJson.parseObject(firstLine);
                } catch (Throwable parseErr) {
                    // Preserve the legacy control handshake retry behavior for a malformed first line.
                    handleControl(s, in, firstLine);
                    return;
                }
                String op = MiniJson.str(first, "op");
                String providedToken = MiniJson.str(first, "token");
                boolean tokenOk = constantTimeEquals(token, providedToken);

                if ("media".equals(op)) {
                    if (!tokenOk) {
                        writeUnauthorized(s);
                        return;
                    }
                    handleMedia(s, in, first);
                } else if ("input".equals(op)) {
                    if (!tokenOk) {
                        writeUnauthorized(s);
                        return;
                    }
                    handleInput(s, in);
                } else if ("rawframe".equals(op)) {
                    if (!tokenOk) {
                        writeUnauthorized(s);
                        return;
                    }
                    handleRawFrame(s, in, first);
                } else if ("mt_input".equals(op)) {
                    if (!tokenOk) {
                        writeUnauthorized(s);
                        return;
                    }
                    handleMtInput(s, in, first);
                } else {
                    // auth and every legacy op keep the original first-line auth contract.
                    handleControl(s, in, firstLine);
                }
            }
        } catch (Throwable ignored) {
            // Client disconnected; keep virtual display alive until shutdown.
        }
    }

    private static void writeUnauthorized(Socket s) {
        String line = "{\"ok\":false,\"code\":\"UNAUTHORIZED\","
            + "\"message\":\"Invalid T2 daemon token\"}\n";
        try {
            OutputStream os = s.getOutputStream();
            os.write(line.getBytes(StandardCharsets.UTF_8));
            os.flush();
        } catch (Throwable ignored) {}
    }

    /**
     * Legacy NDJSON control session. The first line has already been read by
     * {@link #handleConnection}; it is replayed here so the original auth/retry contract is intact.
     */
    private void handleControl(Socket s, BufferedReader in, String firstLine) {
        try (BufferedWriter out = new BufferedWriter(
                 new OutputStreamWriter(s.getOutputStream(), StandardCharsets.UTF_8))) {
            boolean authed = false;
            boolean first = true;
            while (running) {
                String line;
                if (first) {
                    line = firstLine;
                    first = false;
                } else {
                    try {
                        line = in.readLine();
                    } catch (Throwable ignored) {
                        break;
                    }
                }
                if (line == null) break;
                if (line.trim().isEmpty()) continue;
                Map<String, Object> req;
                try {
                    req = MiniJson.parseObject(line);
                } catch (Throwable err) {
                    writeJson(out, errorResp(0, "INVALID_JSON", err.getMessage()));
                    continue;
                }
                long id = MiniJson.longVal(req, "id", 0L);
                String op = MiniJson.str(req, "op");
                if (!authed) {
                    if (!"auth".equals(op) || !constantTimeEquals(token, MiniJson.str(req, "token"))) {
                        writeJson(out, errorResp(id, "UNAUTHORIZED", "Invalid T2 daemon token"));
                        return;
                    }
                    authed = true;
                    Map<String, Object> ok = new LinkedHashMap<>();
                    ok.put("id", id);
                    ok.put("ok", true);
                    ok.put("displayId", screen.displayId);
                    writeJson(out, ok);
                    continue;
                }
                Map<String, Object> resp = dispatch(id, op, req);
                writeJson(out, resp);
                if ("shutdown".equals(op)) {
                    running = false;
                    try { serverSocket.close(); } catch (Throwable ignored) {}
                    return;
                }
            }
        } catch (Throwable ignored) {
            // Client disconnected; keep virtual display alive until shutdown.
        }
    }

    private void handleMedia(Socket s, BufferedReader in, Map<String, Object> first) {
        String targetRaw = MiniJson.str(first, "target");
        String target = "main".equals(targetRaw) ? "main" : "virtual";
        int maxEdge = MiniJson.intVal(first, "maxEdge", 720);
        int fps = MiniJson.intVal(first, "fps", 30);
        int bitrate = MiniJson.intVal(first, "bitrate", 1_500_000);
        MainScreen main = "main".equals(target) ? mainScreen() : null;
        int streamId = streamIdSeq.incrementAndGet() & 0xFFFF;

        MediaSession session = new MediaSession(s, screen, main, streamId, target,
            maxEdge, fps, bitrate);

        // Atomically claim the single-slot reference. Two concurrent media connections serialize
        // here so exactly one winner remains; the loser is closed before the winner starts.
        MediaSession previous;
        synchronized (mediaLock) {
            previous = activeMedia;
            activeMedia = session;
        }
        if (previous != null) previous.close();
        try {
            session.run(in);
        } finally {
            synchronized (mediaLock) {
                if (activeMedia == session) activeMedia = null;
            }
            session.close();
        }
    }

    /** Ultra-low-latency NDJSON input lane; pointer moves without an id are fire-and-forget. */
    private void handleInput(Socket s, BufferedReader in) {
        try (BufferedWriter out = new BufferedWriter(
                 new OutputStreamWriter(s.getOutputStream(), StandardCharsets.UTF_8))) {
            Map<String, Object> ready = new LinkedHashMap<>();
            ready.put("ok", true);
            ready.put("role", "input");
            writeJson(out, ready);

            String line;
            while (running && (line = in.readLine()) != null) {
                if (line.trim().isEmpty()) continue;
                Map<String, Object> req;
                try {
                    req = MiniJson.parseObject(line);
                } catch (Throwable ignored) {
                    continue;
                }
                boolean hasId = req.containsKey("id");
                long id = MiniJson.longVal(req, "id", 0L);
                String op = MiniJson.str(req, "op");
                Map<String, Object> resp = "pointer".equals(op)
                    ? handlePointer(id, req)
                    : dispatch(id, op, req);
                if (hasId) writeJson(out, resp);
            }
        } catch (Throwable ignored) {
            // Input peer gone; nothing to tear down beyond the socket.
        }
    }

    private Map<String, Object> handlePointer(long id, Map<String, Object> req) {
        try {
            String targetRaw = MiniJson.str(req, "target");
            if (targetRaw != null && !targetRaw.isEmpty()
                && !"main".equals(targetRaw) && !"virtual".equals(targetRaw)) {
                return errorResp(id, "INVALID_ARGUMENT", "target must be 'main' or 'virtual'");
            }
            final boolean main = "main".equals(targetRaw);
            String phase = MiniJson.str(req, "phase");
            int nx = MiniJson.intVal(req, "x", 500);
            int ny = MiniJson.intVal(req, "y", 500);

            int[] span;
            int displayId;
            if (main) {
                span = mainScreen().size();
                displayId = Display.DEFAULT_DISPLAY;
            } else {
                span = new int[] { screen.width, screen.height };
                displayId = screen.displayId;
            }
            float px = normToPx(nx, span[0]);
            float py = normToPx(ny, span[1]);

            boolean ok;
            switch (phase == null ? "" : phase) {
                case "down":
                    ok = input.pointerDown(displayId, px, py);
                    break;
                case "move":
                    ok = input.pointerMove(displayId, px, py);
                    break;
                case "up":
                    ok = input.pointerUp(displayId, px, py);
                    break;
                case "cancel":
                    ok = input.pointerCancel(displayId, px, py);
                    break;
                default:
                    return errorResp(id, "INVALID_ARGUMENT",
                        "phase must be down/move/up/cancel");
            }
            return ok ? okResp(id) : errorResp(id, "INJECT_FAILED", "pointer injection failed");
        } catch (Throwable t) {
            return errorResp(id, "INJECT_FAILED",
                t.getMessage() != null ? t.getMessage() : "pointer injection failed");
        }
    }

    private void onMainDisplayChanged(int width, int height, int rotation, boolean rotated) {
        RawFrameSession cur = activeRawFrame;
        if (cur != null && "main".equals(cur.getConfig().target)) {
            cur.updateDisplayGeometry(width, height, rotation);
        }
        if (rotated) {
            input.mtReleaseAll(Display.DEFAULT_DISPLAY, false);
        }
    }

    /** Dedicated RFR1 raw frame push lane; coexists independently with VS2 H.264 media. */
    private void handleRawFrame(Socket s, BufferedReader in, Map<String, Object> first) {
        String targetRaw = MiniJson.str(first, "target");
        if (targetRaw != null && !targetRaw.isEmpty()
            && !"main".equals(targetRaw) && !"virtual".equals(targetRaw)) {
            writeJsonBytes(s, errorResp(0L, "INVALID_ARGUMENT", "target must be 'main' or 'virtual'"));
            return;
        }
        boolean main = "main".equals(targetRaw);
        String target = main ? "main" : "virtual";
        int width = MiniJson.intVal(first, "width", RawFrameSession.DEFAULT_WIDTH);
        int height = MiniJson.intVal(first, "height", RawFrameSession.DEFAULT_HEIGHT);
        int fps = MiniJson.intVal(first, "fps", RawFrameSession.DEFAULT_FPS);
        String fmtStr = MiniJson.str(first, "fmt");
        if (fmtStr == null) fmtStr = MiniJson.str(first, "format");
        int pixelFormat = Rfr1Frame.parsePixelFormat(fmtStr);
        int quality = MiniJson.intVal(first, "quality", RawFrameSession.DEFAULT_JPEG_QUALITY);

        MainScreen ms = mainScreen();
        int displayId;
        int srcW;
        int srcH;
        int srcDpi;
        int rotation;
        if (main) {
            ms.refreshGeometryNow();
            displayId = Display.DEFAULT_DISPLAY;
            srcW = ms.width();
            srcH = ms.height();
            srcDpi = ms.dpi();
            rotation = ms.rotation();
        } else {
            displayId = screen.displayId;
            srcW = screen.width;
            srcH = screen.height;
            srcDpi = screen.dpi;
            rotation = srcW > srcH ? 1 : 0;
        }

        RawFrameSession.StreamConfig cfg = new RawFrameSession.StreamConfig(
            target, width, height, fps, pixelFormat, displayId, quality
        );
        RawFrameSession session = new RawFrameSession(
            ms.displayManager(), cfg, srcW, srcH, srcDpi, rotation
        );

        RawFrameSession prev;
        Socket prevSock;
        synchronized (rawFrameLock) {
            prev = activeRawFrame;
            prevSock = activeRawFrameSocket;
            activeRawFrame = session;
            activeRawFrameSocket = s;
        }
        if (prev != null) prev.close();
        if (prevSock != null && prevSock != s) {
            try { prevSock.close(); } catch (Throwable ignored) {}
        }

        try {
            session.run(s, in);
        } finally {
            synchronized (rawFrameLock) {
                if (activeRawFrame == session) {
                    activeRawFrame = null;
                    activeRawFrameSocket = null;
                }
            }
            session.close();
        }
    }

    /** 10-slot concurrent multi-touch lane (compact text + NDJSON); always releases slots on EOF. */
    private void handleMtInput(Socket s, BufferedReader in, Map<String, Object> first) {
        String targetRaw = MiniJson.str(first, "target");
        if (targetRaw != null && !targetRaw.isEmpty()
            && !"main".equals(targetRaw) && !"virtual".equals(targetRaw)) {
            writeJsonBytes(s, errorResp(0L, "INVALID_ARGUMENT", "target must be 'main' or 'virtual'"));
            return;
        }
        final boolean main = "main".equals(targetRaw);
        final String target = main ? "main" : "virtual";
        final int displayId = main ? Display.DEFAULT_DISPLAY : screen.displayId;
        long leaseMs = MiniJson.longVal(first, "leaseMs", MultiTouchStateMachine.DEFAULT_LEASE_MS);
        int coordScale = MiniJson.intVal(first, "coordScale", 0);

        int initW;
        int initH;
        int initRot;
        if (main) {
            MainScreen ms = mainScreen();
            ms.refreshGeometryNow();
            initW = ms.width();
            initH = ms.height();
            initRot = ms.rotation();
        } else {
            initW = screen.width;
            initH = screen.height;
            initRot = initW > initH ? 1 : 0;
        }

        input.serveMtSocket(
            s, in, target, displayId, leaseMs, coordScale, initW, initH, initRot,
            () -> running,
            () -> main ? new int[] { mainScreen().width(), mainScreen().height() }
                       : new int[] { screen.width, screen.height }
        );
    }

    private static void writeJsonBytes(Socket s, Map<String, Object> obj) {
        try {
            OutputStream os = s.getOutputStream();
            os.write((MiniJson.stringify(obj) + "\n").getBytes(StandardCharsets.UTF_8));
            os.flush();
        } catch (Throwable ignored) {}
    }

    /** Stops the active media stream (used by virtual-screen rotate / shutdown). */
    private void stopActiveMedia() {
        MediaSession current;
        synchronized (mediaLock) {
            current = activeMedia;
        }
        if (current != null) current.close();
    }

    private void stopMediaForTarget(String target) {
        MediaSession current;
        synchronized (mediaLock) {
            current = activeMedia;
        }
        if (current != null && target.equals(current.getTarget())) current.close();
    }

    @SuppressWarnings("unchecked")
    private Map<String, Object> dispatch(long id, String op, Map<String, Object> req) {
        if (op == null) return errorResp(id, "INVALID_ARGUMENT", "op is required");
        String targetRaw = MiniJson.str(req, "target");
        if (targetRaw != null && !targetRaw.isEmpty()
            && !"main".equals(targetRaw) && !"virtual".equals(targetRaw)) {
            return errorResp(id, "INVALID_ARGUMENT", "target must be 'main' or 'virtual'");
        }
        final boolean main = "main".equals(targetRaw);
        try {
            switch (op) {
                case "ping": {
                    Map<String, Object> r = new LinkedHashMap<>();
                    r.put("id", id);
                    r.put("ok", true);
                    r.put("displayId", screen.displayId);
                    r.put("width", screen.width);
                    r.put("height", screen.height);
                    r.put("dpi", screen.dpi);
                    r.put("trusted", screen.trusted);
                    r.put("ownFocus", screen.ownFocus);
                    r.put("uptimeMs", System.currentTimeMillis() - startedAtMs);
                    if (main) {
                        MainScreen ms = mainScreen();
                        ms.refreshGeometryNow();
                        r.put("displayWidth", ms.width());
                        r.put("displayHeight", ms.height());
                        r.put("rotation", ms.rotation());
                    } else {
                        r.put("displayWidth", screen.width);
                        r.put("displayHeight", screen.height);
                        r.put("rotation", screen.width > screen.height ? 1 : 0);
                    }
                    return r;
                }
                case "launch": {
                    String pkg = MiniJson.str(req, "packageName");
                    String comp = MiniJson.str(req, "component");
                    if ((pkg == null || pkg.isEmpty()) && (comp == null || comp.isEmpty())) {
                        return errorResp(id, "INVALID_ARGUMENT", "packageName or component is required");
                    }
                    return launchApp(id, main, pkg, comp);
                }
                case "capture": {
                    int maxEdge = MiniJson.intVal(req, "maxEdge", 1024);
                    int quality = MiniJson.intVal(req, "quality", 80);
                    boolean includeLuma = MiniJson.boolVal(req, "includeLuma", false);
                    long sinceTimestampMs = MiniJson.longVal(req, "sinceTimestampMs", 0L);
                    Map<String, Object> r = main
                        ? mainScreen().capture(maxEdge, quality, includeLuma, sinceTimestampMs)
                        : screen.capture(maxEdge, quality, includeLuma, sinceTimestampMs);
                    r.put("id", id);
                    return r;
                }
                case "pointer": {
                    // Also reachable on the NDJSON control session; the dedicated input lane is
                    // the low-latency path and calls the same handler directly.
                    return handlePointer(id, req);
                }
                case "tap": {
                    int[] span = main ? mainScreen().size() : new int[] { screen.width, screen.height };
                    int displayId = main ? Display.DEFAULT_DISPLAY : screen.displayId;
                    float x = normToPx(MiniJson.intVal(req, "x", 500), span[0]);
                    float y = normToPx(MiniJson.intVal(req, "y", 500), span[1]);
                    long holdMs = Math.max(10L, Math.min(MiniJson.longVal(req, "holdMs", 50L), 5000L));
                    boolean ok = input.tap(displayId, x, y, holdMs);
                    return ok ? okResp(id) : errorResp(id, "INJECT_FAILED", "tap injection failed");
                }
                case "drag": {
                    Object rawPts = req.get("points");
                    if (!(rawPts instanceof List)) return errorResp(id, "INVALID_ARGUMENT", "points array is required");
                    List<Object> list = (List<Object>) rawPts;
                    if (list.size() < 2 || list.size() > 64) {
                        return errorResp(id, "INVALID_ARGUMENT", "points must contain 2..64 items");
                    }
                    int[] span = main ? mainScreen().size() : new int[] { screen.width, screen.height };
                    int displayId = main ? Display.DEFAULT_DISPLAY : screen.displayId;
                    float[] xs = new float[list.size()];
                    float[] ys = new float[list.size()];
                    for (int i = 0; i < list.size(); i++) {
                        if (!(list.get(i) instanceof Map)) return errorResp(id, "INVALID_ARGUMENT", "point must be object");
                        Map<String, Object> p = (Map<String, Object>) list.get(i);
                        xs[i] = normToPx(MiniJson.intVal(p, "x", 0), span[0]);
                        ys[i] = normToPx(MiniJson.intVal(p, "y", 0), span[1]);
                    }
                    long durationMs = Math.max(40L, Math.min(MiniJson.longVal(req, "durationMs", 350L), 5000L));
                    boolean ok = input.drag(displayId, xs, ys, durationMs);
                    return ok ? okResp(id) : errorResp(id, "INJECT_FAILED", "drag injection failed");
                }
                case "key": {
                    int keyCode = MiniJson.intVal(req, "keyCode", -1);
                    if (keyCode <= 0) return errorResp(id, "INVALID_ARGUMENT", "keyCode > 0 is required");
                    // Global hardware keys belong to the default display regardless of target.
                    int displayId = (main || isGlobalKey(keyCode)) ? Display.DEFAULT_DISPLAY : screen.displayId;
                    boolean ok = input.key(displayId, keyCode);
                    if (!ok && displayId == Display.DEFAULT_DISPLAY) {
                        // Shell `input keyevent` targets display 0 and covers OEM injection quirks.
                        ok = runInputKeyevent(keyCode);
                    }
                    return ok ? okResp(id) : errorResp(id, "INJECT_FAILED", "key injection failed");
                }
                case "text": {
                    String text = MiniJson.str(req, "text");
                    if (text == null || text.isEmpty()) {
                        return errorResp(id, "INVALID_ARGUMENT", "text is required");
                    }
                    if (text.length() > 2000) {
                        return errorResp(id, "INVALID_ARGUMENT", "text must be at most 2000 characters");
                    }
                    int displayId = main ? Display.DEFAULT_DISPLAY : screen.displayId;
                    Map<String, Object> result = injectText(id, displayId, text);
                    return result;
                }
                case "rotate": {
                    if (main) {
                        input.mtReleaseAll(Display.DEFAULT_DISPLAY, false);
                        MainScreen ms = mainScreen();
                        int[] dims = ms.rotate();
                        int rot = ms.rotation();
                        RawFrameSession cur = activeRawFrame;
                        if (cur != null && "main".equals(cur.getConfig().target)) {
                            cur.updateDisplayGeometry(dims[0], dims[1], rot);
                        }
                        Map<String, Object> r = new LinkedHashMap<>();
                        r.put("id", id);
                        r.put("ok", true);
                        r.put("displayId", Display.DEFAULT_DISPLAY);
                        r.put("width", dims[0]);
                        r.put("height", dims[1]);
                        r.put("rotation", rot);
                        return r;
                    }
                    // Rotation swaps the ImageReader surface; tear down any encoder stream first so
                    // the relay/viewer reconnects and the new codec starts at the new geometry.
                    input.mtReleaseAll(screen.displayId, false);
                    stopMediaForTarget("virtual");
                    int[] dims = screen.rotate();
                    RawFrameSession cur = activeRawFrame;
                    if (cur != null && "virtual".equals(cur.getConfig().target)) {
                        cur.updateDisplayGeometry(dims[0], dims[1], dims[0] > dims[1] ? 1 : 0);
                    }
                    Map<String, Object> r = new LinkedHashMap<>();
                    r.put("id", id);
                    r.put("ok", true);
                    r.put("displayId", screen.displayId);
                    r.put("width", dims[0]);
                    r.put("height", dims[1]);
                    return r;
                }
                case "action": {
                    String name = MiniJson.str(req, "name");
                    String component;
                    if ("notifications".equals(name)) {
                        component = "expand-notifications";
                    } else if ("quick_settings".equals(name)) {
                        component = "expand-settings";
                    } else {
                        return errorResp(id, "INVALID_ARGUMENT",
                            "name must be 'notifications' or 'quick_settings'");
                    }
                    ShellCmd.Result res;
                    try {
                        res = ShellCmd.run("cmd", "statusbar", component);
                    } catch (Throwable t) {
                        return errorResp(id, "ACTION_FAILED", t.getMessage() != null ? t.getMessage() : name);
                    }
                    if (!res.ok() || res.output.contains("Exception") || res.output.contains("Error:")) {
                        return errorResp(id, "ACTION_FAILED", res.output.trim());
                    }
                    return okResp(id);
                }
                case "shutdown":
                    return okResp(id);
                default:
                    return errorResp(id, "UNKNOWN_OP", "Unsupported op: " + op);
            }
        } catch (Throwable t) {
            return errorResp(id, "DEVICE_FAILED", t.getMessage() != null ? t.getMessage() : t.getClass().getSimpleName());
        }
    }

    private Map<String, Object> launchApp(long id, boolean main, String pkg, String component) throws Exception {
        String target = component;
        if (target == null || target.isEmpty()) {
            // Resolve launcher component cleanly via pm without touching the target display.
            String resolved = runCmd(new String[] { "cmd", "package", "resolve-activity", "--brief", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", pkg });
            String[] lines = resolved.trim().split("\\r?\\n");
            if (lines.length > 0 && lines[lines.length - 1].contains("/")) {
                target = lines[lines.length - 1].trim();
            }
        }
        int displayId = main ? Display.DEFAULT_DISPLAY : screen.displayId;
        List<String> cmd = new ArrayList<>();
        cmd.add("am");
        cmd.add("start");
        cmd.add("--display");
        cmd.add(String.valueOf(displayId));
        if (!main) {
            // The hidden virtual display needs freeform windowing; the main screen opens normally.
            cmd.add("--windowingMode");
            cmd.add("1");
        }
        if (target != null && !target.isEmpty()) {
            cmd.add("-n");
            cmd.add(target);
        } else {
            cmd.add("-a");
            cmd.add("android.intent.action.MAIN");
            cmd.add("-c");
            cmd.add("android.intent.category.LAUNCHER");
            cmd.add(pkg);
        }
        String out = runCmd(cmd.toArray(new String[0]));
        if (out.contains("Error:") || out.contains("Exception")) {
            return errorResp(id, "LAUNCH_FAILED", out.trim());
        }
        Map<String, Object> r = new LinkedHashMap<>();
        r.put("id", id);
        r.put("ok", true);
        r.put("displayId", displayId);
        if (pkg != null) r.put("packageName", pkg);
        if (target != null) r.put("component", target);
        return r;
    }

    private static boolean isGlobalKey(int keyCode) {
        return keyCode == KEYCODE_POWER
            || keyCode == KEYCODE_VOLUME_UP
            || keyCode == KEYCODE_VOLUME_DOWN
            || keyCode == KEYCODE_VOLUME_MUTE
            || keyCode == KEYCODE_WAKEUP;
    }

    /** Shell fallback for key injection; {@code input keyevent} always targets the default display. */
    private boolean runInputKeyevent(int keyCode) {
        try {
            ShellCmd.Result res = ShellCmd.run("input", "keyevent", String.valueOf(keyCode));
            return res.ok() && !res.output.contains("Exception");
        } catch (Throwable t) {
            return false;
        }
    }

    /**
     * Layered text injection into the focused field of {@code displayId}:
     * 1. KeyCharacterMap events through the display-targeted injector (ASCII only, no shell).
     * 2. {@code input -d <id> text} with space as {@code %s}, falling back to undirected
     *    {@code input text} when an OEM build lacks {@code -d}.
     * 3. Clipboard set + {@code KEYCODE_PASTE} for Unicode/CJK on OEMs that expose the shell command.
     */
    private Map<String, Object> injectText(long id, int displayId, String text) {
        if (InputInjector.isAsciiPrintable(text)) {
            if (input.text(displayId, text)) return okResp(id);

            String escaped = text.replace(" ", "%s");
            try {
                ShellCmd.Result directed = ShellCmd.run(
                    "input", "-d", String.valueOf(displayId), "text", escaped);
                if (directed.ok() && !directed.output.contains("Exception")
                    && !directed.output.contains("Error:")) {
                    return okResp(id);
                }
                // OEM `input` builds without `-d` print a usage/unknown-option error. Retry
                // undirected; this lands on display 0, which is correct for the main target.
                ShellCmd.Result undirected = ShellCmd.run("input", "text", escaped);
                if (undirected.ok() && !undirected.output.contains("Exception")
                    && !undirected.output.contains("Error:")) {
                    return okResp(id);
                }
            } catch (Throwable t) {
                // Fall through to clipboard.
            }
        }

        if (pasteViaClipboard(displayId, text)) return okResp(id);

        return errorResp(id, "TEXT_INJECT_FAILED",
            "text injection unavailable: ASCII injection failed and clipboard paste is unsupported on this device");
    }

    /** Best-effort Unicode path: populate the shell clipboard then send PASTE to the target display. */
    private boolean pasteViaClipboard(int displayId, String text) {
        boolean set = false;
        String[][] setCommands = new String[][] {
            { "cmd", "clipboard", "set", text },
            { "cmd", "clipboard", "set", "--text", text },
        };
        for (String[] argv : setCommands) {
            try {
                ShellCmd.Result res = ShellCmd.run(argv);
                if (res.ok() && !res.output.contains("No shell command implementation")
                    && !res.output.contains("Exception") && !res.output.contains("Unknown command")) {
                    set = true;
                    break;
                }
            } catch (Throwable ignored) {
                // Try next syntax.
            }
        }
        if (!set) return false;
        try {
            Thread.sleep(80L);
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        }
        try {
            if (input.key(displayId, KEYCODE_PASTE)) return true;
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        }
        return runInputKeyevent(KEYCODE_PASTE);
    }

    private static String runCmd(String[] cmd) throws Exception {
        Process p = new ProcessBuilder(cmd).redirectErrorStream(true).start();
        StringBuilder sb = new StringBuilder();
        try (BufferedReader br = new BufferedReader(new InputStreamReader(p.getInputStream(), StandardCharsets.UTF_8))) {
            String l;
            while ((l = br.readLine()) != null) sb.append(l).append('\n');
        }
        p.waitFor();
        return sb.toString();
    }

    private static float normToPx(int norm, int span) {
        int clamped = Math.max(0, Math.min(norm, 999));
        return span <= 1 ? 0f : (clamped * (span - 1)) / 999.0f;
    }

    private static boolean constantTimeEquals(String a, String b) {
        if (a == null || b == null) return false;
        return MessageDigest.isEqual(a.getBytes(StandardCharsets.UTF_8), b.getBytes(StandardCharsets.UTF_8));
    }

    private static Map<String, Object> okResp(long id) {
        Map<String, Object> r = new LinkedHashMap<>();
        r.put("id", id);
        r.put("ok", true);
        return r;
    }

    private static Map<String, Object> errorResp(long id, String code, String msg) {
        Map<String, Object> r = new LinkedHashMap<>();
        r.put("id", id);
        r.put("ok", false);
        r.put("code", code);
        r.put("message", msg != null ? msg : code);
        return r;
    }

    private static void writeJson(BufferedWriter out, Map<String, Object> obj) throws Exception {
        out.write(MiniJson.stringify(obj));
        out.write('\n');
        out.flush();
    }

    private void cleanup() {
        if (!cleanedUp.compareAndSet(false, true)) return;
        running = false;
        try { if (serverSocket != null) serverSocket.close(); } catch (Throwable ignored) {}
        // Release encoders, rawframe mirrors, and active touches before tearing down displays.
        stopActiveMedia();
        MediaSession media;
        synchronized (mediaLock) {
            media = activeMedia;
            activeMedia = null;
        }
        if (media != null) media.close();

        RawFrameSession raw;
        Socket rawSock;
        synchronized (rawFrameLock) {
            raw = activeRawFrame;
            rawSock = activeRawFrameSocket;
            activeRawFrame = null;
            activeRawFrameSocket = null;
        }
        if (raw != null) raw.close();
        if (rawSock != null) {
            try { rawSock.close(); } catch (Throwable ignored) {}
        }
        input.close();
        screen.close();
        MainScreen main = mainScreen;
        if (main != null) main.close();
    }
}
