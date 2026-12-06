import 'reflect-metadata';
import { Repository } from 'typeorm';
import { TenantProvider } from '../../entities/tenant-provider.entity';
import { ZaiQuotaService } from './zai-quota.service';

/**
 * RET-936: the gateway mirrors the control-room credits file into the feed.
 * The service owns NO Alibaba credential — it reads the state file the
 * refresh job lands on the shared PVC (`/data/request-recordings/
 * ret936-alibaba-credits.json`, same delivery pattern as the RET-670 ration
 * file). These specs pin the integration through the readTextFile seam.
 */

const FRESH_STATE = JSON.stringify({
  label: 'ALIBABA',
  pct_left: 66.6,
  credits_left: 133135,
  credits_total: 200000,
  used_today: 66865,
  reset_at: '2027-01-03T00:00:00.000Z',
  source: 'estimate',
  stale: false,
  read_at: '2026-12-04T20:00:00.000Z',
  error: null,
});

function makeRepo(rows: Partial<TenantProvider>[]): Repository<TenantProvider> {
  return { find: async () => rows } as unknown as Repository<TenantProvider>;
}

describe('ZaiQuotaService — ALIBABA credits file (RET-936)', () => {
  // The fixture instant: the state file was read 30s ago. Without a frozen
  // clock the "fresh" fixture ages past ALIBABA_STALE_MS (30 min) and every
  // run after 2026-12-04 20:30Z fails — a time bomb, not a behaviour change.
  beforeAll(() => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-04T20:00:30.000Z'));
  });
  afterAll(() => jest.restoreAllMocks());

  it('exposes the credits-file row when the file parses', async () => {
    const svc = new ZaiQuotaService(
      makeRepo([]),
      async () => {
        throw new Error('no provider fetches should happen for a file-fed label');
      },
      { MANIFEST_ALIBABA_CREDITS_FILE: '/x/ret936-alibaba-credits.json' },
      () => FRESH_STATE,
    );
    await svc.tick();
    const snap = svc.snapshot();
    expect(Object.keys(snap.labels)).toEqual(['ALIBABA']);
    expect(snap.labels['ALIBABA'].weekly_pct_left).toBe(66.6);
    expect(snap.labels['ALIBABA'].five_h_pct_left).toBeNull();
    expect(snap.labels['ALIBABA'].seen_at).toBe('2026-12-04T20:00:00.000Z');
    expect(snap.labels['ALIBABA'].error).toBeNull();
    expect(snap.labels['ALIBABA'].source).toBe('alibaba-credits-file');
    expect(snap.polls).toBe(1);
    expect(snap.poll_errors).toBe(0);
  });

  it('uses the documented PVC path when no env override is set', async () => {
    const seen: string[] = [];
    const svc = new ZaiQuotaService(
      makeRepo([]),
      async () => ({ status: 200, body: {} }),
      {},
      (path: string) => {
        seen.push(path);
        return null;
      },
    );
    await svc.tick();
    expect(seen).toEqual(['/data/request-recordings/ret936-alibaba-credits.json']);
    expect(svc.snapshot().labels['ALIBABA']).toBeUndefined();
  });

  it('no file and no previous row means no row at all (boot before first push)', async () => {
    const svc = new ZaiQuotaService(
      makeRepo([]),
      async () => ({ status: 200, body: {} }),
      { MANIFEST_ALIBABA_CREDITS_FILE: '/x/ret936-alibaba-credits.json' },
      () => null,
    );
    await svc.tick();
    expect(svc.snapshot().labels).toEqual({});
  });

  it('carries the last reading forward when the file goes missing (never wipes the row)', async () => {
    let fileGone = false;
    const svc = new ZaiQuotaService(
      makeRepo([]),
      async () => ({ status: 200, body: {} }),
      { MANIFEST_ALIBABA_CREDITS_FILE: '/x/ret936-alibaba-credits.json' },
      () => (fileGone ? null : FRESH_STATE),
    );
    await svc.tick();
    fileGone = true;
    await svc.tick();
    const row = svc.snapshot().labels['ALIBABA'];
    expect(row.weekly_pct_left).toBe(66.6);
    expect(row.seen_at).toBe('2026-12-04T20:00:00.000Z');
    expect(row.error).toBe('credits_file_unreadable');
    expect(typeof row.polled_at).toBe('string');
    expect(row.source).toBe('alibaba-credits-file');
  });

  it('carries the last reading forward when the file stops parsing', async () => {
    let corrupt = false;
    const svc = new ZaiQuotaService(
      makeRepo([]),
      async () => ({ status: 200, body: {} }),
      { MANIFEST_ALIBABA_CREDITS_FILE: '/x/ret936-alibaba-credits.json' },
      () => (corrupt ? '{"label":' : FRESH_STATE),
    );
    await svc.tick();
    corrupt = true;
    await svc.tick();
    const row = svc.snapshot().labels['ALIBABA'];
    expect(row.weekly_pct_left).toBe(66.6);
    expect(row.error).toBe('credits_file_invalid');
    expect(row.seen_at).toBe('2026-12-04T20:00:00.000Z');
  });

  it('a corrupt-from-boot file adds no row (never a fabricated zero)', async () => {
    const svc = new ZaiQuotaService(
      makeRepo([]),
      async () => ({ status: 200, body: {} }),
      { MANIFEST_ALIBABA_CREDITS_FILE: '/x/ret936-alibaba-credits.json' },
      () => '{"label":',
    );
    await svc.tick();
    expect(svc.snapshot().labels).toEqual({});
  });

  it('a stale state keeps the numbers but names the error (admission applies nothing)', async () => {
    const stale = JSON.stringify({ ...JSON.parse(FRESH_STATE), stale: true });
    const svc = new ZaiQuotaService(
      makeRepo([]),
      async () => ({ status: 200, body: {} }),
      { MANIFEST_ALIBABA_CREDITS_FILE: '/x/ret936-alibaba-credits.json' },
      () => stale,
    );
    await svc.tick();
    const row = svc.snapshot().labels['ALIBABA'];
    expect(row.weekly_pct_left).toBe(66.6);
    expect(row.error).toBe('stale_credits_file');
  });
});
