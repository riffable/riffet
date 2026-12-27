package riffet.ui.session

import riffet.contracts.WORKFLOW_BUDGET_ATTEMPTS
import riffet.contracts.WorkflowAttempt
import riffet.contracts.WorkflowAttemptStatus
import riffet.contracts.WorkflowDelivery
import riffet.contracts.WorkflowRun
import riffet.contracts.WorkflowStep
import riffet.contracts.WorkflowVerdict

/** Earlier versions belong to a step, including attempts superseded by a retry. */
class WorkflowVersion(
    val attempt: WorkflowAttempt,
    val delivery: WorkflowDelivery,
    val readers: List<WorkflowAttempt>,
    val onlyEarlierRead: Boolean,
    val previous: WorkflowDelivery?,
    val lastRead: WorkflowDelivery?,
)

/** The API orders attempts oldest first and the stored versions inside each attempt newest first. */
fun WorkflowRun.deliveryHistory(): List<WorkflowVersion> {
    val readers = mutableMapOf<String, MutableList<WorkflowAttempt>>()
    for (attempt in attempts) {
        val read = attempt.reviewedVersionIds?.toSet() ?: continue
        for (input in attempt.inputDeliveries.orEmpty()) {
            val id = input.delivery.versionId
            if (id in read) readers.getOrPut(id) { mutableListOf() }.add(attempt)
        }
    }
    val seen = mutableSetOf<String>()
    val previous = mutableMapOf<Pair<String, String>, WorkflowDelivery>()
    val lastRead = mutableMapOf<Pair<String, String>, WorkflowDelivery>()
    val versions = mutableListOf<WorkflowVersion>()
    for (attempt in attempts) {
        val current = attempt.delivery ?: continue
        for (version in attempt.deliveries.orEmpty().asReversed() + current) {
            val key = attempt.stepId to version.base
            val by = readers[version.versionId].orEmpty()
            versions += WorkflowVersion(
                attempt, version, by, by.isEmpty() && attempt.stepId in seen,
                previous.put(key, version), lastRead[key],
            )
            if (by.isNotEmpty()) {
                seen += attempt.stepId
                lastRead[key] = version
            }
        }
    }
    return versions.asReversed()
}

/** Only a fail decision that actually starts another round is a request for rework. */
fun WorkflowRun.canRequestRework(step: WorkflowStep, attempt: WorkflowAttempt): Boolean {
    val repeat = step.repeat ?: return false
    if (repeat.verdict != WorkflowVerdict.FAIL || attempts.size >= WORKFLOW_BUDGET_ATTEMPTS ||
        !step.isOwnerDecision || attempt.status != WorkflowAttemptStatus.WAITING || attempt.supersededAt != null
    ) return false
    val prior = attempts.asReversed().asSequence().filter { it.stepId == step.id }
    return prior.dropWhile { it.id != attempt.id }.drop(1).takeWhile {
        it.status == WorkflowAttemptStatus.COMPLETED && it.verdict == repeat.verdict
    }.count() < repeat.limit
}
