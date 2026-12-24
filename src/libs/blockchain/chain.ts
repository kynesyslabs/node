/* eslint-disable no-unused-vars */
/* LICENSE

© 2023 by KyneSys Labs, licensed under CC BY-NC-ND 4.0

Full license text: https://creativecommons.org/licenses/by-nc-nd/4.0/legalcode
Human readable license: https://creativecommons.org/licenses/by-nc-nd/4.0/

KyneSys Labs: https://www.kynesys.xyz/

*/

import { Repository } from "typeorm"
import Block from "./block"
import { Peer } from "../peer"
import Transaction from "./transaction"
import { Blocks } from "src/model/entities/Blocks"
import { Transactions } from "src/model/entities/Transactions"
import type { Operation } from "@kynesyslabs/demosdk/types"
import type { TransactionContent } from "@kynesyslabs/demosdk/types"

import { setupChainDb, readSql, writeSql, getBlocksRepo, getTransactionsRepo } from "./chainDb"
import * as blockOps from "./chainBlocks"
import * as txOps from "./chainTransactions"
import * as genesisOps from "./chainGenesis"
import type { TxStatus } from "./chainTypes"
import type { PendingGCRWrite } from "./gcr/handleGCR"

export type { TxStatus } from "./chainTypes"

/**
 * Chain facade — delegates to focused sub-modules:
 *   chainDb.ts          — DB setup, raw SQL
 *   chainBlocks.ts      — block queries, insertBlock, maintenance
 *   chainTransactions.ts — tx queries, insertTransaction
 *   chainGenesis.ts     — genesis block generation
 *   chainStatus.ts      — statusOf, statusHashAt
 */
export default class Chain {
    static blocks: Repository<Blocks>
    static transactions: Repository<Transactions>

    // ── DB setup ──────────────────────────────────────────────
    static async setup() {
        await setupChainDb()
        this.blocks = getBlocksRepo()
        this.transactions = getTransactionsRepo()
    }

    static async read(sqlQuery: string): Promise<any> {
        return readSql(sqlQuery)
    }

    static async write(sqlQuery: string) {
        return writeSql(sqlQuery)
    }

    // ── Block queries ─────────────────────────────────────────
    static isGenesis(block: Block): boolean {
        return blockOps.isGenesis(block)
    }

    static async getLastBlock(): Promise<Blocks> {
        return blockOps.getLastBlock()
    }

    static async getLastStoredBlock(): Promise<Blocks | null> {
        return blockOps.getLastStoredBlock()
    }

    static async getLastStoredBlockNumber(): Promise<number> {
        return blockOps.getLastStoredBlockNumber()
    }

    static async getLastBlockNumber(): Promise<number> {
        return blockOps.getLastBlockNumber()
    }

    static async getLastBlockHash() {
        return blockOps.getLastBlockHash()
    }

    static async getBlockHash(number: number): Promise<string | null> {
        return blockOps.getBlockHash(number)
    }

    static async getLastBlockTransactionSet(): Promise<Set<string>> {
        return blockOps.getLastBlockTransactionSet()
    }

    static async getBlocks(start: "latest" | number, limit: number): Promise<Blocks[]> {
        return blockOps.getBlocks(start, limit)
    }

    static async getBlockRange(from: number, to: number): Promise<Blocks[]> {
        return blockOps.getBlockRange(from, to)
    }

    static async getBlockByNumber(number: number): Promise<Blocks> {
        return blockOps.getBlockByNumber(number)
    }

    static async getBlockByHash(hash: string): Promise<Blocks> {
        return blockOps.getBlockByHash(hash)
    }

    static async getGenesisBlock(): Promise<Blocks> {
        return blockOps.getGenesisBlock()
    }

    static async getGenesisBlockHash(): Promise<string> {
        return blockOps.getGenesisBlockHash()
    }

    static async getOnlinePeersForLastThreeBlocks(): Promise<Peer[]> {
        return blockOps.getOnlinePeersForLastThreeBlocks()
    }

    // ── Transaction queries ───────────────────────────────────
    static async getTxByHash(hash: string): Promise<Transaction | null> {
        return txOps.getTxByHash(hash)
    }

    static async getTransactionStatus(hash: string): Promise<TxStatus> {
        return txOps.getTransactionStatus(hash)
    }

    static async getTransactionHistory(
        address: string,
        txtype: TransactionContent["type"] | "all",
        start = 0,
        limit = 100,
    ) {
        return txOps.getTransactionHistory(address, txtype, start, limit)
    }

    static async getBlockTransactions(blockHash: string): Promise<Transaction[]> {
        return txOps.getBlockTransactions(blockHash)
    }

    static async getTransactionFromHash(hash: string): Promise<Transaction | null> {
        return txOps.getTransactionFromHash(hash)
    }

    static async getTransactionsFromHashes(hashes: string[]): Promise<Transaction[]> {
        return txOps.getTransactionsFromHashes(hashes)
    }

    static async getTransactionResultsFromHashes(
        hashes: string[],
    ): Promise<txOps.TransactionResultRow[]> {
        return txOps.getTransactionResultsFromHashes(hashes)
    }

    static async getTransactionSizes(hashes: string[]): Promise<Map<string, number>> {
        return txOps.getTransactionSizes(hashes)
    }

    static async getTransactions(start: "latest" | number, limit: number): Promise<Transactions[]> {
        return txOps.getTransactions(start, limit)
    }

    static async checkTxExists(hash: string): Promise<boolean> {
        return txOps.checkTxExists(hash)
    }

    static async getExistingTransactionHashes(hashes: string[]): Promise<Set<string>> {
        return txOps.getExistingTransactionHashes(hashes)
    }

    // ── Mutations ─────────────────────────────────────────────
    static async insertBlock(
        block: Block,
        blockTxs: Transaction[],
        position?: number,
        pendingGCR?: PendingGCRWrite,
    ): Promise<Blocks> {
        // Our precommit is read before the save, while the vote book still holds this height.
        const precommits = await import("src/libs/gossip/precommits").catch(() => null)
        let own: string | undefined
        try {
            own = precommits?.ownPrecommit(block)
        } catch {
            own = undefined
        }
        const stored = await blockOps.insertBlock(block, blockTxs, position, pendingGCR)
        void precommits?.onBlockStored(block, own)
        return stored
    }

    static async getBlockCertificate(number: number) {
        return blockOps.getBlockCertificate(number)
    }

    static async addBlockSignature(
        number: number,
        hash: string,
        signer: string,
        signature: string,
    ): Promise<boolean> {
        return blockOps.addBlockSignature(number, hash, signer, signature)
    }

    static async insertTransaction(transaction: Transaction): Promise<boolean> {
        return txOps.insertTransaction(transaction)
    }

    static async insertTransactionsFromSync(transactions: Transaction[]): Promise<boolean> {
        return txOps.insertTransactionsFromSync(transactions)
    }

    static async setFailureCodes(
        blockNumber: number,
        codes: Map<string, string | null>,
    ): Promise<void> {
        return txOps.setFailureCodes(blockNumber, codes)
    }

    // ── Genesis ───────────────────────────────────────────────
    static async generateGenesisBlock(
        genesisData: any,
        checkHash?: (hash: string) => void,
    ): Promise<Block> {
        return genesisOps.generateGenesisBlock(genesisData, checkHash)
    }
}
