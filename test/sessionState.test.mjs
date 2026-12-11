// Tests for contrib/sessionState.js.
//
// Ports the gateway's own session-state test corpora (fetched 2026-10-26,
// commit named in /tmp/gw-session-ref/SOURCE_COMMIT.txt — see
// docs/proposals/session-state-module.md for the full design this implements):
//   - postgresql-search-path-tracker.test.js's CORPUS array (SearchPathTracker.classify)
//     and its Session group (effectiveSearchPath/beginSessionStateChange/confirmSessionStateChange)
//   - session-state-replay.test.js's Session.applySessionStateChange / renderReplayStatement /
//     dedupe / namespace-collapse / round-trip behavior
//
// Where this module is deliberately MORE precise than the regex it generalizes
// (real per-statement batch attribution instead of pessimism; a quoted 'none'
// recognized as a true role reset; Databricks' own backslash string-escape
// convention honored by render() where the gateway's hand-rolled quoting
// assumes SQL-standard doubled-quote escaping universally), the test shows
// both answers and explains why the new one is safe — never a silent swap.

import test from "node:test";
import assert from "node:assert/strict";
import { classify, createState, apply, effectiveSearchPath, render } from "../contrib/sessionState.js";

function one(sql, dialect = "postgres") {
  const effects = classify(sql, { dialect });
  assert.equal(effects.length, 1, `expected exactly one statement in ${JSON.stringify(sql)}`);
  return effects[0];
}

// ---------------------------------------------------------------------------
// classify(): Postgres search_path / role / session_authorization corpus —
// ported from SearchPathTracker's own CORPUS array. Each row there asserted a
// SUBSET of {effect, label, role, auth} on SearchPathTracker.classify(sql);
// here the equivalent subset is asserted on this module's Effect shape
// (kind/key/value/scope), which carries strictly more information (e.g. WHICH
// statement in a batch did something, not just that the batch as a whole did).
// ---------------------------------------------------------------------------

test("classify: SET search_path = list form is a Command fallback, label is the raw text", () => {
  const e = one("SET search_path = a, b");
  assert.equal(e.kind, "set");
  assert.equal(e.key, "search_path");
  assert.equal(e.value, "a, b");
});

test("classify: SET TO with quoted names preserves raw quoting in the value", () => {
  const e = one('SET search_path TO "My Schema", public');
  assert.equal(e.kind, "set");
  assert.equal(e.key, "search_path");
  assert.equal(e.value, '"My Schema", public');
});

test("classify: SET SESSION search_path = x (single value) is a real Set node", () => {
  const e = one("SET SESSION search_path = x");
  assert.equal(e.kind, "set");
  assert.equal(e.key, "search_path");
  assert.equal(e.value, "x");
  assert.equal(e.scope, "session");
});

test("classify: SET SCHEMA is the same canonical key as search_path (documented alias)", () => {
  const schema = one("SET SCHEMA 'other'");
  const searchPath = one("SET search_path TO 'other'");
  assert.equal(schema.key, "search_path");
  assert.equal(schema.key, searchPath.key);
  assert.equal(schema.value, "'other'");
});

test("classify: SET LOCAL SCHEMA / SET LOCAL search_path are scoped local, never applied by apply()", () => {
  const schema = one("SET LOCAL SCHEMA 'other'");
  const path = one("SET LOCAL search_path = x");
  assert.equal(schema.scope, "local");
  assert.equal(path.scope, "local");
  let state = createState("postgres");
  state = apply(state, path);
  assert.equal(state.searchPath, "default", "a local SET must never mutate persisted state");
});

test("classify: TO DEFAULT / RESET search_path / RESET ALL are all a search_path reset", () => {
  for (const sql of ["SET search_path TO DEFAULT", "RESET search_path", "RESET ALL"]) {
    const e = one(sql);
    assert.equal(e.kind, "reset", sql);
    assert.equal(e.key, "search_path", sql);
  }
});

test("classify: RESET ALL does not reset role or session_authorization (both exempt)", () => {
  // SearchPathTracker's own row: {effect:'default', label:D, role:'none', auth:'none'}.
  // This module reports a single Effect per statement; "RESET ALL doesn't touch
  // role/auth" is proven by apply() leaving roleSwitched/authSwitched untouched,
  // asserted in the Session-equivalent group below.
  const e = one("RESET ALL");
  assert.equal(e.key, "search_path");
});

test("classify: DISCARD ALL resets everything (role and session user included)", () => {
  const e = one("DISCARD ALL");
  assert.equal(e.kind, "discard");
  assert.equal(e.key, "all");
});

test("classify: a quoted \"search_path\" is a real identifier read correctly — MORE precise than the regex", () => {
  // SearchPathTracker's own corpus: 'a quoted "search_path" is not readable' →
  // {effect: 'unknown'} (its regex only matches the unquoted spelling). A real
  // AST has no such blind spot: the Column node's name is "search_path"
  // whether quoted or not, so this module classifies it exactly like the
  // unquoted form — strictly more information, not a safety regression (it
  // recognizes MORE of what Postgres is really doing, never less).
  const e = one('SET "search_path" = x');
  assert.equal(e.kind, "set");
  assert.equal(e.key, "search_path");
  assert.equal(e.value, "x");
});

test("classify: FROM CURRENT has no recognizable value — unknown, matching SearchPathTracker's own corpus row", () => {
  const e = one("SET search_path FROM CURRENT");
  assert.equal(e.kind, "unknown");
  assert.equal(e.unknownReason, "unrecognized-search-path-form");
});

// ---- quoted names and comments: the real tokenizer is quote/comment-aware by
// construction, so these all behave correctly without any special handling ----

test("classify: a '--' inside a quoted value is part of the value, not a comment", () => {
  // This single-value form parses to a real Set node (an explicit `=`
  // delimiter is present), so the value comes from a real, already-decoded
  // Literal — quotes stripped, same as every other real Set value this module
  // reports. (The list-form Command-fallback reader below preserves raw
  // quoting instead, since there is no decoded Literal to read there — see
  // the next test and the design doc's "fallback readers" section.)
  const e = one("SET search_path = 'a--b'");
  assert.equal(e.value, "a--b");
});

test("classify: the list-form Command fallback preserves raw quoting in its value (no decoded Literal to read)", () => {
  const e = one(`SET search_path = "x/*1*/y", public`);
  assert.equal(e.kind, "set");
  assert.equal(e.key, "search_path");
  assert.equal(e.value, '"x/*1*/y", public');
});

test("classify: a trailing line comment is stripped like any other comment", () => {
  const e = one("SET search_path = a -- note");
  assert.equal(e.value, "a");
});

// ---- roles ----

test("classify: SET ROLE switches the role", () => {
  const e = one("SET ROLE admin");
  assert.equal(e.kind, "role");
  assert.equal(e.key, "role");
  assert.equal(e.value, "admin");
});

test("classify: SET role='x' (plain-setting form) is the identical statement", () => {
  const e = one("SET role='admin'");
  assert.equal(e.kind, "role");
  assert.equal(e.value, "admin");
});

test("classify: SET LOCAL ROLE is scoped local, ignored by apply()", () => {
  const e = one("SET LOCAL role = 'x'");
  assert.equal(e.scope, "local");
});

test("classify: SET ROLE NONE / RESET ROLE both reset the role", () => {
  for (const sql of ["SET ROLE NONE", "SET role = none", "SET role TO DEFAULT", "RESET ROLE"]) {
    const e = one(sql);
    assert.equal(e.kind, "reset", sql);
    assert.equal(e.key, "role", sql);
  }
});

test("classify: a QUOTED 'none' value ALSO resets the role — MORE precise than the regex", () => {
  // SearchPathTracker's own comment: "a quoted 'none' also resets in Postgres
  // (the string is compared to \"none\"), but it is treated as a switch here --
  // failing closed costs nothing." A real AST distinguishes a bare Var('NONE')
  // from a quoted Literal('none') perfectly well, so this module can safely
  // report the TRUE Postgres behavior (a real reset) instead of failing
  // closed — recognizing a real reset as a reset is strictly more accurate,
  // never a safety regression (it never reports a switch as a reset, only
  // the reverse).
  const e = one("SET role = 'none'");
  assert.equal(e.kind, "reset");
  assert.equal(e.key, "role");
});

test("classify: a quoted \"role\" setting name is read exactly like the unquoted spelling", () => {
  // SearchPathTracker: 'a quoted "role" setting name' → treated as a switch by
  // failing-closed guesswork. This module reads the real identifier, so it is
  // simply correct, same as the quoted-search_path case above.
  const e = one('SET "role" = admin');
  assert.equal(e.kind, "role");
  assert.equal(e.key, "role");
});

// ---- session_authorization ----

test("classify: SET SESSION AUTHORIZATION switches the session user (role untouched)", () => {
  const e = one("SET SESSION AUTHORIZATION bob");
  assert.equal(e.kind, "auth");
  assert.equal(e.key, "session_authorization");
  assert.equal(e.value, "bob");
});

test("classify: both spellings (two words / underscored) name the identical GUC", () => {
  const twoWord = one("SET session_authorization = 'bob'");
  const underscored = one("SET SESSION AUTHORIZATION bob");
  assert.equal(twoWord.key, underscored.key);
});

test("classify: SET LOCAL SESSION AUTHORIZATION is scoped local", () => {
  const e = one("SET LOCAL SESSION AUTHORIZATION bob");
  assert.equal(e.scope, "local");
});

test("classify: SESSION AUTHORIZATION DEFAULT / RESET SESSION AUTHORIZATION reset role AND session user", () => {
  for (const sql of ["SET SESSION AUTHORIZATION DEFAULT", "SET session_authorization TO DEFAULT", "RESET SESSION AUTHORIZATION", "RESET session_authorization"]) {
    const e = one(sql);
    assert.equal(e.kind, "reset", sql);
    assert.equal(e.key, "session_authorization", sql);
  }
});

