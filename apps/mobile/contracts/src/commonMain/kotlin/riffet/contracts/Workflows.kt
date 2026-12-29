package riffet.contracts

import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.descriptors.buildClassSerialDescriptor
import kotlinx.serialization.descriptors.element
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonEncoder
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive

/*
 * Workflow contracts ported from `packages/contracts/src/workflows.ts`.
 *
 * Enum fields use lenient serializers so newer server values never break decoding of workflow
 * definitions, runs, attempts, or live events.
 */

@Serializable(with = WorkflowVerdictSerializer::class)
enum class WorkflowVerdict(val wire: String) {
    PASS("pass"),
    FAIL("fail"),
    UNCLEAR("unclear"),
    UNKNOWN(""),
}

@Serializable(with = WorkflowEventKindSerializer::class)
enum class WorkflowEventKind(val wire: String) {
    RUN("run"),
    DEFINITION("definition"),
    DRAFT("draft"),
    MESSAGE("message"),
    UNKNOWN(""),
}

@Serializable(with = WorkflowStatusSerializer::class)
enum class WorkflowStatus(val wire: String) {
    RUNNING("running"),
    PAUSED("paused"),
    WAITING("waiting"),
    COMPLETED("completed"),
    FAILED("failed"),
    CANCELLED("cancelled"),
    UNKNOWN(""),
    ;

    val isActive: Boolean get() = this == RUNNING || this == WAITING
    val isTerminal: Boolean get() = this == COMPLETED || this == FAILED || this == CANCELLED
}

@Serializable(with = WorkflowAttemptStatusSerializer::class)
enum class WorkflowAttemptStatus(val wire: String) {
    RUNNING("running"),
    WAITING("waiting"),
    COMPLETED("completed"),
    FAILED("failed"),
    CANCELLED("cancelled"),
    SKIPPED("skipped"),
    UNKNOWN(""),
    ;

    val isActive: Boolean get() = this == RUNNING || this == WAITING
}

@Serializable
data class WorkflowAttachmentInput(val id: String)

@Serializable
data class WorkflowContextInput(val path: String, val line: Int? = null)

@Serializable
data class WorkflowEvent(
    val projectId: String = "",
    val runId: String? = null,
    val sessionId: String? = null,
    val kind: WorkflowEventKind = WorkflowEventKind.UNKNOWN,
)

@Serializable
data class WorkflowWorktreeEntry(
    val attemptId: String,
    val stepId: String,
    val worktreeProjectId: String,
    val branch: String? = null,
    val path: String = "",
    val status: WorkflowAttemptStatus = WorkflowAttemptStatus.UNKNOWN,
    val dirty: Boolean? = null,
    val commits: Int? = null,
    val error: String? = null,
    val worktreeBase: String? = null,
    val delivery: WorkflowDelivery? = null,
    val deliveries: List<WorkflowDelivery>? = null,
    val deliveryError: String? = null,
    val active: Boolean? = null,
    val archived: Boolean? = null,
)

@Serializable
data class WorkflowWorktreeCleanupItem(
    val attemptId: String,
    val stepId: String,
    val worktreeProjectId: String,
    val branch: String? = null,
    val path: String? = null,
    val removed: Boolean = false,
    val reason: String? = null,
)

@Serializable
data class WorkflowWorktreeCleanupResult(
    val removed: List<WorkflowWorktreeCleanupItem> = emptyList(),
    val skipped: List<WorkflowWorktreeCleanupItem> = emptyList(),
)

@Serializable
data class WorkflowStepPosition(val x: Double = 0.0, val y: Double = 0.0)

@Serializable
data class WorkflowWhen(
    val stepId: String,
    val verdict: WorkflowVerdict = WorkflowVerdict.UNKNOWN,
)

@Serializable
data class WorkflowRepeat(
    val from: String,
    val verdict: WorkflowVerdict = WorkflowVerdict.UNKNOWN,
    val limit: Int = 1,
)

