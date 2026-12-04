/* LICENSE

© 2026 by KyneSys Labs, licensed under CC BY-NC-ND 4.0

Full license text: https://creativecommons.org/licenses/by-nc-nd/4.0/legalcode
Human readable license: https://creativecommons.org/licenses/by-nc-nd/4.0/

KyneSys Labs: https://www.kynesys.xyz/

*/

import { MigrationInterface, QueryRunner } from "typeorm"

/**
 * Identity commitments enrolled under the `zkEnrollmentBinding` fork record
 * the account that enrolled them and the id of the account's linked identity
 * they were enrolled for. Block application allows one commitment per
 * account and provider and one per linked identity; the two unique indexes
 * hold the same rule in the table. Rows enrolled before the fork, and rows a
 * genesis snapshot restores, carry neither column and are left out of both.
 */
export class BindIdentityCommitmentsToAccount1794441600000 implements MigrationInterface {
    name = "BindIdentityCommitmentsToAccount1794441600000"

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(
            "ALTER TABLE \"identity_commitments\" ADD COLUMN IF NOT EXISTS \"account\" text",
        )
        await queryRunner.query(
            "ALTER TABLE \"identity_commitments\" ADD COLUMN IF NOT EXISTS \"provider_user_id\" text",
        )
        await queryRunner.query(
            "CREATE UNIQUE INDEX IF NOT EXISTS \"uq_commitment_account_provider\" ON \"identity_commitments\" (\"account\", \"provider\") WHERE \"account\" IS NOT NULL",
        )
        await queryRunner.query(
            "CREATE UNIQUE INDEX IF NOT EXISTS \"uq_commitment_provider_user\" ON \"identity_commitments\" (\"provider\", \"provider_user_id\") WHERE \"provider_user_id\" IS NOT NULL",
        )
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query("DROP INDEX IF EXISTS \"uq_commitment_provider_user\"")
        await queryRunner.query("DROP INDEX IF EXISTS \"uq_commitment_account_provider\"")
        await queryRunner.query(
            "ALTER TABLE \"identity_commitments\" DROP COLUMN IF EXISTS \"provider_user_id\"",
        )
        await queryRunner.query(
            "ALTER TABLE \"identity_commitments\" DROP COLUMN IF EXISTS \"account\"",
        )
    }
}
