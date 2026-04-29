// server.js

import 'dotenv/config';
import express from 'express';
import router from './src/routes.js';
import { startWorker } from './src/worker.js';
import { CONFIG } from './src/config.js';

// ── Startup validation ─────────────────────────────────────────────────────
if (CONFIG.GROQ_API_KEYS.length === 0) {
    console.error(
        '[Startup] FATAL: No API keys found.\n' +
        '  Set GROQ_API_KEYS=key1,key2,... (or GROQ_API_KEY=key) in your .env file.'
    );
    process.exit(1);
}

console.log(
    `[Startup] ${CONFIG.GROQ_API_KEYS.length} API key(s) loaded. ` +
    `Default model: ${CONFIG.DEFAULT_MODEL}`
);

// ── App setup ──────────────────────────────────────────────────────────────
const app = express();

app.use(express.text({ type: '*/*' })); // raw SRT body
app.use(express.json());

app.use('/', router);

// ── Start ──────────────────────────────────────────────────────────────────
app.listen(CONFIG.PORT, '0.0.0.0', () => {
    console.log(`[API] Server running on http://localhost:${CONFIG.PORT}`);
});

startWorker();