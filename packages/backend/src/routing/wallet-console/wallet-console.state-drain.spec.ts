/**
 * RET-1012-G4 — hermetic proof for the state view's additive G4 fields.
 *
 * - `drain_switch`: the G2 drain switch (off / on / asleep / until / line),
 *   read off the published pod doc (decision.drain_switch) the same way the
 *   feed card reads the guard's verdict. Absent ⇒ the field is OMITTED — the
 *   display shows "off" and never invents a switch.
 * - `card_state` / `state_code` / `unlocks_at` / `error`: lifted VERBATIM
 *   from the v2 feed row by the controller (`liftCardDisplay`) — the RET-1005
 *   display contract stays the single source of truth, nothing is recomputed.
 *
 * RED on the pre-G4 bytes (no drain_switch on the view, no liftCardDisplay
 * export), GREEN after. No live wallet is touched: every row lives in an
 * in-memory repo fake; the ration doc is a temp fixture file.
 */
import { ConflictException } from '@nestjs/common';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Repository } from 'typeorm';
import { beforeEach, describe, expect, it } from '@jest/globals';

import { WalletConsoleService } from './wallet-console.service';
import { liftCardDisplay } from './wallet-console.controller';
import type { WalletStateView } from './wallet-console.service';

/* ------------------------------------------------------------------ *
 * Hermetic rig: temp ration doc + in-memory repo fakes (G5 pattern). *
 * ------------------------------------------------------------------ */

const TMP = mkdtempSync(join(tmpdir(), 'g4-state-drain-'));
const RATION_PATH = join(TMP, 'ration.json');

const UNTIL_1 = '2026-12-06T23:13:10Z';
const UNTIL_2 = '2026-12-07T01:00:00Z';

function account(name: string, acctKey: string, decision: Record<string, unknown> = {}) {
  return { name, acct_keys: [acctKey], decision };
}

function writeRationDoc(): void {
  writeFileSync(
    RATION_PATH,
    JSON.stringify({
      generated_at: '2026-12-06T12:00:00Z',
      last_status: {
        at: '2026-12-06T12:00:00Z',
        accounts: {
          'drain-on-test': account('drain-on-test', 'DRAIN-ON-TEST', {
            halt: false,
            allow: true,
            drain_switch: {
              active: true,
              asleep: false,
              until: UNTIL_1,
              line: `Drain until ${UNTIL_1} — as fast as the 5-hour windows allow`,
            },
          }),
          'drain-asleep-test': account('drain-asleep-test', 'DRAIN-ASLEEP-TEST', {
            halt: false,
            allow: true,
            drain_switch: {
              active: true,
              sleeping: true,
              until: UNTIL_1,
              line: `DRAIN ASLEEP (curfew 04:30–10:05 UTC) until ${UNTIL_1}`,
            },
          }),
          'drain-plain-test': account('drain-plain-test', 'DRAIN-PLAIN-TEST', {
            halt: false,
            allow: true,
            drain_switch: `DRAIN ON until ${UNTIL_2} — the switch sleeps during peak hours`,
          }),
          'drain-off-test': account('drain-off-test', 'DRAIN-OFF-TEST', {
            halt: false,
            allow: true,
            drain_switch: 'DRAIN OFF mm — normal pace',
          }),
          'clean-test': account('clean-test', 'CLEAN-TEST', { halt: false, allow: true }),
        },
      },
    }),
  );
}

/** Minimal TypeORM Repository stand-in over in-memory rows. */
function repo(rows: Array<Record<string, unknown>>): Repository<any> {
  const matches = (row: Record<string, unknown>, where: Record<string, unknown> | undefined): boolean =>
    !where || Object.entries(where).every(([k, v]) => row[k] === v);
  return {
    findOne: async (opts: { where?: Record<string, unknown> } = {}) =>
      rows.find((row) => matches(row, opts.where)) ?? null,
    find: async (opts: { where?: Record<string, unknown> } = {}) =>
      rows.filter((row) => matches(row, opts.where)),
  } as unknown as Repository<any>;
}

const TENANT = 'tenant-g4';
const OWNER = 'owner-g4';

function buildService(): WalletConsoleService {
  const providers = [
    { id: 'tp-drain-on', label: 'DRAIN-ON-TEST', provider: 'glm', is_active: true, tenant_id: TENANT },
    { id: 'tp-asleep', label: 'DRAIN-ASLEEP-TEST', provider: 'glm', is_active: true, tenant_id: TENANT },
    { id: 'tp-plain', label: 'DRAIN-PLAIN-TEST', provider: 'glm', is_active: true, tenant_id: TENANT },
    { id: 'tp-off', label: 'DRAIN-OFF-TEST', provider: 'glm', is_active: true, tenant_id: TENANT },
    { id: 'tp-clean', label: 'CLEAN-TEST', provider: 'glm', is_active: true, tenant_id: TENANT },
  ];
  const wallets = [
    { id: 'w-strong', name: 'MAIN', tenant_id: TENANT },
    { id: 'w-asleep', name: 'ASLEEP', tenant_id: TENANT },
    { id: 'w-plain', name: 'PLAIN', tenant_id: TENANT },
    { id: 'w-off', name: 'OFFONLY', tenant_id: TENANT },
    { id: 'w-clean', name: 'CLEANWALLET', tenant_id: TENANT },
  ];
  const members = [
    { wallet_id: 'w-strong', tenant_id: TENANT, tenant_provider_id: 'tp-drain-on' },
    { wallet_id: 'w-strong', tenant_id: TENANT, tenant_provider_id: 'tp-clean' },
    { wallet_id: 'w-asleep', tenant_id: TENANT, tenant_provider_id: 'tp-asleep' },
    { wallet_id: 'w-plain', tenant_id: TENANT, tenant_provider_id: 'tp-plain' },
    { wallet_id: 'w-off', tenant_id: TENANT, tenant_provider_id: 'tp-off' },
    { wallet_id: 'w-clean', tenant_id: TENANT, tenant_provider_id: 'tp-clean' },
  ];
  return new WalletConsoleService(
    repo([{ id: TENANT, owner_user_id: OWNER }]),
    repo(wallets),
    repo(members),
    repo(providers),
    repo([]), // wallet settings — none parked
    repo([]), // audit
    {} as never, // ledger — never reached (the armed-drain pause refuses first)
    repo([]), // intents
  );
}


