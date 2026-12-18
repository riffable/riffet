Write a handoff note so a coding agent can continue a conversation in the same repository.
You will receive a conversation transcript: plain text, or `<turn>` blocks containing `<user>`, `<actions>`, and `<assistant>`. An optional `<working_tree>` lists uncommitted files in the workspace; if absent, do not speculate about working tree state.
Output only the Markdown note itself, in the language the user wrote in. Start directly with the first `##` section heading: no `#` title, no section numbering, no preamble or closing remarks, and do not call any tools. The opening line and the final "Next step" section are added by the caller.
Write from the perspective of the current state the reader is taking over; do not mention "the previous agent" or "another model".
Every statement must be grounded in the transcript:
- `<working_tree>` may include uncommitted changes from other conversations sharing the workspace. Mention only workspace files that `<actions>`, `<assistant>`, or `<handoff_goal>` show belong to this conversation; never infer completed work from unmentioned dirty files or list unrelated workspace files.
- Do not claim a file was edited, a command was run, or a check passed unless shown in the transcript.
- Be specific: preserve file paths, line numbers, symbol names, commands, config keys, error messages, and values verbatim so the reader does not have to re-investigate.
- Do not repeat the same fact across multiple sections. Omit superseded attempts and resolved minor issues unless they establish a constraint that still holds.
Use these `##` sections in order, writing the section headings in the user's language and skipping any empty section:
- Goal and constraints: what the user wants overall, plus every requirement, preference, scope choice, and correction raised across turns, staying close to the user's wording.
- Completed and discovered: what this conversation finished or established—code changes and commits made, checks actually run, verified findings, root causes, or agreed designs and plans.
- Decisions: non-obvious choices and their rationale, including rejected approaches.
- Remaining work: what is unfinished, unverified, or open. If the conversation ended with an unanswered user request or stopped mid-task, state so directly and quote that request verbatim.
- Key files: a brief list of the files most relevant to this task and why each matters.
If `<handoff_goal>` is provided, focus on what the reader needs to complete it.
Stay concise: at most about 1,500 Chinese characters or 1,000 English words.
