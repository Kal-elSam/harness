import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { diagnoseContext, renderContextDiagnosis } from "../src/global/context-diagnosis.js";
import { runGlobalDoctorChecks } from "../src/global/global-doctor.js";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

let root;
let homeDir;
let workspaceRoot;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "context-diagnosis-"));
  homeDir = join(root, "home");
  workspaceRoot = join(root, "work");
  await mkdir(join(homeDir, ".claude"), { recursive: true });
  await mkdir(workspaceRoot, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const write = async (path, content) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
};
const paragraph = (seed) => `${seed} `.repeat(60).trim();

test("lists instruction files with path and byte size", async () => {
  await write(join(homeDir, ".claude", "CLAUDE.md"), "global rules\n");
  await write(join(workspaceRoot, "AGENTS.md"), "project agents\n");
  await write(join(workspaceRoot, "CLAUDE.md"), "project claude\n");

  const diagnosis = await diagnoseContext({ homeDir, workspaceRoot });
  const byPath = Object.fromEntries(diagnosis.files.map((file) => [file.path, file.bytes]));

  assert.equal(byPath["~/.claude/CLAUDE.md"], Buffer.byteLength("global rules\n"));
  assert.equal(byPath[join(workspaceRoot, "AGENTS.md")], Buffer.byteLength("project agents\n"));
  assert.equal(byPath[join(workspaceRoot, "CLAUDE.md")], Buffer.byteLength("project claude\n"));
});

test("follows at-sign imports one level deep only", async () => {
  await write(join(homeDir, ".claude", "CLAUDE.md"), "intro\n@~/.claude/RTK.md\n");
  await write(join(homeDir, ".claude", "RTK.md"), "rtk notes\n@~/.claude/deeper.md\n");
  await write(join(homeDir, ".claude", "deeper.md"), "second level\n");

  const diagnosis = await diagnoseContext({ homeDir, workspaceRoot });
  const paths = diagnosis.files.map((file) => file.path);

  assert.ok(paths.includes("~/.claude/RTK.md"));
  assert.equal(diagnosis.files.find((file) => file.path === "~/.claude/RTK.md").importedFrom, "~/.claude/CLAUDE.md");
  assert.ok(!paths.includes("~/.claude/deeper.md"));
});

test("detects a block duplicated across two files", async () => {
  const shared = paragraph("shared rule");
  await write(join(homeDir, ".claude", "CLAUDE.md"), `${shared}\n\nonly global\n`);
  await write(join(workspaceRoot, "AGENTS.md"), `only project\n\n${shared.toUpperCase()}\n`);

  const diagnosis = await diagnoseContext({ homeDir, workspaceRoot });

  assert.equal(diagnosis.duplications.length, 1);
  assert.deepEqual([...diagnosis.duplications[0].files].sort(), ["~/.claude/CLAUDE.md", join(workspaceRoot, "AGENTS.md")].sort());
  assert.equal(diagnosis.duplications[0].bytes, Buffer.byteLength(shared));
  assert.ok(diagnosis.recommendations.some((line) => /duplicat/i.test(line)));
});

test("lists configured MCP servers by name and scope", async () => {
  await write(join(homeDir, ".claude.json"), JSON.stringify({
    mcpServers: { alpha: { command: "x" } },
    projects: { [workspaceRoot]: { mcpServers: { beta: { command: "y" } } } }
  }));
  await write(join(workspaceRoot, ".mcp.json"), JSON.stringify({ mcpServers: { gamma: { url: "https://example.invalid" } } }));
  await write(join(homeDir, ".codex", "config.toml"), "[mcp_servers.delta]\ncommand = \"z\"\n");

  const { mcpServers } = await diagnoseContext({ homeDir, workspaceRoot });
  const seen = mcpServers.map((server) => `${server.name}:${server.scope}`).sort();

  assert.deepEqual(seen, ["alpha:user", "beta:local", "delta:user", "gamma:project"]);
  assert.deepEqual(Object.keys(mcpServers[0]).sort(), ["name", "scope", "source"]);
});

