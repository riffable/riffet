// Static selector / fastQuery guidance returned by `reflex_help`. The grammar here mirrors the clean-room
// parser in apps/mobile/plugins/reflex (Selector.kt); keep the two in sync when the device grammar changes.

export const REFLEX_HELP = `# Reflex selector & fastQuery guide

Reflex matches Android accessibility nodes with a small GKD-core-compatible selector subset. Rules you propose are saved on the phone as **draft, disabled and unapproved**; the owner must approve and enable them in the Riffet app on the device before they act.

## Selector grammar

\`\`\`
selector := step (combinator step)*
step     := type? ('[' boolean-expr ']')* '@'?
boolean  := or ('||' or)*
or       := and ('&&' and)*
atom     := attr op value
\`\`\`

- Chain left to right. Combinators: \`>\` direct child, \`<<\` any ancestor, \`<\` parent, \`+\` next sibling, \`-\` previous sibling.
- Trailing \`@\` marks the node to click when a chain matches; without it the last step is the target.
- Several \`[...]\` groups on one step are AND-ed; inside a group use \`&&\` / \`||\`.

## Operators

\`=\` equal · \`!=\` not equal · \`*=\` contains · \`^=\` starts with · \`$=\` ends with · \`~=\` regular expression · \`>\` \`<\` \`>=\` \`<=\` numeric.

## Attributes

\`text\`, \`desc\` (content description), \`id\`/\`vid\` (full resource id or \`:id/\` suffix), \`name\`/\`class\` (full or simple class name), \`clickable\`, \`longClickable\`, \`enabled\`, \`visible\`, \`depth\`, \`index\`, \`width\`, \`height\`, \`checkable\`, \`checked\`, \`scrollable\`. Boolean/numeric attributes compare as strings/numbers.

## Examples

- Skip a "跳过" button: \`[text*="跳过"]@\`
- Confirm dialog button by id: \`[id="com.app:id/confirm"]@\`
- Any ancestor row containing the title, then its clickable child: \`[text="领取"] << [clickable=true]@\`
- Regex + exclusion: \`[text~="^(跳过|skip)"]\` with \`excludeMatches: ["[text*=\"广告\"]"]\`

## Writing fastQuery rules

A rule's \`matches\` are selectors that must all hit (AND); \`anyMatches\` are alternatives (OR); any \`excludeMatches\` hit vetoes the rule. \`fastQuery: true\` (default) resolves flat, single-segment selectors with a literal \`id\`/\`text\` anchor in O(1) against the page index — prefer one strong literal anchor and keep chains out of the fast path. Relational chains (\`>\`, \`<<\`, siblings) and regex fall back to a full tree query, which is slower and runs only after the debounced signal.

Good draft rules:
1. Call \`reflex_snapshot\` first and copy the exact \`text\`/\`desc\`/\`viewId\` from the node tree.
2. Anchor on a stable resource id or exact text; avoid index/position-only matches.
3. Scope with \`appIds\` (package names) and, when needed, \`activityIds\`.
4. Set a sane \`cdMs\` cooldown (e.g. 500–2000) and \`actionMaximum\` to bound repeats.
5. Propose with \`reflex_propose_rule\`, then ask the owner to approve on the phone.
`;
