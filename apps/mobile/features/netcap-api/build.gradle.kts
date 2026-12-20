import org.jetbrains.kotlin.gradle.dsl.JvmTarget

// Neutral network-channel SPI (VPN / zero-trust / secure tunnel).
//
// Public Riffet depends only on this interface. Optional private or third-party providers live in
// external extension modules loaded via `riffet.extensions` and register themselves through
// `META-INF/services/riffet.netcap.NetworkChannel`.
plugins {
    alias(libs.plugins.kotlinMultiplatform)
    alias(libs.plugins.androidKotlinMultiplatformLibrary)
    alias(libs.plugins.composeMultiplatform)
    alias(libs.plugins.composeCompiler)
}

kotlin {
    jvm()
    android {
        namespace = "riffet.netcap.api"
        compileSdk = libs.versions.androidCompileSdk.get().toInt()
        minSdk = libs.versions.androidMinSdk.get().toInt()
        compilerOptions { jvmTarget.set(JvmTarget.JVM_17) }
    }
    iosArm64()
    iosSimulatorArm64()

    sourceSets {
        commonMain.dependencies {
            api(libs.compose.runtime)
            api(libs.kotlinx.coroutines.core)
        }
    }
}
