/**
 * Whether the node refuses to operate without an active validator set. On
 * unless DEMOS_REQUIRE_VALIDATORS is exactly "false". Read at every call,
 * never memoised.
 */
export function validatorsRequired(
    env: Record<string, string | undefined> = process.env,
): boolean {
    return env.DEMOS_REQUIRE_VALIDATORS !== "false"
}
