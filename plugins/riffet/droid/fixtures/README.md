# Droid protocol recordings

Sanitized, versioned JSON-RPC frame recordings for the Factory Droid backend, replayed by
[`../recordings.test.ts`](../recordings.test.ts).

Layout: `protocol/<cliVersion>/<scenario>.json`. Each file holds an ordered `frames` array:
`create_message` notifications (the `message` is the protocol shape `messageFromProtocol` reads),
`tool_result` notifications, `agent_turn_completed` outcomes, and `droid.request_permission` requests.
The test projects frames through `events.ts` and `permissionInteraction`.

Fixtures are synthetic and sanitized: paths use `/workspace/project`, ids are fixed placeholders, and
no real host, user, email or internal address appears.
