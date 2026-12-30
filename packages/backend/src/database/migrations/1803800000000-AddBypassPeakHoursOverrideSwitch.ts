import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * RET-1448: extend `wallet_overrides` and `wallet_override_audit` switch_key
 * CHECK constraints to include `bypass_peak_hours` (20:00–10:00 AST) alongside
 * all 5 pre-existing switches.
 *
 * Additive and rerunnable: drops/re-adds the CHECK constraints in-place
 * without altering any column type or table data.
 */
export class AddBypassPeakHoursOverrideSwitch1803800000000 implements MigrationInterface {
  name = 'AddBypassPeakHoursOverrideSwitch1803800000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$
      BEGIN
        IF to_regclass('public.wallet_overrides') IS NOT NULL THEN
          ALTER TABLE "wallet_overrides"
            DROP CONSTRAINT IF EXISTS "CHK_wallet_overrides_switch_key";
          ALTER TABLE "wallet_overrides"
            ADD CONSTRAINT "CHK_wallet_overrides_switch_key"
            CHECK ("switch_key" IN ('exempt_curfew', 'exempt_daily_quota', 'ignore_5h_pace', 'release_reserve', 'priority_fast_mode', 'bypass_peak_hours'));
          ALTER TABLE "wallet_overrides"
            DROP CONSTRAINT IF EXISTS "CHK_wallet_overrides_expiry_mode";
          ALTER TABLE "wallet_overrides"
            ADD CONSTRAINT "CHK_wallet_overrides_expiry_mode"
            CHECK ("expiry_mode" IN ('manual', 'next_curfew', 'until_timestamp', 'until_daily_reset', 'until_weekly_reset'));
        END IF;
        IF to_regclass('public.wallet_override_audit') IS NOT NULL THEN
          ALTER TABLE "wallet_override_audit"
            DROP CONSTRAINT IF EXISTS "CHK_wallet_override_audit_switch_key";
          ALTER TABLE "wallet_override_audit"
            ADD CONSTRAINT "CHK_wallet_override_audit_switch_key"
            CHECK ("switch_key" IN ('exempt_curfew', 'exempt_daily_quota', 'ignore_5h_pace', 'release_reserve', 'priority_fast_mode', 'bypass_peak_hours'));
        END IF;
      END $$
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$
      BEGIN
        IF to_regclass('public.wallet_overrides') IS NOT NULL THEN
          ALTER TABLE "wallet_overrides"
            DROP CONSTRAINT IF EXISTS "CHK_wallet_overrides_switch_key";
          ALTER TABLE "wallet_overrides"
            ADD CONSTRAINT "CHK_wallet_overrides_switch_key"
            CHECK ("switch_key" IN ('exempt_curfew', 'exempt_daily_quota', 'ignore_5h_pace', 'release_reserve', 'priority_fast_mode')) NOT VALID;
        END IF;
        IF to_regclass('public.wallet_override_audit') IS NOT NULL THEN
          ALTER TABLE "wallet_override_audit"
            DROP CONSTRAINT IF EXISTS "CHK_wallet_override_audit_switch_key";
          ALTER TABLE "wallet_override_audit"
            ADD CONSTRAINT "CHK_wallet_override_audit_switch_key"
            CHECK ("switch_key" IN ('exempt_curfew', 'exempt_daily_quota', 'ignore_5h_pace', 'release_reserve', 'priority_fast_mode')) NOT VALID;
        END IF;
      END $$
    `);
  }
}
