// contrib/sparkSessionText.js — Spark-family SET/RESET raw-text helpers (AIR-2586).
//
// Gateway-only, not an upstream SQLGlot port (same status as sqlIdentity.js /
// restoreMetadata.js: an internal helper, not an exported subpath). Shared by
// contrib/gatewaySqlMetadata.js and contrib/sessionState.js so the two modules
// read a Spark-family SET/RESET the same way without importing each other.
//
// Why this exists: Spark's own SET/RESET grammar is NOT an expression grammar.
// `SparkSqlParser.visitSetConfiguration` splits the raw text after `SET` at the
// first `=` (`configKeyValueDef = ([a-zA-Z_\d\\.:]+)\s*=([^;]*);*`) and stores
// the value as that raw text, trimmed. `visitResetConfiguration` reads the raw
// text after `RESET` (`configKeyDef = ([a-zA-Z_\d\\.:]+)\s*$`; empty = reset
// every conf), and `RESET configKey` (`resetQuotedConfiguration`) takes one
// backquoted identifier, backquotes stripped. Upstream sqlglot (pinned CPython
// 91119bc, verified) instead parses the value as an expression, so
// `= America/Los_Angeles` becomes `Div(Column, Column)`, `= /tmp/x` is a parse
// error, and `RESET a.b` is a parse error. Those are upstream-faithful and stay
// as they are in src/; the consumers recover Spark's meaning here, at token
// level, from the dialect's own tokenizer (never a regex over raw SQL).
//
// Token `start`/`end` are code-point offsets: always slice with Array.from.

import { TokenType } from "../src/tokens.js";

const SPARK_FAMILY = new Set(["hive", "spark2", "spark", "databricks"]);

/** Spark's `configKeyDef` character class: letters, digits, `_`, `\`, `.`, `:`. */
export const SPARK_CONF_KEY_RE = /^[a-zA-Z_\d\\.:]+$/;

export function isSparkFamily(dialectName) {
  return typeof dialectName === "string" && SPARK_FAMILY.has(dialectName.toLowerCase());
}

export function sliceChars(sql, start, end) {
  return Array.from(sql).slice(start, end + 1).join("");
}

/**
 * One token span per statement, split at top-level SEMICOLON tokens (a `;`
 * inside a string or quoted identifier is never its own token). Empty
 * statements are skipped, matching the parser. `null` when tokenizing fails.
 */
export function statementSpans(sql, d) {
  let tokens;
  try {
    tokens = d.tokenize(sql);
  } catch {
    return null;
  }
  const spans = [];
  let current = [];
  for (const token of tokens) {
    if (token.token_type === TokenType.SEMICOLON) {
      if (current.length) spans.push(current);
      current = [];
    } else {
      current.push(token);
    }
  }
  if (current.length) spans.push(current);
  return spans.map((ts) => ({ tokens: ts, start: ts[0].start, end: ts[ts.length - 1].end }));
}

/**
 * The value of the `itemIndex`-th item of a real `Set` node, read from the
 * statement's token span: the raw text after the item's first `=` (or `TO`),
 * trimmed, plus how many tokens it spans and whether every one of them is a
 * string literal. Items are split at depth-0 commas, the same segmentation
 * the parser's `SET a = 1, b = 2` items follow. `null` when the span has no
 * such item or the item has no value tokens.
 */
export function setItemValue(sql, span, itemIndex = 0) {
  if (!span) return null;
  const tokens = span.tokens;
  const segments = [];
  let depth = 0;
  let segStart = 1;
  for (let i = 1; i < tokens.length; i++) {
    const tt = tokens[i].token_type;
    if (tt === TokenType.L_PAREN) depth++;
    else if (tt === TokenType.R_PAREN) depth--;
    else if (tt === TokenType.COMMA && depth === 0) {
      segments.push([segStart, i - 1]);
      segStart = i + 1;
    }
  }
  segments.push([segStart, tokens.length - 1]);
  const seg = segments[itemIndex];
  if (!seg) return null;
  const [from, to] = seg;
  let sep = -1;
  for (let i = from; i <= to; i++) {
    if (tokens[i].token_type === TokenType.EQ) { sep = i; break; }
  }
  if (sep === -1) {
    for (let i = from; i <= to; i++) {
      if (String(tokens[i].text).toUpperCase() === "TO") { sep = i; break; }
    }
  }
  if (sep === -1 || sep >= to) return null;
  const valueTokens = tokens.slice(sep + 1, to + 1);
  return {
    text: sliceChars(sql, valueTokens[0].start, valueTokens[valueTokens.length - 1].end).trim(),
    tokenCount: valueTokens.length,
    allStrings: valueTokens.every((t) => t.token_type === TokenType.STRING),
  };
}

