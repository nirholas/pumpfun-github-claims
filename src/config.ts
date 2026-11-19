/**
 * PumpFun Channel Bot — Configuration
 *
 * Loads and validates environment variables for the read-only channel feed.
 */

import 'dotenv/config';

import { log } from './logger.js';

export interface ChannelBotConfig {
    /** Telegram Bot API token (separate bot from @pfclaimsbot) */
    telegramToken: string;
    /** Channel ID to post to (@channelname or -100xxx) */
    channelId: string;
    /**
     * Chat that receives watchdog alerts (blocked delivery, dead transport).
     * A DM or private group, never the public channel. Alerts are send-only,
     * so this needs no long polling and costs the feed nothing.
     */
    alertChatId?: string;
    /** Solana RPC HTTP URL (primary) */
    solanaRpcUrl: string;
    /** All Solana RPC HTTP URLs for fallback (primary + backups) */
    solanaRpcUrls: string[];
    /** Solana WebSocket URL (optional). First entry of solanaWsUrls. */
    solanaWsUrl?: string;
    /**
     * Every WebSocket URL the monitor may subscribe through, in preference
     * order. One endpoint is not enough: when magicblock went key-gated on
     * 2026-09-09 it answered 401 forever, and the sibling all-claims feed sat
     * silent on it for four days because it had nowhere else to go.
     */
    solanaWsUrls: string[];
    /** Polling interval in seconds */
    pollIntervalSeconds: number;
    /** Log level */
    logLevel: 'debug' | 'info' | 'warn' | 'error';
    /**
     * Named feed profile, when FEED_PROFILE is set. A profile pins every FEED_*
     * toggle so a feed is selected by one word instead of five booleans that
     * have to agree with each other. See FEED_PROFILES.
     */
    profile?: FeedProfileName;
    /** Feed toggles */
    feed: {
        /** GitHub social-fee-PDA first claims (Path A). */
        claims: boolean;
        /**
         * Plain creator fee collections (Path B). Off by default and pinned
         * off by the github-first-claims profile: these are routine payouts,
         * not the first-ever-claim signal that feed exists to carry.
         */
        creatorClaims: boolean;
        launches: boolean;
        graduations: boolean;
        whales: boolean;
        feeDistributions: boolean;
    };
    /** Only post claims for tokens that have GitHub URLs in their description */
    requireGithub: boolean;
    /** Minimum SOL for whale alerts */
    whaleThresholdSol: number;
    /** Affiliate ref codes for trading links */
    affiliates: {
        axiom: string;
        gmgn: string;
        padre: string;
        fomo: string;
    };
    /** Telegram user IDs allowed to run admin commands (empty = disabled) */
    adminUserIds: number[];
    /** Webhook endpoints that receive every feed event as a signed JSON POST */
    webhookUrls: string[];
    /** HMAC-SHA256 secret for webhook signatures (optional) */
    webhookSecret?: string;
    /** Follow-up performance updates on posted calls */
    performance: {
        enabled: boolean;
        windowHours: number;
        milestones: number[];
        collapsePct: number;
    };
}

/** Convert an http(s) RPC URL to its ws(s) equivalent, or null if it is not a URL. */
function toWsUrl(httpUrl: string): string | null {
    try {
        const url = new URL(httpUrl);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        return url.toString();
    } catch {
        return null;
    }
}

export type FeedProfileName = 'github-first-claims' | 'graduations';

/**
 * The two feeds this code ships as. Each profile is the complete set of
 * toggles for one channel, so switching a deployment between them is a single
 * variable, and a profile can never post a kind of event its channel is not
 * for. `github-first-claims` is the point of @pumpfunclaims: a developer's
 * first-ever GitHub reward claim on a coin, which traders read as "the dev is
 * still here". Anything else in that channel dilutes the signal, so the
 * profile pins every other feed off, including plain creator-fee claims.
 */
export const FEED_PROFILES: Record<FeedProfileName, ChannelBotConfig['feed']> = {
    'github-first-claims': {
        claims: true,
        creatorClaims: false,
        launches: false,
        graduations: false,
        whales: false,
        feeDistributions: false,
    },
    graduations: {
        claims: false,
        creatorClaims: false,
        launches: false,
        graduations: true,
        whales: false,
        feeDistributions: false,
    },
};

