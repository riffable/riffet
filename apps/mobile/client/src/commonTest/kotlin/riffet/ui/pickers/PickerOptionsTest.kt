package riffet.ui.pickers

import riffet.contracts.ModelConfigOption
import riffet.contracts.ModelConfigOptionValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class PickerOptionsTest {
    private fun effortOption(
        currentValue: String = "high",
        options: List<ModelConfigOptionValue> = listOf(
            ModelConfigOptionValue("low", "Low"),
            ModelConfigOptionValue("high", "High"),
        ),
    ) = ModelConfigOption(
        id = "effort",
        name = "Reasoning effort",
        category = "thought_level",
        type = "select",
        currentValue = currentValue,
        options = options,
    )

    @Test
    fun keepsNormalEffortLadder() {
        val params = paramsFromOptions(listOf(effortOption()))
        assertEquals(1, params.size)
        val param = params.single()
        assertEquals("high", param.value)
        assertEquals(ParamKind.EFFORT, paramKind(param))
    }

    @Test
    fun keepsSingleFixedEffortAsVisibleDefault() {
        // TRAE's Seed-Code family publishes an empty ladder with default_reasoning_level=high.
        val params = paramsFromOptions(listOf(
            effortOption(options = listOf(ModelConfigOptionValue("high", "High"))),
        ))
        assertEquals(1, params.size)
        val param = params.single()
        assertEquals("effort", param.id)
        assertEquals("high", param.value)
        assertEquals(1, param.options.size)
        assertEquals(ParamKind.EFFORT, paramKind(param))
    }

    @Test
    fun dropsSingleChoiceNonEffortSelect() {
        val fixedFast = ModelConfigOption(
            id = "fast",
            name = "Fast",
            category = "model_config",
            type = "select",
            currentValue = "false",
            options = listOf(ModelConfigOptionValue("false", "Off")),
        )
        assertTrue(paramsFromOptions(listOf(fixedFast)).isEmpty())
    }
}
