# Upstream resync scoping: should sqlglot-js move its pin off `91119bc`?

**Status:** analysis only. No port code, pin, or tooling was changed to produce this document. All counts below were measured on 2026-11-19 against a read-only clone of `tobymao/sqlglot` (`/var/lib/agor/.agor/pins/sqlglot-head`, fetched to `origin/main` = [`d53acffcf`](https://github.com/tobymao/sqlglot/commit/d53acffcf3ab0cb8ae8da9151b740e0a59d52baf)) and the pinned checkout (`/var/lib/agor/.agor/pins/sqlglot-complete-pin` @ [`91119bc`](https://github.com/tobymao/sqlglot/commit/91119bcaac977ede6f4a641bdda593b0015ef998), 2026-08-21).

## Executive summary

- The pin is **797 commits / 90 days** behind upstream `main` — and the project's own agreed policy (continuous weekly resync from P5, Ben confirmed "Pin first" in Q4) has **never run once**: no `resync`-named commit or branch exists in this repo's history, and the one written proposal to formalize a catch-up (`docs/verification/v0-readiness.md`, 2026-09-21) explicitly says *"not an approved policy change"* and set a 2026-10-05 checkpoint that passed seven weeks ago with no action.
- The gap is large but not wild: net source churn is **~91 LOC/day**, matching the plan's own ~85 LOC/day estimate almost exactly. Breaking-change commits are **13.3%** (106/797), well under the plan's ~33% planning assumption. The scary number is velocity, not size: commit rate nearly **quadrupled** from August (3.5/day) to November (15.4/day so far).
- None of the 10 known upstream session-statement gaps (Postgres `DISCARD`/`SET search_path`/`RESET`/transaction modes, Databricks `SET TIME ZONE`, TSQL isolation level, `CURRENT_ROLE`) got fixed upstream — so no `contrib/sessionState` fallback reader can be retired yet — but I also found **no AST-shape change in those specific grammar paths**, so a resync should not silently break session-state parsing either.
- The resync **mechanism is already built** (`make corpus` → `make resync` → `make accept-corpus`, ratchet rules 4/5, PR-relative gates) but has **never been exercised against a real pin move**, its default reference path (`/tmp/sqlglot-ref`) is currently missing on disk, and the deny-list regenerators point at a second, also-missing path (`/tmp/sqlglot-ref-regex`). The doc's description of "weekly `make resync`" is broader than what the Makefile target actually does.
- A full one-cut resync touches 214 files and ~8,200 net source lines — comparable in scale to the Epic 10–13 wave (R85–R130, ~46 rounds over 15 days) that took the port from ~75% to full dialect breadth. **I did not find anything that makes staging unnecessary**, and the risk that matters most isn't porting effort — it's that the gateway keys its results cache off sqlglot-js's generated SQL text, so any normalization change is a one-time full cache invalidation across every tenant.

**Recommendation:** don't do a full one-cut resync. Run a **time-boxed staged resync** (Option B), gated dialect-slice-first (Option C's commit subset as stage 1), with a go/no-go checkpoint after stage 1, and only after fixing the two broken default reference paths and proving `make corpus`/`make resync` actually work end-to-end on a no-op rebuild of the current pin.

**Decisions needed from Ben** (full list and my recommendation in §6):
1. Approve actually running the resync machinery for the first time (currently it's agreed-but-dormant policy), and accept a new multi-week effort line item.
2. Pick a resync shape: full cut vs. staged vs. gateway-slice-first cherry-pick vs. "keep pinning, just file the upstream contributions" (§4).
3. Accept that the first resync will cold-start the gateway's results cache for every tenant, and decide the rollout gate (shadow-compare before flipping the gateway's own pin).
4. Decide whether to fix `/tmp/sqlglot-ref` / `/tmp/sqlglot-ref-regex` and actually run `make resync` once now, independent of a resync decision, just to stop finding out the tooling is broken at the worst time.

---

## 1. Gap size

| Measure | Value |
|---|---|
| Commits, pin → `origin/main` | **797** (0 first-parent merges — upstream squash-merges PRs) |
| Elapsed | 90 days (2026-08-21 → 2026-11-19) |
| Minor releases shipped | **16** (`v30.18.0` … `v30.33.0`; pin sits just after `v30.17.0`) |
| Files changed (`sqlglot/` + `tests/`) | 214 |
| Lines changed (`sqlglot/` + `tests/`) | +28,205 / −3,632 |
| Lines changed, **source only** (`sqlglot/`) | 145 files, +10,799 / −2,561 (net **+8,238**) |
| Lines changed, **tests only** (`tests/`) | 69 files, +17,406 / −1,071 |
| Dialect declarative test calls (`validate_identity`+`validate_all`) | 7,222 (pin) → **8,470** (+17.3%) |
| Total `sqlglot/` LOC | 80,413 (pin) → **88,651** (+10.2%) |
| New/removed dialects | **none** — still 34/34, matching `src/dialects/` 1:1 |
| New/removed top-level files | +`optimizer/helpers.py` (64 LOC), +`typing/sqlite.py` (9 LOC); nothing deleted |
| `// py:`-anchor-relevant files changed | `parser.py` (+800/−252), `generator.py` (+629/−106) — exactly the 2 files carrying the most anchors |

**Commits by month:** Aug 38, Sep 146, Oct 321, Nov (19 days) 292 — **daily commit rate roughly quadrupled** over the window (≈3.5/day → ≈4.9/day → ≈10.3/day → ≈15.4/day). The gap will keep growing faster the longer this waits.

**Net churn vs. the plan's own estimate:** PORT_PLAN.md §5.1 budgeted "~85 LOC/day, ~98% additive." Measured source-only net churn is **8,238 / 90 ≈ 91.5 LOC/day** — the planning assumption held up well. The earlier "33% of commits carry a breaking-change marker" assumption did not: measured breaking-commit share is 106/797 = **13.3%** (see §2).

### "Port-relevant" share

Unlike a port that only tracks the slice one consumer needs, this project's charter (PORT_PLAN.md §7) is full upstream parity: `src/dialects/` already matches upstream's dialect count 34-for-34, and `src/optimizer/` is 10,828 LOC against upstream's 11,243 (96%). So there is no narrower "in-scope" file list to restrict to — **nearly the entire measured diff is port-relevant** by the project's own stated scope. The one genuinely out-of-scope corner is `sqlglotc/` (upstream's optional mypyc-compiled accelerator, a pre-existing feature with no measured diff-relevant change) and the Python-only executor (`sqlglot/executor/`, deliberately never ported, and the diff there is tiny: +16/−1).

The only subset that *is* meaningfully narrower is the **gateway's own consumption surface** (Postgres/Snowflake/Databricks+Spark/Hive chain + optimizer + the two `contrib/` modules) — see §5 for why that distinction matters, and the count: **313 of 797 commits (39%)** touch a file in that surface (postgres/snowflake/databricks/spark/spark2/hive dialect+parser+generator+typing files, `tokenizer_core.py`, `dialect.py`, or anything under `optimizer/`).

### Per-subtree churn (insertions/deletions, source only)

| Subtree | + | − | files |
|---|---|---|---|
| `optimizer/` | 2,837 | 1,052 | 19 |
| `generators/` (per-dialect) | 2,171 | 457 | 31 |
| top-level (`parser.py`, `generator.py`, `tokenizer_core.py`, …) | 2,025 | 506 | 13 |
| `parsers/` (per-dialect) | 1,938 | 251 | 27 |
| `expressions/` | 435 | 74 | 15 |
| `typing/` | 428 | 47 | 12 |
| `dialects/dialect.py` (shared base) | 499 | 64 | 1 |
| `executor/` | 16 | 1 | 1 |

Heaviest single files: `parser.py` (+800/−252), `optimizer/pushdown_projections.py` (+523/−225), `optimizer/qualify_columns.py` (+472/−220), `generator.py` (+629/−106), `generators/duckdb.py` (+528/−161, DuckDB is not gateway-consumed but is a `validate_all` write target for 449 test calls), `optimizer/unnest_subqueries.py` (+397/−87), `parsers/teradata.py` (+399/−30).

---

## 2. What changed upstream, qualitatively

**Conventional-commit type breakdown (797 commits):**

| Type | Count | Breaking (`!`) subset |
|---|---|---|
| `fix` | 467 | 84 |
| `feat` | 79 | 16 |
| `chore` | 23 | 2 |
| `refactor` | 11 | 4 |
| `perf` | 7 | 0 |
| `test` | 5 | 0 |
| `ci` | 2 | 0 |
| other (`revert`/`docs`/`build`/typo-cased) | 5 | 0 |
| **Total breaking (`!` marker)** | — | **106 (13.3%)** |

14 of the 16 releases since the pin carry a headlined `BREAKING CHANGES` section in [`CHANGELOG.md`](https://github.com/tobymao/sqlglot/blob/main/CHANGELOG.md) — e.g. [`094509a`](https://github.com/tobymao/sqlglot/commit/094509aad83fff575f1b4d198e4d03c21c432e58) "merge `SortArray` into `ArraySort`" (v30.x), [`9d2966e`](https://github.com/tobymao/sqlglot/commit/9d2966ed3f8a7f0d370846dbae1579b40ddc2924) "defer scope annotation until qualification is complete," [`65a0e22`](https://github.com/tobymao/sqlglot/commit/65a0e22447fcca9ea4a89f6167954fbb872c8e6d) "new projection pushdown algorithm." Full breaking-commit list: 106 commits, dominated by `optimizer` (≈45), then scattered across `postgres`/`snowflake`/`duckdb`/`sqlite`/`mysql`/`clickhouse`/`fabric`/`tsql`. 164 of the 797 commits touch a Postgres/Snowflake/Databricks/Spark/Hive/`tokenizer_core`/`dialect.py` file directly; combined with `optimizer/` the union is **313 commits (39%)**.

**Structural refactor:** the in-flight monolith-vs-per-dialect split noted at pin time has **not progressed**. `parser.py`/`generator.py` still coexist unchanged-in-shape alongside `parsers/`/`generators/`/`expressions/`/`typing/` — no new directory, no file moved or renamed, no dialect added or removed (`git diff --diff-filter=AD` shows only 2 small new files, `optimizer/helpers.py` and `typing/sqlite.py`, and zero deletions). **No anchor-breaking rename happened**, only line-number drift from in-place edits.

**Expression-layer changes:** 28 new `Expression` subclasses (`Agg`, `FromJson`, several Teradata-specific nodes, several new `*Property` nodes, `WeightString`, `FindInSet`, …), 2 removed/restructured (`SortArray` merged into `ArraySort`; `Inline`'s base classes changed from `(Expression, Func)` to `(Expression, Func, UDTF)`). None of these touch Postgres/Snowflake/Databricks session-statement grammar.

**Tokenizer:** `tokenizer_core.py` gained shared `_read_byte_escape`/`_read_numeric_escape`/`_scan_numeric_escape` methods (+248/−26), consumed by a cluster of breaking string-escape fixes across Postgres/DuckDB/Redshift/ClickHouse/BigQuery/Snowflake (e.g. [`5fe5606`](https://github.com/tobymao/sqlglot/commit/5fe5606b905f38930017149c4a6e3d1b3a3a5616), [`e3f71dc`](https://github.com/tobymao/sqlglot/commit/e3f71dc1a1186ada4b017a5f2498b8c2b0a8a25b)). This is a genuine new cross-cutting base-tokenizer feature the port would need to add, not just a per-dialect tweak. No Rust-tokenizer/`sqlglotc` changes are in scope — `sqlglotc` (the mypyc-compiled accelerator that replaced the old Rust tokenizer) already existed at the pin and has zero semantic diff; it's build-tooling, not grammar.

**Session-statement gaps — directly checked against current `origin/main`:**

| Gap (from prior scoping) | Fixed upstream? |
|---|---|
| Postgres `DISCARD` → Command | **No** — no `DISCARD` entry anywhere in `postgres.py`/`tokens.py` |
| Postgres `SET search_path/SCHEMA/ROLE/SESSION AUTHORIZATION` | **No** — still the generic `_parse_set`/`SET_PARSERS` trie, no new Postgres-specific entries |
| Postgres/DuckDB `RESET` → Command | **No** — `"RESET": TokenType.COMMAND` unchanged in both |
| Databricks `SET TIME ZONE` / bare `RESET` | **No** — no diff in `databricks.py`/`hive.py` touching this |
| TSQL `SET TRANSACTION ISOLATION LEVEL` | **No** — no diff in `tsql.py`/`dialects/tsql.py` touching isolation level |
| Postgres `START TRANSACTION ISOLATION LEVEL` / `ABORT` / `BEGIN READ ONLY` | **No** — no diff touching these in `postgres.py`/`parser.py` transaction handling |
| `CURRENT_ROLE` (our one deliberate divergence) | **No** — `exp.CurrentRole` + parser rule unchanged, still no tokenizer keyword |

Net effect: **no `contrib/sessionState.js` fallback reader can be retired by this resync**, but I also found **no AST-shape change in the grammar paths those fallback readers depend on** (transaction tokens, `BEGIN`/`SET` dispatch) — this is evidence from targeted grep against the specific statements in scope, not an exhaustive diff of every related code path, so treat it as a strong signal rather than a proof.

The local draft at `/var/lib/agor/.agor/pins/sqlglot-head` branch `upstream-draft/postgres-discard-command` (commit `13c532b8b`, **not pushed**) is still the only prepared upstream contribution; Linear [AIR-2380](https://linear.app/airbrx/issue/AIR-2380) ("14.5 Upstream contribution #1 … draft patch ready for Ben to post") is still in Backlog, unactioned.

---

## 3. Mechanics of a resync in this repo

The pipeline is **already built**, in three Makefile targets, deliberately split (per a Codex review comment in the Makefile itself) so a destructive rebuild can never silently clobber the previous baseline before `resync` has a chance to diff against it:

```
make corpus         # re-harvest atoms + both oracles (needs python3 + $(REF), default /tmp/sqlglot-ref)
make resync         # node test/runner.mjs --resync  — READ-ONLY classification vs the OLD baseline (ratchet rules 4/5)
make accept-corpus  # node test/runner.mjs --baseline — explicit human write that replaces the baseline
```

There is also `make sync`/`make snapshot` (`tools/sync_report.py`, the upstream-method-manifest diff → work-item generator from PORT_PLAN §3.7) — a **separate** target from `resync`, not folded into it.

**Two things are currently broken and would block a first real run:**
- `make corpus`'s default `$(REF)` is `/tmp/sqlglot-ref`, which **does not exist** on this box right now (the known tmpfs-ageing issue that previously gutted the pin itself). Running `make corpus` with no override fails immediately; a resync needs `REF=` pointed at a real checkout.
- The deny-list regenerators (`tools/deny/gen_operators.py`, `gen_implicit_str.py`, `gen_py_builtins.py`, `instrument_operators.py`, `recall_check.py`) default to a **third, different** path, `/tmp/sqlglot-ref-regex`, which also doesn't exist. Deny-list regeneration is not wired into `make corpus` or `make resync` at all — it must be run by hand, with an explicit `--ref` override.

**What PORT_PLAN.md §5.1 says "weekly `make resync`" does is broader than what the `resync` Makefile target actually does.** The plan describes one weekly step producing corpus diff + manifest diff + regenerated deny-lists + a filed issue. In the actual repo these are at least four separate manual steps (`make corpus`, `make resync`, `make sync`, then the deny-list scripts by hand), and **there is no issue-filing automation anywhere** in `tools/` or `.github/`. This is a real doc-vs-implementation gap, not something I resolved — flagging it for whoever runs the first resync.

**Ratchet mechanics (already correct and already enforced):** an atom (test case) enters `quarantine` only if its `input_id` is brand-new at resync time (rule 4); an atom whose `input_id` is known but whose `expect_hash` changed can **never** be quarantined — it hard-fails and needs an explicit human decision recorded in `UPSTREAM-NOTES.md` (rule 5, "the single most dangerous failure mode available to this design" per the plan's own words). Corpus size today: **15,540 atoms** (`corpus/PROVENANCE.json`), matching the pin exactly; a real resync against `origin/main` would regenerate this and some unknown number of new `input_id`s would land in quarantine (I did not run `make corpus` against a new ref to measure this — doing so was out of scope for a read-only report and the default ref path is broken anyway).

**Anchors:** the official `tools/lint_anchors.mjs` (scoped to 8 files: `generator.js`, `parser.js`, and `parsers/{snowflake,hive,spark2,spark,databricks,postgres}.js`) currently reports **882 member anchors, 0 bad** — essentially unchanged from the historical 883 figure. Both `parser.py` (+800/−252) and `generator.py` (+629/−106) changed substantially upstream, so **every anchor in those two files will need re-verification after a pin move** — this is the single largest mechanical cost of any resync option.

**Pin SHA is declared independently in 5+ places** that must be updated together: `UPSTREAM.txt` (human-readable, not read programmatically), `corpus/PROVENANCE.json` (read by `tools/corpus_control.py`/`ratchet.mjs`), `test/ratchet.json` (written by `accept-corpus`), `.github/workflows/correctness.yml` (full 40-char SHA hardcoded **3 times**, one per job that clones upstream), and `tools/run_correctness.sh` (a **hard `test` assertion** that fails the job outright if `$SQLGLOT_REF`'s `HEAD` isn't exactly the pinned SHA — the single most load-bearing hardcode in the repo).

**CI** (3 workflows, both pin-sensitive ones now have `workflow_dispatch`): `correctness.yml` (4 jobs — `native` no pin involved, `lint`/`differential` clone upstream at the hardcoded SHA and would fail-by-construction the moment the SHA changes without the rest of the resync landing together, `legacy` runs the full `spike/run_all.sh` with `continue-on-error: true`, documented as deliberately red); `corpus-ratchet.yml` (PR-relative monotonicity gate on the already-committed `test/ratchet.json`, doesn't touch upstream at all); `claim-overlap.yml` (advisory only).

**Toolchain sensitivity, independently of the commit SHA:** CPython patch (3.9.25) and `unicodedata` table version (13.0.0) are both pinned and cross-asserted at run time by `tools/corpus_control.py` and `tools/run_correctness.sh` — a resync that bumps only the upstream commit without touching the toolchain is safe (asserts catch a mismatch loudly rather than silently emitting stale output); a resync that *also* needs a newer Python floor would need the toolchain image rebuilt too (not currently needed — `requires-python = ">= 3.9"` is unchanged at both ends).

---

## 4. Options, with cost

Round-size calibration, from this repo's own round log: **R112** (SQLite+Teradata, two full self-contained dialect stacks, ~1,000 combined LOC, surfaced 11 pre-existing base stubs + 2 real bugs) = 1 round. **R119** (one fixture-replay file, 1,932 pairs, 25 defects from one root cause) = 1 round. **R121** (10 small fixture files, 282 pairs, found one entirely-unported 331-LOC module) = 1 round. **R128–R130** (narrow Snowflake/transaction-chain follow-ups, each a few commits, each driven by one specific review comment) = 1 round each. The Epic 10–13 wave (**R85–R130, ~46 rounds**) ran 2026-10-15 → 2026-10-30 (15 days) with up to 6 parallel sessions (host-capped at ~2 concurrent differential-probe runs by available memory) and took the port from ~75% both-ported to full 34-dialect breadth + complete optimizer-fixture replay + the session-state module. That wave is the best available analog for "a lot of surface area, mixed bug-fix-sized and full-stack-sized rounds."

| Option | What you get | Risk | Effort (rounds) | Parallel sessions | Verification burden |
|---|---|---|---|---|---|
| **A — Full resync to `origin/main` in one cut** | Pin current, all 797 commits absorbed, closes the gap completely | Highest: 106 breaking commits land all at once; `parser.py`/`generator.py` anchor re-verification across the whole file at once; one large go/no-go instead of several small ones; largest single cold-cache event for the gateway | **Guessed, 25–50** (scaled from the 46-round Epic 10-13 wave, which covered a comparable net-LOC magnitude but as new breadth rather than revision-in-place; revision-style rounds like R123/R128-130 tend to be faster per LOC than greenfield rounds like R112, so I lean toward the low end, but optimizer/parser.py concentration could push it higher) | 2–4 (memory-capped) | Full differential suite + whole-corpus ratchet + full gateway regression net, once, at the end |
| **B — Staged resync, 4 stages by the natural monthly boundaries** (Aug: 38 commits/v30.18, Sep: 146/v30.19–22, Oct: 321/v30.23–30, Nov: 292/v30.31–33 so far) | Same end state, smaller blast radius per stage, a real go/no-go checkpoint after stage 1 before committing to the rest | Lower per-stage; total anchor churn is the same but discovered incrementally | **Guessed, same 25–50 total, spread across 4 checkpoints** (~6–15 rounds/stage) | 2–3 per stage | Full suite run after *each* stage; gateway regression net run after stage 1 and before any gateway pin bump |
| **C — Selective cherry-pick, gateway-relevant subset only** (the 313 commits touching Postgres/Snowflake/Databricks+Spark/Hive/`tokenizer_core.py`/`dialect.py`/`optimizer/`) | Closes the part of the gap that can actually change gateway behavior; defers the other 484 commits (long-tail dialects, etc.) indefinitely | Picking a commit subset by file path is not the same as picking a clean dependency-closed subset — some of those 313 touch shared base files (`dialect.py`, `tokenizer_core.py`, `optimizer/`) that the other 484 commits may also depend on, so "selective" risks partial/incoherent application that's hard to verify against upstream's own test suite (which exercises the merged state, not any intermediate one) | **Guessed, 12–25** | 1–2 | Narrower differential suite (just the 3 target dialects + optimizer + sessionState oracle), but higher *manual* review burden per commit since there's no clean upstream commit boundary to diff against |
| **D — Status quo + continue the upstream-contribution path already in motion** | Zero port-side effort; the 10 session-state gaps get fixed *upstream* one PR at a time (draft for Postgres `DISCARD` exists, unpushed, at `upstream-draft/postgres-discard-command` on commit `13c532b8b`); each merged upstream fix is a future resync's problem, not today's | Does nothing about the 797-commit gap itself; gap keeps growing at an accelerating rate (§1); every month of delay adds a worse Option A/B/C later | ~1 round per upstream PR (Ben as author of record, per CONTRIBUTING.md) | 1 | None on the port side; upstream's own CI gates each PR |

None of these are mutually exclusive with D — D should happen regardless, since [AIR-2380](https://linear.app/airbrx/issue/AIR-2380) is already sitting in Backlog with a ready draft.

**Recommended sequence:** D now (zero cost, already drafted) + B stage 1 (the Aug/Sep slice, smallest and oldest, lowest breaking-commit density) as a go/no-go proof that the `make corpus`→`resync`→`accept-corpus` pipeline actually works end to end on a real pin move — fix the two broken reference paths first. Checkpoint after stage 1: if anchor drift and quarantine volume are manageable and the gateway regression net stays green, continue with stages 2–4; if not, fall back to C (gateway-slice-only) for the remaining backlog and leave the long-tail dialects pinned until there's headroom.

**Uncertainty flag:** every round-count estimate in the table above is a scaled guess calibrated against R85–R130, not a measurement — I have no way to measure actual resync effort without running one. The measured numbers in this document (commit counts, LOC, file lists, gap checks) are all directly verified; the effort estimates are the one place I'm extrapolating.

---

## 5. Gateway impact

The gateway (`airbrx/airbrx-gateway`) consumes sqlglot-js through exactly **two entry points**, confirmed both by a prior grep sweep (R118, cited in PORT_PLAN.md) and independently here: `sqlglot-js/contrib/gatewaySqlMetadata` (imported by all three adapters — `adapters/postgresql/`, `adapters/databricks/`, `adapters/snowflake/`) and `sqlglot-js/contrib/sessionState` (Postgres `SearchPathTracker.js`, Databricks `Session.js`/`OperationCreatingHandler.js`, and Snowflake per the R128–R130 work). It never imports `./dialects/*` or `./expressions/*` directly.

**Cache-key exposure, confirmed in `lib/cache/RuleEvaluator.js`:** `buildCacheKey` hashes a configurable list of `cacheKeyElements` with `crypto.createHash('sha256')`; `standardizedSql` (sqlglot-js's generated/normalized SQL text, produced by `gatewaySqlMetadata.extractSqlMetadata`) is one of the elements a cache rule can list. **Any change to generator output text — formatting, keyword casing, paren placement, or any optimizer-driven normalization change before generate — changes `standardizedSql` strings, which changes the sha256 cache key for every rule that lists it.** Given the diff touches `generator.py` (+629/−106), all per-dialect generators (+2,171/−457), and `optimizer/` (+2,837/−1,052, including the pushdown/qualify/simplify passes that run before generate), this is not a hypothetical — a resync of any size in options A–C will change `standardizedSql` for at least some statement shapes, and that is a **one-time full cache cold-start across every tenant** for those shapes, plus a `queryHash`/log-summary continuity break the task description flagged.

**Existing regression net to run before and after any resync-driven pin bump** (all already exist in `airbrx-gateway`, found at `gw-stage`): `test/session-state-replay.test.js` (822 lines), `test/postgresql-cache-attributes-shape.test.js`, `test/snowflake-cache-attributes-shape.test.js`, `test/databricks-thrift-cachekey.test.js`, `test/cachekey-element-fail-closed.test.js`. These are exactly the fixtures that would catch a normalization-driven cache-key shift or a sessionState regression — I recommend them as the required-green gate before any gateway pin bump, in addition to sqlglot-js's own differential suite.

**A separate, smaller, already-routine axis — don't conflate it with the 797-commit gap:** the gateway's own adoption of sqlglot-js *itself* lags. `gw-stage`'s `package.json` currently pins sqlglot-js at [`7e654eba6`](https://github.com/airbrx/sqlglot-js/commit/7e654eba6d0a3da5ae8d1e7ecc6566bce408aef1) (PR #144, merged 2026-10-27) — **14 commits behind this port repo's own `main`** (`0c1d77c`, merged 2026-10-30). [AIR-2513](https://linear.app/airbrx/issue/AIR-2513) (created today, 2026-11-19) is already tracking the next small bump (R129→R130, `Effect.chain`). This gateway-side lag is routine, small, and already has a working process (a PR per bump, reviewed by bissellator) — it is unrelated to whether the *Python* upstream pin moves, and should not be used to estimate the Python resync's cost.

**Recommended rollout for whichever option is chosen:** shadow-compare old vs. new sqlglot-js parse/generate output over a sample of real or fixture queries per adapter *before* bumping the gateway's own pin (not just before bumping sqlglot-js's upstream pin) — i.e., two separate gated steps: (1) sqlglot-js resyncs against Python upstream and passes its own differential suite; (2) the gateway bumps its sqlglot-js dependency and passes the 5 fixture files above plus a shadow-compare of `standardizedSql`/cache-key output on a production-representative query sample, with the cold-cache rollout communicated the same way AIR-2409's Snowflake-pin cold-cache watch was handled.

---

## 6. Decisions needed from Ben

1. **Is the never-executed "continuous resync from P5" policy still the plan, or does it need re-approving given it's been silently dormant for ~3 months?** Recommendation: re-approve explicitly rather than let it stay a stale agreement — the 2026-10-05 checkpoint in `v0-readiness.md` already passed without action, so the written record currently says "proposed, not approved" for everything past that date.
2. **Which option (A/B/C/D) to run, and on what timeline?** Recommendation: D immediately (no cost, already drafted), then B with stage 1 as a go/no-go proof, informed by whether C alone would satisfy the actual product need (only Postgres/Snowflake/Databricks matter to the gateway today).
3. **Who fixes the two broken default reference paths (`/tmp/sqlglot-ref`, `/tmp/sqlglot-ref-regex`) and proves the `make corpus`/`resync`/`accept-corpus` pipeline works on a no-op rebuild of the current pin, before anyone trusts it on a real upstream move?** Recommendation: do this now, independent of the resync timeline decision — it's cheap and derisks everything else.
4. **Does the gateway need a formal cold-cache rollout plan before any pin bump that touches generator/optimizer output**, or is the existing AIR-2409-style "watch and communicate" pattern sufficient? Recommendation: formalize it as a checklist (shadow-compare + the 5 named test files + explicit cold-cache communication) since this will recur with every future resync, not just this one.
5. **Should the upstream-contribution PRs (`DISCARD` and the other 9 session-statement gaps) be prioritized now, independent of the resync decision**, since each one Ben posts and gets merged upstream is one less thing a future resync has to re-discover? Recommendation: yes — the draft already exists and costs nothing to post.

---

## What I could not determine

- **The "376 commits behind" figure relayed to me does not match any baseline I could construct.** I checked: `91119bc..origin/main` (797), `91119bc..e2a8b6589` (the 2026-10-29 snapshot, 478), `91119bc..feb0e08ab` (the 2026-10-26 snapshot, 460), commits touching only `sqlglot/` without tests (637), commits with a bare `fix:` type (383, closest I found but still off by 7), unique PR numbers (568), and the gateway's own sqlglot-js adoption lag (14 or 48, depending which gateway branch). None hit 376 exactly. The verified, reproducible number as of 2026-11-19 is **797 commits** (`91119bc..origin/main`, zero merges, so this is also the PR count modulo multi-commit PRs).
- I did not run `make corpus` against a new upstream checkout (both default reference paths are missing, and doing so would start writing a real resync, which is out of scope for this analysis-only task). So I cannot report an actual quarantine count, actual new-`input_id` volume, or an actual anchor-diff count from a real resync attempt — everything in §3/§4 about *consequences* of running the pipeline is inference from reading the scripts, not a measured result.
- I did not independently re-verify the `contrib/sessionState` oracle's exact current pass count (memory cites 409/409 from an earlier point); I only confirmed the oracle and the gateway-side regression fixtures exist and roughly how large they are.
- Whether `tools/lint_deny.mjs`'s own header comment ("SKETCH… NOT wired into CI") is stale prose or a real current limitation — it has working `exit(1)` logic and is invoked by `make lint` → CI, contradicting its own comment. Not resolved.

---

*Analysis by Claude Sonnet 5.5 on branch `scoping/upstream-resync`, 2026-11-19. No port code, pin, or CI configuration was changed.*
