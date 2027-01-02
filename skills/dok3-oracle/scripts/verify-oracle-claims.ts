#!/usr/bin/env bun
/**
 * SKILL.md 의 Oracle 단언을 실제 Oracle 에서 재현한다.
 *
 *   export YD_ORACLE_SQLPLUS="podman exec -i ydora-verify sqlplus -S -L system/verify@//localhost/FREEPDB1"
 *   bun .claude/skills/dok3-oracle/scripts/verify-oracle-claims.ts
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";

export const ENV = "YD_ORACLE_SQLPLUS";

const PREAMBLE = `SET HEADING OFF
SET FEEDBACK OFF
SET PAGESIZE 0
SET LINESIZE 4000
SET TRIMOUT ON
SET DEFINE OFF
SET SQLBLANKLINES ON
SET SERVEROUTPUT ON
WHENEVER OSERROR EXIT 9
WHENEVER SQLERROR CONTINUE
`;

const ORA_RE = /\b(ORA-\d{5}|SP2-\d{4})\b/g;
const KV_RE = /^([a-z_0-9]+)=(.*)$/;

export type Obs = Record<string, any>;

export class OracleUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OracleUnavailable";
  }
}

function splitCommand(raw: string): string[] {
  const args: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let inTok = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < raw.length) cur += raw[++i];
      else cur += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      inTok = true;
    } else if (ch === "\\" && i + 1 < raw.length) {
      cur += raw[++i];
      inTok = true;
    } else if (/\s/.test(ch)) {
      if (inTok) {
        args.push(cur);
        cur = "";
        inTok = false;
      }
    } else {
      cur += ch;
      inTok = true;
    }
  }
  if (inTok) args.push(cur);
  return args;
}

export function command(): string[] {
  const cmd = (process.env[ENV] ?? "").trim();
  if (!cmd) throw new OracleUnavailable(`${ENV} 가 설정되지 않았다`);
  return splitCommand(cmd);
}

function sqlplus(script: string, preamble = true): [number, string] {
  const body = `${preamble ? PREAMBLE : ""}${script.trim()}\nEXIT\n`;
  const cmd = command();
  const r = spawnSync(cmd[0], cmd.slice(1), {
    input: body,
    encoding: "utf8",
    timeout: 180_000,
  });
  if (r.error) {
    throw new OracleUnavailable(`${ENV} 명령을 실행할 수 없다: ${r.error.message}`);
  }
  const out = (r.stdout ?? "") + (r.stderr ?? "");
  if (out.includes("SP2-0751") || out.includes("ORA-01017") || out.includes("ORA-12541") || out.includes("ORA-12514")) {
    throw new OracleUnavailable(`Oracle 접속 실패: ${out.trim().slice(0, 300)}`);
  }
  return [r.status ?? 1, out];
}

interface Section {
  kv: Record<string, string>;
  ora: string[];
  text: string;
}

function runScript(script: string): Record<string, Section> {
  const [, out] = sqlplus(script);
  const parts: Record<string, Section> = {};
  let name = "_";
  const ensure = (k: string) => {
    if (!parts[k]) parts[k] = { kv: {}, ora: [], text: "" };
    return parts[k];
  };
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith("@@")) {
      name = line.slice(2).trim();
      ensure(name);
      continue;
    }
    const sec = ensure(name);
    sec.text += `${line}\n`;
    for (const m of line.matchAll(ORA_RE)) sec.ora.push(m[1]);
    const kv = KV_RE.exec(line.trim());
    if (kv) sec.kv[kv[1]] = kv[2];
  }
  return parts;
}

const sameArr = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const checkEmptyStringNull = (): Obs => {
  const p = runScript(`
DROP TABLE IF EXISTS ydv_e PURGE;
CREATE TABLE ydv_e (s VARCHAR2(10), nn VARCHAR2(10) NOT NULL);
PROMPT @@is_null
SELECT 'is_null=' || CASE WHEN '' IS NULL THEN 'Y' ELSE 'N' END FROM dual;
INSERT INTO ydv_e VALUES ('', 'x');
PROMPT @@not_null
INSERT INTO ydv_e VALUES ('a', '');
PROMPT @@count
SELECT 'eq_empty=' || count(*) FROM ydv_e WHERE s = '';
SELECT 'is_null_rows=' || count(*) FROM ydv_e WHERE s IS NULL;
DROP TABLE ydv_e PURGE;
`);
  return { is_null: p.is_null.kv.is_null, not_null_error: p.not_null.ora, ...p.count.kv };
};

const checkConcatNull = (): Obs => runScript("PROMPT @@c\nSELECT 'concat=[' || ('a' || NULL) || ']' FROM dual;").c.kv;

const checkDateHasTime = (): Obs =>
  runScript(`
DROP TABLE IF EXISTS ydv_d PURGE;
CREATE TABLE ydv_d (d DATE);
INSERT INTO ydv_d VALUES (TO_DATE('2026-10-04 13:45:00', 'YYYY-MM-DD HH24:MI:SS'));
PROMPT @@q
SELECT 'equal=' || count(*) FROM ydv_d WHERE d = DATE '2026-10-04';
SELECT 'range=' || count(*) FROM ydv_d WHERE d >= DATE '2026-10-04' AND d < DATE '2026-10-05';
SELECT 'time=' || TO_CHAR(d, 'HH24:MI:SS') FROM ydv_d;
DROP TABLE ydv_d PURGE;
`).q.kv;

const checkNlsDateFormat = (): Obs => {
  const p = runScript(`
ALTER SESSION SET NLS_DATE_FORMAT = 'DD-MON-RR';
PROMPT @@dmy
SELECT 'v=' || TO_CHAR(TO_DATE('2026-10-04'), 'YYYYMMDD') FROM dual;
SELECT 'explicit=' || TO_CHAR(TO_DATE('2026-10-04', 'YYYY-MM-DD'), 'YYYYMMDD') FROM dual;
ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD';
PROMPT @@ymd
SELECT 'v=' || TO_CHAR(TO_DATE('2026-10-04'), 'YYYYMMDD') FROM dual;
`);
  return { dmy_error: p.dmy.ora, dmy_explicit: p.dmy.kv.explicit, ymd_value: p.ymd.kv.v };
};

const checkVarchar2Bytes = (): Obs => {
  const p = runScript(`
DROP TABLE IF EXISTS ydv_v PURGE;
CREATE TABLE ydv_v (b VARCHAR2(10), c VARCHAR2(10 CHAR));
PROMPT @@byte
INSERT INTO ydv_v (b) VALUES ('가나다라');
PROMPT @@char
INSERT INTO ydv_v (c) VALUES ('가나다라');
PROMPT @@q
SELECT 'bytes=' || LENGTHB('가나다라') FROM dual;
SELECT 'rows=' || count(*) FROM ydv_v;
DROP TABLE ydv_v PURGE;
`);
  return { byte_error: p.byte.ora, char_error: p.char.ora, ...p.q.kv };
};

const checkVarchar24000Cap = (): Obs => {
  const p = runScript(`
DROP TABLE IF EXISTS ydv_v PURGE;
CREATE TABLE ydv_v (c VARCHAR2(4000 CHAR));
PROMPT @@param
SELECT 'max_string_size=' || value FROM v$parameter WHERE name = 'max_string_size';
PROMPT @@fit
DECLARE s VARCHAR2(32767);
BEGIN FOR i IN 1..1333 LOOP s := s || '가'; END LOOP; INSERT INTO ydv_v VALUES (s); END;
/
PROMPT @@over
DECLARE s VARCHAR2(32767);
BEGIN FOR i IN 1..1334 LOOP s := s || '가'; END LOOP; INSERT INTO ydv_v VALUES (s); END;
/
PROMPT @@q
SELECT 'rows=' || count(*) FROM ydv_v;
SELECT 'replace_len=' || LENGTH(REPLACE(RPAD('x', 1334, 'x'), 'x', '가')) FROM dual;
DROP TABLE ydv_v PURGE;
`);
  return {
    max_string_size: p.param.kv.max_string_size,
    fit_error: p.fit.ora,
    over_error: p.over.ora,
    ...p.q.kv,
  };
};

const checkNumberScale = (): Obs => {
  const p = runScript(`
DROP TABLE IF EXISTS ydv_n PURGE;
CREATE TABLE ydv_n (v NUMBER(5,2));
PROMPT @@round
INSERT INTO ydv_n VALUES (123.456);
SELECT 'stored=' || TO_CHAR(v) FROM ydv_n;
PROMPT @@over
INSERT INTO ydv_n VALUES (1234.5);
DROP TABLE ydv_n PURGE;
`);
  return { round_error: p.round.ora, stored: p.round.kv.stored, over_error: p.over.ora };
};

const checkIdentifierUppercase = (): Obs => {
  const p = runScript(`
DROP TABLE IF EXISTS ydv_c PURGE;
CREATE TABLE ydv_c (Name NUMBER);
PROMPT @@dict
SELECT 'column=' || column_name FROM user_tab_columns WHERE table_name = 'YDV_C';
PROMPT @@quoted
SELECT "name" FROM ydv_c;
PROMPT @@plain
SELECT 'plain=' || count(name) FROM ydv_c;
DROP TABLE ydv_c PURGE;
`);
  return {
    column: p.dict.kv.column,
    quoted_error: p.quoted.ora,
    plain: p.plain.kv.plain,
    plain_error: p.plain.ora,
  };
};

const checkIdentifierBytes = (): Obs => {
  const okAscii = "ydv_" + "a".repeat(124);
  const badAscii = "ydv_" + "a".repeat(125);
  const okKo = "ydv_" + "가".repeat(41);
  const badKo = "ydv_" + "가".repeat(42);
  const p = runScript(`
PROMPT @@ok_ascii
CREATE TABLE ${okAscii} (x NUMBER);
DROP TABLE IF EXISTS ${okAscii} PURGE;
PROMPT @@bad_ascii
CREATE TABLE ${badAscii} (x NUMBER);
PROMPT @@ok_ko
CREATE TABLE ${okKo} (x NUMBER);
DROP TABLE IF EXISTS ${okKo} PURGE;
PROMPT @@bad_ko
CREATE TABLE ${badKo} (x NUMBER);
`);
  return { ok_ascii: p.ok_ascii.ora, bad_ascii: p.bad_ascii.ora, ok_ko: p.ok_ko.ora, bad_ko: p.bad_ko.ora };
};

const checkLimitUnsupported = (): Obs => ({ error: runScript("PROMPT @@q\nSELECT 1 FROM dual LIMIT 1;").q.ora });

const TEN_ROWS = `
DROP TABLE IF EXISTS ydv_r PURGE;
CREATE TABLE ydv_r (x NUMBER);
BEGIN FOR i IN 1..10 LOOP INSERT INTO ydv_r VALUES (i); END LOOP; COMMIT; END;
/
`;

const checkRownumBeforeOrder = (): Obs =>
  runScript(
    TEN_ROWS +
      `
PROMPT @@q
SELECT 'rownum=' || LISTAGG(x, ',') WITHIN GROUP (ORDER BY x DESC)
  FROM (SELECT x FROM ydv_r WHERE ROWNUM <= 3 ORDER BY x DESC);
SELECT 'fetch_first=' || LISTAGG(x, ',') WITHIN GROUP (ORDER BY x DESC)
  FROM (SELECT x FROM ydv_r ORDER BY x DESC FETCH FIRST 3 ROWS ONLY);
DROP TABLE ydv_r PURGE;
`,
  ).q.kv;

const checkRownumGreaterThan = (): Obs =>
  runScript(
    TEN_ROWS +
      `
PROMPT @@q
SELECT 'gt1=' || count(*) FROM ydv_r WHERE ROWNUM > 1;
DROP TABLE ydv_r PURGE;
`,
  ).q.kv;

const checkDdlImplicitCommit = (): Obs => {
  const p = runScript(`
DROP TABLE IF EXISTS ydv_t PURGE;
CREATE TABLE ydv_t (id NUMBER);
PROMPT @@semantic
INSERT INTO ydv_t VALUES (1);
CREATE TABLE ydv_t (id NUMBER);
ROLLBACK;
SELECT 'rows=' || count(*) FROM ydv_t;
PROMPT @@syntax
INSERT INTO ydv_t VALUES (2);
CREATE TABLEX ydv_t2 (id NUMBER);
ROLLBACK;
SELECT 'rows=' || count(*) FROM ydv_t;
DROP TABLE ydv_t PURGE;
`);
  return {
    semantic_error: p.semantic.ora,
    rows_after_semantic: p.semantic.kv.rows,
    syntax_error: p.syntax.ora,
    rows_after_syntax: p.syntax.kv.rows,
  };
};

const SERIAL_SETUP = `
DROP TABLE IF EXISTS ydv_s PURGE;
CREATE TABLE ydv_s (k NUMBER PRIMARY KEY, v NUMBER);
INSERT INTO ydv_s VALUES (1, 0);
COMMIT;
CREATE OR REPLACE PROCEDURE ydv_bump AS PRAGMA AUTONOMOUS_TRANSACTION;
BEGIN UPDATE ydv_s SET v = v + 1 WHERE k = 1; COMMIT; END;
/
CREATE OR REPLACE FUNCTION ydv_peek RETURN NUMBER AS PRAGMA AUTONOMOUS_TRANSACTION; n NUMBER;
BEGIN SELECT v INTO n FROM ydv_s WHERE k = 1; COMMIT; RETURN n; END;
/
`;
const SERIAL_TEARDOWN = `
DROP PROCEDURE ydv_bump;
DROP FUNCTION ydv_peek;
DROP TABLE ydv_s PURGE;
`;

const checkReadConsistency = (): Obs => {
  const p = runScript(
    SERIAL_SETUP +
      `
PROMPT @@q
UPDATE ydv_s SET v = 99 WHERE k = 1;
SELECT 'other_sees=' || ydv_peek FROM dual;
SELECT 'self_sees=' || v FROM ydv_s;
ROLLBACK;
` +
      SERIAL_TEARDOWN,
  );
  return { ...p.q.kv, error: p.q.ora };
};

const checkSerializable08177 = (): Obs => {
  const p = runScript(
    SERIAL_SETUP +
      `
PROMPT @@q
SET TRANSACTION ISOLATION LEVEL SERIALIZABLE;
SELECT 'before=' || v FROM ydv_s;
EXEC ydv_bump
SELECT 'snapshot=' || v FROM ydv_s;
UPDATE ydv_s SET v = v + 10 WHERE k = 1;
ROLLBACK;
` +
      SERIAL_TEARDOWN,
  );
  return { ...p.q.kv, error: p.q.ora };
};

function inList(n: number): string {
  const lines: string[] = [];
  for (let i = 0; i < n; i += 200) {
    const chunk: string[] = [];
    for (let j = i + 1; j <= Math.min(i + 200, n); j++) chunk.push(String(j));
    lines.push(chunk.join(","));
  }
  return lines.join(",\n");
}

const checkInListLimit = (): Obs => {
  const p = runScript(`
PROMPT @@n1001
SELECT 'hit=' || count(*) FROM dual WHERE 1 IN (
${inList(1001)});
PROMPT @@n65535
SELECT 'hit=' || count(*) FROM dual WHERE 1 IN (
${inList(65535)});
PROMPT @@n65536
SELECT 'hit=' || count(*) FROM dual WHERE 1 IN (
${inList(65536)});
`);
  return {
    n1001: { hit: p.n1001.kv.hit, error: p.n1001.ora },
    n65535: { hit: p.n65535.kv.hit, error: p.n65535.ora },
    n65536: { hit: p.n65536.kv.hit, error: p.n65536.ora },
  };
};

const checkBooleanColumn = (): Obs => {
  const p = runScript(`
DROP TABLE IF EXISTS ydv_b PURGE;
PROMPT @@q
CREATE TABLE ydv_b (f BOOLEAN);
INSERT INTO ydv_b VALUES (TRUE);
INSERT INTO ydv_b VALUES (FALSE);
SELECT 'true_rows=' || count(*) FROM ydv_b WHERE f;
DROP TABLE IF EXISTS ydv_b PURGE;
`);
  return { ...p.q.kv, error: p.q.ora };
};

const checkSelectWithoutFrom = (): Obs => {
  const p = runScript(`
PROMPT @@q
SELECT 'no_from=' || 1;
DROP TABLE IF EXISTS ydv_never_created PURGE;
`);
  return { ...p.q.kv, error: p.q.ora };
};

const checkIdentityAlways = (): Obs => {
  const p = runScript(`
DROP TABLE IF EXISTS ydv_i PURGE;
CREATE TABLE ydv_i (id NUMBER GENERATED ALWAYS AS IDENTITY, v NUMBER);
PROMPT @@q
INSERT INTO ydv_i (v) VALUES (1);
INSERT INTO ydv_i (id, v) VALUES (100, 2);
SELECT 'ids=' || LISTAGG(id, ',') WITHIN GROUP (ORDER BY id) FROM ydv_i;
DROP TABLE ydv_i PURGE;
`);
  return { ...p.q.kv, error: p.q.ora };
};

const checkIdentityResync = (): Obs => {
  const p = runScript(`
DROP TABLE IF EXISTS ydv_i PURGE;
CREATE TABLE ydv_i (id NUMBER GENERATED BY DEFAULT ON NULL AS IDENTITY PRIMARY KEY, v NUMBER);
INSERT INTO ydv_i (id, v) VALUES (1, 0);
INSERT INTO ydv_i (id, v) VALUES (2, 0);
PROMPT @@collide
INSERT INTO ydv_i (v) VALUES (1);
PROMPT @@resync
ALTER TABLE ydv_i MODIFY id GENERATED BY DEFAULT ON NULL AS IDENTITY (START WITH LIMIT VALUE);
INSERT INTO ydv_i (v) VALUES (2);
SELECT 'ids=' || LISTAGG(id, ',') WITHIN GROUP (ORDER BY id) FROM ydv_i;
DROP TABLE ydv_i PURGE;
`);
  return { collide_error: p.collide.ora, resync_error: p.resync.ora, ids: p.resync.kv.ids };
};

const checkMergeDuplicateSource = (): Obs => {
  const p = runScript(`
DROP TABLE IF EXISTS ydv_m PURGE;
CREATE TABLE ydv_m (k NUMBER PRIMARY KEY, v NUMBER);
INSERT INTO ydv_m VALUES (1, 0);
COMMIT;
PROMPT @@dup
MERGE INTO ydv_m t
USING (SELECT 1 k, 10 v FROM dual UNION ALL SELECT 1, 20 FROM dual) s
ON (t.k = s.k) WHEN MATCHED THEN UPDATE SET t.v = s.v;
PROMPT @@uniq
MERGE INTO ydv_m t
USING (SELECT 1 k, 10 v FROM dual) s
ON (t.k = s.k) WHEN MATCHED THEN UPDATE SET t.v = s.v;
SELECT 'v=' || v FROM ydv_m;
DROP TABLE ydv_m PURGE;
`);
  return { dup_error: p.dup.ora, uniq_error: p.uniq.ora, v: p.uniq.kv.v };
};

const checkBindCursorSharing = (): Obs => {
  const tag = "ydv" + randomUUID().replaceAll("-", "").slice(0, 12);
  const p = runScript(`
PROMPT @@q
SELECT 'cursor_sharing=' || value FROM v$parameter WHERE name = 'cursor_sharing';
DECLARE n NUMBER;
BEGIN
  FOR i IN 1..5 LOOP
    EXECUTE IMMEDIATE 'SELECT /* ${tag}lit */ count(*) FROM dual WHERE 1 = ' || i INTO n;
  END LOOP;
  FOR i IN 1..5 LOOP
    EXECUTE IMMEDIATE 'SELECT /* ${tag}bnd */ count(*) FROM dual WHERE 1 = :1' INTO n USING i;
  END LOOP;
  SELECT count(DISTINCT sql_id) INTO n FROM v$sql WHERE sql_text LIKE 'SELECT /* ${tag}lit */%';
  DBMS_OUTPUT.PUT_LINE('literal_sql_ids=' || n);
  SELECT count(DISTINCT sql_id) INTO n FROM v$sql WHERE sql_text LIKE 'SELECT /* ${tag}bnd */%';
  DBMS_OUTPUT.PUT_LINE('bind_sql_ids=' || n);
