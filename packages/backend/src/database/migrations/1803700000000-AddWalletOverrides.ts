import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * RET-1069: per-wallet cockpit override switches (`wallet_overrides`) and
 * append-only audit / undo ledger (`wallet_override_audit`).
 *
 * Additive and reversible: `down` drops both tables and nothing else in the
 * schema depends on them (missing tables = all overrides OFF, fail-closed).
 */
export class AddWalletOverrides1803700000000 implements MigrationInterface {
  name = 'AddWalletOverrides1803700000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "wallet_overrides" (
        "wallet_id" varchar NOT NULL,
        "switch_key" text NOT NULL,
        "tenant_id" varchar NOT NULL,
        "wallet_name" text NOT NULL DEFAULT '',
        "enabled" boolean NOT NULL DEFAULT false,
        "expiry_mode" text NOT NULL DEFAULT 'manual',
        "expires_at" timestamptz NULL DEFAULT NULL,
        "reason" text NOT NULL DEFAULT '',
        "updated_by_user_id" varchar NULL DEFAULT NULL,
        "ruling_id" varchar NULL DEFAULT NULL,
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_wallet_overrides" PRIMARY KEY ("wallet_id", "switch_key")
      )
    `);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_wallet_overrides_tenant_id" ON "wallet_overrides" ("tenant_id")`,
    );
    await queryRunner.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'CHK_wallet_overrides_switch_key'
        ) THEN
          ALTER TABLE "wallet_overrides"
            ADD CONSTRAINT "CHK_wallet_overrides_switch_key"
            CHECK ("switch_key" IN ('exempt_curfew', 'exempt_daily_quota', 'ignore_5h_pace'));
        END IF;
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'CHK_wallet_overrides_expiry_mode'
        ) THEN
          ALTER TABLE "wallet_overrides"
            ADD CONSTRAINT "CHK_wallet_overrides_expiry_mode"
            CHECK ("expiry_mode" IN ('manual', 'next_curfew', 'until_timestamp'));
        END IF;
      END $$
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "wallet_override_audit" (
        "id" uuid NOT NULL,
        "wallet_id" varchar NOT NULL,
        "tenant_id" varchar NOT NULL,
        "switch_key" text NOT NULL,
        "actor_user_id" varchar NULL DEFAULT NULL,
        "action" text NOT NULL,
        "before" jsonb NULL DEFAULT NULL,
        "after" jsonb NULL DEFAULT NULL,
        "reverted_audit_id" uuid NULL DEFAULT NULL,
        "ruling_id" varchar NULL DEFAULT NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_wallet_override_audit" PRIMARY KEY ("id")
      )
    `);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_wallet_override_audit_wallet_created" ON "wallet_override_audit" ("wallet_id", "created_at" DESC)`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_wallet_override_audit_tenant_id" ON "wallet_override_audit" ("tenant_id")`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_wallet_override_audit_reverted" ON "wallet_override_audit" ("reverted_audit_id") WHERE "reverted_audit_id" IS NOT NULL`,
    );
    await queryRunner.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'CHK_wallet_override_audit_action'
        ) THEN
          ALTER TABLE "wallet_override_audit"
            ADD CONSTRAINT "CHK_wallet_override_audit_action"
            CHECK ("action" IN ('override.set', 'override.undo'));
        END IF;
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'CHK_wallet_override_audit_switch_key'
        ) THEN
          ALTER TABLE "wallet_override_audit"
            ADD CONSTRAINT "CHK_wallet_override_audit_switch_key"
            CHECK ("switch_key" IN ('exempt_curfew', 'exempt_daily_quota', 'ignore_5h_pace'));
        END IF;
      END $$
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "wallet_override_audit"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "wallet_overrides"`);
  }
}
