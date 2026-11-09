// Module resolver for plain node: maps 'claude-code' to the stub and adds the missing extension to relative imports
// written by .ts files (register.ts imports './pane' with no extension).
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const STUB = new URL('./claude-code-stub.mjs', import.meta.url).href;
export async function resolve(specifier, context, next) {
  if (specifier === 'claude-code') return { url: STUB, shortCircuit: true };
  if (specifier.startsWith('.') && !/\.[a-z]+$/.test(specifier) && context.parentURL?.endsWith('.ts')) {
    const candidate = new URL(`${specifier}.ts`, context.parentURL);
    if (existsSync(fileURLToPath(candidate))) return next(candidate.href, context);
  }
  return next(specifier, context);
}
