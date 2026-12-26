package riffet.core

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class ToolRowPresentationTest {
    private val root = "/Users/dev/workspace/riffet"

    private fun obj(vararg pairs: Pair<String, Any?>): JsonObject = JsonObject(
        pairs.associate { (k, v) ->
            k to when (v) {
                is JsonObject -> v
                is JsonArray -> v
                is String -> JsonPrimitive(v)
                is Number -> JsonPrimitive(v)
                is Boolean -> JsonPrimitive(v)
                else -> JsonPrimitive(v.toString())
            }
        },
    )

    @Test
    fun longShellInputsDoNotExhaustTheStack() {
        val env = "X=1 Y='two words' ".repeat(2048)
        assertEquals(describeJobRow(null, "git status"), describeJobRow(null, env + "git status"))
        val path = "a/".repeat(4096) + "test.kt"
        assertEquals(path, describeJobRow(null, "python3 -c \"print('$path')\"").primary)
    }

    @Test
    fun compactsSearchGlobRgFilesAndSqlite() {
        assertEquals("additive|latest…", compactSearchQuery("'additive|latest|tag|version'"))

        val rgChained = describeToolRow(
            obj(
                "kind" to "execute",
                "rawInput" to obj("command" to "rg -n 'additive|latest|tag|version' scripts/gen-contracts.ts | tail -35; git config --get core.hooksPath; git tag --list"),
            ),
            "Tool",
            root,
        )
        assertEquals("search", rgChained.icon)
        assertEquals("Search", rgChained.verb)
        assertEquals("additive|latest…", rgChained.primary)
        assertEquals("gen-contracts.ts", rgChained.secondary)
        assertEquals(2, rgChained.extraCommands)

        val globAll = describeToolRow(
            obj(
                "kind" to "search",
                "toolName" to "Glob",
                "rawInput" to obj("glob_pattern" to "*", "target_directory" to "$root/apps/mobile/client/src/commonMain/kotlin/riffet/ui/timeline"),
            ),
            "Tool",
            root,
        )
        assertEquals("List", globAll.verb)
        assertEquals("ui/timeline", globAll.primary)
        assertEquals("code", globAll.primaryKind)

        val rgFiles = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "rg --files apps/server/src/backends/claude")),
            "Tool",
            root,
        )
        assertEquals("List", rgFiles.verb)
        assertEquals("backends/claude", rgFiles.primary)
        assertEquals("code", rgFiles.primaryKind)

        val sqlite = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "sqlite3 /Users/dev/.local/share/riffet/workbench.db \"SELECT id FROM sessions\"")),
            "Tool",
            root,
        )
        assertEquals("Run", sqlite.verb)
        assertEquals("sqlite3", sqlite.prefix)
        assertEquals("~/.local/…/riffet/workbench.db", sqlite.primary)
        assertEquals("path", sqlite.primaryKind)
    }

    @Test
    fun appliesFiveTierInlineScriptExtraction() {
        val edited = describeToolRow(
            obj(
                "kind" to "execute",
                "rawInput" to obj("command" to "python3 - <<'PY'\nfrom pathlib import Path\nPY"),
                "content" to JsonArray(
                    listOf(
                        obj("type" to "diff", "path" to "$root/CHANGELOG.md", "oldText" to "a", "newText" to "b"),
                        obj("type" to "diff", "path" to "$root/CHANGELOG.zh-CN.md", "oldText" to "a", "newText" to "b"),
                    ),
                ),
            ),
            "Tool",
            root,
        )
        assertEquals("Edit", edited.verb)
        assertEquals("python3", edited.prefix)
        assertEquals("CHANGELOG.md, CHANGELOG.zh-CN.md", edited.primary)

        val commented = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "python3 - <<'PY'\n# Verify release tarball excludes internal paths\nimport tarfile\nPY")),
            "Tool",
            root,
        )
        assertEquals("Run", commented.verb)
        assertEquals("python3", commented.prefix)
        assertEquals("Verify release tarball excludes internal paths", commented.primary)
        assertEquals("prose", commented.primaryKind)

        val scanned = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "python3 - <<'PY'\nimport pathlib\npathlib.Path('apps/macos/Riffet/Resources/Localizable.xcstrings').read_text()\nPY")),
            "Tool",
            root,
        )
        assertEquals("Run", scanned.verb)
        assertEquals("python3", scanned.prefix)
        assertEquals("apps/macos/Riffet/Resources/Localizable.xcstrings", scanned.primary)
        assertEquals("path", scanned.primaryKind)

        val fallback = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "python3 - <<'PY'\na = 1\nb = 2\nc = a + b\nprint(c)\nPY")),
            "Tool",
            root,
        )
        assertEquals("Run", fallback.verb)
        assertEquals("python3", fallback.primary)
        assertEquals(4, fallback.lineCount)
    }

    @Test
    fun normalizesGitGhJobsAndOutsidePaths() {
        val merge = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "git fetch --quiet --no-tags . refs/heads/main && git merge --no-edit FETCH_HEAD")),
            "Tool",
            root,
        )
        assertEquals("git", merge.icon)
        assertEquals("Git", merge.verb)
        assertEquals("merge", merge.primary)
        assertEquals("main", merge.secondary)
        assertEquals(1, merge.extraCommands)

        val gh1 = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "gh api repos/riffable/riffet/actions/runs/44989512781/jobs --jq '.jobs[]'")),
            "Tool",
            root,
        )
        val gh2 = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "gh api repos/riffable/riffet/actions/runs/44989512777/jobs --jq '.jobs[]'")),
            "Tool",
            root,
        )
        assertEquals("gh-api:actions/runs/…/jobs", gh1.mergeKey)
        assertEquals(gh1.mergeKey, gh2.mergeKey)
        assertEquals("actions/runs/…/jobs", gh1.mergedSecondary)

        assertEquals("~/.cursor/…/terminals/426378.txt", compactDisplayPath("/Users/dev/.cursor/projects/Users-dev-workspace-riffet/terminals/426378.txt", root))
        assertEquals("/tmp/riffet-release-0.10.0…/pack.log", compactDisplayPath("/tmp/riffet-release-0.10.0.QkaHBlRC/pack.log", root))
        assertEquals("/tmp/riffet-a15…/17884", compactDisplayPath("/tmp/riffet-a15.gxdK5rvB/17884", root))

        val gradleJob = describeJobRow(
            "./gradlew :client:jvmTest --tests \"riffet.ui.timeline.TimelineRowsTest\" :shared:compileCommonMainKotlinMetadata",
            "./gradlew :client:jvmTest --tests \"riffet.ui.timeline.TimelineRowsTest\" :shared:compileCommonMainKotlinMetadata",
            root,
        )
        assertEquals("gradlew :client:jvmTest", gradleJob.primary)
        assertEquals("TimelineRowsTest", gradleJob.secondary)
        assertEquals(1, gradleJob.extraCommands)

        assertEquals(ToolPathParts("Timeline.tsx", "apps/web/src/app/session"), splitToolPath("apps/web/src/app/session/Timeline.tsx"))
    }

    @Test
    fun handlesQuotedOperatorsMultilineScriptsFlagsAndTruncatedJobTitles() {
        val rgRegex = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to """rg "\bfoo\b" apps/web/src/app/session/Timeline.tsx""")),
            "Tool",
            root,
        )
        assertEquals("Search", rgRegex.verb)
        assertEquals("foo", rgRegex.primary)
        assertEquals("Timeline.tsx", rgRegex.secondary)

        val rgArrow = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "rg 'a->b' apps/web/src/app/session/Timeline.tsx")),
            "Tool",
            root,
        )
        assertEquals("Search", rgArrow.verb)
        assertEquals("a->b", rgArrow.primary)
        assertEquals("Timeline.tsx", rgArrow.secondary)

        val multilinePy = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "python3 -c \"\n# Inspect session timeline\nprint(1 << 2)\n\"")),
            "Tool",
            root,
        )
        assertEquals("Run", multilinePy.verb)
        assertEquals("python3", multilinePy.prefix)
        assertEquals("Inspect session timeline", multilinePy.primary)

        val ghPost = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "gh api -X POST repos/riffable/riffet/pulls/42/comments --jq '.id'")),
            "Tool",
            root,
        )
        assertEquals("pulls/42/comments", ghPost.secondary)
        assertEquals("gh-api:pulls/…/comments", ghPost.mergeKey)

        val rgFiles = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "rg --files -g '*.ts' apps/server/src/backends/claude")),
            "Tool",
            root,
        )
        assertEquals("List", rgFiles.verb)
        assertEquals("backends/claude", rgFiles.primary)

        val truncatedJob = describeJobRow(
            "git fetch --quiet --no-tags . refs/heads/main…",
            "git fetch --quiet --no-tags . refs/heads/main && git merge --no-edit FETCH_HEAD",
            root,
        )
        assertEquals("Git", truncatedJob.verb)
        assertEquals("merge", truncatedJob.primary)
        assertEquals("main", truncatedJob.secondary)
    }

    @Test
    fun stripRootRespectsPathTokenBoundaries() {
        val memberRoot = "/home/alice/.local/share/riffet/team/d7581bcf-034b-45f2-bcbf-e0da28f6abf3"
        assertEquals("files/bench/cases.json", stripRoot("$memberRoot/files/bench/cases.json", memberRoot))
        assertEquals(".", stripRoot(memberRoot, memberRoot))
        assertEquals(".", stripRoot("$memberRoot/", memberRoot))
        assertEquals("cd . && ls", stripRoot("cd $memberRoot/ && ls", memberRoot))
        assertEquals("rg foo 'src/[id]/page.tsx'", stripRoot("rg foo '$memberRoot/src/[id]/page.tsx'", memberRoot))
        assertEquals("--cwd=.", stripRoot("--cwd=$memberRoot", memberRoot))

        val canonicalPath = "/data00$memberRoot/files/bench/cases.json"
        assertEquals(canonicalPath, stripRoot(canonicalPath, memberRoot))
        assertEquals("$memberRoot-other/files/cases.json", stripRoot("$memberRoot-other/files/cases.json", memberRoot))
        assertEquals("file://$memberRoot/files/cases.json", stripRoot("file://$memberRoot/files/cases.json", memberRoot))

        assertEquals("a.ts", stripRoot("/private/var/folders/x/a.ts", "/var/folders/x"))
        assertEquals("a.ts", stripRoot("/var/folders/x/a.ts", "/private/var/folders/x"))
        assertEquals("/a/b", stripRoot("/a/b", "/"))
    }

    @Test
    fun leadingPrologueStrippedByShellRole() {
        val guard = "[ ! -f \$RUN5/env ] || source \$RUN5/env"

        val chained = describeToolRow(
            obj(
                "kind" to "execute",
                "toolName" to "Command",
                "title" to "export RUN5=/tmp/riffet-a7; $guard; tail -7 \"\$RUN5/claude.log\"|cut -c1-260; date; head -9 scripts/probe.ts; ls \"\$RUN5\"/frame-*.png|wc -l",
                "rawInput" to obj(
                    "command" to "export RUN5=/tmp/riffet-a7; export ANDROID_HOME=/home/u/Android/Sdk; $guard; tail -7 \"\$RUN5/claude.log\"|cut -c1-260; date; head -9 scripts/probe.ts; ls \"\$RUN5\"/frame-*.png|wc -l",
                ),
            ),
            "Tool",
            root,
        )
        assertEquals("Read", chained.verb)
        assertEquals("\$RUN5/claude.log", chained.primary)
        assertEquals(3, chained.extraCommands)

        val single = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "$guard; ls -lh \"\$RUN5/game.apk\"")),
            "Tool",
            root,
        )
        assertEquals("List", single.verb)
        assertEquals("game.apk", single.primary)
        assertEquals(null, single.extraCommands)

        val dotForm = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "test -f \"\$X/env\" || . \"\$X/env\"; adb devices")),
            "Tool",
            root,
        )
        assertEquals("Run", dotForm.verb)
        assertEquals("adb devices", dotForm.primary)

        val ifBlock = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "if [ ! -f \$RUN5/env ]; then source \$RUN5/env; fi; tail -5 x.log")),
            "Tool",
            root,
        )
        assertEquals("Read", ifBlock.verb)
        assertEquals("x.log", ifBlock.primary)
        assertEquals(null, ifBlock.extraCommands)

        // Role-based stripping is independent of file/variable names and guard spelling.
        val bracketed = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "[[ -f /etc/app/config ]] && . /etc/app/config; systemctl restart app")),
            "Tool",
            root,
        )
        assertEquals("Run", bracketed.verb)
        assertEquals("systemctl restart app", bracketed.primary)

        val assigned = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "BOOTSTRAP=1; source scripts/init-dev.sh; rg foo src")),
            "Tool",
            root,
        )
        assertEquals("Search", assigned.verb)
        assertEquals("foo", assigned.primary)

        val builtins = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "pushd /opt/app; shopt -s nullglob; ./build.sh")),
            "Tool",
            root,
        )
        assertEquals("./build.sh", builtins.primary)

        // An if block whose body does real work is kept rather than stripped.
        val realIf = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "if [ -f migrate ]; then ./migrate.sh; fi; git status")),
            "Tool",
            root,
        )
        assertTrue(realIf.primary.startsWith("if [ -f migrate ]"))

        // A call that is only a guard falls back to the raw headline instead of disappearing.
        val onlyGuard = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "[ ! -f /tmp/x ]")),
            "Tool",
            root,
        )
        assertEquals("[ ! -f /tmp/x ]", onlyGuard.primary)

        val guardAndSilent = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "[ ! -f /tmp/x ] && echo missing")),
            "Tool",
            root,
        )
        assertEquals("[ ! -f /tmp/x ] && echo missing", guardAndSilent.primary)

        val bareSource = describeToolRow(
            obj(
                "kind" to "execute",
                "rawInput" to obj(
                    "command" to "export RUN5=/tmp/riffet-a7; source \"\$RUN5/env\"; umask 077; mkdir -p \"\$RUN5/work\"; cat > start.mjs <<'EOT'\nbody\nEOT",
                ),
            ),
            "Tool",
            root,
        )
        assertEquals("mkdir -p \"\$RUN5/work\"", bareSource.primary)
        assertEquals(1, bareSource.extraCommands)

        val multilineBootstrap = describeToolRow(
            obj(
                "kind" to "execute",
                "rawInput" to obj(
                    "command" to "export RUN5=/tmp/riffet-a7; export ANDROID_HOME=/home/u/Android/Sdk; $guard; set -e\nexport DEST=\"\$PWD/out\"\numask 077; mkdir -p \"\$DEST\"\ncd \"\$RUN5\"",
                ),
            ),
            "Tool",
            root,
        )
        assertEquals("mkdir -p \"\$DEST\"", multilineBootstrap.primary)
    }

    @Test
    fun heredocMarkerIsNotAFilePath() {
        val write = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "cat > \"\$D/form\" <<'EOF'\nbody\nEOF")),
            "Tool",
            root,
        )
        assertEquals("edit", write.icon)
        assertEquals("Write", write.verb)
        assertEquals("\$D/form", write.primary)
        assertEquals("path", write.primaryKind)
        assertEquals("write:\$D/form", write.mergeKey)

        val tee = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "tee \"\$D/relay.mjs\" <<'JS'\ncode\nJS")),
            "Tool",
            root,
        )
        assertEquals("Write", tee.verb)
        assertEquals("\$D/relay.mjs", tee.primary)

        val markerOnly = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "cat <<'EOF'\nhello\nEOF")),
            "Tool",
            root,
        )
        assertEquals("Run", markerOnly.verb)
        assertEquals("cat", markerOnly.primary)
        assertTrue(!markerOnly.primary.contains("EOF"))

        val split = describeToolRow(
            obj(
                "kind" to "execute",
                "rawInput" to obj(
                    "command" to "export D=/tmp/x; [ ! -f \$D/env ] || source \$D/env; cat >\n\"\$D/form\" <<'EOF'\nbody\nEOF",
                ),
            ),
            "Tool",
            root,
        )
        assertEquals("Write", split.verb)
        assertEquals("\$D/form", split.primary)

        val python = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "python3 - <<'PY'\n# Verify the build\nprint(1)\nPY")),
            "Tool",
            root,
        )
        assertEquals("python3", python.prefix)
        assertEquals("Verify the build", python.primary)
    }

    @Test
    fun markerAndBareHelperDoNotOwnHeadline() {
        val polling = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "date; cat \"\$D/ilog3\"; tail -8 \"\$D/verify\"; git status -sb")),
            "Tool",
            root,
        )
        assertEquals("Read", polling.verb)
        assertEquals("\$D/ilog3", polling.primary)

        val helper = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "set -e; own; send12 quit; sleep 1; mv \"\$D/v\" \"\$D/vC\"")),
            "Tool",
            root,
        )
        assertEquals("send12 quit", helper.primary)

        val guardExit = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "test -s \"\$D/server\" || exit 1; node \"\$D/relay.mjs\" 2>\"\$D/err\"")),
            "Tool",
            root,
        )
        assertEquals("node", guardExit.prefix)
        assertEquals("\$D/relay.mjs", guardExit.primary)

        // A lone marker stays visible via the raw-headline fallback.
        val loneDate = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "date")),
            "Tool",
            root,
        )
        assertEquals("date", loneDate.primary)

        // A path-like bare invocation is a real action, not a helper.
        val barePath = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "pushd /opt; ./build.sh")),
            "Tool",
            root,
        )
        assertEquals("./build.sh", barePath.primary)
    }

    @Test
    fun runCommonPrologueCountFactorsSharedBootstrap() {
        val prefix = "export D=/tmp/x; [ ! -f \$D/env ] || source \$D/env; "
        val commands = listOf(
            prefix + "date; cat \$D/a",
            prefix + "date; tail \$D/b",
            prefix + "git status",
        )
        // Four raw lead segments are shared: export, the guard test, its `||` source branch, ...
        val skip = runCommonPrologueSegmentCount(commands, null)
        assertTrue(skip >= 3)
        val first = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to commands[0])),
            "Tool",
            null,
            skip,
        )
        assertEquals("Read", first.verb)
        assertEquals("\$D/a", first.primary)
    }

    @Test
    fun corpusAuditRegressions() {
        // FD-aware heredoc target
        assertEquals(
            "f",
            describeToolRow(
                obj("kind" to "execute", "rawInput" to obj("command" to "cat 2>/dev/null > f <<'EOF'\nbody\nEOF")),
                "T", root,
            ).primary,
        )
        val fd3 = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "cat 2>/dev/null <<'EOF'\nx\nEOF")),
            "T", root,
        )
        assertEquals("Run", fd3.verb)
        assertEquals("cat", fd3.primary)

        // multiline marker skipped to later action
        val multi = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "sleep 2\nadb -s 10.0.0.1:45893 shell input tap 663 2082")),
            "T", root,
        )
        assertTrue(multi.primary.contains("input tap"))

        // search value flag not read as query
        val flag = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "rg --color never -n \"expired\" src/Kt.kt")),
            "T", root,
        )
        assertEquals("Search", flag.verb)
        assertEquals("expired", flag.primary)

        // substitution args not fake files
        val subst = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "sed -n '108,144p' \$(find apps/x -name A.kt)")),
            "T", root,
        )
        assertEquals("Run", subst.verb)

        // balanced assignment
        assertEquals(
            "npm test",
            describeToolRow(
                obj("kind" to "execute", "rawInput" to obj("command" to "FOO=\$(echo hi) npm test")),
                "T", root,
            ).primary,
        )

        // nested if does not collapse to stray fi
        val nested = describeToolRow(
            obj("kind" to "execute", "rawInput" to obj("command" to "if [ -f a ]; then if [ -f b ]; then source b; fi; source a; fi")),
            "T", root,
        )
        assertTrue(nested.primary != "fi")
    }

    @Test
    fun riffetDeviceToolsMatchTimelinePresentation() {
        val observe = describeToolRow(obj("toolName" to "mcp__riffet__device_observe", "rawInput" to obj()), "Tool", root)
        assertEquals("read", observe.icon)
        assertEquals("Read", observe.verb)
        assertEquals("phone", observe.prefix)
        assertEquals("screen", observe.primary)
        assertEquals("mcp:device_observe:tree", observe.mergeKey)

        val shot = describeToolRow(
            obj("toolName" to "mcp__riffet__device_observe", "rawInput" to obj("includeScreenshot" to true, "annotateRefs" to true)),
            "Tool", root,
        )
        assertEquals("image", shot.icon)
        assertEquals("Image", shot.verb)
        assertEquals("screenshot", shot.primary)
        assertEquals("annotated", shot.secondary)
        assertEquals("mcp:device_observe:shot", shot.mergeKey)

        val scroll = describeToolRow(
            obj(
                "toolName" to "mcp__riffet__device_act",
                "rawInput" to obj("steps" to kotlinx.serialization.json.JsonArray(listOf(obj("action" to "scroll", "direction" to "down", "ref" to "@e4")))),
            ),
            "Tool", root,
        )
        assertEquals("Run", scroll.verb)
        assertEquals("phone", scroll.prefix)
        assertEquals("scroll down", scroll.primary)
        assertEquals("mcp:device_act:scroll down", scroll.mergeKey)

        val batch = describeToolRow(
            obj(
                "toolName" to "mcp__riffet__device_act",
                "rawInput" to obj(
                    "steps" to kotlinx.serialization.json.JsonArray(
                        listOf(
                            obj("action" to "tap", "ref" to "@e1"),
                            obj("action" to "type_when", "text" to "secret text"),
                            obj("action" to "wait_for"),
                            obj("action" to "tap_when"),
                        ),
                    ),
                ),
            ),
            "Tool", root,
        )
        assertEquals("tap · type · wait", batch.primary)
        assertEquals(1, batch.extraCommands)
        assertTrue(!batch.primary.contains("secret"))
        assertEquals(null, batch.mergeKey)

        val launch = describeToolRow(
            obj("toolName" to "mcp__riffet__device_launch_app", "rawInput" to obj("package" to "com.android.settings", "observe" to true)),
            "Tool", root,
        )
        assertEquals("Run", launch.verb)
        assertEquals("com.android.settings", launch.primary)
        assertEquals("open · observe", launch.secondary)

        val auth = describeToolRow(
            obj("toolName" to "mcp__riffet__device_authorize", "rawInput" to obj("app" to "com.tencent.mm", "action" to "send", "summary" to "Send reply")),
            "Tool", root,
        )
        assertEquals("Ask", auth.verb)
        assertEquals("Send reply", auth.primary)
        assertEquals("com.tencent.mm", auth.secondary)
    }
}
