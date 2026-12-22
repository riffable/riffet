package riffet.ui.pickers

import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.ui.semantics.Role
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.Alignment
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.stringResource
import riffet_mobile.shared.generated.resources.*
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.Modifier
import riffet.contracts.AccountUsage
import riffet.contracts.AccountUsageDetails
import riffet.contracts.AccountUsageInvalidation
import riffet.contracts.NativeBackendUsage
import riffet.contracts.ModelQuota
import riffet.contracts.ModelStatus
import riffet.contracts.UsageWindow
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.timeline.platformNowMillis
import riffet.ui.timeline.platformUtcOffsetMillis

/*
 * Port of `apps/web/src/lib/usage.ts`: the words the model list uses for a provider's quota and load.
 * The strings are the web's, so both clients say the same thing about the same account.
 */

/** A model's quota and load, as short figures after its name; nothing when neither was reported. */
@Composable
internal fun ModelStatusTags(status: ModelStatus?, catalogRate: Double? = null) {
    val metrics = LocalInterfaceStyle.current.metrics
    val rate = formatCostMultiplier(status?.costMultiplier) ?: formatCostMultiplier(catalogRate)
    if (status == null && rate == null) return
    val colors = LocalRiffetColors.current
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2)) {
        status?.quota?.let { quota ->
            QuotaTag(quotaLabel(quota), when {
                quota.depleted -> colors.danger
                quota.remaining == null && remainingPercent(quota.usedPercent) < LOW_QUOTA_LEFT -> colors.warning
                else -> colors.fg3
            })
        }
        // The daily allowance is its own window: a depleted daily quota lowers priority while the
        // shared weekly quota above can still have room.
        status?.dailyQuota?.let { daily ->
            QuotaTag(dailyQuotaLabel(daily), colors.fg3)
            if (daily.depleted) QuotaTag(dailyQuotaLowPriorityLabel(), colors.fg3)
        }
        if (status != null && quotaUnavailable(status)) QuotaTag(quotaUnavailableLabel(), colors.fg3)
        status?.loadPercent?.let { load ->
            QuotaTag("Load $load%", when (loadTone(load)) {
                LoadTone.DANGER -> colors.danger
                LoadTone.WARNING -> colors.warning
                LoadTone.MUTED -> colors.fg3
            })
        }
        if (rate != null) QuotaTag(rate, colors.fg3)
    }
}

@Composable
private fun QuotaTag(text: String, color: androidx.compose.ui.graphics.Color) {
    Text(text = text, style = LocalRiffetTypography.current.caption, color = color, maxLines = 1)
}

/**
 * The account's quota as one weak surface over the panel's parameters: one row per metered window
 * showing name, reset time and remaining share, with the provider's amount and supplemental
 * balance when known. Fixed at the bottom with the provider's settings.
 */