/**
 * Build the WebSocket preference list.
 *
 * SOLANA_WS_URLS (comma-separated) wins, then SOLANA_WS_URL, and whatever the
 * RPC endpoints imply is always appended so a single explicit endpoint going
 * dark still has somewhere to fail over to. Order is preserved and duplicates
 * are dropped.
 */
export function resolveWsUrls(rpcUrls: string[]): string[] {
    const explicit = [
        ...(process.env.SOLANA_WS_URLS ?? '').split(','),
        process.env.SOLANA_WS_URL ?? '',
    ]
        .map((s) => s.trim())
        .filter(Boolean);

    const derived = rpcUrls.map(toWsUrl).filter((u): u is string => u !== null);

    const out: string[] = [];
    for (const url of [...explicit, ...derived]) {
        if (!/^wss?:\/\//i.test(url)) continue;
        if (!out.includes(url)) out.push(url);
    }
    return out;
}

const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;

/** True for an absolute http(s) URL. */
function isHttpUrl(value: string): boolean {
    try {
        const url = new URL(value);
        return url.protocol === 'https:' || url.protocol === 'http:';
    } catch {
        return false;
    }
}

/**
 * A positive number from the environment, or `fallback` when unset. A value
 * that is set but not a positive number stops startup: NaN reached setTimeout
 * as a zero delay and turned the poll loop into a busy loop against the RPC.
 */
function positiveNumberEnv(name: string, fallback: number, opts: { integer?: boolean; max?: number } = {}): number {
    const raw = (process.env[name] ?? '').trim();
    if (!raw) return fallback;
    const value = Number(raw);
    const valid = Number.isFinite(value) && value > 0
        && (!opts.integer || Number.isInteger(value))
        && (opts.max === undefined || value <= opts.max);
    if (!valid) {
        const kind = opts.integer ? 'a positive integer' : 'a positive number';
        const range = opts.max !== undefined ? ` no greater than ${opts.max}` : '';
        throw new Error(`${name} must be ${kind}${range}, got "${raw}".`);
    }
    return value;
}

/**
 * Split a comma-separated list, keeping entries `accept` allows. A rejected
 * entry is reported by position, never echoed: list entries such as webhook
 * URLs can carry credentials.
 */
function listEnv(name: string, accept: (entry: string) => boolean): string[] {
    const out: string[] = [];
    (process.env[name] ?? '').split(',').forEach((raw, index) => {
        const entry = raw.trim();
        if (!entry) return;
        if (accept(entry)) out.push(entry);
        else log.warn('%s entry %d is malformed and was ignored', name, index + 1);
    });
    return out;
}

export function loadConfig(): ChannelBotConfig {
    const telegramToken = process.env.TELEGRAM_BOT_TOKEN;
    if (!telegramToken) {
        throw new Error(
            'TELEGRAM_BOT_TOKEN is required. Create a bot via @BotFather and set the env var.',
        );
    }

    const channelId = (process.env.CHANNEL_ID ?? '').trim();
    if (!channelId) {
        throw new Error(
            'CHANNEL_ID is required. Set it to @your_channel_name or the numeric chat ID.',
        );
    }

    if (!/^(@[A-Za-z0-9_]{4,}|-?\d+)$/.test(channelId)) {
        throw new Error(
            `CHANNEL_ID="${channelId}" is neither a @channel_name nor a numeric chat ID.`,
        );
    }

    const solanaRpcUrl =
        process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
    // The URL is never echoed: RPC endpoints carry API keys in the path or query.
    if (!isHttpUrl(solanaRpcUrl)) {
        throw new Error('SOLANA_RPC_URL is not a valid http(s) URL.');
    }

    // Comma-separated fallback RPC URLs; the primary always comes first.
    const extraUrls = (process.env.SOLANA_RPC_URLS ?? '')
        .split(',').map((s) => s.trim()).filter(Boolean);
    extraUrls.forEach((url, index) => {
        if (!isHttpUrl(url)) {
            throw new Error(`SOLANA_RPC_URLS entry ${index + 1} is not a valid http(s) URL.`);
        }
    });
    const solanaRpcUrls = [solanaRpcUrl, ...extraUrls.filter((u) => u !== solanaRpcUrl)];

    const solanaWsUrls = resolveWsUrls(solanaRpcUrls);
    const solanaWsUrl = solanaWsUrls[0];

    const pollIntervalSeconds = positiveNumberEnv('POLL_INTERVAL_SECONDS', 30, { integer: true });

    const rawLogLevel = (process.env.LOG_LEVEL || 'info').trim().toLowerCase();
    if (!(LOG_LEVELS as readonly string[]).includes(rawLogLevel)) {
        throw new Error(`LOG_LEVEL="${process.env.LOG_LEVEL}" is not a level. Use one of: ${LOG_LEVELS.join(', ')}.`);
    }
    const logLevel = rawLogLevel as ChannelBotConfig['logLevel'];

    const rawProfile = (process.env.FEED_PROFILE ?? '').trim();
    let profile: FeedProfileName | undefined;
    if (rawProfile) {
        if (!(rawProfile in FEED_PROFILES)) {
            throw new Error(
                `FEED_PROFILE=${rawProfile} is not a feed. Use one of: ${Object.keys(FEED_PROFILES).join(', ')}.`,
            );
        }
        profile = rawProfile as FeedProfileName;
    }

    // A profile wins over individual toggles on purpose: the toggles are how a
    // feed drifts one variable at a time until it posts things its channel is
    // not for. With a profile set, the FEED_* variables are ignored.
    const feed = profile
        ? { ...FEED_PROFILES[profile] }
        : {
            claims: (process.env.FEED_CLAIMS || 'true').toLowerCase() === 'true',
            creatorClaims: (process.env.FEED_CREATOR_CLAIMS || 'false').toLowerCase() === 'true',
            feeDistributions: (process.env.FEED_FEE_DISTRIBUTIONS || 'false').toLowerCase() === 'true',
            graduations: (process.env.FEED_GRADUATIONS || 'false').toLowerCase() === 'true',
            launches: (process.env.FEED_LAUNCHES || 'false').toLowerCase() === 'true',
            whales: (process.env.FEED_WHALES || 'false').toLowerCase() === 'true',
        };

    const requireGithub = (process.env.REQUIRE_GITHUB || 'true').toLowerCase() === 'true';

    const whaleThresholdSol = positiveNumberEnv('WHALE_THRESHOLD_SOL', 10);

    const affiliates = {
        axiom: process.env.AXIOM_REF ?? 'nich',
        gmgn:  process.env.GMGN_REF  ?? 'nichxbt',
        padre: process.env.PADRE_REF  ?? 'nichxbt',
        fomo:  process.env.FOMO_REF  ?? 'nichxbt',
    };

    const alertChatId = (process.env.ALERT_CHAT_ID ?? '').trim() || undefined;

    const adminUserIds = listEnv('ADMIN_USER_IDS', (s) => /^\d+$/.test(s) && Number(s) > 0)
        .map(Number);

    // Webhooks are POSTed with fetch, which only speaks http(s).
    const webhookUrls = listEnv('WEBHOOK_URLS', isHttpUrl);

    const milestones = (process.env.PERFORMANCE_MILESTONES ?? '2,5,10,25,50,100')
        .split(',')
        .map((s) => Number.parseFloat(s.trim()))
        .filter((n) => Number.isFinite(n) && n > 1)
        .sort((a, b) => a - b);

    const performance = {
        collapsePct: positiveNumberEnv('PERFORMANCE_COLLAPSE_PCT', 80, { max: 100 }),
        enabled: (process.env.PERFORMANCE_UPDATES || 'true').toLowerCase() === 'true',
        milestones: milestones.length > 0 ? milestones : [2, 5, 10, 25, 50, 100],
        windowHours: positiveNumberEnv('PERFORMANCE_WINDOW_HOURS', 24),
    };

    return {
        adminUserIds,
        affiliates,
        alertChatId,
        channelId,
        performance,
        profile,
        feed,
        logLevel,
        pollIntervalSeconds,
        requireGithub,
        solanaRpcUrl,
        solanaRpcUrls,
        solanaWsUrl,
        solanaWsUrls,
        telegramToken,
        webhookSecret: process.env.WEBHOOK_SECRET || undefined,
        webhookUrls,
        whaleThresholdSol,
    };
}
