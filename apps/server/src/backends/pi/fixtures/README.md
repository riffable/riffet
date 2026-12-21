# Pi session recordings

Sanitized, versioned Pi session-tree recordings, replayed by
[`../recordings.test.ts`](../recordings.test.ts).

Layout: `session/<cliVersion>/<scenario>.jsonl`. The first line is the `session` header; following
lines are append-only `message` entries linked by `parentId`. Files are LF-terminated because the
parser treats only newline-committed lines as entries. The test runs each file through
`parsePiTranscript` + `projectPiChain` and `PiTranscriptSource` into an in-memory journal.

Fixtures are synthetic and sanitized: paths use `/workspace/project`, ids are fixed placeholders, and
no real host, user, email or internal address appears.
