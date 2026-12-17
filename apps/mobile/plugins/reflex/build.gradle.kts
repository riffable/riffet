import org.jetbrains.kotlin.gradle.dsl.JvmTarget

// :plugins:reflex — on-device reactive rule engine (clean-room, Apache-2.0).
// It depends ONLY on :mobile-plugin-api, so the host safety kernel, screen arbiter and
// NodeQueryPort are the only surfaces reachable at compile time (docs/MOBILE-PLUGINS.md §2).
plugins {
    alias(libs.plugins.kotlinMultiplatform)
    alias(libs.plugins.kotlinSerialization)
    alias(libs.plugins.androidKotlinMultiplatformLibrary)
}

kotlin {
    jvm()
    android {
        namespace = "riffet.mobile.plugin.reflex"
        compileSdk = libs.versions.androidCompileSdk.get().toInt()
        minSdk = libs.versions.androidMinSdk.get().toInt()
        compilerOptions { jvmTarget.set(JvmTarget.JVM_17) }
    }
    iosArm64()
    iosSimulatorArm64()
    macosArm64()

    sourceSets {
        commonMain.dependencies {
            // The sole API surface. Its `api` deps (contracts, coroutines, serialization-json)
            // are therefore available here too, but no platform/host module is.
            implementation(project(":mobile-plugin-api"))
        }
        commonTest.dependencies {
            implementation(libs.kotlin.test)
            implementation(libs.kotlinx.coroutines.test)
        }
    }
}
