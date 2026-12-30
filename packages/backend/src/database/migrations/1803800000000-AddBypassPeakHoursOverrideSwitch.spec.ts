import { AddBypassPeakHoursOverrideSwitch1803800000000 } from './1803800000000-AddBypassPeakHoursOverrideSwitch';

async function run(direction: 'up' | 'down'): Promise<string[]> {
  const query = jest.fn(async (_sql: string) => []);
  await new AddBypassPeakHoursOverrideSwitch1803800000000()[direction]({ query } as never);
  return query.mock.calls.map(([sql]) => String(sql));
}

describe('AddBypassPeakHoursOverrideSwitch1803800000000', () => {
  it('updates wallet_overrides and wallet_override_audit switch_key check constraints to allow all 6 switches including bypass_peak_hours', async () => {
    const sql = await run('up');
    expect(sql).toHaveLength(1);
    const joined = sql.join('\n');

    expect(joined).toContain('DROP CONSTRAINT IF EXISTS "CHK_wallet_overrides_switch_key"');
    expect(joined).toContain('DROP CONSTRAINT IF EXISTS "CHK_wallet_override_audit_switch_key"');
    expect(joined).toContain(
      `CHECK ("switch_key" IN ('exempt_curfew', 'exempt_daily_quota', 'ignore_5h_pace', 'release_reserve', 'priority_fast_mode', 'bypass_peak_hours'))`,
    );
    expect(joined).toContain(
      `CHECK ("expiry_mode" IN ('manual', 'next_curfew', 'until_timestamp', 'until_daily_reset', 'until_weekly_reset'))`,
    );
  });

  it('reverts switch_key check constraints back to the 5 pre-existing switches with NOT VALID', async () => {
    const sql = await run('down');
    expect(sql).toHaveLength(1);
    const joined = sql.join('\n');
    expect(joined).toContain(
      `CHECK ("switch_key" IN ('exempt_curfew', 'exempt_daily_quota', 'ignore_5h_pace', 'release_reserve', 'priority_fast_mode')) NOT VALID`,
    );
    expect(joined).not.toContain('bypass_peak_hours');
  });
});
