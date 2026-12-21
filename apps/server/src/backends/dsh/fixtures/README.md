# DSH journal recordings

Sanitized, versioned recordings of DSH stored-session records, replayed by
[`../recordings.test.ts`](../recordings.test.ts).

Layout: `journal/<cliVersion>/<scenario>.json`. Each file has one or more `sessions`; every session
carries the raw `records` array in the shape DSH persists (`{ type, seq, time, data }`, `seq` equal to
the record index). The test feeds these records through both `projectDshEvent` and
`DshTranscriptSource` + the journal ingest.

Fixtures are synthetic and sanitized: paths use `/workspace/project`, ids are fixed placeholders, and
no real host, user, email or internal address appears.
