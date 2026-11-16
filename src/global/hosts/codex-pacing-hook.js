// Native Codex UserPromptSubmit transport. All quota policy stays in the shared CLI.
import { pathToFileURL } from 'node:url';
import { readPacingContext, readHostContext } from './pacing-context.js';

// Codex exposes no compaction signal: re-deliver the brief at most this often (seconds) within one session.
export const CODEX_REFRESH_SECONDS = 1200;

export async function runCodexPacingHook(input, { run } = {}) {
  if (input?.hook_event_name !== 'UserPromptSubmit' || typeof input.cwd !== 'string' || !input.cwd.trim()) return {};
  const deadline = Date.now() + 3400; // Leave stdin/output headroom inside the existing four-second hook budget.
  const pacing = await readPacingContext({ cwd: input.cwd, host: 'codex', run });
  const session = typeof input.session_id === 'string' && input.session_id.trim() ? input.session_id : undefined;
  const remaining = deadline - Date.now();
  const brief = session && remaining > 0
    ? await readHostContext({ cwd: input.cwd, host: 'codex', session, refreshAfter: CODEX_REFRESH_SECONDS, run, timeout: Math.min(1600, remaining) }) : null;
  const additionalContext = [pacing, brief].filter(Boolean).join('\n');
  return additionalContext ? { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext } } : {};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let output = {};
  const timer = setTimeout(() => process.stdin.destroy(), 300);
  try {
    let raw = '';
    for await (const chunk of process.stdin) {
      raw += chunk;
      if (raw.length > 262144) throw new Error('Hook input too large');
    }
    clearTimeout(timer);
    output = await runCodexPacingHook(JSON.parse(raw));
  } catch { /* Invalid or unavailable stdin is also fail-open. */ }
  finally { clearTimeout(timer); }
  process.stdout.write(`${JSON.stringify(output)}\n`);
}
