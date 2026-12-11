# contrib/

`contrib/` holds airbrx-specific modules built ON TOP of the real sqlglot-js
port. Nothing here has an upstream Python equivalent — no `py:` anchors, no
transliteration contract, not tracked by `PORT_PLAN.md`'s closure numbers or
R-series findings. It exists because sqlglot-js is real enough now (real
`Dialect`/`Parser`/`Generator` classes, real top-level `index.js`) to build
application code against it, not just port more of upstream.

## `gatewaySqlMetadata.js`

`extractSqlMetadata(sql, { dialect, parameterValues })` extracts cache-key
metadata from a SQL string, in a shape compatible with what
`airbrx-gateway`'s `lib/utils/SqlParser.js` (a regex-based, dialect-agnostic
metadata extractor used by the Databricks/Snowflake/Postgres adapters for
cache-key generation and routing) already returns from `SqlParser.parse(sql)`.
Where the gateway parser guesses from raw text, this module reads a real
parsed AST — `Dialect.get_or_raise(dialect).parse(sql)` — and is, by
construction, immune to the classic regex-parser failure mode of a keyword or
placeholder-looking substring appearing inside a string literal.

This module is **not itself part of any cross-repo integration** — it does
not touch `airbrx-gateway`, and nothing here replaces `SqlParser.js` yet. It
is a self-contained building block a future integration session can wire in.

### Why a dialect option is required

`airbrx-gateway`'s `SqlParser` is dialect-agnostic (one regex parser reused
across three engines with different real grammars). A real AST parser cannot
be: `dialect` is a required-in-spirit option (`Dialect.get_or_raise(dialect)`
— omitting it falls back to the base `Dialect`, matching upstream's own
`Dialect.get_or_raise(None)` behavior, which is a legitimate use, not an
error). Verified real dialect support: `databricks`, `snowflake`, `postgres`
(the three the gateway actually targets). Other dialect names work to the
extent this port has a real `Dialect` class for them at all — see the root
README's "What doesn't exist yet."

### Error tolerance is the most important property here

The gateway's regex parser never throws — it degrades to an empty/default
result on unparseable input. A real parser does throw (`ParseError`,
`TokenError`; malformed or unsupported RESTORE forms are examples). `extractSqlMetadata`
never propagates an exception: on any parse or extraction failure it returns
a conservative, safe-default result — `isReadOnly: false`, `isDataChange:
true`, `isDDL: true` — erring toward **not** caching rather than risking a
cache hit on something it could not understand. The failure reason is always
in `extractionError` (`string | null`), never swallowed silently.

`standardizedSql` gets its own inner try/catch, separate from the rest of the
extraction: generator coverage gaps (see below) can make regeneration fail
for a query whose tables/session-state/parameters/etc. are all extracted
correctly. AIR-2163 also reparses generated SQL and compares its entire argument
tree (ignoring positions, comments, key order and dialect-insignificant identifier
case). A silent clause omission is a normalization failure, not a successful key.
Warnings raise rather than silently conferring normalization success.

For proven reads, fallback uses SQL token source spans, removes ordinary comments,
normalizes spacing and dialect-confirmed unquoted identifiers, and preserves string
literals, quoted identifiers and parameter names. It must reparse to the same tree;
otherwise the original text is retained. This is conservative lexical normalization,
not a claim that all equivalent SQL shares a key. Parse failures, batches and unsafe
inputs retain raw identity. `originalSql` is never changed. Cache hints are extracted
before normalization. Changes in normalization require a coordinated gateway
cache-key engine-version bump; old poisoned keys must not remain reachable.

### Verified deviations from the gateway's regex behavior

Each of these was checked directly against a real parse (and, where noted,
against the pinned CPython `sqlglot` too — some are genuine upstream grammar
facts, not JS-port artifacts) rather than assumed. Test cases for each live
in `test/gatewaySqlMetadata.test.mjs`, next to a comment explaining the
reasoning.

- **Non-deterministic function canonicalization.** The AST does not preserve
  whether `CURRENT_DATE` was written with or without parens — `CURRENT_DATE`
  and `CURRENT_DATE()` parse to an identical `CurrentDate` node. This module
  reports one fixed canonical spelling per function (always `CURRENT_DATE`,
  never `CURRENT_DATE()`), rather than preserving the source spelling the
  gateway regex captures. Similarly, `NOW()`/`GETDATE()` collapse to the same
  typed `CurrentTimestamp` node `CURRENT_TIMESTAMP` uses on dialects where
  they're mapped, so they report under the `CURRENT_TIMESTAMP` canonical name
  rather than their own alias (Snowflake's `SYSDATE()` is the one exception:
  its `CurrentTimestamp` node carries a `sysdate` flag, so it reports as
  `SYSDATE` — the AST happens to preserve that distinction).
