/**
 * A small in-memory cache with per-entry expiry and a hard size cap.
 *
 * The enrichment clients each carried a copy of the same map-plus-TTL helper,
 * and each copy only evicted expired entries when it grew past its limit, so
 * a burst of distinct keys inside one TTL grew the map without bound. Here a
 * full cache drops expired entries first and then the oldest insertions.
 */
export class TtlCache<T> {
    private readonly entries = new Map<string, { value: T; expiresAt: number }>();

    constructor(
        private readonly maxEntries: number,
        private readonly now: () => number = Date.now,
    ) {}

    /** The cached value, or undefined when absent or expired. A cached null is returned as null. */
    get(key: string): T | undefined {
        const entry = this.entries.get(key);
        if (!entry) return undefined;
        if (this.now() > entry.expiresAt) {
            this.entries.delete(key);
            return undefined;
        }
        return entry.value;
    }

    set(key: string, value: T, ttlMs: number): void {
        this.entries.delete(key);
        this.entries.set(key, { value, expiresAt: this.now() + ttlMs });
        if (this.entries.size <= this.maxEntries) return;
        const now = this.now();
        for (const [k, entry] of this.entries) {
            if (now > entry.expiresAt) this.entries.delete(k);
        }
        // Maps iterate in insertion order, so the first keys are the oldest.
        for (const k of this.entries.keys()) {
            if (this.entries.size <= this.maxEntries) break;
            this.entries.delete(k);
        }
    }

    get size(): number {
        return this.entries.size;
    }
}
