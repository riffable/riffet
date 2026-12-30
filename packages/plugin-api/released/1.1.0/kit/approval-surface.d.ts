/**
 * Vendor-neutral description of one CLI family's approval surfaces.
 *
 * The kernel's terminal dialog parser recognizes decisions by their shape (a horizontal rule, a
 * question, one focused option list). A driver that draws taller, batched approvals — with a header
 * the viewport scrolls past, a page counter, or a rejection feedback prompt — declares the wording
 * markers here. The kernel never names a vendor or hardcodes its titles; the plugin owns these
 * patterns and passes the spec through its backend descriptor.
 *
 * Every field is optional: a spec with none of the markers only enables the shape-based parsing.
 */
export interface ApprovalSurfaceSpec {
    /**
     * Titles that identify this family's approval dialogs, matched against a title line or a whole
     * screen (use the `m` flag so a title line anywhere in a capture matches). The same test drives
     * scrollback recovery and post-answer completion handling.
     */
    readonly approvalTitle?: RegExp;
    /**
     * Exact title of a file-write approval whose preview line is a path followed by `+added -removed`
     * counts. Enables path/target matching across the scrollback boundary.
     */
    readonly writeTitle?: string;
    /**
     * Parses the preview path from a `path +N -M` line; capture group 1 must be the path. When absent,
     * the whole preview line is treated as the path.
     */
    readonly writePreview?: RegExp;
    /**
     * Parses the operation target from the detail lines under a {@link writeTitle} (e.g. `in <path>`);
     * capture group 1 is the target. Absent when the title has no target line.
     */
    readonly writeTarget?: RegExp;
    /** Pattern matching a batch header line such as `Approval 1 of 6`; capture-free. */
    readonly batchLabel?: RegExp;
    /** Exact line that switches between approval pages (`←/→ to switch approval`). */
    readonly switchHint?: string;
    /** Exact trailing footer line to discard before locating the dialog's closing rule. */
    readonly reviewFooter?: string;
    /**
     * Prompt opened after a rejection that an empty Enter dismisses. Tested against a captured screen
     * only while the current dialog is an {@link approvalTitle} match.
     */
    readonly feedbackPrompt?: RegExp;
}