/**
 * True when a Spark-family SET value must be taken from its raw text: more
 * than one token, and not the `'o''brien'` adjacent-string-literals artifact
 * (whose decoded value the callers already reconstruct). A one-token value
 * (`UTC`, `'UTC'`, `1`, `true`) keeps the decoded value the callers have
 * always returned, byte-identical.
 */
export function isCompoundValue(info) {
  return Boolean(info) && info.tokenCount > 1 && !info.allStrings;
}

function confKeyFromTokens(sql, tokens) {
  if (tokens.length === 0) return null;
  // `resetQuotedConfiguration` / `SET configKey EQ ...`: one backquoted
  // identifier; the tokenizer has already stripped the quotes.
  if (tokens.length === 1 && tokens[0].token_type === TokenType.IDENTIFIER) {
    const key = String(tokens[0].text);
    return key ? key : null;
  }
  const raw = sliceChars(sql, tokens[0].start, tokens[tokens.length - 1].end).trim();
  return SPARK_CONF_KEY_RE.test(raw) ? raw : null;
}

/**
 * Reads one Spark-family `SET <key> = <value>` or `RESET [<key>]` statement
 * from its token span, by Spark's own rules (see the file header):
 *   SET k = v  → { kind: "set", key: k, value: <raw text after the first `=`, trimmed> }
 *   RESET k    → { kind: "reset", key: k }   (exact case: Spark confs are case-sensitive)
 *   RESET      → { kind: "reset", key: null } (null = every conf)
 * `null` for anything else: not SET/RESET, a key outside Spark's key grammar,
 * no `=`, or an empty value (left on the caller's conservative path).
 */
export function readSparkSetOrReset(sql, span) {
  if (!span || span.tokens.length === 0) return null;
  const tokens = span.tokens;
  const head = String(tokens[0].text).toUpperCase();
  if (head === "RESET" && tokens[0].token_type === TokenType.VAR) {
    if (tokens.length === 1) return { kind: "reset", key: null };
    const key = confKeyFromTokens(sql, tokens.slice(1));
    return key ? { kind: "reset", key } : null;
  }
  if (head === "SET" && tokens[0].token_type === TokenType.SET) {
    const eq = tokens.findIndex((t) => t.token_type === TokenType.EQ);
    if (eq < 2 || eq === tokens.length - 1) return null;
    const key = confKeyFromTokens(sql, tokens.slice(1, eq));
    if (!key) return null;
    const value = sliceChars(sql, tokens[eq + 1].start, span.end).trim();
    return value ? { kind: "set", key, value } : null;
  }
  return null;
}

/**
 * The single span of a one-statement input, or `null` for an empty or
 * multi-statement input (an optional trailing `;` is fine).
 */
export function singleStatementSpan(sql, d) {
  const spans = statementSpans(sql, d);
  return spans && spans.length === 1 ? spans[0] : null;
}

/**
 * True when `root` is one of the upstream-faithful misparse shapes of a
 * Spark-family RESET that parses at all: bare `RESET` is a bare Column, and
 * `RESET foo` / ``RESET `a.b` `` are `Alias(Column(RESET), foo)`. (`RESET a.b`
 * is a parse error instead.) `exp` is passed in so this file needs no import
 * of the package root.
 */
export function isResetMisparse(root, exp) {
  const bareReset = (node) => node instanceof exp.Column && !node.args.table && !node.args.db && !node.args.catalog
    && node.args.this instanceof exp.Identifier && !node.args.this.args.quoted
    && String(node.args.this.args.this).toUpperCase() === "RESET";
  if (bareReset(root)) return true;
  return root instanceof exp.Alias && bareReset(root.args.this);
}
