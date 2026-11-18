import { createExecutionAdapter, parseNdjsonLine } from './create-execution-adapter.js';
import { assertProviderEnv, buildProviderEnv } from '../provider-env.js';

// Team-exec only: adding a wrapper does not opt Gemini into automatic routing.
export default createExecutionAdapter({
  id: 'gemini', label: 'Gemini', executable: 'gemini',
  capabilities: { structuredEvents: true },
  buildLaunch: ({ task, cwd, model, env = process.env }) => ({
    // Gemini authenticates by its own API key by design: GEMINI_API_KEY / GOOGLE_API_KEY are an explicit opt-in for this launch only.
    command: 'gemini', args: ['--model', model, '--output-format', 'stream-json', '--prompt', task], cwd,
    env: assertProviderEnv({ provider: 'gemini', kind: 'exec', env: buildProviderEnv({ provider: 'gemini', kind: 'exec', sourceEnv: env }) }),
  }),
  parseEventLine: parseNdjsonLine,
});
