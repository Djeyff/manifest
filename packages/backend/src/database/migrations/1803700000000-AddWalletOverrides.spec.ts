import { AddWalletOverrides1803700000000 } from './1803700000000-AddWalletOverrides';

async function run(direction: 'up' | 'down'): Promise<string[]> {
  const query = jest.fn(async (_sql: string) => []);
  await new AddWalletOverrides1803700000000()[direction]({ query } as never);
  return query.mock.calls.map(([sql]) => String(sql));
}

describe('AddWalletOverrides1803700000000', () => {
  it('creates wallet_overrides and wallet_override_audit rerunnably with check constraints', async () => {
    const sql = await run('up');
    expect(sql).toHaveLength(8);
    const joined = sql.join('\n');

    expect(joined).toContain('CREATE TABLE IF NOT EXISTS "wallet_overrides"');
    expect(joined).toContain('PRIMARY KEY ("wallet_id", "switch_key")');
    expect(joined).toContain(
      `CHECK ("switch_key" IN ('exempt_curfew', 'exempt_daily_quota', 'ignore_5h_pace'))`,
    );
    expect(joined).toContain(
      `CHECK ("expiry_mode" IN ('manual', 'next_curfew', 'until_timestamp'))`,
    );

    expect(joined).toContain('CREATE TABLE IF NOT EXISTS "wallet_override_audit"');
    expect(joined).toContain('"reverted_audit_id" uuid NULL DEFAULT NULL');
    expect(joined).toContain(`CHECK ("action" IN ('override.set', 'override.undo'))`);

    for (const statement of sql) {
      expect(statement).toMatch(/IF NOT EXISTS/);
    }
  });

  it('reverts cleanly by dropping audit then overrides', async () => {
    expect(await run('down')).toEqual([
      `DROP TABLE IF EXISTS "wallet_override_audit"`,
      `DROP TABLE IF EXISTS "wallet_overrides"`,
    ]);
  });
});
