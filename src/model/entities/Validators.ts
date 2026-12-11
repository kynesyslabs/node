import { Column, Entity, Index, PrimaryColumn } from "typeorm"
import { nullableSafeIntegerTransformer } from "./transformers"

@Entity("validators")
export class Validators {
    @PrimaryColumn("text", { name: "address" })
    address: string | null

    @Column("text", { name: "status", nullable: true })
    status: string | null

    @Column("text", { name: "connection_url", nullable: true })
    connection_url: string | null

    /** Current staked amount as a bigint-as-string. Authoritative. */
    @Column("text", { name: "staked_amount", nullable: true, default: "0" })
    staked_amount: string | null

    /**
     * The part of `staked_amount` that was taken from the account's balance,
     * as a bigint-as-string. Exit returns this and nothing else, so a stake
     * that was never debited (a genesis seat, or one staked before
     * `stakeApplyChecks`) is never paid out.
     */
    @Column("text", { name: "bonded_amount", nullable: false, default: "0" })
    bonded_amount: string

    @Column("integer", { name: "first_seen", nullable: true })
    first_seen: number | null

    @Column("integer", { name: "valid_at", nullable: true })
    valid_at: number | null

    /** Block at which the validator requested to unstake, or null. */
    @Column("integer", { name: "unstake_requested_at", nullable: true })
    @Index()
    unstake_requested_at: number | null

    /** Block at which the validator can call validatorExit, or null. */
    @Column("integer", { name: "unstake_available_at", nullable: true })
    @Index()
    unstake_available_at: number | null

    /** Mint of the node NFT backing this seat. */
    @Column("text", { name: "nft_mint", nullable: true })
    @Index()
    nft_mint: string | null

    /** Solana wallet that held the NFT when the seat was taken. */
    @Column("text", { name: "nft_owner", nullable: true })
    nft_owner: string | null

    /** Signature of the Solana proof transaction the wallet signed. */
    @Column("text", { name: "nft_proof_tx", nullable: true })
    nft_proof_tx: string | null

    /**
     * Solana slot of the proof transaction, when this node knows it: read
     * again it would need transaction history. Node-local (not part of the
     * validator set hash): a node that does not know it leaves it empty.
     */
    @Column("bigint", { name: "nft_proof_slot", nullable: true, transformer: nullableSafeIntegerTransformer })
    nft_proof_slot: number | null
}
