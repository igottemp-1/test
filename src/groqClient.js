// src/groqClient.js
// Groq API client.
// - Fetches current API key from KeyManager on every call
// - Classifies 429 as TPD (rotate key) vs TPM/RPM (wait + retry)
// - Passes keyIndex through to rateLimiter for per-key buckets

import { CONFIG, estimateTokens, getMaxOutputTokens } from './config.js';
import {
    waitForCapacity,
    recordRequest,
    syncFromHeaders,
    handleTPMRateLimitResponse,
} from './rateLimiter.js';
import { keyManager, TPDExhaustedError } from './keyManager.js';

// ─────────────────────────────────────────────────────────
// Prompt builder
// ─────────────────────────────────────────────────────────

function buildSystemPrompt(task, context) {
    const skipMode = hasSkipInstruction(task);

    return [
        `You are a subtitle processor.`,
        `Task: ${task}.`,
        context ? `Context: ${context}` : '',
        '',
        'You will receive subtitle blocks in JSON format.',
        'Return ONLY a JSON array of objects:',
        '  [{"id": <number>, "timestamp": "<unchanged>", "text": "<processed text>"}]',
        '',
        'Rules:',
        '  - Preserve ALL ids and timestamps exactly.',
        '  - Output valid JSON only — no markdown, no explanation.',
        '  - Return EXACTLY one object per input block (no missing, no extra).',

        skipMode
            ? [
                '',
                'SKIP CONTRACT (MANDATORY):',
                '  - If ANY rule requires skipping/removing a line:',
                '      → DO NOT delete the block',
                '      → Instead set: text = "SKIPPED"',
                '',
                '  - NEVER output:',
                '      empty text',
                '      placeholders like "..." or "mm"',
                '',
                '  - Only allowed outputs:',
                '      valid English text',
                '      OR "SKIPPED"',
            ].join('\n')
            : '',
    ]
        .filter(Boolean)
        .join('\n');
}

// ─────────────────────────────────────────────────────────
// Public entry point
// ─────────────────────────────────────────────────────────

/**
 * Process a chunk of SRT blocks through the Groq LLM.
 * Automatically selects the current API key and handles rotation on TPD.
 *
 * @param {import('./srtParser.js').SRTBlock[]} blocks
 * @param {string} task
 * @param {string} context
 * @param {string} model
 * @param {number} [attempt]
 * @returns {Promise<import('./srtParser.js').SRTBlock[]>}
 */
export async function processChunk(blocks, task, context, model, attempt = 0) {
    // Get the current active key — throws TPDExhaustedError if all are exhausted
    const { key, index: keyIndex } = keyManager.getCurrentKey();
    return _dispatch(blocks, task, context, model, attempt, key, keyIndex);
}

// ─────────────────────────────────────────────────────────
// Internal dispatch
// ─────────────────────────────────────────────────────────

async function _dispatch(blocks, task, context, model, attempt, apiKey, keyIndex) {
    const systemPrompt = buildSystemPrompt(task, context);
    const payload = JSON.stringify(blocks);

    const estimatedTokens =
        estimateTokens(systemPrompt) +
        estimateTokens(payload) +
        50; // buffer for message structure overhead

    // Wait for TPM/RPM capacity on this key
    await waitForCapacity(model, keyIndex, estimatedTokens);

    const requestBody = JSON.stringify({
        model,
        n: 1,
        max_tokens: getMaxOutputTokens(model),
        messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: payload },
        ],
    });

    // Record usage in sliding windows BEFORE fetch (pessimistic accounting)
    recordRequest(model, keyIndex, estimatedTokens);

    // ── Fetch ─────────────────────────────────────────────
    let res;
    try {
        res = await fetch(CONFIG.GROQ_BASE_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${apiKey}`,
            },
            body: requestBody,
        });
    } catch (err) {
        throw new Error(`Network error: ${err.message}`);
    }

    // Sync accurate remaining-tokens from response headers
    syncFromHeaders(model, keyIndex, res.headers);

    // ── 429 Handling ──────────────────────────────────────
    if (res.status === 429) {
        let body = {};
        try { body = await res.json(); } catch { /* ignore */ }

        if (isTPD429(res.headers, body)) {
            // TPD exhaustion → rotate key, retry immediately on new key
            const retryAfterSec = Number(res.headers.get('retry-after') ?? 86400);
            console.log(
                `[Groq] TPD 429 on Key[${keyIndex}] — ` +
                `retry-after=${retryAfterSec}s — rotating key`
            );

            keyManager.markExhausted(keyIndex, retryAfterSec * 1000);

            // KeyManager.getCurrentKey() will throw TPDExhaustedError if
            // all keys are now exhausted — let that bubble to the worker.
            const { key: nextKey, index: nextIndex } = keyManager.getCurrentKey();
            return _dispatch(blocks, task, context, model, attempt, nextKey, nextIndex);
        }

        // TPM/RPM → wait, then retry with incremented attempt counter
        await handleTPMRateLimitResponse(res.headers);
        return _retry(blocks, task, context, model, attempt);
    }

    // ── Non-OK ────────────────────────────────────────────
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Groq API error ${res.status}: ${text}`);
    }

    // ── Parse response ────────────────────────────────────
    const data = await res.json();
    const raw = data?.choices?.[0]?.message?.content ?? '';
    return parseGroqResponse(raw, blocks);
}

