# Team formation and approval

## Approval authority and substitution

The project router and the official team approval read one authority (`src/global/team/approval-authority.js`). An approval
covers an eligibility policy, never a frozen list of models: an authorized provider, evidence of its own that qualifies the model
for the responsibility, and the constraints the approval was given under. A composition fingerprint is history. Approval never
replaces current access, quota, billing, independence or launch authorization: every route still runs those gates.

When an approved model stops serving a role (supersession, loss of access, loss of qualification, quota exhaustion, execution
incompatibility) four rules decide, in this order of meaning:

1. An eligible alternative inside the policy: automatic, recorded substitution (`policy_substitution`), no reapproval.
2. Only an alternative outside the policy: a material change proposal that needs reapproval (`reapproval_proposal`).
3. No eligible alternative: the responsibility is blocked and the cause is explained; reapproval is not requested, because no
   concrete change would resolve it (`responsibility_blocked`).
4. Access unknown: refresh the evidence through `kairo team verify-access --refresh`, with bounded retries
   (`refresh_evidence`).

The router's scorer re-evaluates an approved seat the approval recorded as qualified; a seat that lost its qualification follows
the same rules (`qualification_lost`). See `docs/cli-reference.md` (project route, official approval) for the fields.

## Evidence gap seats

Formation and activation agree on evidence. A formed team never seats a model that activation refuses for a relative
primary-capability evidence gap when a measured resource is feasible: a measured resource may take a second role (at most
two per resource) even when its provider is under quota reserve pressure and the only alternative is a gap
(see `docs/intelligence.md`, the S14 cap widening). Floors, reviewer independence from the Builder provider and the
two-roles-per-resource limit are never relaxed for this.

Teams are chosen jointly, not role by role. After the coordinated assignment and the Builder/light exchange, a gap repair
pass looks at every seat that still carries a relative gap. If a floor-qualified resource with the missing evidence has a
free seat, it takes the gap seat. If it already holds two roles, one of its seats moves to a floor-qualified replacement that
has no relative gap of its own (smallest drop in measured fit, then price band of the moved seat's tier, then list price) and
the measured resource takes the gap seat. The pass runs at most two times over the team, never gives a resource a third role,
never moves a Builder to another provider than the other Builders and never trades one gap for another. Each changed seat's
reason starts with `Evidence gap repair:` and names the gap it resolved and the seat that moved.

When no measured resource is feasible, formation keeps the gap seat and `kairo team analyze --yes` says so when it stores
the proposal: one line per seat, naming the seat, the missing capability and the consequence:

```
Evidence gap: Deliverer has no usable terminalExecution evidence for claude-haiku-4-5; kairo team approve will be refused until the gap is resolved or you acknowledge it with kairo team assign --role Deliverer --model claude-haiku-4-5 --yes.
```

The line appears for a fresh draft and for a pending proposal stored by a re-analysis, and in `--json` output as
`evidenceGapWarnings`. It is printed only for `relative` gaps that approval would refuse; an `unmeasured` marker (no source
measures the capability for anyone) and a seat already acknowledged with `kairo team assign` produce no line.
`kairo team approve` is unchanged: it still refuses an unacknowledged gap seat with `capability_unverified`.
