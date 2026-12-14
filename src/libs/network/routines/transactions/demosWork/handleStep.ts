import type { ReadAbiBudget } from "src/features/multichain/routines/readAbiBudget"
import { WorkStep } from "@kynesyslabs/demosdk/demoswork"
import log from "src/utilities/logger"
import { StepResult } from "./handleDemosWorkRequest"
// SECTION Operation types
import { IWeb2Request, XMScript } from "@kynesyslabs/demosdk/types"
// SECTION Handlers
import type { INativePayload } from "@kynesyslabs/demosdk/types"
import multichainDispatcher from "src/features/multichain/XMDispatcher"
import { handleWeb2ProxyRequest } from "../handleWeb2ProxyRequest"
import handleL2PS from "../handleL2PS"
import type { L2PSTransaction } from "@kynesyslabs/demosdk/types"
import _ from "lodash"
import handleNativeRequest from "../handleNativeRequest"
import { featureDisabledMessage } from "src/libs/network/outboundSwitches"
import type { Web2FetchCaller } from "src/features/web2/web2FetchLimiter"
import { logField } from "src/features/multichain/routines/errorKind"
// ? Remove this proxy if possible
const handleXMRequest = multichainDispatcher

// ANCHOR - Handle the step
// This method is responsible for handling the step and compiling the result
export default async function handleStep(
    step: WorkStep,
    web2Caller: Web2FetchCaller | undefined,
    readBudget: ReadAbiBudget,
): Promise<StepResult> {
    const stepResult: StepResult = {
        step: step,
        success: false,
        error: "Not implemented",
    }
    let result: any = null
    // ? Do we have to do any additional check on the step?
    // Iterating over the step content
    const context = step.context
    const task = step.content
    log.info(
        "[demosWork] [handleStep] Handling a step with context: " +
            logField(context) +
            " and description: " +
            logField(step.description),
    )
    // A step the operator switched off must fail the operation, not be
    // recorded as done with the refusal as its output.
    if (context === "xm" || context === "web2") {
        const disabled = featureDisabledMessage(context)
        if (disabled) {
            stepResult.error = disabled
            return stepResult
        }
    }
    stepResult.success = true // Until proven otherwise
    if (context === "xm") {
        // REVIEW Implement the logic for xm steps
        const xmScript = task as XMScript
        result = await handleXMRequest.digest(xmScript, readBudget)
        // A refused or fully failed XM script must stop the operation like
        // any other failed step.
        if (result?.success !== true) {
            stepResult.success = false
            stepResult.error = String(result?.message ?? "XM operation failed")
        }
    } else if (context === "web2") {
        const web2Request = task as IWeb2Request
        result = await handleWeb2ProxyRequest({ web2Request }, web2Caller)
        // A refused request (non-2xx origin, proxy failure) has no data for
        // the next steps to build on.
        if (result?.result !== 200) {
            stepResult.success = false
            stepResult.error =
                typeof result?.extra === "string"
                    ? result.extra
                    : `web2 request failed with status ${result?.result}`
        }
    } else if (context === "l2ps") {
        const l2psScript = task as unknown as L2PSTransaction
        result = await handleL2PS(l2psScript)
        if (result?.result !== 200) {
            stepResult.success = false
            stepResult.error = `l2ps step failed with status ${result?.result}`
        }
    }
    // ? // TODO: Add the other contexts
    else if (context === "activitypub") {
        const activitypubScript = task as unknown // Add typing (e.g. ActivityPubMessage)
        result = "Not implemented"
        stepResult.error = "Not implemented"
        stepResult.success = false
    } else if (context === "native") {
        const nativePayload = task as INativePayload
        result = await handleNativeRequest(nativePayload)
        if (result?.result !== 200) {
            stepResult.success = false
            stepResult.error = `native step failed with status ${result?.result}`
        }
    } else {
        result = "Unknown context: " + context
        stepResult.error = "Unknown context: " + context
        stepResult.success = false
    }
    // Compile the step result
    // ? Check typing with jeff
    step.output[step.id] = result // REVIEW Is this the correct way to do this?
    stepResult.step = step
    return stepResult
}
