// Fake `claude` and `codex` executables for spawned-CLI tests (Official Team Readiness T16, C1 and C10). Each one appends one JSON line
// per invocation to `<dir>/provider-calls.jsonl` with its argv; the fake `codex app-server` also records every JSON-RPC method it
// receives. Only `codex app-server` answers: `initialize`, then `model/list` from the pages file (following `nextCursor`); every other
// method gets a JSON-RPC error. Every other invocation (`claude -p`, `codex exec`, auth or usage probes) is recorded and exits 1, so a
// recorded call never reaches a model. No network, no real binary.
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const LOG = 'provider-calls.jsonl';

// Opt-in fake answers (`answers` option, governed first run S2): `codex ... exec ...` prints a `codex exec --json` stream with a fresh
// thread id and writes the rollout of that thread (token_count events) under `answers.codexSessionsDir`; `claude ... -p ...` prints one
// stream-json result line carrying its session id and optionally writes its transcript. Both exit 0 and never reach a model. Without `answers` every such call is refused, as before.
function answerer(name, answersPath) {
  if (!answersPath) return '';
  return `
const answers = JSON.parse(readFileSync(${JSON.stringify(answersPath)}, 'utf8'));
if (${JSON.stringify(name)} === 'codex' && argv.includes('exec')) {
  const { mkdirSync, writeFileSync, existsSync } = require('node:fs');
  const { join } = require('node:path');
  const counter = join(answers.codexSessionsDir, '.count');
  mkdirSync(answers.codexSessionsDir, { recursive: true });
  const n = (existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0) + 1;
  writeFileSync(counter, String(n));
  const thread = '019ae5a6-0000-7000-8000-' + n.toString(16).padStart(12, '0');
  const t = answers.codexTokens;
  const usage = { input_tokens: t.input, output_tokens: t.output, cached_input_tokens: t.cacheRead, cache_write_input_tokens: t.cacheWrite, reasoning_output_tokens: t.reasoning, total_tokens: t.input + t.output };
  const day = join(answers.codexSessionsDir, '2026', '11', '26');
  mkdirSync(day, { recursive: true });
  writeFileSync(join(day, 'rollout-2026-11-26T10-00-0' + n + '-' + thread + '.jsonl'), [
    { type: 'session_meta', payload: { id: thread } },
    { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: usage } } }
  ].map((row) => JSON.stringify(row)).join('\\n') + '\\n');
  note({ kind: 'invocation', answered: true, threadId: thread });
  for (const event of [{ type: 'thread.started', thread_id: thread }, { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'fake codex: done' } },
    { type: 'turn.completed', usage: { input_tokens: t.input, cached_input_tokens: t.cacheRead, output_tokens: t.output } }]) process.stdout.write(JSON.stringify(event) + '\\n');
  process.exit(0);
}
if (${JSON.stringify(name)} === 'claude' && argv.includes('-p')) {
  const { mkdirSync, writeFileSync } = require('node:fs');
  const { join } = require('node:path');
  const thread = require('node:crypto').randomUUID();
  if (answers.claudeProjectsDir) {
    const project = join(answers.claudeProjectsDir, process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
    mkdirSync(project, { recursive: true });
    const message = { type: 'assistant', sessionId: thread, message: { id: 'msg-' + thread, model: argv[argv.indexOf('--model') + 1], usage: answers.claudeUsage } };
    writeFileSync(join(project, thread + '.jsonl'), JSON.stringify(message) + '\\n');
  }
  note({ kind: 'invocation', answered: true, threadId: thread });
  process.stdout.write(JSON.stringify({ type: 'result', session_id: thread, subtype: 'success', is_error: false, result: 'fake claude: done', usage: answers.claudeUsage ?? null }) + '\\n');
  process.exit(0);
}
`;
}

function script(name, logPath, pagesPath, answersPath = null) {
  return `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs');
const log = ${JSON.stringify(logPath)};
const argv = process.argv.slice(2);
const note = (entry) => appendFileSync(log, JSON.stringify({ bin: ${JSON.stringify(name)}, argv, ...entry }) + '\\n');
${answerer(name, answersPath)}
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
 * after the first also names the `cursor` that requests it. `answers` (optional) turns on the fake `codex exec` and `claude -p` answers:
 * `{ codexSessionsDir, codexTokens: { input, output, cacheRead, cacheWrite, reasoning }, claudeProjectsDir?, claudeUsage }`.
 * @returns {{ binDir: string, logPath: string, calls: () => Promise<object[]> }}
 */
export async function recordingProviderBins(dir, { codexPages = [], answers = null } = {}) {
  const binDir = join(dir, 'bin');
  await mkdir(binDir, { recursive: true });
  const logPath = join(dir, LOG);
  const pagesPath = join(dir, 'codex-model-list-pages.json');
  const answersPath = answers ? join(dir, 'provider-answers.json') : null;
  await writeFile(logPath, '');
  await writeFile(pagesPath, JSON.stringify(codexPages));
  if (answersPath) await writeFile(answersPath, JSON.stringify(answers));
  for (const name of ['claude', 'codex']) {
    const path = join(binDir, name);
    await writeFile(path, script(name, logPath, pagesPath, answersPath));
    await chmod(path, 0o755);
  }
  const calls = async () => (await readFile(logPath, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { binDir, logPath, calls };
}

/** True for a recorded call that would run a model prompt: `claude -p ...` or `codex exec ...`. */
export const isInferenceCall = (call) => call.kind === 'invocation'
  && ((call.bin === 'claude' && call.argv.includes('-p')) || (call.bin === 'codex' && call.argv[0] === 'exec'));
