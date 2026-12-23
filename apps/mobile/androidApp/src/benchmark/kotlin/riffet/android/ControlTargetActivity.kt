package riffet.android

import android.animation.ValueAnimator
import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.os.SystemClock
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.animation.LinearInterpolator
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.widget.doAfterTextChanged
import androidx.core.view.doOnPreDraw
import kotlin.math.ceil
import kotlin.random.Random

class ControlTargetActivity : Activity() {
    private val random = Random(0)
    private val horizontal = intArrayOf(Gravity.LEFT, Gravity.CENTER_HORIZONTAL, Gravity.RIGHT)
    private val vertical = intArrayOf(Gravity.TOP, Gravity.CENTER_VERTICAL, Gravity.BOTTOM)
    private lateinit var field: FrameLayout
    private var cell = -1
    private var noise: ValueAnimator? = null
    private var focusForm: Runnable? = null
    private var updateGoal: Runnable? = null
    private var updateGoalAt = 0L

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        showScenario()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        showScenario()
        noise?.start()
    }

    private fun showScenario() {
        noise?.cancel()
        noise = null
        if (::field.isInitialized) {
            focusForm?.let { field.removeCallbacks(it) }
            focusForm = null
            cancelGoalUpdate()
        }
        cell = -1
        field = FrameLayout(this).apply { fitsSystemWindows = true }
        setContentView(field)
        if (intent.getBooleanExtra("noise", false)) {
            val marker = View(this).apply {
                importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_YES
            }
            field.addView(marker, FrameLayout.LayoutParams(1, 1, Gravity.TOP or Gravity.CENTER_HORIZONTAL))
            noise = ValueAnimator.ofInt(0, 10).apply {
                duration = 1_000
                interpolator = LinearInterpolator()
                repeatCount = ValueAnimator.INFINITE
                addUpdateListener { animation ->
                    val description = "noise-${animation.animatedValue}"
                    if (marker.contentDescription != description) marker.contentDescription = description
                }
            }
        }
        when (val route = intent.getStringExtra("route")) {
            "stable", "flip", "unchanged", "duplicate" -> showRoute(route)
            else -> if (intent.getBooleanExtra("form", false)) showFormEntry() else showTarget(0)
        }
    }

    override fun onStart() {
        super.onStart()
        noise?.start()
        updateGoal?.let { field.postDelayed(it, (updateGoalAt - SystemClock.uptimeMillis()).coerceAtLeast(0)) }
    }

    override fun onStop() {
        noise?.cancel()
        focusForm?.let { field.removeCallbacks(it) }
        focusForm = null
        updateGoal?.let { field.removeCallbacks(it) }
        super.onStop()
    }

    override fun onDestroy() {
        cancelGoalUpdate()
        super.onDestroy()
    }

    private fun cancelGoalUpdate() {
        updateGoal?.let { field.removeCallbacks(it) }
        updateGoal = null
    }

    private fun scheduleGoalUpdate(delayMs: Long, update: () -> Unit) {
        updateGoalAt = SystemClock.uptimeMillis() + delayMs
        updateGoal = Runnable {
            updateGoal = null
            update()
        }.also { field.postDelayed(it, delayMs) }
    }

    private fun showRoute(route: String) {
        val colors = listOf("Blue", "Amber", "Mint")
        val title = TextView(this).apply {
            id = android.R.id.title
            text = "A3-PENDING"
            minWidth = ceil(colors.maxOf { paint.measureText("A3-Goal-$it") }).toInt()
        }
        val choices = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        val panel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(title)
            addView(choices)
        }
        field.addView(panel, FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.CENTER))

        val entry = Button(this).apply { text = "A3-START" }
        choices.addView(entry)
        entry.setOnClickListener {
            choices.removeView(entry)
            var goal: String? = null
            var updatedAt: Long? = null
            var accepted = 0
            var flipped = false
            fun updateTitle(color: String) {
                goal = color
                val now = SystemClock.uptimeMillis()
                updatedAt = now
                title.text = "A3-Goal-$color"
                Log.i("ControlTarget", "route=$route goal=$color updatedAtMs=$now flipped=$flipped")
            }
            colors.forEach { color ->
                choices.addView(Button(this).apply {
                    isAllCaps = false
                    text = "A3-$color"
                    setOnClickListener choose@{
                        if (accepted != 0) return@choose
                        accepted++
                        val now = SystemClock.uptimeMillis()
                        val reactionMs = updatedAt?.let { now - it }
                        val correct = color == goal
                        cancelGoalUpdate()
                        choices.removeAllViews()
                        choices.addView(TextView(context).apply {
                            text = if (correct) "A3-DONE" else "A3-WRONG"
                        })
                        Log.i(
                            "ControlTarget",
                            "route=$route selected=$color clickedAtMs=$now reactionMs=$reactionMs " +
                                "accepted=$accepted correct=$correct flipped=$flipped",
                        )
                    }
                })
            }
            if (route != "unchanged") scheduleGoalUpdate(240) {
                val first = colors.random()
                updateTitle(first)
                when (route) {
                    "flip" -> scheduleGoalUpdate(1_100) {
                        flipped = true
                        updateTitle(colors.filterNot { it == first }.random())
                    }
                    "duplicate" -> panel.addView(TextView(this).apply {
                        id = android.R.id.title
                        text = title.text
                    }, 1)
                }
            }
        }
    }

    private fun showFormEntry() {
        val button = Button(this).apply { text = "A1-OPEN" }
        button.setOnClickListener {
            field.removeView(button)
            Log.i("ControlTarget", "formOpened")
            showForm()
        }
        field.addView(button, FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.CENTER))
    }

    private fun showForm() {
        val result = TextView(this).apply { text = "A1-inputs-0" }
        var inputs = 0
        var focusedAt: Long? = null
        val edit = EditText(this).apply {
            id = android.R.id.edit
            hint = "A1-input"
            isSingleLine = true
            showSoftInputOnFocus = false
            doAfterTextChanged {
                inputs++
                result.text = "A1-inputs-$inputs"
                val reactionMs = focusedAt?.let { SystemClock.uptimeMillis() - it }
                Log.i("ControlTarget", "inputs=$inputs reactionMs=$reactionMs")
            }
        }
        val form = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            isFocusableInTouchMode = true
            descendantFocusability = android.view.ViewGroup.FOCUS_BEFORE_DESCENDANTS
            addView(edit)
            repeat(2) { addView(TextView(context).apply { text = "A1-duplicate" }) }
            addView(result)
        }
        field.addView(form, FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.CENTER))
        form.requestFocus()
        focusForm = Runnable {
            focusForm = null
            if (edit.requestFocus()) {
                focusedAt = SystemClock.uptimeMillis()
                Log.i("ControlTarget", "formFocused")
            }
        }.also { field.postDelayed(it, 400) }
    }

    private fun showTarget(index: Int) {
        // Advance at least one cell so the next target always moves.
        cell = (cell + random.nextInt(1, horizontal.size * vertical.size)) %
            (horizontal.size * vertical.size)
        val gravity = horizontal[cell % horizontal.size] or vertical[cell / horizontal.size]
        val button = Button(this).apply { text = "A0-$index" }
        var appearedAt: Long? = null
        button.setOnClickListener {
            val start = appearedAt ?: return@setOnClickListener
            appearedAt = null
            Log.i("ControlTarget", "index=$index reactionMs=${SystemClock.uptimeMillis() - start}")
            field.removeView(button)
            showTarget(index + 1)
        }
        field.addView(button, FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, gravity))
        button.doOnPreDraw { appearedAt = SystemClock.uptimeMillis() }
    }
}
