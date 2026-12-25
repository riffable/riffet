// Riffet mobile client (Compose Multiplatform).
//
// This Gradle build is deliberately independent of the repository's pnpm/Node build:
// the root `pnpm-workspace.yaml` has no `packages:` field, and apps/mobile is not part of it.
// `apps/mobile` can be opened and built on its own.
pluginManagement {
    repositories {
        google {
            content {
                includeGroupByRegex("com\\.android.*")
                includeGroupByRegex("com\\.google.*")
                includeGroupByRegex("androidx.*")
            }
        }
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositories {
        google {
            content {
                includeGroupByRegex("com\\.android.*")
                includeGroupByRegex("com\\.google.*")
                includeGroupByRegex("androidx.*")
            }
        }
        mavenCentral()
    }
}

rootProject.name = "riffet-mobile"

include(":contracts")
include(":core")
include(":terminal")
include(":client")
include(":mobile-plugin-api")
include(":t2-wireless")
include(":features:netcap-api")
include(":plugins:reflex")
include(":plugins:notifications")
include(":plugins:screen-agent")
include(":plugins:realtime-canvas")
include(":shared")
include(":androidApp")

// Optional external Android extension modules (e.g. private network-channel providers).
// Resolution order: `-Priffet.extensions=...` > `RIFFET_EXTENSIONS` > `local.properties` (`riffet.extensions`).
// Pass `-Priffet.extensions=` (empty) to force a clean public build even when `local.properties` sets one.
val configuredExtensions: String = run {
    val fromProp = providers.gradleProperty("riffet.extensions").orNull
    if (fromProp != null) return@run fromProp
    val fromEnv = System.getenv("RIFFET_EXTENSIONS")
    if (fromEnv != null) return@run fromEnv
    val localProps = file("local.properties")
    if (localProps.isFile) {
        java.util.Properties().apply { localProps.inputStream().use(::load) }
            .getProperty("riffet.extensions", "")
    } else {
        ""
    }
}
val androidExtensions = mutableListOf<String>()
configuredExtensions.split(',', ';')
    .map { it.trim() }
    .filter { it.isNotEmpty() }
    .forEach { rawPath ->
        val dir = file(rawPath)
        if (!dir.isDirectory || !File(dir, "build.gradle.kts").isFile) {
            logger.warn("riffet.extensions: skipping missing Gradle module at {}", dir.path)
            return@forEach
        }
        val baseName = dir.name.ifBlank { "ext" }
        val moduleName = if (baseName == "android" && dir.parentFile != null) dir.parentFile.name else baseName
        val projectPath = ":ext-$moduleName"
        if (projectPath !in androidExtensions) {
            include(projectPath)
            project(projectPath).projectDir = dir
            androidExtensions += projectPath
        }
    }
gradle.extensions.extraProperties["riffet.androidExtensions"] = androidExtensions.toList()