END;
/
`);
  return { ...p.q.kv, error: p.q.ora };
};

const checkSqlplusErrorExitCode = (): Obs => {
  const [rcPlain, outPlain] = sqlplus("SELECT * FROM ydv_no_such_table;", false);
  const [rcGuard] = sqlplus("WHENEVER SQLERROR EXIT SQL.SQLCODE\nSELECT * FROM ydv_no_such_table;", false);
  return {
    error: [...outPlain.matchAll(ORA_RE)].map((m) => m[1]),
    rc_without_guard: rcPlain,
    rc_with_guard: rcGuard,
  };
};

const checkSqlplusAmpersand = (): Obs => {
  const script = `SET HEADING OFF
SET FEEDBACK OFF
SET VERIFY OFF
SELECT 'value=' || 'R&D' FROM dual;
PROMPT swallowed-line
SELECT 'after=ok' FROM dual;`;
  const [, out] = sqlplus(script, false);
  const kv: Record<string, string> = {};
  let promptRan = false;
  for (const raw of out.split(/\r?\n/)) {
    const t = raw.trim();
    if (t === "swallowed-line") promptRan = true;
    const m = KV_RE.exec(t);
    if (m) kv[m[1]] = m[2];
  }
  return { value: kv.value ?? null, after: kv.after ?? null, prompt_line_ran: promptRan };
};

const checkSqlplusLineLimit = (): Obs => {
  const longLine = `SELECT 'long=' || count(*) FROM dual WHERE 1 IN (${Array(2600).fill("1").join(",")});`;
  const [rc, out] = sqlplus(`${longLine}\nSELECT 'after=ok' FROM dual;`, true);
  const kv: Record<string, string> = {};
  for (const raw of out.split(/\r?\n/)) {
    const m = KV_RE.exec(raw.trim());
    if (m) kv[m[1]] = m[2];
  }
  return {
    line_chars: longLine.length,
    errors: [...out.matchAll(ORA_RE)].map((m) => m[1]),
    long: kv.long ?? null,
    after: kv.after ?? null,
    rc,
  };
};

export const EXPECT: Record<string, [() => Obs, (o: Obs) => boolean]> = {
  "EMPTY-STRING-NULL": [
    checkEmptyStringNull,
    (o) =>
      o.is_null === "Y" &&
      sameArr(o.not_null_error, ["ORA-01400"]) &&
      o.eq_empty === "0" &&
      o.is_null_rows === "1",
  ],
  "CONCAT-NULL": [checkConcatNull, (o) => o.concat === "[a]"],
  "DATE-HAS-TIME": [
    checkDateHasTime,
    (o) => o.equal === "0" && o.range === "1" && o.time === "13:45:00",
  ],
  "NLS-DATE-FORMAT": [
    checkNlsDateFormat,
    (o) => sameArr(o.dmy_error, ["ORA-01861"]) && o.dmy_explicit === "20261004" && o.ymd_value === "20261004",
  ],
  "VARCHAR2-BYTES": [
    checkVarchar2Bytes,
    (o) => sameArr(o.byte_error, ["ORA-12899"]) && o.char_error.length === 0 && o.bytes === "12" && o.rows === "1",
  ],
  "VARCHAR2-4000-CAP": [
    checkVarchar24000Cap,
    (o) =>
      o.max_string_size === "STANDARD" &&
      o.fit_error.length === 0 &&
      o.over_error.includes("ORA-12899") &&
      o.rows === "1" &&
      o.replace_len === "1333",
  ],
  "NUMBER-SCALE": [
    checkNumberScale,
    (o) => o.round_error.length === 0 && o.stored === "123.46" && sameArr(o.over_error, ["ORA-01438"]),
  ],
  "IDENT-UPPERCASE": [
    checkIdentifierUppercase,
    (o) =>
      o.column === "NAME" &&
      sameArr(o.quoted_error, ["ORA-00904"]) &&
      o.plain === "0" &&
      o.plain_error.length === 0,
  ],
  "IDENT-128-BYTES": [
    checkIdentifierBytes,
    (o) =>
      o.ok_ascii.length === 0 &&
      sameArr(o.bad_ascii, ["ORA-00972"]) &&
      o.ok_ko.length === 0 &&
      sameArr(o.bad_ko, ["ORA-00972"]),
  ],
  "LIMIT-UNSUPPORTED": [checkLimitUnsupported, (o) => sameArr(o.error, ["ORA-03047"])],
  "ROWNUM-BEFORE-ORDER": [
    checkRownumBeforeOrder,
    (o) => o.rownum === "3,2,1" && o.fetch_first === "10,9,8",
  ],
  "ROWNUM-GT-EMPTY": [checkRownumGreaterThan, (o) => o.gt1 === "0"],
  "DDL-IMPLICIT-COMMIT": [
    checkDdlImplicitCommit,
    (o) =>
      sameArr(o.semantic_error, ["ORA-00955"]) &&
      o.rows_after_semantic === "1" &&
      sameArr(o.syntax_error, ["ORA-00901"]) &&
      o.rows_after_syntax === "1",
  ],
  "READ-CONSISTENCY": [
    checkReadConsistency,
    (o) => o.other_sees === "0" && o.self_sees === "99" && o.error.length === 0,
  ],
  "SERIALIZABLE-08177": [
    checkSerializable08177,
    (o) => o.before === "0" && o.snapshot === "0" && sameArr(o.error, ["ORA-08177"]),
  ],
  "IN-LIST-LIMIT": [
    checkInListLimit,
    (o) =>
      o.n1001.hit === "1" &&
      o.n1001.error.length === 0 &&
      o.n65535.hit === "1" &&
      o.n65535.error.length === 0 &&
      sameArr(o.n65536.error, ["ORA-01795"]),
  ],
  "BOOLEAN-23AI": [checkBooleanColumn, (o) => o.true_rows === "1" && o.error.length === 0],
  "NO-FROM-23AI": [checkSelectWithoutFrom, (o) => o.no_from === "1" && o.error.length === 0],
  "IDENTITY-ALWAYS": [checkIdentityAlways, (o) => sameArr(o.error, ["ORA-32795"]) && o.ids === "1"],
  "IDENTITY-RESYNC": [
    checkIdentityResync,
    (o) => o.collide_error[0] === "ORA-00001" && o.resync_error.length === 0 && o.ids === "1,2,3",
  ],
  "MERGE-DUP-SOURCE": [
    checkMergeDuplicateSource,
    (o) => sameArr(o.dup_error, ["ORA-30926"]) && o.uniq_error.length === 0 && o.v === "10",
  ],
  "BIND-CURSOR-SHARING": [
    checkBindCursorSharing,
    (o) =>
      o.cursor_sharing === "EXACT" &&
      o.literal_sql_ids === "5" &&
      o.bind_sql_ids === "1" &&
      o.error.length === 0,
  ],
  "SQLPLUS-EXIT-CODE": [
    checkSqlplusErrorExitCode,
    (o) => sameArr(o.error, ["ORA-00942"]) && o.rc_without_guard === 0 && o.rc_with_guard !== 0,
  ],
  "SQLPLUS-AMPERSAND": [
    checkSqlplusAmpersand,
    (o) => o.value !== null && o.value !== "R&D" && !o.prompt_line_ran && o.after === "ok",
  ],
  "SQLPLUS-LINE-LIMIT": [
    checkSqlplusLineLimit,
    (o) =>
      o.line_chars > 4999 &&
      sameArr(o.errors, ["SP2-0027"]) &&
      o.long === null &&
      o.after === "ok" &&
      o.rc === 0,
  ],
};

export function version(): string {
  const [, out] = sqlplus("SELECT 'version=' || version_full FROM product_component_version WHERE ROWNUM = 1;");
  const m = /version=(\S+)/.exec(out);
  return m ? m[1] : "?";
}

export function check(claim: string): [Obs, boolean] {
  const [fn, ok] = EXPECT[claim];
  const obs = fn();
  try {
    return [obs, Boolean(ok(obs))];
  } catch {
    return [obs, false];
  }
}

export function main(): number {
  try {
    console.log(`oracle ${version()}`);
  } catch (e) {
    if (e instanceof OracleUnavailable) {
      console.error(`건너뜀: ${e.message}`);
      return 2;
    }
    throw e;
  }
  let failed = 0;
  for (const claim of Object.keys(EXPECT)) {
    const [obs, ok] = check(claim);
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} ${claim}: ${JSON.stringify(obs)}`);
  }
  console.log(`${Object.keys(EXPECT).length - failed}/${Object.keys(EXPECT).length} 단언 재현`);
  return failed > 0 ? 1 : 0;
}

if (import.meta.main) {
  process.exit(main());
}
