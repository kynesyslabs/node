import { TableColumn, type MigrationInterface, type QueryRunner } from "typeorm"

export class TlsnProofHash1794614400000 implements MigrationInterface {
    name = "TlsnProofHash1794614400000"

    async up(runner: QueryRunner): Promise<void> {
        // Fix the encoding for every database. NULL denotes an absent proof.
        await runner.query(`
            CREATE FUNCTION tlsn_proof_hash(text) RETURNS text
            LANGUAGE SQL IMMUTABLE STRICT AS $$
                SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to($1, 'UTF8')), 'hex')
            $$
        `)
        await runner.addColumn(
            "gcr_tlsnotary",
            new TableColumn({
                name: "proofHash",
                type: "text",
                isNullable: true,
                asExpression: "tlsn_proof_hash(\"proof\")",
                generatedType: "STORED",
            }),
        )
    }

    async down(runner: QueryRunner): Promise<void> {
        await runner.dropColumn("gcr_tlsnotary", "proofHash")
        await runner.query("DROP FUNCTION tlsn_proof_hash(text)")
    }
}
