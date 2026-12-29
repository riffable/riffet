// The Android host: a plain Android application module. AGP 9 compiles its Kotlin itself (built-in
// Kotlin), and does not allow `org.jetbrains.kotlin.multiplatform` next to `com.android.application`,
// so the multiplatform code lives in :shared and this module only hosts it. The iOS host will be its
// own project under iosApp/ (P4), not a target of this module.
plugins {
    alias(libs.plugins.androidApplication)
    alias(libs.plugins.composeCompiler)
}

/** A Gradle property (`-Pname=…` or gradle.properties) or, failing that, an environment variable. */
fun buildSetting(property: String, environment: String): String? =
    providers.gradleProperty(property).orElse(providers.environmentVariable(environment)).orNull
        ?.takeIf { it.isNotBlank() }

// Optional external extension modules discovered in settings.gradle.kts (`riffet.extensions`).
// Attached to debug builds by default so local development stays effortless without ever risking an
// accidental leak into local release/benchmark builds; opt into release explicitly with
// `-Priffet.extensions.release=true` / `RIFFET_EXTENSIONS_RELEASE=1`.
@Suppress("UNCHECKED_CAST")
val externalExtensions = (gradle.extensions.extraProperties.properties["riffet.androidExtensions"] as? List<String>).orEmpty()
val includeExtensionsInRelease = buildSetting("riffet.extensions.release", "RIFFET_EXTENSIONS_RELEASE")
    ?.trim()?.lowercase() in setOf("1", "true", "yes", "on")

// The shared debug key is intentionally versioned so builds on every machine can update each other.
val debugStoreFile = buildSetting("riffet.debugSigning.storeFile", "RIFFET_DEBUG_SIGNING_STORE_FILE")
    ?: "signing/debug.keystore"

// Release signing is configured only when all four values are supplied from outside the checkout;
// otherwise the release build is produced unsigned. Release keys and passwords stay outside Git.
val releaseStoreFile = buildSetting("riffet.signing.storeFile", "RIFFET_SIGNING_STORE_FILE")
val releaseStorePassword = buildSetting("riffet.signing.storePassword", "RIFFET_SIGNING_STORE_PASSWORD")
val releaseKeyAlias = buildSetting("riffet.signing.keyAlias", "RIFFET_SIGNING_KEY_ALIAS")
val releaseKeyPassword = buildSetting("riffet.signing.keyPassword", "RIFFET_SIGNING_KEY_PASSWORD")
val releaseSigned = listOf(releaseStoreFile, releaseStorePassword, releaseKeyAlias, releaseKeyPassword).all { it != null }

// All clients share the root package.json version; see scripts/version.ts.
val riffetPackage = groovy.json.JsonSlurper().parse(rootDir.resolve("../../package.json")) as Map<*, *>

// Android can append the device's fallback languages. Give Chinese an explicit qualifier so an
// English system fallback cannot beat our unqualified Chinese copy. Keep a single source catalog.
abstract class ChineseResources : DefaultTask() {
    @get:InputFiles
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val catalogs: ConfigurableFileCollection
    @get:OutputDirectory
    abstract val outputDirectory: DirectoryProperty

    @TaskAction
    fun generate() {
        val directory = outputDirectory.get().dir("values-zh").asFile.apply { mkdirs() }
        catalogs.files.forEachIndexed { index, source -> source.copyTo(directory.resolve("strings_$index.xml"), overwrite = true) }
    }
}
val chineseResources = tasks.register<ChineseResources>("generateChineseResources") {
    catalogs.from(layout.projectDirectory.file("src/main/res/values/strings.xml"),
        project(":shared").layout.projectDirectory.file("src/androidMain/res/values/strings.xml"))
    outputDirectory.set(layout.buildDirectory.dir("generated/res/appLanguages"))
}

