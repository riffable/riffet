package riffet.ui.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.stringResource
import riffet.shared.DeviceControl
import riffet.shared.DevicePlatform
import riffet.ui.design.GroupRow
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.RiffetButton
import riffet.ui.design.RiffetTextField
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet_mobile.shared.generated.resources.*

/**
 * Full-page Wireless Debugging setup and background virtual-display control.
 *
 * Designed around Android's actual pairing constraint: leaving Android's "Pair device with pairing
 * code" dialog cancels the pairing port, so Step 1 arms a background discovery + notification
 * `RemoteInput` reply before opening Developer options, while Step 2 also supports manual entry
 * (e.g. split screen). Only shows Start/Stop once paired.
 */
@Composable
internal fun WirelessDebuggingSection() {
    val platform = DeviceControl.platform ?: return
    WirelessDebuggingBody(platform)
}

@Composable
private fun WirelessDebuggingBody(platform: DevicePlatform) {
    val scope = rememberCoroutineScope()
    val state by platform.state.collectAsState()
    val status = state.wirelessT2
    val colors = LocalRiffetColors.current
    val metrics = LocalInterfaceStyle.current.metrics

    var pairingPortText by remember { mutableStateOf("") }
    var pairingCodeText by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var localError by remember { mutableStateOf<String?>(null) }

    val focused = LocalWindowInfo.current.isWindowFocused
    LaunchedEffect(focused) { if (focused) platform.refresh() }

    DisposableEffect(platform) {
        platform.startWirelessDiscovery()
        onDispose { platform.stopWirelessDiscovery() }
    }

    LaunchedEffect(status.pairingPort) {
        val detected = status.pairingPort
        if (detected != null) {
            pairingPortText = detected.toString()
        }
    }

    // Clear stale manual code once pairing completes (for example via the notification reply).
    LaunchedEffect(status.paired) {
        if (status.paired) {
            pairingCodeText = ""
            localError = null
        }
    }

    val effectivePairingPort = status.pairingPort ?: pairingPortText.toIntOrNull()?.takeIf { it in 1..65535 }
    val digits = pairingCodeText.filter(Char::isDigit)
    val canPair = !busy && effectivePairingPort != null && digits.length == 6
    val bannerMessage = localError?.takeIf { it.isNotBlank() } ?: status.detail?.takeIf { it.isNotBlank() }
    val running = status.phase == "READY"
    val paired = status.paired || running

    if (bannerMessage != null) {
        PageBanner(bannerMessage, SettingsNoticeKind.ERROR)
        Spacer(Modifier.height(12.dp))
    }

    // 1. Current status card
    SettingsGroup(stringResource(Res.string.settings_device_wireless_status_group)) {
        val statusValue = when {
            running -> stringResource(Res.string.settings_device_wireless_running, status.displayId ?: 0)
            paired && status.connectPort != null -> stringResource(Res.string.settings_device_wireless_ready)
            paired -> stringResource(Res.string.settings_device_wireless_paired_off)
            else -> stringResource(Res.string.settings_device_wireless_unpaired)
        }
        GroupRow(
            stringResource(Res.string.settings_device_virtual_screen),
            value = statusValue,
        )
    }

    if (!paired) {
        // 2a. Guided pairing steps (unpaired)
        SettingsGroup(stringResource(Res.string.settings_device_wireless_step1_group)) {
            GroupRow(
                stringResource(Res.string.settings_device_wireless_step1_item1),
                leading = { WirelessStepIndex(1) },
            )
            GroupRow(
                stringResource(Res.string.settings_device_wireless_step1_item2),
                leading = { WirelessStepIndex(2) },
            )
            GroupRow(
                stringResource(Res.string.settings_device_wireless_step1_item3),
                leading = {
                    if (status.pairingPort != null) WirelessStepCheck() else WirelessStepIndex(3)
                },
            )
        }
        Spacer(Modifier.height(12.dp))
        RiffetButton(
            text = stringResource(Res.string.settings_device_wireless_go_dev),
            onClick = {
                localError = null
                platform.beginWirelessPairing()
            },
            primary = status.pairingPort == null,
            modifier = Modifier.fillMaxWidth(),
        )

        Spacer(Modifier.height(20.dp))

        // 2b. Manual / split-screen code entry card
        SettingsGroup(stringResource(Res.string.settings_device_wireless_step2_group)) {
            Column(
                modifier = Modifier.fillMaxWidth().padding(metrics.rowPadding),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                SettingsStatusLine(
                    text = if (status.pairingPort != null) {
                        stringResource(Res.string.settings_device_wireless_port_detected, status.pairingPort!!)
                    } else {
                        stringResource(Res.string.settings_device_wireless_port_waiting)
                    },
                    tone = if (status.pairingPort != null) colors.success else colors.fg3,
                )
                RiffetTextField(
                    value = pairingCodeText,
                    onValueChange = {
                        pairingCodeText = it.filter(Char::isDigit).take(6)
                        localError = null
                    },
                    label = { Text(stringResource(Res.string.pairing_code)) },
                    placeholder = stringResource(Res.string.settings_device_wireless_code_placeholder),
                    mono = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                )
                if (status.pairingPort == null) {
                    RiffetTextField(
                        value = pairingPortText,
                        onValueChange = {
                            pairingPortText = it.filter(Char::isDigit).take(5)
                            localError = null
                        },
                        label = { Text(stringResource(Res.string.settings_device_wireless_pair_port)) },
                        placeholder = stringResource(Res.string.settings_device_wireless_port_placeholder),
                        mono = true,
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                    )
                }
                RiffetButton(
                    text = if (busy) stringResource(Res.string.settings_device_wireless_pairing) else stringResource(Res.string.settings_device_wireless_pair),
                    onClick = {
                        val port = effectivePairingPort ?: return@RiffetButton
                        scope.launch {
                            busy = true
                            localError = null
                            try {
                                localError = platform.pairWirelessAdb(port, digits)
                            } catch (cancellation: CancellationException) {
                                throw cancellation
                            } catch (failure: Throwable) {
                                localError = failure.message
                            } finally {
                                busy = false
                            }
                        }
                    },
                    enabled = canPair,
                    primary = status.pairingPort != null,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
        SettingsFootnote(stringResource(Res.string.settings_device_wireless_note))
    } else {
        // 3. Paired: clean virtual display control
        Spacer(Modifier.height(12.dp))
        when {
            running -> {
                RiffetButton(
                    text = stringResource(Res.string.settings_device_wireless_stop_full),
                    onClick = {
                        localError = null
                        platform.stopWirelessT2()
                    },
                    danger = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            status.connectPort != null -> {
                RiffetButton(
                    text = if (busy) stringResource(Res.string.settings_device_wireless_starting) else stringResource(Res.string.settings_device_wireless_start_full),
                    onClick = {
                        scope.launch {
                            busy = true
                            localError = null
                            try {
                                localError = platform.startWirelessT2(status.connectPort)
                            } catch (cancellation: CancellationException) {
                                throw cancellation
                            } catch (failure: Throwable) {
                                localError = failure.message
                            } finally {
                                busy = false
                            }
                        }
                    },
                    enabled = !busy,
                    primary = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            else -> {
                RiffetButton(
                    text = stringResource(Res.string.settings_device_wireless_enable_sys),
                    onClick = {
                        localError = null
                        platform.openDeveloperOptions()
                    },
                    primary = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }

        Spacer(Modifier.height(20.dp))
        SettingsGroup(stringResource(Res.string.settings_device_wireless_manage_group)) {
            GroupRow(
                stringResource(Res.string.settings_device_wireless_dev_options),
                chevron = true,
                onClick = { platform.openDeveloperOptions() },
            )
            GroupRow(
                stringResource(Res.string.settings_device_wireless_repair),
                chevron = true,
                onClick = {
                    localError = null
                    pairingCodeText = ""
                    platform.resetWirelessPairing()
                },
            )
        }
        SettingsFootnote(stringResource(Res.string.settings_device_wireless_paired_note))
    }
}

@Composable
private fun WirelessStepIndex(number: Int) {
    Text(
        number.toString(),
        style = LocalRiffetTypography.current.row,
        color = LocalRiffetColors.current.fg3,
    )
}

@Composable
private fun WirelessStepCheck() {
    Icon(
        RiffetIcons.Check,
        contentDescription = null,
        tint = LocalRiffetColors.current.success,
        modifier = Modifier.size(LocalInterfaceStyle.current.metrics.iconSize),
    )
}