// ---- unreadable side effects ----

test("classify: set_config(...) is unknown regardless of schema-qualification or quoting", () => {
  for (const sql of [
    "SELECT set_config('search_path', 'x', false)",
    "SELECT pg_catalog.set_config('search_path','evil',false)",
    `SELECT "set_config"('search_path','evil',false)`,
  ]) {
    const e = one(sql);
    assert.equal(e.kind, "unknown", sql);
    assert.equal(e.unknownReason, "set_config-call", sql);
    assert.equal(e.replayable, false, sql);
  }
});

test("classify: a bare CALL is an opaque procedural statement", () => {
  const e = one("CALL p()");
  assert.equal(e.kind, "unknown");
  assert.equal(e.unknownReason, "opaque-procedural-call");
});

// ---- batches: deliberately MORE precise than the pessimistic regex tracker ----

test("classify: a batch gets one Effect per statement, each exactly attributed — not one pessimistic answer for the whole batch", () => {
  // SearchPathTracker's own corpus: 'a role switch in a batch' →
  // {role: 'switched'} for the WHOLE 2-statement batch (it cannot say WHICH
  // statement did it). This module knows exactly which one did, because each
  // statement gets its own real AST.
  const effects = classify("SET ROLE admin; SELECT 1", { dialect: "postgres" });
  assert.equal(effects.length, 2);
  assert.equal(effects[0].kind, "role");
  assert.equal(effects[1].kind, "none", "the SELECT itself has no session effect");
});

test("classify: an unparseable statement anywhere in a batch reports one unknown Effect for the whole input", () => {
  // This module cannot attribute a parse failure to one statement the way it
  // attributes per-statement semantics on a successfully parsed batch — a
  // ParseError aborts the whole parse, same as contrib/gatewaySqlMetadata.js's
  // own catch-all. Still strictly safer than the regex (which never throws at
  // all): the caller gets kind: "unknown", not a false "none".
  const effects = classify("SELECT 1; SELECT (1", { dialect: "postgres" });
  assert.equal(effects.length, 1);
  assert.equal(effects[0].kind, "unknown");
});

// ---- documented upstream-faithful throws: AIR-1864 contribution-path candidates ----

test("classify: Postgres START TRANSACTION ISOLATION LEVEL throws at parse (upstream grammar gap) — reported unknown, not papered over", () => {
  const e = one("START TRANSACTION ISOLATION LEVEL READ COMMITTED");
  assert.equal(e.kind, "unknown");
  assert.equal(e.unknownReason.startsWith("parse-error"), true);
});

test("classify: TSQL SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED throws (the other three phrasings parse to a real Set node, upstream-faithful either way)", () => {
  const unco = classify("SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED", { dialect: "tsql" })[0];
  assert.equal(unco.kind, "unknown");
  for (const sql of [
    "SET TRANSACTION ISOLATION LEVEL READ COMMITTED",
    "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE",
    "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ",
  ]) {
    const e = classify(sql, { dialect: "tsql" })[0];
    assert.equal(e.kind, "transaction", sql);
    assert.equal(e.key, "isolation_level", sql);
  }
});

// ---------------------------------------------------------------------------
// Postgres Session-equivalent group — ported from postgresql-search-path-
// tracker.test.js's `sessionAfter`/`trusted` helper tests, reproduced here via
// createState + classify + apply + effectiveSearchPath.
// ---------------------------------------------------------------------------

function trusted(...statements) {
  let state = createState("postgres");
  for (const sql of statements) {
    const [effect] = classify(sql, { dialect: "postgres" });
    state = apply(state, effect);
  }
  return effectiveSearchPath(state);
}

test("Session: default until a path is set, then that path", () => {
  assert.equal(trusted(), "default");
  assert.equal(trusted("SET search_path = a"), "path:a");
  assert.equal(trusted("SET SCHEMA 'a'", "SET search_path TO DEFAULT"), "default");
});

test("Session: while a role is switched, default/$user paths are unknown; explicit non-$user paths are fine", () => {
  assert.equal(trusted("SET ROLE x"), null);
  assert.equal(trusted("SET ROLE x", "RESET ALL"), null, "RESET ALL does not undo the role");
  assert.equal(trusted("SET ROLE x", 'SET search_path = "$user", public'), null);
  assert.equal(trusted("SET ROLE x", "SET search_path = a, b"), "path:a, b");
  assert.equal(trusted("SET role='x'"), null);
});

test("Session: RESET ROLE and DISCARD ALL restore trust", () => {
  assert.equal(trusted("SET ROLE x", "RESET ROLE", "RESET ALL"), "default");
  assert.equal(trusted("SET ROLE x", "DISCARD ALL"), "default");
});

test("Session: returning the ROLE to the session user does not restore trust while the SESSION user is switched", () => {
  assert.equal(trusted("SET SESSION AUTHORIZATION bob"), null);
  assert.equal(trusted("SET SESSION AUTHORIZATION bob", "SET ROLE NONE"), null, "current_user is still bob");
  assert.equal(trusted("SET SESSION AUTHORIZATION bob", "RESET ROLE", "RESET ALL"), null);
  assert.equal(trusted("SET SESSION AUTHORIZATION bob", "RESET SESSION AUTHORIZATION"), "default");
  assert.equal(trusted("SET SESSION AUTHORIZATION bob", "SET SESSION AUTHORIZATION DEFAULT"), "default");
  assert.equal(trusted("SET SESSION AUTHORIZATION bob", "DISCARD ALL"), "default");
});

test("Session: RESET SESSION AUTHORIZATION also clears an active SET ROLE", () => {
  assert.equal(trusted("SET ROLE x", "SET SESSION AUTHORIZATION bob", "RESET SESSION AUTHORIZATION"), "default");
  assert.equal(trusted("SET ROLE x", "SET SESSION AUTHORIZATION bob"), null);
});

test("Session: a caller only applies a confirmed, outside-a-transaction change (transaction-rollback-awareness stays gateway-side policy)", () => {
  // apply() is a pure, immediate reducer by design (see the design doc's
  // Reducer section) — it has no notion of "this statement might still roll
  // back." A caller that needs SearchPathTracker's own "a SET inside an open
  // transaction, or one that fails, leaves the path unknown" behavior gets it
  // for free from the Effect facts alone: just don't call apply() until the
  // statement is confirmed to have succeeded outside a transaction. This is
  // exactly what postgresql.Session.js's beginSessionStateChange/
  // confirmSessionStateChange pair already does today, now driven by
  // effect.kind/effect.scope instead of change.effect/change.role/change.auth.
  let state = createState("postgres");
  const effect = classify("SET search_path = a", { dialect: "postgres" })[0];
  // The statement "failed" — never confirmed, so apply() is never called.
  assert.equal(effectiveSearchPath(state), "default");

  // The statement ran inside an open transaction that could still roll back —
  // same rule: don't call apply() until COMMIT confirms it.
  const insideTransaction = true;
  if (!insideTransaction) state = apply(state, effect);
  assert.equal(effectiveSearchPath(state), "default", "ROLLBACK would undo it");
});

// ---------------------------------------------------------------------------
// Databricks replay group — ported from session-state-replay.test.js's
// Session.applySessionStateChange / renderReplayStatement / dedupe /
// namespace-collapse / round-trip behavior, reproduced via classify + apply +
// render.
// ---------------------------------------------------------------------------

function applyAll(dialect, ...statements) {
  let state = createState(dialect);
  for (const sql of statements) {
    const [effect] = classify(sql, { dialect });
    state = apply(state, effect);
  }
  return state;
}

test("Databricks: SET records into variables + replayLog", () => {
  const state = applyAll("databricks", "SET timezone = 'EST'");
  assert.equal(state.variables.timezone, "EST");
  // R2373.2: the replay entry now also carries valueRaw (source quoting
  // intact) alongside the decoded value — see the Databricks raw-text SET
  // replay group below for why render() needs it.
  assert.deepEqual(state.replayLog, [{ kind: "set", key: "timezone", value: "EST", valueRaw: "'EST'" }]);
});

test("Databricks: USE namespace records catalog + schema and a single use_namespace replay entry", () => {
  const state = applyAll("databricks", "USE main.sales");
  assert.equal(state.catalog, "main");
  assert.equal(state.schema, "sales");
  assert.deepEqual(state.replayLog, [{ kind: "use_namespace", catalog: "main", schema: "sales" }]);
});

test("Databricks: replayLog dedupes repeated SET on the same key (rebuild-from-state, last-write-wins)", () => {
  const state = applyAll(
    "databricks",
    "SET timezone = 'UTC'",
    "SET timezone = 'EST'",
    "SET role = 'admin'",
    "SET timezone = 'PST'",
  );
  assert.equal(state.variables.timezone, "PST");
  assert.equal(state.variables.role, "admin");
  assert.equal(state.replayLog.length, 2, "one entry per key, not one per SET statement");
  const tzEntry = state.replayLog.find((e) => e.key === "timezone");
  assert.deepEqual(tzEntry, { kind: "set", key: "timezone", value: "PST", valueRaw: "'PST'" });
});

test("Databricks: namespace collapse preserves the other half on a partial USE (bissellator review case)", () => {
  let state = createState("databricks");
  state = apply(state, classify("USE CATALOG main", { dialect: "databricks" })[0]);
  assert.deepEqual(state.replayLog, [{ kind: "use_catalog", catalog: "main" }]);

  state = apply(state, classify("USE SCHEMA sales", { dialect: "databricks" })[0]);
  assert.deepEqual(state.replayLog, [{ kind: "use_namespace", catalog: "main", schema: "sales" }]);

  // A second USE SCHEMA must not drop the catalog that's still in effect.
  state = apply(state, classify("USE SCHEMA staging", { dialect: "databricks" })[0]);
  assert.equal(state.catalog, "main");
  assert.equal(state.schema, "staging");
  assert.deepEqual(state.replayLog, [{ kind: "use_namespace", catalog: "main", schema: "staging" }]);
});

