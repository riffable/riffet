package riffet.ui.theme

import androidx.compose.ui.graphics.Paint
import androidx.compose.ui.graphics.skiaPaint

internal actual fun Paint.dither(): Paint = apply { skiaPaint.isDither = true }
