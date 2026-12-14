import { existsSync, readFileSync, statSync } from 'fs';
import { join } from 'path';

/**
 * RET-811-A — Gemini counter (our own usage, NOT a provider percentage).
 *
 * Google's AI Pro plan does not expose a quota percentage to this gateway,
 * so the feed NEVER invents one. Instead the GEMINI wallet row serves OUR
 * counter: how many Gemini requests the RET-808 run ledger recorded today,
 * in the last 5 hours and in the last 7 days.
 *
 * Truth source: the RET-808 Gemini run ledger
 * (`/opt/data/shared/state/ret808/runs_gemini/ledger.csv`) plus the per-run
 * JSON files it was derived from — those carry the timestamp of each run.
 *
 * Never throws: an unreadable ledger is a state, not an error.
 */

export const GEMINI_LEDGER_DIR_DEFAULT = '/opt/data/shared/state/ret808/runs_gemini';
export const GEMINI_LEDGER_FILE_DEFAULT = join(GEMINI_LEDGER_DIR_DEFAULT, 'ledger.csv');

/** The owner's zone (AST, UTC-4) — "today" is the owner's calendar day. */
export const OWNER_TIMEZONE = 'America/Santo_Domingo';

export interface GeminiCounter {
  /** Requests recorded on the owner's current calendar day. */
  today: number;
  /** Requests recorded in the last 5 hours. */
  five_h: number;
  /** Requests recorded in the last 7 days. */
  week: number;
  /** ISO stamp of the newest run counted. */
  last_run_at: string | null;
  /** Rows the ledger carries (the denominator we scanned). */
  runs_scanned: number;
  /** True when the ledger could not be read (the counter is then null). */
  available: boolean;
  /** Human note for the feed (null when the ledger read cleanly). */
  note: string | null;
}

export function geminiLedgerDir(): string {
  return process.env.MANIFEST_GEMINI_LEDGER_DIR ?? GEMINI_LEDGER_DIR_DEFAULT;
}

export function geminiLedgerPath(): string {
  return process.env.MANIFEST_GEMINI_LEDGER_FILE ?? join(geminiLedgerDir(), 'ledger.csv');
}

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** Minimal CSV split — the ledger has no quoted fields. */
function splitCsv(line: string): string[] {
  return line.split(',').map((cell) => cell.trim());
}

/** The owner's calendar day key (YYYY-MM-DD) for an instant. */
export function ownerDayKey(at: Date, timeZone = OWNER_TIMEZONE): string {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return formatter.format(at);
}

/**
 * The timestamp of one ledger row.
 *
 * The ledger CSV carries no timestamp column, so each row is stamped by its
 * per-run JSON file (`runs/<task>__<model>.json`): a timestamp field inside
 * that file when it has one, else the file's own mtime.
 *
 * A row with NO resolvable run timestamp has NO time at all — it is never
 * counted in today / 5h / week (it stays in `runs_scanned` only). The
 * ledger's own mtime is NEVER used as a row's time: that would stamp a
 * file-less row with "now" and inflate the counter.
 */
