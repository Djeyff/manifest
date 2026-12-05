import { readFileSync } from 'fs';
import {
  ALIBABA_STALE_MS,
  AlibabaCreditsFileState,
  parseAlibabaCreditsFile,
} from '../zai-quota/alibaba-quota-monitor';
import { ALIBABA_CREDITS_FILE_DEFAULT } from '../zai-quota/zai-quota.service';

/**
 * RET-1008-A — the ONE Alibaba credits meter, read for the wallet cards.
 *
 * The gateway holds NO Alibaba credential. The control-room credits reader
 * (ret936) owns the console read and lands ONE JSON state file on the shared
 * PVC; the zai-quota mirror already serves that same file as the ALIBABA
 * label. This module reads the SAME file (same env override, same default,
 * same parser) at card-build time, because the card needs the meter's own
 * staleness verdict — a stale meter is a READING LOSS and the card must
 * serve NULL numbers, never the stale figures, never a zero. It is never a
 * second meter: one file, one parser, two consumers.
 */

/** The ONE meter file path (same env override + default as the mirror). */
export function alibabaCreditsFilePath(): string {
  const configured = process.env.MANIFEST_ALIBABA_CREDITS_FILE;
  // Mirror semantics: empty string disables the meter.
  if (configured === '') return '';
  return configured ?? ALIBABA_CREDITS_FILE_DEFAULT;
}

/** Serve-time error class when the meter itself cannot be read. */
export type AlibabaCreditsFileError =
  'credits_file_disabled' | 'credits_file_missing' | 'credits_file_invalid' | null;

export interface AlibabaCreditsReading {
  /** True when the meter yielded numbers younger than ALIBABA_STALE_MS. */
  fresh: boolean;
  /** The parsed meter state (null when the file is missing or unusable). */
  state: AlibabaCreditsFileState | null;
  /** Why the meter could not be read at all (null when it was read). */
  file_error: AlibabaCreditsFileError;
}

/**
 * Read the ONE meter file and judge freshness at serve time (the RET-936
 * rule: a state older than ALIBABA_STALE_MS is lost even when the file
 * itself says stale:false — covers the refresh job dying silently).
 */
export function readAlibabaCreditsReading(nowMs: number): AlibabaCreditsReading {
  const path = alibabaCreditsFilePath();
  if (path === '') return { fresh: false, state: null, file_error: 'credits_file_disabled' };
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return { fresh: false, state: null, file_error: 'credits_file_missing' };
  }
  const state = parseAlibabaCreditsFile(text);
  if (!state) return { fresh: false, state: null, file_error: 'credits_file_invalid' };
  const ageMs = nowMs - Date.parse(state.read_at);
  const fresh = !state.stale && Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= ALIBABA_STALE_MS;
  return { fresh, state, file_error: null };
}