// ─────────────────────────────────────────────────────────
// 429 classification
// ─────────────────────────────────────────────────────────

/**
 * Returns true when the 429 is a daily (TPD/RPD) exhaustion,
 * false when it's a per-minute (TPM/RPM) burst.
 *
 * Heuristics (in order):
 *   1. retry-after header > TPD_RETRY_THRESHOLD_SECONDS → TPD
 *   2. Error message contains "per day" / "tokens per day" → TPD
 *   3. Otherwise → TPM/RPM
 */
function isTPD429(headers, body) {
    const retryAfterSec = Number(headers.get('retry-after') ?? 0);
    if (retryAfterSec > CONFIG.TPD_RETRY_THRESHOLD_SECONDS) return true;

    const msg = (body?.error?.message ?? '').toLowerCase();
    if (
        msg.includes('per day') ||
        msg.includes('tokens per day') ||
        msg.includes('requests per day') ||
        msg.includes('daily') ||
        msg.includes('tpd')
    ) return true;

    return false;
}

// ─────────────────────────────────────────────────────────
// Retry
// ─────────────────────────────────────────────────────────

async function _retry(blocks, task, context, model, attempt) {
    if (attempt >= CONFIG.MAX_RETRIES) {
        throw new Error(`Max retries (${CONFIG.MAX_RETRIES}) exceeded`);
    }

    const delayMs = CONFIG.RETRY_DELAYS_MS[attempt] ?? 10_000;
    console.log(`[Groq] Retry ${attempt + 1}/${CONFIG.MAX_RETRIES} in ${delayMs}ms`);
    await new Promise((r) => setTimeout(r, delayMs));

    return processChunk(blocks, task, context, model, attempt + 1);
}

// ─────────────────────────────────────────────────────────
// Response parser
// ─────────────────────────────────────────────────────────

function parseGroqResponse(raw, originalBlocks) {
    if (!raw.trim()) throw new Error('Empty response from model');

    const clean = raw.replace(/```json|```/gi, '').trim();

    if (!clean.endsWith(']')) {
        throw new Error('Truncated JSON response — chunk may be too large');
    }

    let parsed;
    try {
        parsed = JSON.parse(clean);
    } catch {
        throw new Error(`Model returned non-JSON: ${raw.slice(0, 200)}`);
    }

    if (!Array.isArray(parsed)) {
        throw new Error('Model response is not a JSON array');
    }

    // Restore any blocks the model silently dropped
    const returnedIds = new Set(parsed.map((b) => b.id));

    // detect duplicates
    if (returnedIds.size !== parsed.length) {
        throw new Error('Model returned duplicate IDs');
    }

    const missingIds = originalBlocks
        .map((b) => b.id)
        .filter((id) => !returnedIds.has(id));

    if (missingIds.length > 0) {
        console.warn(`[Groq] ${missingIds.length} block(s) missing — marking as SKIPPED`);

        const missing = originalBlocks
            .filter((b) => missingIds.includes(b.id))
            .map((b) => ({
                id: b.id,
                timestamp: b.timestamp,
                text: 'SKIPPED',
            }));

        parsed.push(...missing);
    }

    // final ordering
    parsed.sort((a, b) => a.id - b.id);

    return parsed;
}

function hasSkipInstruction(task) {
    if (!task || typeof task !== 'string') return false;

    const t = task.toLowerCase();

    return (
        t.includes('skip') ||
        t.includes('remove') ||
        t.includes('ignore') ||
        t.includes('exclude')
    );
}