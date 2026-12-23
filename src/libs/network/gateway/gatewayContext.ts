/** A request a whitelisted gateway signed for this node. */
export interface GatewayContext {
    gateway: string
    /** The client address the gateway signed for. */
    clientIP: string
    /** What the signature covers: sha256 of the POST body, or of the GET target. */
    bodyHash: string
}

const contexts = new WeakMap<Request, GatewayContext>()

export function setGatewayContext(req: Request, context: GatewayContext): void {
    contexts.set(req, context)
}

export function getGatewayContext(req: Request): GatewayContext | undefined {
    return contexts.get(req)
}
