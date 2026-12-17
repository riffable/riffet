package riffet.t2;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;

/**
 * Minimal subprocess helper for shell-UID commands. Every call uses an argv array via
 * {@link ProcessBuilder}, so caller text is never interpreted by a shell and no {@code sh -c}
 * injection is possible.
 */
final class ShellCmd {
    private ShellCmd() {}

    static final class Result {
        final int exit;
        final String output;

        Result(int exit, String output) {
            this.exit = exit;
            this.output = output != null ? output : "";
        }

        boolean ok() {
            return exit == 0;
        }
    }

    /** Runs a command, merging stderr into the returned text output. */
    static Result run(String... cmd) throws IOException, InterruptedException {
        Process p = new ProcessBuilder(cmd).redirectErrorStream(true).start();
        StringBuilder sb = new StringBuilder();
        try (BufferedReader br = new BufferedReader(
            new InputStreamReader(p.getInputStream(), StandardCharsets.UTF_8))) {
            String line;
            while ((line = br.readLine()) != null) sb.append(line).append('\n');
        }
        int exit = p.waitFor();
        return new Result(exit, sb.toString());
    }

    /**
     * Runs a command and returns its raw stdout bytes (e.g. {@code screencap -p} PNG).
     * stderr is drained on a daemon thread so a chatty command cannot fill the pipe and block.
     */
    static byte[] runBytes(String... cmd) throws IOException, InterruptedException {
        Process p = new ProcessBuilder(cmd).start();
        final ByteArrayOutputStream errBuf = new ByteArrayOutputStream();
        Thread errThread = new Thread(() -> {
            try (InputStream in = p.getErrorStream()) {
                byte[] buf = new byte[4096];
                int n;
                while ((n = in.read(buf)) > 0) errBuf.write(buf, 0, n);
            } catch (IOException ignored) {
                // Process gone; nothing useful to report.
            }
        }, "riffet-shell-stderr");
        errThread.setDaemon(true);
        errThread.start();

        ByteArrayOutputStream out = new ByteArrayOutputStream();
        try (InputStream in = p.getInputStream()) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        }
        int exit = p.waitFor();
        errThread.join(2000L);
        if (exit != 0) {
            String err = new String(errBuf.toByteArray(), StandardCharsets.UTF_8).trim();
            throw new IOException("command exited " + exit + (err.isEmpty() ? "" : ": " + err));
        }
        return out.toByteArray();
    }
}
