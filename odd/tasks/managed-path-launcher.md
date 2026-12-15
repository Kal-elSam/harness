# managed-path-launcher
Objective: a stable launcher `<harness home>/managed/bin/kairo` that runs the active runtime from runtime.json, and a journaled rebind of the PATH kairo to it. Branch: integration/mvp. Delivery: local, uncommitted. Runner: node --test.

## Specs
S1. Owner request (Spanish, verbatim): "Agregar un lanzador estable en ~/.harness/managed/bin/kairo que lea runtime.json y ejecute siempre el runtime activo. Así no hay que volver a apuntarlo con cada instalación. Que runtime install y runtime migrate muestren en la vista previa, y después hagan, el cambio de ~/.local/bin/kairo a ese lanzador, con journal y rollback. Que runtime detect avise cuando el kairo del PATH no sea el administrado."
S2. Owner follow-ups (verbatim): "Comprueba si el launcher y los mecanismos de recuperación pueden funcionar independientemente de la orquestación." and "Preserva fail-closed, contención, permisos e independencia."
S3. (assumption, from the delegation) The launcher reads runtime.json at each call, execs the recorded node on `<runtimeRoot>/bin/kairo.js "$@"`, and fails closed (stderr message, non-zero exit) on a missing, corrupt or invalid state; it never falls back to another kairo and needs no hook, Claude session or orchestration.
S4. (assumption) install and migrate preview `rewrite <PATH kairo> -> <harness home>/managed/bin/kairo` when the PATH kairo is not already the launcher; `--yes` replaces it (symlink) inside the same journal; rollback restores it byte for byte; only a symlink into an @kal-elsam/kairo-runtime install or a Kairo-marked file inside the home is touched, anything else is kept and reported; a repeat changes nothing.
S5. (assumption) `runtime detect` and `runtime status` report `pathKairo: { path, target, managed }` and a warning line when it is not the managed launcher.

## Tasks
T1. S3 S4 S5. inline. done. RED: test/managed-launcher.test.js fails on HEAD (module missing); GREEN: 16/16.

## Log
L1 (2026-12-15). Original request, verbatim: see S1 and S2.
L2 (2026-12-15). Implementation notes: launcher text and PATH classification in src/global/runtime/managed-launcher.js (leaf module); journal steps `launcher` and `pathkairo` in managed-runtime.js reuse the existing transaction, intents, validation and restore code; journal validation allows the PATH kairo only as a file named kairo inside the home with no symlink above it, with a Kairo pre-image and a post-image that is exactly a link to this home's launcher.
