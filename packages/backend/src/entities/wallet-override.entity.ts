import { Entity, Column, PrimaryColumn, Index } from 'typeorm';
import { timestampType, timestampDefault } from '../common/utils/postgres-sql';

/**
 * Per-wallet cockpit override switches (RET-1069).
 *
 * Three governed switches per wallet:
 *   - `exempt_curfew`:      bypass overnight curfew (00:30–06:05 SDQ)
 *   - `exempt_daily_quota`: remove daily ration cap (5h pace still holds unless ignored)
 *   - `ignore_5h_pace`:     allow burning into the 5h safety tail (provider hard cap still binds)
 *
 * CONTRACT with the host publisher / governor lane (RET-1072):
 *   - One current-state row per (wallet_id, switch_key).
 *   - `enabled = true` is active ONLY while `expires_at IS NULL OR expires_at > now()`.
 *   - Missing row or expired row = OFF (fail-closed).
 */
export const WALLET_OVERRIDE_SWITCHES = [
  'exempt_curfew',
  'exempt_daily_quota',
  'ignore_5h_pace',
  'release_reserve',
  'priority_fast_mode',
  'bypass_peak_hours',
] as const;

export type WalletOverrideSwitchKey = (typeof WALLET_OVERRIDE_SWITCHES)[number];

export const WALLET_OVERRIDE_EXPIRY_MODES = [
  'manual',
  'next_curfew',
  'until_timestamp',
  'until_daily_reset',
  'until_weekly_reset',
] as const;

export type WalletOverrideExpiryMode = (typeof WALLET_OVERRIDE_EXPIRY_MODES)[number];

@Entity('wallet_overrides')
@Index(['tenant_id'])
export class WalletOverride {
  @PrimaryColumn('varchar')
  wallet_id!: string;

  /** 'exempt_curfew' | 'exempt_daily_quota' | 'ignore_5h_pace'. */
  @PrimaryColumn('text')
  switch_key!: string;

  @Column('varchar')
  tenant_id!: string;

  /** Denormalized wallet display name for direct host-publisher reads (RET-1072). */
  @Column('text', { default: '' })
  wallet_name!: string;

  @Column('boolean', { default: false })
  enabled!: boolean;

  /** 'manual' | 'next_curfew' | 'until_timestamp'. */
  @Column('text', { default: 'manual' })
  expiry_mode!: string;

  /** Null = until manually turned off; timestamptz = auto-expires fail-closed. */
  @Column(timestampType(), { nullable: true, default: null })
  expires_at!: string | null;

  @Column('text', { default: '' })
  reason!: string;

  @Column('varchar', { nullable: true, default: null })
  updated_by_user_id!: string | null;

  @Column('varchar', { nullable: true, default: null })
  ruling_id!: string | null;

  @Column(timestampType(), { default: timestampDefault() })
  updated_at!: string;
}

/**
 * Append-only audit log for every cockpit override change & undo (RET-1069).
 *
 * `before` and `after` store the exact switch snapshot so 1-click Undo
 * (`POST /api/v1/wallet-console/overrides/undo/:auditId`) is deterministic
 * and idempotent via `reverted_audit_id`.
 */
@Entity('wallet_override_audit')
@Index(['wallet_id'])
@Index(['tenant_id'])
export class WalletOverrideAudit {
  @PrimaryColumn('uuid')
  id!: string;

  @Column('varchar')
  wallet_id!: string;

  @Column('varchar')
  tenant_id!: string;

  @Column('text')
  switch_key!: string;

  @Column('varchar', { nullable: true, default: null })
  actor_user_id!: string | null;

  /** 'override.set' | 'override.undo'. */
  @Column('text')
  action!: string;

  @Column('jsonb', { nullable: true, default: null })
  before!: Record<string, unknown> | null;

  @Column('jsonb', { nullable: true, default: null })
  after!: Record<string, unknown> | null;

  /** Populated on `override.undo` rows to point at the reverted audit row. */
  @Column('uuid', { nullable: true, default: null })
  reverted_audit_id!: string | null;

  @Column('varchar', { nullable: true, default: null })
  ruling_id!: string | null;

  @Column(timestampType(), { default: timestampDefault() })
  created_at!: string;
}