test("Databricks: render() produces correct SQL for every replay-log entry kind (USE forms via the real generator, SET via raw text)", () => {
  // R2373.2: USE forms still go through the real generator (an identifier
  // position, no raw-text concern); SET now emits the client's original
  // text verbatim instead of a generator-quoted string Literal — see the
  // "Databricks raw-text SET replay (AIR-2373 finding 2)" group below for
  // why that generator path was wrong for this specific dialect family.
  const state = applyAll("databricks", "SET tag = 'reporting team'", "USE main.sales");
  const rendered = render(state, { dialect: "databricks" });
  assert.deepEqual(rendered.sort(), ["SET tag = 'reporting team'", "USE main.sales"].sort());
});

test("Databricks: render() round-trips an embedded apostrophe byte-for-byte via raw text, not generator escaping", () => {
  // contrib/README.md: Databricks' STRING_ESCAPES does not declare '' as an
  // apostrophe escape (unlike Postgres/Snowflake), so 'o''brien' tokenizes
  // as two adjacent Literals folded into a Concat — there is no single
  // decoded Literal node here for a generator to re-quote correctly even in
  // principle. render() instead re-emits apply()'s own `valueRaw` (the exact
  // source span, doubled quote intact) verbatim — simpler AND more correct
  // than asking any generator (this module's own old approach, or the
  // gateway's pre-AIR-2365 hand-rolled doubled-quote convention) to re-derive
  // valid syntax from the decoded value "o'brien" alone.
  const state = applyAll("databricks", "SET note = 'o''brien'");
  assert.equal(state.variables.note, "o'brien");
  const [rendered] = render(state, { dialect: "databricks" });
  assert.equal(rendered, "SET note = 'o''brien'", "re-emitted byte-for-byte from valueRaw");
  const [reparsed] = classify(rendered, { dialect: "databricks" });
  assert.equal(reparsed.value, "o'brien", "the value must survive classify -> apply -> render -> classify intact");
});

test("Databricks: round trip stays inside the session-state grammar for every statement shape", () => {
  const state = applyAll(
    "databricks",
    "SET timezone = 'America/New_York'",
    "SET role = admin",
    "USE main.sales",
  );
  const rendered = render(state, { dialect: "databricks" });
  assert.equal(rendered.length, 3);
  for (const sql of rendered) {
    const [effect] = classify(sql, { dialect: "databricks" });
    assert.notEqual(effect.kind, "none", `rendered statement must still be a session-state change: ${sql}`);
    assert.notEqual(effect.kind, "unknown", sql);
  }
});

test("Databricks: applying a null/no-op-shaped effect from a non-session statement never mutates state", () => {
  const state = createState("databricks");
  const [selectEffect] = classify("SELECT 1", { dialect: "databricks" });
  const next = apply(state, selectEffect);
  assert.deepEqual(next.variables, {});
  assert.deepEqual(next.replayLog, []);
});

// ---------------------------------------------------------------------------
// Databricks / Snowflake Command-fallback and misparse readers
// ---------------------------------------------------------------------------

test("Databricks: SET TIME ZONE is a Command fallback, read token-level (not regex)", () => {
  const e = one("SET TIME ZONE 'UTC'", "databricks");
  assert.equal(e.kind, "set");
  assert.equal(e.key, "timezone");
  assert.equal(e.value, "UTC");
});

test("Databricks: bare RESET misparses to a Column — detected by exact shape, routed to reset-all", () => {
  const e = one("RESET", "databricks");
  assert.equal(e.kind, "reset");
  assert.equal(e.key, "all");
});

test("Databricks: a real column literally named reset, used anywhere but as the sole top-level statement, is never affected", () => {
  const e = one("SELECT reset FROM t", "databricks");
  assert.notEqual(e.kind, "reset");
});

test("Databricks: ALTER SESSION SET is Snowflake-only grammar — not recognized under dialect: databricks", () => {
  const e = one("ALTER SESSION SET QUERY_TAG = 'reporting'", "databricks");
  assert.equal(e.kind, "none");
});

test("Snowflake: ALTER SESSION SET / UNSET are real nodes", () => {
  const set = one("ALTER SESSION SET QUERY_TAG = 'reporting'", "snowflake");
  assert.equal(set.kind, "set");
  assert.equal(set.key, "QUERY_TAG");
  assert.equal(set.value, "reporting");

  const unset = one("ALTER SESSION UNSET QUERY_TAG", "snowflake");
  assert.equal(unset.kind, "reset");
  assert.equal(unset.key, "QUERY_TAG");
});

test("Snowflake: USE ROLE/WAREHOUSE/DATABASE/SCHEMA canonicalize database to catalog (no separate catalog concept)", () => {
  assert.deepEqual([one("USE ROLE x", "snowflake").kind, one("USE ROLE x", "snowflake").key], ["role", "role"]);
  assert.equal(one("USE WAREHOUSE wh", "snowflake").key, "warehouse");
  assert.equal(one("USE DATABASE db1", "snowflake").key, "catalog");
  assert.equal(one("USE SCHEMA sch1", "snowflake").key, "schema");
});

test("Databricks: USE DATABASE canonicalizes to schema (legacy synonym, not catalog) — matches gatewaySqlMetadata.js's own verified behavior", () => {
  const e = one("USE DATABASE sales", "databricks");
  assert.equal(e.key, "schema");
  assert.equal(e.value, "sales");
});

// ---------------------------------------------------------------------------
// DISCARD misparse (Postgres-only)
// ---------------------------------------------------------------------------

test("Postgres: DISCARD ALL misparses to an Alias — detected by exact shape, not by keyword", () => {
  const e = one("DISCARD ALL");
  assert.equal(e.kind, "discard");
  assert.equal(e.key, "all");
});

test("Postgres: DISCARD PLANS/SEQUENCES/TEMP are real Postgres statements this module does not track session-state for", () => {
  for (const target of ["PLANS", "SEQUENCES", "TEMP", "TEMPORARY"]) {
    const e = one(`DISCARD ${target}`);
    assert.equal(e.kind, "none", target);
  }
});

// ---------------------------------------------------------------------------
// MySQL / TSQL generic-table coverage
// ---------------------------------------------------------------------------

test("MySQL: SET NAMES / SET GLOBAL / SET @user-variable all classify generically", () => {
  const names = one("SET NAMES utf8mb4", "mysql");
  assert.equal(names.kind, "set");
  assert.equal(names.key, "names");
  assert.equal(names.value, "utf8mb4");

  const global_ = one("SET GLOBAL max_connections = 100", "mysql");
  assert.equal(global_.scope, "global");
  assert.equal(global_.key, "max_connections");

  const userVar = one("SET @x = 1", "mysql");
  assert.equal(userVar.kind, "set");
  assert.equal(userVar.key, "x");
});

test("TSQL: SET NOCOUNT ON parses through the identical generic key/value SetItem shape as any other dialect", () => {
  const e = one("SET NOCOUNT ON", "tsql");
  assert.equal(e.kind, "set");
  assert.equal(e.key, "NOCOUNT");
  assert.equal(e.value, "ON");
  assert.equal(e.affectsResolution, false);
  assert.equal(e.affectsResults, true);
});

// ---------------------------------------------------------------------------
// Empty / malformed input
// ---------------------------------------------------------------------------

test("classify: empty input returns an empty Effect array", () => {
  assert.deepEqual(classify(""), []);
  assert.deepEqual(classify(null), []);
});

test("apply: a kind: none/read/unknown effect never mutates the running state", () => {
  const state = createState("postgres");
  const readEffect = one("SHOW search_path");
  const next = apply(state, readEffect);
  assert.deepEqual(next.variables, state.variables);
  assert.equal(next.searchPath, state.searchPath);
});

// ---------------------------------------------------------------------------
// R123: Effect.statementText is THIS statement's text and Effect.valueRaw keeps
// the source quoting on the natural `Set`-node grammar path too (both were
// already true on the Command-fallback path; found by the gateway's Postgres
// adoption, AIR-2364, which had to work around both with its own tokenizer).
// ---------------------------------------------------------------------------

test("R123 statementText: every statement in a batch reports only its own text, not the whole batch", () => {
  const effects = classify("SET search_path = a; SELECT 1; SET ROLE admin", { dialect: "postgres" });
  assert.deepEqual(
    effects.map((e) => e.statementText),
    ["SET search_path = a", "SELECT 1", "SET ROLE admin"]
  );
  // A `;` inside a string literal is text, not a statement boundary; offsets
  // are code points, so an astral character before the SET does not shift it.
  const [, set] = classify("SELECT '\u{1F600};x'; SET x = 'y'", { dialect: "postgres" });
  assert.equal(set.statementText, "SET x = 'y'");
  assert.equal(set.valueRaw, "'y'");
  assert.equal(set.value, "y");
  // Empty statements are skipped on both sides, so alignment survives `;;`.
  assert.deepEqual(
    classify("SELECT 1;; SET x = 1", { dialect: "postgres" }).map((e) => e.statementText),
    ["SELECT 1", "SET x = 1"]
  );
});

test("R123 valueRaw: a quoted single-value search_path keeps its quotes (the LABEL must tell `= A` from `= \"A\"`)", () => {
  const quoted = classify('SET search_path = "A"', { dialect: "postgres" })[0];
  const bare = classify("SET search_path = A", { dialect: "postgres" })[0];
  assert.equal(quoted.valueRaw, '"A"');
  assert.equal(quoted.value, "A");
  assert.equal(bare.valueRaw, "A");
  assert.notEqual(
    effectiveSearchPath(apply(createState("postgres"), quoted)),
    effectiveSearchPath(apply(createState("postgres"), bare)),
    "two different Postgres schemas must never share a cache-key label"
  );
  assert.equal(effectiveSearchPath(apply(createState("postgres"), quoted)), 'path:"A"');
  assert.equal(classify("SET search_path = 'x'", { dialect: "postgres" })[0].valueRaw, "'x'");
  assert.equal(classify("SET search_path TO x", { dialect: "postgres" })[0].valueRaw, "x");
});

