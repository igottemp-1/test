// src/rateLimiter.js
// Per-(keyIndex, model) rate limiter: RPM + TPM (sliding windows) + TPD (daily counter).
//
// Bucket key: `${keyIndex}::${model}`
// Each org/key gets independent windows so rotating keys doesn't bleed state.

import { getRateLimits } from './config.js';

// Map<bucketKey, BucketState>
const buckets = new Map();

// ─────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────

/** Next UTC midnight in ms */
function nextMidnightUTC() {
    const now = new Date();
    return Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate() + 1   // tomorrow midnight
    );
}

function createBucket(limits) {
    return {
        limits,

        // Sliding 60-second windows
        requestWindow: [], // [{ timestamp }]
        tokenWindow:   [], // [{ timestamp, tokens }]

        // Daily counters — reset at UTC midnight
        tpdUsed:    0,
        tpdResetAt: nextMidnightUTC(),
        rpdUsed:    0,
        rpdResetAt: nextMidnightUTC(),

        // Last-known server-side remaining (from headers)
        remainingTokens:   0,
        remainingRequests: 0,
    };
}

function bucketKey(model, keyIndex) {
    return `${keyIndex}::${model}`;
}

function getBucket(model, keyIndex) {
    const key = bucketKey(model, keyIndex);
    if (!buckets.has(key)) {
        const limits = getRateLimits(model);
        buckets.set(key, createBucket(limits));
    }
    return buckets.get(key);
}

/** Drop entries older than 60 seconds from a sliding window */
function pruneWindow(window) {
    const cutoff = Date.now() - 60_000;
    while (window.length && window[0].timestamp < cutoff) {
        window.shift();
    }
}

/** Reset daily counters if UTC midnight has passed */
function checkDailyReset(bucket) {
    const now = Date.now();
    if (now >= bucket.tpdResetAt) {
        bucket.tpdUsed    = 0;
        bucket.rpdUsed    = 0;
        bucket.tpdResetAt = nextMidnightUTC();
        bucket.rpdResetAt = nextMidnightUTC();
    }
}

function sleep(ms) {
    return new Promise((res) => setTimeout(res, ms));
}

/**
 * Calculate how long to wait before the next request is allowed.
 * Only checks TPM and RPM (minute-level constraints).
 * TPD is handled by KeyManager (key rotation), not by sleeping.
 *
 * @returns {number} ms to wait (0 = ready)
 */
function getMinuteWait(bucket, estimatedTokens) {
    const now = Date.now();
    const { RPM, TPM } = bucket.limits;

    // RPM constraint
    if (bucket.requestWindow.length >= RPM) {
        return bucket.requestWindow[0].timestamp + 60_000 - now;
    }

    // TPM constraint
    const usedTPM = bucket.tokenWindow.reduce((s, e) => s + e.tokens, 0);

    if (usedTPM + estimatedTokens > TPM) {
        let overflow = usedTPM + estimatedTokens - TPM;
        for (const entry of bucket.tokenWindow) {
            overflow -= entry.tokens;
            if (overflow <= 0) {
                return entry.timestamp + 60_000 - now;
            }
        }
    }

    return 0;
}

// ─────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────

/**
 * Wait until TPM/RPM capacity is available for this (model, key).
 * Does NOT check TPD — that is handled by KeyManager rotation.
 *
 * @param {string} model
 * @param {number} keyIndex
 * @param {number} estimatedTokens
 */
export async function waitForCapacity(model, keyIndex, estimatedTokens) {
    const bucket = getBucket(model, keyIndex);

    while (true) {
        checkDailyReset(bucket);
        pruneWindow(bucket.requestWindow);
        pruneWindow(bucket.tokenWindow);

        const waitMs = getMinuteWait(bucket, estimatedTokens);
        if (waitMs <= 0) return;

        console.log(
            `[RateLimit][Key${keyIndex}][${model}] ` +
            `waiting ${Math.ceil(waitMs / 1000)}s (TPM/RPM window)`
        );

        await sleep(Math.max(waitMs, 200));
    }
}

/**
 * Record a dispatched request in all windows.
 * Call AFTER waitForCapacity, BEFORE fetch.
 *
 * @param {string} model
 * @param {number} keyIndex
 * @param {number} tokens
 */
export function recordRequest(model, keyIndex, tokens) {
    const bucket = getBucket(model, keyIndex);
    const now = Date.now();

    bucket.requestWindow.push({ timestamp: now });
    bucket.tokenWindow.push({ timestamp: now, tokens });
    bucket.tpdUsed += tokens;
    bucket.rpdUsed += 1;
}

/**
 * How many TPD tokens remain for this (model, key) today.
 * Used by ETA estimator.
 *
 * @param {string} model
 * @param {number} keyIndex
 * @returns {number}
 */
export function getTPDRemaining(model, keyIndex) {
    const bucket = getBucket(model, keyIndex);
    checkDailyReset(bucket);
    return Math.max(0, bucket.limits.TPD - bucket.tpdUsed);
}

/**
 * Sync remaining-tokens/requests from Groq response headers.
 * These are more accurate than our local estimates.
 *
 * @param {string} model
 * @param {number} keyIndex
 * @param {Headers} headers
 */
export function syncFromHeaders(model, keyIndex, headers) {
    const bucket = getBucket(model, keyIndex);

    const remTokens   = headers.get('x-ratelimit-remaining-tokens');
    const remRequests = headers.get('x-ratelimit-remaining-requests');

    if (remTokens   !== null) bucket.remainingTokens   = Number(remTokens);
    if (remRequests !== null) bucket.remainingRequests = Number(remRequests);
}

/**
 * Handle a TPM/RPM 429 by sleeping retry-after seconds.
 * NOT called for TPD 429s — those go to KeyManager.
 *
 * @param {Headers} headers
 */
export async function handleTPMRateLimitResponse(headers) {
    const retryAfter = headers.get('retry-after');
    const waitSec = retryAfter ? Number(retryAfter) : 10;

    console.log(`[RateLimit] 429 (TPM/RPM) — waiting ${waitSec}s then retrying`);
    await sleep(waitSec * 1000);
}

/**
 * Debug snapshot for a specific (model, key) bucket.
 *
 * @param {string} model
 * @param {number} keyIndex
 */
export function snapshot(model, keyIndex = 0) {
    const bucket = getBucket(model, keyIndex);
    checkDailyReset(bucket);
    pruneWindow(bucket.requestWindow);
    pruneWindow(bucket.tokenWindow);

    return {
        model,
        keyIndex,
        requestsInWindow: bucket.requestWindow.length,
        tokensInWindow:   bucket.tokenWindow.reduce((s, e) => s + e.tokens, 0),
        tpdUsed:          bucket.tpdUsed,
        tpdRemaining:     Math.max(0, bucket.limits.TPD - bucket.tpdUsed),
        rpdUsed:          bucket.rpdUsed,
        tpdResetAt:       new Date(bucket.tpdResetAt).toISOString(),
        serverRemaining: {
            tokens:   bucket.remainingTokens,
            requests: bucket.remainingRequests,
        },
        limits: bucket.limits,
    };
}