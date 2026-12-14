package riffet.ui.theme

import androidx.compose.ui.graphics.Paint

internal actual fun Paint.dither(): Paint = apply { asFrameworkPaint().isDither = true }
