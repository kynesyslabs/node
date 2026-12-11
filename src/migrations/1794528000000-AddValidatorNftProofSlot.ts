/* LICENSE

© 2026 by KyneSys Labs, licensed under CC BY-NC-ND 4.0

Full license text: https://creativecommons.org/licenses/by-nc-nd/4.0/legalcode
Human readable license: https://creativecommons.org/licenses/by-nc-nd/4.0/

KyneSys Labs: https://www.kynesys.xyz/

*/

import { MigrationInterface, QueryRunner } from "typeorm"

/**
 * The Solana slot of a seat's proof transaction, kept so that a challenge
 * against the seat does not need the proof back from transaction history.
 * Empty on existing rows; the node fills it in the background.
 */
export class AddValidatorNftProofSlot1794528000000 implements MigrationInterface {
    name = "AddValidatorNftProofSlot1794528000000"

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(
            "ALTER TABLE \"validators\" ADD COLUMN IF NOT EXISTS \"nft_proof_slot\" bigint",
        )
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query("ALTER TABLE \"validators\" DROP COLUMN IF EXISTS \"nft_proof_slot\"")
    }
}
