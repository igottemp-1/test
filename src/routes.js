// src/routes.js

import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { parseSRT }                      from './srtParser.js';
import { chunkBlocks, estimateTotalTokens } from './chunker.js';
import {
    createJob,
    getMetadata,
    getOutput,
    getOutputSRT,
    jobExists,
} from './jobManager.js';
import { enqueue, peek }                 from './queue.js';
import { estimateJobTime }               from './estimator.js';
import { snapshot }                      from './rateLimiter.js';
import { keyManager }                    from './keyManager.js';
import {
    CONFIG,
    getModelConfig,
    estimateTotalRequestTokens,
} from './config.js';

const router = Router();

// ── POST /job ──────────────────────────────────────────────────────────────
router.post('/job', async (req, res) => {
    try {
        const rawSRT = req.body;

        if (!rawSRT || typeof rawSRT !== 'string' || rawSRT.trim().length === 0) {
            return res.status(400).json({ error: 'Request body must be non-empty SRT text' });
        }

        const model   = (req.query.model   ?? CONFIG.DEFAULT_MODEL).toString();
        const task    = (req.query.task    ?? 'Translate to English').toString();
        const context = (req.query.context ?? '').toString();

        // Validate model
        try {
            getModelConfig(model);
        } catch {
            return res.status(400).json({ error: `Unsupported model: ${model}` });
        }

        // Parse SRT
        const blocks = parseSRT(rawSRT);

        if (blocks.length === 0) {
            return res.status(400).json({ error: 'No valid SRT blocks found in input' });
        }

        if (blocks.length > 5000) {
            return res.status(413).json({ error: 'Too many subtitle blocks (max 5000)' });
        }

        // Chunk
        const chunks = chunkBlocks(blocks, model);

        const inputTokens     = estimateTotalTokens(blocks);
        const estimatedTokens = estimateTotalRequestTokens(inputTokens);

        // Queue backlog ETA — sum actual estimatedTime from queued job metadata
        // (BUG-007 fix: replaces the hardcoded queue.length * 30)
        const queuedIds         = await peek();
        const queueBacklogSec   = await _sumQueueBacklog(queuedIds);

        const estimatedTime = await estimateJobTime(chunks.length, queueBacklogSec, model);

        // Create job
        const jobId = uuidv4();

        await createJob(jobId, blocks, chunks, task, context, estimatedTime, model);
        await enqueue(jobId);

        console.log(
            `[Route] POST /job id=${jobId} blocks=${blocks.length} ` +
            `chunks=${chunks.length} tokens≈${estimatedTokens} eta=${estimatedTime}s`
        );

        return res.status(202).json({
            jobId,
            totalBlocks:          blocks.length,
            totalChunks:          chunks.length,
            estimatedTokens,
            estimatedTime,
            estimatedCompletedAt: new Date(Date.now() + estimatedTime * 1000).toISOString(),
        });
    } catch (err) {
        console.error('[Route] POST /job error:', err);
        return res.status(500).json({ error: err.message });
    }
});

// ── GET /job/:id ───────────────────────────────────────────────────────────
router.get('/job/:id', async (req, res) => {
    try {
        const { id } = req.params;

        if (!(await jobExists(id))) {
            return res.status(404).json({ error: 'Job not found' });
        }

        const meta     = await getMetadata(id);
        const progress = meta.totalChunks > 0
            ? Math.round((meta.completedChunks / meta.totalChunks) * 100)
            : 0;

        return res.json({
            jobId:                meta.jobId,
            status:               meta.status,
            progress,
            completedChunks:      meta.completedChunks,
            totalChunks:          meta.totalChunks,
            estimatedTime:        meta.estimatedTime,
            estimatedCompletedAt: meta.estimatedCompletedAt ?? null,
            resumeAt:             meta.resumeAt             ?? null,
            createdAt:            meta.createdAt,
            startedAt:            meta.startedAt,
            completedAt:          meta.completedAt,
            error:                meta.error ?? null,
        });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// ── GET /job/:id/result ────────────────────────────────────────────────────
router.get('/job/:id/result', async (req, res) => {
    try {
        const { id } = req.params;

        if (!(await jobExists(id))) {
            return res.status(404).json({ error: 'Job not found' });
        }

        const meta = await getMetadata(id);

        if (meta.status !== 'completed') {
            return res.status(409).json({
                error:    `Job is not completed yet (status: ${meta.status})`,
                status:   meta.status,
                progress: meta.totalChunks
                    ? Math.round((meta.completedChunks / meta.totalChunks) * 100)
                    : 0,
                resumeAt: meta.resumeAt ?? null,
            });
        }

        const output = await getOutput(id);

        return res.json({ jobId: id, status: 'completed', output });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// ── GET /job/:id/srt ───────────────────────────────────────────────────────
router.get('/job/:id/srt', async (req, res) => {
    try {
        const { id } = req.params;

        if (!(await jobExists(id))) {
            return res.status(404).json({ error: 'Job not found' });
        }

        const meta = await getMetadata(id);

        if (meta.status !== 'completed') {
            return res.status(409).json({
                error:    `Job is not completed yet (status: ${meta.status})`,
                resumeAt: meta.resumeAt ?? null,
            });
        }

        const srt = await getOutputSRT(id);

        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${id}.srt"`);

        return res.send(srt);
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// ── GET /health ────────────────────────────────────────────────────────────
router.get('/health', (req, res) => {
    try {
        const model = (req.query.model ?? CONFIG.DEFAULT_MODEL).toString();

        try {
            getModelConfig(model);
        } catch {
            return res.status(400).json({ error: `Unsupported model: ${model}` });
        }

        // Snapshot all keys for this model
        const keyStatus  = keyManager.getStatus();
        const snapshots  = keyStatus.map((k) => ({
            ...snapshot(model, k.index),
            exhausted: k.exhausted,
            resetsAt:  k.resetsAt,
        }));

        return res.json({
            ok:       true,
            keyCount: keyManager.keyCount,
            keys:     keyStatus,
            rateLimiters: snapshots,
        });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// ── GET /models ────────────────────────────────────────────────────────────
router.get('/models', (_req, res) => {
    const models = Object.entries(CONFIG.MODEL_CONFIG).map(([id, cfg]) => ({
        id,
        context:   cfg.context,
        maxOutput: cfg.maxOutput,
        RPM:       cfg.RPM,
        RPD:       cfg.RPD,
        TPM:       cfg.TPM,
        TPD:       cfg.TPD,
    }));

    return res.json({ models });
});

// ─────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────

/**
 * Sum estimatedTime from all queued job metadata.
 * Falls back to 30s per job if metadata is unreadable (BUG-007 fix).
 *
 * @param {string[]} queuedIds
 * @returns {Promise<number>} seconds
 */
async function _sumQueueBacklog(queuedIds) {
    if (queuedIds.length === 0) return 0;

    const results = await Promise.allSettled(
        queuedIds.map((id) => getMetadata(id))
    );

    return results.reduce((sum, r) => {
        if (r.status === 'fulfilled') {
            return sum + (r.value.estimatedTime ?? 30);
        }
        return sum + 30; // fallback for unreadable metadata
    }, 0);
}

export default router;