- **Some non-deterministic names only exist as an `Anonymous`-call-name
  fallback, verified per dialect.** Snowflake has no built-in
  `CURDATE`/`TODAY`/`NOW`; Postgres has no `CURDATE`/`TODAY`/`GETDATE` —
  these parse as ordinary function calls (`exp.Anonymous`) on those dialects,
  not a typed class. Matched by uppercased call name against a small fixed
  list. This carries none of a raw-text regex's string-literal
  false-positive risk, since real parsing has already ruled that out by
  construction.
- **Bare `SYSDATE` / bare `CURRENT_ROLE` (no parens) are not flagged.**
  Verified against pinned CPython sqlglot directly: none of the three target
  dialects' real grammar recognizes a bare `SYSDATE` as a keyword (only
  `SYSDATE()`, and only on Snowflake); this port's tokenizer doesn't yet wire
  bare `CURRENT_ROLE` as a keyword for any of the three either. Both read
  back as a plain `Column`. We do not add a name-based fallback for a bare
  identifier the way we do for `Anonymous` calls, because that would flag a
  real column literally named `sysdate`/`current_role` as non-deterministic
  — a false positive a real parser should not manufacture.
- **`SET key value` (no `=`) and bare `SET key` (read-one) are a permanent
  `Command` fallback in this port** — verified against pinned CPython
  sqlglot too, so this is an upstream grammar gap, not a JS-port bug: only
  `SET key = value` and bare `SET` (list-all) produce a real `Set` AST node.
  We extract from the `Command` node's own captured raw remainder text —
  narrowly scoped to that node, never the full SQL string — the same
  technique used for OPTIMIZE/VACUUM below.
- **Spark-family SET values are raw text, and RESET is tracked (AIR-2586).**
  Spark's own SET grammar is not an expression grammar:
  `SparkSqlParser.visitSetConfiguration` stores the raw text after the first
  `=`, trimmed, and `visitResetConfiguration` reads one conf key matching
  `[a-zA-Z_\d\\.:]+` (or none: every conf). Upstream sqlglot (pinned CPython,
  verified) parses the value as an expression instead, so
  `= America/Los_Angeles` is `Div(Column, Column)` (whose value used to come
  back `null`), `= +08:00`/`-5`/`x-y`/`x y` are arithmetic or an alias,
  `= /tmp/x` is a parse error, bare `RESET` is a `Column`, `RESET foo` /
  ``RESET `a.b` `` are `Alias(Column(RESET), …)`, and `RESET a.b` is a parse
  error. All upstream-faithful, so `src/` is unchanged; on the hive/spark2/
  spark/databricks family this module reads them at token level, by Spark's
  rules (`contrib/sparkSessionText.js`, shared with `sessionState.js`):
  - A `SET` value spanning more than one token (the `'o''brien'` artifact
    below aside) is the raw text after `=`, and `standardizedSql` is the
    client's own SQL (the regenerated `America / Los_Angeles` is a different
    value to Spark). A one-token value keeps its decoded value, unchanged
    (`'UTC'` → `UTC`); one `valueText` could not decode (`true`, `NULL`) is
    returned as its text instead of `null`.
  - A lone `SET <key> = <value>` that is a parse error is read the same way
    (`statementType: "SET"`). An empty value stays on the safe default.
  - `RESET <key>` (exact case; a backquoted key loses its backquotes) is
    `statementType: "RESET"`, `sessionStateChange: {kind: "reset", key}`; bare
    `RESET` is `{kind: "reset", key: null}` (`null` = every conf, so a conf
    literally named `all` cannot collide with it; a keyed `RESET all` keeps
    its old non-session-state result). Not read-only, not cacheable, not DDL.
  - A multi-statement batch holding a parse error keeps the safe default.
- **OPTIMIZE / VACUUM (Databricks Delta-specific) are a permanent `Command`
  fallback** — this port (matching upstream) does not model them as a
  structured statement class. Table name is pulled with a small regex
  scoped only to the `Command` node's own raw text, and the result is marked
  `isDeltaOperation: true`.
