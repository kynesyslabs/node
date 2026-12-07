/**
 * Ed25519 public keys and signatures the node refuses before any library
 * verify, whatever that library does with them.
 *
 * A public key of small order (one of the 8 points of the curve's torsion
 * subgroup) is refused in all 14 of its encodings: the 7 y values below, each
 * with either sign bit, as in libsodium's blocklist
 * (crypto_core/ed25519/ref10/ed25519_ref10.c, ge25519_has_small_order). A
 * signature whose scalar S is zero or not below the group order L is refused.
 *
 * Other lengths are left to the verify, which refuses them.
 */
const SMALL_ORDER_Y = [
    "0000000000000000000000000000000000000000000000000000000000000000", // 0, order 4
    "0100000000000000000000000000000000000000000000000000000000000000", // 1, order 1
    "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05", // order 8
    "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a", // order 8
    "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", // p - 1, order 2
    "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", // p, order 4
    "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", // p + 1, order 1
].map(hex => Uint8Array.from(Buffer.from(hex, "hex")))

/** L = 2^252 + 27742317777372353535851937790883648493, little-endian. */
const GROUP_ORDER = Uint8Array.from(
    Buffer.from("edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010", "hex"),
)

/** Whether a 32-byte ed25519 public key encodes a point of small order. */
export function isSmallOrderEd25519Key(publicKey: ArrayLike<number>): boolean {
    if (publicKey?.length !== 32) return false
    return SMALL_ORDER_Y.some(y =>
        y.every((b, i) => (i === 31 ? publicKey[i] & 0x7f : publicKey[i]) === b),
    )
}

/** Whether a 64-byte ed25519 signature's S is zero or not below L. */
export function hasOutOfRangeEd25519S(signature: ArrayLike<number>): boolean {
    if (signature?.length !== 64) return false
    let zero = true
    for (let i = 32; i < 64; i++) if (signature[i] !== 0) zero = false
    if (zero) return true
    for (let i = 31; i >= 0; i--) {
        if (signature[32 + i] !== GROUP_ORDER[i]) return signature[32 + i] > GROUP_ORDER[i]
    }
    return true
}

/**
 * Whether an ed25519 verify of `signature` by `publicKey` must fail before the
 * library is asked: the key is of small order, or S is zero or not below L.
 */
export function isRefusedEd25519(
    publicKey: ArrayLike<number>,
    signature: ArrayLike<number>,
): boolean {
    return isSmallOrderEd25519Key(publicKey) || hasOutOfRangeEd25519S(signature)
}
