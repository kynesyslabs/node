// REVIEW: MessageFramer - Parse TCP stream into complete OmniProtocol messages
import log from "src/utilities/logger"
import { handleError } from "src/errors"
import { Buffer } from "buffer"
import { crc32 } from "crc"
import type {
    OmniMessage,
    OmniMessageHeader,
    ParsedOmniMessage,
} from "../types/message"
import { PrimitiveDecoder, PrimitiveEncoder } from "../serialization/primitives"
import { AUTH_BLOCK_MAX_BYTES, AuthBlockParser } from "../auth/parser"
import type { AuthBlock } from "../auth/types"
import { InvalidAuthBlockFormatError } from "../types/errors"
import {
    SMALL_REQUEST_MAX_PAYLOAD_SIZE,
    SMALL_REQUEST_OPCODES,
    PREAUTH_MAX_PAYLOAD_SIZE,
    OMNI_REQUEST_MIN_CHARGE_BYTES,
    UNSIGNED_NODE_CALL_MAX_PAYLOAD_SIZE,
} from "../constants"
import { OmniOpcode } from "../protocol/opcodes"

/** A frame announced a payload larger than the framer currently accepts. */
export class FrameTooLargeError extends Error {
    constructor(
        public readonly payloadLength: number,
        public readonly limit: number,
        public readonly kind: "nodeCall" | "smallRequest" | "authBlock" | "connection" = "connection",
    ) {
        super(`Payload size ${payloadLength} exceeds maximum ${limit}`)
        this.name = "FrameTooLargeError"
    }
}

/**
 * MessageFramer handles parsing of TCP byte streams into complete OmniProtocol messages
 *
 * Message format:
 * ┌──────────────┬────────────┬──────────────┐
 * │   Header     │  Payload   │   Checksum   │
 * │  12 bytes    │  variable  │   4 bytes    │
 * └──────────────┴────────────┴──────────────┘
 *
 * Header format (12 bytes):
 * - version: 2 bytes (uint16, big-endian)
 * - opcode: 1 byte (uint8)
 * - flags: 1 byte (uint8)
 * - payloadLength: 4 bytes (uint32, big-endian)
 * - sequence: 4 bytes (uint32, big-endian) - message ID
 */
export class MessageFramer {
    private buffer: Buffer = Buffer.alloc(0)
    /** Storage with spare room that `buffer` is a view of while a frame is partial. */
    private store: Buffer = Buffer.alloc(0)

    /** Minimum header size in bytes */
    private static readonly HEADER_SIZE = 12
    /** The opcode every answer travels under. */
    private static readonly ANSWER_OPCODE = 0xff
    /** Room for an auth block, which the announced frame size leaves out. */
    private static readonly AUTH_BLOCK_ROOM = AUTH_BLOCK_MAX_BYTES
    /** Storage kept between frames however little is buffered. */
    private static readonly SPARE_KEEP_BYTES = 64 * 1024
    /** Checksum size in bytes (CRC32) */
    private static readonly CHECKSUM_SIZE = 4
    /** Minimum complete message size */
    private static readonly MIN_MESSAGE_SIZE =
        MessageFramer.HEADER_SIZE + MessageFramer.CHECKSUM_SIZE
    /** Maximum payload size (16MB) to prevent DoS attacks */
    static readonly MAX_PAYLOAD_SIZE = 16 * 1024 * 1024
    /** Bytes of the buffer shown when an auth block fails to parse */
    private static readonly AUTH_ERROR_LOG_PREFIX_BYTES = 32

    private maxPayloadSize = MessageFramer.MAX_PAYLOAD_SIZE

    /**
     * Lower (or restore) the largest payload a frame may announce, e.g.
     * while the connection has not authenticated yet. Never above
     * MAX_PAYLOAD_SIZE.
     */
    setMaxPayloadSize(bytes: number): void {
        this.maxPayloadSize = Math.min(bytes, MessageFramer.MAX_PAYLOAD_SIZE)
    }

    private smallRequestCaps = false
    private trustedNodeCalls = false
    private admitNodeCall: ((bytes: number) => boolean) | null = null
    private nodeCallAdmitted = false
    private nodeCallRejected = false

    /** Check the announced size once, before CRC or auth verification. */
    setNodeCallAdmission(admit: (bytes: number) => boolean): void {
        this.admitNodeCall = admit
    }

