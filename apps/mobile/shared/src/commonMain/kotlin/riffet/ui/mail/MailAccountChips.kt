package riffet.ui.mail

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import riffet.contracts.MailAccount
import riffet.ui.design.ChipButton
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.gesture.horizontalSwipeChild

@Composable
internal fun AccountChipStrip(
    accounts: List<MailAccount>,
    activeId: String?,
    onSelect: (String) -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    LazyRow(
        modifier = Modifier.fillMaxWidth().horizontalSwipeChild(),
        contentPadding = PaddingValues(horizontal = metrics.pageInset, vertical = metrics.controlInset / 2),
        horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2),
    ) {
        items(accounts, key = { it.id }) { account ->
            ChipButton(
                label = account.email.ifBlank { account.displayName.orEmpty() },
                active = account.id == activeId,
                trailingIcon = null,
                onClick = { onSelect(account.id) },
            )
        }
    }
}
