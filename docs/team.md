# Team formation and approval

## Evidence gap seats

Formation and activation agree on evidence. A formed team never seats a model that activation refuses for a relative
primary-capability evidence gap when a measured resource is feasible: a measured resource may take a second role (at most
two per resource) even when its provider is under quota reserve pressure and the only alternative is a gap
(see `docs/intelligence.md`, the S14 cap widening). Floors, reviewer independence from the Builder provider and the
two-roles-per-resource limit are never relaxed for this.

When no measured resource is feasible, formation keeps the gap seat and `kairo team analyze --yes` says so when it stores
the proposal: one line per seat, naming the seat, the missing capability and the consequence:

```
Evidence gap: Deliverer has no usable terminalExecution evidence for claude-haiku-4-5; kairo team approve will be refused until the gap is resolved or you acknowledge it with kairo team assign --role Deliverer --model claude-haiku-4-5 --yes.
```

The line appears for a fresh draft and for a pending proposal stored by a re-analysis, and in `--json` output as
`evidenceGapWarnings`. It is printed only for `relative` gaps that approval would refuse; an `unmeasured` marker (no source
measures the capability for anyone) and a seat already acknowledged with `kairo team assign` produce no line.
`kairo team approve` is unchanged: it still refuses an unacknowledged gap seat with `capability_unverified`.
