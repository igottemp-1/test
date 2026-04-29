// src/worker.js
// Queue worker loop.
//
// TPDExhaustedError flow:
//   → mark job 'paused' with resumeAt timestamp
//   → re-enqueue the job (goes to end of queue)
//   → worker continues processing other jobs
//   → when dequeued again, already-done chunks are skipped (idempotent)
//   → if keys still exhausted, loops again with REQUEUE_DELAY_MS backoff

import { dequeue, enqueue } from './queue.js';
import {
    getMetadata,
    updateMetadata,
    getChunk,
    updateChunk,
    saveOutput,
} from './jobManager.js';
import { processChunk } from './groqClient.js';
import { serialiseSRT } from './srtParser.js';
import { recordMetrics, computeDynamicETA } from './estimator.js';
import { estimateTokens, CONFIG } from './config.js';
import { TPDExhaustedError } from './keyManager.js';

let running = false;

// ─────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────

export function startWorker() {
    if (running) return;
    running = true;
    console.log('[Worker] Started');
    _loop();
}

export function stopWorker() {
    running = false;
    console.log('[Worker] Stop requested');
}

// ─────────────────────────────────────────────────────────
// Main loop
// ─────────────────────────────────────────────────────────

async function _loop() {
    while (running) {
        const jobId = await dequeue();

        if (jobId) {
            await _processJob(jobId).catch((err) => {
                console.error(`[Worker] Unhandled error in job ${jobId}:`, err.message);
            });
        } else {
            await sleep(CONFIG.POLL_INTERVAL_MS);
        }
    }
}

// ─────────────────────────────────────────────────────────
// Job processor
// ─────────────────────────────────────────────────────────

async function _processJob(jobId) {
    const existingMeta = await getMetadata(jobId);

    // If paused job was re-enqueued but keys are still exhausted,
    // wait briefly and re-enqueue again to avoid tight spin
    if (existingMeta.status === 'paused') {
        const resumeAt = existingMeta.resumeAt ? new Date(existingMeta.resumeAt).getTime() : 0;
        if (Date.now() < resumeAt) {
            const waitMs = Math.min(resumeAt - Date.now(), 60_000);
            console.log(
                `[Worker] Job ${jobId} still paused (resumes ~${existingMeta.resumeAt}) — ` +
                `waiting ${Math.ceil(waitMs / 1000)}s, then re-enqueueing`
            );
            await sleep(waitMs);
            await enqueue(jobId);
            return;
        }
    }

    console.log(`[Worker] Processing job ${jobId}`);

    await updateMetadata(jobId, {
        status: 'processing',
        startedAt: existingMeta.startedAt ?? new Date().toISOString(),
        resumeAt: null,
        error: null,
    });

    const meta = await getMetadata(jobId);
    const { totalChunks, task, context, model } = meta;

    try {
        for (let i = 0; i < totalChunks; i++) {
            await _processOneChunk(jobId, i, task, context, model, totalChunks);
        }

        await _finaliseJob(jobId, totalChunks);
    } catch (err) {
        if (err instanceof TPDExhaustedError) {
            // All API keys are TPD-exhausted.
            // Pause the job and re-enqueue it for when keys reset.
            console.warn(`[Worker] Job ${jobId} paused — all keys TPD-exhausted`);

            await updateMetadata(jobId, {
                status: 'paused',
                error: err.message,
                resumeAt: new Date(err.resetsAt).toISOString(),
            });

            // Small delay to avoid thrashing if other jobs also fail fast
            await sleep(CONFIG.REQUEUE_DELAY_MS);
            await enqueue(jobId);
        } else {
            console.error(`[Worker] Job ${jobId} failed:`, err.message);
            await updateMetadata(jobId, {
                status: 'failed',
                error: err.message,
                completedAt: new Date().toISOString(),
            });
        }
    }
}

// ─────────────────────────────────────────────────────────
// Chunk processor
// ─────────────────────────────────────────────────────────

