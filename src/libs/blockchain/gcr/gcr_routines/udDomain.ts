/** A DNS name is at most 253 characters, a label at most 63. */
export const UD_DOMAIN_MAX_LENGTH = 253

const UD_DOMAIN_SHAPE =
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i

/**
 * Refuses anything that cannot be an Unstoppable domain before it is hashed:
 * namehash runs on the main thread and its cost grows with the input.
 */
export function checkUdDomain(domain: unknown): string {
    if (
        typeof domain !== "string" ||
        domain.length > UD_DOMAIN_MAX_LENGTH ||
        !UD_DOMAIN_SHAPE.test(domain)
    ) {
        throw new Error("Invalid domain")
    }
    return domain
}
