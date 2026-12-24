/**
 * Bounds on a Storage Program ACL under `storageAclCap`. The storage fee
 * prices the data only, and every read of a program matches the reader
 * against the ACL's lists in the database, so an ACL is kept within one
 * pricing chunk and its entries in lowercase hex, which the lookup matches
 * by containment instead of expanding every entry. A reader is always a
 * verified address, so an entry that is not hex could never match anyone.
 */
export const STORAGE_ACL_MAX_BYTES = 8192
/** Entries across allowed, blacklisted and every group's members. */
export const STORAGE_ACL_MAX_ENTRIES = 128
export const STORAGE_ACL_MAX_GROUPS = 16
export const STORAGE_ACL_MAX_GROUP_NAME = 64

const ACL_MODES = new Set(["owner", "public", "restricted"])
const ACL_KEYS = new Set(["mode", "allowed", "blacklisted", "groups"])
const GROUP_KEYS = new Set(["members", "permissions"])
const PERMISSIONS = new Set(["read", "write", "delete"])
/** An address in lowercase hex, with or without 0x. */
const ADDRESS = /^(?:0x)?[0-9a-f]{2,256}$/

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function listRefusal(name: string, list: unknown): string | null {
    if (list === undefined) return null
    if (!Array.isArray(list)) return `ACL ${name} must be an array of addresses`
    for (const entry of list) {
        if (typeof entry !== "string" || !ADDRESS.test(entry)) {
            return `ACL ${name} entries must be addresses in lowercase hex`
        }
    }
    return null
}

function groupsRefusal(groups: unknown): { refusal: string | null; members: number } {
    if (groups === undefined) return { refusal: null, members: 0 }
    if (!isRecord(groups)) return { refusal: "ACL groups must be an object", members: 0 }
    const names = Object.keys(groups)
    if (names.length > STORAGE_ACL_MAX_GROUPS) {
        return { refusal: `ACL has ${names.length} groups, more than ${STORAGE_ACL_MAX_GROUPS}`, members: 0 }
    }
    let members = 0
    for (const name of names) {
        if (name.length === 0 || name.length > STORAGE_ACL_MAX_GROUP_NAME) {
            return { refusal: `ACL group names take 1 to ${STORAGE_ACL_MAX_GROUP_NAME} characters`, members }
        }
        const group = groups[name]
        if (!isRecord(group) || Object.keys(group).some(key => !GROUP_KEYS.has(key))) {
            return { refusal: `ACL group ${name} must be an object of members and permissions`, members }
        }
        const refusal = listRefusal(`group ${name} members`, group.members)
        if (refusal) return { refusal, members }
        if (!Array.isArray(group.members)) return { refusal: `ACL group ${name} must have members`, members }
        members += group.members.length
        const permissions = group.permissions
        if (
            !Array.isArray(permissions) ||
            permissions.some(p => typeof p !== "string" || !PERMISSIONS.has(p)) ||
            new Set(permissions).size !== permissions.length
        ) {
            return { refusal: `ACL group ${name} permissions must be distinct of read, write, delete`, members }
        }
    }
    return { refusal: null, members }
}

/** Why `acl` cannot be stored as a Storage Program ACL, or null. */
export function storageAclRefusal(acl: unknown): string | null {
    if (!isRecord(acl)) return "ACL must be an object"
    if (Object.keys(acl).some(key => !ACL_KEYS.has(key))) {
        return "ACL takes only mode, allowed, blacklisted and groups"
    }
    if (typeof acl.mode !== "string" || !ACL_MODES.has(acl.mode)) {
        return "ACL mode must be one of: owner, public, restricted"
    }
    // Before any entry is read, so a large ACL is refused for its size alone
    const bytes = Buffer.byteLength(JSON.stringify(acl), "utf8")
    if (bytes > STORAGE_ACL_MAX_BYTES) {
        return `ACL takes ${bytes} bytes, more than ${STORAGE_ACL_MAX_BYTES}`
    }
    const refusal = listRefusal("allowed", acl.allowed) ?? listRefusal("blacklisted", acl.blacklisted)
    if (refusal) return refusal
    const groups = groupsRefusal(acl.groups)
    if (groups.refusal) return groups.refusal
    const entries =
        (Array.isArray(acl.allowed) ? acl.allowed.length : 0) +
        (Array.isArray(acl.blacklisted) ? acl.blacklisted.length : 0) +
        groups.members
    if (entries > STORAGE_ACL_MAX_ENTRIES) {
        return `ACL has ${entries} entries, more than ${STORAGE_ACL_MAX_ENTRIES}`
    }
    return null
}