async function _processOneChunk(jobId, chunkIndex, task, context, model, totalChunks) {
    const chunk = await getChunk(jobId, chunkIndex);

    // Idempotent — skip already-done chunks (supports resume after pause)
    if (chunk.status === 'done') {
        console.log(`[Worker] Chunk ${chunkIndex} already done — skipping`);
        return;
    }

    let lastError = null;

    for (let attempt = 0; attempt < CONFIG.MAX_RETRIES; attempt++) {
        if (attempt > 0) {
            const delayMs = CONFIG.RETRY_DELAYS_MS[attempt - 1] ?? 10_000;
            console.log(
                `[Worker] Retrying chunk ${chunkIndex} ` +
                `(attempt ${attempt}/${CONFIG.MAX_RETRIES}) in ${delayMs}ms`
            );
            await sleep(delayMs);
        }

        await updateChunk(jobId, chunkIndex, {
            status: 'processing',
            retryCount: attempt,
        });

        const t0 = Date.now();

        try {
            const outputBlocks = await processChunk(
                chunk.input, task, context, model, attempt
            );

            const latencyMs = Date.now() - t0;
            const tokenCount = estimateTokens(JSON.stringify(chunk.input));

            // Update rolling metrics (non-blocking on failure)
            await recordMetrics(model, latencyMs, tokenCount).catch(() => { });

            await updateChunk(jobId, chunkIndex, {
                status: 'done',
                output: outputBlocks,
                error: null,
            });

            // Update job progress + dynamic ETA
            const currentMeta = await getMetadata(jobId);
            const newCompleted = currentMeta.completedChunks + 1;
            const newETA = await computeDynamicETA(jobId, model).catch(() => null);

            await updateMetadata(jobId, {
                completedChunks: newCompleted,
                ...(newETA !== null && {
                    estimatedTime: newETA,
                    estimatedCompletedAt: new Date(Date.now() + newETA * 1000).toISOString(),
                }),
            });

            const progress = Math.round((newCompleted / totalChunks) * 100);
            console.log(
                `[Worker] Chunk ${chunkIndex}/${totalChunks - 1} done ` +
                `(${progress}%, ${latencyMs}ms, ETA ${newETA ?? '?'}s)`
            );

            return; // success — exit retry loop

        } catch (err) {
            // TPDExhaustedError must bubble up to _processJob, not be retried
            if (err instanceof TPDExhaustedError) throw err;

            lastError = err;
            console.warn(
                `[Worker] Chunk ${chunkIndex} attempt ${attempt} failed:`,
                err.message
            );

            await updateChunk(jobId, chunkIndex, {
                status: 'error',
                error: err.message,
                retryCount: attempt,
            });

            if (
                err.message.includes('Truncated') ||
                err.message.includes('non-JSON')
            ) {
                console.warn(
                    `[Worker] Chunk ${chunkIndex} JSON issue — ` +
                    `consider reducing MAX_BLOCKS_PER_CHUNK`
                );
            }
        }
    }

    throw new Error(
        `Chunk ${chunkIndex} failed after ${CONFIG.MAX_RETRIES} retries: ` +
        lastError?.message
    );
}

// ─────────────────────────────────────────────────────────
// Finalise
// ─────────────────────────────────────────────────────────

async function _finaliseJob(jobId, totalChunks) {
    let allBlocks = [];

    for (let i = 0; i < totalChunks; i++) {
        const chunk = await getChunk(jobId, i);
        if (Array.isArray(chunk.output)) {
            allBlocks.push(...chunk.output);
        }
    }

    allBlocks.sort((a, b) => a.id - b.id);

    // ─────────────────────────────
    // DETECT IF USER USED SKIPPED
    // ─────────────────────────────
    const hasSkipped = allBlocks.some(
        (b) => typeof b.text === 'string' &&
            b.text.trim().toUpperCase() === 'SKIPPED'
    );

    let processed = allBlocks;

    // ─────────────────────────────
    // APPLY FILTER ONLY IF USED
    // ─────────────────────────────
    if (hasSkipped) {
        processed = allBlocks.filter((b) => {
            if (!b.text) return false;
            return b.text.trim().toUpperCase() !== 'SKIPPED';
        });
    }

    // ─────────────────────────────
    // OPTIONAL: DEDUP
    // ─────────────────────────────
    const deduped = [];
    let prev = null;

    for (const b of processed) {
        const current = b.text.trim();
        if (current !== prev) {
            deduped.push(b);
            prev = current;
        }
    }

    // ─────────────────────────────
    // REINDEX ONLY IF FILTERED
    // ─────────────────────────────
    const finalBlocks = hasSkipped
        ? deduped.map((b, i) => ({
            id: i + 1,
            timestamp: b.timestamp,
            text: b.text.trim(),
        }))
        : deduped;

    const outputSRT = serialiseSRT(finalBlocks);

    await saveOutput(jobId, finalBlocks, outputSRT);

    await updateMetadata(jobId, {
        status: 'completed',
        completedAt: new Date().toISOString(),
        estimatedTime: 0,
        estimatedCompletedAt: new Date().toISOString(),
        resumeAt: null,
        error: null,
    });

    console.log(
        `[Worker] Job ${jobId} completed (${finalBlocks.length} blocks)`
    );
}
// ─────────────────────────────────────────────────────────

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}