@Serializable
data class WorkflowStep(
    val id: String,
    val position: WorkflowStepPosition? = null,
    val title: String = "",
    /** Omitted/null for an owner human-decision step. */
    val agent: String? = null,
    val model: String? = null,
    val mode: String? = null,
    val worktree: Boolean? = null,
    val timeoutMs: Long? = null,
    val prompt: String = "",
    val dependsOn: List<String>? = null,
    val whenCondition: WorkflowWhen? = null,
    val repeat: WorkflowRepeat? = null,
    val group: String? = null,
    val dynamic: Boolean? = null,
) {
    /** True when this step requires an owner decision rather than an Agent run. */
    val isOwnerDecision: Boolean get() = agent.isNullOrBlank()
}

// Wire-compatible alias for `when` field since `when` is a Kotlin keyword.
@Serializable(with = WorkflowStepSerializer::class)
data class WorkflowStepWire(val step: WorkflowStep)

@Serializable
data class WorkflowParticipant(val agent: String, val model: String? = null)

@Serializable
data class WorkflowPlan(
    val scope: String? = null,
    val allowedPlugins: List<String>? = null,
    val deliveryPlugins: List<String>? = null,
    val name: String = "",
    val steps: List<@Serializable(with = WorkflowStepDirectSerializer::class) WorkflowStep> = emptyList(),
    val parallel: Int? = null,
)

@Serializable
data class WorkflowDefinition(
    val id: String,
    val version: Int = 1,
    val projectId: String = "",
    val plan: WorkflowPlan = WorkflowPlan(),
    val createdAt: String = "",
)

@Serializable
data class WorkflowStart(
    val requestId: String,
    val projectId: String,
    val sessionId: String? = null,
    val workItemId: String? = null,
    val definitionId: String? = null,
    val version: Int? = null,
    val plan: WorkflowPlan? = null,
    val input: String = "",
    val attachments: List<WorkflowAttachmentInput>? = null,
    val context: List<WorkflowContextInput>? = null,
    val references: List<SessionReferenceInput>? = null,
)

@Serializable
data class WorkflowAttempt(
    val id: String,
    val stepId: String,
    val sessionId: String = "",
    val commandId: String = "",
    val runId: String? = null,
    val agent: String? = null,
    val model: String? = null,
    val status: WorkflowAttemptStatus = WorkflowAttemptStatus.UNKNOWN,
    val createdAt: String = "",
    val finishedAt: String? = null,
    val output: String? = null,
    val error: String? = null,
    val tokens: Long? = null,
    val verdict: WorkflowVerdict? = null,
    val reportedVerdict: WorkflowVerdict? = null,
    val reportedSummary: String? = null,
    val timedOut: Boolean? = null,
    val reusedFrom: String? = null,
    val sourceSessionId: String? = null,
    val supersededAt: String? = null,
    val pendingStop: Boolean? = null,
    val inputRequired: Boolean? = null,
    val outputTruncated: Boolean? = null,
    val worktreeProjectId: String? = null,
    val worktreeBranch: String? = null,
    val preparingWorktree: Boolean? = null,
    val delivery: WorkflowDelivery? = null,
    val deliveries: List<WorkflowDelivery>? = null,
    val deliveryError: String? = null,
    val inputDeliveries: List<WorkflowInputDelivery>? = null,
    val reviewedVersionIds: List<String>? = null,
)

@Serializable
data class WorkflowInputDelivery(
    val attemptId: String,
    val workspaceId: String,
    val sessionId: String,
    val delivery: WorkflowDelivery,
)

