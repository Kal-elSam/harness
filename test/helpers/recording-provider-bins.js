// Fake `claude` and `codex` executables for spawned-CLI tests (Official Team Readiness T16, C1 and C10). Each one appends one JSON line
// per invocation to `<dir>/provider-calls.jsonl` with its argv; the fake `codex app-server` also records every JSON-RPC method it
// receives. Only `codex app-server` answers: `initialize`, then `model/list` from the pages file (following `nextCursor`); every other
// method gets a JSON-RPC error. Every other invocation (`claude -p`, `codex exec`, auth or usage probes) is recorded and exits 1, so a
// recorded call never reaches a model. No network, no real binary.
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const LOG = 'provider-calls.jsonl';

function script(name, logPath, pagesPath) {
  return `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs');
const log = ${JSON.stringify(logPath)};
const argv = process.argv.slice(2);
const note = (entry) => appendFileSync(log, JSON.stringify({ bin: ${JSON.stringify(name)}, argv, ...entry }) + '\\n');
if (${JSON.stringify(name)} !== 'codex' || argv[0] !== 'app-server') {
  note({ kind: 'invocation' });
  process.stderr.write('fake ${name}: refused (recorded)\\n');
  process.exit(1);
}
note({ kind: 'invocation' });
let pages = [];
try { pages = JSON.parse(readFileSync(${JSON.stringify(pagesPath)}, 'utf8')); } catch { pages = []; }
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += String(chunk);
  const lines = buffer.split(/\\r?\\n/);
  buffer = lines.pop() ?? '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    note({ kind: 'rpc', method: message.method, params: message.params ?? null });
    if (message.method === 'initialize') send({ id: message.id, result: { userAgent: 'fake-codex' } });
    else if (message.method === 'model/list') {
      const cursor = message.params?.cursor ?? null;
      const index = cursor ? pages.findIndex((page, at) => at > 0 && page.cursor === cursor) : 0;
      const page = pages[index];
      if (!page) send({ id: message.id, error: { code: -32602, message: 'unknown cursor' } });
      else send({ id: message.id, result: { data: page.data, nextCursor: page.nextCursor ?? null } });
    } else send({ id: message.id, error: { code: -32601, message: 'fake codex: method not served' } });
  }
});
process.stdin.on('end', () => process.exit(0));
`;
}

/**
 * Writes the fake binaries into `<dir>/bin`. `codexPages` are the `model/list` pages, in order: `{ data, nextCursor }`, where a page
 * after the first also names the `cursor` that requests it.
 * @returns {{ binDir: string, logPath: string, calls: () => Promise<object[]> }}
 */
export async function recordingProviderBins(dir, { codexPages = [] } = {}) {
  const binDir = join(dir, 'bin');
  await mkdir(binDir, { recursive: true });
  const logPath = join(dir, LOG);
  const pagesPath = join(dir, 'codex-model-list-pages.json');
  await writeFile(logPath, '');
  await writeFile(pagesPath, JSON.stringify(codexPages));
  for (const name of ['claude', 'codex']) {
    const path = join(binDir, name);
    await writeFile(path, script(name, logPath, pagesPath));
    await chmod(path, 0o755);
  }
  const calls = async () => (await readFile(logPath, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { binDir, logPath, calls };
}

/** True for a recorded call that would run a model prompt: `claude -p ...` or `codex exec ...`. */
export const isInferenceCall = (call) => call.kind === 'invocation'
  && ((call.bin === 'claude' && call.argv.includes('-p')) || (call.bin === 'codex' && call.argv[0] === 'exec'));
