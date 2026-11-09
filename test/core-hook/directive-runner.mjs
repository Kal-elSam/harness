// Child-process entry used by the T1 product tests: it calls the SAME function bin/kairo.js reaches for `team route`
// (runTeamRouteCli) with the options object cli.js builds. The only thing it stands in for is the argv parser of
// src/cli.js, which T1 may not edit (S112 allowed surfaces); the exact parser lines are in odd/t1/cli-wiring.patch.
import { runTeamRouteCli } from '../../src/global/team/routing-input-cache.js';

const args = process.argv.slice(2);
const options = { json: true };
for (let i = 0; i < args.length; i += 1) {
  const key = args[i];
  if (key === '--agent') options.agent = args[++i];
  else if (key === '--role') options.role = args[++i];
  else if (key === '--cwd') options.cwd = args[++i];
  else if (key === '--host') options.roleHost = args[++i];
  else if (key === '--launch-protocol') options.launchProtocol = args[++i];
  else if (key === '--launch-facts') options.launchFacts = args[++i];
  else throw new Error(`Unknown option "${key}".`);
}
await runTeamRouteCli(options);