- **RESTORE remains unsupported by the pinned upstream parser.** AIR-2163 adds
  a gateway-only Databricks extension for `RESTORE [TABLE] name [TO] VERSION AS OF
  <unsigned integer>` or `TIMESTAMP AS OF <string literal>`. It uses SQL tokens,
  accepts one-to-three-part names and a terminal semicolon, records the RESTORE
  target and mutation occurrence, and never enables read caching. Other dialects,
  expressions, parameters, subqueries, trailing text and batches remain UNKNOWN.
  See [Databricks' grammar](https://docs.databricks.com/aws/en/sql/language-manual/delta-restore).
  This bounded extension is not upstream parity or complete RESTORE support.
- **COPY/PIVOT/UNPIVOT now use the pinned parser methods.** COPY mutation metadata
  carries its destination (file literals are not warehouse tables). PIVOT generation
  still falls back; parsing is no longer blocked on `_parse_pivot`. Opaque COPY
  command fallbacks remain UNKNOWN so table-scoped deny rules cannot be bypassed.
- **`'o''brien'`-style doubled-quote escaping is not decoded on Databricks
  (Spark-family dialects).** Verified against pinned CPython sqlglot: their
  `STRING_ESCAPES` config does not declare `''` as an apostrophe escape, so
  `'o''brien'` tokenizes as two adjacent string literals that the parser
  folds into a `Concat` node, rather than one decoded `Literal`. (Snowflake
  and Postgres decode it correctly into a single `Literal` — verified.) We
  reconstruct the intended value by rejoining a Concat-of-only-Literals'
  parts with `'`, since there is no other way to reach that exact shape in a
  SET/ALTER SESSION value position.
- **Table extraction finds more tables than the gateway regex for `CREATE
  TABLE ... AS SELECT`.** The gateway's `_extractFromDDL` only ever matches
  one table via a single regex on the DDL keyword; it never scans the `AS
  SELECT` body. A real AST finds both the created table and every source
  table naturally — arguably more useful for cache-invalidation decisions,
  since the read table matters too.
- **CTE names are excluded from `tables[]` using a real `With`/`CTE` node's
  alias, not a regex over the raw `WITH` clause** — and, unlike the gateway
  (which only scans the first `WITH` occurrence in the SQL text via a
  non-global regex match), this collects CTE names from every `With` node
  anywhere in the tree, including nested subqueries.
- **`USE ...`'s target never appears in `tables[]`**, even though a `Use`
  node's target is structurally an `exp.Table` — matches the gateway (whose
  `_extractTables` switch has no `USE` case), and is enforced by an explicit
  statement-type allowlist rather than relying on `USE` never containing a
  `Table` node.

### A significant, currently-real gap: `standardizedSql` generator coverage

`standardizedSql` is produced by real AST regeneration
(`dialect.generate(root)`) rather than the gateway's keyword-regex — see the
top-level project memory's framing of this as cache-key normalization's "step
1." As of PORT_PLAN.md R35, `src/generator.js`'s base `delete_sql`/
`drop_sql`/`update_sql`/`insert_sql`/`alter_sql`/`create_sql` are real, so
plain `INSERT`/`UPDATE`/`DELETE`/`CREATE TABLE`/`DROP TABLE`/`ALTER TABLE`
statements now regenerate `standardizedSql` correctly on all three target
dialects (Databricks/Snowflake/Postgres), not just `SELECT`/`MERGE`. As of
PORT_PLAN.md R36, base `setitem_sql`/`set_sql`/`command_sql`/`use_sql` are
also real, so `SET key = value` / bare `SET` (list-all) and every `USE
CATALOG`/`USE SCHEMA`/`USE DATABASE`/`USE <db>[.<schema>]` form —
session-state statements airbrx-gateway's own tracking cares about most —
now regenerate too, on all three target dialects. These are exactly the
statement types `test/gatewaySqlMetadata.test.mjs`'s "Session state" tests
already exercise for `sessionStateChange` extraction; `standardizedSql` was
the still-missing half.

As of the properties-dispatch step (PORT_PLAN.md, branch
`generator-create-properties`), `create_sql`'s properties subsystem
(`locate_properties`/`properties`/`properties_sql`/`root_properties`/
`with_properties`) is real, so property-bearing CREATE statements
regenerate too on all three target dialects:
`CREATE TABLE t (a INT) USING DELTA LOCATION '...'` (Databricks),
`CREATE TABLE t (a INT) WITH (fillfactor = 70)` (Postgres),
`CREATE TEMPORARY TABLE t (a INT)` / `CREATE OR REPLACE TRANSIENT TABLE a
(id INT)` / `CREATE SECURE VIEW ...` (Snowflake/base) all now produce real
regenerated SQL instead of throwing. This also required filling in ~64
`Generator.TRANSFORMS` entries for individual property classes (e.g.
`TemporaryProperty`, `LocationProperty`) that `locate_properties` newly
routes to — without them, `property_sql`'s generic fallback either dropped
the property with an `unsupported()` warning or rendered the wrong
`NAME=value` shape instead of `naked_property`'s `NAME value`.

One narrower gap remains, deliberate and still hitting `NotPorted` (not
silently wrong output):

