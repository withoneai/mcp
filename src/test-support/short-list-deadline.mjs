/**
 * Test only: shortens the list deadline (LIST_TIMEOUT_MS in src/helpers.ts) in
 * an MCP server a test spawns, so a stalled read fails in milliseconds rather
 * than 30 seconds. Start the server with
 *
 *   node --import <this file> --import tsx src/index.ts
 *
 * and the deadline in TEST_LIST_TIMEOUT_MS. The server's code is unchanged:
 * this rewrites the constant's one declaration as the module loads, and stops
 * the server from starting if that declaration cannot be found, so it can
 * never silently leave the 30 second deadline in place.
 */
import { register } from 'node:module';

const ms = Number(process.env.TEST_LIST_TIMEOUT_MS);
if (!Number.isInteger(ms) || ms < 1) {
  throw new Error(`short-list-deadline: TEST_LIST_TIMEOUT_MS must be a whole number of milliseconds, got "${process.env.TEST_LIST_TIMEOUT_MS}"`);
}

register('./short-list-deadline-hooks.mjs', import.meta.url, { data: { ms } });
