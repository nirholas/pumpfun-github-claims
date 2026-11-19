import { describe, expect, it } from 'vitest';

import { TtlCache } from '../ttl-cache.js';

describe('TtlCache', () => {
    it('returns a value until it expires, and distinguishes a cached null from a miss', () => {
        let now = 1_000;
        const cache = new TtlCache<string | null>(10, () => now);
        cache.set('a', 'A', 100);
        cache.set('gone', null, 100);
        expect(cache.get('a')).toBe('A');
        expect(cache.get('gone')).toBeNull();
        expect(cache.get('missing')).toBeUndefined();
        now += 101;
        expect(cache.get('a')).toBeUndefined();
        expect(cache.size).toBe(1);
    });

    it('never grows past its cap, even when nothing has expired', () => {
        const cache = new TtlCache<number>(3, () => 0);
        for (let i = 0; i < 1_000; i++) cache.set(`k${i}`, i, 60_000);
        expect(cache.size).toBe(3);
        expect(cache.get('k999')).toBe(999);
        expect(cache.get('k0')).toBeUndefined();
    });

    it('evicts expired entries before live ones', () => {
        let now = 0;
        const cache = new TtlCache<string>(2, () => now);
        cache.set('live', 'L', 1_000);
        cache.set('short', 'S', 10);
        now = 20;
        cache.set('new', 'N', 1_000);
        expect(cache.get('live')).toBe('L');
        expect(cache.get('new')).toBe('N');
        expect(cache.get('short')).toBeUndefined();
    });

    it('treats re-setting a key as the newest insertion', () => {
        const cache = new TtlCache<number>(2, () => 0);
        cache.set('a', 1, 1_000);
        cache.set('b', 2, 1_000);
        cache.set('a', 3, 1_000);
        cache.set('c', 4, 1_000);
        expect(cache.get('a')).toBe(3);
        expect(cache.get('b')).toBeUndefined();
    });
});