@Serializable
data class WorkflowRun(
    val id: String,
    val requestId: String = "",
    val projectId: String = "",
    val sessionId: String? = null,
    val workItemId: String? = null,
    val definitionId: String? = null,
    val version: Int? = null,
    val input: String = "",
    val attachments: List<WorkflowAttachmentInput>? = null,
    val context: List<WorkflowContextInput>? = null,
    val references: List<SessionReferenceInput>? = null,
    val plan: WorkflowPlan = WorkflowPlan(),
    val status: WorkflowStatus = WorkflowStatus.UNKNOWN,
    val attempts: List<WorkflowAttempt> = emptyList(),
    val createdAt: String = "",
    val updatedAt: String = "",
    val forkedFrom: String? = null,
) {
    /** Latest non-superseded attempt for [stepId], or `null` if the step has not run yet. */
    fun latestAttempt(stepId: String): WorkflowAttempt? =
        attempts.lastOrNull { it.stepId == stepId && it.supersededAt == null }
            ?: attempts.lastOrNull { it.stepId == stepId }

    /** Active human-decision or input-required attempts needing owner attention. */
    val waitingHumanSteps: List<Pair<WorkflowStep, WorkflowAttempt>>
        get() {
            val byId = plan.steps.associateBy { it.id }
            return attempts.mapNotNull { attempt ->
                if (attempt.supersededAt != null) return@mapNotNull null
                val step = byId[attempt.stepId] ?: return@mapNotNull null
                val needsDecision = step.isOwnerDecision && attempt.status == WorkflowAttemptStatus.WAITING
                val needsInput = attempt.inputRequired == true && attempt.status.isActive
                if (needsDecision || needsInput) step to attempt else null
            }
        }
}

@Serializable(with = WorkflowActionSerializer::class)
sealed interface WorkflowAction {
    @Serializable
    @SerialName("pause")
    data object Pause : WorkflowAction

    @Serializable
    @SerialName("resume")
    data object Resume : WorkflowAction

    @Serializable
    @SerialName("cancel")
    data object Cancel : WorkflowAction

    @Serializable
    @SerialName("stop")
    data class Stop(val stepId: String, val attemptId: String) : WorkflowAction

    @Serializable
    @SerialName("retry")
    data class Retry(
        val stepId: String,
        val attemptId: String,
        val agent: String? = null,
        val model: String? = null,
    ) : WorkflowAction

    @Serializable
    @SerialName("decide")
    data class Decide(
        val stepId: String,
        val attemptId: String,
        val verdict: WorkflowVerdict,
        val output: String? = null,
    ) : WorkflowAction

    @Serializable
    @SerialName("append")
    data class Append(
        val steps: List<@Serializable(with = WorkflowStepDirectSerializer::class) WorkflowStep>,
    ) : WorkflowAction

    @Serializable
    @SerialName("fork")
    data class Fork(val stepId: String, val requestId: String) : WorkflowAction

    /** Forward-compatibility fallback for action kinds a newer server may send. */
    data class Unknown(val kind: String?, val raw: JsonObject) : WorkflowAction
}

@Serializable
data class WorkflowMessage(
    val id: String,
    val from: String = "",
    val to: String? = null,
    val text: String = "",
    val createdAt: String = "",
)

@Serializable
data class WorkflowDraftSummary(
    val sessionId: String = "",
    val projectId: String = "",
    val plan: WorkflowPlan = WorkflowPlan(),
    val createdAt: String = "",
    val updatedAt: String = "",
)

@Serializable
data class SessionWorkflowsResponse(
    val draft: WorkflowDraftSummary? = null,
    val runs: List<WorkflowRun> = emptyList(),
)

@Serializable
data class WorkflowRunDetailResponse(
    val run: WorkflowRun,
    val messages: List<WorkflowMessage> = emptyList(),
)

@Serializable
data class ProjectWorkflowsResponse(
    val definitions: List<WorkflowDefinition> = emptyList(),
    val runs: List<WorkflowRun> = emptyList(),
    val drafts: List<WorkflowDraftSummary> = emptyList(),
)

@Serializable
data class WorkflowLibraryResponse(
    val definitions: List<WorkflowDefinition> = emptyList(),
    val runs: List<WorkflowRun> = emptyList(),
)

@Serializable
data class WorkflowWorktreesResponse(
    val worktrees: List<WorkflowWorktreeEntry> = emptyList(),
)

@Serializable
data class WorkflowMessageSendRequest(
    val text: String,
    val to: String? = null,
)

/* --------------------------------------------------------------------------------------- */
/* Helpers shared across mobile & macOS                                                     */
/* --------------------------------------------------------------------------------------- */

/** All upstream step IDs a step depends on (explicit `dependsOn` plus any `when.stepId`). */
fun workflowDependencies(step: WorkflowStep): List<String> = buildList {
    step.dependsOn?.forEach { if (it !in this) add(it) }
    step.whenCondition?.stepId?.let { if (it !in this) add(it) }
}

