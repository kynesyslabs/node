/**
 * Ed25519 public keys (hex) of the OmniPoint gateways each network accepts
 * user traffic from, by the chain id in its genesis (`properties.id`).
 *
 * Kept in the source so a node runner cannot switch the gate off. A network
 * that is not listed, or lists no key, runs without the gate: devnets and
 * tests reach the node directly.
 */
export const GATEWAY_KEYS: Readonly<Record<number, readonly string[]>> = {
    // Mainnet
    8587492: [
        "c7b1961aa370b3985ee5c5db9c8fe9098b921a037b00aff208ef6899b9869536",
        "52e173489a51fc00a4cbe4e9e6e58eff48c6409441a90dfac89c78c2c243cc51",
    ],
    // Launch rehearsal
    8587415: [
        "0782147e2111aeae851a5772685379d37dfd5051ff791197a9b790b32ebe9255",
        "e491d31f80bca909536be105ca7b3d65d78db172201d6f233f5cfd0b4306242e",
    ],
}

/**
 * Public RPC URL of the gateway each network's user calls go through, by
 * chain id. The node and the validator commands use it for their own user
 * calls, which another validator refuses when sent to it directly.
 */
export const GATEWAY_URLS: Readonly<Record<number, string>> = {
    // Mainnet
    8587492: "https://omnipoint.demos.network/rpc",
}
