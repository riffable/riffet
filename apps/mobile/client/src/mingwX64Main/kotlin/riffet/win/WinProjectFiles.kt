package riffet.win

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import riffet.contracts.RiffetJson
import riffet.shared.commit
import riffet.shared.files
import riffet.shared.gitCommit
import riffet.shared.gitDiff
import riffet.shared.gitLog
import riffet.shared.gitStatus
import riffet.shared.preview
import riffet.shared.saveFile
import riffet.shared.stage
import riffet.shared.unstage

/** Capture the entry connection before handing the project ID to the shared routing layer. */
internal fun WinHost.projectFilesCommand(command: String, args: JsonObject): JsonElement? {
    fun text(key: String) = args[key]?.jsonPrimitive?.contentOrNull
    fun required(key: String) = requireNotNull(text(key)) { "Missing $key" }
    val project = required("projectId")
    val baseUrl = required("baseUrl")
    return storeCommand(baseUrl) { _, api ->
        when (command) {
            "filesList" -> projectJson(api.files(project, text("path").orEmpty()))
            "filesRead" -> projectJson(api.preview(project, required("path")))
            "filesSave" -> projectJson(api.saveFile(project, required("path"), required("content"), required("expectedHash")))
            "gitStatus" -> projectJson(api.gitStatus(project, args["fresh"]?.jsonPrimitive?.booleanOrNull == true))
            "gitDiff" -> projectJson(api.gitDiff(project, required("path"), args["staged"]?.jsonPrimitive?.booleanOrNull == true))
            "gitLog" -> projectJson(api.gitLog(project, skip = args["skip"]?.jsonPrimitive?.intOrNull ?: 0))
            "gitCommitDetail" -> projectJson(api.gitCommit(project, required("hash")))
            "gitCommitDiff" -> projectJson(api.gitDiff(project, required("path"), commit = required("hash"), from = text("from")))
            "gitStage", "gitUnstage" -> {
                val paths = (args["paths"] as? JsonArray)?.mapNotNull { it.jsonPrimitive.contentOrNull }.orEmpty()
                if (command == "gitStage") api.stage(project, paths) else api.unstage(project, paths)
                null
            }
            "gitCommit" -> {
                api.commit(project, required("message"))
                null
            }
            else -> error("Unknown project command")
        }
    }
}

private inline fun <reified T> projectJson(value: T): JsonElement =
    RiffetJson.instance.encodeToJsonElement(kotlinx.serialization.serializer<T>(), value)