/** Selected step ID and every downstream step ID whose input changes on retry. */
fun workflowDownstream(plan: WorkflowPlan, id: String): Set<String> {
    val affected = linkedSetOf(id)
    var changed = true
    while (changed) {
        changed = false
        for (step in plan.steps) {
            if (step.id in affected) continue
            if (workflowDependencies(step).any { it in affected }) {
                affected.add(step.id)
                changed = true
            }
        }
    }
    return affected
}

/**
 * Groups [plan]'s steps into topological execution stages for a mobile-ergonomic vertical pipeline.
 * Parallel steps share the same stage list; any step involved in an unexpected cycle or referencing
 * an unknown dependency is placed in a trailing stage so no step is ever dropped from display.
 */
fun workflowStages(plan: WorkflowPlan): List<List<WorkflowStep>> {
    val steps = plan.steps
    if (steps.isEmpty()) return emptyList()

    val validIds = steps.mapTo(HashSet()) { it.id }
    val remaining = steps.toMutableList()
    val placed = HashSet<String>()
    val stages = mutableListOf<List<WorkflowStep>>()

    while (remaining.isNotEmpty()) {
        val ready = remaining.filter { step ->
            workflowDependencies(step)
                .filter { it in validIds }
                .all { it in placed }
        }
        if (ready.isEmpty()) {
            // Cycle guard: append remaining steps in declared order so UI always displays them.
            stages.add(remaining.toList())
            break
        }
        stages.add(ready)
        ready.forEach { placed.add(it.id) }
        val readyIds = ready.mapTo(HashSet()) { it.id }
        remaining.removeAll { it.id in readyIds }
    }
    return stages
}

/* --------------------------------------------------------------------------------------- */
/* Serializers                                                                              */
/* --------------------------------------------------------------------------------------- */

internal object WorkflowVerdictSerializer : LenientEnumSerializer<WorkflowVerdict>(
    "WorkflowVerdict", WorkflowVerdict.entries, WorkflowVerdict.UNKNOWN, { it.wire },
)

internal object WorkflowEventKindSerializer : LenientEnumSerializer<WorkflowEventKind>(
    "WorkflowEventKind", WorkflowEventKind.entries, WorkflowEventKind.UNKNOWN, { it.wire },
)

internal object WorkflowStatusSerializer : LenientEnumSerializer<WorkflowStatus>(
    "WorkflowStatus", WorkflowStatus.entries, WorkflowStatus.UNKNOWN, { it.wire },
)

internal object WorkflowAttemptStatusSerializer : LenientEnumSerializer<WorkflowAttemptStatus>(
    "WorkflowAttemptStatus", WorkflowAttemptStatus.entries, WorkflowAttemptStatus.UNKNOWN, { it.wire },
)

@Serializable
private data class RawWorkflowStep(
    val id: String,
    val position: WorkflowStepPosition? = null,
    val title: String = "",
    val agent: String? = null,
    val model: String? = null,
    val mode: String? = null,
    val worktree: Boolean? = null,
    val timeoutMs: Long? = null,
    val prompt: String = "",
    val dependsOn: List<String>? = null,
    @SerialName("when")
    val whenCondition: WorkflowWhen? = null,
    val repeat: WorkflowRepeat? = null,
    val group: String? = null,
    val dynamic: Boolean? = null,
) {
    fun toModel(): WorkflowStep = WorkflowStep(
        id = id,
        position = position,
        title = title,
        agent = agent,
        model = model,
        mode = mode,
        worktree = worktree,
        timeoutMs = timeoutMs,
        prompt = prompt,
        dependsOn = dependsOn,
        whenCondition = whenCondition,
        repeat = repeat,
        group = group,
        dynamic = dynamic,
    )

    companion object {
        fun fromModel(step: WorkflowStep): RawWorkflowStep = RawWorkflowStep(
            id = step.id,
            position = step.position,
            title = step.title,
            agent = step.agent,
            model = step.model,
            mode = step.mode,
            worktree = step.worktree,
            timeoutMs = step.timeoutMs,
            prompt = step.prompt,
            dependsOn = step.dependsOn,
            whenCondition = step.whenCondition,
            repeat = step.repeat,
            group = step.group,
            dynamic = step.dynamic,
        )
    }
}

