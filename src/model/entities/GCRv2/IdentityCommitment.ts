import { Column, CreateDateColumn, Entity, Index, PrimaryColumn } from "typeorm"

/**
 * IdentityCommitment Entity
 *
 * Stores ZK-SNARK identity commitments in an append-only log.
 * Each commitment represents a user's cryptographic claim to a provider identity
 * without revealing which specific account.
 *
 * Commitment = Poseidon(provider_id, secret)
 */
@Entity("identity_commitments")
@Index("idx_commitment_hash", ["commitmentHash"])
@Index("idx_commitment_provider", ["provider"])
@Index("idx_commitment_block", ["blockNumber"])
@Index("idx_commitment_leaf", ["leafIndex"])
// One commitment per account and provider, and one per linked identity, for
// rows enrolled under zkEnrollmentBinding; earlier rows carry neither column
// (migration BindIdentityCommitmentsToAccount1794441600000).
@Index("uq_commitment_account_provider", ["account", "provider"], {
    unique: true,
    where: "account IS NOT NULL",
})
@Index("uq_commitment_provider_user", ["provider", "providerUserId"], {
    unique: true,
    where: "provider_user_id IS NOT NULL",
})
export class IdentityCommitment {
    /**
     * Primary key: Hash of the commitment
     * Format: 64 hex digits with optional 0x prefix (66 chars total with prefix, 64 without)
     * Examples: "0x1a2b3c4d..." (with prefix) or "1a2b3c4d..." (without prefix)
     * Note: Validation accepts both formats (see GCRIdentityRoutines.ts)
     */
    @PrimaryColumn({ type: "text", name: "commitment_hash" })
    commitmentHash: string

    /**
     * Position in the Merkle tree
     * Set to -1 when first created, updated during tree rebuild
     */
    @Column({ type: "integer", name: "leaf_index", default: -1 })
    leafIndex: number

    /**
     * Provider type (github, telegram, discord, twitter, etc.)
     * Used for categorization and analytics; under zkEnrollmentBinding also
     * the provider of the linked identity the commitment is enrolled for
     */
    @Column({ type: "text", name: "provider" })
    provider: string

    /**
     * The account that enrolled this commitment, under zkEnrollmentBinding.
     * Null for a commitment enrolled before the fork.
     */
    @Column({ type: "text", name: "account", nullable: true })
    account: string | null

    /**
     * The id, in canonical decimal form, of the account's linked identity
     * for `provider` that this commitment was enrolled for, under
     * zkEnrollmentBinding. Null for a commitment enrolled before the fork.
     */
    @Column({ type: "text", name: "provider_user_id", nullable: true })
    providerUserId: string | null

    /**
     * Block number when this commitment was included
     */
    @Column({ type: "integer", name: "block_number" })
    blockNumber: number

    /**
     * Transaction hash that created this commitment
     */
    @Column({ type: "text", name: "transaction_hash" })
    transactionHash: string

    /**
     * Timestamp when commitment was created
     * Stored as bigint; represented as string to avoid precision loss
     * TypeORM returns bigint columns as strings by default
     */
    @Column({ type: "bigint", name: "timestamp" })
    timestamp: string

    /**
     * Auto-generated creation timestamp
     */
    @CreateDateColumn({ name: "created_at" })
    createdAt: Date
}
