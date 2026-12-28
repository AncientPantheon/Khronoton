# `pythia-ttl-feasibility-floor` design

**Urgency note:** per Pythia's 2026-12-28 handoff (`HANDOFF-pythia-to-khronoton-sizing-v2.md`,
supersedes the earlier chunking-only handoff), this is the one ask of six marked BLOCKING —
"the Ouronet Hub cannot run its evict until this changes." Scoped tightly and shipped on its
own, ahead of the other five asks (byte chunking, 413 handling, error-body surfacing, the
25,000-leg wave API, client-side per-leg TTL validation), which are real but non-blocking and
get their own follow-on design.

## Problem

Pythia v3.5.0 added a feasibility check at `append`/`finalize`: it refuses (400
`ttl-infeasible`/`ttl-infeasible-on-append`) a batch whose projected drain time, plus its
presumed-lost recovery window, exceeds the batch's earliest leg expiry. `pure/fanout-ttl.ts`'s
`estimateFanoutTtlSeconds` has no concept of this — its "delivery floor" term
(`legCount * PYTHIA_DELIVERY_FLOOR_SECONDS_PER_LEG`, 15s/leg) was sized in the prior
`pythia-batch-routing` topic purely to avoid the mempool-expiry trap (a too-short `ttl` silently
dropping a fan-out's tail), using a much slower assumed throughput (1/15 ≈ 0.067 legs/sec) than
Pythia's now-published real worst-case drain rate (0.49 legs/sec at the Hub's own step-12 gas
profile). That makes today's formula MORE generous per leg than Pythia's new requirement at
small-to-mid leg counts — but the two differ in a way that matters at the tail: this file's own
hard cap (`CHAINWEB_MAX_TTL_SECONDS - TTL_SAFETY_MARGIN_SECONDS` = 169,200s, a defensive 1-hour
margin below chainweb's actual 172,800s ceiling) flatlines well before Pythia's own required
minimum does (which climbs, using Pythia's own formula, to 172,796s at the largest single batch
any legal ttl can satisfy, 33,868 legs) — so above that point, today's output is genuinely BELOW
what Pythia's v3.5.0 feasibility check demands, and the batch is refused at `append`/`finalize`.

Verified independently rather than trusting the handoff's numbers at face value: re-derived
Pythia's own published "required minimum" table (100/1,000/5,000/10,000/20,000/25,000 legs) from
their stated closed form, `ttl = min(172800, ceil((legs / 0.49) * 2.5))`, and it reproduces every
one of their six published values exactly. The handoff's prose claim that today's formula
"happens to clear it" only up to 1,400 legs does not reproduce from batch leg-count alone against
our own current formula (current output stays comfortably above Pythia's required minimum well
past 1,400, not falling behind until ~33,868) — most likely because Pythia's real feasibility
check runs against the WHOLE undelivered same-chain backlog, not just one batch in isolation (the
handoff's own §2(e) says exactly this for the 25,000-item cap; the same backlog-wide computation
is the stated mechanism for the ttl check too), so a live hub with other in-flight chain-0 traffic
sees a materially larger effective "legs" than any one evict run's own batch size — the 1,400
figure is very likely the Hub's own observed backlog state at verification time, not a pure
function of batch size alone. This does not change what to build: regardless of how the real
crossover point is explained, our own formula structurally under-shoots Pythia's published,
reproducible closed form once a batch gets large enough, and the fix is the same either way —
replace the stale delivery-floor term with Pythia's actual, current formula.

## Approach

Replace `fanout-ttl.ts`'s delivery-floor subterm. Keep the function's existing shape (still
`max` against the gas-based mining-time term — relevant independent of Pythia, for the case
where a leg never goes through Pythia at all and submits straight to a node; still floored at
`baseTtlSeconds`; still one `estimateFanoutTtlSeconds` call per fan-out), but:

- Replace `PYTHIA_DELIVERY_FLOOR_SECONDS_PER_LEG` (15, "seconds per leg") with
  `PYTHIA_DRAIN_LEGS_PER_SECOND` (0.49, "legs per second") — Pythia's own published worst-case
  chain-0 drain rate at the Hub's step-12 gas profile, matching the handoff's own units and
  worked table exactly (so this package's constant is directly diffable against theirs, not an
  inverted/rescaled restatement). Per the handoff's own §5 Q3, made **injectable** via a new
  `EstimateFanoutTtlOptions.pythiaDrainLegsPerSecond` field — a deployment on a different chain
  or gas profile has a different real rate, and 0.49 is Pythia's own number for one specific
  profile, not a universal constant.
- Replace the implicit "×1" multiplier with `PYTHIA_FEASIBILITY_SAFETY_FACTOR` (2.5) — the exact
  margin the handoff derives from Pythia's own admission rule (a lost leg isn't convicted until
  1.5× drain, then needs another 1.0× drain to be re-placed and mined: 1.5 + 1.0 = 2.5). Also
  made overridable (`EstimateFanoutTtlOptions.pythiaFeasibilitySafetyFactor`), for the same
  injectability reason, though changing it independently of Pythia's own enforcement would be
  unusual.