@Composable
internal fun AccountQuotaStrip(account: AccountUsage, modifier: Modifier = Modifier) {
    if (!hasAccountQuota(account)) return
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val surfaces = LocalRiffetSurfaces.current
    val now = platformNowMillis()
    val hasZeroWindow = account.windows.any { remainingPercent(it.usedPercent) <= 0 }
    val shape = RoundedCornerShape(metrics.controlRadius)
    val bg = surfaces.press.copy(alpha = surfaces.press.alpha / 2)
    if (account.windows.isNotEmpty()) {
        Column(
            modifier
                .fillMaxWidth()
                .clip(shape)
                .background(bg)
                .padding(horizontal = metrics.rowPadding * 3 / 4, vertical = metrics.controlInset / 2),
            verticalArrangement = Arrangement.spacedBy(metrics.controlInset / 3),
        ) {
            if (account.limitReached && !hasZeroWindow) {
                Text(stringResource(Res.string.pmodel_limit_reached), style = typography.caption.copy(fontWeight = FontWeight.Medium), color = colors.danger, maxLines = 1)
            }
            account.windows.forEach { window ->
                val left = remainingPercent(window.usedPercent)
                val tone = when {
                    left <= 0 -> colors.danger
                    left < LOW_QUOTA_LEFT -> colors.warning
                    else -> colors.fg2
                }
                val reset = resetLabel(window.resetsAt, now, ::platformUtcOffsetMillis)
                Row(
                    Modifier.fillMaxWidth().semantics(mergeDescendants = true) {},
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
                ) {
                    Text(windowName(window.windowMinutes), style = typography.caption, color = colors.fg3, maxLines = 1)
                    Spacer(Modifier.weight(1f))
                    if (reset != null) Text(reset, style = typography.caption, color = colors.fg4, maxLines = 1)
                    Text(
                        "$left%",
                        style = typography.caption.copy(fontWeight = FontWeight.Medium, fontFeatureSettings = "tnum"),
                        color = tone,
                        maxLines = 1,
                        textAlign = TextAlign.End,
                        modifier = Modifier.widthIn(min = 34.dp),
                    )
                }
                formatWindowAmount(window.amount)?.let {
                    Text(it, style = typography.caption.copy(fontFeatureSettings = "tnum"), color = colors.fg3, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            accountCreditsLabel(account)?.let { label ->
                Row(
                    Modifier.fillMaxWidth().semantics(mergeDescendants = true) {},
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(stringResource(Res.string.pmodel_balance), style = typography.caption, color = colors.fg3, maxLines = 1)
                    Text(label, style = typography.caption.copy(fontFeatureSettings = "tnum"), color = colors.fg2, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
        return
    }
    Row(
        // Shaped like the parameter chips under it, half their fill: a figure to read, not a control to press.
        modifier
            .fillMaxWidth()
            .clip(shape)
            .background(bg)
            .heightIn(min = metrics.segmentedHeight)
            .padding(horizontal = metrics.rowPadding * 3 / 4),
        horizontalArrangement = Arrangement.spacedBy(metrics.rowPadding),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (account.limitReached) Text(stringResource(Res.string.pmodel_limit_reached), style = typography.caption.copy(fontWeight = FontWeight.Medium), color = colors.danger, maxLines = 1)
        else accountCreditsLabel(account)?.let { Text(it, style = typography.caption, color = colors.fg2, maxLines = 1) }
    }
}

internal val LocalOpenUsageDetails = compositionLocalOf<((AccountUsageDetails, (AccountUsageInvalidation) -> Unit) -> Unit)?> { null }

@Composable
internal fun AccountUsageSupplement(
    usage: NativeBackendUsage?,
    openDetails: (() -> Unit)?,
    modifier: Modifier = Modifier,
    settings: Boolean = false,
) {
    val items = usageSupplement(usage) { credits ->
        if (credits.unlimited) "Unlimited" else credits.balance?.takeIf { it.isFinite() }?.let { balance ->
            if (balance > 0 && balance < 0.01) "<0.01" else formatQuotaAmount(balance)
        }
    }
    if (items.isEmpty() && openDetails == null) return
    val detailLabel = stringResource(Res.string.pmodel_details)
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val gutter = metrics.controlInset / 2
    val textInset = if (settings) metrics.rowPadding else metrics.rowPadding * 3 / 4
    val press = if (openDetails != null) {
        Modifier.clip(RoundedCornerShape(metrics.controlRadius)).clickable(role = Role.Button, onClickLabel = detailLabel, onClick = openDetails)
    } else Modifier.semantics(mergeDescendants = true) {}
    Row(
        modifier.fillMaxWidth().padding(horizontal = gutter).then(press)
            .heightIn(min = if (settings || openDetails != null) maxOf(metrics.controlHeight, metrics.rowHeight) else metrics.segmentedHeight)
            .padding(horizontal = textInset - gutter),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
    ) {
        val style = if (settings) typography.bodySmall else typography.caption
        if (items.isEmpty()) Text(detailLabel, style = style, color = colors.fg2, maxLines = 1)
        items.forEach { item ->
            Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(metrics.controlInset)) {
                Text(item.label, modifier = Modifier.weight(1f), style = style, color = colors.fg3, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(item.value, style = style.copy(fontWeight = FontWeight.Medium, fontFeatureSettings = "tnum"),
                    color = colors.fg2, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}
