import {
  ALIBABA_LABEL,
  ALIBABA_QUOTA_SOURCE,
  AlibabaCreditsFileState,
  parseAlibabaCreditsFile,
  toLabelSnapshot,
} from './alibaba-quota-monitor';

/**
 * RET-936: the control-room credits reader (ret936_alibaba_credits.py) owns
 * the ALIBABA numbers and lands them in ONE JSON file; the gateway mirrors
 * that file into the per-label quota feed. These specs pin the FILE CONTRACT
 * (the reader's output shape, card schema verbatim) and the row mapping.
 */

const FRESH_ESTIMATE: AlibabaCreditsFileState = {
  label: 'ALIBABA',
  pct_left: 66.6,
  credits_left: 133_135,
  credits_total: 200_000,
  used_today: 66_865,
  reset_at: '2027-01-03T00:00:00.000Z',
  source: 'estimate',
  stale: false,
  read_at: '2026-12-04T20:00:00.000Z',
  error: null,
};

const FRESH_CONSOLE: AlibabaCreditsFileState = {
  ...FRESH_ESTIMATE,
  pct_left: 98.4,
  credits_left: 196_800,
  used_today: 3_200,
  source: 'console',
};

describe('parseAlibabaCreditsFile (RET-936)', () => {
  it('accepts the documented fresh estimate state verbatim', () => {
    const parsed = parseAlibabaCreditsFile(JSON.stringify(FRESH_ESTIMATE));
    expect(parsed).toEqual(FRESH_ESTIMATE);
  });

  it('accepts the documented fresh console state verbatim', () => {
    const parsed = parseAlibabaCreditsFile(JSON.stringify(FRESH_CONSOLE));
    expect(parsed).toEqual(FRESH_CONSOLE);
  });

  it('rejects non-JSON text', () => {
    expect(parseAlibabaCreditsFile('<html>login wall</html>')).toBeNull();
  });

  it('rejects non-object JSON (array, string, number)', () => {
    expect(parseAlibabaCreditsFile('[]')).toBeNull();
    expect(parseAlibabaCreditsFile('"ALIBABA"')).toBeNull();
    expect(parseAlibabaCreditsFile('42')).toBeNull();
  });

  it('rejects a file whose label drifted away from ALIBABA', () => {
    const drifted = JSON.stringify({ ...FRESH_ESTIMATE, label: 'Default' });
    expect(parseAlibabaCreditsFile(drifted)).toBeNull();
  });

  it('rejects source values outside console|estimate', () => {
    const bad = JSON.stringify({ ...FRESH_ESTIMATE, source: 'guess' });
    expect(parseAlibabaCreditsFile(bad)).toBeNull();
  });

  it('rejects pct_left outside 0..100 (number types only)', () => {
    expect(
      parseAlibabaCreditsFile(JSON.stringify({ ...FRESH_ESTIMATE, pct_left: 101 })),
    ).toBeNull();
    expect(
      parseAlibabaCreditsFile(JSON.stringify({ ...FRESH_ESTIMATE, pct_left: -1 })),
    ).toBeNull();
    expect(
      parseAlibabaCreditsFile(JSON.stringify({ ...FRESH_ESTIMATE, pct_left: '66.6' })),
    ).toBeNull();
  });

  it('allows pct_left 0 and 100 (pool drained / untouched)', () => {
    expect(parseAlibabaCreditsFile(JSON.stringify({ ...FRESH_ESTIMATE, pct_left: 0 }))?.pct_left).toBe(0);
    expect(parseAlibabaCreditsFile(JSON.stringify({ ...FRESH_ESTIMATE, pct_left: 100 }))?.pct_left).toBe(100);
  });

  it('rejects negative credit numbers', () => {
    expect(
      parseAlibabaCreditsFile(JSON.stringify({ ...FRESH_ESTIMATE, credits_left: -5 })),
    ).toBeNull();
    expect(
      parseAlibabaCreditsFile(JSON.stringify({ ...FRESH_ESTIMATE, used_today: -1 })),
    ).toBeNull();
  });

  it('tolerates a state whose gauges are still unknown (armed, no read yet)', () => {
    const armed: AlibabaCreditsFileState = {
      ...FRESH_ESTIMATE,
      pct_left: null,
      credits_left: null,
      credits_total: null,
      used_today: null,
      reset_at: null,
      stale: true,
      error: 'no_console_token_estimate_db_unreachable',
    };
    expect(parseAlibabaCreditsFile(JSON.stringify(armed))).toEqual(armed);
  });

  it('rejects a stale flag that is not a boolean', () => {
    const bad = JSON.stringify({ ...FRESH_ESTIMATE, stale: 'no' });
    expect(parseAlibabaCreditsFile(bad)).toBeNull();
  });

  it('rejects an unparseable read_at', () => {
    const bad = JSON.stringify({ ...FRESH_ESTIMATE, read_at: 'not-a-date' });
    expect(parseAlibabaCreditsFile(bad)).toBeNull();
  });

  it('tolerates reset_at as epoch milliseconds (console field normalization)', () => {
    const epoch = JSON.stringify({ ...FRESH_ESTIMATE, reset_at: 1799011200000 });
    const parsed = parseAlibabaCreditsFile(epoch);
    expect(parsed?.reset_at).toBe(new Date(1799011200000).toISOString());
  });

  it('rejects a non-string error that is not null', () => {
    const bad = JSON.stringify({ ...FRESH_ESTIMATE, error: 7 });
    expect(parseAlibabaCreditsFile(bad)).toBeNull();
  });
});

