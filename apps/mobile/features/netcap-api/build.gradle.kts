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
    // C ABI bindings for the Apple slices of crates/riffet-wg. The header is source-controlled;
    // the static library is linked into the final RiffetKit framework from bin/wg/RiffetWg.xcframework.
    val wgIncludeDir = rootProject.file("../../crates/riffet-wg/include").absolutePath
    iosArm64 {
        compilations.named("main") {
            cinterops {
                create("riffetWg") {
                    defFile(project.file("src/nativeInterop/cinterop/riffetWg.def"))
                    compilerOpts("-I$wgIncludeDir")
                }
            }
        }
    }
    iosSimulatorArm64 {
        compilations.named("main") {
            cinterops {
                create("riffetWg") {
                    defFile(project.file("src/nativeInterop/cinterop/riffetWg.def"))
                    compilerOpts("-I$wgIncludeDir")
                }
            }
        }
    }

    sourceSets {
        commonMain.dependencies {
            api(libs.compose.runtime)
            api(libs.kotlinx.coroutines.core)
        }
        commonTest.dependencies {
            implementation(libs.kotlin.test)
        }
    }
}
