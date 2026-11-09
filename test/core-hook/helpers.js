// Shared helpers for the T1 product tests. They reuse the T0 harness (scratch HOME and HARNESS_HOME outside the worktree,
// real core via bin/kairo.js, never a model) instead of duplicating it.
export * from '../core-hook-t0/harness.js';
