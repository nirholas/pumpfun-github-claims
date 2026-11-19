/**
 * PumpFun Channel Bot — Delivery Diagnostics
 *
 * Telegram rejects a post for a handful of very different reasons, and the
 * raw grammY error is a stack trace that says none of them clearly. This
 * module turns a delivery failure into a verdict plus the exact fix, so an
 * operator reading the logs (or /health) knows what to do instead of what
 * broke.
 *
 * The preflight check runs at boot: a bot that cannot reach its channel
 * should say so on line one, not after the first missed event.
 */

import { GrammyError, type Api } from 'grammy';

import { log } from './logger.js';

/** Telegram's limit on a photo caption, counted after HTML entities are parsed. */
export const TELEGRAM_CAPTION_LIMIT = 1024;

/**
 * Length of Telegram HTML as Telegram counts it: tags removed, the entities
 * esc() writes decoded, in UTF-16 code units (which is what String#length is).
 */
export function telegramTextLength(html: string): number {
    return html
        .replace(/<[^>]*>/g, '')
        .replace(/&(lt|gt|quot|amp);/g, 'x')
        .length;
}

/** Telegram's limit on a text message, counted the same way. */
export const TELEGRAM_MESSAGE_LIMIT = 4096;

/** True when every opening tag in `html` has its closing tag. */
function tagsBalanced(html: string): boolean {
    const opens = html.match(/<(?!\/)[a-z]+[\s>]/gi)?.length ?? 0;
    const closes = html.match(/<\/[a-z]+>/gi)?.length ?? 0;
    return opens === closes;
}

/**
 * Trim a card to Telegram's message limit by dropping whole lines from the
 * end. Telegram rejects an over-long message outright, which would lose the
 * card. The cut is made only where every tag is closed: a bio or token name
 * containing a newline can spread one element over two lines.
 */
export function fitTelegramMessage(html: string, limit = TELEGRAM_MESSAGE_LIMIT): string {
    if (telegramTextLength(html) <= limit) return html;
    const lines = html.split('\n');
    const marker = '…';
    const fits = () => telegramTextLength(lines.join('\n')) + 1 + marker.length <= limit;
    while (lines.length > 1 && (!fits() || !tagsBalanced(lines.join('\n')))) {
        lines.pop();
    }
    const kept = lines.join('\n');
    // A single line longer than the limit has no safe cut point; leave it to Telegram.
    return telegramTextLength(kept) + 1 + marker.length > limit ? kept : `${kept}\n${marker}`;
}

/**
 * How long to wait before retrying a failed Telegram call, or null when the
 * call must not be retried.
 *
 * Only an answer from Telegram itself is retried: 429 after the retry_after it
 * names, 5xx after a short backoff. A network failure is not, because the
 * request may have been delivered before the connection dropped and Telegram
 * offers no idempotency key; the outbox replays it instead. This used to be a
 * substring match on the error text, so any description containing "500" (an
 * amount, a chat id) counted as a server error.
 */
export function telegramRetryDelayMs(err: unknown, attempt: number): number | null {
    if (!(err instanceof GrammyError)) return null;
    if (err.error_code === 429) {
        const retryAfter = err.parameters?.retry_after;
        return typeof retryAfter === 'number' && retryAfter >= 0
            ? (retryAfter + 1) * 1000
            : (attempt + 1) * 2000;
    }
    if (err.error_code >= 500) return (attempt + 1) * 2000;
    return null;
}

