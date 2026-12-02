/**
 * Module hooks for short-list-deadline.mjs (test only): replaces the value of
 * `export const LIST_TIMEOUT_MS = ...;` in src/helpers.ts, and fails the load
 * of that module when the declaration is not there exactly once.
 */

const DECLARATION = /export const LIST_TIMEOUT_MS = [^;\n]+;/g;

let ms;

export function initialize(data) {
  ms = data.ms;
}

export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (!url.startsWith('file:') || !/\/src\/helpers\.[cm]?[jt]s$/.test(new URL(url).pathname)) {
    return result;
  }
  const source = typeof result.source === 'string' ? result.source : new TextDecoder().decode(result.source);
  const found = source.match(DECLARATION) ?? [];
  if (found.length !== 1) {
    throw new Error(`short-list-deadline: expected one LIST_TIMEOUT_MS declaration in ${url}, found ${found.length}`);
  }
  return { ...result, source: source.replace(DECLARATION, `export const LIST_TIMEOUT_MS = ${ms};`) };
}
