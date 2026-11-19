/**
 * The read-only HTTP API on a loopback port: health status, event filters and
 * the cap on live stream subscribers.
 */

import { request, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

import { EventStore } from '../event-store.js';
import { MAX_SSE_CLIENTS, startHealthServer, stopHealthServer } from '../health.js';

function listening(server: ReturnType<typeof startHealthServer>): Promise<number> {
    return new Promise((resolve) => {
        if (server.listening) resolve((server.address() as AddressInfo).port);
        else server.once('listening', () => resolve((server.address() as AddressInfo).port));
    });
}

function get(port: number, path: string): Promise<IncomingMessage> {
    return new Promise((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, path, method: 'GET' }, resolve);
        req.on('error', reject);
        req.end();
    });
}

async function body(res: IncomingMessage): Promise<string> {
    let text = '';
    for await (const chunk of res) text += String(chunk);
    return text;
}

afterEach(async () => {
    await stopHealthServer();
});

describe('HTTP API', () => {
    it('reports 503 while delivery is degraded', async () => {
        const port = await listening(startHealthServer({ startedAt: Date.now(), port: 0, getStats: () => ({ degraded: true }) }));
        const res = await get(port, '/health');
        expect(res.statusCode).toBe(503);
        expect(JSON.parse(await body(res))).toMatchObject({ status: 'degraded' });
    });

    it('rejects an unknown event kind', async () => {
        const port = await listening(startHealthServer({ startedAt: Date.now(), port: 0, store: new EventStore() }));
        const res = await get(port, '/events/recent?kind=nope');
        expect(res.statusCode).toBe(400);
        await body(res);
    });

    it('caps live stream subscribers and frees a slot when one leaves', async () => {
        const port = await listening(startHealthServer({ startedAt: Date.now(), port: 0, store: new EventStore() }));
        const streams: IncomingMessage[] = [];
        for (let i = 0; i < MAX_SSE_CLIENTS; i++) {
            const res = await get(port, '/events/stream');
            expect(res.statusCode).toBe(200);
            streams.push(res);
        }
        const refused = await get(port, '/events/stream');
        expect(refused.statusCode).toBe(503);
        expect(refused.headers['retry-after']).toBe('60');
        await body(refused);

        const closed = new Promise((resolve) => streams[0]!.once('close', resolve));
        streams[0]!.destroy();
        await closed;
        // The server notices the closed socket on its next turn.
        let admitted: IncomingMessage | undefined;
        for (let tries = 0; tries < 20 && !admitted; tries++) {
            const res = await get(port, '/events/stream');
            if (res.statusCode === 200) admitted = res;
            else await body(res);
        }
        expect(admitted?.statusCode).toBe(200);
        admitted?.destroy();
        for (const s of streams) s.destroy();
    });

    it('stops cleanly with streams still open', async () => {
        const port = await listening(startHealthServer({ startedAt: Date.now(), port: 0, store: new EventStore() }));
        const stream = await get(port, '/events/stream');
        expect(stream.statusCode).toBe(200);
        await expect(stopHealthServer()).resolves.toBeUndefined();
    });
});