/** Run a Telegram call, retrying what telegramRetryDelayMs allows up to `maxRetries` times. */
export async function withTelegramRetry<T>(
    fn: () => Promise<T>,
    maxRetries = 3,
    sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<T> {
    for (let attempt = 0; ; attempt++) {
        try {
            return await fn();
        } catch (err: unknown) {
            const delay = attempt < maxRetries ? telegramRetryDelayMs(err, attempt) : null;
            if (delay === null) throw err;
            const code = err instanceof GrammyError ? err.error_code : '?';
            log.warn('Telegram %s — retry %d/%d in %dms', code, attempt + 1, maxRetries, delay);
            await sleep(delay);
        }
    }
}

export type DeliveryFault =
    | 'not_a_member'
    | 'chat_not_found'
    | 'no_permission'
    | 'blocked'
    | 'rate_limited'
    | 'transient'
    /** Telegram refused this message's content; the channel itself is fine. */
    | 'rejected'
    | 'unknown';

/** Bad Request descriptions that are about one message, not the channel. */
const MESSAGE_REJECTIONS = [
    "can't parse entities",
    'message is too long',
    'message text is empty',
    'caption is too long',
    'wrong http url',
    'wrong file identifier',
    'button_url_invalid',
];

export interface DeliveryVerdict {
    fault: DeliveryFault;
    /** True when retrying the same call later could succeed on its own. */
    retryable: boolean;
    /** One-line operator instruction. Empty when no action is needed. */
    fix: string;
}

/** Classify a Telegram delivery error into a fault plus the fix for it. */
export function classifyDeliveryError(err: unknown, channelId: string): DeliveryVerdict {
    const description = String(
        (err as { description?: string })?.description ?? (err as Error)?.message ?? err,
    ).toLowerCase();

    if (description.includes('not a member') || description.includes('bot was kicked')) {
        return {
            fault: 'not_a_member',
            retryable: false,
            fix: `Add the bot to ${channelId} and grant it post rights (Telegram → group → Add members → the bot, then promote it to admin).`,
        };
    }
    if (description.includes('chat not found')) {
        return {
            fault: 'chat_not_found',
            retryable: false,
            fix: `CHANNEL_ID=${channelId} does not resolve. Check the @username or use the numeric -100… chat ID.`,
        };
    }
    if (description.includes('not enough rights') || description.includes('need administrator')
        || description.includes('have no rights')) {
        return {
            fault: 'no_permission',
            retryable: false,
            fix: `The bot is in ${channelId} but cannot post. Promote it to admin with "Send Messages" (and "Send Photos" for cards).`,
        };
    }
    if (description.includes('blocked') || description.includes('bot was blocked')) {
        return { fault: 'blocked', retryable: false, fix: `The bot is blocked in ${channelId}. Unblock it to resume posting.` };
    }
    if (MESSAGE_REJECTIONS.some((needle) => description.includes(needle))) {
        return { fault: 'rejected', retryable: false, fix: '' };
    }
    if (description.includes('too many requests') || description.includes('429')) {
        return { fault: 'rate_limited', retryable: true, fix: '' };
    }
    if (/50[0234]/.test(description) || description.includes('timeout') || description.includes('network')) {
        return { fault: 'transient', retryable: true, fix: '' };
    }
    return { fault: 'unknown', retryable: true, fix: '' };
}

/**
 * Thrown by the posting helpers once a failure has already been classified
 * and logged. Callers rethrow-and-catch around posting for control flow, so
 * without this marker every handler logs the same failure a second time as a
 * raw stack trace, which is exactly the noise the reporter exists to remove.
 */
export class DeliveryFailedError extends Error {
    readonly verdict: DeliveryVerdict;

    constructor(verdict: DeliveryVerdict, cause: unknown) {
        super(`Channel delivery failed (${verdict.fault})`);
        this.name = 'DeliveryFailedError';
        this.verdict = verdict;
        this.cause = cause;
    }
}

/** True when this error was already classified and logged by the reporter. */
export function isReportedDelivery(err: unknown): boolean {
    return err instanceof DeliveryFailedError;
}

/** True when Telegram refused a post for its own content, so resending it cannot succeed. */
export function isRejectedDelivery(err: unknown): boolean {
    return err instanceof DeliveryFailedError && err.verdict.fault === 'rejected';
}

export interface ChannelAccess {
    ok: boolean;
    fault?: DeliveryFault;
    fix?: string;
}

/**
 * Telegram answers getChatMember with "member list is inaccessible" when the
 * caller is not an administrator of the chat. The string matches none of the
 * classifier's branches, so on its own it lands in the retryable `unknown`
 * bucket.
 */
function isMemberListInaccessible(err: unknown): boolean {
    const description = String(
        (err as { description?: string })?.description ?? (err as Error)?.message ?? err,
    ).toLowerCase();
    return description.includes('member list is inaccessible');
}

/** The chat's type, or undefined when it cannot be read. Never throws. */
async function chatTypeOf(api: Api, channelId: string): Promise<string | undefined> {
    try {
        return (await api.getChat(channelId)).type;
    } catch {
        return undefined;
    }
}

/**
 * Verify at boot that the bot can actually post to its channel.
 * Never throws: a preflight that cannot run must not stop the feed.
 */
export async function verifyChannelAccess(api: Api, channelId: string, botId: number): Promise<ChannelAccess> {
    try {
        const member = await api.getChatMember(channelId, botId);
        const status = member.status;
        if (status === 'left' || status === 'kicked') {
            const verdict = classifyDeliveryError({ description: 'bot is not a member' }, channelId);
            return { ok: false, fault: verdict.fault, fix: verdict.fix };
        }
        if (status === 'restricted' && member.can_send_messages === false) {
            const verdict = classifyDeliveryError({ description: 'not enough rights' }, channelId);
            return { ok: false, fault: verdict.fault, fix: verdict.fix };
        }
        return { ok: true };
    } catch (err) {
        const verdict = classifyDeliveryError(err, channelId);
        // "member list is inaccessible" means the bot is not an admin. In a
        // channel that is decisive rather than inconclusive: a non-admin bot
        // cannot post there at all. Left in the retryable `unknown` bucket it
        // boots the feed logging "Channel access verified" and then silently
        // drops every event, which is the state @pumpfunclaims was in after
        // its bot was demoted. A group is different (a non-admin member can
        // still post), so only a channel converts the fault.
        if (verdict.fault === 'unknown' && isMemberListInaccessible(err)) {
            if ((await chatTypeOf(api, channelId)) === 'channel') {
                const demoted = classifyDeliveryError({ description: 'not enough rights' }, channelId);
                return { ok: false, fault: demoted.fault, fix: demoted.fix };
            }
        }
        // A transient probe failure is not proof of a broken channel.
        if (verdict.retryable || verdict.fault === 'rejected') {
            log.warn('Channel preflight inconclusive (%s) — continuing', verdict.fault);
            return { ok: true };
        }
        return { ok: false, fault: verdict.fault, fix: verdict.fix };
    }
}

/**
 * Logs a delivery failure once per fault class, so a persistent
 * misconfiguration produces one actionable line instead of a stack trace
 * per event.
 */
export class DeliveryReporter {
    private reported = new Map<DeliveryFault, number>();
    private channelId: string;
    /** Consecutive failures since the last success. */
    failures = 0;
    /** Most recent unrecoverable fault, surfaced in /health and /status. */
    lastFault?: DeliveryFault;
    lastFix?: string;

    constructor(channelId: string) {
        this.channelId = channelId;
    }

    report(err: unknown): DeliveryVerdict {
        const verdict = classifyDeliveryError(err, this.channelId);
        this.failures++;
        // One unsendable message says nothing about the channel, so it must
        // not mark delivery blocked (which degrades /health and pages the
        // watchdog).
        if (!verdict.retryable && verdict.fault !== 'rejected') {
            this.lastFault = verdict.fault;
            this.lastFix = verdict.fix;
        }
        const seen = this.reported.get(verdict.fault) ?? 0;
        this.reported.set(verdict.fault, seen + 1);
        if (seen === 0) {
            if (verdict.fix) {
                log.error('Cannot post to %s (%s). FIX: %s', this.channelId, verdict.fault, verdict.fix);
            } else {
                log.error('Post to %s failed (%s): %s', this.channelId, verdict.fault, err);
            }
        } else if (seen === 1 || (seen + 1) % 25 === 0) {
            log.warn('Still cannot post to %s (%s) — %d failures so far. FIX: %s',
                this.channelId, verdict.fault, seen + 1, verdict.fix || 'see the first error above');
        }
        return verdict;
    }

    recordSuccess(): void {
        if (this.failures > 0) {
            log.info('Channel delivery recovered after %d failure(s)', this.failures);
        }
        this.failures = 0;
        this.lastFault = undefined;
        this.lastFix = undefined;
        this.reported.clear();
    }

    get healthy(): boolean {
        return this.lastFault === undefined;
    }
}