    /** Only a chain-recognized validator may bypass the NODE_CALL limits. */
    trustNodeCalls(): void {
        this.trustedNodeCalls = true
    }

    /**
     * Hold requests on SMALL_REQUEST_OPCODES to SMALL_REQUEST_MAX_PAYLOAD_SIZE,
     * whoever sends them: on by the side that serves requests.
     */
    capSmallRequests(): void {
        this.smallRequestCaps = true
    }

    private largeFrameAllowed: (opcode: number, sequence: number) => boolean =
        () => false

    private unwantedReply: (sequence: number, payloadLength: number) => boolean = () => false
    /** Bytes of an unwanted answer frame still to drop as they arrive. */
    private skipping = 0

    /**
     * Answer frames (0xff) that `unwanted` names, by sequence and announced
     * payload length, are dropped from their header: their bytes are
     * discarded as they arrive, never buffered, checksummed or decoded, and
     * extractMessage reports them as unsolicited.
     */
    setUnwantedReply(unwanted: (sequence: number, payloadLength: number) => boolean): void {
        this.unwantedReply = unwanted
    }

    /**
     * Frames past the lowered cap that `allowed` names (e.g. the answer to a
     * request this side sent) may still use the full MAX_PAYLOAD_SIZE.
     */
    setLargeFrameAllowance(
        allowed: (opcode: number, sequence: number) => boolean,
    ): void {
        this.largeFrameAllowed = allowed
    }

    /**
     * Whole size of the frame at the head of the buffer as its header
     * announces it (header, payload, checksum; auth block not counted), or
     * the buffered bytes while the header is still incomplete.
     */
    announcedFrameBytes(): number {
        if (this.buffer.length < MessageFramer.HEADER_SIZE) {
            return this.buffer.length
        }
        return (
            MessageFramer.MIN_MESSAGE_SIZE + this.buffer.readUInt32BE(4)
        )
    }

    /**
     * Drops the reference to a large storage once every buffered byte has
     * been taken: a frame already returned keeps its own view, and an idle
     * connection does not hold the size of the largest frame it ever read.
     */
    private releaseDrainedStore(): void {
        if (this.buffer.length === 0 && this.store.length > 64 * 1024) {
            this.store = Buffer.alloc(0)
            this.buffer = this.store
        }
    }

    /**
     * Add data received from TCP socket
     * @param chunk Raw data from socket
     */
    addData(chunk: Buffer): void {
        if (this.skipping > 0) {
            const dropped = Math.min(this.skipping, chunk.length)
            this.skipping -= dropped
            chunk = chunk.subarray(dropped)
            if (chunk.length === 0) return
        }
        const live = this.buffer.length
        const needed = live + chunk.length
        // Where the buffered bytes sit in the storage, or -1 when they are not in it.
        let start =
            live > 0 && this.buffer.buffer === this.store.buffer
                ? this.buffer.byteOffset - this.store.byteOffset
                : -1
        if (start < 0 || start + needed > this.store.length) {
            // Doubles while a frame is partial, so a frame is copied a bounded
            // number of times, but not past the frame the header announces.
            let size = live > 0 ? needed * 2 : needed
            if (live >= MessageFramer.HEADER_SIZE) {
                size = Math.max(needed, Math.min(size, this.announcedFrameBytes() + MessageFramer.AUTH_BLOCK_ROOM))
            }
            const store = Buffer.allocUnsafeSlow(size)
            store.set(this.buffer, 0)
            this.store = store
            start = 0
        }
        // Only ever writes past the buffered bytes: messages already returned are views of this storage.
        this.store.set(chunk, start + live)
        this.buffer = this.store.subarray(start, start + needed)
    }

