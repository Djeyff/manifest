import {
  DEFAULT_STREAM_WARMUP_MS,
  parseStreamWarmupMs,
  peekStream,
  throwIfCallerDisconnected,
  type WarmupFailure,
} from '../stream-warmup';

function makeStream(chunks: Uint8Array[], delayMs = 0): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      if (i < chunks.length) {
        controller.enqueue(chunks[i++]);
      } else {
        controller.close();
      }
    },
  });
}

function emptyStream(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close();
    },
  });
}

function hangingStream(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    pull() {
      // Return a promise that resolves when the stream is cancelled,
      // preventing the process from hanging after the test.
      return new Promise<void>((resolve) => {
        const check = setInterval(() => {
          // Pull is no longer called once the reader is cancelled/released
          clearInterval(check);
          resolve();
        }, 50);
      });
    },
  });
}

function errorStream(message: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.error(new Error(message));
    },
  });
}

async function collectStream(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let result = '';
  let done = false;
  while (!done) {
    const read = await reader.read();
    done = read.done;
    if (read.value) result += decoder.decode(read.value, { stream: !done });
  }
  return result;
}

describe('peekStream', () => {
  describe('timeout config', () => {
    it('defaults to 15000 ms when env var is unset', () => {
      expect(parseStreamWarmupMs(undefined)).toBe(DEFAULT_STREAM_WARMUP_MS);
    });

    it('uses the configured value when env var is a positive integer', () => {
      expect(parseStreamWarmupMs('45000')).toBe(45_000);
    });

    it('falls back to 15000 ms when env var is non-numeric', () => {
      expect(parseStreamWarmupMs('abc')).toBe(DEFAULT_STREAM_WARMUP_MS);
    });

    it.each(['45000abc', '45000.5', '45_000', ' 45000'])(
      'falls back to 15000 ms when env var is not digits-only: %s',
      (rawValue) => {
        expect(parseStreamWarmupMs(rawValue)).toBe(DEFAULT_STREAM_WARMUP_MS);
      },
    );

    it('falls back to 15000 ms when env var is negative', () => {
      expect(parseStreamWarmupMs('-1')).toBe(DEFAULT_STREAM_WARMUP_MS);
    });

    it('falls back to 15000 ms when env var is zero', () => {
      expect(parseStreamWarmupMs('0')).toBe(DEFAULT_STREAM_WARMUP_MS);
    });
  });

  it('returns success and preserves data for a healthy stream', async () => {
    const data = new TextEncoder().encode('data: {"content":"hello"}\n\n');
    const stream = makeStream([data, new TextEncoder().encode('data: [DONE]\n\n')]);

    const result = await peekStream(stream, 5000);

    expect(result.ok).toBe(true);
    if (result.ok) {
      const text = await collectStream(result.stream);
      expect(text).toContain('hello');
      expect(text).toContain('[DONE]');
    }
  });

  it('returns failure for an empty stream', async () => {
    const result = await peekStream(emptyStream(), 5000);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('empty');
    }
  });

  it('returns failure when stream times out', async () => {
    const result = await peekStream(hangingStream(), 100);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('timeout');
    }
  });

  it('returns failure when stream errors immediately', async () => {
    const result = await peekStream(errorStream('provider died'), 5000);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('error');
      expect(result.message).toContain('provider died');
    }
  });

  // RET-1452. A caller disconnect tears the provider stream down from under the
  // peek, which is indistinguishable from a dead upstream by the read failure
  // alone. peekStream hands the original error back on the failure so a call site
  // holding the inbound abort signal can rethrow it — and only rethrow it when
  // that signal is aborted, so the request reads as a cancellation instead of the
  // warm-up provider fault it looks like.
  describe('caller disconnect evidence', () => {
    const NOT_THROWN = Symbol('not thrown');
    /** Runs a guard so the test can assert the thrown value's identity. */
    const captureThrow = (run: () => void): unknown => {
      try {
        run();
        return NOT_THROWN;
      } catch (err) {
        return err;
      }
    };

    it('hands the original read error back on an error failure', async () => {
      const dropped = new Error('socket closed mid-stream');
      const result = await peekStream(
        new ReadableStream<Uint8Array>({
          pull() {
            throw dropped;
          },
        }),
        5000,
      );

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe('error');
        expect(result.message).toContain('socket closed mid-stream');
        // Identity, not a copy: the call site rethrows this exact error, so the
        // controller sees the same error the provider stream rejected with.
        expect(result.error).toBe(dropped);
      }
    });

    it('rethrows the carried error when the inbound signal is aborted', () => {
      const disconnect = new Error('The operation was aborted.');
      disconnect.name = 'AbortError';
      const controller = new AbortController();
      controller.abort(disconnect);
      const failure: WarmupFailure = {
        ok: false,
        reason: 'error',
        message: disconnect.message,
        error: disconnect,
      };

      expect(captureThrow(() => throwIfCallerDisconnected(failure, controller.signal))).toBe(
        disconnect,
      );
    });

    it.each([
      ['an unaborted signal', () => new AbortController().signal],
      ['no signal at all', () => undefined],
    ])('keeps a genuine upstream drop as a warm-up failure with %s', (_label, makeSignal) => {
      const dropped = new Error('provider died');
      const failure: WarmupFailure = {
        ok: false,
        reason: 'error',
        message: dropped.message,
        error: dropped,
      };

      expect(captureThrow(() => throwIfCallerDisconnected(failure, makeSignal()))).toBe(NOT_THROWN);
    });

    it('gives a timeout no underlying error, so an aborted caller keeps the fallback path', async () => {
      const timedOut = await peekStream(hangingStream(), 100);

      expect(timedOut.ok).toBe(false);
      if (!timedOut.ok) {
        expect(timedOut.reason).toBe('timeout');
        // A stall has no error to attribute to the caller, so the guard must not
        // fire on it and the existing warm-up failure behavior stands.
        expect(timedOut.error).toBeUndefined();
        const controller = new AbortController();
        controller.abort();
        expect(captureThrow(() => throwIfCallerDisconnected(timedOut, controller.signal))).toBe(
          NOT_THROWN,
        );
      }
    });

    it('propagates a real disconnect through the peek and the guard together', async () => {
      const controller = new AbortController();
      const abortError = new Error('The operation was aborted.');
      abortError.name = 'AbortError';
      const disconnected = new ReadableStream<Uint8Array>({
        pull() {
          controller.abort(abortError);
          throw abortError;
        },
      });

      const result = await peekStream(disconnected, 5000);

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(captureThrow(() => throwIfCallerDisconnected(result, controller.signal))).toBe(
          abortError,
        );
      }
    });

    it('serves the peeked stream unchanged when nothing fails', async () => {
      const data = new TextEncoder().encode('data: hello');
      const result = await peekStream(makeStream([data]), 5000);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(await collectStream(result.stream)).toContain('hello');
      }
    });
  });

  it('replays buffered chunk before remaining data', async () => {
    const chunk1 = new TextEncoder().encode('chunk1');
    const chunk2 = new TextEncoder().encode('chunk2');
    const chunk3 = new TextEncoder().encode('chunk3');
    const stream = makeStream([chunk1, chunk2, chunk3]);

    const result = await peekStream(stream, 5000);

    expect(result.ok).toBe(true);
    if (result.ok) {
      const text = await collectStream(result.stream);
      expect(text).toBe('chunk1chunk2chunk3');
    }
  });

  it('works with a single-chunk stream', async () => {
    const data = new TextEncoder().encode('only-chunk');
    const stream = makeStream([data]);

    const result = await peekStream(stream, 5000);

    expect(result.ok).toBe(true);
    if (result.ok) {
      const text = await collectStream(result.stream);
      expect(text).toBe('only-chunk');
    }
  });

  it('cancels the source reader when the returned stream is cancelled', async () => {
    const data = new TextEncoder().encode('chunk');
    const source = makeStream([data]);

    const result = await peekStream(source, 5000);

    expect(result.ok).toBe(true);
    if (result.ok) {
      await expect(result.stream.cancel()).resolves.toBeUndefined();
    }
  });

  it('propagates mid-stream errors after warmup succeeds', async () => {
    let pullCount = 0;
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        pullCount++;
        if (pullCount === 1) {
          controller.enqueue(new TextEncoder().encode('first'));
        } else {
          controller.error(new Error('upstream died mid-stream'));
        }
      },
    });

    const result = await peekStream(source, 5000);
    expect(result.ok).toBe(true);

    if (result.ok) {
      const reader = result.stream.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toBe('first');

      await expect(reader.read()).rejects.toThrow('upstream died mid-stream');
    }
  });

  it('peeks an already-peeked stream without waiting for new data', async () => {
    // The healed Autofix retry is warmed up once, then proxyRequest warms up
    // the returned stream again: the buffered first chunk must satisfy it.
    const enc = new TextEncoder();
    const first = await peekStream(makeStream([enc.encode('a'), enc.encode('b')], 500), 1_000);
    if (!first.ok) throw new Error('first peek failed');

    const second = await peekStream(first.stream, 10);

    expect(second.ok).toBe(true);
    if (second.ok) expect(await collectStream(second.stream)).toBe('ab');
  });
});
