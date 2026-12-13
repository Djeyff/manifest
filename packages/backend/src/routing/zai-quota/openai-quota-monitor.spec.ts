import {
  OPENAI_QUOTA_BASE_DEFAULT,
  OPENAI_QUOTA_PATH,
  OPENAI_QUOTA_SOURCE,
  openaiQuotaWindowParsed,
  parseOpenaiSubscriptionBlob,
  parseOpenaiWhamUsagePayload,
} from './openai-quota-monitor';

describe('openai-quota-monitor (RET-1243)', () => {
  it('exposes the canonical ChatGPT wham usage endpoint and source provenance', () => {
    expect(OPENAI_QUOTA_BASE_DEFAULT).toBe('https://chatgpt.com');
    expect(OPENAI_QUOTA_PATH).toBe('/backend-api/wham/usage');
    expect(OPENAI_QUOTA_SOURCE).toBe('openai-wham-usage');
  });

  it('parses decrypted {t, r, e} subscription OAuth blobs', () => {
    const parsed = parseOpenaiSubscriptionBlob(
      JSON.stringify({ t: 'eyJ-access-tok', r: 'rt-refresh', e: 1797200000000 }),
    );
    expect(parsed).toEqual({
      accessToken: 'eyJ-access-tok',
      expiresAtMs: 1797200000000,
    });
    expect(parseOpenaiSubscriptionBlob('{"r":"no-token"}')).toBeNull();
    expect(parseOpenaiSubscriptionBlob('{not-json')).toBeNull();
    expect(parseOpenaiSubscriptionBlob('   ')).toBeNull();
  });

  it('parses Plus payload with both 5h primary and 7d secondary windows', () => {
    const parsed = parseOpenaiWhamUsagePayload({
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
    });
    expect(parsed).toEqual({
      five_h_pct_left: 59,
      weekly_pct_left: 94,
      five_h_reset_at: new Date(1797186765 * 1000).toISOString(),
      weekly_reset_at: new Date(1797773565 * 1000).toISOString(),
      plan_level: 'plus',
      subscription_status: 'active',
    });
    expect(openaiQuotaWindowParsed(parsed)).toBe(true);
  });

  it('accepts Pro $100 weekly-only payload (no 5h window) as valid without parse failure', () => {
    const parsed = parseOpenaiWhamUsagePayload({
      plan_type: 'pro',
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: {
          used_percent: 12.5,
          limit_window_seconds: 604800,
          reset_at: 1797773565,
        },
        secondary_window: null,
      },
    });
    expect(parsed.five_h_pct_left).toBeNull();
    expect(parsed.five_h_reset_at).toBeNull();
    expect(parsed.weekly_pct_left).toBe(87.5);
    expect(parsed.weekly_reset_at).toBe(new Date(1797773565 * 1000).toISOString());
    expect(parsed.plan_level).toBe('pro');
    expect(parsed.subscription_status).toBe('active');
    expect(openaiQuotaWindowParsed(parsed)).toBe(true);
  });

  it('returns false from openaiQuotaWindowParsed when neither window is present', () => {
    const parsed = parseOpenaiWhamUsagePayload({
      plan_type: 'plus',
      rate_limit: { allowed: false, limit_reached: true },
    });
    expect(parsed.subscription_status).toBe('limited');
    expect(openaiQuotaWindowParsed(parsed)).toBe(false);
  });
});