function rowTimestamp(runsDir: string, taskId: string, model: string): number | null {
  if (!taskId || !model) return null;
  const candidate = join(runsDir, `${taskId}__${model}.json`);
  try {
    if (!existsSync(candidate)) return null;
    const raw = readFileSync(candidate, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    for (const key of ['timestamp', 'at', 'finished_at', 'completed_at', 'started_at']) {
      const value = parsed[key];
      if (typeof value === 'string' && value.trim() !== '') {
        const ms = Date.parse(value);
        if (Number.isFinite(ms)) return ms;
      }
      if (typeof value === 'number' && Number.isFinite(value)) {
        // Epoch seconds (the governor's own convention) or milliseconds.
        return value > 1e11 ? value : value * 1000;
      }
    }
    return statSync(candidate).mtimeMs;
  } catch {
    return null;
  }
}

/** Read the Gemini / Antigravity counter (prefers live antigravity-usage.json, falls back to RET-808 ledger.csv). Never throws. */
export function readGeminiCounter(
  nowMs: number = Date.now(),
  ledgerPath: string = geminiLedgerPath(),
  timeZone: string = OWNER_TIMEZONE,
): GeminiCounter {
  const empty: GeminiCounter = {
    today: 0,
    five_h: 0,
    week: 0,
    last_run_at: null,
    runs_scanned: 0,
    available: false,
    note: null,
  };
  // Prefer live Antigravity usage JSON in the same directory when present & valid.
  const agyJsonPath = join(ledgerPath.replace(/\/[^/]+$/, ''), 'antigravity-usage.json');
  if (existsSync(agyJsonPath)) {
    try {
      const parsed = JSON.parse(readFileSync(agyJsonPath, 'utf8')) as Record<string, unknown>;
      const today = typeof parsed.today === 'number' ? parsed.today : null;
      const fiveH = typeof parsed.five_h === 'number' ? parsed.five_h : null;
      const week = typeof parsed.week === 'number' ? parsed.week : null;
      if (today !== null && fiveH !== null && week !== null) {
        return {
          today,
          five_h: fiveH,
          week,
          last_run_at: typeof parsed.last_run_at === 'string' ? parsed.last_run_at : null,
          runs_scanned: typeof parsed.runs_scanned === 'number' ? parsed.runs_scanned : week,
          available: true,
          note: 'Live Antigravity / Gemini turn counter (Google exposes no % quota API)',
        };
      }
    } catch {
      // Fall through to legacy ledger.csv.
    }
  }
  let raw: string;
  try {
    raw = readFileSync(ledgerPath, 'utf8');
  } catch {
    // The PUBLIC keyless feed never carries a server path or an errno —
    // only a generic state. The path stays in the server logs.
    return { ...empty, note: 'Gemini run ledger not mounted' };
  }
  const lines = raw.split('\n').filter((line) => line.trim() !== '');
  if (lines.length < 2) {
    return { ...empty, note: 'Gemini run ledger carries no rows' };
  }
  const header = splitCsv(lines[0]);
  const taskIdx = header.indexOf('task_id');
  const modelIdx = header.indexOf('model');
  const runsDir = join(ledgerPath, '..', 'runs');

  const now = new Date(nowMs);
  const todayKey = ownerDayKey(now, timeZone);
  let today = 0;
  let fiveH = 0;
  let week = 0;
  let scanned = 0;
  let withoutTimestamp = 0;
  let lastRunMs: number | null = null;
  for (const line of lines.slice(1)) {
    const cells = splitCsv(line);
    const taskId = taskIdx >= 0 ? (cells[taskIdx] ?? '') : '';
    const model = modelIdx >= 0 ? (cells[modelIdx] ?? '') : '';
    scanned += 1;
    const atMs = rowTimestamp(runsDir, taskId, model);
    // A row with no resolvable run timestamp has no time: it is scanned but
    // NEVER counted (the ledger's own mtime is not the row's time).
    if (atMs === null) {
      withoutTimestamp += 1;
      continue;
    }
    if (atMs > nowMs) continue; // a clock-skewed future stamp never counts
    if (lastRunMs === null || atMs > lastRunMs) lastRunMs = atMs;
    if (ownerDayKey(new Date(atMs), timeZone) === todayKey) today += 1;
    if (nowMs - atMs <= FIVE_HOURS_MS) fiveH += 1;
    if (nowMs - atMs <= WEEK_MS) week += 1;
  }
  return {
    today,
    five_h: fiveH,
    week,
    last_run_at: lastRunMs === null ? null : new Date(lastRunMs).toISOString(),
    runs_scanned: scanned,
    available: true,
    note: withoutTimestamp > 0 ? `${withoutTimestamp} ledger rows without a run timestamp` : null,
  };
}