- **Properties with no dedicated `*_sql` method of their own.** A property
  class that is in `PROPERTIES_LOCATION` but still routes to a dedicated,
  still-`NotPorted` method (rather than through `TRANSFORMS` or the generic
  `property_sql`/`naked_property` fallback) still throws — e.g.
  `CLUSTER BY (...)` (`clusterproperty_sql`), or DuckDB's own
  `PROPERTIES_LOCATION` override (DuckDB is not one of this module's three
  target dialects). This is a long tail of ~30 individually-small, mostly
  rare/dialect-specific methods, not a structural gap in the dispatch
  itself — see PORT_PLAN.md for the named follow-on.
- **Other statement types not covered by this round**: `ALTER SESSION SET
  ...` (Snowflake) is `exp.Alter` with an `exp.AlterSession` action, whose
  `altersession_sql` is a separate, still-`NotPorted` method — unrelated to
  the base `set_sql`/`use_sql` landed here, so it does not benefit from this
  round despite looking session-state-shaped. `TRUNCATE`, `Command`
  fallbacks (`OPTIMIZE`/`VACUUM`/etc., and the `SET key value`/bare `SET
  key` forms that never produce a real `Set` node — see "SET fallback
  forms" above), and constructs that hit an unrelated still-`NotPorted`
  method reached from inside an otherwise-working statement (e.g.
  `CURRENT_DATE` hits `currentdate_sql`, unrelated to the DML/DDL/SET/USE
  methods above) also remain.

Postgres fares somewhat better still on the remaining gaps (its generator is
more complete — see the root README's per-dialect table). This is a real,
current limitation, not hidden behind a passing test: every affected case is
covered in `test/gatewaySqlMetadata.test.mjs`, asserting `extractionError` is
set and `standardizedSql` retains full-input identity using the conservative
SQL-aware fallback described above (raw SQL for unsafe/unparseable inputs). Closing the rest needs more
of `src/generators/{databricks,snowflake}.js` (Snowflake's generator is
otherwise fairly complete — see the root README — the specific gaps here are
scattered `*_sql` methods for statement types the corpus under-samples, not a
generator-file-level gap) and `src/generator.js`'s own remaining base
methods (including `altersession_sql` and the ~30-method tail of dedicated
property `*_sql` methods noted above), tracked as ordinary port work, not by
this module. `insert_sql`/`update_sql`/`delete_sql`/`drop_sql`/`alter_sql`/
`create_sql` specifically landed as of PORT_PLAN.md R35 (branch
`generator-dml-ddl-keystone`); `setitem_sql`/`set_sql`/`command_sql`/
`use_sql` as of R36 (branch `generator-set-use-command`); the CREATE
properties subsystem as of the properties-dispatch step (branch
`generator-create-properties`).

### Explicitly out of scope

- Cross-repo integration with `airbrx-gateway` itself — a future session's
  job, done separately and more cautiously (this is a live production
  caching proxy).
- `operationType`/`describeOnly`/session-catalog-enrichment — gateway request
  -routing fields `SqlParser.parse(sql, options)` also returns, layered on
  top of (not derived from) SQL metadata. Out of this module's shape; a
  future integration can add them alongside this module's output rather than
  inside it.
- Any dialect other than `databricks`/`snowflake`/`postgres` — untested,
  unclaimed.
- Hot-path parse performance versus the gateway's regex approach —
  unbenchmarked.

### Whole-input cache safety

Multi-statement requests are deliberately unsupported for caching: `cacheable: false`,
`statementType: UNKNOWN`, conservative change flags, every parsed table retained, and
`standardizedSql === originalSql` (the full input). Nested mutations are inspected,
including writable CTEs; their target operations are not SELECTs. `mutationTypes`
lets gateway invalidation rules match nested/batched writes independently of the outer
statement type. Consumers must honor negative `cacheable`/`isReadOnly` metadata even
when a cache hint requests caching. Read eligibility is established from the complete
AST, independently of generation: if a proven read cannot be regenerated,
`standardizedSql` retains full-input identity and `extractionError` reports the
normalization failure, but `cacheable` stays true. Generator success or failure
never grants read safety to a mutation, opaque command, or parse failure.
Comment-only `Semicolon` roots (pinned parser.py:2254–2256) and null roots do not
count as executable statements; real statements on either side are retained.
Opaque commands and parse failures are not proofs of safety. This adapter is not a
SQL authorization system; unknown side effects inside user-defined functions remain
outside its static analysis, and invalidation still requires suitable gateway rules.

Mutation occurrence metadata also includes `mutations: [{statementType, tables}]`.
Unlike the compatibility `mutationTypes` list, this preserves repeated types and
local table scope so separate DELETEs can match separate invalidation rules.
SELECT INTO records a CREATE occurrence for its destination. Batched OPTIMIZE/VACUUM
use the same command-target extractor as standalone commands. Empty input returns
`statementCount: 0`; parse failure returns `statementCount: null` (unknown); both
always provide empty mutation lists and disable caching. Consumers must run the
whole-input/occurrence deny pass before any invalidation side effect.
