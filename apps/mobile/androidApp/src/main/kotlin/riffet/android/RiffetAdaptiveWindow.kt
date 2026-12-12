package riffet.android

import android.content.res.Configuration
import androidx.activity.ComponentActivity
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.platform.LocalConfiguration
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.repeatOnLifecycle
import androidx.window.layout.FoldingFeature
import androidx.window.layout.WindowInfoTracker
import androidx.window.layout.WindowMetricsCalculator
import riffet.ui.app.AndroidShortcutHost
import riffet.ui.app.LocalAndroidShortcutHost
import riffet.ui.design.LocalRiffetWindowInfo
import riffet.ui.design.RiffetWindowFold
import riffet.ui.design.RiffetWindowInfo

/** Activity-local collection: no retained Activity or subscription after the host stops. */
@Composable
internal fun RiffetAdaptiveWindow(activity: ComponentActivity, shortcuts: AndroidShortcutHost, content: @Composable () -> Unit) {
    val configuration = LocalConfiguration.current
    val metrics = remember { WindowMetricsCalculator.getOrCreate() }
    var sample by remember(activity) { mutableStateOf<FoldSample?>(null) }
    LaunchedEffect(activity) {
        activity.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            // Extensions can emit immediately, late, or never. The initial empty value safely
            // uses current Compose constraints instead of guessing the device's physical posture.
            WindowInfoTracker.getOrCreate(activity).windowLayoutInfo(activity).collect { layout ->
                val bounds = metrics.computeCurrentWindowMetrics(activity).bounds
                val folds = layout.displayFeatures.filterIsInstance<FoldingFeature>().map { feature ->
                    val bounds = feature.bounds
                    RiffetWindowFold(
                        bounds = Rect(bounds.left.toFloat(), bounds.top.toFloat(), bounds.right.toFloat(), bounds.bottom.toFloat()),
                        vertical = feature.orientation == FoldingFeature.Orientation.VERTICAL,
                        separating = feature.isSeparating,
                        occluding = feature.occlusionType == FoldingFeature.OcclusionType.FULL,
                        halfOpened = feature.state == FoldingFeature.State.HALF_OPENED,
                    )
                }
                sample = FoldSample(bounds.width(), bounds.height(), folds)
                if (riffet.ui.state.lifecycleTraceEnabled()) {
                    riffet.ui.state.lifecycleTrace("folding features ${System.nanoTime()} ${bounds.width()}x${bounds.height()}px $folds")
                }
            }
        }
    }
    val window = remember(sample, configuration) {
        val bounds = metrics.computeCurrentWindowMetrics(activity).bounds
        RiffetWindowInfo(
            folds = sample?.takeIf { it.width == bounds.width() && it.height == bounds.height() }?.folds.orEmpty(),
            inMultiWindow = activity.isInMultiWindowMode,
            physicalKeyboard = configuration.keyboard == Configuration.KEYBOARD_QWERTY &&
                configuration.hardKeyboardHidden == Configuration.HARDKEYBOARDHIDDEN_NO,
        )
    }
    CompositionLocalProvider(LocalRiffetWindowInfo provides window, LocalAndroidShortcutHost provides shortcuts, content = content)
}

private data class FoldSample(val width: Int, val height: Int, val folds: List<RiffetWindowFold>)
