package riffet.netcap

import android.util.Log
import java.util.ServiceLoader

private const val TAG = "NetworkChannels"

internal actual fun discoverNetworkChannels(): List<NetworkChannel> =
    runCatching {
        ServiceLoader.load(NetworkChannel::class.java, NetworkChannel::class.java.classLoader)
            .toList()
    }.onFailure { err ->
        Log.w(TAG, "failed to load NetworkChannel providers", err)
    }.getOrDefault(emptyList())
