/**
 * PDA-history attribution for a GitHub withdrawal that names no coin.
 *
 * The walk back to the previous claim costs one RPC call per transaction, so
 * it runs only for a withdrawal the chain does not already mark as a repeat.
 * When it reaches the previous claim, that claim's own distribute-then-claim
 * transaction contributes only what was distributed after its withdrawal.
 */

import { PublicKey, type ParsedTransactionWithMeta } from '@solana/web3.js';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../logger.js', () => ({
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { ClaimMonitor, distributionsAfterLastSocialClaim } from '../claim-monitor.js';
import type { ChannelBotConfig } from '../config.js';
import { PUMP_FEE_PROGRAM_ID, PUMP_PROGRAM_ID, type FeeClaimEvent } from '../types.js';
import { distributeCreatorFeesEvent, ixData, key, programData, socialFeePdaClaimed } from './pump-event-bytes.js';

const PDA = key(20);
const RECIPIENT = key(21);
const OLD_COIN = key(30);
const NEW_COIN = key(31);
const SOL = 1_000_000_000n;
const CLAIM_SOCIAL_FEE_PDA = 'e115fb85a11ec7e2';
const CLAIM_LOG = 'Program log: Instruction: ClaimSocialFeePda';
const pays = (mint: string, amount: bigint) =>
    programData(distributeCreatorFeesEvent(mint, amount, [{ address: PDA, shareBps: 10_000 }]));

function claimTx(amount: bigint, lifetime: bigint): ParsedTransactionWithMeta {
    return {
        slot: 400_000_000,
        blockTime: 1_790_000_000,
        transaction: {
            signatures: ['claim'],
            message: {
                accountKeys: [{ pubkey: new PublicKey(RECIPIENT), signer: true, writable: true, source: 'transaction' }],
                instructions: [{
                    programId: new PublicKey(PUMP_FEE_PROGRAM_ID),
                    data: ixData(CLAIM_SOCIAL_FEE_PDA),
                    accounts: [new PublicKey(key(22)), new PublicKey(PDA)],
                }],
                recentBlockhash: key(99),
            },
        },
        meta: {
            err: null,
            fee: 5_000,
            logMessages: [
                `Program ${PUMP_FEE_PROGRAM_ID} invoke [1]`,
                CLAIM_LOG,
                programData(socialFeePdaClaimed({
                    userId: '4242', socialFeePda: PDA, recipient: RECIPIENT, amountClaimed: amount, lifetimeClaimed: lifetime,
                }, false)),
                `Program ${PUMP_FEE_PROGRAM_ID} success`,
            ],
            preBalances: [0],
            postBalances: [0],
            innerInstructions: [],
        },
    } as unknown as ParsedTransactionWithMeta;
}

/** Earlier transactions on the PDA, newest first, as getSignaturesForAddress returns them. */
const HISTORY: Record<string, string[]> = {
    // The new coin filled the PDA with 1 SOL after the previous withdrawal.
    newDistribution: [`Program ${PUMP_PROGRAM_ID} invoke [1]`, pays(NEW_COIN, SOL)],
    // The previous withdrawal: distribute 10 SOL of the old coin, then claim it all.
    previousClaim: [`Program ${PUMP_PROGRAM_ID} invoke [1]`, pays(OLD_COIN, 10n * SOL), `Program ${PUMP_FEE_PROGRAM_ID} invoke [1]`, CLAIM_LOG],
};

async function run(tx: ParsedTransactionWithMeta): Promise<{ events: FeeClaimEvent[]; historyReads: number }> {
    const config = { solanaRpcUrls: ['http://127.0.0.1:8899'], solanaWsUrls: [], feed: {} } as unknown as ChannelBotConfig;
    const events: FeeClaimEvent[] = [];
    const monitor = new ClaimMonitor(config, (event) => { events.push(event); });
    let historyReads = 0;
    const internals = monitor as unknown as {
        rpc: { withFallback: (fn: (conn: unknown) => Promise<unknown>) => Promise<unknown> };
        processTransaction: (signature: string) => Promise<void>;
    };
    internals.rpc = {
        withFallback: (fn) => fn({
            getParsedTransaction: async () => tx,
            getSignaturesForAddress: async () => {
                historyReads++;
                return Object.keys(HISTORY).map((signature) => ({ signature, blockTime: 1_789_999_000, err: null }));
            },
            getTransaction: async (signature: string) => ({ meta: { logMessages: HISTORY[signature] } }),
        }),
    };
    await internals.processTransaction('claim');
    return { events, historyReads };
}

describe('distributionsAfterLastSocialClaim', () => {
    it('keeps only distributions logged after the withdrawal', () => {
        const logs = [pays(OLD_COIN, 10n * SOL), CLAIM_LOG, pays(NEW_COIN, SOL)];
        expect(distributionsAfterLastSocialClaim(logs).map((d) => d.mint)).toEqual([NEW_COIN]);
    });

    it('keeps everything when the logs hold no withdrawal', () => {
        expect(distributionsAfterLastSocialClaim([pays(NEW_COIN, SOL)])).toHaveLength(1);
    });
});

describe('PDA history lookup in the claim monitor', () => {
    it('does not walk the history of a withdrawal the chain marks as a repeat', async () => {
        const { events, historyReads } = await run(claimTx(SOL, 50n * SOL));
        expect(historyReads).toBe(0);
        expect(events).toHaveLength(1);
        expect(events[0]!.tokenMint).toBe('');
    });

    it('attributes to the coin that filled the PDA since the previous claim, not the coin that claim took', async () => {
        // Lifetime equal to the amount: the counters do not rule this claim out.
        const { events, historyReads } = await run(claimTx(SOL, SOL));
        expect(historyReads).toBe(1);
        expect(events).toHaveLength(1);
        expect(events[0]!.tokenMint).toBe(NEW_COIN);
        expect(events[0]!.attributionEvidence?.source).toBe('pda_history_distribution');
    });
});
