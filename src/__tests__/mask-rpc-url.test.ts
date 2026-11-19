/**
 * Endpoint URLs carry credentials in two different places, and /stats served
 * one of them raw until 2026-09-11. Every provider shape we actually use is
 * pinned here.
 */

import { describe, it, expect, vi } from 'vitest';

import { maskRpcUrl, RpcFallback } from '../rpc-fallback.js';

describe('maskRpcUrl', () => {
	it('drops a key held in the query string (Helius)', () => {
		const masked = maskRpcUrl('https://mainnet.helius-rpc.com/?api-key=af3ab8dc-600c-45e2-881a-fea9bb3f6b68');
		expect(masked).toBe('mainnet.helius-rpc.com');
		expect(masked).not.toContain('api-key');
	});

	it('drops a key held in the path (Phantom)', () => {
		const masked = maskRpcUrl('https://solana-mainnet.phantom.app/YBPpkkN4g91xDiAnTE9r0RcMkjg0sKUIWvAfoFVJ');
		expect(masked).toBe('solana-mainnet.phantom.app');
		expect(masked).not.toContain('YBPpkk');
	});

	it('masks websocket URLs the same way', () => {
		expect(maskRpcUrl('wss://mainnet.helius-rpc.com/?api-key=secret')).toBe('mainnet.helius-rpc.com');
	});

	it('leaves a keyless endpoint readable', () => {
		expect(maskRpcUrl('https://api.mainnet-beta.solana.com')).toBe('api.mainnet-beta.solana.com');
	});

	it('never echoes any part of a non-URL, which may be a key pasted without its scheme', () => {
		const junk = 'YBPpkkN4g91xDiAnTE9r0RcMkjg0sKUIWvAfoFVJ';
		expect(maskRpcUrl(junk)).toBe('invalid-url');
	});
});

describe('RpcFallback logging', () => {
	it('names only the hostname when it rotates away from a failing endpoint', async () => {
		const lines: string[] = [];
		const spy = vi.spyOn(console, 'warn').mockImplementation((line: string) => { lines.push(line); });
		try {
			const rpc = new RpcFallback([
				'https://solana-mainnet.phantom.app/YBPpkkN4g91xDiAnTE9r0RcMkjg0sKUIWvAfoFVJ',
				'https://mainnet.helius-rpc.com/?api-key=af3ab8dc-600c-45e2-881a-fea9bb3f6b68',
			]);
			let calls = 0;
			for (let i = 0; i < 3; i++) {
				await rpc.withFallback(async () => {
					calls++;
					if (calls % 2 === 1) throw new Error('429 Too Many Requests');
					return 'ok';
				});
			}
		} finally {
			spy.mockRestore();
		}
		const logged = lines.join('\n');
		expect(logged).toContain('solana-mainnet.phantom.app');
		expect(logged).not.toContain('YBPpkk');
		expect(logged).not.toContain('af3ab8dc');
	});
});
