/**
 * The claim ledger flushes on a debounce timer. A disk failure there must be
 * logged, not thrown from the timer, where it would become an uncaught
 * exception and restart the publisher.
 */

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
});

describe('debounced claim-ledger save', () => {
    it('survives an unwritable data directory', async () => {
        // A regular file where the data directory should be: mkdir and write both fail.
        const blocker = join(mkdtempSync(join(tmpdir(), 'claims-ledger-')), 'not-a-dir');
        writeFileSync(blocker, '');
        vi.stubEnv('DATA_DIR', blocker);
        vi.useFakeTimers();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        const tracker = await import('../claim-tracker.js');
        tracker.markGithubUserClaimed('424242');

        expect(() => vi.advanceTimersByTime(5_000)).not.toThrow();
        expect(warn.mock.calls.some((c) => String(c[0]).includes('Failed to persist claims'))).toBe(true);
        // A synchronous flush still reports the failure to its caller.
        expect(() => tracker.flushClaimState()).toThrow();
    });
});