    /**
     * Try to extract a complete message from buffered data
     * @returns Complete message with auth block or null if insufficient data
     */
    extractMessage(): ParsedOmniMessage | null {
        // Need at least header + checksum to proceed
        if (this.buffer.length < MessageFramer.MIN_MESSAGE_SIZE) {
            return null
        }

        // Parse header to get payload length
        const header = this.parseHeader()
        if (!header) {
            return null // Invalid header
        }

        let offset = MessageFramer.HEADER_SIZE

        // Check if auth block is present (Flags bit 0)
        let auth: AuthBlock | null = null
        if (this.isAuthRequired(header)) {
            // Refused as soon as its lengths show it past the bound, which
            // the storage of a partial frame is sized on.
            const authSize = AuthBlockParser.knownSize(this.buffer, offset)
            if (authSize > AUTH_BLOCK_MAX_BYTES) {
                this.buffer = Buffer.alloc(0)
                this.store = Buffer.alloc(0)
                throw new FrameTooLargeError(authSize, AUTH_BLOCK_MAX_BYTES, "authBlock")
            }
            // A partial auth block waits for more data.
            if (!AuthBlockParser.isComplete(this.buffer, offset)) {
                return null
            }

            try {
                const authResult = AuthBlockParser.parse(this.buffer, offset)
                auth = authResult.auth
                offset += authResult.bytesRead
            } catch (error) {
                handleError(error, "NETWORK", { source: "OmniProtocol MessageFramer.extractMessage" })
                // Bounded: this runs on every chunk until the frame parses,
                // and the buffer can hold a whole partial frame.
                const head = this.buffer
                    .subarray(0, MessageFramer.AUTH_ERROR_LOG_PREFIX_BYTES)
                    .toString("hex")
                log.error(
                    `Failed to parse auth block: ${error} (buffered ${this.buffer.length} bytes, ` +
                        `offset ${offset}, opcode 0x${header.opcode.toString(16)}, ` +
                        `payloadLength ${header.payloadLength}, head ${head})`,
                )
                throw new InvalidAuthBlockFormatError(
                    "Failed to parse auth block",
                )
            }
        }

        // Calculate total message size including auth block
        const totalSize =
            offset + header.payloadLength + MessageFramer.CHECKSUM_SIZE

        if (header.opcode === 0xff && this.unwantedReply(header.sequence, header.payloadLength)) {
            const held = Math.min(this.buffer.length, totalSize)
            this.skipping = totalSize - held
            this.buffer = this.buffer.subarray(held)
            return { header, auth: null, payload: Buffer.alloc(0), unsolicited: true }
        }

        // Check if we have the complete message
        if (this.buffer.length < totalSize) {
            return null // Need more data
        }

        // Extract complete message
        const messageBuffer = this.buffer.subarray(0, totalSize)
        this.buffer = this.buffer.subarray(totalSize)
        this.nodeCallAdmitted = false
        this.releaseDrainedStore()
        if (this.nodeCallRejected) {
            this.nodeCallRejected = false
            // Refuse before CRC, signature verification, or JSON decoding.
            return { header, auth: null, payload: Buffer.alloc(0), budgetRejected: true }
        }

        // Parse payload and checksum
        const payload = messageBuffer.subarray(
            offset,
            offset + header.payloadLength,
        )
        const checksumOffset = offset + header.payloadLength
        const checksum = messageBuffer.readUInt32BE(checksumOffset)

        // Validate checksum (over everything except checksum itself)
        if (!this.validateChecksum(messageBuffer, checksum)) {
            throw new Error(
                "Message checksum validation failed - corrupted data",
            )
        }

        return {
            header,
            auth,
            payload,
            largeUntrustedNodeCall: header.opcode === OmniOpcode.NODE_CALL &&
                header.payloadLength > UNSIGNED_NODE_CALL_MAX_PAYLOAD_SIZE &&
                !this.trustedNodeCalls,
        }
    }

    /**
     * Extract legacy message without auth block parsing (for backwards compatibility)
     */
    extractLegacyMessage(): OmniMessage | null {
        // Need at least header + checksum to proceed
        if (this.buffer.length < MessageFramer.MIN_MESSAGE_SIZE) {
            return null
        }

        // Parse header to get payload length
        const header = this.parseHeader()
        if (!header) {
            return null // Invalid header
        }

        // Calculate total message size
        const totalSize =
            MessageFramer.HEADER_SIZE +
            header.payloadLength +
            MessageFramer.CHECKSUM_SIZE

        // Check if we have the complete message
        if (this.buffer.length < totalSize) {
            return null // Need more data
        }

        // Extract complete message
        const messageBuffer = this.buffer.subarray(0, totalSize)
        this.buffer = this.buffer.subarray(totalSize)
        this.nodeCallAdmitted = false
        this.releaseDrainedStore()

        // Parse payload and checksum
        const payloadOffset = MessageFramer.HEADER_SIZE
        const checksumOffset = payloadOffset + header.payloadLength

        const payload = messageBuffer.subarray(payloadOffset, checksumOffset)
        const checksum = messageBuffer.readUInt32BE(checksumOffset)

        // Validate checksum
        if (!this.validateChecksum(messageBuffer, checksum)) {
            throw new Error(
                "Message checksum validation failed - corrupted data",
            )
        }

        return {
            header,
            payload,
            checksum,
        }
    }

