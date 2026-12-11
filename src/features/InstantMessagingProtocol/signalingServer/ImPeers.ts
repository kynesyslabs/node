/**
 * Represents a connected peer in the signaling server
 */
export interface ImPeer {
    id: string
    ws: WebSocket
    publicKey: Uint8Array
    signingPublicKey: Uint8Array
    deliverQueued: boolean
    /**
     * Whether the ID is the hex of the key that signed the registration. An
     * ID that is not was chosen by whoever registered first, proves nothing
     * about who holds it, and is marked so to the peers that look it up.
     */
    keyBound: boolean
}