internal object WorkflowStepDirectSerializer : KSerializer<WorkflowStep> {
    private val delegate = RawWorkflowStep.serializer()
    override val descriptor: SerialDescriptor = delegate.descriptor
    override fun serialize(encoder: Encoder, value: WorkflowStep) =
        delegate.serialize(encoder, RawWorkflowStep.fromModel(value))
    override fun deserialize(decoder: Decoder): WorkflowStep =
        delegate.deserialize(decoder).toModel()
}

internal object WorkflowStepSerializer : KSerializer<WorkflowStepWire> {
    override val descriptor: SerialDescriptor = WorkflowStepDirectSerializer.descriptor
    override fun serialize(encoder: Encoder, value: WorkflowStepWire) =
        WorkflowStepDirectSerializer.serialize(encoder, value.step)
    override fun deserialize(decoder: Decoder): WorkflowStepWire =
        WorkflowStepWire(WorkflowStepDirectSerializer.deserialize(decoder))
}

internal object WorkflowActionSerializer : KSerializer<WorkflowAction> {
    override val descriptor: SerialDescriptor = buildClassSerialDescriptor("WorkflowAction") {
        element<String>("kind")
    }

    private val variants: Map<String, KSerializer<out WorkflowAction>> = mapOf(
        "pause" to WorkflowAction.Pause.serializer(),
        "resume" to WorkflowAction.Resume.serializer(),
        "cancel" to WorkflowAction.Cancel.serializer(),
        "stop" to WorkflowAction.Stop.serializer(),
        "retry" to WorkflowAction.Retry.serializer(),
        "decide" to WorkflowAction.Decide.serializer(),
        "append" to WorkflowAction.Append.serializer(),
        "fork" to WorkflowAction.Fork.serializer(),
    )

    override fun serialize(encoder: Encoder, value: WorkflowAction) {
        val jsonEncoder = encoder as? JsonEncoder
            ?: throw SerializationException("WorkflowAction supports JSON only")
        when (value) {
            is WorkflowAction.Pause -> encodeAction(jsonEncoder, "pause", value)
            is WorkflowAction.Resume -> encodeAction(jsonEncoder, "resume", value)
            is WorkflowAction.Cancel -> encodeAction(jsonEncoder, "cancel", value)
            is WorkflowAction.Stop -> encodeAction(jsonEncoder, "stop", value)
            is WorkflowAction.Retry -> encodeAction(jsonEncoder, "retry", value)
            is WorkflowAction.Decide -> encodeAction(jsonEncoder, "decide", value)
            is WorkflowAction.Append -> encodeAction(jsonEncoder, "append", value)
            is WorkflowAction.Fork -> encodeAction(jsonEncoder, "fork", value)
            is WorkflowAction.Unknown -> jsonEncoder.encodeJsonElement(value.raw)
        }
    }

    override fun deserialize(decoder: Decoder): WorkflowAction {
        val jsonDecoder = decoder as? JsonDecoder
            ?: throw SerializationException("WorkflowAction supports JSON only")
        val raw = jsonDecoder.decodeJsonElement() as? JsonObject
            ?: throw SerializationException("WorkflowAction expects a JSON object")
        val kind = raw["kind"]?.jsonPrimitive?.content
        val serializer = kind?.let { variants[it] }
            ?: return WorkflowAction.Unknown(kind, raw)
        val withoutKind = JsonObject(raw.filterKeys { it != "kind" })
        return jsonDecoder.json.decodeFromJsonElement(serializer, withoutKind)
    }

    @Suppress("UNCHECKED_CAST")
    private fun encodeAction(encoder: JsonEncoder, kind: String, value: WorkflowAction) {
        val serializer = variants.getValue(kind) as KSerializer<WorkflowAction>
        val body = encoder.json.encodeToJsonElement(serializer, value) as JsonObject
        encoder.encodeJsonElement(
            JsonObject(
                buildMap {
                    put("kind", kotlinx.serialization.json.JsonPrimitive(kind))
                    body.forEach { (k, v) -> if (k != "kind") put(k, v) }
                },
            ),
        )
    }
}
