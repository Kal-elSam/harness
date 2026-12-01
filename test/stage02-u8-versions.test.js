// Stage 02 Unit 8 (odd/tasks/runtime-stage-02.md S8, L13): plugin and CLI version declarations are aligned with their content.
// The installed kairo-router 0.9.2 is feat/host-continuity @ 421788715 (decision hydration and launch guard). This tree carries those
// features (cherry-picked into the baseline) plus the stage 01 and 02 launch contract (check-agent --execution-id, grant-agent,
// settle-agent), yet declared 0.9.1, and the CLI declared 0.37.0-beta.1, the version that also shipped the 0.9.1 and 0.9.2 plugins.
// Every plugin change bumps the version (T33.6), so the declarations must be newer than both.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const plugin = JSON.parse(await readFile(new URL('../integrations/claude-code/kairo-router/.claude-plugin/plugin.json', import.meta.url), 'utf8'));
const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const readme = await readFile(new URL('../integrations/claude-code/kairo-router/README.md', import.meta.url), 'utf8');

/** Numeric x.y.z comparison with a prerelease below its release (enough for these declarations). */
function compare(a, b) {
  const split = v => { const [core, pre = null] = v.split('-'); return { nums: core.split('.').map(Number), pre }; };
  const x = split(a), y = split(b);
  for (let i = 0; i < 3; i += 1) if (x.nums[i] !== y.nums[i]) return x.nums[i] - y.nums[i];
  if (x.pre === y.pre) return 0;
  if (x.pre === null) return 1;
  if (y.pre === null) return -1;
  const [xp, xn] = x.pre.split('.'), [yp, yn] = y.pre.split('.');
  return xp === yp ? Number(xn) - Number(yn) : xp.localeCompare(yp);
}

test('RED the plugin declares a version newer than the installed 0.9.2 whose features it carries', () => {
  assert.ok(compare(plugin.version, '0.9.2') > 0, `plugin ${plugin.version} must be newer than 0.9.2`);
});

test('RED the CLI declares a version newer than 0.37.0-beta.1, which shipped the 0.9.1 and 0.9.2 plugins', () => {
  assert.ok(compare(pkg.version, '0.37.0-beta.1') > 0, `CLI ${pkg.version} must be newer than 0.37.0-beta.1`);
});

test('RED the plugin README names its version and the core version it needs', () => {
  assert.ok(readme.includes(`## Version and core compatibility (${plugin.version})`), 'README section for the declared version');
  assert.ok(readme.includes(`@kal-elsam/kairo-runtime ${pkg.version}`), 'README names the CLI version it ships with');
});

test('previous behavior: the version comparison orders prereleases below their release', () => {
  assert.ok(compare('0.37.0-beta.2', '0.37.0-beta.1') > 0);
  assert.ok(compare('0.37.0', '0.37.0-beta.9') > 0);
  assert.ok(compare('0.10.0', '0.9.2') > 0);
  assert.equal(compare('0.9.2', '0.9.2'), 0);
});
