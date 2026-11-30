# Selector viability snapshot

Base: `10b64c801fcbf13b0209f307ea217639d8d36222`. Capture date: 2026-11-13. Fixed clock: `2026-11-13T21:52:00.000Z`.

The one-time cache capture retains Claude and Codex model scoring fields listed in `fieldsKept.models`, their eligibility (`ok`, `reason`, `installed`), and registry identities with the evidence fields listed in `fieldsKept`. Display names are replaced with model IDs. Cache capacity and entitlement maps are not copied. Some unrestricted free-text fields were omitted for sanitization; this snapshot is not a byte-for-byte copy of the live selector inputs.

Capacity windows are synthetic and use the runtime window fields, including reset timestamps. Pace is clamped to 0.01–4 for nonzero quota, with zero preserved, as in `quota-pacing.js`. Synthetic role capabilities and catalog entries come from public built-in helpers. The role catalog and capabilities, four capacity scenarios, Explorer aptitude attempt, five Explorer outcome records, and rebuild profile (role requirements, risks, architecture, and demand assessment) are synthetic. The aptitude record carries operational/real-bridge labels solely to exercise production selection; it is NOT a real execution. The selector-only project demand remains null. Probe and validator identities are frozen and checked against the public probe helper.

R1 and R2 execute the public rebuild, preflight, selection, strategy reads and preview logic with the frozen inputs and fixed clock. The harness stubs provider snapshot, provider list, Gentle availability, recovery, usage history, project profiling and role-catalog loading; its snapshot reads the actual temporary strategy store. No live provider or home-state cache is used. The owned evidence store and telemetry are built by public helpers. The tests mock `Date.now` and inject the fixed service clock. These are synthetic rebuild scenarios, not a complete recording of a real project.

The `sensitivity` records are synthetic: one Builder aptitude pass for Codex Luna, six failed Builder outcomes for Codex Terra, six failed Quality Lead outcomes for Claude Fable, and a high-demand profile with synthetic risks and architecture. The operational labels on the aptitude record do not represent an execution.

## Re-recording on base 0b88c312f (2026-11-30)

The frozen inputs (`inputs.json`) are unchanged. The expected outputs were re-recorded to the behavior of base `0b88c312f`. Every difference was located by replaying the 24 cases on each selector-relevant commit of the linear range `10b64c801..0b88c312f` (104 commits, no merges); the selector output changed at exactly seven commits, and the output at `0b88c312f` equals the re-recorded expectations. No difference was left unexplained. Commits that changed a seat and a later commit that restored it (for example Explorer and Deliverer seats moved by `9a1b850a1` and restored by `aa415f82a`) are not listed as changes. The billing checkpoint `ffa57ab17` changed no output of these cases.

Policies behind the changes:

- `e88365d60` standard team fallback: standard candidates fill a role that evidence cannot seat, under the same reviewer independence and Builder unity rules, so independent review roles are no longer left `BLOCKED reviewer_independence`.
- `9a1b850a1` frontier class from catalog price position: a resource is frontier when its list price is the top level of its own provider, which moves Builder from Fable to Sonnet 5.5 and the lead roles from Fable to Opus 5.5, and reseats several light and review roles.
- `aa415f82a` tier band seating: each role prefers the price band of its tier.
- `d735dd8b1` light roles on the cheapest qualified model and `dae6db88c` comparable benchmark variants: reorder the light Explorer and Test Repro Runner seats.
- `1016fa18c` identity admission: evidence persisted without a served-model identity no longer counts as an operational proof, so the synthetic aptitude records of this fixture no longer admit their model.

Changed expectations (old -> new, reason):

