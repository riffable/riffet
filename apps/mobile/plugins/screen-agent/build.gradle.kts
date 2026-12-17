import org.jetbrains.kotlin.gradle.dsl.JvmTarget

// Benchmark mobile plugin #3: the generic R3 screen reader / controller, fully pluginized.
//
// Dependency boundary (docs/MOBILE-PLUGINS.md §2): commonMain depends ONLY on :mobile-plugin-api,
// so the host safety kernel, device BLOCK list and screen arbiter stay compile-time enforced. It
// must never depend on :androidApp, :client or raw AccessibilityService APIs.
plugins {
    alias(libs.plugins.kotlinMultiplatform)
    alias(libs.plugins.kotlinSerialization)
    alias(libs.plugins.androidKotlinMultiplatformLibrary)
}

kotlin {
    jvm()
    android {
        namespace = "riffet.mobile.plugin.screenagent"
        compileSdk = libs.versions.androidCompileSdk.get().toInt()
        minSdk = libs.versions.androidMinSdk.get().toInt()
        compilerOptions { jvmTarget.set(JvmTarget.JVM_17) }
    }
    iosArm64()
    iosSimulatorArm64()
    macosArm64()

    sourceSets {
        commonMain.dependencies {
            // Exposes the API's `api` surface transitively: contracts, coroutines and serialization.
            api(project(":mobile-plugin-api"))
        }
        commonTest.dependencies {
            implementation(libs.kotlin.test)
            implementation(libs.kotlinx.coroutines.test)
        }
    }
}
