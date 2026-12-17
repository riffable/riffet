package riffet.mobile.plugin.turngame

import riffet.mobile.plugin.PointNorm
import riffet.mobile.plugin.RectNorm
import kotlinx.serialization.Serializable

/** Screen orientation a profile is calibrated for. */
object GameOrientation {
    const val LANDSCAPE = "landscape"
    const val PORTRAIT = "portrait"

    fun isValid(value: String): Boolean = value == LANDSCAPE || value == PORTRAIT
}

/**
 * Calibrated board geometry for one turn-based card game.
 *
 * All coordinates are normalized 0..999 ([RectNorm] / [PointNorm]) so the same profile scales
 * across phone resolutions. The actuator maps a value to pixels as `n * (span - 1) / 999`, so a
 * ROI's `right`/`bottom` name the last included grid line, not an exclusive edge. Values below are
 * landscape defaults calibrated on 16:9/20:9 phone screenshots at the 1024 px capture edge;
 * re-calibrate with `observe_board`'s grid when a device's aspect ratio or game UI scale differs.
 * [turnWatchRois] are the zero-token regions polled on-device for the "it is our turn / board
 * changed" signal (end-turn button, hand, claim prompts, …).
 *
 * Owner-local package approval is deliberately separate from a profile's [packageNames]: a
 * profile may describe a game, but the plugin only ever acts on a package the owner approved on
 * the device ([TurnGamePlugin.setApprovedPackages]).
 */
@Serializable
data class GameProfile(
    val id: String,
    val name: String,
    val packageNames: List<String>,
    /** [GameOrientation.LANDSCAPE] or [GameOrientation.PORTRAIT]. */
    val orientation: String,
    val turnWatchRois: List<RectNorm>,
    /**
     * Fan of the player's hand cards. `left/right` span the card centers, `top/bottom` the card
     * faces; the server crops this region at native resolution for small-text reads.
     */
    val handRoi: RectNorm? = null,
    /**
     * Play field / table area where cards land after a drag. Excludes the hand fan and the
     * action-button row so crops stay free of UI chrome.
     */
    val boardRoi: RectNorm? = null,
    /**
     * Tight box around the primary turn/confirm control (Hearthstone End Turn, Dou Dizhu 出牌).
     * Used with `wait_turn.lumaCondition` for deterministic lit-button detection; for games
     * without a single button (Mahjong) this is the claim-prompt strip.
     */
    val turnButtonRoi: RectNorm? = null,
    val endTurnPoint: PointNorm? = null,
    val defaultSettleMs: Long = 2_000L,
    val minChangeRatio: Double = 0.05,
) {
    init {
        require(id.isNotBlank()) { "GameProfile.id must not be blank" }
        require(GameOrientation.isValid(orientation)) {
            "GameProfile $id orientation must be 'landscape' or 'portrait', was '$orientation'"
        }
        require(turnWatchRois.isNotEmpty()) { "GameProfile $id needs at least one turnWatchRoi" }
        require(defaultSettleMs > 0) { "defaultSettleMs must be positive" }
        require(minChangeRatio in 0.0..1.0) { "minChangeRatio must be within 0..1" }
    }

    fun matchesPackage(packageName: String?): Boolean =
        packageName != null && packageName in packageNames

    /** Returns a copy with replaced package list / coordinates (owner calibration override). */
    fun override(
        packageNames: List<String>? = null,
        orientation: String? = null,
        turnWatchRois: List<RectNorm>? = null,
        handRoi: RectNorm? = null,
        boardRoi: RectNorm? = null,
        turnButtonRoi: RectNorm? = null,
        endTurnPoint: PointNorm? = null,
        defaultSettleMs: Long? = null,
        minChangeRatio: Double? = null,
    ): GameProfile = copy(
        packageNames = packageNames ?: this.packageNames,
        orientation = orientation ?: this.orientation,
        turnWatchRois = turnWatchRois ?: this.turnWatchRois,
        handRoi = handRoi ?: this.handRoi,
        boardRoi = boardRoi ?: this.boardRoi,
        turnButtonRoi = turnButtonRoi ?: this.turnButtonRoi,
        endTurnPoint = endTurnPoint ?: this.endTurnPoint,
        defaultSettleMs = defaultSettleMs ?: this.defaultSettleMs,
        minChangeRatio = minChangeRatio ?: this.minChangeRatio,
    )

    companion object {
        const val HEARTHSTONE_ID = GameProfiles.HEARTHSTONE_ID
        const val DOUDIZHU_ID = GameProfiles.DOUDIZHU_ID
        const val MAHJONG_ID = GameProfiles.MAHJONG_ID
        const val GENERIC_ID = GameProfiles.GENERIC_ID

        /** Convenience aliases for the built-in templates (also available as [GameProfiles]). */
        val HEARTHSTONE: GameProfile get() = GameProfiles.HEARTHSTONE
        val DOUDIZHU: GameProfile get() = GameProfiles.DOUDIZHU
        val MAHJONG: GameProfile get() = GameProfiles.MAHJONG
        val GENERIC: GameProfile get() = GameProfiles.GENERIC
    }
}

