package riffet.ui.plugins

/**
 * Intent/extra keys that identify one open approval (docs/design/plugin-clients.md §4.5), shared so a
 * notification built in the Android host and the screen that opens from it (in `:shared`) agree on
 * them without either depending on the other's package.
 */
object PluginApprovalIntentExtras {
    /** The entry server's origin (`serverOrigin(api.baseUrl)`), the same value session notifications carry as `EXTRA_ORIGIN`. */
    const val ORIGIN = "riffet.plugin_approval.origin"
    /** The linked server the approval is on, relative to [ORIGIN]'s connection; empty for the entry server itself. */
    const val SERVER_ID = "riffet.plugin_approval.server_id"
    const val PLUGIN_ID = "riffet.plugin_approval.plugin_id"
    const val APPROVAL_ID = "riffet.plugin_approval.id"
}
