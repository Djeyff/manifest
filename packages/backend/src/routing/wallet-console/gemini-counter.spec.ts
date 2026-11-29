import { mkdtempSync, mkdirSync, writeFileSync, utimesSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { readGeminiCounter, ownerDayKey } from './gemini-counter';

/**
 * RET-811-A / RET-811-F1 (D2) — the Gemini counter.
 *
 * Google AI Pro exposes no quota percentage to this gateway, so the feed
 * serves OUR OWN request counter from the RET-808 run ledger instead of an
 * invented percentage. These tests pin the counting rules (today / 5h / week)
 * and the "never invent, never throw" behaviour.
 *
 * RET-811-F1 (D2): the ledger CSV has NO timestamp column, so a row's time
 * comes from its per-run JSON file. A row with NO resolvable run timestamp
 * has no time at all: it is scanned but NEVER counted (the ledger's own
 * mtime is not the row's time).
 */

interface Row {
  task: string;
  model: string;
  at: Date | null;
  /** Write NO runs/<task>__<model>.json for this row. */
  fileLess?: boolean;
  /** Stamp the run file with this field instead of its mtime. */
  stampField?: { key: string; value: string };
}

/** A ledger + its sibling runs/ directory. */
function writeLedger(dir: string, rows: Row[]): string {
  const runsDir = join(dir, 'runs');
  mkdirSync(runsDir, { recursive: true });
  const lines = ['task_id,model,cls,difficulty,status'];
  for (const row of rows) {
    lines.push(`${row.task},${row.model},A,easy,pass`);
    if (row.fileLess) continue;
    const runFile = join(runsDir, `${row.task}__${row.model}.json`);
    const body: Record<string, unknown> = { task: row.task, model: row.model };
    if (row.stampField) body[row.stampField.key] = row.stampField.value;
    writeFileSync(runFile, JSON.stringify(body));
    if (row.at) {
      const stamp = row.at.getTime() / 1000;
      utimesSync(runFile, stamp, stamp);
    }
  }
  const ledgerPath = join(dir, 'ledger.csv');
  writeFileSync(ledgerPath, `${lines.join('\n')}\n`);
  return ledgerPath;
}

describe('gemini-counter (RET-811-A)', () => {
  it('counts today / 5h / week from the run ledger', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gemini-counter-'));
    const now = new Date('2026-11-29T20:00:00.000Z');
    const ledgerPath = writeLedger(dir, [
      { task: 't1', model: 'gemini-4', at: new Date(now.getTime() - 30 * 60_000) },
      { task: 't2', model: 'gemini-4', at: new Date(now.getTime() - 3 * 3600_000) },
      { task: 't3', model: 'gemini-4', at: new Date(now.getTime() - 30 * 3600_000) },
      { task: 't4', model: 'gemini-4', at: new Date(now.getTime() - 3 * 86400_000) },
    ]);

    const counter = readGeminiCounter(now.getTime(), ledgerPath);
    expect(counter.available).toBe(true);
    expect(counter.runs_scanned).toBe(4);
    // 5h window: t1 (30m) + t2 (3h) = 2
    expect(counter.five_h).toBe(2);
    // week window: everything = 4
    expect(counter.week).toBe(4);
    // today (owner zone, America/Santo_Domingo): 20:00Z is 16:00 local, so
    // only t1 (30m) and t2 (3h) fall on the owner's current day.
    expect(counter.today).toBe(2);
    expect(counter.note).toBeNull();
  });

  it('an unreadable ledger is a state, not a crash — no counter, no invention', () => {
    const counter = readGeminiCounter(Date.now(), '/nonexistent/ledger.csv');
    expect(counter.available).toBe(false);
    expect(counter.today).toBe(0);
    // RET-811-F1 (N3): the PUBLIC note never carries the server path.
    expect(counter.note).toBe('Gemini run ledger not mounted');
    expect(counter.note).not.toContain('/nonexistent');
  });

  it("the owner's calendar day key is the America/Santo_Domingo day", () => {
    // 03:00Z on the 30th is still the 29th in Santo Domingo (UTC-4).
    expect(ownerDayKey(new Date('2026-11-30T03:00:00.000Z'))).toBe('2026-11-29');
    expect(ownerDayKey(new Date('2026-11-29T20:00:00.000Z'))).toBe('2026-11-29');
  });

  /**
   * RET-811-F1 (D2) — a row with NO run file has NO timestamp.
   *
   * Before the fix the ledger's own mtime was used as the row's time, so a
   * file-less row counted as "now" (the reviewer measured today 45 / 5h 45 /
   * week 45 for a ledger with no runs/ directory at all).
   */
  it('a row without a run file is NEVER counted — it is scanned only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gemini-counter-'));
    const now = new Date('2026-11-29T20:00:00.000Z');
    const ledgerPath = writeLedger(dir, [
      { task: 't1', model: 'gemini-4', at: new Date(now.getTime() - 30 * 60_000) },
      { task: 't2', model: 'gemini-4', at: new Date(now.getTime() - 2 * 3600_000) },
      { task: 'ghost', model: 'gemini-4', at: null, fileLess: true },
    ]);

    const counter = readGeminiCounter(now.getTime(), ledgerPath);
    expect(counter.available).toBe(true);
    // the file-less row is still scanned (it is in the denominator)
    expect(counter.runs_scanned).toBe(3);
    // ... but it is counted NOWHERE: today, 5h, week.
    expect(counter.today).toBe(2);
    expect(counter.five_h).toBe(2);
    expect(counter.week).toBe(2);
    expect(counter.note).toBe('1 ledger rows without a run timestamp');
  });

  it('a ledger with NO runs directory counts nothing at all', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gemini-counter-'));
    const now = new Date('2026-11-29T20:00:00.000Z');
    const ledgerPath = writeLedger(dir, [
      { task: 'a', model: 'gemini-4', at: null, fileLess: true },
      { task: 'b', model: 'gemini-4', at: null, fileLess: true },
    ]);
    const counter = readGeminiCounter(now.getTime(), ledgerPath);
    expect(counter.runs_scanned).toBe(2);
    expect(counter.today).toBe(0);
    expect(counter.five_h).toBe(0);
    expect(counter.week).toBe(0);
    expect(counter.note).toBe('2 ledger rows without a run timestamp');
  });

  it('a future-stamped row is never counted', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gemini-counter-'));
    const now = new Date('2026-11-29T20:00:00.000Z');
    const ledgerPath = writeLedger(dir, [
      { task: 'past', model: 'gemini-4', at: new Date(now.getTime() - 60 * 60_000) },
      { task: 'future', model: 'gemini-4', at: new Date(now.getTime() + 60 * 60_000) },
    ]);
    const counter = readGeminiCounter(now.getTime(), ledgerPath);
    expect(counter.runs_scanned).toBe(2);
    expect(counter.today).toBe(1);
    expect(counter.five_h).toBe(1);
    expect(counter.week).toBe(1);
    expect(counter.last_run_at).toBe(new Date(now.getTime() - 60 * 60_000).toISOString());
  });

  it('the 5h and 7d windows are exact at their boundaries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gemini-counter-'));
    const now = new Date('2026-11-29T20:00:00.000Z');
    const ledgerPath = writeLedger(dir, [
      {
        task: 'h5in',
        model: 'gemini-4',
        at: new Date(now.getTime() - (4 * 3600_000 + 59 * 60_000)),
      },
      { task: 'h5out', model: 'gemini-4', at: new Date(now.getTime() - (5 * 3600_000 + 60_000)) },
      {
        task: 'd7in',
        model: 'gemini-4',
        at: new Date(now.getTime() - (6 * 86400_000 + 23 * 3600_000)),
      },
      { task: 'd7out', model: 'gemini-4', at: new Date(now.getTime() - (7 * 86400_000 + 60_000)) },
    ]);
    const counter = readGeminiCounter(now.getTime(), ledgerPath);
    expect(counter.runs_scanned).toBe(4);
    // 4h59m is inside 5h; 5h01m is outside.
    expect(counter.five_h).toBe(1);
    // the 7d window holds h5in + h5out + d7in; only 7d01m is outside.
    expect(counter.week).toBe(3);
  });

  it('a timestamp field inside the run file wins over the file mtime', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gemini-counter-'));
    const now = new Date('2026-11-29T20:00:00.000Z');
    const ledgerPath = writeLedger(dir, [
      {
        task: 'stamped',
        model: 'gemini-4',
        at: new Date(now.getTime() - 10 * 3600_000),
        stampField: {
          key: 'timestamp',
          value: new Date(now.getTime() - 30 * 60_000).toISOString(),
        },
      },
    ]);
    const counter = readGeminiCounter(now.getTime(), ledgerPath);
    expect(counter.today).toBe(1);
    expect(counter.five_h).toBe(1);
    expect(counter.week).toBe(1);
  });
});
