// src/estimator.js
// Metrics recording + ETA estimation.
//
// Two modes:
//   estimateJobTime()    – static estimate at job creation (queue + throughput model)
//   computeDynamicETA()  – live estimate after each chunk, uses rolling averages + TPD state

import fs    from 'node:fs/promises';
import path  from 'node:path';
import { CONFIG, getRateLimits } from './config.js';
import { getMetadata }           from './jobManager.js';
import { getTPDRemaining }       from './rateLimiter.js';
import { keyManager }            from './keyManager.js';

const METRICS_FILE = CONFIG.METRICS_FILE;

const DEFAULT_METRICS = { models: {} };

// ─────────────────────────────────────────────────────────
// Metrics persistence
// ─────────────────────────────────────────────────────────

export async function loadMetrics() {
    try {
        const raw = await fs.readFile(METRICS_FILE, 'utf8');
        return JSON.parse(raw);
    } catch {
        return DEFAULT_METRICS;
    }
}

/**
 * Update rolling averages for a model after a chunk completes.
 * Uses exponential moving average (α = 0.2).
 *
 * @param {string} modelKey
 * @param {number} latencyMs
 * @param {number} tokens
 */
export async function recordMetrics(modelKey, latencyMs, tokens) {
    // BUG-008 fix: ensure data dir exists before writing
    await fs.mkdir(path.dirname(METRICS_FILE), { recursive: true });

    const metrics = await loadMetrics();

    const existing = metrics.models[modelKey] ?? {
        avgLatencyMs:         latencyMs,
        avgTokensPerRequest:  tokens,
        sampleCount:          0,
    };

    const α = 0.2;
    existing.avgLatencyMs        = existing.avgLatencyMs        * (1 - α) + latencyMs * α;
    existing.avgTokensPerRequest = existing.avgTokensPerRequest * (1 - α) + tokens    * α;
    existing.sampleCount         = (existing.sampleCount ?? 0) + 1;
    existing.lastUpdated         = new Date().toISOString();

    metrics.models[modelKey] = existing;

    await fs.writeFile(METRICS_FILE, JSON.stringify(metrics, null, 2), 'utf8');
}

// ─────────────────────────────────────────────────────────
// Static estimate (used at POST /job time)
// ─────────────────────────────────────────────────────────

/**
 * Estimate total job time before it starts.
 * Uses rolling metrics if available, falls back to conservative defaults.
 *
 * @param {number} totalChunks
 * @param {number} queueBacklogSeconds  - estimated backlog ahead in queue
 * @param {string} modelKey
 * @returns {Promise<number>}  seconds
 */
export async function estimateJobTime(totalChunks, queueBacklogSeconds = 0, modelKey) {
    const metrics = await loadMetrics();

    const m = metrics.models[modelKey] ?? {
        avgLatencyMs:        2500,
        avgTokensPerRequest: 2000,
    };

    const { RPM, TPM, TPD } = getRateLimits(modelKey);
    const avgTokens = m.avgTokensPerRequest;

    // Three throughput constraints — worst one dominates
    const latencyTimeSec = Math.ceil((totalChunks * m.avgLatencyMs) / 1000);
    const rpmTimeSec     = Math.ceil((totalChunks / RPM) * 60);
    const tpmTimeSec     = Math.ceil(((totalChunks * avgTokens) / TPM) * 60);

    const jobTimeSec = Math.max(latencyTimeSec, rpmTimeSec, tpmTimeSec);

    // TPD sanity check: warn if job alone would exceed TPD
    const totalTokens = totalChunks * avgTokens;
    if (totalTokens > TPD) {
        console.warn(
            `[Estimator] Job needs ~${totalTokens} tokens but TPD=${TPD} — ` +
            `will require key rotation`
        );
    }

    return queueBacklogSeconds + jobTimeSec;
}

// ─────────────────────────────────────────────────────────
// Dynamic ETA (called after each chunk)
// ─────────────────────────────────────────────────────────

/**
 * Recompute remaining ETA for an in-progress job.
 * Takes into account:
 *   - Live rolling averages from metrics.json
 *   - Remaining chunk count
 *   - Current TPD budget across all keys
 *
 * @param {string} jobId
 * @param {string} model
 * @returns {Promise<number>}  seconds remaining
 */
export async function computeDynamicETA(jobId, model) {
    const meta = await getMetadata(jobId);
    const remainingChunks = meta.totalChunks - meta.completedChunks;

    if (remainingChunks <= 0) return 0;

    const metrics = await loadMetrics();
    const m = metrics.models[model] ?? {
        avgLatencyMs:        2500,
        avgTokensPerRequest: 2000,
    };

    const { RPM, TPM } = getRateLimits(model);
    const avgTokens = m.avgTokensPerRequest;

    // Base throughput constraints
    const latencyTimeSec = Math.ceil((remainingChunks * m.avgLatencyMs) / 1000);
    const rpmTimeSec     = Math.ceil((remainingChunks / RPM) * 60);
    const tpmTimeSec     = Math.ceil(((remainingChunks * avgTokens) / TPM) * 60);
    const baseSec        = Math.max(latencyTimeSec, rpmTimeSec, tpmTimeSec);

    // TPD penalty: check if remaining work fits in today's budget
    let tpdPenaltySec = 0;
    const totalTokensNeeded = remainingChunks * avgTokens;
    const keyStatus = keyManager.getStatus();
    const availableKeys = keyStatus.filter((k) => !k.exhausted);

    if (availableKeys.length === 0) {
        // All keys exhausted — large penalty (caller may also see TPDExhaustedError)
        tpdPenaltySec = 3600;
    } else {
        // Sum available TPD across non-exhausted keys
        const totalTpdAvailable = availableKeys.reduce((sum, k) => {
            return sum + getTPDRemaining(model, k.index);
        }, 0);

        if (totalTokensNeeded > totalTpdAvailable) {
            // Job will outstrip today's budget — add buffer for next-day reset
            tpdPenaltySec = 3600;
        }
    }

    return baseSec + tpdPenaltySec;
}