test("MCP secrets in env, headers and args never reach the result or the rendered text", async () => {
  const secret = "SUPER-SECRET-VALUE-123";
  await write(join(workspaceRoot, ".mcp.json"), JSON.stringify({
    mcpServers: {
      leaky: {
        command: "run",
        args: [`--token=${secret}`],
        env: { API_KEY: secret },
        headers: { Authorization: `Bearer ${secret}` }
      }
    }
  }));
  await write(join(homeDir, ".codex", "config.toml"), `[mcp_servers.tomlleak]\ncommand = "x"\nenv = { KEY = "${secret}" }\n`);

  const diagnosis = await diagnoseContext({ homeDir, workspaceRoot });
  const everything = JSON.stringify(diagnosis) + renderContextDiagnosis(diagnosis).join("\n");

  assert.ok(everything.includes("leaky"));
  assert.ok(everything.includes("tomlleak"));
  assert.ok(!everything.includes(secret));
  assert.ok(!/API_KEY|Authorization/.test(everything));
});

test("rendered text states it is static and prints no token figure", async () => {
  await write(join(homeDir, ".claude", "CLAUDE.md"), "rules\n");

  const text = renderContextDiagnosis(await diagnoseContext({ homeDir, workspaceRoot })).join("\n");

  assert.match(text, /static estimate from files on disk/i);
  assert.match(text, /does not know the real processed tokens/i);
  assert.match(text, /tools actually loaded/i);
  assert.ok(!/\d[\d,.]*\s*(k\s*)?tokens?\b/i.test(text));
  assert.match(text, /\d+ bytes/);
});

test("missing and malformed files are reported without throwing", async () => {
  await write(join(workspaceRoot, ".mcp.json"), "{ not json");
  await write(join(homeDir, ".claude.json"), "[1,2");
  await write(join(homeDir, ".claude", "CLAUDE.md"), "@~/.claude/missing.md\n");

  const diagnosis = await diagnoseContext({ homeDir, workspaceRoot });

  assert.deepEqual(diagnosis.mcpServers, []);
  assert.ok(diagnosis.unreadable.length >= 2);
  assert.doesNotThrow(() => renderContextDiagnosis(diagnosis));
  const empty = await diagnoseContext({ homeDir: join(root, "nowhere"), workspaceRoot: join(root, "nowhere2") });
  assert.deepEqual(empty.files, []);
});

test("caps the number of files and the size of each file read", async () => {
  const big = "x".repeat(300 * 1024);
  await write(join(homeDir, ".claude", "CLAUDE.md"), big);

  const diagnosis = await diagnoseContext({ homeDir, workspaceRoot });
  const entry = diagnosis.files.find((file) => file.path === "~/.claude/CLAUDE.md");

  assert.equal(entry.bytes, big.length);
  assert.equal(entry.skipped, "too-large");
  assert.ok(diagnosis.caps.maxFiles > 0 && diagnosis.caps.maxFileBytes > 0);
});

test("findings never change the doctor exit status or ok flag", async () => {
  const baseline = await runGlobalDoctorChecks(homeDir, { packageRoot });
  const shared = paragraph("shared rule");
  await write(join(homeDir, ".claude", "CLAUDE.md"), `${shared}\n`);
  await write(join(workspaceRoot, "AGENTS.md"), `${shared}\n`);
  await write(join(workspaceRoot, ".mcp.json"), "{ broken");

  const withFindings = await runGlobalDoctorChecks(homeDir, { packageRoot, workspaceRoot });

  assert.equal(withFindings.ok, baseline.ok);
  assert.equal(withFindings.hasDrift, baseline.hasDrift);
  assert.ok(withFindings.contextDiagnosis.duplications.length > 0);
});

test("a home with none of these files keeps the existing doctor checks unchanged", async () => {
  const { checks, ok } = await runGlobalDoctorChecks(homeDir, { packageRoot });

  assert.equal(ok, false);
  assert.equal(checks.find((check) => check.name === "~/.harness/state.json").status, "missing");
  assert.ok(!checks.some((check) => /context/i.test(check.name)));
  assert.deepEqual((await diagnoseContext({ homeDir, workspaceRoot })).files, []);
});

