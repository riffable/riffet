package riffet.ui.inbox

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.RiffetNotice
import riffet.contracts.SessionQuestion
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.onTextEdit
import riffet.ui.design.RiffetButton
import riffet.ui.design.RiffetTextButton
import riffet.ui.pickers.PickerOverlay
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.inbox_answer_placeholder
import riffet_mobile.shared.generated.resources.inbox_delete
import riffet_mobile.shared.generated.resources.inbox_dismiss
import riffet_mobile.shared.generated.resources.inbox_kind_question
import riffet_mobile.shared.generated.resources.inbox_mark_read
import riffet_mobile.shared.generated.resources.inbox_open_session
import riffet_mobile.shared.generated.resources.inbox_send
import riffet_mobile.shared.generated.resources.inbox_source_agent
import riffet_mobile.shared.generated.resources.inbox_source_session
import riffet_mobile.shared.generated.resources.inbox_source_wakeup

@Composable
internal fun QuestionQuickReplySheet(
    question: SessionQuestion,
    busy: Boolean,
    onDismiss: () -> Unit,
    onAnswer: (String) -> Unit,
    onIgnore: () -> Unit,
    onOpenSession: () -> Unit,
) {
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val metrics = LocalInterfaceStyle.current.metrics
    val surfaces = LocalRiffetSurfaces.current
    val style = LocalInterfaceStyle.current
    val sender = question.senderName?.takeIf { it.isNotBlank() } ?: stringResource(Res.string.inbox_source_session)
    var draft by rememberSaveable(question.id) { mutableStateOf("") }

    PickerOverlay(
        title = stringResource(Res.string.inbox_kind_question),
        subtitle = sender,
        onDismiss = onDismiss,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = metrics.pageInset)
                .padding(bottom = metrics.sectionGap)
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(metrics.controlInset),
        ) {
            Text(text = question.text, style = typography.body, color = colors.fg)

            val options = question.options.orEmpty()
            if (options.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    options.forEach { option ->
                        val chipShape = RoundedCornerShape(style.controlRadius)
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(chipShape)
                                .background(surfaces.secondaryAction)
                                .clickable(enabled = !busy, role = Role.Button) { onAnswer(option) }
                                .padding(horizontal = metrics.groupInset, vertical = metrics.rowPadding * 3 / 4),
                        ) {
                            Text(option, style = typography.bodySmall, color = colors.fg)
                        }
                    }
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                val fieldShape = RoundedCornerShape(style.controlRadius)
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .clip(fieldShape)
                        .background(surfaces.input)
                        .border(metrics.hairlineWidth, surfaces.hairline, fieldShape)
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                ) {
                    if (draft.isEmpty()) {
                        Text(
                            stringResource(Res.string.inbox_answer_placeholder),
                            style = typography.bodySmall,
                            color = colors.fg4,
                            maxLines = 1,
                        )
                    }
                    BasicTextField(
                        value = draft,
                        onValueChange = onTextEdit { draft = it },
                        enabled = !busy,
                        textStyle = typography.bodySmall.copy(color = colors.fg),
                        cursorBrush = SolidColor(colors.accent),
                        singleLine = true,
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                        keyboardActions = KeyboardActions(onSend = {
                            val text = draft.trim()
                            if (text.isNotEmpty()) onAnswer(text)
                        }),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                RiffetButton(
                    text = stringResource(Res.string.inbox_send),
                    primary = true,
                    enabled = !busy && draft.isNotBlank(),
                    onClick = {
                        val text = draft.trim()
                        if (text.isNotEmpty()) onAnswer(text)
                    },
                )
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                RiffetTextButton(onClick = onOpenSession) {
                    Text(stringResource(Res.string.inbox_open_session))
                }
                RiffetTextButton(enabled = !busy, onClick = onIgnore) {
                    Text(stringResource(Res.string.inbox_dismiss))
                }
            }
        }
    }
}

@Composable
internal fun NoticeDetailSheet(
    notice: RiffetNotice,
    onDismiss: () -> Unit,
    onMarkRead: () -> Unit,
    onDelete: () -> Unit,
) {
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val metrics = LocalInterfaceStyle.current.metrics
    val sender = notice.senderName?.takeIf { it.isNotBlank() }
        ?: if (notice.source == "wakeup") stringResource(Res.string.inbox_source_wakeup) else stringResource(Res.string.inbox_source_agent)
    val title = notice.title?.trim()?.takeIf { it.isNotEmpty() } ?: sender

    PickerOverlay(
        title = title,
        subtitle = sender.takeIf { it != title },
        onDismiss = onDismiss,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = metrics.pageInset)
                .padding(bottom = metrics.sectionGap)
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(metrics.controlInset),
        ) {
            if (notice.body.isNotBlank()) {
                Text(text = notice.body.trim(), style = typography.body, color = colors.fg)
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.End,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (notice.readAt == null) {
                    RiffetTextButton(onClick = onMarkRead) {
                        Text(stringResource(Res.string.inbox_mark_read))
                    }
                }
                RiffetTextButton(danger = true, onClick = onDelete) {
                    Text(stringResource(Res.string.inbox_delete))
                }
            }
        }
    }
}