- New floor term: `pythiaFeasibilityFloorSeconds(legCount, drainLegsPerSecond, safetyFactor) =
  ceil((legCount / drainLegsPerSecond) * safetyFactor)` — exported standalone (not just inlined)
  so it can be unit-tested directly against Pythia's own six published table values byte-for-byte,
  and so a future wave-orchestration helper (the separate, non-blocking topic this handoff also
  asks for) can reuse the identical formula to size each wave's own ttl without re-deriving it.
- **Drop the 1-hour safety margin on the hard cap.** The handoff is explicit: "Clamp hard at
  172,800 regardless" — and Pythia's own worked "largest batch any legal TTL can satisfy" example
  (33,868 legs, needing exactly 172,796s) treats 172,800 itself as a legal, acceptable value, not
  an exclusive boundary. Chainweb's own documented expiry predicate (`expired <=> now >
  creationTime + ttl`, strictly greater — per the earlier Pythia verification spec, §7.2) confirms
  `ttl` at exactly the ceiling is not itself invalid. The old margin predates that confirmation and
  was a defensive guess; Pythia is now the live-verified authority on this exact number, so this
  removes the stale guess rather than keeping a second, undocumented safety factor stacked on top
  of the handoff's own already-derived 2.5×. The clamp becomes exactly `CHAINWEB_MAX_TTL_SECONDS`
  (172,800).

In practice, once the separate (non-blocking) 25,000-item batch cap ships, no real batch ever
gets close to the 169,200-vs-172,800 margin dispute zone at all (25,000 legs needs only 127,552s
either way) — but `estimateFanoutTtlSeconds` is called at PLAN time, before any batch-size
decision exists, so it must be correct in isolation too.

## Acceptance criteria

- [x] `pythiaFeasibilityFloorSeconds` reproduces all six of Pythia's published required-minimum
      values exactly: 100→511, 1,000→5,103, 5,000→25,511, 10,000→51,021, 20,000→102,041,
      25,000→127,552.
- [x] `estimateFanoutTtlSeconds`'s output is `>=` Pythia's required minimum at every one of those
      six leg counts, and at the stated largest-single-batch figure (33,868 legs → 172,796s).
- [x] The hard cap is exactly `CHAINWEB_MAX_TTL_SECONDS` (172,800), not 169,200 — no leg count,
      however large, ever produces a value above it.
- [x] `pythiaDrainLegsPerSecond`/`pythiaFeasibilitySafetyFactor` are both overridable per-call,
      defaulting to Pythia's own published 0.49/2.5.
- [x] `evict.ts`'s existing call site needs zero changes (same call shape, new defaults only) —
      confirmed via its own existing tests still passing unmodified.
- [x] Every pre-existing `fanout-ttl.test.ts` test either still passes unmodified or is updated
      with an explicit note explaining why its old expected value was itself stale (e.g. the
      1000-leg "exactly 15,000" assertion, which encoded the OLD formula's own output).
- [x] Full suite green, `tsc --noEmit` clean, `npm run build` clean.

## Out of scope (own follow-on design, non-blocking)

- (a) chunk `appendToBatch` by bytes, not count.
- (b) stop blind-retrying a 413 unchanged; halve-and-retry-once instead.
- (c) surface Pythia's full error body (indices, remedy) on `PythiaHttpError`, not just status.
- (e) refuse at build time to assemble a batch over 25,000 legs; a wave-orchestration helper that
      signs/submits wave N+1 only after wave N's `getBatchStatus` shows `queued === 0 && placed
      === 0`.
- (f) client-side validation that a leg's `meta.creationTime`/`meta.ttl` are numeric, second-
      valued, and within the chainweb ceiling, before ever sending it to Pythia.
