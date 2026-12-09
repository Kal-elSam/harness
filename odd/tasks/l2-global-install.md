# L2 Kairo unified global install

Objective: one global Kairo install with a single runtime authority (runtime.json). Branch: feat/l2-global-install. Delivery: ask-on-risk. Runner: `node --import ./test/helpers/test-isolation-preload.mjs --test`.

## Specs

S1 (owner, plan Engram #15944 accepted): "Acepto el plan de L2 registrado en Engram #15944 como dirección de implementación." Units: U1 single authority, U2 one name derivation, U3 selective responsibility registration, U4 Claude transports (kairo-claude), U5 Deliverer + MA55, U6 Codex integration, U7 migration, U8 rollback.
S2: "La recuperación efectiva de Deliverer y el cierre de MA55 son criterios obligatorios de aceptación de L2."
S3: "La autorización humana debe permitir operaciones de entrega relacionadas sin exigir confirmación individual para cada comando." / "Vincular las autorizaciones al proyecto, repositorio remoto, rama, SHA, operaciones permitidas y vencimiento." / "No permitir autorizaciones reutilizadas fuera de su alcance ni confiar exclusivamente en instrucciones del prompt, variables de entorno o marcadores no autenticados." / "Verificar que el control de entrega no pueda omitirse mediante otros transportes o herramientas."
S4: "Separar el registro de responsabilidades del registro de wrappers. kairo-claude es un transporte de ejecución, no un rol."
S5: "Preservar los principios de L3 ya registrados, incluyendo Code Mode, Graphify, carga progresiva y gestión de caché." / "Medir la ocupación inicial del contexto antes y después de la migración, incluyendo el comportamiento tras /clear."
S6: "No instalar, publicar releases ni activar el runtime global sin presentar previamente la evidencia de aceptación." / "No activar L1 hasta disponer de la integración correspondiente de L2."
S7 (cross-cutting, Engram #15948): "Composición dinámica según complejidad y riesgo." "Selección basada en aptitud, contexto, cuota y proximidad del reset." "Evitar modelos frontier para tareas mecánicas." "Delegación únicamente cuando aporte valor." "Ejecución determinista de pruebas, comprobaciones Git y evaluación RDD cuando corresponda." "Evidencia de modelos considerados, seleccionados y descartados." "Presupuesto de contexto por responsabilidad." "Independencia cuando el riesgo requiera revisión." "No introducir OpenCode como proveedor activo."
S8 (owner decision Engram #15889 conditions): runtime.json is the only authority for the active version; global CLI is only an entry point into the managed runtime; reuse setup, runGlobalSync and runGlobalInstall; one common runtime-resolution mechanism for plugins, hooks, MCP, wrappers and adapters; keep projectKey and per-project state; existing journal handles install, update, rollback; preserve configuration Kairo does not own; do not build another installer, routing system or project registry.

## Tasks

- T0 | S1-S8 | inline | done | this file created before first source write
- T1 | S1, S8 (U1 single runtime resolution) | delegated (writer: context backstop of orchestrator) | done, uncommitted; owner decisions recorded (L4, L5: legacy-only PATH fallback, lost/unavailable fail closed) | RED 2 pass/8 fail (rules 9-10 guard and previous-behaviour, already passing); GREEN 10/10; L5 correction RED 11 pass/5 fail, GREEN 16/16; verifier correction L6 RED 16 pass/5 fail, GREEN 21/21 in test/l2-u1-kairo-cli-resolution.test.js
- T2 | S1, S8 (U2 one name derivation) | pending | pending
- T3 | S1, S4 (U3 selective responsibility registration) | pending | pending
- T4 | S1, S4 (U4 Claude transports, kairo-claude) | pending | pending
- T5 | S1 (U6 Codex integration) | pending | pending
- T6 | S1, S2, S3 (U5 Deliverer + MA55) | pending | pending
- T7 | S1 (U7 migration) | pending | pending; U7 must remove the legacy PATH fallback (state 'legacy-unmigrated' in resolveKairoCli) after validated migration, reusing the existing managed journal
- T8 | S1, S6 (U8 rollback) | pending | pending
- T9 | S5 (context occupancy measurement before/after, incl. /clear) | pending | pending

## Log

L1 (2026-12-09, owner, verbatim):
- S1: "Acepto el plan de L2 registrado en Engram #15944 como dirección de implementación."
- S2: "La recuperación efectiva de Deliverer y el cierre de MA55 son criterios obligatorios de aceptación de L2."
- S3: "La autorización humana debe permitir operaciones de entrega relacionadas sin exigir confirmación individual para cada comando." / "Vincular las autorizaciones al proyecto, repositorio remoto, rama, SHA, operaciones permitidas y vencimiento." / "No permitir autorizaciones reutilizadas fuera de su alcance ni confiar exclusivamente en instrucciones del prompt, variables de entorno o marcadores no autenticados." / "Verificar que el control de entrega no pueda omitirse mediante otros transportes o herramientas."
- S4: "Separar el registro de responsabilidades del registro de wrappers. kairo-claude es un transporte de ejecución, no un rol."
- S5: "Preservar los principios de L3 ya registrados, incluyendo Code Mode, Graphify, carga progresiva y gestión de caché." / "Medir la ocupación inicial del contexto antes y después de la migración, incluyendo el comportamiento tras /clear."
- S6: "No instalar, publicar releases ni activar el runtime global sin presentar previamente la evidencia de aceptación." / "No activar L1 hasta disponer de la integración correspondiente de L2."
- S7: "Composición dinámica según complejidad y riesgo." "Selección basada en aptitud, contexto, cuota y proximidad del reset." "Evitar modelos frontier para tareas mecánicas." "Delegación únicamente cuando aporte valor." "Ejecución determinista de pruebas, comprobaciones Git y evaluación RDD cuando corresponda." "Evidencia de modelos considerados, seleccionados y descartados." "Presupuesto de contexto por responsabilidad." "Independencia cuando el riesgo requiera revisión." "No introducir OpenCode como proveedor activo."
- Authorization: "Una vez integrada L1 y confirmada la CI de main, autorizo iniciar L2 bajo ese alcance, priorizando autoridad global única, registro de responsabilidades, transportes, Deliverer y cierre de MA55."
- Context: L1 merged as fc2d6b696; main CI green on Node 22 and 24 (run 48414682919).
- Note: the earlier L1 text "No implementar ni instalar L2 todavía." is superseded by the authorization above.

L2 (2026-12-09, T0): feature doc created; T1 starts (U1, RED first). Engram mirror pending (Engram tools not used by builder; parent mirrors).

L3 (2026-12-09, T1, S1/S8): resolver `resolveKairoCli({ homeDir, allowAbsent = false })` in new leaf `src/global/runtime/managed-state.js` (state logic moved from managed-runtime.js, re-exported unchanged; the leaf avoids an import cycle through registry/adapters found in the first GREEN attempt). Valid state returns `{ state: 'valid', command: [nodePath, cliPath], nodePath, cliPath, runtimeRoot }` with no projectDir. Absent state throws unless `allowAbsent`, which returns `{ state: 'absent', command: ['kairo'] }`. Corrupt, incompatible or unreadable state always throws ManagedRuntimeError. Consumers rewired: MCP entry (`buildKairoMcpServerEntry({ homeDir })`), Claude kit (`planClaudeKit`, `kairo team` and `kairo continue` text), Codex pacing and guard hooks (`hookTarget(context)`: explicit `context.runtime`, then runtime.json, then the calling package). `managedAdapterContext` carries the explicit `runtime`. Differential: with no managed runtime, MCP entry, kit, CLAUDE.md section and Codex hook output are byte-identical to base HEAD.
L3 open decisions (not decided here): (a) absent managed state keeps the PATH `kairo` entry for MCP, kit and Codex; fail-closed everywhere would break existing installs. (b) a non-managed `sync` from a checkout now repoints Codex hooks to the bound runtime while runtime.json is valid. (c) a corrupt runtime.json now makes Codex planners and the kit preview throw. (d) integrations/claude-code/claude-managed-router.js named in the task does not exist; the live file is src/global/hosts/claude-managed-router.js, and its `--scope local` plugin steps belong to U4/U5. (e) plugin hooks register.ts already read runtime.json cliPath; no edit. (f) src/global/adapters/codex.js and src/global/sync.js build the Codex context from the calling package and are outside the allowed surfaces; their packageRoot is now superseded by hookTarget when runtime.json is valid.

L4 (2026-12-09, owner decisions on L3 open items, verbatim answer to (a): "Keep PATH fallback (Recommended)"):
- (a) Absent runtime.json keeps today's PATH `kairo` (state 'absent'); U7 migration later creates runtime.json and removes the fallback once validated.
- (b) Accepted as intended single-authority behavior: valid runtime.json wins over a checkout.
- (c) Accepted: corrupt or incompatible runtime.json fails closed.
- (d) T4/T6 use src/global/hosts/claude-managed-router.js.
- (e) Deferred to T5 (Codex integration).
- Leaf split `src/global/runtime/managed-state.js`: accepted.

L5 (2026-12-09, owner decision on the L4 (a) PATH fallback, verbatim): "Acepto la opción 1 como compatibilidad transitoria. El fallback a PATH debe existir únicamente para instalaciones heredadas no migradas. No permitir fallback ante corrupción, incompatibilidad, pérdida del estado gestionado o indisponibilidad del runtime activo. U7 debe retirar el fallback heredado después de validar la migración, reutilizando el journal existente."
- Implemented in T1: `resolveKairoCli` falls back to PATH `kairo` (state 'legacy-unmigrated') only when `managedEvidence` (src/global/runtime/managed-state.js) finds nothing: no runtime directory under managed/runtimes and no pending or committed journal in managed/journal. Evidence without runtime.json throws state 'lost'; runtime.json whose cliPath or nodePath is not a file throws 'unavailable'; corrupt and incompatible throw as before. `inspectManagedRuntime` keeps its states and adds `cause` ('lost' | 'unavailable') on its 'corrupt' results.
- T7 (U7): remove the legacy fallback after validated migration, reusing the existing journal.

L6 (2026-12-09, T1 verifier correction of 2fe6ffbba, findings F1-F5, one batch):
- F1 (high): `runClientMcpInstall` (src/global/mcp/client-install.js) resolves the CLI once through `resolveKairoCli({ homeDir, allowAbsent: true })` and passes it to `planClientConfig`/`buildClientEntry`/`inspectClientConfigText` (src/global/mcp/client-config.js, still pure, `cli` defaults to the legacy `kairo`). Claude Code and Codex entries, bound or not, now use the bound node and CLI; lost, unavailable and corrupt refuse before any write; a legacy home keeps `kairo`. RED test fail, GREEN pass.
- F2 (high): `listDir` in managed-state.js treats only ENOENT as absent; any other read error makes `inspectManagedRuntime` return `corrupt` with cause `unreadable`, so `resolveKairoCli` throws ManagedRuntimeError (never PATH). Test covers ENOTDIR (runtimes and journal) and EACCES (skipped as root).
- F3 (medium): `isHealthyKairoMcpEntry(entry, { cli })` and the Claude/Codex health judge accept the legacy `kairo` and the launch `resolveKairoCli` yields now (shared `kairoMcpArgs`); another runtime path, or a missing cwd for Cursor, stays unhealthy; with a refused runtime a present entry reports an error.
- F4 (medium): `kitCliText` (claude-kit.js) renders double-quoted words escaping backslash, quote, dollar and backtick; paths with spaces work; control characters (newline) still refuse. Safe paths render byte-identically.
- F5 (medium): rule 8 now asserts the pacing hook and the `activate: true` PreToolUse guard command, both on the bound node and runtime path, and that the guard leaves the pacing registration unchanged. It already passed: the guard code was correct, only the test was weak.
- Evidence: test/l2-u1-kairo-cli-resolution.test.js RED 16 pass/5 fail, GREEN 21/21; 17 related test files 234/234 pass.
