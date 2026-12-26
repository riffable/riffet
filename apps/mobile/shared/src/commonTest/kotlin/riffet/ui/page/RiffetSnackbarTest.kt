package riffet.ui.page

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertSame

class RiffetSnackbarTest {
    @Test
    fun lateActionsCannotDismissOrExecuteTheReplacement() {
        var visit = 1
        val snackbar = RiffetSnackbar { visit }
        var calls = 0
        snackbar.show("result", "open") { calls++ }
        val first = requireNotNull(snackbar.current)
        repeat(10) { snackbar.show("result", "open") { calls++ } }
        val latest = requireNotNull(snackbar.current)
        snackbar.dismiss(first, performAction = true)
        assertSame(latest, snackbar.current)
        visit++
        snackbar.dismiss(latest, performAction = true)
        assertEquals(0, calls)
        assertNull(snackbar.current)
    }

    @Test
    fun undoSurvivesInteractionAndRunsOnlyOnce() {
        val snackbar = RiffetSnackbar { Unit }
        var calls = 0
        snackbar.show("discarded", "undo", SnackbarBehavior.Undo) { calls++ }
        val undo = requireNotNull(snackbar.current)
        snackbar.interact()
        snackbar.show("downloaded")
        assertSame(undo, snackbar.current)
        repeat(2) { snackbar.dismiss(undo, performAction = true) }
        assertEquals(1, calls)
        assertNull(snackbar.current)
    }

    @Test
    fun poppingAndReopeningTheSameFileInvalidatesThePreviousAction() {
        val pages = PageStack("root")
        val snackbar = RiffetSnackbar { Unit }
        snackbar.attach(pages)
        pages.push("file")
        snackbar.show("discarded", "undo", SnackbarBehavior.Undo) { error("expired action") }
        val undo = requireNotNull(snackbar.current)
        pages.pop()
        pages.push("file")
        assertSame(undo, snackbar.staleEntry())
        snackbar.dismiss(undo, performAction = true)
        assertNull(snackbar.current)
    }
}
