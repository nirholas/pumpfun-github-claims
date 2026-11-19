import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { PostKind } from './channel-policy.js';
import { log } from './logger.js';

export interface PendingChannelPost {
    id: string;
    kind: PostKind;
    caption: string;
    imageUrl: string | null;
    mint: string;
    txSignature: string;
    githubUserId?: string;
    createdAt: number;
    attempts: number;
}

const DEFAULT_PATH = join(process.env.DATA_DIR || join(process.cwd(), 'data'), 'delivery-outbox.json');

const POST_KINDS: ReadonlySet<string> = new Set<PostKind>([
    'github_first_claim', 'creator_claim', 'graduation', 'launch', 'whale', 'fee_distribution', 'follow_up',
]);

/** A persisted entry with every field a replay needs, or null. */
function parsePendingPost(item: unknown): PendingChannelPost | null {
    if (!item || typeof item !== 'object') return null;
    const p = item as Record<string, unknown>;
    const str = (v: unknown): v is string => typeof v === 'string';
    if (!str(p.id) || !p.id || !str(p.caption) || !p.caption || !str(p.kind) || !POST_KINDS.has(p.kind)) return null;
    if (!str(p.mint) || !str(p.txSignature)) return null;
    if (p.imageUrl !== null && !str(p.imageUrl)) return null;
    if (p.githubUserId !== undefined && !str(p.githubUserId)) return null;
    return {
        id: p.id,
        kind: p.kind as PostKind,
        caption: p.caption,
        imageUrl: p.imageUrl,
        mint: p.mint,
        txSignature: p.txSignature,
        ...(p.githubUserId !== undefined ? { githubUserId: p.githubUserId } : {}),
        createdAt: typeof p.createdAt === 'number' ? p.createdAt : Date.now(),
        attempts: typeof p.attempts === 'number' ? p.attempts : 0,
    };
}

export interface ReplayOptions {
    /** Send one post to the channel; resolves with the Telegram message id. */
    send: (post: PendingChannelPost) => Promise<number>;
    /** Bookkeeping after Telegram accepted a post. The outbox acknowledges it afterwards. */
    onDelivered: (post: PendingChannelPost, messageId: number) => void;
    /**
     * True when Telegram refused the post for its own content (unparseable
     * HTML, a link it rejects, too long). Such a post can never be delivered
     * as written, so it is dropped rather than left blocking the queue.
     */
    isRejected: (err: unknown) => boolean;
}

export interface ReplayResult {
    delivered: number;
    dropped: number;
    /** True when a channel or transport failure stopped the replay early. */
    stopped: boolean;
}

/** Durable, unique queue for posts that have not yet been acknowledged by Telegram. */
export class DeliveryOutbox {
    private posts = new Map<string, PendingChannelPost>();
    /** Posts with a send in progress, so a replay never races the live send of the same post. */
    private inFlight = new Set<string>();
    private replaying = false;

    constructor(private readonly path: string | null = DEFAULT_PATH) {
        this.load();
    }

    /**
     * Send a pending post unless another attempt at it is already running or
     * it has been acknowledged. Resolves with the message id, or null when the
     * send was skipped. Rejects with the send's own error.
     */
    async attempt(post: PendingChannelPost, send: (post: PendingChannelPost) => Promise<number>): Promise<number | null> {
        if (this.inFlight.has(post.id) || !this.posts.has(post.id)) return null;
        this.inFlight.add(post.id);
        try {
            this.noteAttempt(post.id);
            return await send(post);
        } finally {
            this.inFlight.delete(post.id);
        }
    }

    /**
     * Deliver every pending post, oldest first. A failure about the channel or
     * the transport stops the run, since every later post would fail the same
     * way; a post Telegram rejects for its content is dropped and the run goes
     * on. Overlapping calls return immediately.
     */
    async replay(opts: ReplayOptions): Promise<ReplayResult> {
        const result: ReplayResult = { delivered: 0, dropped: 0, stopped: false };
        if (this.replaying) return result;
        this.replaying = true;
        try {
            for (const post of this.pending()) {
                let messageId: number | null;
                try {
                    messageId = await this.attempt(post, opts.send);
                } catch (err) {
                    if (opts.isRejected(err)) {
                        log.error('Delivery outbox dropped %s after %d attempt(s): Telegram rejected its content (%s)',
                            post.id, post.attempts, err instanceof Error ? err.message : String(err));
                        this.acknowledge(post.id);
                        result.dropped++;
                        continue;
                    }
                    log.warn('Delivery outbox replay paused at %s: %s', post.id, err instanceof Error ? err.message : String(err));
                    result.stopped = true;
                    break;
                }
                if (messageId === null) continue;
                opts.onDelivered(post, messageId);
                this.acknowledge(post.id);
                result.delivered++;
            }
        } finally {
            this.replaying = false;
        }
        return result;
    }

    enqueue(input: Omit<PendingChannelPost, 'createdAt' | 'attempts'>): PendingChannelPost {
        const existing = this.posts.get(input.id);
        if (existing) return existing;
        const post = { ...input, createdAt: Date.now(), attempts: 0 };
        this.posts.set(post.id, post);
        this.save();
        return post;
    }

    noteAttempt(id: string): void {
        const post = this.posts.get(id);
        if (!post) return;
        post.attempts++;
        this.save();
    }

    acknowledge(id: string): void {
        if (!this.posts.delete(id)) return;
        this.save();
    }

    hasPair(githubUserId: string, mint: string): boolean {
        return [...this.posts.values()].some((post) =>
            post.githubUserId === githubUserId && post.mint === mint,
        );
    }

    pending(): PendingChannelPost[] {
        return [...this.posts.values()].sort((a, b) => a.createdAt - b.createdAt);
    }

    get size(): number {
        return this.posts.size;
    }

    private load(): void {
        if (!this.path || !existsSync(this.path)) return;
        try {
            const parsed: unknown = JSON.parse(readFileSync(this.path, 'utf8'));
            if (!Array.isArray(parsed)) return;
            let skipped = 0;
            for (const item of parsed) {
                const post = parsePendingPost(item);
                if (post) this.posts.set(post.id, post);
                else skipped++;
            }
            if (skipped) log.warn('Delivery outbox: ignored %d malformed entr%s', skipped, skipped === 1 ? 'y' : 'ies');
            if (this.posts.size) log.info('Delivery outbox: loaded %d pending post(s)', this.posts.size);
        } catch (err) {
            log.warn('Delivery outbox load failed: %s', err);
        }
    }

    private save(): void {
        if (!this.path) return;
        try {
            mkdirSync(dirname(this.path), { recursive: true });
            const temporary = `${this.path}.${process.pid}.tmp`;
            writeFileSync(temporary, JSON.stringify(this.pending()), { encoding: 'utf8', mode: 0o600 });
            renameSync(temporary, this.path);
        } catch (err) {
            log.warn('Delivery outbox persistence failed: %s', err);
            throw err;
        }
    }
}
