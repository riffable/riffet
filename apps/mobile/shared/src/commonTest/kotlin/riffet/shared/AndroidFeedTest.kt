package riffet.shared

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.hours

class AndroidFeedTest {
    private fun entry(name: String, code: Int, sdk: Int = 26, channel: String = "stable") = """
        {"versionName":"$name","versionCode":$code,"minSdk":$sdk,"channel":"$channel","publishedAt":"2026-12-11T07:34:18Z",
         "apk":{"url":"https://github.com/riffable/riffet/releases/download/v$name/Riffet-$name.apk","size":42,"sha256":"${"a".repeat(64)}"}}
    """.trimIndent()

    @Test
    fun onlyOffersForwardCompatibleBuildsInTheSelectedChannel() {
        val feed = AndroidFeed.parse("""{"releases":[
            ${entry("0.14.0", 2)}, ${entry("0.15.0", 3, sdk = 31)},
            ${entry("0.16.0-beta.1", 4, channel = "beta")}, ${entry("0.13.1", 5)}
        ]}""")
        val local = AppBuildInfo("0.14.0-beta.2", "1", "Android")
        assertEquals("0.14.0", feed.select(local, 30, UpdateState()).available?.versionName)
        assertEquals("0.16.0-beta.1", feed.select(local, 30, UpdateState(beta = true)).available?.versionName)
        assertNull(feed.select(local.copy(version = "0.14.0", build = "2"), 30, UpdateState()).available)
    }

    @Test
    fun maintenancePatchIsOfferedOnlyWhenTheHigherBranchCannotBeInstalled() {
        val feed = AndroidFeed.parse("""{"releases":[${entry("0.13.1", 3)}, ${entry("0.14.0", 2, sdk = 31)}]}""")
        val installed = AppBuildInfo("0.13.0", "1", "Android")
        assertEquals("0.13.1", feed.select(installed, 30, UpdateState()).available?.versionName)
        assertEquals("0.14.0", feed.select(installed, 31, UpdateState()).available?.versionName)
    }

    @Test
    fun withdrawingTheLastReleaseClearsTheCachedInstallAndReminder() {
        val installed = AppBuildInfo("0.13.0", "1", "Android")
        val feed = AndroidFeed.parse("""{"releases":[${entry("0.14.0", 2)}]}""")
        val saved = feed.select(installed, 30, UpdateState()).copy(ready = true).reminders(null, 0, true)
        val cleared = AndroidFeed.parse("""{"releases":[]}""").select(installed, 30, saved).reminders(null, 1, true)
        assertNull(cleared.available)
        assertNull(cleared.prompt)
        assertFalse(cleared.showBadge)
        assertFalse(cleared.ready)
        assertFailsWith<IllegalArgumentException> { AndroidFeed.parse("{}") }
    }

    @Test
    fun rejectsAnApkOutsideItsReleaseEvenWithAValidLookingDigest() {
        val spoof = entry("0.14.0", 2).replace("github.com/", "github.com.example.org/")
        assertFailsWith<IllegalArgumentException> { AndroidFeed.parse("""{"releases":[$spoof]}""") }
    }

    @Test
    fun reminderDecisionsOnlyAffectAutomaticPresentationOfTheirBuild() {
        val release = AndroidFeed.parse("""{"releases":[${entry("0.14.0", 2)}]}""").releases.single()
        val offered = UpdateState(available = release, checked = true)
        val skipped = UpdateReminder(release.versionCode)
        val later = skipped.copy(laterAt = 0)
        val hidden = offered.reminders(skipped, 0, automaticCheck = true)
        assertEquals(release, hidden.available)
        assertFalse(hidden.showBadge)
        assertNull(hidden.prompt)
        val snoozed = offered.reminders(later, 23.hours.inWholeMilliseconds, automaticCheck = true)
        assertTrue(snoozed.showBadge)
        assertNull(snoozed.prompt)
        assertEquals(release, snoozed.reminders(later, 24.hours.inWholeMilliseconds, automaticCheck = true).prompt)
        val newer = release.copy(versionCode = 3)
        assertEquals(newer, hidden.copy(available = newer).reminders(skipped, 0, automaticCheck = true).prompt)
    }

    @Test
    fun failedOrManualChecksNeverPostAnAutomaticPrompt() {
        val release = AndroidFeed.parse("""{"releases":[${entry("0.14.0", 2)}]}""").releases.single()
        val offered = UpdateState(available = release, prompt = release)
        assertNull(offered.copy(failed = true).reminders(null, 0, automaticCheck = true).prompt)
        assertNull(offered.copy(automatic = false).reminders(null, 0, automaticCheck = true).prompt)
        assertNull(offered.reminders(null, 0, automaticCheck = false).prompt)
    }
}
