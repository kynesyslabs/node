/**
 * Outside confirmTx validations share one gate across HTTP and
 * OmniProtocol: a few run at once, some wait in a short queue and the rest
 * get a signed "busy" refusal. The node's own confirms never wait.
 */

import { beforeEach, describe, expect, it, mock } from "bun:test"
import { mockLogger } from "@/utilities/testSupport/coreMocks"

mockLogger("src/utilities/logger")

let open: () => void = () => {}
let gate = Promise.resolve()
let running = 0
let most = 0
const confirmTransaction = mock(async () => {
    most = Math.max(most, ++running)
    await gate
    running--
    return { data: { valid: false, message: "refused", reference_block: null, gas_operation: null, transaction: null }, signature: null, rpc_public_key: null }
})
mock.module("src/libs/blockchain/routines/validateTransaction", () => ({ confirmTransaction }))
mock.module("src/libs/blockchain/validation/txValidatorPool", () => ({
    __esModule: true,
    default: {
        getInstance: () => ({ sign: async () => ({ signature: new Uint8Array(1) }) }),
    },
}))

const { handleValidateTransaction } = await import("./endpointValidation")
const { resetConfirmGate, TX_CONFIRMS_BUSY } = await import("./utils/confirmGate")
const { TX_CONFIRMS_MAX_CONCURRENT, TX_CONFIRMS_MAX_QUEUE } = await import("src/utilities/constants")

const tx = { hash: "0xh", content: { gcr_edits: [] } } as never

beforeEach(() => {
    resetConfirmGate()
    running = 0
    most = 0
    confirmTransaction.mockClear()
    gate = new Promise<void>(resolve => (open = resolve))
})

describe("confirm gate", () => {
    it("runs a few outside confirms at once, queues some and refuses the rest as busy", async () => {
        const total = TX_CONFIRMS_MAX_CONCURRENT + TX_CONFIRMS_MAX_QUEUE + 3
        const calls = Array.from({ length: total }, () => handleValidateTransaction(tx, "0xsender"))
        await new Promise(resolve => setTimeout(resolve, 20))
        expect(running).toBe(TX_CONFIRMS_MAX_CONCURRENT)
        open()
        const out = await Promise.all(calls)
        const busy = out.filter(v => v.data.message === TX_CONFIRMS_BUSY)
        expect(busy).toHaveLength(3)
        for (const v of busy) {
            expect(v.data.valid).toBe(false)
            expect(v.signature).not.toBeNull()
        }
        expect(most).toBe(TX_CONFIRMS_MAX_CONCURRENT)
        expect(confirmTransaction).toHaveBeenCalledTimes(TX_CONFIRMS_MAX_CONCURRENT + TX_CONFIRMS_MAX_QUEUE)
    })

    it("never holds the node's own confirms in the gate", async () => {
        const outside = Array.from({ length: TX_CONFIRMS_MAX_CONCURRENT + TX_CONFIRMS_MAX_QUEUE }, () =>
            handleValidateTransaction(tx, "0xsender"),
        )
        await new Promise(resolve => setTimeout(resolve, 20))
        const own = handleValidateTransaction(tx, "0xsender", { local: true })
        await new Promise(resolve => setTimeout(resolve, 20))
        expect(running).toBe(TX_CONFIRMS_MAX_CONCURRENT + 1)
        open()
        expect((await own).data.message).toBe("refused")
        await Promise.all(outside)
    })
})
