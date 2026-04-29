// src/keyManager.js
// Multi-key state machine for TPD-based API key rotation.
//
// Key rule (from Groq docs):
//   Rate limits are per ORGANIZATION, not per API key.
//   Keys from the SAME org share one TPD pool.
//   Keys from DIFFERENT orgs have independent pools.
//
// Usage: populate GROQ_API_KEYS with keys from distinct orgs
// to get independent TPD budgets.

import { CONFIG } from './config.js';

// ─────────────────────────────────────────────────────────
// Custom error — signals the worker to pause/re-enqueue
// ─────────────────────────────────────────────────────────

export class TPDExhaustedError extends Error {
    /**
     * @param {string} message
     * @param {number} resetsAt  - Unix ms timestamp of earliest key reset
     */
    constructor(message, resetsAt) {
        super(message);
        this.name = 'TPDExhaustedError';
        this.resetsAt = resetsAt;
    }
}

// ─────────────────────────────────────────────────────────
// KeyManager (singleton)
// ─────────────────────────────────────────────────────────

class KeyManager {
    constructor() {
        this.keys = CONFIG.GROQ_API_KEYS;

        if (this.keys.length === 0) {
            throw new Error(
                'No API keys configured. Set GROQ_API_KEYS (comma-separated) in .env'
            );
        }

        this.currentIndex = 0;

        // Map<keyIndex, resetTimestampMs>
        this._exhaustedUntil = new Map();
    }

    // ── Public API ───────────────────────────────────────

    /**
     * Returns the current active key and its index.
     * Searches for a non-exhausted key starting from currentIndex.
     * Throws TPDExhaustedError if all keys are exhausted.
     *
     * @returns {{ key: string, index: number }}
     */
    getCurrentKey() {
        const now = Date.now();

        for (let i = 0; i < this.keys.length; i++) {
            const idx = (this.currentIndex + i) % this.keys.length;
            const resetAt = this._exhaustedUntil.get(idx);

            if (!resetAt || now >= resetAt) {
                // Clear stale exhaustion record
                if (resetAt && now >= resetAt) {
                    this._exhaustedUntil.delete(idx);
                    console.log(`[KeyManager] Key[${idx}] TPD reset — available again`);
                }

                this.currentIndex = idx;
                return { key: this.keys[idx], index: idx };
            }
        }

        // All keys exhausted — find the earliest reset time
        const resetTimes = [...this._exhaustedUntil.values()];
        const earliestReset = Math.min(...resetTimes);
        const waitSec = Math.ceil((earliestReset - now) / 1000);

        throw new TPDExhaustedError(
            `All ${this.keys.length} API key(s) TPD-exhausted. ` +
            `Earliest reset in ${waitSec}s (${new Date(earliestReset).toISOString()})`,
            earliestReset
        );
    }

    /**
     * Mark a key as TPD-exhausted and advance to the next one.
     *
     * @param {number} keyIndex
     * @param {number} retryAfterMs  - milliseconds until this key resets
     */
    markExhausted(keyIndex, retryAfterMs) {
        const resetAt = Date.now() + retryAfterMs;
        this._exhaustedUntil.set(keyIndex, resetAt);

        console.log(
            `[KeyManager] Key[${keyIndex}] marked exhausted, ` +
            `resets at ${new Date(resetAt).toISOString()}`
        );

        // Advance current pointer past this key
        this.currentIndex = (keyIndex + 1) % this.keys.length;
    }

    /**
     * Status snapshot of all keys (safe to expose in API response).
     *
     * @returns {Array<{ index: number, active: boolean, exhausted: boolean, resetsAt: string|null }>}
     */
    getStatus() {
        const now = Date.now();

        return this.keys.map((_, idx) => {
            const resetAt = this._exhaustedUntil.get(idx);
            const exhausted = !!resetAt && now < resetAt;

            return {
                index:     idx,
                active:    this.currentIndex === idx,
                exhausted,
                resetsAt:  exhausted ? new Date(resetAt).toISOString() : null,
            };
        });
    }

    get keyCount() {
        return this.keys.length;
    }
}

// Singleton export
export const keyManager = new KeyManager();