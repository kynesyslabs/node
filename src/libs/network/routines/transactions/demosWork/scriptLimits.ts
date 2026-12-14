import type { DemoScript } from "@kynesyslabs/demosdk/types"

/** Most step runs a DemosWork script may ask for, over all its operations. */
export const MAX_DEMOSWORK_STEP_RUNS = 64

function isDistinctNames(list: unknown): list is string[] {
    return (
        Array.isArray(list) &&
        list.every(entry => typeof entry === "string") &&
        new Set(list).size === list.length
    )
}

function definesOwn(record: unknown, name: string): boolean {
    return !!record && typeof record === "object" && Object.hasOwn(record, name)
}

/**
 * A step handleStep can record a result on: a string id and an output object.
 * Checked before any step runs, so a step that would fail only after its
 * outbound work never starts.
 */
function isRunnableStep(step: unknown): boolean {
    if (!step || typeof step !== "object") return false
    const { id, output } = step as { id?: unknown; output?: unknown }
    return typeof id === "string" && !!output && typeof output === "object" && !Array.isArray(output)
}

/**
 * Why `script` must not run, or null when it may. processOperations runs one
 * operation per operationOrder entry and one step per entry of a base
 * operation's id, so both must be arrays of distinct names, a step id may be
 * listed by at most one base operation in operationOrder, and those operations
 * may add up to at most MAX_DEMOSWORK_STEP_RUNS step runs. Every name it
 * runs must be defined by the script itself (an own property), so an
 * undefined or inherited name such as "__proto__" never reaches a step, and
 * every step it runs must have a string id and an output object.
 */
export function demoScriptRefusal(script: DemoScript): string | null {
    const order: unknown = script?.operationOrder
    if (!isDistinctNames(order)) {
        return "DemosWork script refused: operationOrder must list distinct operation names"
    }
    const operations: unknown = script.operations
    const steps: unknown = script.steps
    const listedSteps = new Set<string>()
    let stepRuns = 0
    for (const name of order) {
        if (!definesOwn(operations, name)) {
            return "DemosWork script refused: operationOrder names an operation the script does not define"
        }
        const operation: any = (operations as Record<string, unknown>)[name]
        if (operation?.operationType !== "base") continue
        const stepIds: unknown = operation.id
        if (!Array.isArray(stepIds)) {
            return "DemosWork script refused: operation step list missing or not distinct"
        }
        // Checked on the length alone, before any step id is read.
        if (stepRuns + stepIds.length > MAX_DEMOSWORK_STEP_RUNS) {
            return `DemosWork script refused: more than ${MAX_DEMOSWORK_STEP_RUNS} step runs`
        }
        if (
            !isDistinctNames(stepIds) ||
            stepIds.some(stepId => listedSteps.has(stepId))
        ) {
            return "DemosWork script refused: operation step list missing or not distinct"
        }
        if (stepIds.some(stepId => !definesOwn(steps, stepId))) {
            return "DemosWork script refused: an operation names a step the script does not define"
        }
        if (stepIds.some(stepId => !isRunnableStep((steps as Record<string, unknown>)[stepId]))) {
            return "DemosWork script refused: a step lacks its id or its output object"
        }
        stepIds.forEach(stepId => listedSteps.add(stepId))
        stepRuns += stepIds.length
    }
    return null
}
