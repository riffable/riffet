package riffet.android

import android.content.Context
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.TextView
import riffet.shared.AppLanguages
import riffet.shared.R

/**
 * Slim status-bar pill attached via `TYPE_ACCESSIBILITY_OVERLAY` while screen control runs
 * (docs/DEVICES.md §5). Doubles as the touch-takeover watcher: tapping the pill or anywhere outside
 * stops control immediately, without requiring `SYSTEM_ALERT_WINDOW` or adding a second overlay.
 */
internal object ScreenControlCapsule {
    private const val BG_COLOR = 0xE614171A.toInt()
    private const val BORDER_COLOR = 0x29FFFFFF
    private const val DOT_COLOR = 0xFF10B981.toInt()
    private const val TEXT_COLOR = 0xFFF5F7FA.toInt()

    fun create(rawContext: Context): Pair<View, WindowManager.LayoutParams> {
        val context = AppLanguages.localize(rawContext)
        val density = context.resources.displayMetrics.density
        fun dp(v: Float): Int = (v * density + 0.5f).toInt()

        val pill = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(10f), dp(4f), dp(10f), dp(4f))
            elevation = dp(4f).toFloat()
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dp(999f).toFloat()
                setColor(BG_COLOR)
                setStroke(dp(1f), BORDER_COLOR)
            }
        }

        val dot = View(context).apply {
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(DOT_COLOR)
            }
            layoutParams = LinearLayout.LayoutParams(dp(6f), dp(6f)).apply {
                marginEnd = dp(6f)
            }
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        }

        val label = TextView(context).apply {
            text = "Riffet · ${context.getString(R.string.host_device_control_stop)}"
            setTextColor(TEXT_COLOR)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            includeFontPadding = false
            maxLines = 1
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        }

        pill.addView(dot)
        pill.addView(label)

        val params = WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or
                WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
            y = dp(4f)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_NEVER
            }
        }
        return pill to params
    }
}
