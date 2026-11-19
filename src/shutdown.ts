/**
 * Graceful shutdown on SIGTERM / SIGINT.
 *
 * Steps run in order and a failing step is logged without skipping the rest:
 * the claim ledger must still be flushed when, say, the Telegram client
 * refuses to stop. Asynchronous steps share one deadline, so a hung close
 * cannot outlast the orchestrator's grace period and end in a SIGKILL that
 * flushes nothing. A second signal during shutdown exits at once.
 */

import { log } from './logger.js';

export interface ShutdownStep {
    name: string;
    run: () => void | Promise<void>;
}

export interface ShutdownOptions {
    /** Total time for every step; Cloud Run and Docker allow 10 s by default. */
    deadlineMs?: number;
    exit?: (code: number) => void;
}

const DEFAULT_DEADLINE_MS = 8_000;

export function createShutdown(steps: readonly ShutdownStep[], opts: ShutdownOptions = {}): (signal: string) => Promise<void> {
    const deadlineMs = opts.deadlineMs ?? DEFAULT_DEADLINE_MS;
    const exit = opts.exit ?? ((code: number) => process.exit(code));
    let started = false;

    return async (signal: string): Promise<void> => {
        if (started) {
            log.warn('%s during shutdown, exiting now', signal);
            exit(1);
            return;
        }
        started = true;
        log.info('%s received, shutting down...', signal);

        const runAll = async (): Promise<void> => {
            for (const step of steps) {
                try {
                    await step.run();
                } catch (err) {
                    log.error('Shutdown step "%s" failed: %s', step.name, err);
                }
            }
        };

        let timer: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<'timeout'>((resolve) => {
            timer = setTimeout(() => resolve('timeout'), deadlineMs);
        });
        const outcome = await Promise.race([runAll().then(() => 'done' as const), deadline]);
        if (timer) clearTimeout(timer);

        if (outcome === 'timeout') {
            log.error('Shutdown did not finish within %dms, exiting anyway', deadlineMs);
            exit(1);
            return;
        }
        log.info('Shutdown complete');
        exit(0);
    };
}
