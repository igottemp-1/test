// src/config.js

export const CONFIG = {
    // ── Groq ──────────────────────────────────────────────
    DEFAULT_MODEL: 'llama-3.3-70b-versatile',

    // Comma-separated list of API keys (different orgs = independent TPD pools)
    // Falls back to single GROQ_API_KEY for backward compatibility
    GROQ_API_KEYS: (process.env.GROQ_API_KEYS ?? process.env.GROQ_API_KEY ?? '')
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean),

    GROQ_BASE_URL: 'https://api.groq.com/openai/v1/chat/completions',

    // ── Model Config (SOURCE OF TRUTH) ───────────────────
    // Added TPD + RPD from official Groq free-tier docs
    MODEL_CONFIG: {
        // ─────────────────────────
        // Core LLMs
        // ─────────────────────────
        'llama-3.3-70b-versatile': {
            context: 8192,
            maxOutput: 4096,
            RPM: 30,
            RPD: 1_000,
            TPM: 12_000,
            TPD: 100_000,
        },

        'llama-3.1-8b-instant': {
            context: 8192,
            maxOutput: 2048,
            RPM: 30,
            RPD: 14_400,
            TPM: 6_000,
            TPD: 500_000,
        },

        'meta-llama/llama-4-scout-17b-16e-instruct': {
            context: 16384,
            maxOutput: 4096,
            RPM: 30,
            RPD: 1_000,
            TPM: 30_000,
            TPD: 500_000,
        },

        'qwen/qwen3-32b': {
            context: 8192,
            maxOutput: 2048,
            RPM: 60,
            RPD: 1_000,
            TPM: 6_000,
            TPD: 500_000,
        },

        // ─────────────────────────
        // Smaller / Utility LLMs
        // ─────────────────────────
        'allam-2-7b': {
            context: 4096,        // not specified → conservative estimate
            maxOutput: 2048,
            RPM: 30,
            RPD: 7_000,
            TPM: 6_000,
            TPD: 500_000,
        },

        'groq/compound': {
            context: 8192,        // unknown → assumed standard
            maxOutput: 4096,
            RPM: 30,
            RPD: 250,
            TPM: 70_000,
            TPD: Infinity,    // explicitly "No limit"
        },

        'groq/compound-mini': {
            context: 8192,
            maxOutput: 2048,
            RPM: 30,
            RPD: 250,
            TPM: 70_000,
            TPD: Infinity,
        },

        // ─────────────────────────
        // OpenAI OSS Models
        // ─────────────────────────
        'openai/gpt-oss-120b': {
            context: 8192,
            maxOutput: 4096,
            RPM: 30,
            RPD: 1_000,
            TPM: 8_000,
            TPD: 200_000,
        },

        'openai/gpt-oss-20b': {
            context: 8192,
            maxOutput: 2048,
            RPM: 30,
            RPD: 1_000,
            TPM: 8_000,
            TPD: 200_000,
        },

        'openai/gpt-oss-safeguard-20b': {
            context: 4096,
            maxOutput: 1024,
            RPM: 30,
            RPD: 1_000,
            TPM: 8_000,
            TPD: 200_000,
        },

        // ─────────────────────────
        // Prompt Guard Models
        // ─────────────────────────
        'meta-llama/llama-prompt-guard-2-22m': {
            context: 4096,
            maxOutput: 512,
            RPM: 30,
            RPD: 14_400,
            TPM: 15_000,
            TPD: 500_000,
        },

        'meta-llama/llama-prompt-guard-2-86m': {
            context: 4096,
            maxOutput: 512,
            RPM: 30,
            RPD: 14_400,
            TPM: 15_000,
            TPD: 500_000,
        },
    },
    // ── Chunking Safety ───────────────────────────────────
    CHARS_PER_TOKEN: 4,
    TOKEN_SAFETY_FACTOR: 0.7,
    MAX_BLOCKS_PER_CHUNK: 40,

    // ── Retry ─────────────────────────────────────────────
    MAX_RETRIES: 3,
    RETRY_DELAYS_MS: [2000, 5000, 10000],

    // ── 429 Classification ───────────────────────────────
    // retry-after > this threshold (seconds) → TPD class → rotate key
    TPD_RETRY_THRESHOLD_SECONDS: 300,

    // ── Worker ────────────────────────────────────────────
    POLL_INTERVAL_MS: Number(process.env.POLL_INTERVAL_MS ?? 2500),

    // Delay before re-enqueueing a paused (TPD-exhausted) job
    REQUEUE_DELAY_MS: 5000,

    // ── Filesystem ────────────────────────────────────────
    DATA_DIR: './data',
    JOBS_DIR: './data/jobs',
    METRICS_FILE: './data/metrics.json',
    QUEUE_FILE: './data/queue.json',

    // ── HTTP ──────────────────────────────────────────────
    PORT: Number(process.env.PORT ?? 3000),
};

// ─────────────────────────────────────────────────────────
// MODEL HELPERS
// ─────────────────────────────────────────────────────────

export function getModelConfig(model) {
    const cfg = CONFIG.MODEL_CONFIG[model];
    if (!cfg) throw new Error(`No config defined for model: ${model}`);
    return cfg;
}

/**
 * Safe INPUT token budget:
 *   (context - maxOutput - promptOverhead) × safetyFactor
 */
export function getMaxInputTokens(model) {
    const { context, maxOutput } = getModelConfig(model);
    const PROMPT_OVERHEAD = 200;
    const usable = context - maxOutput - PROMPT_OVERHEAD;
    return Math.floor(usable * CONFIG.TOKEN_SAFETY_FACTOR);
}

export function getMaxOutputTokens(model) {
    return getModelConfig(model).maxOutput;
}

/** Returns all rate limit fields including TPD / RPD */
export function getRateLimits(model) {
    const { RPM, RPD, TPM, TPD } = getModelConfig(model);
    return { RPM, RPD, TPM, TPD };
}

// ─────────────────────────────────────────────────────────
// TOKEN ESTIMATION
// ─────────────────────────────────────────────────────────

export function estimateTokens(text) {
    const base = Math.ceil(text.length / CONFIG.CHARS_PER_TOKEN);
    const nonAscii = (text.match(/[^\x00-\x7F]/g) || []).length;
    const ratio = nonAscii / (text.length || 1);

    let multiplier = 1;
    if (ratio > 0.3) multiplier = 1.6;
    else if (ratio > 0.1) multiplier = 1.3;

    return Math.ceil(base * multiplier);
}

/**
 * Estimate total request cost (input + output).
 * Used for rough pre-job display only.
 */
export function estimateTotalRequestTokens(inputTokens) {
    const OUTPUT_MULTIPLIER = 1.5;
    return Math.ceil(inputTokens * (1 + OUTPUT_MULTIPLIER));
}