android {
    sourceSets["main"].assets.srcDir(rootProject.file("plugin-ui"))
    namespace = "riffet.android"
    compileSdk = libs.versions.androidCompileSdk.get().toInt()

    defaultConfig {
        applicationId = "io.github.riffable.android"
        minSdk = libs.versions.androidMinSdk.get().toInt()
        targetSdk = libs.versions.androidTargetSdk.get().toInt()
        versionCode = (riffetPackage["buildNumber"] as Number).toInt()
        versionName = riffetPackage["version"] as String
    }

    signingConfigs {
        getByName("debug") {
            storeFile = file(debugStoreFile)
            storePassword = "android"
            keyAlias = "androiddebugkey"
            keyPassword = "android"
        }
        if (releaseSigned) {
            create("release") {
                storeFile = file(releaseStoreFile!!)
                storePassword = releaseStorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
            }
        }
    }

    buildTypes {
        getByName("release") {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            if (releaseSigned) signingConfig = signingConfigs.getByName("release")
        }
        // Release code (R8, not debuggable) under its own package, signed with the shared debug key and
        // profileable from the shell (src/benchmark/AndroidManifest.xml): frame times and simpleperf
        // samples taken on it match what users run. A debug build runs interpreted and is several
        // times slower (docs/guide/android-performance.md §3.1).
        create("benchmark") {
            initWith(getByName("release"))
            signingConfig = signingConfigs.getByName("debug")
            applicationIdSuffix = ".benchmark"
            // Keep production R8 behaviour for measurements. Opt into legible stacks for diagnosis only.
            if (providers.gradleProperty("riffet.benchmark.readableStacks").orNull == "true") {
                proguardFile("benchmark-rules.pro")
            }
            matchingFallbacks += listOf("release")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        // RiffetActivity reads BuildConfig.DEBUG to keep the adb server override out of release builds.
        buildConfig = true
    }
}

// T2 is deployed independently with app_process. Build it once for all variants from the same
// sources and Java 8 / API 26 contract as scripts/build-t2-dex.mjs, never from an old bin/ export.
val t2AndroidJar = androidComponents.sdkComponents.bootClasspath.map { jars ->
    jars.single { it.asFile.name == "android.jar" }
}
val compileT2Daemon = tasks.register<JavaCompile>("compileT2Daemon") {
    source(rootProject.fileTree("t2-daemon/src") { include("**/*.java") })
    classpath = files(t2AndroidJar)
    options.release.set(8)
    options.encoding = "UTF-8"
    options.debugOptions.debugLevel = "source,lines"
    destinationDirectory.set(layout.buildDirectory.dir("intermediates/t2Daemon/classes"))
}

@CacheableTask
abstract class T2DexAssets : DefaultTask() {
    @get:Inject abstract val processes: ExecOperations
    @get:Classpath abstract val d8: RegularFileProperty
    @get:Classpath abstract val androidJar: RegularFileProperty
    @get:InputDirectory
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val classes: DirectoryProperty
    @get:OutputDirectory abstract val outputDirectory: DirectoryProperty

    @TaskAction
    fun generate() {
        val input = classes.get().asFileTree.matching { include("**/*.class") }.files.sorted()
        check(input.isNotEmpty()) { "Missing T2 daemon classes" }
        // Invoke the SDK tool via its Java entry point on every OS, including Windows.
        processes.javaexec {
            classpath(d8)
            mainClass.set("com.android.tools.r8.D8")
            args("--min-api", "26", "--lib", androidJar.get().asFile, "--output", temporaryDir)
            args(input)
        }
        temporaryDir.resolve("classes.dex").copyTo(outputDirectory.file("riffet-t2.dex").get().asFile, overwrite = true)
    }
}

val t2BuildTools = android.buildToolsVersion
val t2DexAssets = tasks.register<T2DexAssets>("generateT2DexAssets") {
    classes.set(compileT2Daemon.flatMap { it.destinationDirectory })
    androidJar.set(t2AndroidJar)
    d8.set(androidComponents.sdkComponents.sdkDirectory.map { it.file("build-tools/$t2BuildTools/lib/d8.jar") })
    outputDirectory.set(layout.buildDirectory.dir("generated/assets/t2Daemon"))
}

androidComponents.onVariants { variant ->
    variant.sources.res?.addGeneratedSourceDirectory(chineseResources, ChineseResources::outputDirectory)
    variant.sources.assets?.addGeneratedSourceDirectory(t2DexAssets, T2DexAssets::outputDirectory)
}

dependencies {
    testImplementation(kotlin("test-junit", libs.versions.kotlin.get()))
    testImplementation(libs.kotlinx.coroutines.test)
    implementation(project(":shared"))
    implementation(project(":client"))
    implementation(project(":contracts"))
    implementation(project(":mobile-plugin-api"))
    implementation(project(":features:netcap-api"))
    implementation(project(":t2-wireless"))
    implementation(project(":plugins:reflex"))
    implementation(project(":plugins:notifications"))
    implementation(project(":plugins:screen-agent"))
    implementation(project(":plugins:realtime-canvas"))
    externalExtensions.forEach { path ->
        if (includeExtensionsInRelease) implementation(project(path)) else debugImplementation(project(path))
    }
    implementation(libs.kotlinx.coroutines.core)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.appcompat)
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.window)
    implementation(libs.compose.runtime)
    implementation(libs.compose.foundation)
    implementation(libs.compose.material3)
    implementation(libs.compose.ui)
}
