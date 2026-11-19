import { afterEach, describe, expect, it, vi } from 'vitest';

import { createShutdown } from '../shutdown.js';

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

function quiet(): void {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
}

describe('createShutdown', () => {
    it('runs every step in order, awaiting async ones, then exits 0', async () => {
        quiet();
        const order: string[] = [];
        const exit = vi.fn();
        const shutdown = createShutdown([
            { name: 'a', run: () => { order.push('a'); } },
            { name: 'b', run: async () => { await Promise.resolve(); order.push('b'); } },
            { name: 'c', run: () => { order.push('c'); } },
        ], { exit });
        await shutdown('SIGTERM');
        expect(order).toEqual(['a', 'b', 'c']);
        expect(exit).toHaveBeenCalledWith(0);
    });

    it('keeps going after a failing step so state is still flushed', async () => {
        quiet();
        const flushed = vi.fn();
        const exit = vi.fn();
        const shutdown = createShutdown([
            { name: 'telegram', run: async () => { throw new Error('stop failed'); } },
            { name: 'claim ledger', run: flushed },
        ], { exit });
        await shutdown('SIGTERM');
        expect(flushed).toHaveBeenCalled();
        expect(exit).toHaveBeenCalledWith(0);
    });

    it('exits 1 when a step hangs past the deadline', async () => {
        quiet();
        vi.useFakeTimers();
        const exit = vi.fn();
        const shutdown = createShutdown([
            { name: 'hung', run: () => new Promise<void>(() => {}) },
        ], { exit, deadlineMs: 1_000 });
        const done = shutdown('SIGTERM');
        await vi.advanceTimersByTimeAsync(1_000);
        await done;
        expect(exit).toHaveBeenCalledWith(1);
    });

    it('exits immediately on a second signal', async () => {
        quiet();
        const exit = vi.fn();
        let release!: () => void;
        const shutdown = createShutdown([
            { name: 'slow', run: () => new Promise<void>((resolve) => { release = resolve; }) },
        ], { exit });
        const first = shutdown('SIGTERM');
        await shutdown('SIGINT');
        expect(exit).toHaveBeenCalledWith(1);
        release();
        await first;
    });
});