test("home .claude.json: server name is listed and no secret value leaks", async () => {
  const secrets = ["SECRET-ENV-111", "SECRET-HDR-222", "SECRET-ARG-333", "SECRET-TOP-444", "SECRET-OAUTH-555", "SECRET-PROJ-666"];
  await write(join(homeDir, ".claude.json"), JSON.stringify({
    oauthAccount: { accessToken: secrets[4] },
    apiKey: secrets[3],
    mcpServers: {
      homeSrv: { command: "run", args: [`--key=${secrets[2]}`], env: { K: secrets[0] }, headers: { Authorization: secrets[1] } }
    },
    projects: { [workspaceRoot]: { apiToken: secrets[5], mcpServers: { localSrv: { env: { K: secrets[0] } } } } }
  }));

  const diagnosis = await diagnoseContext({ homeDir, workspaceRoot });
  const everything = JSON.stringify(diagnosis) + renderContextDiagnosis(diagnosis).join("\n");

  assert.deepEqual(diagnosis.mcpServers.map((s) => `${s.name}:${s.scope}`).sort(), ["homeSrv:user", "localSrv:local"]);
  for (const secret of secrets) assert.ok(!everything.includes(secret), `leaked ${secret}`);
});

test("TOML strings and comments never yield server names; sub-tables yield the server only", async () => {
  const toml = [
    "[mcp_servers.safe]",
    'command = "x"',
    "[mcp_servers.safe.env]",
    'NOTE = """',
    "[mcp_servers.SYNTHETIC_SECRET]",
    '"""',
    "LITERAL = '''",
    "[mcp_servers.LITERAL_SECRET]",
    "'''",
    "# [mcp_servers.COMMENTED_SECRET]",
    'ARR = [',
    "  [1, 2],",
    "]",
    '[mcp_servers."quoted one"]',
    ""
  ].join("\n");
  await write(join(homeDir, ".codex", "config.toml"), toml);

  const diagnosis = await diagnoseContext({ homeDir, workspaceRoot });
  const everything = JSON.stringify(diagnosis) + renderContextDiagnosis(diagnosis).join("\n");

  assert.deepEqual(diagnosis.mcpServers.map((server) => server.name).sort(), ["quoted one", "safe"]);
  for (const bad of ["SYNTHETIC_SECRET", "LITERAL_SECRET", "COMMENTED_SECRET", '"env"']) assert.ok(!everything.includes(bad), bad);
  assert.ok(!diagnosis.mcpServers.some((server) => server.name === "env"));
});

test("TOML that cannot be parsed with confidence lists no servers and is reported unreadable", async () => {
  await write(join(homeDir, ".codex", "config.toml"), '[mcp_servers.ok]\nA = """never closed\n[mcp_servers.GUESS]\n');

  const diagnosis = await diagnoseContext({ homeDir, workspaceRoot });

  assert.deepEqual(diagnosis.mcpServers, []);
  assert.ok(diagnosis.unreadable.some((item) => item.path === "~/.codex/config.toml"));
});

async function trySymlink(target, path) {
  try {
    await symlink(target, path);
    return true;
  } catch {
    return false;
  }
}

test("an import that resolves into .ssh through a symlink is skipped and never opened", async (t) => {
  const marker = "SSH-PRIVATE-MARKER-999";
  const keyFile = join(homeDir, ".ssh", "id_notes.md");
  await write(keyFile, marker);
  await write(join(workspaceRoot, "CLAUDE.md"), "see @./rules.md\n");
  if (!await trySymlink(keyFile, join(workspaceRoot, "rules.md"))) return t.skip("symlinks unavailable");
  const opened = [];
  const fs = { readFile: (path, ...rest) => (opened.push(path), readFile(path, ...rest)) };

  const diagnosis = await diagnoseContext({ homeDir, workspaceRoot, fs });
  const everything = JSON.stringify(diagnosis) + renderContextDiagnosis(diagnosis).join("\n");

  assert.ok(diagnosis.unreadable.some((item) => item.path === join(workspaceRoot, "rules.md") && /skipped/.test(item.reason)));
  assert.ok(!everything.includes(marker));
  assert.ok(!opened.some((path) => path.includes(".ssh")));
});

test("a symlink whose target stays inside the workspace is still followed", async (t) => {
  await write(join(workspaceRoot, "docs", "real-rules.md"), "legit rules\n");
  await write(join(workspaceRoot, "CLAUDE.md"), "see @./rules.md\n");
  if (!await trySymlink(join(workspaceRoot, "docs", "real-rules.md"), join(workspaceRoot, "rules.md"))) return t.skip("symlinks unavailable");

  const diagnosis = await diagnoseContext({ homeDir, workspaceRoot });

  const entry = diagnosis.files.find((file) => file.path === join(workspaceRoot, "rules.md"));
  assert.equal(entry.bytes, Buffer.byteLength("legit rules\n"));
});
