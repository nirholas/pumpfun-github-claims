/**
 * PumpFun Channel Bot — Entry Point
 *
 * A read-only Telegram channel feed that broadcasts:
 *   - GitHub social fee PDA first-claims  (FEED_CLAIMS=true)
 *   - Token graduations                    (FEED_GRADUATIONS=true)
 *
 * Run:
 *   npm run dev          (hot reload)
 *   npm run build && npm start  (production)
 */

import { Bot, type BotError } from 'grammy';

import { loadConfig } from './config.js';
import { ClaimMonitor } from './claim-monitor.js';
import { EventMonitor } from './event-monitor.js';
import { flushClaimState, hasGithubUserClaimed, markGithubUserClaimed, incrementGithubClaimCount, getGithubClaimCount, getGithubUserClaimedMints, loadPersistedClaims } from './claim-tracker.js';
import { fetchTokenInfo, fetchTopHolders, fetchTokenTrades, fetchDevWalletInfo, fetchSolUsdPrice, fetchPoolLiquidity, fetchBundleInfo, fetchCreatorProfile, fetchSameNameTokens } from './pump-client.js';
import { fetchGitHubUserById, fetchRepoFromUrls } from './github-client.js';
import { fetchXProfile } from './x-client.js';
import { formatGitHubClaimFeed, formatCreatorClaimFeed, formatGraduationFeed, formatLaunchFeed, formatWhaleFeed, formatFeeDistributionFeed } from './formatters.js';
import type { ClaimFeedContext, CreatorClaimContext } from './formatters.js';
import { assessImpersonation } from './impersonation.js';
import { log, setLogLevel } from './logger.js';
import { startHealthServer, stopHealthServer } from './health.js';
import { createShutdown } from './shutdown.js';
import { EventStore } from './event-store.js';
import { WebhookDispatcher } from './webhooks.js';
import { registerAdminCommands, isMuted, type RuntimeState } from './admin.js';
import {
    DeliveryReporter,
    verifyChannelAccess,
    DeliveryFailedError,
    isReportedDelivery,
    isRejectedDelivery,
    TELEGRAM_CAPTION_LIMIT,
    fitTelegramMessage,
    telegramTextLength,
    withTelegramRetry,
} from './delivery.js';
import { DeliveryOutbox, type PendingChannelPost } from './delivery-outbox.js';
import { Watchdog } from './watchdog.js';
import { maskRpcUrl } from './rpc-fallback.js';
import {
    formatSkippedClaim,
    onchainClaimVerdict,
} from './first-claim.js';
import { applyQuoteAsset, resolveQuoteAsset } from './quote-asset.js';
import { assertPostAllowed, ChannelPolicyError, type PostKind } from './channel-policy.js';
import { PerformanceTracker } from './performance-tracker.js';
import { buildTokenKeyboard, buildTxKeyboard, type InlineKeyboard } from './keyboards.js';
import type { FeeClaimEvent, GraduationEvent, TokenLaunchEvent, TradeAlertEvent, FeeDistributionEvent } from './types.js';

/** How often cards still in the delivery outbox are retried. */
const OUTBOX_REPLAY_INTERVAL_MS = 60_000;

interface PostOptions {
    /**
     * What this post is. Checked against the channel policy before anything
     * is sent, so no path can put content in a channel its profile forbids.
     */
    kind: PostKind;
    /** Message id this post should reply to (used by follow-up updates) */
    replyTo?: number;
    /** Inline keyboard rendered under the message */
    keyboard?: InlineKeyboard;
}

