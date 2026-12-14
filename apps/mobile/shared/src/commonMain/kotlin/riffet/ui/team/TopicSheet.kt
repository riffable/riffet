package riffet.ui.team

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.AgentMember
import riffet.contracts.Session
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.icons.RiffetIcons
import riffet.ui.pickers.LocalPickerHost
import riffet.ui.pickers.OptionRow
import riffet.ui.pickers.PickerPage
import riffet.ui.pickers.PickerSheetFrame
import riffet.ui.pickers.SheetBarAction
import riffet.ui.sessionlist.activityAt
import riffet.ui.sessionlist.dayTimeLabel
import riffet.ui.timeline.localDayStart
import riffet.ui.timeline.rememberTickingNow
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.team_new_topic

/**
 * Every topic of a fresh member by latest activity, the shown one checked (mobile.md §9.12): the member's name as the
 * title and + for a new topic in the header's one slot; a row is the topic's title on one line and its time.
 */
@Composable
internal fun TopicSheet(
    member: AgentMember,
    topics: List<Session>,
    shown: Session?,
    onPick: (Session) -> Unit,
    onNewTopic: () -> Unit,
    onDismiss: () -> Unit,
) {
    PickerSheetFrame(onDismiss = onDismiss) {
        val host = LocalPickerHost.current
        val metrics = LocalInterfaceStyle.current.metrics
        val now = rememberTickingNow(active = true, intervalMillis = 60_000L)
        val dayStart = localDayStart(now)
        val newTopic = stringResource(Res.string.team_new_topic)
        PickerPage(title = member.name, actions = {
            SheetBarAction(RiffetIcons.Plus, newTopic) {
                onNewTopic()
                host?.dismiss?.invoke()
            }
        }) {
            Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(bottom = metrics.controlInset / 2)) {
                topics.forEach { topic ->
                    OptionRow(
                        label = topic.shownTitle,
                        selected = topic.id == shown?.id,
                        value = dayTimeLabel(activityAt(topic), now, dayStart),
                        onClick = {
                            onPick(topic)
                            host?.dismiss?.invoke()
                        },
                    )
                }
            }
        }
    }
}