- C1 quality and efficient: Builder claude-fable-5-1 -> claude-sonnet-5-5 and Technical Lead claude-fable-5-1 -> claude-opus-5-5 (`9a1b850a1`); Quality Lead BLOCKED reviewer_independence -> codex gpt-6-luna (`e88365d60`).
- C2 zero and C2 nine, quality and efficient: Technical Lead and Quality Lead claude-fable-5-1 -> claude-opus-5-5 (`9a1b850a1`).
- C3 provider balance quality and efficient: Reviewer BLOCKED reviewer_independence -> codex gpt-6.1-sol (`e88365d60`); Test Runner codex gpt-6.1-terra (quality) or gpt-6-luna (efficient) -> claude-haiku-5-5 (`9a1b850a1`, then `aa415f82a`); Debugger (fix) claude-fable-5-1 -> claude-haiku-4-5-20251001 and Architect codex gpt-6-astra -> claude-fable-5-1 (`9a1b850a1`).
- C4 quality and efficient: Builder claude-fable-5-1 -> claude-sonnet-5-5 and Technical Lead claude-fable-5-1 -> claude-opus-5-5 (`9a1b850a1`); Security Reviewer BLOCKED -> codex gpt-6-luna (`e88365d60` seated gpt-6.1-sol, `9a1b850a1` gpt-6-luna); Quality Lead BLOCKED -> codex gpt-6.1-terra (`e88365d60` seated gpt-6-luna, `9a1b850a1` gpt-6.1-terra); Reviewer BLOCKED -> codex gpt-6.1-sol (`e88365d60`).
- C5 quality and efficient: Technical Lead and Quality Lead claude-fable-5-1 -> claude-opus-5-5 (`9a1b850a1`); Explorer codex gpt-6-luna -> claude-haiku-5-5 (`dae6db88c`).
- R1 public rebuild: error reviewer_independence (Quality Lead) -> a suggested, ready team equal to C1 (`e88365d60` removed the block; `9a1b850a1` Builder, Technical Lead and Quality Lead; `1016fa18c` Quality Lead gpt-6.1-terra -> gpt-6-luna and Explorer codex gpt-6-luna -> claude-haiku-5-5).
- R2 public rebuild: Technical Lead and Quality Lead claude-fable-5-1 -> claude-opus-5-5 (`9a1b850a1`); the Explorer seat stays codex gpt-6-luna, so the rebuilt team is C5 with that Explorer.
- E1 codexWeekly9 and codexHealthy, quality and efficient: Builder pool [codex gpt-6-luna] -> [claude-opus-5-5, claude-sonnet-5-5, codex gpt-6.1-terra] and Builder codex gpt-6-luna -> the control seat (claude-sonnet-5-5 under codexWeekly9, codex gpt-6.1-terra under codexHealthy), so the team equals C1 or C5 (`1016fa18c`: the synthetic Luna aptitude pass carries no served-model identity and no longer admits Luna); the other seats follow `9a1b850a1`, `aa415f82a` and `dae6db88c`.
- T1 quality and efficient: Builder claude-fable-5-1 -> claude-sonnet-5-5 and Technical Lead claude-fable-5-1 -> claude-opus-5-5 (`9a1b850a1`); Quality Lead BLOCKED -> codex gpt-6-luna (`e88365d60`); Test Repro Runner codex gpt-6-luna -> claude-haiku-5-5 (`9a1b850a1` through `dae6db88c`). The measured Terra Builder failures still remove gpt-6.1-terra from the Builder evaluation.
- T2 quality and efficient: Quality Lead BLOCKED -> claude-opus-5-5 (`e88365d60` seated claude-haiku-5-5, `9a1b850a1` claude-opus-5-5); Technical Lead claude-fable-5-1 -> claude-opus-5-5 (`9a1b850a1`); Explorer codex gpt-6-luna -> claude-haiku-5-5 (`dae6db88c`); the team now equals C5.
- D1 codexWeekly9 public rebuild: error reviewer_independence (Quality Lead) -> a suggested, ready team equal to C1 with the raised demand floor explanation (same commits as R1).
- D1 codexHealthy public rebuild: Technical Lead and Quality Lead claude-fable-5-1 -> claude-opus-5-5 (`9a1b850a1`); the team is C5 with the codex gpt-6-luna Explorer, as in R2.

## Re-recording for stage 02 Unit 3 (2026-11-30)

Replayed on `integration/runtime-stage-02` with the Unit 3 changes (one generation and eligibility policy on every routing path,
concrete refusal reasons). The frozen inputs (`inputs.json`) are unchanged and all 24 cases produce exactly the recorded outputs:
there is no difference to attribute. Reason: the generation exclusion only removes a row that is superseded (published lifecycle,
or catalog lineage `superseded` with an accessible newer generation), and no frozen model is: the nine models carry `lifecycle`
`current`, except `claude-haiku-4-5-20251001`, which carries `unknown` and no lineage. The concrete refusal reasons are route
output and do not reach `buildAiTeam`, `buildEfficientTeam`, `qualifiedRolePool` or the public rebuild compared here.