    /**
     * Parse header from current buffer
     * @returns Parsed header or null if insufficient data
     * @private
     */
    private parseHeader(): OmniMessageHeader | null {
        if (this.buffer.length < MessageFramer.HEADER_SIZE) {
            return null
        }

        let offset = 0

        // Version (2 bytes)
        const { value: version, bytesRead: versionBytes } =
            PrimitiveDecoder.decodeUInt16(this.buffer, offset)
        offset += versionBytes

        // Opcode (1 byte)
        const { value: opcode, bytesRead: opcodeBytes } =
            PrimitiveDecoder.decodeUInt8(this.buffer, offset)
        offset += opcodeBytes

        // Flags (1 byte); bit 0 announces an auth block.
        const { value: flags, bytesRead: flagsBytes } = PrimitiveDecoder.decodeUInt8(
            this.buffer,
            offset,
        )
        offset += flagsBytes

        // Payload length (4 bytes)
        const { value: payloadLength, bytesRead: lengthBytes } =
            PrimitiveDecoder.decodeUInt32(this.buffer, offset)
        offset += lengthBytes

        // Sequence/Message ID (4 bytes)
        const { value: sequence, bytesRead: sequenceBytes } =
            PrimitiveDecoder.decodeUInt32(this.buffer, offset)
        offset += sequenceBytes

        // Validate payload size to prevent DoS attacks
        const limit =
            payloadLength > this.maxPayloadSize &&
            payloadLength <= MessageFramer.MAX_PAYLOAD_SIZE &&
            this.largeFrameAllowed(opcode, sequence)
                ? MessageFramer.MAX_PAYLOAD_SIZE
                : this.maxPayloadSize
        // Requests only: answers travel under their own opcode.
        if (
            this.smallRequestCaps &&
            SMALL_REQUEST_OPCODES.has(opcode) &&
            payloadLength > SMALL_REQUEST_MAX_PAYLOAD_SIZE
        ) {
            this.buffer = Buffer.alloc(0)
            this.store = Buffer.alloc(0)
            throw new FrameTooLargeError(
                payloadLength,
                SMALL_REQUEST_MAX_PAYLOAD_SIZE,
                "smallRequest",
            )
        }
        if (
            this.smallRequestCaps &&
            opcode === OmniOpcode.NODE_CALL &&
            !this.trustedNodeCalls &&
            payloadLength > ((flags & 1) ? PREAUTH_MAX_PAYLOAD_SIZE : UNSIGNED_NODE_CALL_MAX_PAYLOAD_SIZE)
        ) {
            this.buffer = Buffer.alloc(0)
            this.store = Buffer.alloc(0)
            throw new FrameTooLargeError(
                payloadLength,
                (flags & 1) ? PREAUTH_MAX_PAYLOAD_SIZE : UNSIGNED_NODE_CALL_MAX_PAYLOAD_SIZE,
                "nodeCall",
            )
        }
        if (payloadLength > limit) {
            // Drop buffered data so we don't retain attacker-controlled bytes in memory
            this.buffer = Buffer.alloc(0)
            this.store = Buffer.alloc(0)
            throw new FrameTooLargeError(payloadLength, limit)
        }

        // Every request a peer that is not a proven validator sends is
        // answered on the main thread, so each one is charged, a small one
        // (a ping) at the least a request costs; answers are not requests.
        if (this.smallRequestCaps && opcode !== MessageFramer.ANSWER_OPCODE &&
            !this.trustedNodeCalls && !this.nodeCallAdmitted) {
            const charge = Math.max(payloadLength, OMNI_REQUEST_MIN_CHARGE_BYTES)
            if (this.admitNodeCall && !this.admitNodeCall(charge)) {
                this.nodeCallRejected = true
            }
            this.nodeCallAdmitted = true
        }

        return {
            version,
            opcode,
            sequence,
            payloadLength,
        }
    }