/**
 * Out-of-the-box templates. Coordinates are reasonable landscape defaults to be calibrated with
 * `observe_board`'s reference grid; `profiles.upsert` overrides any field (including package names).
 */
object GameProfiles {
    const val HEARTHSTONE_ID = "hearthstone"
    const val DOUDIZHU_ID = "doudizhu"
    const val MAHJONG_ID = "mahjong"
    const val GENERIC_ID = "generic"

    /** Hearthstone (炉石传说): right-side End Turn button + bottom hand fan. */
    val HEARTHSTONE: GameProfile = GameProfile(
        id = HEARTHSTONE_ID,
        name = "Hearthstone",
        packageNames = listOf("com.blizzard.wtcg.hearthstone"),
        orientation = GameOrientation.LANDSCAPE,
        turnWatchRois = listOf(
            // Right-edge End Turn button.
            RectNorm(left = 830, top = 360, right = 990, bottom = 640),
            // Bottom hand fan.
            RectNorm(left = 170, top = 790, right = 830, bottom = 999),
        ),
        handRoi = RectNorm(left = 150, top = 780, right = 850, bottom = 999),
        boardRoi = RectNorm(left = 120, top = 120, right = 880, bottom = 760),
        // Tight face of the right-edge End Turn oval; it glows green (~luma 150+) on the
        // player's turn and darkens when the opponent acts. Pair with lumaCondition above.
        turnButtonRoi = RectNorm(left = 852, top = 388, right = 978, bottom = 612),
        endTurnPoint = PointNorm(x = 905, y = 500),
        defaultSettleMs = 2_000L,
        minChangeRatio = 0.04,
    )

    /** Tencent Dou Dizhu / Happy Landlords (欢乐斗地主): bottom play/confirm button row + hand. */
    val DOUDIZHU: GameProfile = GameProfile(
        id = DOUDIZHU_ID,
        name = "Dou Dizhu",
        packageNames = listOf("com.qqgame.hlddz"),
        orientation = GameOrientation.LANDSCAPE,
        turnWatchRois = listOf(
            // Bottom-right action row: 不出 / 提示 / 出牌.
            RectNorm(left = 520, top = 660, right = 990, bottom = 860),
            // Bottom hand cards.
            RectNorm(left = 40, top = 820, right = 960, bottom = 999),
        ),
        handRoi = RectNorm(left = 40, top = 830, right = 960, bottom = 999),
        boardRoi = RectNorm(left = 120, top = 180, right = 880, bottom = 720),
        // Rightmost 出牌 button in the action row; it brightens/highlights when a playable
        // selection is made. Pair with lumaCondition above after selecting cards.
        turnButtonRoi = RectNorm(left = 818, top = 692, right = 962, bottom = 828),
        endTurnPoint = PointNorm(x = 870, y = 760),
        defaultSettleMs = 1_200L,
        minChangeRatio = 0.05,
    )

    /** Happy Mahjong (欢乐麻将): Chi/Pong/Kong/Hu claim prompt strip above the hand. */
    val MAHJONG: GameProfile = GameProfile(
        id = MAHJONG_ID,
        name = "Mahjong",
        packageNames = listOf("com.tencent.qqgame.mj", "com.qqgame.mj"),
        orientation = GameOrientation.LANDSCAPE,
        turnWatchRois = listOf(
            // 吃 / 碰 / 杠 / 胡 claim buttons.
            RectNorm(left = 270, top = 590, right = 730, bottom = 780),
            // Bottom hand / discard row.
            RectNorm(left = 120, top = 820, right = 880, bottom = 999),
        ),
        handRoi = RectNorm(left = 120, top = 820, right = 880, bottom = 999),
        boardRoi = RectNorm(left = 150, top = 150, right = 850, bottom = 700),
        // Mahjong has no end-turn button: the 吃/碰/杠/胡 claim strip is the turn/action
        // indicator, so this ROI tracks the strip's appearance/brightness.
        turnButtonRoi = RectNorm(left = 280, top = 600, right = 720, bottom = 770),
        endTurnPoint = null,
        defaultSettleMs = 1_400L,
        minChangeRatio = 0.05,
    )

    /** Fallback for an approved game with no calibrated template: watch the full frame. */
    val GENERIC: GameProfile = GameProfile(
        id = GENERIC_ID,
        name = "Generic Turn Game",
        packageNames = emptyList(),
        orientation = GameOrientation.LANDSCAPE,
        turnWatchRois = listOf(RectNorm.FULL),
        defaultSettleMs = 2_000L,
        minChangeRatio = 0.05,
    )

    val BUILT_IN: List<GameProfile> = listOf(HEARTHSTONE, DOUDIZHU, MAHJONG)

    fun builtIn(id: String): GameProfile? = BUILT_IN.firstOrNull { it.id == id }

    /** First template whose [GameProfile.packageNames] contains [packageName]. */
    fun forPackage(packageName: String?): GameProfile? =
        BUILT_IN.firstOrNull { it.matchesPackage(packageName) }
}
