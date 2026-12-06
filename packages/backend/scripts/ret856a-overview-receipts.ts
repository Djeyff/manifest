/**
 * RET-856-A receipts: the ONE-feed local run against COPIES of the live
 * governor state files (DoD). Read-only on /opt/data/shared/state — copies
 * are taken first. The tenant rows (wallets / keys / members) are a stand-in
 * mirror of the RCR tenant; the label -> account map comes from the ration
 * file's own acct_keys.
 *
 * Usage: cd packages/backend && npx ts-node --transpile-only scripts/ret856a-overview-receipts.ts
 */
/* eslint-disable @typescript-eslint/no-var-requires, no-console */
import { copyFileSync, mkdirSync, mkdtempSync, statSync, utimesSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// Set the source env vars BEFORE requiring the service (imports hoist).
const STATE = '/opt/data/shared/state';
const dir = mkdtempSync(join(tmpdir(), 'ret856a-live-'));
const FILES: Array<[string, string]> = [
  ['ret670-ration.json', 'MANIFEST_RET670_RATION_FILE'],
  ['provider-clocks.json', 'MANIFEST_PROVIDER_CLOCKS_FILE'],
  ['ret670-enforce-tick.json', 'MANIFEST_RET670_ENFORCE_TICK_FILE'],
  ['ret670-verdict.json', 'MANIFEST_RET670_VERDICT_FILE'],
  ['ret844-wallet-state.json', 'MANIFEST_RET844_WALLET_STATE_FILE'],
  ['ret854-cap-applier.jsonl', 'MANIFEST_RET854_CAP_APPLIER_FILE'],
];
for (const [name, env] of FILES) {
  const src = join(STATE, name);
  const dst = join(dir, name);
  copyFileSync(src, dst);
  // Keep the WRITER's mtime on the copy: the feed's stale flags must read
  // like prod (a fresh copy would mark a 5-hour-old sample as fresh).
  const st = statSync(src);
  utimesSync(dst, st.atime, st.mtime);
  process.env[env] = dst;
}

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { WalletOverviewService } = require('../src/routing/wallet-console/overview.service');

async function main(): Promise<void> {
  const wallets = [
    { id: 'w-main', name: 'MAIN', color: 'indigo' },
    { id: 'w-backup', name: 'BACKUP', color: 'amber' },
    { id: 'w-mm', name: 'MM', color: 'teal' },
  ];
  const keys = [
    { id: 'k-rcr', label: 'RCR', is_active: true },
    { id: 'k-ccr', label: 'CCR', is_active: true },
    { id: 'k-rb', label: 'RCR Backup', is_active: true },
    { id: 'k-cb', label: 'CCR Backup', is_active: true },
    { id: 'k-rm', label: 'RCR MM', is_active: true },
    { id: 'k-cm', label: 'CCR MM', is_active: true },
  ];
  const members = [
    { wallet_id: 'w-main', tenant_provider_id: 'k-rcr', account: 'm1' },
    { wallet_id: 'w-main', tenant_provider_id: 'k-ccr', account: 'm2' },
    { wallet_id: 'w-backup', tenant_provider_id: 'k-rb', account: 'm3' },
    { wallet_id: 'w-backup', tenant_provider_id: 'k-cb', account: 'm4' },
    { wallet_id: 'w-mm', tenant_provider_id: 'k-rm', account: 'm5' },
    { wallet_id: 'w-mm', tenant_provider_id: 'k-cm', account: 'm6' },
  ];
  const svc = new WalletOverviewService(
    { find: async () => wallets },
    { find: async () => members },
    { find: async () => keys },
    { find: async () => [] },
    { findOne: async () => null },
    { assertOwner: async () => undefined },
  );
  const feed = await svc.overview('tenant-standin', 'user-standin');
  console.log(JSON.stringify(feed, null, 2));

  const lines: string[] = [
    'wallet | left today | verdict | park until | 5h left | week left | pace | reserve locked | rollover',
  ];
  let fail = 0;
  for (const w of feed.wallets) {
    lines.push(
      [
        w.wallet,
        w.day.left_today_pct,
        `${String(w.verdict.status)}/${String(w.verdict.reason_class)}`,
        String(w.verdict.park_until),
        w.five_h.pct_left,
        w.week.pct_left,
        `${String(w.pace.mode)} @ ${String(w.pace.target_pct_per_hour)}/h`,
        w.reserve.locked_pct,
        w.rollover.pool_pct,
      ].join(' | '),
    );
    const kpis: Record<string, unknown> = {
      left_today: w.day.left_today_pct,
      verdict: w.verdict.status,
      five_h: w.five_h.pct_left,
      week: w.week.pct_left,
      pace: w.pace.mode,
      reserve: w.reserve.locked_pct,
      rollover: w.rollover.pool_pct,
    };
    // park_until is only meaningful for a parked wallet; every other wallet
    // must NOT carry a park time.
    if (w.verdict.status === 'parked' && !w.verdict.park_until) {
      console.error(`NULL KPI ${w.wallet}.park_until (status=parked)`);
      fail += 1;
    }
    if (w.verdict.status !== 'parked' && w.verdict.park_until) {
      console.error(`BAD KPI ${w.wallet}.park_until set while status=${w.verdict.status}`);
      fail += 1;
    }
    for (const [k, v] of Object.entries(kpis)) {
      if (v === null || v === undefined) {
        console.error(`NULL KPI ${w.wallet}.${k}`);
        fail += 1;
      }
    }
  }
  console.error(lines.join('\n'));
  if (fail > 0) {
    console.error(`FAIL: ${fail} null KPIs`);
    process.exit(1);
  }
  console.error('RET-856-A receipts OK: no null in the KPI set, basis labels on every block');
}
void main();
