/**
 * Why a value an identity routine uses as a key of a plain-object bucket
 * (`xm[chain][subchain]`, `nomis[chain][subchain]`, `pqc[algorithm]`) is
 * refused, or null. A name every object inherits (`__proto__`, `constructor`,
 * `toString`) indexes the prototype, not the account's bucket: assigning
 * through `xm["__proto__"]` writes to Object.prototype, which every object in
 * the process then inherits. Keys are compared in the string form the
 * property lookup uses, so an array `["__proto__"]` is refused too.
 */
export function inheritedKeyRefusal(keys: Record<string, unknown>): string | null {
    for (const [field, value] of Object.entries(keys)) {
        if (String(value) in Object.prototype) {
            return `${field} ${JSON.stringify(String(value))} is a reserved name`
        }
    }
    return null
}
