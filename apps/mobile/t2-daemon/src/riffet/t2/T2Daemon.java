package riffet.t2;

import android.content.Context;
import android.os.Looper;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.InputStreamReader;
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

/**
 * Riffet R4/T2 shell-privilege background VirtualDisplay daemon (Apache-2.0).
 *
 * Launched via:
 *   CLASSPATH=/data/local/tmp/riffet-t2.dex app_process / riffet.t2.T2Daemon --token <hex> [--width 1080 --height 2340 --dpi 420]
 *
 * Binds `127.0.0.1:0`, prints `RIFFET_T2_READY <json>` on stdout, requires first-line `auth`
 * handshake matching `--token`, and serves NDJSON commands (`ping`, `launch`, `capture`, `tap`,
 * `drag`, `key`, `shutdown`) isolated to the hidden virtual display.
 */
public final class T2Daemon {
    private final String token;
    private final VirtualScreen screen;
    private final InputInjector input;
    private final long startedAtMs = System.currentTimeMillis();
    private volatile boolean running = true;
    private ServerSocket serverSocket;

    private T2Daemon(String token, VirtualScreen screen, InputInjector input) {
        this.token = token;
        this.screen = screen;
        this.input = input;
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
            T2Daemon daemon = new T2Daemon(token, screen, input);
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
            handleClient(client);
        }
        cleanup();
    }

    private void handleClient(Socket client) {
        try (Socket s = client;
             BufferedReader in = new BufferedReader(new InputStreamReader(s.getInputStream(), StandardCharsets.UTF_8));
             BufferedWriter out = new BufferedWriter(new OutputStreamWriter(s.getOutputStream(), StandardCharsets.UTF_8))) {
            boolean authed = false;
            String line;
            while (running && (line = in.readLine()) != null) {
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

    @SuppressWarnings("unchecked")
    private Map<String, Object> dispatch(long id, String op, Map<String, Object> req) {
        if (op == null) return errorResp(id, "INVALID_ARGUMENT", "op is required");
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
                    return r;
                }
                case "launch": {
                    String pkg = MiniJson.str(req, "packageName");
                    String comp = MiniJson.str(req, "component");
                    if ((pkg == null || pkg.isEmpty()) && (comp == null || comp.isEmpty())) {
                        return errorResp(id, "INVALID_ARGUMENT", "packageName or component is required");
                    }
                    return launchOnVirtualDisplay(id, pkg, comp);
                }
                case "capture": {
                    int maxEdge = MiniJson.intVal(req, "maxEdge", 1024);
                    int quality = MiniJson.intVal(req, "quality", 80);
                    boolean includeLuma = MiniJson.boolVal(req, "includeLuma", false);
                    Map<String, Object> r = screen.capture(maxEdge, quality, includeLuma);
                    r.put("id", id);
                    return r;
                }
                case "tap": {
                    float x = normToPx(MiniJson.intVal(req, "x", 500), screen.width);
                    float y = normToPx(MiniJson.intVal(req, "y", 500), screen.height);
                    long holdMs = Math.max(10L, Math.min(MiniJson.longVal(req, "holdMs", 50L), 5000L));
                    boolean ok = input.tap(screen.displayId, x, y, holdMs);
                    return ok ? okResp(id) : errorResp(id, "INJECT_FAILED", "tap injection failed");
                }
                case "drag": {
                    Object rawPts = req.get("points");
                    if (!(rawPts instanceof List)) return errorResp(id, "INVALID_ARGUMENT", "points array is required");
                    List<Object> list = (List<Object>) rawPts;
                    if (list.size() < 2 || list.size() > 64) {
                        return errorResp(id, "INVALID_ARGUMENT", "points must contain 2..64 items");
                    }
                    float[] xs = new float[list.size()];
                    float[] ys = new float[list.size()];
                    for (int i = 0; i < list.size(); i++) {
                        if (!(list.get(i) instanceof Map)) return errorResp(id, "INVALID_ARGUMENT", "point must be object");
                        Map<String, Object> p = (Map<String, Object>) list.get(i);
                        xs[i] = normToPx(MiniJson.intVal(p, "x", 0), screen.width);
                        ys[i] = normToPx(MiniJson.intVal(p, "y", 0), screen.height);
                    }
                    long durationMs = Math.max(40L, Math.min(MiniJson.longVal(req, "durationMs", 350L), 5000L));
                    boolean ok = input.drag(screen.displayId, xs, ys, durationMs);
                    return ok ? okResp(id) : errorResp(id, "INJECT_FAILED", "drag injection failed");
                }
                case "key": {
                    int keyCode = MiniJson.intVal(req, "keyCode", -1);
                    if (keyCode <= 0) return errorResp(id, "INVALID_ARGUMENT", "keyCode > 0 is required");
                    boolean ok = input.key(screen.displayId, keyCode);
                    return ok ? okResp(id) : errorResp(id, "INJECT_FAILED", "key injection failed");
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

    private Map<String, Object> launchOnVirtualDisplay(long id, String pkg, String component) throws Exception {
        String target = component;
        if (target == null || target.isEmpty()) {
            // Resolve launcher component cleanly via pm without touching main display.
            String resolved = runCmd(new String[] { "cmd", "package", "resolve-activity", "--brief", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", pkg });
            String[] lines = resolved.trim().split("\\r?\\n");
            if (lines.length > 0 && lines[lines.length - 1].contains("/")) {
                target = lines[lines.length - 1].trim();
            }
        }
        List<String> cmd = new ArrayList<>();
        cmd.add("am");
        cmd.add("start");
        cmd.add("--display");
        cmd.add(String.valueOf(screen.displayId));
        cmd.add("--windowingMode");
        cmd.add("1");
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
        r.put("displayId", screen.displayId);
        if (pkg != null) r.put("packageName", pkg);
        if (target != null) r.put("component", target);
        return r;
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
        running = false;
        try { if (serverSocket != null) serverSocket.close(); } catch (Throwable ignored) {}
        screen.close();
    }
}
