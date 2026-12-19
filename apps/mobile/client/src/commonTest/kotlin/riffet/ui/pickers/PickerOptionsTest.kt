package riffet.ui.pickers

import riffet.contracts.ModelConfigOption
import riffet.contracts.ModelConfigOptionValue
import riffet.contracts.ModelInfo
import riffet.contracts.NativeModelVariant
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

    @Test
    fun preservesVariantEffortWhenCatalogListsVariantsInBothNativeVariantsAndAliases() {
        // Antigravity folds built-in effort variants into one family entry and puts every variant id
        // in both `nativeVariants` and `aliases` with `medium` as the catalog default.
        fun antigravityFamily(id: String, name: String): ModelInfo {
            val levels = listOf("low" to "Low", "medium" to "Medium", "high" to "High", "xhigh" to "xhigh")
            return ModelInfo(
                value = id,
                name = name,
                configOptions = listOf(
                    effortOption(
                        currentValue = "medium",
                        options = levels.map { (value, label) -> ModelConfigOptionValue(value, label) },
                    ),
                ),
                nativeVariants = levels.map { (value, label) -> NativeModelVariant("$id-$value", "$name ($label)") },
                aliases = levels.map { (value, _) -> "$id-$value" },
            )
        }
        val catalog = listOf(
            antigravityFamily("gemini-4-hydrogen", "Gemini 4 Hydrogen"),
            antigravityFamily("gemini-4-neon", "Gemini 4 Neon"),
        )

        val resolved = resolveModelSelection(catalog, "gemini-4-neon-xhigh")
        assertEquals("gemini-4-neon", resolved.model)
        assertEquals("xhigh", resolved.params["effort"])

        val params = catalogParams(catalog, resolved.model, resolved.params)
        assertEquals("xhigh", params.first { it.id == "effort" }.value)
        assertEquals("Gemini 4 Neon · xhigh", modelSelectionSummary(catalog, "gemini-4-neon-xhigh"))
        // Reopen normalization must keep the variant id intact instead of downgrading to medium.
        assertEquals("gemini-4-neon-xhigh", catalogSelection(catalog, resolved.model, resolved.params))
        // Switching to another family carries over the active xhigh effort.
        assertEquals(
            "gemini-4-hydrogen-xhigh",
            pickedSelection(catalog, "gemini-4-hydrogen", "gemini-4-neon-xhigh", null),
        )
    }

    @Test
    fun resolvesRenamedAliasWithoutNativeVariants() {
        val catalog = listOf(
            ModelInfo(
                value = "gpt-6.1-sol",
                name = "GPT-6.1 Sol",
                configOptions = listOf(effortOption(currentValue = "medium")),
                aliases = listOf("gpt-6-legacy"),
            ),
        )

        val resolved = resolveModelSelection(catalog, "gpt-6-legacy[effort=high]")
        assertEquals("gpt-6.1-sol", resolved.model)
        assertEquals(mapOf("effort" to "high"), resolved.params)
    }
}
