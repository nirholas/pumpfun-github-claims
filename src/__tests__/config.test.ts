/**
 * Startup configuration is validated once, with errors that name the variable
 * and never echo a credential-bearing URL back into the logs.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadConfig } from '../config.js';

const BASE = {
    TELEGRAM_BOT_TOKEN: '1:x',
    CHANNEL_ID: '-1001',
    SOLANA_RPC_URL: 'https://example.invalid',
};

const VARIABLES = [
    'CHANNEL_ID', 'SOLANA_RPC_URL', 'SOLANA_RPC_URLS', 'POLL_INTERVAL_SECONDS', 'LOG_LEVEL',
    'WHALE_THRESHOLD_SOL', 'PERFORMANCE_COLLAPSE_PCT', 'PERFORMANCE_WINDOW_HOURS',
    'ADMIN_USER_IDS', 'WEBHOOK_URLS', 'FEED_PROFILE',
];

let saved: NodeJS.ProcessEnv;

beforeEach(() => {
    saved = { ...process.env };
    for (const k of VARIABLES) delete process.env[k];
    Object.assign(process.env, BASE);
});

afterEach(() => {
    process.env = saved;
    vi.restoreAllMocks();
});

describe('loadConfig validation', () => {
    it('applies defaults when optional numbers are unset', () => {
        const config = loadConfig();
        expect(config.pollIntervalSeconds).toBe(30);
        expect(config.whaleThresholdSol).toBe(10);
        expect(config.performance.collapsePct).toBe(80);
        expect(config.performance.windowHours).toBe(24);
        expect(config.logLevel).toBe('info');
    });

    it.each([
        ['POLL_INTERVAL_SECONDS', 'abc'],
        ['POLL_INTERVAL_SECONDS', '0'],
        ['POLL_INTERVAL_SECONDS', '2.5'],
        ['WHALE_THRESHOLD_SOL', '-1'],
        ['PERFORMANCE_WINDOW_HOURS', 'NaN'],
        ['PERFORMANCE_COLLAPSE_PCT', '150'],
    ])('refuses %s=%s instead of running with NaN or nonsense', (name, value) => {
        process.env[name] = value;
        expect(() => loadConfig()).toThrow(name);
    });

    it('accepts LOG_LEVEL in any case and refuses unknown levels', () => {
        process.env.LOG_LEVEL = 'DEBUG';
        expect(loadConfig().logLevel).toBe('debug');
        process.env.LOG_LEVEL = 'verbose';
        expect(() => loadConfig()).toThrow('LOG_LEVEL');
    });

    it('accepts @channel names and numeric chat IDs only', () => {
        process.env.CHANNEL_ID = ' @pumpfunclaims ';
        expect(loadConfig().channelId).toBe('@pumpfunclaims');
        process.env.CHANNEL_ID = 'https://t.me/pumpfunclaims';
        expect(() => loadConfig()).toThrow('CHANNEL_ID');
    });

    it('rejects a non-http RPC URL without echoing it', () => {
        process.env.SOLANA_RPC_URL = 'mainnet.helius-rpc.com/?api-key=secret-key';
        expect(() => loadConfig()).toThrow(/^SOLANA_RPC_URL is not a valid http\(s\) URL\.$/);
        try { loadConfig(); } catch (err) { expect(String(err)).not.toContain('secret-key'); }
    });

    it('rejects a malformed fallback RPC URL by position, not by value', () => {
        process.env.SOLANA_RPC_URLS = 'https://ok.example, wss://wrong-scheme.example/?api-key=secret-key';
        expect(() => loadConfig()).toThrow('SOLANA_RPC_URLS entry 2');
        try { loadConfig(); } catch (err) { expect(String(err)).not.toContain('secret-key'); }
    });

    it('keeps only http(s) webhooks and logs the ignored entry by position', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        process.env.WEBHOOK_URLS = 'https://a.example/hook,file:///etc/passwd,ftp://user:secret@b.example/';
        expect(loadConfig().webhookUrls).toEqual(['https://a.example/hook']);
        const logged = warn.mock.calls.map((c) => String(c[0])).join('\n');
        expect(logged).toContain('WEBHOOK_URLS entry 2');
        expect(logged).toContain('WEBHOOK_URLS entry 3');
        expect(logged).not.toContain('secret');
    });
});