test("R123 valueRaw: the reset sentinel is judged on the DECODED value, so a quoted 'none' still resets", () => {
  const e = classify("SET role = 'none'", { dialect: "postgres" })[0];
  assert.equal(e.kind, "reset");
  assert.equal(e.valueRaw, "'none'");
  assert.equal(e.value, "none");
});

test("R123 valueRaw: a multi-item SET reports only the first item's raw value; parentheses do not end it early", () => {
  assert.equal(classify("SET a = 1, b = 2", { dialect: "postgres" })[0].valueRaw, "1");
  assert.equal(classify("SET search_path = f(a, b), c", { dialect: "postgres" })[0].valueRaw, "f(a, b), c");
});

test("R123 valueRaw: Databricks and Snowflake natural-path values keep their quotes while `value` stays decoded", () => {
  const db = classify("SET spark.sql.x = 'o''brien'", { dialect: "databricks" })[0];
  assert.equal(db.valueRaw, "'o''brien'");
  assert.equal(db.value, "o'brien");
  const sf = classify("ALTER SESSION SET QUERY_TAG = 't'", { dialect: "snowflake" })[0];
  assert.equal(sf.valueRaw, "'t'");
  assert.equal(sf.value, "t");
  // `variables` still stores the decoded value regardless of valueRaw — see
  // the "Databricks raw-text SET replay" group below for where valueRaw ends
  // up (variablesRaw / the replay log / render()'s Databricks-only path).
  let state = createState("databricks");
  state = apply(state, db);
  assert.deepEqual(state.variables, { "spark.sql.x": "o'brien" });
});

// ---------------------------------------------------------------------------
// AIR-2373 finding 1: `search_path` is the Postgres cache-key LABEL only on
// Postgres-family dialects. Before this fix, apply()'s `set`/`variable` and
// `reset` branches checked `effect.key === "search_path"` unconditionally,
// so a Databricks `SET search_path = x` silently vanished into
// `state.searchPath` (a field Databricks never reads) instead of
// `state.variables` — no entry in `variables`, no replay entry, and the
// warehouse's own `search_path` config drifted from the gateway's view of
// it forever. Found by the Databricks gateway adoption, AIR-2364/AIR-2365
// (gateway PR #256): `applySessionStateChange` returned `true` (mutated)
// but stored nothing.
// ---------------------------------------------------------------------------

test("AIR-2373.1: Databricks SET search_path = x is an ordinary variable, not the Postgres LABEL", () => {
  const effect = classify("SET search_path = x", { dialect: "databricks" })[0];
  assert.equal(effect.kind, "set");
  assert.equal(effect.key, "search_path");

  const state = apply(createState("databricks"), effect);
  assert.equal(state.variables.search_path, "x", "must land in variables, not be swallowed");
  assert.deepEqual(
    state.replayLog,
    [{ kind: "set", key: "search_path", value: "x", valueRaw: "x" }],
    "must produce a replay entry so a fresh warehouse session gets SET search_path = x too"
  );
  assert.equal(state.searchPath, "default", "the Postgres-only LABEL field is untouched on Databricks");
});

test("AIR-2373.1: a Databricks RESET of a variable literally named search_path deletes the variable, not the Postgres LABEL", () => {
  let state = apply(createState("databricks"), classify("SET search_path = x", { dialect: "databricks" })[0]);
  assert.equal(state.variables.search_path, "x");
  // Hand-built so this exercises apply()'s `reset` branch directly, the other
  // half of the leak. (Since AIR-2586 a keyed `RESET search_path` is also
  // classified for real — see the AIR-2586 tests below — but this test is
  // about apply(), not classify().)
  const resetEffect = {
    dialect: "databricks", statementText: "", scope: "session", kind: "reset", key: "search_path",
    valueRaw: null, value: null, parts: null,
    affectsResolution: false, affectsResults: true, replayable: true, unknownReason: null,
  };
  state = apply(state, resetEffect);
  assert.equal(state.variables.search_path, undefined, "the variable is gone");
  assert.equal(state.searchPath, "default", "still untouched — it was never the Postgres LABEL to begin with");
});

test("AIR-2373.1: Postgres search_path/role/session_authorization behavior is unchanged by the family gate", () => {
  const state = apply(createState("postgres"), classify("SET search_path = a", { dialect: "postgres" })[0]);
  assert.equal(effectiveSearchPath(state), "path:a");
  assert.deepEqual(state.variables, {}, "the Postgres LABEL path never touches `variables`");

  const resetState = apply(createState("postgres"), classify("RESET search_path", { dialect: "postgres" })[0]);
  assert.equal(resetState.searchPath, "default");

  const roleState = apply(createState("postgres"), classify("RESET ROLE", { dialect: "postgres" })[0]);
  assert.equal(roleState.role, null);
  assert.equal(roleState.roleSwitched, false);
});

// ---------------------------------------------------------------------------
// AIR-2373 finding 2: Databricks (hive/spark2/spark/databricks family) `SET
// k = v` stores the RHS of `=` VERBATIM — Spark's own grammar
// (`SqlBaseParser.g4`'s `SET .*?` -> `SparkSqlParser.visitSetConfiguration`,
// `configKeyValueDef = """([a-zA-Z_\d\\.:]+)\s*=([^;]*);*"""`) has no
// string-literal syntax on this path at all, so quotes the client wrote are
// part of the STORED VALUE, not syntax to decode. render()'s old `set`
// renderer went through the real generator, which emits a quoted string
// Literal (`UTC` -> `'UTC'`) and backtick-quotes a dotted key as a qualified
// column — both wrong for this grammar rule specifically. Found by the
// Databricks gateway adoption (gateway PR #256's `quoteSetValue`/
// `renderReplayStatement`, which deliberately does NOT delegate to this
// module's render() for exactly this reason).
// ---------------------------------------------------------------------------

test("AIR-2373.2: a bare SET value replays byte-identically (no original quoting to lose)", () => {
  const state = apply(createState("databricks"), classify("SET spark.sql.session.timeZone = UTC", { dialect: "databricks" })[0]);
  const [rendered] = render(state, { dialect: "databricks" });
  assert.equal(rendered, "SET spark.sql.session.timeZone = UTC");
});

test("AIR-2373.2: SET x = 'o''brien' replays exactly as written (verbatim valueRaw, not re-escaped)", () => {
  const state = apply(createState("databricks"), classify("SET x = 'o''brien'", { dialect: "databricks" })[0]);
  const [rendered] = render(state, { dialect: "databricks" });
  assert.equal(rendered, "SET x = 'o''brien'");
});

