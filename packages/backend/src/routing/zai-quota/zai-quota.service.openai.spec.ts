import { Repository } from 'typeorm';
import { TenantProvider } from '../../entities/tenant-provider.entity';
import { encrypt } from '../../common/utils/crypto.util';
import { ZaiQuotaService } from './zai-quota.service';
import { OPENAI_QUOTA_SOURCE } from './openai-quota-monitor';

const TEST_SECRET = '0123456789abcdef0123456789abcdef';
const OPENAI_URL = 'https://chatgpt.com/backend-api/wham/usage';

const PLUS_BODY = {
  plan_type: 'plus',
  rate_limit: {
    allowed: true,
    limit_reached: false,
    primary_window: {
      used_percent: 41,
      limit_window_seconds: 18000,
      reset_after_seconds: 4194,
      reset_at: 1797186765,
    },
    secondary_window: {
      used_percent: 6,
      limit_window_seconds: 604800,
      reset_after_seconds: 590994,
      reset_at: 1797773565,
    },
  },
};

const PRO_100_BODY = {
  plan_type: 'pro',
  rate_limit: {
    allowed: true,
    limit_reached: false,
    primary_window: {
      used_percent: 14,
      limit_window_seconds: 604800,
      reset_at: 1797773565,
    },
    secondary_window: null,
  },
};

function openaiRow(overrides: Partial<TenantProvider> = {}): Partial<TenantProvider> {
  return {
    provider: 'openai',
    auth_type: 'subscription',
    is_active: true,
    label: 'Default',
    api_key_encrypted: encrypt(
      JSON.stringify({ t: 'eyJ-openai-secret-token', r: 'rt-test', e: 4102444800000 }),
      TEST_SECRET,
    ),
    ...overrides,
  };
}

function makeRepo(rows: Array<Partial<TenantProvider>>): Repository<TenantProvider> {
  return {
    find: jest.fn(async () => rows as TenantProvider[]),
  } as unknown as Repository<TenantProvider>;
}

describe('ZaiQuotaService openai subscription rows (RET-1243)', () => {
  const originalSecret = process.env['BETTER_AUTH_SECRET'];

  beforeEach(() => {
    process.env['BETTER_AUTH_SECRET'] = TEST_SECRET;
  });

  afterEach(() => {
    if (originalSecret === undefined) delete process.env['BETTER_AUTH_SECRET'];
    else process.env['BETTER_AUTH_SECRET'] = originalSecret;
  });

  it('polls openai subscription connections into label OpenAI with source openai-wham-usage and ignores api_key', async () => {
    const seenUrls: string[] = [];
    const fetchImpl = jest.fn(async (url: string, bearer: string) => {
      seenUrls.push(url);
      expect(bearer).toBe('eyJ-openai-secret-token');
      return { status: 200, body: PLUS_BODY };
    });
    const svc = new ZaiQuotaService(
      makeRepo([
        openaiRow(),
        openaiRow({ auth_type: 'api_key', label: 'Default' }),
      ]),
      fetchImpl,
      { MANIFEST_ALIBABA_CREDITS_FILE: '' },
    );
    await svc.tick();
    const snap = svc.snapshot();
    expect(seenUrls).toEqual([OPENAI_URL]);
    expect(Object.keys(snap.labels)).toEqual(['OpenAI']);
    expect(snap.labels['OpenAI']).toMatchObject({
      label: 'OpenAI',
      source: OPENAI_QUOTA_SOURCE,
      five_h_pct_left: 59,
      weekly_pct_left: 94,
      plan_level: 'plus',
      subscription_status: 'active',
      error: null,
    });
    expect(JSON.stringify(snap)).not.toContain('eyJ-openai-secret-token');
  });

  it('accepts Pro $100 weekly-only payloads (five_h_pct_left=null) without error', async () => {
    const fetchImpl = jest.fn(async () => ({ status: 200, body: PRO_100_BODY }));
    const svc = new ZaiQuotaService(makeRepo([openaiRow()]), fetchImpl, {
      MANIFEST_ALIBABA_CREDITS_FILE: '',
    });
    await svc.tick();
    const row = svc.snapshot().labels['OpenAI'];
    expect(row.error).toBeNull();
    expect(row.five_h_pct_left).toBeNull();
    expect(row.weekly_pct_left).toBe(86);
    expect(row.plan_level).toBe('pro');
    expect(row.seen_at).not.toBeNull();
  });

  it('carries forward previous reading on 401/429 without wiping gauges', async () => {
    let status = 200;
    const fetchImpl = jest.fn(async () => ({ status, body: status === 200 ? PLUS_BODY : null }));
    const svc = new ZaiQuotaService(makeRepo([openaiRow()]), fetchImpl, {
      MANIFEST_ALIBABA_CREDITS_FILE: '',
    });
    await svc.tick();
    status = 401;
    await svc.tick();
    const row = svc.snapshot().labels['OpenAI'];
    expect(row.error).toBe('http_401');
    expect(row.five_h_pct_left).toBe(59);
    expect(row.weekly_pct_left).toBe(94);
  });
});
