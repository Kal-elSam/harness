import { createExecutionAdapter, parseNdjsonLine } from './create-execution-adapter.js';
import { assertProviderEnv, buildProviderEnv } from '../provider-env.js';

// Team-exec only: adding a wrapper does not opt Gemini into automatic routing.
export default createExecutionAdapter({
  id: 'gemini', label: 'Gemini', executable: 'gemini',
  capabilities: { structuredEvents: true },
  buildLaunch: ({ task, cwd, model, env = process.env }) => ({
    // Gemini's API keys are pay-per-token by nature: GEMINI_API_KEY / GOOGLE_API_KEY pass only with an explicit authorization for
    // gemini/exec (provider-env.js), and this call site gives none, so a key in the source env is never consent. No verified OAuth
    // modality exists in this repo for Gemini.
    command: 'gemini', args: ['--model', model, '--output-format', 'stream-json', '--prompt', task], cwd,
    env: assertProviderEnv({ provider: 'gemini', kind: 'exec', env: buildProviderEnv({ provider: 'gemini', kind: 'exec', sourceEnv: env }) }),
  }),
  parseEventLine: parseNdjsonLine,
});
