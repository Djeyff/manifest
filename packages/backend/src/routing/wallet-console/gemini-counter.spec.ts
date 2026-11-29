import { mkdtempSync, mkdirSync, writeFileSync, utimesSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { readGeminiCounter, ownerDayKey } from './gemini-counter';

/**
 * RET-811-A — the Gemini counter.
 *
 * Google AI Pro exposes no quota percentage to this gateway, so the feed
 * serves OUR OWN request counter from the RET-808 run ledger instead of an
 * invented percentage. These tests pin the counting rules (today / 5h / week)
 * and the "never invent, never throw" behaviour.
 */

function writeLedger(dir: string, rows: Array<{ task: string; model: string; at: Date }>): string {
  const runsDir = join(dir, 'runs');
  mkdirSync(runsDir, { recursive: true });
  const lines = ['task_id,model,cls,difficulty,status'];
  for (const row of rows) {
    lines.push(`${row.task},${row.model},A,easy,pass`);
    const runFile = join(runsDir, `${row.task}__${row.model}.json`);
    writeFileSync(runFile, JSON.stringify({ task: row.task, model: row.model }));
    const stamp = row.at.getTime() / 1000;
    utimesSync(runFile, stamp, stamp);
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
    // week window: everything except nothing = 4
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
    expect(counter.note).toContain('unreadable');
  });

  it("the owner's calendar day key is the America/Santo_Domingo day", () => {
    // 03:00Z on the 30th is still the 29th in Santo Domingo (UTC-4).
    expect(ownerDayKey(new Date('2026-11-30T03:00:00.000Z'))).toBe('2026-11-29');
    expect(ownerDayKey(new Date('2026-11-29T20:00:00.000Z'))).toBe('2026-11-29');
  });
});
