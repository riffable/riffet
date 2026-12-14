package riffet.ui.state

import kotlinx.coroutines.CoroutineDispatcher

/**
 * Dedicated low-priority dispatcher for deferred [BackgroundWork] slices.
 * On Android its threads run at `THREAD_PRIORITY_BACKGROUND` so prefetch,
 * index maintenance and shortcut updates cannot starve Main or RenderThread.
 */
expect val tempoBackgroundDispatcher: CoroutineDispatcher
