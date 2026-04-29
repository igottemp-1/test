// src/jobManager.js
// File-system persistence layer for jobs.
// Layout:  ./data/jobs/{jobId}/
//            metadata.json   – status, task, context, timestamps, ETA
//            input.json      – original parsed SRT blocks
//            chunks/         – per-chunk JSON files
//            output.json     – merged processed blocks
//            output.srt      – final SRT text

import fs   from 'node:fs/promises';
import path from 'node:path';
import { CONFIG } from './config.js';

const JOBS_DIR = CONFIG.JOBS_DIR;

// ── Helpers ────────────────────────────────────────────────────────────────

function jobDir(jobId) {
    return path.join(JOBS_DIR, jobId);
}

async function readJSON(filePath) {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
}

async function writeJSON(filePath, data) {
    await fs.writeFile(filePath, JSON.stringify(data, null, 2), 'utf8');
}

// ── Public API ─────────────────────────────────────────────────────────────

/**
 * Create a new job on disk and return its initial metadata.
 *
 * @param {string}   jobId
 * @param {import('./srtParser.js').SRTBlock[]}   blocks  - parsed input
 * @param {import('./srtParser.js').SRTBlock[][]} chunks  - chunked blocks
 * @param {string}   task
 * @param {string}   context
 * @param {number}   estimatedTime - seconds
 * @param {string}   model
 */
export async function createJob(jobId, blocks, chunks, task, context, estimatedTime, model) {
    const dir = jobDir(jobId);
    await fs.mkdir(path.join(dir, 'chunks'), { recursive: true });

    const now = new Date().toISOString();

    const metadata = {
        jobId,
        status:               'queued',   // queued | processing | paused | completed | failed
        task,
        context,
        model,
        totalBlocks:          blocks.length,
        totalChunks:          chunks.length,
        completedChunks:      0,
        estimatedTime,
        estimatedCompletedAt: new Date(Date.now() + estimatedTime * 1000).toISOString(),
        createdAt:            now,
        startedAt:            null,
        completedAt:          null,
        resumeAt:             null,  // set when status = 'paused'
        error:                null,
    };

    await writeJSON(path.join(dir, 'metadata.json'), metadata);
    await writeJSON(path.join(dir, 'input.json'), blocks);

    for (let i = 0; i < chunks.length; i++) {
        await writeJSON(path.join(dir, 'chunks', `${i}.json`), {
            id:         i,
            status:     'pending',  // pending | processing | done | error
            retryCount: 0,
            input:      chunks[i],
            output:     null,
            error:      null,
        });
    }

    return metadata;
}

/** Load job metadata. */
export async function getMetadata(jobId) {
    return readJSON(path.join(jobDir(jobId), 'metadata.json'));
}

/** Patch and persist job metadata fields. */
export async function updateMetadata(jobId, patch) {
    const meta    = await getMetadata(jobId);
    const updated = { ...meta, ...patch };
    await writeJSON(path.join(jobDir(jobId), 'metadata.json'), updated);
    return updated;
}

/** Load a specific chunk file. */
export async function getChunk(jobId, chunkIndex) {
    return readJSON(path.join(jobDir(jobId), 'chunks', `${chunkIndex}.json`));
}

/** Persist a chunk file after processing. */
export async function updateChunk(jobId, chunkIndex, patch) {
    const chunk   = await getChunk(jobId, chunkIndex);
    const updated = { ...chunk, ...patch };
    await writeJSON(
        path.join(jobDir(jobId), 'chunks', `${chunkIndex}.json`),
        updated
    );
    return updated;
}

/** Write merged output JSON and SRT file when a job completes. */
export async function saveOutput(jobId, outputBlocks, outputSRT) {
    const dir = jobDir(jobId);
    await writeJSON(path.join(dir, 'output.json'), outputBlocks);
    await fs.writeFile(path.join(dir, 'output.srt'), outputSRT, 'utf8');
}

/** Read final JSON output. */
export async function getOutput(jobId) {
    return readJSON(path.join(jobDir(jobId), 'output.json'));
}

/** Read final SRT output. */
export async function getOutputSRT(jobId) {
    return fs.readFile(path.join(jobDir(jobId), 'output.srt'), 'utf8');
}

/** Check whether a job directory exists. */
export async function jobExists(jobId) {
    try {
        await fs.access(path.join(jobDir(jobId), 'metadata.json'));
        return true;
    } catch {
        return false;
    }
}