describe('toLabelSnapshot (RET-936)', () => {
  const NOW = '2026-12-04T20:05:00.000Z';

  it('maps the monthly pool onto the weekly gauge, five-hour stays unknown', () => {
    const row = toLabelSnapshot(FRESH_ESTIMATE, NOW);
    expect(row.label).toBe(ALIBABA_LABEL);
    expect(row.five_h_pct_left).toBeNull();
    expect(row.weekly_pct_left).toBe(66.6);
    expect(row.five_h_reset_at).toBeNull();
    expect(row.weekly_reset_at).toBe('2027-01-03T00:00:00.000Z');
    expect(row.plan_level).toBe('personal-pro');
    expect(row.subscription_status).toBe('estimate');
    expect(row.seen_at).toBe('2026-12-04T20:00:00.000Z');
    expect(row.polled_at).toBe(NOW);
    expect(row.source).toBe(ALIBABA_QUOTA_SOURCE);
    expect(row.error).toBeNull();
  });

  it('a console read reports subscription_status active', () => {
    const row = toLabelSnapshot(FRESH_CONSOLE, NOW);
    expect(row.subscription_status).toBe('active');
  });

  it('a stale state surfaces an error so the admission never applies its numbers', () => {
    const stale = { ...FRESH_ESTIMATE, stale: true };
    expect(toLabelSnapshot(stale, NOW).error).toBe('stale_credits_file');
  });

  it('a named error rides through verbatim (staleness honesty)', () => {
    const errored = { ...FRESH_ESTIMATE, stale: true, error: 'estimate_db_unreachable' };
    expect(toLabelSnapshot(errored, NOW).error).toBe('estimate_db_unreachable');
  });

  it('a file older than 30 minutes is served stale even if the flag says fresh', () => {
    // read_at 31 minutes before the poll instant; the refresh job could have
    // died right after writing a fresh-looking file — serve honest staleness.
    const oldRead = { ...FRESH_ESTIMATE, read_at: '2026-12-04T19:34:00.000Z' };
    expect(toLabelSnapshot(oldRead, NOW).error).toBe('stale_credits_file');
  });

  it('a 29-minute-old file is still fresh', () => {
    const recent = { ...FRESH_ESTIMATE, read_at: '2026-12-04T19:36:00.000Z' };
    expect(toLabelSnapshot(recent, NOW).error).toBeNull();
  });
});
