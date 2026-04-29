// src/chunker.js
// Production-safe model-aware chunking (context-based, not TPM)

import {
    estimateTokens,
    getMaxInputTokens,
    estimateTotalRequestTokens,
    CONFIG
} from './config.js';

/**
 * @typedef {import('./srtParser.js').SRTBlock} SRTBlock
 */

/**
 * Convert block → text
 */
function blockText(block) {
    return `${block.id}\n${block.timestamp}\n${block.text}\n`;
}

/**
 * Model-aware chunking (SAFE)
 */
export function chunkBlocks(blocks, model) {
    const maxInputTokens = getMaxInputTokens(model);

    const chunks = [];

    let current = [];
    let currentTokens = 0;

    for (const block of blocks) {
        const text = blockText(block);
        const tokens = estimateTokens(text);

        const nextInput = currentTokens + tokens;
        const estimatedTotal = estimateTotalRequestTokens(nextInput);

        const shouldSplit =
            current.length >= CONFIG.MAX_BLOCKS_PER_CHUNK ||
            nextInput > maxInputTokens ||
            estimatedTotal > maxInputTokens; // output-aware safety

        if (shouldSplit) {
            if (current.length > 0) {
                chunks.push(current);
            }

            current = [block];
            currentTokens = tokens;
        } else {
            current.push(block);
            currentTokens += tokens;
        }
    }

    if (current.length > 0) {
        chunks.push(current);
    }

    return chunks;
}

/**
 * Total estimated INPUT tokens (debug only)
 */
export function estimateTotalTokens(blocks) {
    return blocks.reduce(
        (sum, b) => sum + estimateTokens(blockText(b)),
        0
    );
}