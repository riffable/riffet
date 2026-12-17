package riffet.android

import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.TextView
import riffet.shared.AppLog
import riffet.shared.DeviceStop
import kotlin.math.abs

/**
 * Minimal floating capsule rendered via `TYPE_ACCESSIBILITY_OVERLAY` (docs/MOBILE-PLUGINS.md §1.6).
 * Requires ZERO `SYSTEM_ALERT_WINDOW` permission because it rides on the bound
 * [RiffetAccessibilityService]. Provides one-tap emergency stop and one-tap snapshot push.
 */
internal object FloatingCapsuleOverlay {
    private const val TAG = "capsule"
    private val main = Handler(Looper.getMainLooper())
    private var rootView: View? = null
    private var expanded = false

    fun show(onSnapshot: () -> Unit) {
        val service = RiffetAccessibilityService.instance.value ?: return
        main.post {
            if (rootView != null) return@post
            val wm = service.getSystemService(WindowManager::class.java) ?: return@post
            val density = service.resources.displayMetrics.density
            fun dp(v: Int) = (v * density).toInt()

            val container = LinearLayout(service).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(dp(10), dp(6), dp(10), dp(6))
                background = GradientDrawable().apply {
                    setColor(Color.argb(225, 22, 26, 36))
                    cornerRadius = dp(20).toFloat()
                    setStroke(dp(1), Color.argb(90, 255, 255, 255))
                }
            }

            val badge = TextView(service).apply {
                text = "R"
                setTextColor(Color.WHITE)
                textSize = 13f
                setPadding(dp(4), 0, dp(4), 0)
            }

            val actionsRow = LinearLayout(service).apply {
                orientation = LinearLayout.HORIZONTAL
                visibility = View.GONE
            }

            val snapBtn = TextView(service).apply {
                text = "快照"
                setTextColor(Color.rgb(147, 197, 253))
                textSize = 12f
                setPadding(dp(8), dp(2), dp(8), dp(2))
                setOnClickListener {
                    expanded = false
                    actionsRow.visibility = View.GONE
                    onSnapshot()
                }
            }

            val stopBtn = TextView(service).apply {
                text = "急停"
                setTextColor(Color.rgb(252, 165, 165))
                textSize = 12f
                setPadding(dp(8), dp(2), dp(4), dp(2))
                setOnClickListener {
                    DeviceStop.stop()
                    expanded = false
                    actionsRow.visibility = View.GONE
                    AppLog.log(TAG, "emergency stop triggered from capsule")
                }
            }

            actionsRow.addView(snapBtn)
            actionsRow.addView(stopBtn)
            container.addView(badge)
            container.addView(actionsRow)

            val params = WindowManager.LayoutParams(
                WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                PixelFormat.TRANSLUCENT,
            ).apply {
                gravity = Gravity.TOP or Gravity.END
                x = dp(12)
                y = dp(180)
            }

            var downX = 0f
            var downY = 0f
            var startX = 0
            var startY = 0
            var moved = false
            badge.setOnTouchListener { _, event ->
                when (event.actionMasked) {
                    MotionEvent.ACTION_DOWN -> {
                        downX = event.rawX; downY = event.rawY
                        startX = params.x; startY = params.y
                        moved = false
                        true
                    }
                    MotionEvent.ACTION_MOVE -> {
                        val dx = (downX - event.rawX).toInt()
                        val dy = (event.rawY - downY).toInt()
                        if (abs(dx) > dp(4) || abs(dy) > dp(4)) moved = true
                        if (moved) {
                            params.x = (startX + dx).coerceAtLeast(0)
                            params.y = (startY + dy).coerceAtLeast(dp(40))
                            runCatching { wm.updateViewLayout(container, params) }
                        }
                        true
                    }
                    MotionEvent.ACTION_UP -> {
                        if (!moved) {
                            expanded = !expanded
                            actionsRow.visibility = if (expanded) View.VISIBLE else View.GONE
                        }
                        true
                    }
                    else -> false
                }
            }

            runCatching {
                wm.addView(container, params)
                rootView = container
                AppLog.log(TAG, "capsule shown")
            }.onFailure { err ->
                AppLog.log(TAG, "capsule unavailable: ${err.message}")
            }
        }
    }

    fun hide() {
        main.post {
            val view = rootView ?: return@post
            val service = RiffetAccessibilityService.instance.value
            runCatching { service?.getSystemService(WindowManager::class.java)?.removeView(view) }
            rootView = null
            expanded = false
        }
    }
}
