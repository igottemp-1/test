// src/srtParser.js
// Parses raw SRT text ↔ structured block arrays

/**
 * @typedef {Object} SRTBlock
 * @property {number} id        - 1-based subtitle index
 * @property {string} timestamp - "HH:MM:SS,mmm --> HH:MM:SS,mmm"
 * @property {string} text      - dialogue lines joined by \n
 */

/**
 * Parse a raw SRT string into an array of SRTBlock objects.
 * Handles \r\n and \n line endings, blank-line block separators.
 *
 * @param {string} raw
 * @returns {SRTBlock[]}
 */
export function parseSRT(raw) {
    const blocks = [];
    // Normalise line endings, split on blank lines
    const sections = raw
        .replace(/\r\n/g, '\n')
        .trim()
        .split(/\n{2,}/);

    for (const section of sections) {
        const lines = section.trim().split('\n');
        if (lines.length < 2) continue;

        const id = parseInt(lines[0].trim(), 10);
        if (isNaN(id)) continue;

        const timestamp = lines[1].trim();
        if (!timestamp.includes('-->')) continue;

        const text = lines.slice(2).join('\n').trim();

        blocks.push({ id, timestamp, text });
    }

    return blocks;
}

/**
 * Serialise an array of SRTBlock objects back into a valid SRT string.
 *
 * @param {SRTBlock[]} blocks
 * @returns {string}
 */
export function serialiseSRT(blocks) {
    return blocks
        .map((b) => `${b.id}\n${b.timestamp}\n${b.text}`)
        .join('\n\n');
}