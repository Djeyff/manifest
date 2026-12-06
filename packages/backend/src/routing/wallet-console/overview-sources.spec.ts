/**
 * RET-856-A — the overview feed's source-reader contract: every read carries
 * a truthful stale story (available / stale / read_at / reason), and no
 * source read ever throws a 500 — per-file errors degrade to a stale flag.
 */
import { mkdtempSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { readCapApplierSample, readJsonSource } from './overview-sources';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ret856a-src-'));
});

describe('readJsonSource per-source freshness bars', () => {
  const OLD_ENV = process.env['MANIFEST_RET670_RATION_FILE'];
  const OLD_ENV_CLOCKS = process.env['MANIFEST_PROVIDER_CLOCKS_FILE'];
  afterEach(() => {
    if (OLD_ENV === undefined) delete process.env['MANIFEST_RET670_RATION_FILE'];
    else process.env['MANIFEST_RET670_RATION_FILE'] = OLD_ENV;
    if (OLD_ENV_CLOCKS === undefined) delete process.env['MANIFEST_PROVIDER_CLOCKS_FILE'];
    else process.env['MANIFEST_PROVIDER_CLOCKS_FILE'] = OLD_ENV_CLOCKS;
  });

  it('stale_after_seconds comes from the writers cadence per source', () => {
    const p = join(dir, 'fresh.json');
    writeFileSync(p, JSON.stringify({ x: 1 }), 'utf8');
    process.env['MANIFEST_RET670_RATION_FILE'] = p;
    process.env['MANIFEST_PROVIDER_CLOCKS_FILE'] = p;
    const ration = readJsonSource<{ x: number }>('ration', Date.now());
    expect(ration.meta.available).toBe(true);
    expect(ration.meta.stale_after_seconds).toBe(900);
    expect(ration.meta.stale).toBe(false);
    const clocks = readJsonSource<{ x: number }>('providerClocks', Date.now());
    expect(clocks.meta.stale_after_seconds).toBe(3600);
  });
});

describe('readJsonSource via env-overridable path (the fixture pattern)', () => {
  const OLD_ENV = process.env['MANIFEST_RET670_RATION_FILE'];
  afterEach(() => {
    if (OLD_ENV === undefined) delete process.env['MANIFEST_RET670_RATION_FILE'];
    else process.env['MANIFEST_RET670_RATION_FILE'] = OLD_ENV;
  });

  it('reads the env-pointed file fresh', () => {
    const p = join(dir, 'ration.json');
    writeFileSync(p, JSON.stringify({ updated_at: 1 }), 'utf8');
    process.env['MANIFEST_RET670_RATION_FILE'] = p;
    const src = readJsonSource<{ updated_at: number }>('ration', Date.now());
    expect(src.meta.available).toBe(true);
    expect(src.meta.stale).toBe(false);
    expect(src.doc?.updated_at).toBe(1);
    expect(src.meta.source).toBe('ration.json');
  });

  it('marks stale when mtime is older than the freshness bar (900s for ration)', () => {
    const p = join(dir, 'old-ration.json');
    writeFileSync(p, JSON.stringify({ updated_at: 1 }), 'utf8');
    const t = new Date(Date.now() - 1000 * 1000); // ~16.7 min > 900s
    utimesSync(p, t, t);
    process.env['MANIFEST_RET670_RATION_FILE'] = p;
    const src = readJsonSource<{ updated_at: number }>('ration', Date.now());
    expect(src.meta.available).toBe(true);
    expect(src.meta.stale).toBe(true);
    expect(src.meta.read_at).toBeTruthy();
  });

  it('never throws for a missing file — available:false + stale:true + unreadable reason', () => {
    process.env['MANIFEST_RET670_RATION_FILE'] = join(dir, 'absent.json');
    const src = readJsonSource('ration', Date.now());
    expect(src.meta.available).toBe(false);
    expect(src.meta.stale).toBe(true);
    expect(src.meta.unavailable_reason).toContain('unreadable');
    expect(src.doc).toBeNull();
  });

  it('never throws for torn JSON — unavailable with a truthful reason', () => {
    const p = join(dir, 'torn.json');
    writeFileSync(p, '{"updated_at": 123,', 'utf8');
    process.env['MANIFEST_RET670_RATION_FILE'] = p;
    const src = readJsonSource('ration', Date.now());
    expect(src.meta.available).toBe(false);
    expect(src.meta.unavailable_reason).toContain('unparsable');
    expect(src.doc).toBeNull();
  });
});

describe('readCapApplierSample (RET-856-A)', () => {
  const OLD_ENV = process.env['MANIFEST_RET854_CAP_APPLIER_FILE'];
  afterEach(() => {
    if (OLD_ENV === undefined) delete process.env['MANIFEST_RET854_CAP_APPLIER_FILE'];
    else process.env['MANIFEST_RET854_CAP_APPLIER_FILE'] = OLD_ENV;
  });

  it('returns the LAST pace_sample row and skips torn tail rows', () => {
    const rows: Array<Record<string, unknown> | string> = [
      { event: 'apply', ts: '2026-12-03T13:40:00Z' },
      {
        event: 'pace_sample',
        ts: '2026-12-03T13:39:44Z',
        pct_left: 32.5,
        burn_per_min: 0.31,
        budget_per_min: 0.42,
        minutes_left: 75.6,
        cap: 6,
      },
      {
        event: 'pace_sample',
        ts: '2026-12-03T13:40:44Z',
        pct_left: 32.0,
        burn_per_min: 0.3003,
        budget_per_min: 0.4231,
        minutes_left: 74.9,
        cap: 6,
      },
      '{"event":"pace_sample","ts":"2026-12-03T13:41:44Z"',
    ];
    // One JSON object per line — the torn tail row stays a (string) fragment.
    const p = join(dir, 'applier.jsonl');
    writeFileSync(
      p,
      rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n',
      'utf8',
    );
    process.env['MANIFEST_RET854_CAP_APPLIER_FILE'] = p;
    const src = readCapApplierSample(Date.now());
    expect(src.meta.available).toBe(true);
    expect(src.doc?.ts).toBe('2026-12-03T13:40:44Z');
    expect(src.doc?.burn_per_min).toBe(0.3003);
  });

  it('says "no pace_sample row yet" when the journal has none', () => {
    const p = join(dir, 'none.jsonl');
    writeFileSync(p, '{"event":"apply"}\n{"event":"apply"}\n', 'utf8');
    process.env['MANIFEST_RET854_CAP_APPLIER_FILE'] = p;
    const src = readCapApplierSample(Date.now());
    expect(src.meta.available).toBe(false);
    expect(src.meta.unavailable_reason).toContain('no pace_sample row yet');
    expect(src.doc).toBeNull();
  });
});
