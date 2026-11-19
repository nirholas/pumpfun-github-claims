import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { DeliveryOutbox, type PendingChannelPost } from '../delivery-outbox.js';

function tempPath(): string {
    return join(mkdtempSync(join(tmpdir(), 'claims-outbox-')), 'outbox.json');
}

function input(n: number) {
    return {
        id: `github:${n}:mint${n}:tx${n}`, kind: 'github_first_claim' as const,
        caption: `claim ${n}`, imageUrl: null, mint: `mint${n}`, txSignature: `tx${n}`, githubUserId: String(n),
    };
}

class Rejected extends Error {}

describe('DeliveryOutbox', () => {
    it('persists, deduplicates, and acknowledges pending posts', () => {
        const path = tempPath();
        const first = new DeliveryOutbox(path);
        const post = input(123);
        first.enqueue(post);
        first.enqueue(post);
        expect(first.size).toBe(1);
        expect(first.hasPair('123', 'mint123')).toBe(true);

        const recovered = new DeliveryOutbox(path);
        expect(recovered.pending()).toHaveLength(1);
        recovered.noteAttempt(post.id);
        expect(recovered.pending()[0]?.attempts).toBe(1);
        recovered.acknowledge(post.id);
        expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual([]);
    });

    it('loads only well-formed persisted entries', () => {
        const path = tempPath();
        const good = { ...input(1), createdAt: 1, attempts: 2 };
        writeFileSync(path, JSON.stringify([
            good,
            { ...input(2), kind: 'not_a_kind' },
            { ...input(3), mint: 42 },
            { ...input(4), caption: '' },
            'garbage',
            null,
        ]));
        const outbox = new DeliveryOutbox(path);
        expect(outbox.pending()).toEqual([good]);
    });

    it('skips a send that is already in flight, so a replay never double-posts', async () => {
        const outbox = new DeliveryOutbox(null);
        const post = outbox.enqueue(input(1));
        let release!: (id: number) => void;
        const send = vi.fn(() => new Promise<number>((resolve) => { release = resolve; }));
        const live = outbox.attempt(post, send);
        await expect(outbox.attempt(post, send)).resolves.toBeNull();
        release(77);
        await expect(live).resolves.toBe(77);
        expect(send).toHaveBeenCalledTimes(1);
        expect(outbox.pending()[0]?.attempts).toBe(1);
    });

    it('does not send a post that was already acknowledged', async () => {
        const outbox = new DeliveryOutbox(null);
        const post = outbox.enqueue(input(1));
        outbox.acknowledge(post.id);
        const send = vi.fn(async () => 1);
        await expect(outbox.attempt(post, send)).resolves.toBeNull();
        expect(send).not.toHaveBeenCalled();
    });
});

describe('DeliveryOutbox.replay', () => {
    function outboxWith(n: number): DeliveryOutbox {
        const outbox = new DeliveryOutbox(null);
        for (let i = 1; i <= n; i++) outbox.enqueue(input(i));
        return outbox;
    }

    it('delivers every pending post in order and acknowledges each', async () => {
        const outbox = outboxWith(3);
        const sent: string[] = [];
        const delivered: Array<[string, number]> = [];
        const result = await outbox.replay({
            send: async (post) => { sent.push(post.id); return sent.length; },
            onDelivered: (post, messageId) => { delivered.push([post.id, messageId]); },
            isRejected: () => false,
        });
        expect(result).toEqual({ delivered: 3, dropped: 0, stopped: false });
        expect(sent).toEqual([input(1).id, input(2).id, input(3).id]);
        expect(delivered.map(([, id]) => id)).toEqual([1, 2, 3]);
        expect(outbox.size).toBe(0);
    });

    it('drops a post Telegram rejects for its content and keeps going', async () => {
        const outbox = outboxWith(3);
        const result = await outbox.replay({
            send: async (post: PendingChannelPost) => {
                if (post.id === input(1).id) throw new Rejected("Bad Request: can't parse entities");
                return 1;
            },
            onDelivered: () => {},
            isRejected: (err) => err instanceof Rejected,
        });
        expect(result).toEqual({ delivered: 2, dropped: 1, stopped: false });
        expect(outbox.size).toBe(0);
    });

    it('stops at a channel or transport failure and keeps the rest queued', async () => {
        const outbox = outboxWith(3);
        const send = vi.fn(async (post: PendingChannelPost) => {
            if (post.id === input(2).id) throw new Error('Forbidden: bot is not a member');
            return 1;
        });
        const result = await outbox.replay({ send, onDelivered: () => {}, isRejected: () => false });
        expect(result).toEqual({ delivered: 1, dropped: 0, stopped: true });
        expect(send).toHaveBeenCalledTimes(2);
        expect(outbox.pending().map((p) => p.id)).toEqual([input(2).id, input(3).id]);
    });

    it('ignores an overlapping replay', async () => {
        const outbox = outboxWith(1);
        let release!: (id: number) => void;
        const send = vi.fn(() => new Promise<number>((resolve) => { release = resolve; }));
        const opts = { send, onDelivered: () => {}, isRejected: () => false };
        const first = outbox.replay(opts);
        await expect(outbox.replay(opts)).resolves.toEqual({ delivered: 0, dropped: 0, stopped: false });
        release(1);
        await expect(first).resolves.toEqual({ delivered: 1, dropped: 0, stopped: false });
        expect(send).toHaveBeenCalledTimes(1);
    });
});