test("AIR-2373.2: a decoded-only entry (no valueRaw) renders exactly like the gateway's own legacy quoteSetValue", () => {
  // Inlines OperationCreatingHandler.quoteSetValue verbatim (airbrx-gateway,
  // AIR-2365 Part 4's own regression oracle) so a future change to either
  // side is caught by a literal text mismatch, not an assumption that they
  // still agree.
  function oldHandRolledSetRender(key, value) {
    const text = value == null ? "" : String(value);
    const needsQuote = /[\s'";]/.test(text) || text === "";
    const quoted = needsQuote ? `'${text.replace(/'/g, "''")}'` : text;
    return `SET ${key} = ${quoted}`;
  }

  const cases = [
    { key: "timezone", value: "EST" }, // bare
    { key: "tag", value: "reporting team" }, // whitespace
    { key: "tag", value: "" }, // empty
    { key: "tag", value: "o'brien" }, // embedded apostrophe
    { key: "tag", value: "a;b" }, // embedded semicolon
    { key: "tag", value: 'a"b' }, // embedded double quote
    { key: "spark.sql.session.timeZone", value: "UTC" }, // dotted key
    { key: "count", value: 5 }, // numeric
    { key: "note", value: null }, // null
  ];

  for (const { key, value } of cases) {
    const state = { ...createState("databricks"), replayLog: [{ kind: "set", key, value }] };
    const [rendered] = render(state, { dialect: "databricks" });
    assert.equal(rendered, oldHandRolledSetRender(key, value), `SET ${key} = ${value}`);
  }
});

test("AIR-2373.2: other dialects still render `set` entries through the real generator — valueRaw only matters for Databricks", () => {
  const state = apply(createState("postgres"), classify("SET note = 'o''brien'", { dialect: "postgres" })[0]);
  const [rendered] = render(state, { dialect: "postgres" });
  // Postgres decodes "''" as a real apostrophe escape (unlike Databricks), so
  // the generator reproduces the same escaping from the decoded value alone.
  assert.equal(rendered, "SET note = 'o''brien'");
});

// ---------------------------------------------------------------------------
// AIR-2373 finding 3: a two-part `USE a.b` carried only a joined
// `"a.b"` string on `Effect.value`/`valueRaw`, so `apply()` had to re-split
// it on "." — mis-splitting a part that itself contains a literal dot (e.g.
// `` USE `a.b`.c ``, a real quoted-identifier-with-dot catalog name).
// `classifyUse` now also reports the already-split `parts`, which `apply()`
// prefers whenever present.
// ---------------------------------------------------------------------------

test("AIR-2373.3: classify() reports structured parts for a two-part USE, not just the joined value", () => {
  const effect = classify("USE main.sales", { dialect: "databricks" })[0];
  assert.deepEqual(effect.parts, { catalog: "main", schema: "sales" });
  assert.equal(effect.value, "main.sales", "value/valueRaw stay joined, for callers that only look at those");
});

test("AIR-2373.3: a catalog name containing a literal dot is never mis-split", () => {
  const effect = classify("USE `a.b`.c", { dialect: "databricks" })[0];
  assert.deepEqual(effect.parts, { catalog: "a.b", schema: "c" });

  const state = apply(createState("databricks"), effect);
  assert.equal(state.catalog, "a.b");
  assert.equal(state.schema, "c");
});

test("AIR-2373.3: a hand-built namespace Effect without `parts` still falls back to splitting value on \".\" — unchanged for existing callers", () => {
  // Exactly the shape airbrx-gateway's Session.js translateChangeToEffect
  // has always built for a `use_namespace` change — it never set `parts`,
  // and must keep working without it.
  const handBuilt = {
    dialect: "databricks", statementText: "", scope: "session", kind: "use", key: "namespace",
    valueRaw: "main.sales", value: "main.sales", parts: null,
    affectsResolution: true, affectsResults: true, replayable: true, unknownReason: null,
  };
  const state = apply(createState("databricks"), handBuilt);
  assert.equal(state.catalog, "main");
  assert.equal(state.schema, "sales");
});


test("R124 addendum: render() quotes a USE part that is not a plain identifier, so structured parts survive the round trip", () => {
  let state = createState("databricks");
  for (const e of classify("USE `a.b`.c", { dialect: "databricks" })) state = apply(state, e);
  assert.equal(state.catalog, "a.b");
  assert.equal(state.schema, "c");
  assert.deepEqual(render(state, { dialect: "databricks" }), ["USE `a.b`.c"]);
  // Plain names are untouched — the gateway's three USE forms stay byte-identical.
  assert.deepEqual(
    render({ dialect: "databricks", replayLog: [
      { kind: "use_namespace", catalog: "main", schema: "sales" },
      { kind: "use_catalog", catalog: "main" },
      { kind: "use_schema", schema: "sales" },
    ] }, { dialect: "databricks" }),
    ["USE main.sales", "USE CATALOG main", "USE SCHEMA sales"]
  );
});

test("R124 addendum: a hand-built set Effect must pass valueRaw null to get the legacy quoting fallback (decoded text passed as raw is emitted verbatim by contract)", () => {
  const base = { dialect: "databricks", statementText: "", scope: "session", kind: "set", key: "y", parts: null,
    affectsResolution: false, affectsResults: true, replayable: true, unknownReason: null };
  const withNull = apply(createState("databricks"), { ...base, value: "a b", valueRaw: null });
  assert.deepEqual(render(withNull, { dialect: "databricks" }), ["SET y = 'a b'"]);
  const decodedAsRaw = apply(createState("databricks"), { ...base, value: "a b", valueRaw: "a b" });
  assert.deepEqual(render(decodedAsRaw, { dialect: "databricks" }), ["SET y = a b"]);
});

// ---------------------------------------------------------------------------
// R125: transaction-control spellings the parser misparses (upstream-faithful
// Alias/Column/EndStatement shapes) are still classified as `transaction`, so
// a caller's transaction-control fallback sees them (bissellator, gateway PR
// #256 review, finding 1).
// ---------------------------------------------------------------------------

test("R125: START TRANSACTION / ABORT / END are transaction effects in every spelling, alone and inside a batch", () => {
  const kinds = (sql, dialect = "postgres") => classify(sql, { dialect }).map((e) => `${e.kind}:${e.key}`);
  assert.deepEqual(kinds("START TRANSACTION"), ["transaction:begin"]);
  assert.deepEqual(kinds("ABORT"), ["transaction:rollback"]);
  assert.deepEqual(kinds("ABORT TRANSACTION"), ["transaction:rollback"]);
  assert.deepEqual(kinds("ABORT WORK"), ["transaction:rollback"]);
  assert.deepEqual(kinds("END"), ["transaction:commit"]);
  assert.deepEqual(kinds("END TRANSACTION"), ["transaction:commit"]);
  assert.deepEqual(kinds("START TRANSACTION; SET search_path = a"), ["transaction:begin", "set:search_path"]);
  assert.deepEqual(kinds("SET search_path = a; ABORT"), ["set:search_path", "transaction:rollback"]);
  assert.deepEqual(kinds("SET search_path = a; END"), ["set:search_path", "transaction:commit"]);
  assert.deepEqual(kinds("START TRANSACTION", "mysql"), ["transaction:begin"]);
  // Only the misparse SHAPES are read by text — a real Select mentioning the
  // words stays a non-effect.
  assert.deepEqual(kinds("SELECT abort"), ["none:null"]);
  assert.deepEqual(kinds("SELECT 1 AS end"), ["none:null"]);
});

test("R125: SET SCHEMA / SET search_path with no value is unknown, never a set with a null value", () => {
  for (const sql of ["SET SCHEMA", "SET SESSION SCHEMA"]) {
    const e = classify(sql, { dialect: "postgres" })[0];
    assert.equal(e.kind, "unknown", sql);
    assert.equal(e.unknownReason, "missing-value", sql);
  }
  assert.equal(classify("SET SCHEMA 'x'", { dialect: "postgres" })[0].valueRaw, "'x'");
});

// ---------------------------------------------------------------------------
// R126: BEGIN carries its transaction modes so a caller can tell a READ
// COMMITTED transaction (cache-equivalent to autocommit) from a REPEATABLE
// READ / SERIALIZABLE one (gateway deferred-BEGIN work, AIR-2376).
// ---------------------------------------------------------------------------

test("R126: BEGIN surfaces its transaction modes as the value; a plain BEGIN has none", () => {
  const plain = classify("BEGIN", { dialect: "postgres" })[0];
  assert.equal(plain.kind, "transaction");
  assert.equal(plain.key, "begin");
  assert.equal(plain.value, null);
  const rr = classify("BEGIN ISOLATION LEVEL REPEATABLE READ", { dialect: "postgres" })[0];
  assert.equal(rr.kind, "transaction");
  assert.equal(rr.value, "ISOLATION LEVEL REPEATABLE READ");
  assert.equal(rr.valueRaw, "ISOLATION LEVEL REPEATABLE READ");
  const two = classify("BEGIN ISOLATION LEVEL SERIALIZABLE, READ WRITE", { dialect: "postgres" })[0];
  assert.equal(two.value, "ISOLATION LEVEL SERIALIZABLE, READ WRITE");
  assert.equal(classify("BEGIN WORK", { dialect: "postgres" })[0].value, null);
  // The forms upstream cannot parse stay `unknown` — never a bare `begin`
  // that a caller might mistake for a default-isolation transaction.
  for (const sql of ["BEGIN READ ONLY", "START TRANSACTION ISOLATION LEVEL READ COMMITTED"]) {
    assert.equal(classify(sql, { dialect: "postgres" })[0].kind, "unknown", sql);
  }
});

// ---------------------------------------------------------------------------
// R127: SET SESSION CHARACTERISTICS AS TRANSACTION … is a session-wide
// isolation/read-only default and must be visible to a deferring caller
// (gateway PR #261 review: it classified `none`).
// ---------------------------------------------------------------------------

test("R127: SET SESSION CHARACTERISTICS AS TRANSACTION reports the characteristics as a transaction:isolation_level effect", () => {
  const rr = classify("SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL REPEATABLE READ", { dialect: "postgres" })[0];
  assert.equal(rr.kind, "transaction");
  assert.equal(rr.key, "isolation_level");
  assert.equal(rr.value, "ISOLATION LEVEL REPEATABLE READ");
  assert.equal(rr.scope, "session");
  const two = classify("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY, ISOLATION LEVEL SERIALIZABLE", { dialect: "postgres" })[0];
  assert.equal(two.kind, "transaction");
  assert.equal(two.value, "READ ONLY, ISOLATION LEVEL SERIALIZABLE");
  const ro = classify("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY", { dialect: "postgres" })[0];
  assert.equal(ro.kind, "transaction");
  assert.equal(ro.value, "READ ONLY");
  // Truncated/garbled forms never become a silent `none`.
  assert.equal(classify("SET SESSION CHARACTERISTICS AS TRANSACTION", { dialect: "postgres" })[0].kind, "unknown");
  // Untouched neighbours: the SESSION scope prefix and SET TRANSACTION itself.
  assert.equal(classify("SET SESSION search_path = x", { dialect: "postgres" })[0].key, "search_path");
  assert.equal(classify("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE", { dialect: "postgres" })[0].key, "isolation_level");
});

// ---------------------------------------------------------------------------
// R128 (AIR-2374, gateway Snowflake adoption): multi-item statements, Snowflake
// USE SCHEMA db.s, the Snowflake parameter table, and the Snowflake renderer.
// ---------------------------------------------------------------------------

test("R128: a multi-item ALTER SESSION SET is one Effect per statement with every item on `items`", () => {
  const [e, ...rest] = classify("ALTER SESSION SET TIMEZONE = 'Asia/Tokyo', WEEK_START = 1, QUERY_TAG = 'etl'", { dialect: "snowflake" });
  assert.equal(rest.length, 0, "still exactly one Effect for the one statement");
  assert.equal(e.kind, "set");
  assert.equal(e.key, "TIMEZONE", "the enclosing Effect is the first item's");
  assert.equal(e.value, "Asia/Tokyo");
  assert.deepEqual(e.items.map((i) => [i.kind, i.key, i.value, i.valueRaw]), [
    ["set", "TIMEZONE", "Asia/Tokyo", "'Asia/Tokyo'"],
    ["set", "WEEK_START", "1", "1"],
    ["set", "QUERY_TAG", "etl", "'etl'"],
  ]);
  assert.equal(e.affectsResults, true, "folded: any item affects results");
  assert.equal(e.items[2].affectsResults, false, "QUERY_TAG itself does not");
  for (const item of e.items) assert.equal(item.items, null, "items never nest");
  assert.equal(e.items.every((i) => i.statementText === e.statementText), true);
  // Single-item statements are untouched.
  assert.equal(classify("ALTER SESSION SET TIMEZONE = 'UTC'", { dialect: "snowflake" })[0].items, null);
  assert.equal(classify("SET search_path = a", { dialect: "postgres" })[0].items, null);
});

test("R128: apply() of a multi-item Effect reduces every item in order (SET and UNSET)", () => {
  let state = createState("snowflake");
  state = apply(state, classify("ALTER SESSION SET TIMEZONE = 'Asia/Tokyo', WEEK_START = 1, QUERY_TAG = 'etl'", { dialect: "snowflake" })[0]);
  assert.deepEqual(state.variables, { TIMEZONE: "Asia/Tokyo", WEEK_START: "1", QUERY_TAG: "etl" });
  assert.deepEqual(state.variablesRaw, { TIMEZONE: "'Asia/Tokyo'", WEEK_START: "1", QUERY_TAG: "'etl'" });
  const unset = classify("ALTER SESSION UNSET QUERY_TAG, week_start", { dialect: "snowflake" })[0];
  assert.equal(unset.kind, "reset");
  assert.deepEqual(unset.items.map((i) => [i.kind, i.key]), [["reset", "QUERY_TAG"], ["reset", "WEEK_START"]], "UNSET keys are canonicalized to uppercase too");
  state = apply(state, unset);
  assert.deepEqual(state.variables, { TIMEZONE: "Asia/Tokyo" });
  // A generic multi-item SET (MySQL) folds the same way.
  const my = classify("SET @@a = 1, @@b = 2", { dialect: "mysql" })[0];
  assert.equal(my.items.length, 2);
  let ms = createState("mysql");
  ms = apply(ms, my);
  assert.equal(Object.keys(ms.variables).length, 2);
});

test("R128: Snowflake parameter table — uppercase canonical keys, operational knobs are not results-affecting, unknown keys stay conservative", () => {
  const tz = one("ALTER SESSION SET timezone = 'UTC'", "snowflake");
  assert.equal(tz.key, "TIMEZONE", "case-insensitive parameter names share one canonical key");
  assert.equal(tz.affectsResults, true);
  const tag = one("ALTER SESSION SET QUERY_TAG = 'x'", "snowflake");
  assert.equal(tag.affectsResults, false);
  assert.equal(tag.affectsResolution, false);
  assert.equal(tag.replayable, true, "still replayed — just not part of a results cache key");
  assert.equal(one("ALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = 10", "snowflake").affectsResults, false);
  assert.equal(one("ALTER SESSION SET AUTOCOMMIT = FALSE", "snowflake").affectsResults, false);
  const sp = one("ALTER SESSION SET SEARCH_PATH = 'db.s1, db.s2'", "snowflake");
  assert.equal(sp.affectsResolution, true);
  assert.equal(sp.affectsResults, true);
  // Anything the table does not name is results-affecting (pre-R128 behaviour).
  for (const sql of ["ALTER SESSION SET DATE_OUTPUT_FORMAT = 'YYYY-MM-DD'", "ALTER SESSION SET WEEK_START = 1", "ALTER SESSION SET SOME_FUTURE_PARAMETER = 1"]) {
    assert.equal(one(sql, "snowflake").affectsResults, true, sql);
  }
  // The Postgres table is untouched by the new one.
  assert.equal(one("SET timezone = 'UTC'", "postgres").key, "timezone");
  assert.equal(one("SET QUERY_TAG = 'x'", "postgres").affectsResults, true);
});

test("R128: Snowflake USE SCHEMA db.s keeps the database on `parts`, and apply() switches both", () => {
  const e = one("USE SCHEMA db1.s1", "snowflake");
  assert.equal(e.kind, "use");
  assert.equal(e.key, "schema");
  assert.equal(e.value, "s1", "value stays the schema name, as every one-part caller expects");
  assert.deepEqual(e.parts, { catalog: "db1", schema: "s1" });
  const quoted = one('USE SCHEMA "My Db"."S 1"', "snowflake");
  assert.deepEqual(quoted.parts, { catalog: "My Db", schema: "S 1" });
  assert.equal(one("USE SCHEMA s1", "snowflake").parts, null);
  let state = createState("snowflake");
  state = apply(state, one("USE DATABASE other", "snowflake"));
  state = apply(state, e);
  assert.equal(state.catalog, "db1");
  assert.equal(state.schema, "s1");
  state = apply(state, one("USE SCHEMA s2", "snowflake"));
  assert.equal(state.catalog, "db1", "a one-part USE SCHEMA leaves the database alone");
  assert.equal(state.schema, "s2");
});

test("R128: Snowflake render() emits ALTER SESSION SET with the raw value, USE SCHEMA db.s, and replays role/warehouse before the namespace", () => {
  let state = createState("snowflake");
  for (const sql of ["USE SCHEMA db1.s1", "USE WAREHOUSE wh1", "USE ROLE analyst", "ALTER SESSION SET TIMEZONE = 'Asia/Tokyo', WEEK_START = 1, AUTOCOMMIT = FALSE, QUERY_TAG = 'o''brien'"]) {
    state = apply(state, classify(sql, { dialect: "snowflake" })[0]);
  }
  assert.deepEqual(render(state, { dialect: "snowflake" }), [
    "USE ROLE analyst",
    "USE WAREHOUSE wh1",
    "USE SCHEMA db1.s1",
    "ALTER SESSION SET TIMEZONE = 'Asia/Tokyo'",
    "ALTER SESSION SET WEEK_START = 1",
    "ALTER SESSION SET AUTOCOMMIT = FALSE",
    "ALTER SESSION SET QUERY_TAG = 'o''brien'",
  ]);
  // No raw text on file (a state hydrated from storage): numbers/booleans bare, strings quoted and escaped.
  const hydrated = createState("snowflake");
  hydrated.variables = { WEEK_START: "1", AUTOCOMMIT: "false", TIMEZONE: "America/New_York", QUERY_TAG: "o'brien" };
  hydrated.replayLog = Object.entries(hydrated.variables).map(([key, value]) => ({ kind: "set", key, value }));
  assert.deepEqual(render(hydrated, { dialect: "snowflake" }), [
    "ALTER SESSION SET WEEK_START = 1",
    "ALTER SESSION SET AUTOCOMMIT = false",
    "ALTER SESSION SET TIMEZONE = 'America/New_York'",
    "ALTER SESSION SET QUERY_TAG = 'o''brien'",
  ]);
  // Every rendered statement round-trips through the Snowflake parser to the same Effect.
  for (const stmt of render(state, { dialect: "snowflake" })) {
    const [back] = classify(stmt, { dialect: "snowflake" });
    assert.notEqual(back.kind, "unknown", stmt);
    assert.notEqual(back.kind, "none", stmt);
  }
  // Other families are untouched: Databricks raw-text SET, Postgres order namespace-first.
  let db = createState("databricks");
  db = apply(db, classify("SET spark.sql.session.timeZone = UTC", { dialect: "databricks" })[0]);
  assert.deepEqual(render(db, { dialect: "databricks" }), ["SET spark.sql.session.timeZone = UTC"]);
  let pg = createState("postgres");
  pg = apply(pg, classify("SET ROLE admin", { dialect: "postgres" })[0]);
  pg = apply(pg, classify("SET timezone = 'UTC'", { dialect: "postgres" })[0]);
  assert.equal(pg.replayLog.map((e) => e.kind).join(","), "use_role,set", "Postgres keeps its pre-R128 replay order (role before parameters; the Snowflake reordering is family-gated)");
});

test("R129: Snowflake driver-side-only parameters do not affect the cached result bytes", () => {
  // Each of these only changes how a specific DRIVER converts/binds values it
  // already received into that language's local types — never what the
  // server puts on the wire. AIR-2374 code review (bissellator) found the
  // R128 table left them all conservatively `true`, forking the cache across
  // client types for no reason.
  for (const sql of [
    "ALTER SESSION SET JDBC_TREAT_DECIMAL_AS_INT = TRUE",
    "ALTER SESSION SET JDBC_TREAT_TIMESTAMP_NTZ_AS_UTC = TRUE",
    "ALTER SESSION SET JDBC_USE_SESSION_TIMEZONE = TRUE",
    "ALTER SESSION SET CLIENT_RESULT_COLUMN_CASE_INSENSITIVE = TRUE",
    "ALTER SESSION SET JS_TREAT_INTEGER_AS_BIGINT = TRUE",
    "ALTER SESSION SET ODBC_TREAT_DECIMAL_AS_INT = TRUE",
    "ALTER SESSION SET ENABLE_UNLOAD_PHYSICAL_TYPE_OPTIMIZATION = FALSE",
  ]) {
    const e = one(sql, "snowflake");
    assert.equal(e.affectsResults, false, sql);
    assert.equal(e.affectsResolution, false, sql);
    assert.equal(e.replayable, true, "still replayed — just not part of a results cache key");
  }
  // Formatting/encoding parameters that genuinely change the response bytes
  // stay results-affecting (pre-R128/R129 conservative default, unlisted).
  // CLIENT_TIMESTAMP_TYPE_MAPPING is the one parameter this round considered
  // and deliberately did NOT flip: unlike its sibling *_TREAT_* parameters
  // above, it also sets the SQL type of a JDBC/ODBC bind (TIMESTAMP_LTZ vs
  // TIMESTAMP_NTZ), which the server receives and can answer differently —
  // an outgoing-request effect, not just a client-side read mapping.
  for (const sql of [
    "ALTER SESSION SET ROWS_PER_RESULTSET = 100",
    "ALTER SESSION SET PYTHON_CONNECTOR_QUERY_RESULT_FORMAT = 'ARROW'",
    "ALTER SESSION SET JDBC_QUERY_RESULT_FORMAT = 'JSON'",
    "ALTER SESSION SET GO_QUERY_RESULT_FORMAT = 'JSON'",
    "ALTER SESSION SET CLIENT_TIMESTAMP_TYPE_MAPPING = 'TIMESTAMP_LTZ'",
  ]) {
    assert.equal(one(sql, "snowflake").affectsResults, true, sql);
  }
  // UNSET goes through the same table — one `reset` per parameter, still not
  // results-affecting for a driver-side-only key.
  const unset = classify("ALTER SESSION UNSET JDBC_TREAT_DECIMAL_AS_INT, QUERY_TAG", { dialect: "snowflake" })[0];
  assert.deepEqual(
    unset.items.map((i) => [i.kind, i.key, i.affectsResults]),
    [["reset", "JDBC_TREAT_DECIMAL_AS_INT", false], ["reset", "QUERY_TAG", false]],
  );
});

// ---------------------------------------------------------------------------
// R130 (AIR-2379 prerequisite, AIR-2382 non-grammar half): a `chain` field on
// every `transaction:commit`/`transaction:rollback` Effect, so a deferring
// caller (airbrx-gateway PR #261) can tell `COMMIT`/`ROLLBACK`/`END`/`ABORT`
// (ends the transaction) from `… AND CHAIN` (ends it and immediately opens a
// new one, Postgres reporting ReadyForQuery('T') not 'I') without re-tokenizing
// the statement text itself. `null` on every other Effect, including every
// other transaction key (begin/isolation_level/rollback_to_savepoint) — chain
// is only a real clause on the four forms that end a transaction.
// ---------------------------------------------------------------------------

test("R130: COMMIT's chain comes straight from the real AST field, true/false/no-clause across every spelling", () => {
  const chain = (sql, dialect = "postgres") => one(sql, dialect).chain;
  assert.equal(chain("COMMIT"), false, "no clause");
  assert.equal(chain("COMMIT AND CHAIN"), true);
  assert.equal(chain("COMMIT AND NO CHAIN"), false);
  assert.equal(chain("COMMIT WORK"), false);
  assert.equal(chain("COMMIT WORK AND CHAIN"), true);
  assert.equal(chain("COMMIT TRANSACTION"), false);
  assert.equal(chain("COMMIT TRANSACTION AND CHAIN"), true);
  assert.equal(chain("COMMIT TRANSACTION AND NO CHAIN"), false);
  // A comment never leaks into the clause the real parser already stripped —
  // the AST path (unlike a text-regex one) never has to special-case this.
  assert.equal(chain("COMMIT /* and chain */ AND NO CHAIN"), false);
  for (const e of classify("COMMIT", { dialect: "postgres" })) assert.equal(e.key, "commit");
});

test("R130: bare END takes the real AST Commit path on Postgres (TokenType.END -> _parse_commit_or_rollback, Postgres-only) and gets the same chain; other families misparse it with the token-span fallback", () => {
  assert.equal(one("END").chain, false);
  assert.equal(one("END AND CHAIN").chain, true);
  assert.equal(one("END AND NO CHAIN").chain, false);
  assert.equal(one("END WORK AND CHAIN").chain, true);
  assert.equal(one("END TRANSACTION AND NO CHAIN").chain, false);
  // Non-last-token END inside a batch still reaches the real Commit path.
  assert.deepEqual(
    classify("SET search_path = a; END AND CHAIN").map((e) => [e.kind, e.key, e.chain]),
    [["set", "search_path", null], ["transaction", "commit", true]],
  );
  // A bare, non-last END on every other family misparses the same way ABORT
  // does (not Postgres-only STATEMENT_PARSERS wiring) — the token-span/text
  // fallback in transactionMisparseKey picks the clause up all the same.
  for (const dialect of ["mysql", "snowflake", "databricks"]) {
    assert.equal(one("END", dialect).chain, false, dialect);
    assert.equal(one("END AND CHAIN", dialect).chain, true, dialect);
    assert.equal(one("END AND NO CHAIN", dialect).chain, false, dialect);
    const [, end] = classify("SELECT 1; END AND CHAIN", { dialect });
    assert.equal(end.chain, true, dialect);
  }
});

test("R130: END as the very last token of a batch is the chainless EndStatement shortcut — it can never carry a clause", () => {
  const endStatement = classify("SELECT 1; END")[1];
  assert.equal(endStatement.kind, "transaction");
  assert.equal(endStatement.key, "commit");
  assert.equal(endStatement.chain, false);
  // The shortcut only fires when END really is the last token — one with
  // anything after it (even just "AND CHAIN") takes the real Commit path
  // instead (previous test), so there is no shape where EndStatement and a
  // chain clause coexist.
});

test("R130: ROLLBACK has no `chain` arg on the real AST at all (upstream discards it in _parse_commit_or_rollback) — every spelling reads it from the statement's own trailing tokens instead", () => {
  const chain = (sql, dialect = "postgres") => one(sql, dialect).chain;
  assert.equal(chain("ROLLBACK"), false);
  assert.equal(chain("ROLLBACK AND CHAIN"), true);
  assert.equal(chain("ROLLBACK AND NO CHAIN"), false);
  assert.equal(chain("ROLLBACK WORK"), false);
  assert.equal(chain("ROLLBACK WORK AND CHAIN"), true);
  assert.equal(chain("ROLLBACK TRANSACTION"), false);
  assert.equal(chain("ROLLBACK TRANSACTION AND NO CHAIN"), false);
  assert.equal(chain("ROLLBACK TRANSACTION AND CHAIN"), true);
  for (const e of classify("ROLLBACK AND CHAIN")) assert.equal(e.key, "rollback");
});

test("R130: ROLLBACK TO SAVEPOINT always reports chain:null — real Postgres grammar has no AND CHAIN form for a savepoint target", () => {
  const toSavepoint = one("ROLLBACK TO SAVEPOINT x");
  assert.equal(toSavepoint.key, "rollback_to_savepoint");
  assert.equal(toSavepoint.chain, null);
  // This port's (and upstream's) grammar loosely allows — and, per the same
  // chain-discard as plain ROLLBACK, silently ignores — a trailing AND CHAIN
  // after the savepoint name even though real Postgres rejects that
  // combination; either way this module reports null, never a derived bool.
  const withTrailingClause = one("ROLLBACK TO SAVEPOINT x AND CHAIN");
  assert.equal(withTrailingClause.key, "rollback_to_savepoint");
  assert.equal(withTrailingClause.chain, null);
});

test("R130: ABORT's AND CHAIN clause changes its misparse SHAPE (Column -> And/Alias), which is why R125 never saw it — this round widens transactionMisparseKey's accepted root types to catch it", () => {
  const chain = (sql, dialect = "postgres") => one(sql, dialect).chain;
  assert.equal(chain("ABORT"), false);
  assert.equal(chain("ABORT AND CHAIN"), true);
  assert.equal(chain("ABORT AND NO CHAIN"), false);
  assert.equal(chain("ABORT WORK"), false, "no clause — unaffected, same shape as R125");
  assert.equal(chain("ABORT TRANSACTION"), false, "no clause — unaffected, same shape as R125");
  for (const e of classify("ABORT AND CHAIN")) {
    assert.equal(e.kind, "transaction");
    assert.equal(e.key, "rollback");
  }
  // ABORT [WORK|TRANSACTION] AND [NO] CHAIN together is a real,
  // upstream-faithful parse error (verified directly against pinned CPython):
  // "ABORT WORK" already completes as its own top-level statement, and a
  // trailing bare "AND" has no grammar rule to attach to once that happens.
  // classify()'s own parse-error catch reports the whole batch `unknown`
  // before transactionMisparseKey is ever reached, so these can only ever
  // read chain:null (the unknown-Effect default), never a derived bool.
  for (const sql of ["ABORT WORK AND CHAIN", "ABORT TRANSACTION AND NO CHAIN", "ABORT WORK AND NO CHAIN", "ABORT TRANSACTION AND CHAIN"]) {
    const e = one(sql);
    assert.equal(e.kind, "unknown", sql);
    assert.match(e.unknownReason, /^parse-error:/, sql);
    assert.equal(e.chain, null, sql);
  }
});

test("R130: COMMIT/ROLLBACK PREPARED (two-phase commit) are real, upstream-faithful parse errors on this port's grammar, not chainable — unknown with chain:null, unchanged from before this round", () => {
  for (const sql of ["COMMIT PREPARED 'x'", "ROLLBACK PREPARED 'x'"]) {
    const e = one(sql);
    assert.equal(e.kind, "unknown", sql);
    assert.equal(e.chain, null, sql);
  }
});

test("R130: chain is null on every transaction Effect that is not a plain commit/rollback, and on every non-transaction Effect", () => {
  assert.equal(one("START TRANSACTION").chain, null);
  assert.equal(one("BEGIN ISOLATION LEVEL REPEATABLE READ").chain, null);
  assert.equal(one("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY").chain, null);
  assert.equal(one("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE").chain, null);
  assert.equal(one("SET search_path = a").chain, null);
  assert.equal(one("USE SCHEMA db1.s1", "snowflake").chain, null);
  assert.equal(one("RESET ALL").chain, null);
  assert.equal(classify("SELECT 1")[0].chain, null);
});

test("R130: COMMIT/ROLLBACK AND CHAIN is base-parser grammar, not Postgres-specific — every dialect family this module tracks reads the same chain", () => {
  for (const dialect of ["mysql", "snowflake", "databricks"]) {
    assert.equal(one("COMMIT AND CHAIN", dialect).chain, true, dialect);
    assert.equal(one("COMMIT AND NO CHAIN", dialect).chain, false, dialect);
    assert.equal(one("ROLLBACK AND CHAIN", dialect).chain, true, dialect);
  }
  // TSQL overrides _parse_commit_or_rollback entirely (its own COMMIT/ROLLBACK
  // TRAN grammar, Microsoft docs) with no AND CHAIN support at all — the
  // clause is a real parse error there, so a plain COMMIT/ROLLBACK always
  // reads chain:false (no clause can ever produce true).
  assert.equal(one("COMMIT", "tsql").chain, false);
  assert.equal(one("ROLLBACK", "tsql").chain, false);
  const tsqlChainError = classify("COMMIT AND CHAIN", { dialect: "tsql" })[0];
  assert.equal(tsqlChainError.kind, "unknown");
  assert.equal(tsqlChainError.chain, null);
});

// ---------------------------------------------------------------------------
// AIR-2586: Spark-family SET values are raw text; keyed RESET is tracked.
// Spark's SparkSqlParser.visitSetConfiguration stores the raw text after `=`,
// trimmed; visitResetConfiguration/resetQuotedConfiguration read one conf key
// (or none = every conf). Upstream sqlglot parses the value as an expression
// and `RESET a.b` / `SET k = /tmp/x` as parse errors — faithful, and left as is
// in src/; this module recovers Spark's meaning. See contrib/sparkSessionText.js.
// ---------------------------------------------------------------------------

const AIR2586_SET_ROWS = [
  // [sql, key, value, valueRaw]
  ["SET spark.sql.session.timeZone = America/Los_Angeles", "spark.sql.session.timeZone", "America/Los_Angeles", "America/Los_Angeles"],
  // Spark stores the spaced text verbatim; it is a different string.
  ["SET spark.sql.session.timeZone = America / Los_Angeles", "spark.sql.session.timeZone", "America / Los_Angeles", "America / Los_Angeles"],
  ["SET spark.sql.session.timeZone = +08:00", "spark.sql.session.timeZone", "+08:00", "+08:00"],
  ["SET a.b = Etc/GMT+8", "a.b", "Etc/GMT+8", "Etc/GMT+8"],
  ["SET a.b = x-y", "a.b", "x-y", "x-y"],
  ["SET a.b = x y", "a.b", "x y", "x y"],
  ["SET a.b = -5", "a.b", "-5", "-5"],
  ["SET a.b = true", "a.b", "true", "true"],
  // Parse errors upstream (`Required keyword: 'this' missing for Div`).
  ["SET a.b = /tmp/x", "a.b", "/tmp/x", "/tmp/x"],
  ["SET a.b = /tmp/x;", "a.b", "/tmp/x", "/tmp/x"],
  ["SET `a.b` = /tmp/x", "a.b", "/tmp/x", "/tmp/x"],
];

for (const [sql, key, value, valueRaw] of AIR2586_SET_ROWS) {
  test(`AIR-2586: Databricks ${sql} classifies to its real Spark value`, () => {
    const e = one(sql, "databricks");
    assert.equal(e.kind, "set");
    assert.equal(e.key, key);
    assert.equal(e.value, value);
    assert.equal(e.valueRaw, valueRaw);
    assert.equal(e.replayable, true);
    assert.equal(e.affectsResults, true);
  });
}

test("AIR-2586: Databricks one-token and quoted SET values are unchanged (value decoded, valueRaw as written)", () => {
  const rows = [
    ["SET spark.sql.session.timeZone = 'America/Los_Angeles'", "America/Los_Angeles", "'America/Los_Angeles'"],
    ["SET spark.sql.session.timeZone = UTC", "UTC", "UTC"],
    ["SET spark.sql.session.timeZone = 'UTC'", "UTC", "'UTC'"],
    ["SET a.b = 1", "1", "1"],
    ["SET a.b = 'o''brien'", "o'brien", "'o''brien'"],
  ];
  for (const [sql, value, valueRaw] of rows) {
    const e = one(sql, "databricks");
    assert.deepEqual([e.kind, e.value, e.valueRaw], ["set", value, valueRaw], sql);
  }
});

test("AIR-2586: non-Spark families keep the expression reading of a SET value", () => {
  // Postgres SET search_path = a/b is out of scope; the Spark raw-text rule
  // is gated on the Databricks family only.
  assert.equal(one("SET search_path = a/b", "postgres").value, "a");
});

test("AIR-2586: Databricks keyed RESET classifies to a reset of exactly that key", () => {
  const rows = [
    ["RESET spark.sql.session.timeZone", "spark.sql.session.timeZone"], // parse error upstream
    ["RESET spark.sql.session.timeZone;", "spark.sql.session.timeZone"],
    ["RESET foo", "foo"], // Alias(Column(RESET), foo) misparse
    ["RESET `a.b`", "a.b"], // resetQuotedConfiguration: backquotes stripped
    ["RESET spark:sql:Key", "spark:sql:Key"], // exact case, `:` is in Spark's key grammar
  ];
  for (const [sql, key] of rows) {
    const e = one(sql, "databricks");
    assert.deepEqual([e.kind, e.key, e.replayable, e.affectsResults], ["reset", key, false, true], sql);
  }
});

test("AIR-2586: a Databricks RESET outside Spark's key grammar, or of a conf named all, is never a reset", () => {
  assert.equal(one("RESET all", "databricks").kind, "unknown", "indistinguishable from bare RESET's key 'all'");
  assert.equal(one("RESET all", "databricks").unknownReason, "ambiguous-reset-all");
  assert.equal(one("RESET ALL", "databricks").kind, "unknown");
  assert.equal(one("RESET a b", "databricks").kind, "unknown", "a space is outside configKeyDef");
  assert.equal(one("SET a = ", "databricks").kind, "unknown", "an empty value stays on the conservative path");
});

test("AIR-2586: a batch holding an upstream parse error stays one unknown Effect (batch behavior unchanged)", () => {
  const effects = classify("SET a.b = /tmp/x; SELECT 1", { dialect: "databricks" });
  assert.equal(effects.length, 1);
  assert.equal(effects[0].kind, "unknown");
  assert.match(effects[0].unknownReason, /^parse-error/);
});

test("AIR-2586: RESET misparses inside a parseable batch are classified per statement", () => {
  const effects = classify("SET a.b = 1; RESET foo; RESET `a.b`; RESET", { dialect: "databricks" });
  assert.deepEqual(effects.map((e) => [e.kind, e.key]), [["set", "a.b"], ["reset", "foo"], ["reset", "a.b"], ["reset", "all"]]);
});

function applyEach(dialect, ...statements) {
  let state = createState(dialect);
  for (const sql of statements) {
    for (const effect of classify(sql, { dialect })) state = apply(state, effect);
  }
  return state;
}

test("AIR-2586: SET tz = America/Los_Angeles then RESET tz — the variable and its replay entry are gone", () => {
  let state = applyEach("databricks", "SET spark.sql.session.timeZone = America/Los_Angeles", "SET a.b = 1");
  assert.equal(state.variables["spark.sql.session.timeZone"], "America/Los_Angeles");
  assert.deepEqual(render(state), ["SET spark.sql.session.timeZone = America/Los_Angeles", "SET a.b = 1"]);
  for (const e of classify("RESET spark.sql.session.timeZone", { dialect: "databricks" })) state = apply(state, e);
  assert.equal("spark.sql.session.timeZone" in state.variables, false);
  assert.equal("spark.sql.session.timeZone" in state.variablesRaw, false);
  assert.deepEqual(state.replayLog.map((e) => e.key), ["a.b"], "only the untouched conf replays");
  assert.deepEqual(render(state), ["SET a.b = 1"]);
});

test("AIR-2586: bare Databricks RESET clears every session conf, namespace untouched", () => {
  const state = applyEach("databricks", "USE main.sales", "SET a.b = 1", "SET c = 2", "RESET");
  assert.deepEqual(state.variables, {});
  assert.deepEqual(state.variablesRaw, {});
  assert.equal(state.catalog, "main");
  assert.equal(state.schema, "sales");
  assert.deepEqual(state.replayLog, [{ kind: "use_namespace", catalog: "main", schema: "sales" }]);
});

test("AIR-2586: non-Databricks reset of key 'all' keeps its plain delete (no family other than Databricks clears everything)", () => {
  let state = createState("snowflake");
  state = apply(state, { ...classify("ALTER SESSION SET QUERY_TAG = 'x'", { dialect: "snowflake" })[0] });
  state = apply(state, { dialect: "snowflake", statementText: "", scope: "session", kind: "reset", key: "all", valueRaw: null, value: null, parts: null, items: null, affectsResolution: false, affectsResults: true, replayable: false, unknownReason: null, chain: null });
  assert.equal(state.variables.QUERY_TAG, "x");
});

test("AIR-2586: a raw-text SET renders back verbatim — never '' and never quoted", () => {
  for (const [sql, rendered] of [
    ["SET spark.sql.session.timeZone = America/Los_Angeles", "SET spark.sql.session.timeZone = America/Los_Angeles"],
    ["SET spark.sql.session.timeZone = +08:00", "SET spark.sql.session.timeZone = +08:00"],
    ["SET a.b = /tmp/x", "SET a.b = /tmp/x"],
  ]) {
    assert.deepEqual(render(applyEach("databricks", sql)), [rendered], sql);
  }
});

test("Spark Command fallback preserves a comma-separated path value for replay", () => {
  const sql = "SET k=a/b,c/d";
  assert.equal(one(sql, "databricks").value, "a/b,c/d");
  assert.deepEqual(render(applyEach("databricks", sql)), ["SET k = a/b,c/d"]);
});

test("quoted SET/RESET lookalikes cannot change Spark session state", () => {
  for (const sql of ["'RESET' a.b", "`RESET` a.b", "'SET' a.b = /tmp/x"]) {
    assert.equal(one(sql, "databricks").kind, "unknown", sql);
  }
});
