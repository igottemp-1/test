// src/queue.js
// Atomic file-backed FIFO queue (stable + idle-safe)

import fs from 'node:fs/promises';
import path from 'node:path';
import { CONFIG } from './config.js';

const QUEUE_FILE = CONFIG.QUEUE_FILE;
const LOCK_FILE  = `${QUEUE_FILE}.lock`;

const LOCK_TTL_MS       = 5000;
const LOCK_RETRY_DELAY  = 50;
const LOCK_RETRIES      = 200;

// ─────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────

async function ensureDir() {
    await fs.mkdir(path.dirname(QUEUE_FILE), { recursive: true });
}

async function readQueueSafe() {
    try {
        const raw = await fs.readFile(QUEUE_FILE, 'utf8');
        return JSON.parse(raw);
    } catch {
        return [];
    }
}

async function writeQueueSafe(queue) {
    await ensureDir();

    const tmp = `${QUEUE_FILE}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(queue, null, 2), 'utf8');
    await fs.rename(tmp, QUEUE_FILE);
}

function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
}

// ─────────────────────────────────────────
// Lock (FIXED — non-fatal + safer)
// ─────────────────────────────────────────

async function acquireLock() {
    for (let i = 0; i < LOCK_RETRIES; i++) {
        try {
            const fd = await fs.open(LOCK_FILE, 'wx');
            await fd.close();
            return true;
        } catch {
            try {
                const stat = await fs.stat(LOCK_FILE);
                const age  = Date.now() - stat.mtimeMs;

                if (age > LOCK_TTL_MS) {
                    await fs.unlink(LOCK_FILE);
                    continue;
                }
            } catch {
                // lock vanished → retry
            }

            await sleep(LOCK_RETRY_DELAY);
        }
    }

    return false;
}

async function releaseLock() {
    try {
        await fs.unlink(LOCK_FILE);
    } catch {}
}

// ─────────────────────────────────────────
// Public API
// ─────────────────────────────────────────

export async function enqueue(jobId) {
    const locked = await acquireLock();
    if (!locked) {
        console.warn('[Queue] enqueue skipped (lock busy)');
        return false;
    }

    try {
        const queue = await readQueueSafe();
        queue.push(jobId);
        await writeQueueSafe(queue);

        console.log(`[Queue] Enqueued ${jobId} (depth: ${queue.length})`);
        return true;
    } finally {
        await releaseLock();
    }
}

export async function dequeue() {
    const current = await readQueueSafe();
    if (current.length === 0) return null;

    const locked = await acquireLock();
    if (!locked) {
        return null;
    }

    try {
        const queue = await readQueueSafe();

        if (queue.length === 0) return null;

        const jobId = queue.shift();
        await writeQueueSafe(queue);

        return jobId;
    } finally {
        await releaseLock();
    }
}

export async function peek() {
    return readQueueSafe();
}

export async function depth() {
    const q = await readQueueSafe();
    return q.length;
}