    /**
     * Validate message checksum (CRC32)
     * @param messageBuffer Complete message buffer (header + payload + checksum)
     * @param receivedChecksum Checksum from message
     * @returns true if checksum is valid
     * @private
     */
    private validateChecksum(
        messageBuffer: Buffer,
        receivedChecksum: number,
    ): boolean {
        // Calculate checksum over header + payload (excluding checksum itself)
        const dataToCheck = messageBuffer.subarray(
            0,
            messageBuffer.length - MessageFramer.CHECKSUM_SIZE,
        )
        const calculatedChecksum = crc32(dataToCheck)

        return calculatedChecksum === receivedChecksum
    }

    /**
     * Check if auth is required based on Flags bit 0
     */
    private isAuthRequired(header: OmniMessageHeader): boolean {
        // Flags is byte at offset 3 in header
        const flags = this.buffer[3]
        return (flags & 0x01) === 0x01 // Check bit 0
    }

    /**
     * Get current buffer size (for debugging/metrics)
     * @returns Number of bytes in buffer
     */
    getBufferSize(): number {
        return this.buffer.length
    }

    /**
     * Bytes of memory the framer holds: its storage, which outlives the
     * frames read from it, not only the bytes still buffered.
     */
    getRetainedBytes(): number {
        return this.buffer.length > 0 && this.buffer.buffer !== this.store.buffer
            ? this.store.length + this.buffer.length
            : this.store.length
    }

    /**
     * Gives up storage the buffered bytes no longer need, so a socket that
     * goes quiet after a large frame does not keep its storage. Storage still
     * sized for the frame being received is kept.
     */
    releaseSpare(): void {
        const live = this.buffer.length
        if (this.store.length <= MessageFramer.SPARE_KEEP_BYTES) return
        if (this.store.length <= 2 * Math.max(live, this.announcedFrameBytes() + MessageFramer.AUTH_BLOCK_ROOM)) return
        if (live === 0) {
            this.buffer = Buffer.alloc(0)
            this.store = this.buffer
            return
        }
        const store = Buffer.allocUnsafeSlow(live)
        store.set(this.buffer, 0)
        this.store = store
        this.buffer = store
    }

    /**
     * Clear internal buffer (e.g., after connection reset)
     */
    clear(): void {
        this.buffer = Buffer.alloc(0)
        this.store = Buffer.alloc(0)
        this.nodeCallAdmitted = false
        this.skipping = 0
    }

    /**
     * Encode a complete OmniMessage into binary format for sending
     * @param header Message header
     * @param payload Message payload
     * @param auth Optional authentication block
     * @param flags Optional flags byte (default: 0)
     * @returns Complete message buffer ready to send
     * @static
     */
    static encodeMessage(
        header: OmniMessageHeader,
        payload: Buffer,
        auth?: AuthBlock | null,
        flags?: number,
    ): Buffer {
        // Validate payload size before encoding
        if (payload.length > MessageFramer.MAX_PAYLOAD_SIZE) {
            throw new Error(
                `Payload size ${payload.length} exceeds maximum ${MessageFramer.MAX_PAYLOAD_SIZE}`,
            )
        }

        // Determine flags
        const flagsByte = flags !== undefined ? flags : auth ? 0x01 : 0x00

        // Encode header (12 bytes)
        const versionBuf = PrimitiveEncoder.encodeUInt16(header.version)
        const opcodeBuf = PrimitiveEncoder.encodeUInt8(header.opcode)
        const flagsBuf = PrimitiveEncoder.encodeUInt8(flagsByte)
        const lengthBuf = PrimitiveEncoder.encodeUInt32(payload.length)
        const sequenceBuf = PrimitiveEncoder.encodeUInt32(header.sequence)

        // Combine header parts
        const headerBuf = Buffer.concat([
            versionBuf,
            opcodeBuf,
            flagsBuf,
            lengthBuf,
            sequenceBuf,
        ])

        // Encode auth block if present
        const authBuf = auth ? AuthBlockParser.encode(auth) : Buffer.alloc(0)

        // Calculate checksum over header + auth + payload
        const dataToCheck = Buffer.concat([headerBuf, authBuf, payload])
        const checksum = crc32(dataToCheck)
        const checksumBuf = PrimitiveEncoder.encodeUInt32(checksum)

        // Return complete message
        return Buffer.concat([headerBuf, authBuf, payload, checksumBuf])
    }
}