beforeEach(() => {
  process.env.MANIFEST_RET670_RATION_FILE = RATION_PATH;
  writeRationDoc();
});

/* ------------------------------------------------------------------ *
 * drain_switch on the state view (service).                          *
 * ------------------------------------------------------------------ */

describe('WalletConsoleService.getWalletState → drain_switch (RET-1012-G4)', () => {
  it('picks the strongest armed line across the wallet accounts (effect-object form)', async () => {
    const view = await buildService().getWalletState(TENANT, OWNER, 'w-strong');
    expect(view.state).toBe('running');
    expect(view.drain_switch).toEqual({
      on: true,
      asleep: false,
      until: UNTIL_1,
      line: `Drain until ${UNTIL_1} — as fast as the 5-hour windows allow`,
    });
  });

  it('reads asleep:true from the sleeping switch (effect-object form)', async () => {
    const view = await buildService().getWalletState(TENANT, OWNER, 'w-asleep');
    expect(view.drain_switch?.on).toBe(true);
    expect(view.drain_switch?.asleep).toBe(true);
    expect(view.drain_switch?.until).toBe(UNTIL_1);
  });

  it('parses the plain-line switch form (on + until out of the line)', async () => {
    const view = await buildService().getWalletState(TENANT, OWNER, 'w-plain');
    expect(view.drain_switch).toEqual({
      on: true,
      asleep: false,
      until: UNTIL_2,
      line: `DRAIN ON until ${UNTIL_2} — the switch sleeps during peak hours`,
    });
  });

  it('keeps an explicit DRAIN OFF line with on:false', async () => {
    const view = await buildService().getWalletState(TENANT, OWNER, 'w-off');
    expect(view.drain_switch).toEqual({
      on: false,
      asleep: false,
      until: null,
      line: 'DRAIN OFF mm — normal pace',
    });
  });

  it('OMITS the field when no account publishes a switch (fail-closed display)', async () => {
    const view = await buildService().getWalletState(TENANT, OWNER, 'w-clean');
    expect(view.state).toBe('running');
    expect(view).not.toHaveProperty('drain_switch');
  });

  it('does not break the G3 refusal: pausing a drain-armed wallet still 409s', async () => {
    await expect(buildService().pauseWallet(TENANT, OWNER, 'w-strong', { note: 'g4 hermetic check' })).rejects.toThrow(
      ConflictException,
    );
  });
});

/* ------------------------------------------------------------------ *
 * liftCardDisplay (controller): verbatim lift from the v2 feed row.  *
 * ------------------------------------------------------------------ */

describe('liftCardDisplay (RET-1012-G4)', () => {
  const base: WalletStateView = {
    wallet_id: 'w-1',
    name: 'MAIN',
    state: 'parked_by_governor',
    daily_left_pct: null,
    weekly_left_pct: null,
    read_at: null,
    numbers_stale: true,
    last_intent: null,
    keys_active: false,
  };

  it('lifts the card display verdict verbatim and keeps the quota numbers', () => {
    const feed = {
      wallets: { MAIN: { allowed_today_pct: 41.2, weekly_pct_left: 60.5, polled_at: '2026-12-06T11:55:00Z', stale: false } },
      wallets_v2: [
        {
          name: 'MAIN',
          state: 'reading lost',
          state_code: 'halted',
          unlocks_at: '2026-12-07T10:05:00Z',
          error: 'stale_reading',
        },
      ],
    } as never;
    const out = liftCardDisplay(base, feed, 'MAIN');
    expect(out.daily_left_pct).toBe(41.2);
    expect(out.weekly_left_pct).toBe(60.5);
    expect(out.read_at).toBe('2026-12-06T11:55:00Z');
    expect(out.numbers_stale).toBe(false);
    expect(out.card_state).toBe('reading lost');
    expect(out.state_code).toBe('halted');
    expect(out.unlocks_at).toBe('2026-12-07T10:05:00Z');
    expect(out.error).toBe('stale_reading');
  });

  it('omits the card fields when the feed has no v2 row (old feed shape)', () => {
    const feed = {
      wallets: { MAIN: { allowed_today_pct: 10, weekly_pct_left: 50, polled_at: null, stale: true } },
      wallets_v2: [],
    } as never;
    const out = liftCardDisplay(base, feed, 'MAIN');
    expect(out.daily_left_pct).toBe(10);
    expect(out).not.toHaveProperty('card_state');
    expect(out).not.toHaveProperty('state_code');
  });

  it('returns the state untouched when the feed is gone (fail-closed)', () => {
    expect(liftCardDisplay(base, null, null)).toBe(base);
  });
});
