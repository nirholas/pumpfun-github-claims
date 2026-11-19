import { afterEach, describe, expect, it, vi } from 'vitest';

import { fetchTokenInfo, isGitHubUrl } from '../pump-client.js';

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('isGitHubUrl', () => {
    it.each(['https://github.com/dev/repo', 'http://www.github.com/dev'])('accepts %s', (url) => {
        expect(isGitHubUrl(url)).toBe(true);
    });

    it.each([
        'https://evil.example/github.com/dev',
        'https://github.com.evil.example/dev',
        'https://evil.example/?ref=github.com',
        'javascript://github.com/%0aalert(1)',
        'github.com/dev',
        '',
    ])('rejects %s', (url) => {
        expect(isGitHubUrl(url)).toBe(false);
    });
});

describe('token GitHub links', () => {
    function pumpCoin(website: string) {
        return {
            ok: true,
            json: () => Promise.resolve({ mint: 'Mint1', name: 'Coin', symbol: 'C', description: '', website }),
        };
    }

    it('counts a website on github.com as the coin repository', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(pumpCoin('https://github.com/dev/repo')));
        const info = await fetchTokenInfo('MintGithubWebsite1');
        expect(info?.githubUrls).toEqual(['https://github.com/dev/repo']);
    });

    it('does not count a website that merely mentions github.com', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(pumpCoin('https://evil.example/github.com/dev')));
        const info = await fetchTokenInfo('MintLookalikeWebsite1');
        expect(info?.githubUrls).toEqual([]);
    });
});

describe('DexScreener fallback links', () => {
    it('reads string links and ignores malformed ones', async () => {
        vi.stubGlobal('fetch', vi.fn(async (url: string) => {
            if (url.includes('pump.fun')) return { ok: false, status: 404 };
            return {
                ok: true,
                json: () => Promise.resolve({ pairs: [{ baseToken: { name: 'Coin', symbol: 'C' }, info: {
                    websites: [{ url: 42 }],
                    socials: [{ type: 'twitter', url: 'https://x.com/coin' }, { type: 'telegram' }],
                } }] }),
            };
        }));
        const info = await fetchTokenInfo('MintDexFallback1');
        expect(info?.twitter).toBe('https://x.com/coin');
        expect(info?.website).toBeUndefined();
        expect(info?.telegram).toBeUndefined();
    });
});