async function main(): Promise<void> {
    const config = loadConfig();
    setLogLevel(config.logLevel);

    // Load persisted first-claim set to survive restarts
    if (config.feed.claims) loadPersistedClaims();

    log.info('PumpFun Channel Bot starting...');
    log.info('  Channel: %s', config.channelId);
    log.info('  RPC: %s', maskRpcUrl(config.solanaRpcUrl));
    const feeds: string[] = [];
    if (config.feed.claims) feeds.push('claims');
    if (config.feed.graduations) feeds.push('graduations');
    log.info('  Feeds: %s', feeds.join(', ') || 'none');

    const bot = new Bot(config.telegramToken);

    bot.catch((err: BotError) => {
        log.error('Bot error:', err.error);
    });

    // ── Runtime state: event store, webhooks, admin controls ──────────
    const store = new EventStore();
    const outbox = new DeliveryOutbox();
    const webhooks = new WebhookDispatcher({ urls: config.webhookUrls, secret: config.webhookSecret });
    const state: RuntimeState = {
        muteUntil: 0,
        get posted() { return pipeline.posted; },
        set posted(_v: number) { /* derived from the pipeline counter */ },
        getMode: () => 'starting',
        getDelivery: () => ({
            healthy: delivery.healthy,
            fault: delivery.lastFault,
            fix: delivery.lastFix,
            failures: delivery.failures,
        }),
    };

    const delivery = new DeliveryReporter(config.channelId);

    // Follow-up tracker: scores every posted call in its own thread.
    const performance = new PerformanceTracker({
        windowHours: config.performance.windowHours,
        milestones: config.performance.milestones,
        collapsePct: config.performance.collapsePct,
        rpcUrl: config.solanaRpcUrl,
        postUpdate: async (text, replyToMessageId) => {
            await postToChannel(text, { kind: 'follow_up', replyTo: replyToMessageId });
            pipeline.posted++;
        },
    });

    /**
     * The failsafe. Every send goes through here; a kind the profile forbids
     * is counted, logged once, and never reaches Telegram.
     */
    function guardPost(kind: PostKind): void {
        try {
            assertPostAllowed(config.profile, kind);
        } catch (err) {
            if (err instanceof ChannelPolicyError) pipeline.policyRejected++;
            throw err;
        }
    }

    /** Send a message to the channel. Returns the message id. Throws on failure. */
    async function postToChannel(message: string, opts: PostOptions): Promise<number> {
        guardPost(opts.kind);
        try {
            const sent = await withTelegramRetry(() => bot.api.sendMessage(config.channelId, fitTelegramMessage(message), {
                parse_mode: 'HTML',
                link_preview_options: { is_disabled: true },
                ...(opts.replyTo ? { reply_parameters: { message_id: opts.replyTo, allow_sending_without_reply: true } } : {}),
                ...(opts.keyboard ? { reply_markup: opts.keyboard } : {}),
            }));
            delivery.recordSuccess();
            return sent.message_id;
        } catch (err) {
            // Already classified and logged here; the marker keeps callers
            // from logging the same failure again as a raw stack trace.
            throw new DeliveryFailedError(delivery.report(err), err);
        }
    }

    /** Send a photo with caption to the channel. Falls back to text if photo fails. */
    async function postPhotoToChannel(imageUrl: string, caption: string, opts: PostOptions): Promise<number> {
        guardPost(opts.kind);
        // Telegram refuses a caption over its limit, and a full claim card is
        // well over it, so that photo call could only fail. Send text directly.
        if (telegramTextLength(caption) > TELEGRAM_CAPTION_LIMIT) {
            return postToChannel(caption, opts);
        }
        try {
            const sent = await withTelegramRetry(() => bot.api.sendPhoto(config.channelId, imageUrl, {
                caption,
                parse_mode: 'HTML',
                ...(opts.keyboard ? { reply_markup: opts.keyboard } : {}),
            }));
            delivery.recordSuccess();
            return sent.message_id;
        } catch (err) {
            // A photo can fail for reasons the text path survives (bad image
            // URL, size limits), so always try text before giving up.
            log.debug('Photo post failed, sending text instead: %s', err);
            return await postToChannel(caption, opts);
        }
    }

    // ── Delivery outbox ───────────────────────────────────────────────
    /** Send one outbox post. Only call through outbox.attempt or outbox.replay. */
    async function deliverPending(post: PendingChannelPost): Promise<number> {
        const keyboard = post.mint
            ? buildTxKeyboard(post.mint, post.txSignature, config.affiliates)
            : undefined;
        return post.imageUrl
            ? postPhotoToChannel(post.imageUrl, post.caption, { kind: post.kind, keyboard })
            : postToChannel(post.caption, { kind: post.kind, keyboard });
    }

    /** Ledger updates once Telegram has accepted a GitHub claim card; the outbox acknowledges it after. */
    function recordDelivered(post: PendingChannelPost): void {
        if (post.githubUserId && post.mint) {
            if (getGithubClaimCount(post.githubUserId, post.mint) === 0) {
                incrementGithubClaimCount(post.githubUserId, post.mint);
            }
            markGithubUserClaimed(post.githubUserId, post.mint);
            flushClaimState();
        }
        pipeline.posted++;
    }

    /**
     * Retry everything still pending. Runs at boot and then periodically, so a
     * card that failed to send is retried within minutes rather than only
     * after the next restart. A card Telegram rejects for its content is
     * dropped instead of blocking the cards queued behind it.
     */
    async function replayOutbox(): Promise<void> {
        if (outbox.size === 0 || postingMuted()) return;
        const result = await outbox.replay({
            send: deliverPending,
            onDelivered: (post) => {
                recordDelivered(post);
                log.info('Delivery outbox replayed %s', post.id);
            },
            isRejected: isRejectedDelivery,
        });
        if (result.delivered || result.dropped) {
            log.info('Delivery outbox: %d replayed, %d dropped, %d pending', result.delivered, result.dropped, outbox.size);
        }
    }

    const pipeline = { total: 0, socialClaims: 0, creatorClaims: 0, firstClaim: 0, unresolvedClaim: 0, impersonationHeld: 0, posted: 0, skippedCashback: 0, repeatClaim: 0, fakeClaim: 0, policyRejected: 0 };

    /** GitHub accounts whose first-ever withdrawal is already being announced. */
    const firstClaimsInFlight = new Set<string>();

    /** True when the operator paused channel posting via /mute. */
    const postingMuted = () => isMuted(state);
    const pipelineTimer = setInterval(() => {
        log.info('Pipeline: %d total → %d social + %d creator → %d first / %d repeat → %d posted (skip: %d cashback, %d fake, %d unresolved, %d impersonation held)',
            pipeline.total, pipeline.socialClaims, pipeline.creatorClaims, pipeline.firstClaim, pipeline.repeatClaim, pipeline.posted, pipeline.skippedCashback, pipeline.fakeClaim, pipeline.unresolvedClaim, pipeline.impersonationHeld);
    }, 60_000);

    // ── Claim Monitor ────────────────────────────────────────────────
    let claimMonitor: ClaimMonitor | null = null;
    if (config.feed.claims) {
      claimMonitor = new ClaimMonitor(config, async (event: FeeClaimEvent) => {
      try {
        pipeline.total++;

        // Skip cashback claims (user refunds, not creator activity)
        if (event.isCashback) {
            pipeline.skippedCashback++;
            return;
        }

        // ── Path A: GitHub social fee PDA claim ──────────────────────
        if (event.claimType === 'claim_social_fee_pda' && event.socialPlatform === 2 && event.githubUserId) {
            pipeline.socialClaims++;

            const mint = event.tokenMint?.trim() || '';

            if (event.isFake) {
                pipeline.fakeClaim++;
                log.info(formatSkippedClaim('fake', event, mint));
                return;
            }

            // The feed announces a GitHub fee account's first-ever withdrawal,
            // once per account, never once per coin. The event's lifetime
            // counters already include this claim, so an account that has
            // withdrawn before is identifiable from the chain alone, with no
            // local history that a restart could wipe. Keying on developer and
            // coin let a fee-routing account with dozens of linked coins and
            // thousands of SOL withdrawn post a "first claim" for every new coin.
            const onchain = onchainClaimVerdict({
                amount: event.amountLamports,
                lifetimeSol: event.lifetimeClaimedLamports,
                lifetimeStable: event.lifetimeStableClaimedRaw,
                quoteMint: event.quoteMint,
                isFake: false,
            });
            if (onchain === 'repeat') {
                pipeline.repeatClaim++;
                markGithubUserClaimed(event.githubUserId);
                log.info(formatSkippedClaim('repeat', event, mint));
                return;
            }
            if (hasGithubUserClaimed(event.githubUserId) || firstClaimsInFlight.has(event.githubUserId)) {
                pipeline.repeatClaim++;
                log.info(formatSkippedClaim('repeat', event, mint));
                return;
            }

            // A fee-account mapping is only delegation context. Publishing a
            // coin requires a same-transaction distribution that names the mint
            // and pays this exact social fee PDA.
            if (!mint || !event.attributionEvidence) {
                pipeline.unresolvedClaim++;
                const stored = store.record({
                    kind: 'claim',
                    txSignature: event.txSignature,
                    summary: `Unresolved GitHub fee withdrawal by ${event.githubUserId}`,
                    posted: false,
                    data: {
                        type: 'github_social_claim',
                        githubUserId: event.githubUserId,
                        attribution: 'unresolved',
                        candidateMints: event.allCandidateMints ?? [],
                    },
                });
                void webhooks.dispatch(stored);
                log.warn('GitHub withdrawal %s retained as unresolved; no transaction distribution paid PDA %s',
                    event.txSignature.slice(0, 8), event.socialFeePda?.slice(0, 8) ?? '?');
                return;
            }

            if (outbox.hasPair(event.githubUserId, mint)) {
                log.info('Claim pair already waits in the delivery outbox: github=%s mint=%s',
                    event.githubUserId, mint.slice(0, 8));
                return;
            }
            pipeline.firstClaim++;
            // One first-ever withdrawal can pay several coins, which arrive as
            // one event per coin. Only the first of them is announced.
            firstClaimsInFlight.add(event.githubUserId);
            // Paid in an asset outside QUOTE_MINT_INFO: read its real decimals
            // and symbol from the chain before any card is built.
            if (event.quoteResolved === false && event.quoteMint) {
                const asset = await resolveQuoteAsset(event.quoteMint, config.solanaRpcUrl);
                if (asset) applyQuoteAsset(event, asset);
            }
            log.info('FIRST CLAIM accepted: github=%s mint=%s amount=%s %s',
                event.githubUserId, mint.slice(0, 8),
                (event.amountQuote ?? event.amountSol).toFixed(4), event.quoteTicker ?? event.quoteMint?.slice(0, 8) ?? 'SOL');

            const [githubUser, tokenInfo, solUsdPrice] = await Promise.all([
                fetchGitHubUserById(event.githubUserId),
                mint ? fetchTokenInfo(mint) : Promise.resolve(null),
                fetchSolUsdPrice(),
            ]);
            // Second wave: depends on first-wave results
            const [xProfile, repoInfo, creatorProfile, holders, trades, liquidity, bundle, sameNameTokens] = await Promise.all([
                githubUser?.twitterUsername
                    ? fetchXProfile(githubUser.twitterUsername)
                    : Promise.resolve(null),
                tokenInfo?.githubUrls?.length
                    ? fetchRepoFromUrls(tokenInfo.githubUrls)
                    : Promise.resolve(null),
                tokenInfo?.creator
                    ? fetchCreatorProfile(tokenInfo.creator)
                    : Promise.resolve(null),
                mint ? fetchTopHolders(mint) : Promise.resolve(null),
                mint ? fetchTokenTrades(mint) : Promise.resolve(null),
                mint && tokenInfo ? fetchPoolLiquidity(mint, tokenInfo.usdMarketCap) : Promise.resolve(null),
                mint ? fetchBundleInfo(mint) : Promise.resolve(null),
                tokenInfo ? fetchSameNameTokens(tokenInfo.name, tokenInfo.symbol, mint) : Promise.resolve([]),
            ]);
            // Third wave: dev wallet needs RPC + creator address
            const devWallet = tokenInfo?.creator
                ? await fetchDevWalletInfo(tokenInfo.creator, mint, config.solanaRpcUrl)
                : null;

            const impersonation = assessImpersonation({ githubUser, tokenInfo, sameNameTokens, repoInfo });
            if (impersonation.suspected) {
                pipeline.impersonationHeld++;
                const held = store.record({
                    kind: 'claim',
                    mint: mint || undefined,
                    txSignature: event.txSignature,
                    summary: `Held suspected impersonation claim by ${githubUser?.login ?? event.githubUserId}`,
                    posted: false,
                    data: {
                        type: 'github_social_claim',
                        githubUser: githubUser?.login ?? null,
                        mint: mint || null,
                        attribution: 'suspected_impersonation',
                        reasons: impersonation.reasons,
                    },
                });
                void webhooks.dispatch(held);
                log.warn('Held GitHub claim %s by %s (%s) on %s: suspected impersonation (%s)',
                    event.txSignature.slice(0, 8), event.githubUserId, githubUser?.login ?? '?',
                    mint.slice(0, 8), impersonation.reasons.join('; '));
                return;
            }

            const claimNumber = getGithubClaimCount(event.githubUserId, mint) + 1;
            const claimedMints = getGithubUserClaimedMints(event.githubUserId);
            log.info('🚨 GitHub social fee FIRST claim by %s (%s) — %s SOL',
                event.githubUserId, githubUser?.login ?? '?', event.amountSol.toFixed(4));

            const ctx: ClaimFeedContext = {
                event,
                solUsdPrice,
                githubUser,
                xProfile,
                tokenInfo,
                isFirstClaim: true,
                isFake: false,
                claimNumber,
                lifetimeClaimedSol: event.lifetimeClaimedLamports != null
                    ? event.lifetimeClaimedLamports / 1e9
                    : undefined,
                repoInfo,
                creatorProfile,
                holders,
                trades,
                devWallet,
                liquidity,
                bundle,
                sameNameTokens,
                claimedMints: claimedMints.length > 0 ? claimedMints : undefined,
            };

            const stored = store.record({
                kind: 'claim',
                mint: mint || undefined,
                txSignature: event.txSignature,
                summary: `First GitHub claim by ${githubUser?.login ?? event.githubUserId}: ${event.amountSol.toFixed(4)} SOL`,
                posted: false,
                data: {
                    type: 'github_social_claim',
                    githubUser: githubUser?.login ?? null,
                    amountSol: event.amountSol,
                    mint: mint || null,
                    attribution: event.attributionEvidence?.source ?? 'same_transaction_distribution',
                    distribution: event.attributionEvidence,
                    candidateMints: event.allCandidateMints ?? [],
                },
            });
            void webhooks.dispatch(stored);

            if (postingMuted()) {
                log.info('Posting muted — skipped GitHub claim by %s', event.githubUserId);
                return;
            }

            const { imageUrl, caption } = formatGitHubClaimFeed(ctx);
            const pending = outbox.enqueue({
                id: `github:${event.githubUserId}:${mint}:${event.txSignature}`,
                kind: 'github_first_claim',
                caption,
                imageUrl,
                mint,
                txSignature: event.txSignature,
                githubUserId: event.githubUserId,
            });
            try {
                const messageId = await outbox.attempt(pending, deliverPending);
                // Null: an outbox replay is already sending this card and
                // will record it.
                if (messageId === null) return;
                recordDelivered(pending);
                outbox.acknowledge(pending.id);
                store.markPosted(stored.seq);
                if (mint && tokenInfo) {
                    performance.track({
                        mint,
                        messageId,
                        symbol: tokenInfo.symbol,
                        mcapUsd: tokenInfo.usdMarketCap,
                        devWallet: tokenInfo.creator || undefined,
                        devPct: devWallet?.tokenSupplyPct,
                    });
                }
                log.info('✅ Posted GitHub claim by %s (%s) to %s',
                    event.githubUserId, githubUser?.login ?? '?', config.channelId);
            } catch (postErr) {
                if (!isReportedDelivery(postErr)) {
                    log.error('Failed to post claim by %s; the outbox will retry it: %s',
                        event.githubUserId, postErr);
                }
            }
        }

        // ── Path B: Creator fee claims (collect_creator_fee, collect_coin_creator_fee, distribute_creator_fees) ──
        // Gated separately from Path A. Before FEED_CREATOR_CLAIMS existed this
        // branch posted under FEED_CLAIMS, so the github-first-claims feed
        // carried every routine payout on the chain (2026-09-11).
        else if ((config.feed.creatorClaims && (event.claimType === 'collect_creator_fee' ||
                                                 event.claimType === 'collect_coin_creator_fee')) ||
                 (event.claimType === 'distribute_creator_fees' && config.feed.feeDistributions)) {
            pipeline.creatorClaims++;

            const mint = event.tokenMint?.trim() || '';
            const [solUsdPrice, creator] = await Promise.all([
                fetchSolUsdPrice(),
                fetchCreatorProfile(event.claimerWallet),
            ]);

            log.info('💰 Creator fee claim by %s — %s SOL (%s)',
                event.claimerWallet.slice(0, 8), event.amountSol.toFixed(4), event.claimLabel);

            const ctx: CreatorClaimContext = {
                event,
                solUsdPrice,
                creator,
            };

            const stored = store.record({
                kind: 'claim',
                mint: mint || undefined,
                txSignature: event.txSignature,
                summary: `Creator fee claim ${event.amountSol.toFixed(4)} SOL by ${event.claimerWallet.slice(0, 8)}`,
                posted: false,
                data: { type: event.claimType, wallet: event.claimerWallet, amountSol: event.amountSol, mint: mint || null },
            });
            void webhooks.dispatch(stored);

            if (postingMuted()) {
                log.info('Posting muted — skipped creator claim by %s', event.claimerWallet.slice(0, 8));
                return;
            }

            const { imageUrl, caption } = formatCreatorClaimFeed(ctx);
            try {
                const keyboard = mint
                    ? buildTxKeyboard(mint, event.txSignature, config.affiliates)
                    : undefined;
                if (imageUrl) {
                    await postPhotoToChannel(imageUrl, caption, { kind: 'creator_claim', keyboard });
                } else {
                    await postToChannel(caption, { kind: 'creator_claim', keyboard });
                }
                pipeline.posted++;
                store.markPosted(stored.seq);
                log.info('✅ Posted creator claim by %s to %s', event.claimerWallet.slice(0, 8), config.channelId);
            } catch (postErr) {
                if (!isReportedDelivery(postErr)) {
                    log.error('Failed to post creator claim by %s: %s', event.claimerWallet.slice(0, 8), postErr);
                }
            }
        }
      } catch (err) {
        if (!isReportedDelivery(err)) log.error('Claim handler error: %s', err);
      }
    });
    }

    // ── On-chain Event Monitor: launches, graduations, whales, fee distributions ──
    // The monitor always runs; each feed's toggle gates Telegram posting at
    // event time so /feeds can flip them at runtime. Every detected event is
    // recorded to the store and fanned out to webhooks regardless of toggles,
    // which makes /events/recent and /events/stream a data API in their own right.
    const eventMonitor = new EventMonitor(
            config,
            async (event: TokenLaunchEvent) => {
                try {
                    const stored = store.record({
                        kind: 'launch',
                        mint: event.mintAddress,
                        txSignature: event.txSignature,
                        summary: `Launch: ${event.name} ($${event.symbol})${event.hasGithub ? ' [github]' : ''}`,
                        posted: false,
                        data: {
                            name: event.name, symbol: event.symbol, creator: event.creatorWallet,
                            hasGithub: event.hasGithub, mayhemMode: event.mayhemMode, cashbackEnabled: event.cashbackEnabled,
                        },
                    });
                    void webhooks.dispatch(stored);
                    if (!config.feed.launches || postingMuted()) return;

                    const creator = await fetchCreatorProfile(event.creatorWallet);
                    await postToChannel(formatLaunchFeed(event, creator), {
                        kind: 'launch',
                        keyboard: buildTokenKeyboard(event.mintAddress, config.affiliates),
                    });
                    pipeline.posted++;
                    store.markPosted(stored.seq);
                    log.info('✅ Posted launch %s ($%s) to %s', event.name, event.symbol, config.channelId);
                } catch (err) {
                    if (!isReportedDelivery(err)) log.error('Launch handler error: %s', err);
                }
            },
            async (event: GraduationEvent) => {
                try {
                    log.info('🎓 Graduation detected: %s (migration=%s)', event.mintAddress, event.isMigration);

                    const stored = store.record({
                        kind: 'graduation',
                        mint: event.mintAddress,
                        txSignature: event.txSignature,
                        summary: `Graduation: ${event.mintAddress.slice(0, 8)}…${event.isMigration ? ' (AMM migration)' : ''}`,
                        posted: false,
                        data: { isMigration: event.isMigration, solAmount: event.solAmount ?? null, poolAddress: event.poolAddress ?? null },
                    });
                    void webhooks.dispatch(stored);
                    if (!config.feed.graduations || postingMuted()) return;

                    const [token, solUsdPrice] = await Promise.all([
                        fetchTokenInfo(event.mintAddress),
                        fetchSolUsdPrice(),
                    ]);

                    const [creator, holders, trades, devWallet, liquidity, bundle] = await Promise.all([
                        token?.creator ? fetchCreatorProfile(token.creator) : Promise.resolve(null),
                        fetchTopHolders(event.mintAddress),
                        fetchTokenTrades(event.mintAddress),
                        token?.creator ? fetchDevWalletInfo(token.creator, event.mintAddress, config.solanaRpcUrl) : Promise.resolve(null),
                        fetchPoolLiquidity(event.mintAddress, token?.usdMarketCap ?? 0),
                        fetchBundleInfo(event.mintAddress),
                    ]);

                    // Fetch X profile if token has a Twitter link
                    let xProfile = null;
                    if (token?.twitter) {
                        const handle = token.twitter.replace(/.*twitter\.com\/|.*x\.com\//, '').replace(/\/+$/, '');
                        if (handle) xProfile = await fetchXProfile(handle);
                    }

                    const { imageUrl, caption } = formatGraduationFeed(
                        event, token, creator, solUsdPrice,
                        { holders, trades, devWallet, xProfile, liquidity, bundle, affiliates: config.affiliates },
                    );

                    const keyboard = buildTokenKeyboard(event.mintAddress, config.affiliates);
                    const messageId = imageUrl
                        ? await postPhotoToChannel(imageUrl, caption, { kind: 'graduation', keyboard })
                        : await postToChannel(caption, { kind: 'graduation', keyboard });
                    pipeline.posted++;
                    store.markPosted(stored.seq);
                    if (token) {
                        performance.track({
                            mint: event.mintAddress,
                            messageId,
                            symbol: token.symbol,
                            mcapUsd: token.usdMarketCap,
                            devWallet: token.creator || undefined,
                            devPct: devWallet?.tokenSupplyPct,
                        });
                    }
                    log.info('✅ Posted graduation for %s to %s', event.mintAddress.slice(0, 8), config.channelId);
                } catch (err) {
                    if (!isReportedDelivery(err)) log.error('Graduation handler error: %s', err);
                }
            },
            async (event: TradeAlertEvent) => {
                try {
                    const side = event.isBuy ? 'buy' : 'sell';
                    const stored = store.record({
                        kind: 'whale',
                        mint: event.mintAddress,
                        txSignature: event.txSignature,
                        summary: `Whale ${side}: ${event.solAmount.toFixed(1)} SOL on ${event.mintAddress.slice(0, 8)}…`,
                        posted: false,
                        data: {
                            isBuy: event.isBuy, solAmount: event.solAmount, trader: event.user,
                            marketCapSol: event.marketCapSol, bondingCurveProgress: event.bondingCurveProgress,
                        },
                    });
                    void webhooks.dispatch(stored);
                    if (!config.feed.whales || postingMuted()) return;

                    const token = await fetchTokenInfo(event.mintAddress);
                    await postToChannel(formatWhaleFeed(event, token), {
                        kind: 'whale',
                        keyboard: buildTokenKeyboard(event.mintAddress, config.affiliates),
                    });
                    pipeline.posted++;
                    store.markPosted(stored.seq);
                    log.info('✅ Posted whale %s (%s SOL) to %s', side, event.solAmount.toFixed(1), config.channelId);
                } catch (err) {
                    if (!isReportedDelivery(err)) log.error('Whale handler error: %s', err);
                }
            },
            async (event: FeeDistributionEvent) => {
                try {
                    const stored = store.record({
                        kind: 'feeDistribution',
                        mint: event.mintAddress,
                        txSignature: event.txSignature,
                        summary: `Fee distribution: ${event.distributedSol.toFixed(4)} SOL to ${event.shareholders.length} shareholder(s)`,
                        posted: false,
                        data: { distributedSol: event.distributedSol, shareholders: event.shareholders.length },
                    });
                    void webhooks.dispatch(stored);
                    if (!config.feed.feeDistributions || postingMuted()) return;

                    const token = await fetchTokenInfo(event.mintAddress);
                    await postToChannel(formatFeeDistributionFeed(event, token), {
                        kind: 'fee_distribution',
                        keyboard: buildTxKeyboard(event.mintAddress, event.txSignature, config.affiliates),
                    });
                    pipeline.posted++;
                    store.markPosted(stored.seq);
                    log.info('✅ Posted fee distribution for %s to %s', event.mintAddress.slice(0, 8), config.channelId);
                } catch (err) {
                    if (!isReportedDelivery(err)) log.error('Fee distribution handler error: %s', err);
                }
            },
        );

    // ── Start ─────────────────────────────────────────────────────────
    if (claimMonitor) {
        await claimMonitor.start();
        log.info('Claim monitor started');
    }
    // Start the event monitor only when something can consume it. It subscribes
    // to the Pump and PumpAMM programs, which is every buy and sell on
    // pump.fun, so running it costs the full firehose whether or not anything
    // reads the result. On the github-first-claims feed every event toggle is
    // off, no webhook is configured and nothing is on the SSE stream, and it
    // was still paying for that traffic alongside the claim monitor. The data
    // API the always-on design exists for is real, so a configured webhook or
    // any enabled event feed still turns it on, and EVENT_STREAM_ALWAYS=true
    // forces it for an SSE-only consumer.
    const eventFeedWanted =
        config.feed.launches || config.feed.graduations || config.feed.whales || config.feed.feeDistributions;
    const eventStreamForced = (process.env.EVENT_STREAM_ALWAYS || '').toLowerCase() === 'true';
    if (eventFeedWanted || webhooks.enabled || eventStreamForced) {
        await eventMonitor.start();
    } else {
        log.info(
            'Event monitor idle: no event feed enabled, no webhook configured. ' +
            'Not subscribing to the Pump/PumpAMM firehose. Set EVENT_STREAM_ALWAYS=true to override.',
        );
    }
    state.getMode = () => eventMonitor.mode;
    log.info('Event monitor started (%s)', eventMonitor.mode);
    if (config.performance.enabled) performance.start();

    // ── Telegram bot: admin commands + long polling ──────────────────
    const startedAt = Date.now();
    registerAdminCommands(bot, { config, state, store, webhooks, startedAt, performance: config.performance.enabled ? performance : undefined });
    await bot.init();
    log.info('Bot initialized: @%s', bot.botInfo.username);

    // Preflight: a bot that cannot reach its channel must say so at boot,
    // not silently drop every event until someone reads a stack trace.
    const access = await verifyChannelAccess(bot.api, config.channelId, bot.botInfo.id);
    if (access.ok) {
        log.info('Channel access verified: @%s can post to %s', bot.botInfo.username, config.channelId);
        await replayOutbox();
    } else {
        delivery.lastFault = access.fault;
        delivery.lastFix = access.fix;
        log.error('CHANNEL NOT REACHABLE (%s)', access.fault);
        log.error('FIX: %s', access.fix);
        log.error('Monitoring continues and events stay available on the HTTP API and webhooks.');
    }
    const outboxTimer = setInterval(() => {
        replayOutbox().catch((err: unknown) => log.error('Delivery outbox replay error: %s', err));
    }, OUTBOX_REPLAY_INTERVAL_MS);
    if (config.adminUserIds.length > 0) {
        // Long polling only exists to receive admin DMs; without admins the
        // bot stays send-only and never pulls updates.
        void bot.start({ drop_pending_updates: true }).catch((err) => {
            log.error('Bot long polling stopped: %s', err);
        });
    }
    log.info('Channel feed is live → %s', config.channelId);

    // ── HTTP API server ──────────────────────────────────────────────
    startHealthServer({
        startedAt,
        store,
        getStats: () => ({
            channel: config.channelId,
            transport: eventMonitor.mode,
            activeWs: eventMonitor.activeWsUrl ? maskRpcUrl(eventMonitor.activeWsUrl) : null,
            feeds: { ...config.feed },
            muted: postingMuted(),
            whaleThresholdSol: config.whaleThresholdSol,
            messagesPosted: pipeline.posted,
            policyRejected: pipeline.policyRejected,
            pendingDeliveries: outbox.size,
            survivedRejections,
            // A bot that cannot reach its channel is degraded, not healthy:
            // /health returns 503 so an uptime check actually catches it.
            degraded: !delivery.healthy,
            delivery: delivery.healthy
                ? { status: 'ok' }
                : { status: 'blocked', fault: delivery.lastFault, fix: delivery.lastFix, failures: delivery.failures },
            webhooks: webhooks.enabled ? { ...webhooks.stats } : undefined,
            performance: config.performance.enabled
                ? { openCalls: performance.activeCount, ...performance.stats }
                : undefined,
            ...(claimMonitor ? { claimMonitor: claimMonitor.getMetrics() } : {}),
        }),
    });

    // ── Watchdog: the feed reports its own outages ───────────────────
    // Without this a blocked channel or a dead websocket is only visible to
    // whoever thinks to curl /health on a private service, which is how this
    // feed stayed dark for six weeks.
    const alertChatId = config.alertChatId;
    const watchdog = alertChatId
        ? new Watchdog({
            label: `PumpFun feed (${config.profile ?? 'custom'}) → ${config.channelId}`,
            envFile: process.env.ENV_FILE ?? (config.profile === 'github-first-claims' ? '.env.claims' : '.env'),
            send: async (text) => {
                await bot.api.sendMessage(alertChatId, text, { link_preview_options: { is_disabled: true } });
            },
            delivery: () => ({
                blocked: !delivery.healthy,
                fault: delivery.lastFault,
                fix: delivery.lastFix,
                failures: delivery.failures,
            }),
            wsEventsReceived: () =>
                claimMonitor?.getMetrics().wsEventsReceived ?? 0,
        })
        : undefined;
    if (watchdog) {
        watchdog.start();
        // Report a boot that is already broken instead of waiting a full cycle.
        void watchdog.tick();
    } else {
        log.info('Watchdog disabled (set ALERT_CHAT_ID to receive outage alerts)');
    }

    // ── Graceful shutdown ────────────────────────────────────────────
    // Stop intake first, then persist, then close the transports.
    const shutdown = createShutdown([
        { name: 'timers', run: () => { watchdog?.stop(); clearInterval(outboxTimer); clearInterval(pipelineTimer); } },
        { name: 'claim monitor', run: () => claimMonitor?.stop() },
        { name: 'event monitor', run: () => eventMonitor.stop() },
        { name: 'performance tracker', run: () => performance.stop() },
        { name: 'claim ledger', run: () => flushClaimState() },
        { name: 'telegram polling', run: () => (bot.isRunning() ? bot.stop() : undefined) },
        { name: 'http api', run: () => stopHealthServer() },
    ]);

    // A second signal while the steps run forces the exit (see createShutdown).
    process.on('SIGINT', () => void shutdown('SIGINT'));
    process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

/**
 * Last-resort process guards.
 *
 * Traders watch this feed, so the process staying up matters more than any one
 * event. Every posting and enrichment path is individually try/caught, which
 * means a promise that escapes to here is almost always a transient upstream
 * failure in enrichment, not corrupt state. Node would terminate the process
 * for it by default, and each termination costs the websocket subscription and
 * the in-memory claim tracker. So a stray rejection is logged and survived.
 *
 * An uncaught exception is the opposite: the stack that threw is gone and the
 * state it was mutating is unknowable, so the honest move is to die loudly and
 * let Cloud Run start a clean instance. --min-instances 1 makes that a restart,
 * not an outage.
 */
let survivedRejections = 0;

process.on('unhandledRejection', (reason) => {
    survivedRejections++;
    log.error('Unhandled rejection #%d (feed continues): %s',
        survivedRejections, (reason as Error)?.stack ?? String(reason));
});

process.on('uncaughtException', (err) => {
    log.error('Uncaught exception, restarting: %s', err?.stack ?? String(err));
    // Flush synchronously before the exit; a lost log here is a blind restart.
    process.exitCode = 1;
    setTimeout(() => process.exit(1), 100).unref();
});

main().catch((err: unknown) => {
    log.error('Fatal error: %s', err instanceof Error ? err.stack ?? err.message : String(err));
    process.exit(1);
});
