package riffet.ui.files

import riffet.contracts.FilePreview
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class FilesPanelStackTest {

    @Test
    fun openingFileDirectlyFromSessionUsesPreviewAsRootSoSingleBackReturnsToSession() {
        val stack = initialFilesStack(
            savedDirectory = "apps/mobile/shared",
            initialPreviewPath = "docs/README.md",
            initialPreviewLine = 42,
            initialVisualization = false,
        )

        assertEquals(1, stack.entries.size)
        assertEquals(FilesPage.Preview("docs/README.md", 42, false), stack.current)
        assertFalse(stack.canPop)

        val edited = FilePreview(
            path = "docs/README.md",
            content = "hello",
            size = 5,
            binary = false,
            truncated = false,
            hash = "h1",
            editable = true,
        )
        stack.push(FilesPage.Edit(edited))
        assertTrue(stack.canPop)
        assertTrue(stack.pop())
        assertEquals(FilesPage.Preview("docs/README.md", 42, false), stack.current)
        assertFalse(stack.canPop)
    }

    @Test
    fun openingBrowserWithoutInitialFileRestoresDirectoryAncestors() {
        val stack = initialFilesStack(
            savedDirectory = "apps/mobile",
            initialPreviewPath = null,
            initialPreviewLine = null,
            initialVisualization = false,
        )

        assertEquals(
            listOf(
                FilesPage.Directory(""),
                FilesPage.Directory("apps"),
                FilesPage.Directory("apps/mobile"),
            ),
            stack.entries.map { it.route },
        )
        assertTrue(stack.canPop)
    }
}
