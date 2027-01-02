#!/usr/bin/env bun
/**
 * SKILL.md 의 PostgreSQL 단언을 일회용 실제 서버에서 재현한다.
 *
 *   YD_PG_PSQL='podman exec -i ydpg-verify psql -U postgres' \
 *     bun .claude/skills/dok3-pg/scripts/verify-pg-claims.ts
 */
import { spawnSync } from "node:child_process";

export const ENV = "YD_PG_PSQL";
const HEADER = "\\set QUIET on\n\\set VERBOSITY verbose\n\\pset tuples_only on\n\\pset format unaligned\n";
const SQLSTATE = /(?:ERROR|FATAL):\s+([0-9A-Z]{5}):/g;

export type Obs = Record<string, any>;

/** Shell-like tokenizer (subset of shlex.split) for YD_PG_PSQL. */
export function splitCommand(raw: string): string[] {
  const args: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let inTok = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < raw.length) {
        cur += raw[++i];
      } else {
        cur += ch;
      }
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
  const raw = (process.env[ENV] ?? "").trim();
  if (!raw) {
    throw new Error(`${ENV} 가 비어 있다 — psql 명령 앞부분을 넣는다`);
  }
  return splitCommand(raw);
}

function prelude(schema: string): string {
  return `${HEADER}\\set ON_ERROR_STOP off\nSET search_path TO ${schema};\n`;
}

export function runSql(schema: string, sql: string, timeout = 60_000): [string[], string] {
  const cmd = command();
  const r = spawnSync(cmd[0], cmd.slice(1), {
    input: prelude(schema) + sql,
    encoding: "utf8",
    timeout,
  });
  const lines = (r.stdout ?? "")
    .split(/\r?\n/)
    .filter((ln) => ln.trim().length > 0);
  return [lines, r.stderr ?? ""];
}

export function sqlstates(stderr: string): string[] {
  return [...stderr.matchAll(SQLSTATE)].map((m) => m[1]);
}

class Session {
  private proc: ReturnType<typeof Bun.spawn>;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private stderrPromise: Promise<string>;
  private decoder = new TextDecoder();
  private buf = "";
  private n = 0;

  private constructor(proc: ReturnType<typeof Bun.spawn>) {
    this.proc = proc;
    this.reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    this.stderrPromise = new Response(proc.stderr as ReadableStream<Uint8Array>).text();
  }

  static async open(schema: string): Promise<Session> {
    const cmd = command();
    const proc = Bun.spawn(cmd, {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const sess = new Session(proc);
    sess.send(prelude(schema));
    await sess.sync();
    return sess;
  }

  send(sql: string): void {
    const data = sql.endsWith("\n") ? sql : `${sql}\n`;
    const stdin = this.proc.stdin as { write: (d: string | Uint8Array) => number | Promise<number>; flush?: () => void };
    stdin.write(data);
    stdin.flush?.();
  }

  async sync(): Promise<string[]> {
    this.n += 1;
    const mark = `SYNC-${this.n}`;
    this.send(`SELECT '${mark}';`);
    const lines: string[] = [];
    while (true) {
      const nl = this.buf.indexOf("\n");
      if (nl >= 0) {
        const line = this.buf.slice(0, nl).replace(/\r$/, "").trim();
        this.buf = this.buf.slice(nl + 1);
        if (line === mark) return lines;
        if (line) lines.push(line);
        continue;
      }
      const { value, done } = await this.reader.read();
      if (done) {
        const tail = this.buf.trim();
        if (tail === mark) return lines;
        throw new Error("psql 세션이 표식 전에 끝났다");
      }
      this.buf += this.decoder.decode(value, { stream: true });
    }
  }

  async query(sql: string): Promise<string[]> {
    this.send(sql);
    return this.sync();
  }

  async close(): Promise<[string[], string]> {
    this.send("\\q\n");
    const stdin = this.proc.stdin as { end: () => void };
    stdin.end();
    const extra: string[] = [];
    while (true) {
      const { value, done } = await this.reader.read();
      if (done) break;
      this.buf += this.decoder.decode(value, { stream: true });
    }
    for (const ln of this.buf.split(/\r?\n/)) {
      if (ln.trim()) extra.push(ln.trim());
    }
    await this.proc.exited;
    const err = await this.stderrPromise;
    return [extra, err];
  }
}

function fresh(schema: string): void {
  runSql("public", `DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema};`);
}

function drop(schema: string): void {
  runSql("public", `DROP SCHEMA IF EXISTS ${schema} CASCADE;`);
}

export function serverVersion(): string {
  const [out, err] = runSql("public", "SHOW server_version;");
  return out[0] ?? `(접속 실패) ${err.trim()}`;
}

const plan = (sql: string) => `EXPLAIN (COSTS OFF) ${sql};`;

const NAMES = `
    CREATE TABLE person(id int PRIMARY KEY, name text COLLATE "en_US.utf8", status text);
    INSERT INTO person SELECT g, 'Name' || g,
           CASE WHEN g % 100 = 0 THEN 'pending' ELSE 'done' END
      FROM generate_series(1, 20000) g;
`;

const W = `
    CREATE TABLE w(id int PRIMARY KEY, n int, label varchar(10));
    INSERT INTO w SELECT g, g, 'x' FROM generate_series(1, 1000) g;
`;

function rewrites(s: string, setup: string, alters: Record<string, string>): Obs {
  let sql = setup;
  for (const [name, alter] of Object.entries(alters)) {
    sql += `SELECT '${name}', pg_relation_filenode('w');\n${alter}\nSELECT '${name}', pg_relation_filenode('w');\n`;
  }
  const [out, err] = runSql(s, sql);
  const seen = new Map<string, string[]>();
  for (const line of out) {
    const [name, node] = line.split("|");
    const list = seen.get(name) ?? [];
    list.push(node);
    seen.set(name, list);
  }
  const result: Obs = {};
  for (const [name, nodes] of seen.entries()) {
    result[name] = nodes.length === 2 ? nodes[0] !== nodes[1] : null;
  }
  result.errors = sqlstates(err);
  return result;
}

const checkFkNotIndexed = async (s: string): Promise<Obs> => {
  const [out] = runSql(
    s,
    `
      CREATE TABLE parent(id bigint PRIMARY KEY, code text UNIQUE);
      CREATE TABLE child(id bigint PRIMARY KEY, parent_id bigint REFERENCES parent(id));
      SELECT tablename || ':' || indexdef FROM pg_indexes
       WHERE schemaname = current_schema() ORDER BY 1;
    `,
  );
  return { indexes: out, child_fk_indexed: out.some((i) => i.includes("child") && i.includes("parent_id")) };
};

const checkSeqScanSmallTable = async (s: string): Promise<Obs> => {
  const [out] = runSql(
    s,
    `
      CREATE TABLE tiny(id int PRIMARY KEY, v text);
      INSERT INTO tiny SELECT g, 'v' || g FROM generate_series(1, 20) g;
      ANALYZE tiny;
    ` + plan("SELECT v FROM tiny WHERE id > 3"),
  );
  return { plan: out.join(" / ") };
};

const checkLowerNeedsExpressionIndex = async (s: string): Promise<Obs> => {
  const [out] = runSql(
    s,
    NAMES +
      `
        CREATE INDEX person_name ON person(name);
        ANALYZE person;
      ` +
      plan("SELECT id FROM person WHERE lower(name) = 'name42'") +
      `
        SELECT '--';
        CREATE INDEX person_lower_name ON person(lower(name));
        ANALYZE person;
      ` +
      plan("SELECT id FROM person WHERE lower(name) = 'name42'"),
  );
  const cut = out.indexOf("--");
  return { plain_index: out.slice(0, cut).join(" / "), expression_index: out.slice(cut + 1).join(" / ") };
};

const checkLikePrefixNeedsPatternOps = async (s: string): Promise<Obs> => {
  const [out] = runSql(
    s,
    NAMES +
      `
        CREATE INDEX person_name ON person(name);
        ANALYZE person;
      ` +
      plan("SELECT id FROM person WHERE name LIKE 'Name42%'") +
      `
        SELECT '--';
        CREATE INDEX person_name_pattern ON person(name text_pattern_ops);
        ANALYZE person;
      ` +
      plan("SELECT id FROM person WHERE name LIKE 'Name42%'"),
  );
  const cut = out.indexOf("--");
  return { plain_index: out.slice(0, cut).join(" / "), pattern_ops: out.slice(cut + 1).join(" / ") };
};

const checkPartialIndex = async (s: string): Promise<Obs> => {
  const [out] = runSql(
    s,
    NAMES +
      `
        CREATE INDEX person_pending ON person(id) WHERE status = 'pending';
        ANALYZE person;
      ` +
      plan("SELECT id FROM person WHERE status = 'pending' AND id < 5000") +
      `
        SELECT '--';
      ` +
      plan("SELECT id FROM person WHERE status = 'done' AND id < 50"),
  );
  const cut = out.indexOf("--");
  return { pending: out.slice(0, cut).join(" / "), done: out.slice(cut + 1).join(" / ") };
};

const checkTimestampDropsOffset = async (s: string): Promise<Obs> => {
  const [out] = runSql(
    s,
    `
      SET TIME ZONE 'Asia/Seoul';
      CREATE TABLE ev(naive timestamp, aware timestamptz);
      INSERT INTO ev VALUES ('2026-01-01 09:00:00+09', '2026-01-01 09:00:00+09');
      SET TIME ZONE 'UTC';
      SELECT naive::text, aware::text,
             extract(epoch FROM naive)::bigint - extract(epoch FROM aware)::bigint FROM ev;
    `,
  );
  const [naive, aware, gap] = out[0].split("|");
  return { naive, aware, gap_seconds: Number(gap) };
};

const checkFloatVsNumeric = async (s: string): Promise<Obs> => {
  const [out] = runSql(
    s,
    `
      SELECT (0.1::float8 + 0.2::float8 = 0.3::float8)::text,
             (0.1::numeric + 0.2::numeric = 0.3::numeric)::text,
             (SELECT sum(0.1::float8) FROM generate_series(1, 10))::text,
             (SELECT sum(0.1::numeric) FROM generate_series(1, 10))::text;
    `,
  );
  const [fEq, nEq, fSum, nSum] = out[0].split("|");
  return { float_equal: fEq, numeric_equal: nEq, float_sum_10: fSum, numeric_sum_10: nSum };
};

const checkAddColumnRewrites = async (s: string): Promise<Obs> =>
  rewrites(s, W, {
    nullable: "ALTER TABLE w ADD COLUMN a text;",
    const_default: "ALTER TABLE w ADD COLUMN b int NOT NULL DEFAULT 0;",
    volatile_default: "ALTER TABLE w ADD COLUMN c timestamptz DEFAULT clock_timestamp();",
  });

const checkAlterTypeRewrites = async (s: string): Promise<Obs> =>
  rewrites(s, W, {
    int_to_bigint: "ALTER TABLE w ALTER COLUMN n TYPE bigint;",
    varchar_widen: "ALTER TABLE w ALTER COLUMN label TYPE varchar(20);",
    varchar_to_text: "ALTER TABLE w ALTER COLUMN label TYPE text;",
  });

const checkSetNotNull = async (s: string): Promise<Obs> => {
  const r = rewrites(s, W, { set_not_null: "ALTER TABLE w ALTER COLUMN n SET NOT NULL;" });
  const [out, err] = runSql(
    s,
    `
      BEGIN;
      ALTER TABLE w ALTER COLUMN n DROP NOT NULL;
      ALTER TABLE w ALTER COLUMN n SET NOT NULL;
      SELECT mode FROM pg_locks WHERE relation = 'w'::regclass AND pid = pg_backend_pid()
       ORDER BY mode;
      ROLLBACK;
      ALTER TABLE w ALTER COLUMN n DROP NOT NULL;
      ALTER TABLE w ADD CONSTRAINT w_n_nn CHECK (n IS NOT NULL) NOT VALID;
      ALTER TABLE w VALIDATE CONSTRAINT w_n_nn;
      SET client_min_messages = debug1;
      ALTER TABLE w ALTER COLUMN n SET NOT NULL;
    `,
  );
  return { rewrites: r.set_not_null, locks: out, skipped_scan: err.includes("sufficient to prove") };
};

const checkNotValidConstraint = async (s: string): Promise<Obs> => {
  const [, err] = runSql(
    s,
    `
      CREATE TABLE acct(id int PRIMARY KEY, balance int);
      INSERT INTO acct VALUES (1, -5);
      ALTER TABLE acct ADD CONSTRAINT bal_ok CHECK (balance >= 0) NOT VALID;
      INSERT INTO acct VALUES (2, -1);
      ALTER TABLE acct VALIDATE CONSTRAINT bal_ok;
    `,
  );
  const [out, err2] = runSql(
    s,
    `
      SELECT count(*) FROM acct;
      DELETE FROM acct WHERE balance < 0;
      BEGIN;
      ALTER TABLE acct VALIDATE CONSTRAINT bal_ok;
      SELECT mode FROM pg_locks WHERE relation = 'acct'::regclass AND pid = pg_backend_pid();
      COMMIT;
      SELECT convalidated::text FROM pg_constraint WHERE conname = 'bal_ok';
    `,
  );
  return {
    errors: sqlstates(err),
    rows_kept: Number(out[0]),
    validate_lock: out.slice(1, -1),
    validated_after_cleanup: out[out.length - 1],
    cleanup_errors: sqlstates(err2),
  };
};

const checkCicInTransaction = async (s: string): Promise<Obs> => {
  const [, err] = runSql(
    s,
    `
      CREATE TABLE t(id int);
      BEGIN;
      CREATE INDEX CONCURRENTLY t_id ON t(id);
      ROLLBACK;
    `,
  );
  const [out, err2] = runSql(
    s,
    "CREATE INDEX CONCURRENTLY t_id ON t(id); SELECT count(*) FROM pg_indexes WHERE indexname = 't_id';",
  );
  return { in_tx_errors: sqlstates(err), outside_errors: sqlstates(err2), index_count: out[0] };
};

const checkCreateIndexBlocksWrites = async (s: string): Promise<Obs> => {
  runSql(s, "CREATE TABLE t(id int); INSERT INTO t SELECT generate_series(1, 1000);");
  const a = await Session.open(s);
  await a.query("BEGIN; CREATE INDEX t_id ON t(id);");
  const locks = await a.query(
    "SELECT mode FROM pg_locks WHERE relation = 't'::regclass AND pid = pg_backend_pid() ORDER BY mode;",
  );
  const [, err] = runSql(s, "SET lock_timeout = '300ms'; INSERT INTO t VALUES (0); SELECT 1;");
  await a.query("ROLLBACK;");
  await a.close();
  return { locks, writer_errors: sqlstates(err) };
};

const checkExplainAnalyzeExecutes = async (s: string): Promise<Obs> => {
  const [out] = runSql(
    s,
    `
      CREATE TABLE t(id int);
      INSERT INTO t SELECT generate_series(1, 10);
      EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF) DELETE FROM t WHERE id <= 4;
      SELECT 'after_plain=' || count(*) FROM t;
      BEGIN;
      EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF) DELETE FROM t;
      ROLLBACK;
      SELECT 'after_rollback=' || count(*) FROM t;
    `,
  );
  const vals: Record<string, string> = {};
  for (const line of out) {
    if (line.startsWith("after") && line.includes("=")) {
      const [k, v] = line.split("=", 2);
      vals[k] = v;
    }
  }
  return { after_plain: Number(vals.after_plain), after_rollback: Number(vals.after_rollback) };
};

const checkSerializationFailure = async (s: string): Promise<Obs> => {
  runSql(s, "CREATE TABLE duty(doctor text, on_call bool); INSERT INTO duty VALUES ('a', true), ('b', true);");
  const a = await Session.open(s);
  const b = await Session.open(s);
  for (const x of [a, b]) {
    await x.query("BEGIN ISOLATION LEVEL SERIALIZABLE; SELECT count(*) FROM duty WHERE on_call;");
  }
  await a.query("UPDATE duty SET on_call = false WHERE doctor = 'a';");
  await b.query("UPDATE duty SET on_call = false WHERE doctor = 'b';");
  await a.query("COMMIT;");
  await b.query("COMMIT;");
  const [, errA] = await a.close();
  const [, errB] = await b.close();
  const [out] = runSql(s, "SELECT count(*) FROM duty WHERE on_call;");
  return { a_errors: sqlstates(errA), b_errors: sqlstates(errB), on_call_after: Number(out[0]) };
};

const checkReadCommittedNoError = async (s: string): Promise<Obs> => {
  runSql(s, "CREATE TABLE duty(doctor text, on_call bool); INSERT INTO duty VALUES ('a', true), ('b', true);");
  const a = await Session.open(s);
  const b = await Session.open(s);
  for (const x of [a, b]) {
    await x.query("BEGIN; SELECT count(*) FROM duty WHERE on_call;");
  }
  await a.query("UPDATE duty SET on_call = false WHERE doctor = 'a';");
  await b.query("UPDATE duty SET on_call = false WHERE doctor = 'b';");
  await a.query("COMMIT;");
  await b.query("COMMIT;");
  const [, errA] = await a.close();
  const [, errB] = await b.close();
  const [out] = runSql(s, "SELECT count(*) FROM duty WHERE on_call;");
  return { errors: [...sqlstates(errA), ...sqlstates(errB)], on_call_after: Number(out[0]) };
};

function vacuumRemoved(s: string): [number, number] {
  const [, err] = runSql(s, "VACUUM (VERBOSE) v;");
  const m = /tuples: (\d+) removed, \d+ remain, (\d+) are dead but not yet removable/.exec(err);
  if (!m) {
    throw new Error(`VACUUM VERBOSE 출력에서 튜플 줄을 못 찾았다: ${err.slice(-400)}`);
  }
  return [Number(m[1]), Number(m[2])];
}

async function vacuumWithHolder(s: string, holderSql: string): Promise<Obs> {
  runSql(s, "CREATE TABLE v(id int) WITH (autovacuum_enabled = false); INSERT INTO v SELECT generate_series(1, 1000);");
  const h = await Session.open(s);
  await h.query(holderSql);
  runSql(s, "DELETE FROM v WHERE id <= 500;");
  const held = vacuumRemoved(s);
  await h.query("COMMIT;");
  await h.close();
  const released = vacuumRemoved(s);
  return {
    while_open: { removed: held[0], not_removable: held[1] },
    after_commit: { removed: released[0], not_removable: released[1] },
  };
}

const checkLongTxBlocksVacuum = async (s: string): Promise<Obs> => {
  const xid = await vacuumWithHolder(s, "BEGIN; SELECT pg_current_xact_id() IS NOT NULL;");
  runSql(s, "DROP TABLE v;");
  const rr = await vacuumWithHolder(s, "BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT count(*) FROM v;");
  return { xid_holder: xid, repeatable_read_holder: rr };
};

const checkIdleReadCommittedVacuum = async (s: string): Promise<Obs> =>
  vacuumWithHolder(s, "BEGIN; SELECT count(*) FROM v;");

async function waitForLockWait(s: string, queryPrefix: string, limitMs = 10_000): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) {
    const [out] = runSql(
      s,
      `SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '${queryPrefix}%';`,
    );
    if (out.length > 0 && out[0] !== "0") return;
    await Bun.sleep(100);
  }
  throw new Error(`'${queryPrefix}' 가 ${limitMs / 1000}초 안에 잠금 대기에 들어가지 않았다`);
}

const checkLockQueue = async (s: string): Promise<Obs> => {
  runSql(s, "CREATE TABLE q(id int); INSERT INTO q VALUES (1);");
  const idle = await Session.open(s);
  await idle.query("BEGIN; SELECT count(*) FROM q;");
  const alter = await Session.open(s);
  alter.send("ALTER TABLE q ADD COLUMN x int;");
  await waitForLockWait(s, "ALTER TABLE q ADD COLUMN x");
  const [, errBlocked] = runSql(s, "SET statement_timeout = '500ms'; SELECT count(*) FROM q;");
  await idle.query("ROLLBACK;");
  await alter.sync();
  await alter.close();
  await idle.query("BEGIN; SELECT count(*) FROM q;");
  const [, errAlter] = runSql(s, "SET lock_timeout = '300ms'; ALTER TABLE q ADD COLUMN y int;");
  const [out, errReader] = runSql(s, "SET statement_timeout = '500ms'; SELECT count(*) FROM q;");
  await idle.query("ROLLBACK;");
  await idle.close();
  return {
    reader_behind_queued_alter: sqlstates(errBlocked),
    alter_with_lock_timeout: sqlstates(errAlter),
    reader_after_timeout: sqlstates(errReader),
    reader_rows: out,
  };
};

const checkUniqueNulls = async (s: string): Promise<Obs> => {
  const [, err] = runSql(
    s,
    `
      CREATE TABLE d(email text UNIQUE);
      INSERT INTO d VALUES (NULL), (NULL);
      CREATE TABLE nd(email text UNIQUE NULLS NOT DISTINCT);
      INSERT INTO nd VALUES (NULL);
      INSERT INTO nd VALUES (NULL);
    `,
  );
  const [out] = runSql(s, "SELECT count(*) FROM d; SELECT count(*) FROM nd;");
  return { default_rows: Number(out[0]), nulls_not_distinct_rows: Number(out[1]), errors: sqlstates(err) };
};

export const EXPECT: Record<string, [(s: string) => Promise<Obs>, (o: Obs) => boolean]> = {
  "FK-NOT-INDEXED": [checkFkNotIndexed, (o) => !o.child_fk_indexed && o.indexes.length === 3],
  "SEQSCAN-SMALL-TABLE": [checkSeqScanSmallTable, (o) => String(o.plan).startsWith("Seq Scan")],
  "LOWER-EXPRESSION-INDEX": [
    checkLowerNeedsExpressionIndex,
    (o) => !String(o.plain_index).includes("person_name") && String(o.expression_index).includes("person_lower_name"),
  ],
  "LIKE-PATTERN-OPS": [
    checkLikePrefixNeedsPatternOps,
    (o) => String(o.plain_index).startsWith("Seq Scan") && String(o.pattern_ops).includes("person_name_pattern"),
  ],
  "PARTIAL-INDEX": [
    checkPartialIndex,
    (o) => String(o.pending).includes("person_pending") && !String(o.done).includes("person_pending"),
  ],
  "TIMESTAMP-DROPS-OFFSET": [
    checkTimestampDropsOffset,
    (o) => o.naive === "2026-01-01 09:00:00" && o.aware === "2026-01-01 00:00:00+00" && o.gap_seconds === 32400,
  ],
  "FLOAT-MONEY": [
    checkFloatVsNumeric,
    (o) =>
      o.float_equal === "false" &&
      o.numeric_equal === "true" &&
      o.float_sum_10 !== "1" &&
      o.numeric_sum_10 === "1.0",
  ],
  "ADD-COLUMN-NO-REWRITE": [
    checkAddColumnRewrites,
    (o) => o.nullable === false && o.const_default === false && o.errors.length === 0,
  ],
  "VOLATILE-DEFAULT-REWRITES": [checkAddColumnRewrites, (o) => o.volatile_default === true],
  "ALTER-TYPE-REWRITES": [checkAlterTypeRewrites, (o) => o.int_to_bigint === true],
  "VARCHAR-WIDEN-NO-REWRITE": [
    checkAlterTypeRewrites,
    (o) => o.varchar_widen === false && o.varchar_to_text === false && o.errors.length === 0,
  ],
  "SET-NOT-NULL-SCAN": [
    checkSetNotNull,
    (o) => o.rewrites === false && o.locks.includes("AccessExclusiveLock") && Boolean(o.skipped_scan),
  ],
  "NOT-VALID-CONSTRAINT": [
    checkNotValidConstraint,
    (o) =>
      JSON.stringify(o.errors) === JSON.stringify(["23514", "23514"]) &&
      o.rows_kept === 1 &&
      JSON.stringify(o.validate_lock) === JSON.stringify(["ShareUpdateExclusiveLock"]) &&
      o.validated_after_cleanup === "true" &&
      o.cleanup_errors.length === 0,
  ],
  "CIC-IN-TRANSACTION": [
    checkCicInTransaction,
    (o) =>
      JSON.stringify(o.in_tx_errors) === JSON.stringify(["25001"]) &&
      o.outside_errors.length === 0 &&
      o.index_count === "1",
  ],
  "CREATE-INDEX-BLOCKS-WRITES": [
    checkCreateIndexBlocksWrites,
    (o) => o.locks.includes("ShareLock") && JSON.stringify(o.writer_errors) === JSON.stringify(["55P03"]),
  ],
  "EXPLAIN-ANALYZE-EXECUTES": [
    checkExplainAnalyzeExecutes,
    (o) => o.after_plain === 6 && o.after_rollback === 6,
  ],
  "SERIALIZATION-RETRY": [
    checkSerializationFailure,
    (o) =>
      o.a_errors.length === 0 &&
      JSON.stringify(o.b_errors) === JSON.stringify(["40001"]) &&
      o.on_call_after === 1,
  ],
  "READ-COMMITTED-WRITE-SKEW": [
    checkReadCommittedNoError,
    (o) => o.errors.length === 0 && o.on_call_after === 0,
  ],
  "LONG-TX-BLOCKS-VACUUM": [
    checkLongTxBlocksVacuum,
    (o) =>
      Object.values(o).every(
        (h: any) => h.while_open.not_removable === 500 && h.after_commit.removed === 500,
      ),
  ],
  "IDLE-RC-NO-VACUUM-BLOCK": [
    checkIdleReadCommittedVacuum,
    (o) => o.while_open.removed === 500,
  ],
  "LOCK-QUEUE": [
    checkLockQueue,
    (o) =>
      JSON.stringify(o.reader_behind_queued_alter) === JSON.stringify(["57014"]) &&
      JSON.stringify(o.alter_with_lock_timeout) === JSON.stringify(["55P03"]) &&
      o.reader_after_timeout.length === 0 &&
      JSON.stringify(o.reader_rows) === JSON.stringify(["1"]),
  ],
  "UNIQUE-NULLS": [
    checkUniqueNulls,
    (o) =>
      o.default_rows === 2 &&
      o.nulls_not_distinct_rows === 1 &&
      JSON.stringify(o.errors) === JSON.stringify(["23505"]),
  ],
};

export async function run(claim: string): Promise<[Obs, boolean]> {
  const [fn, ok] = EXPECT[claim];
  const schema = `yd_${claim.toLowerCase().replaceAll("-", "_")}`;
  fresh(schema);
  try {
    const obs = await fn(schema);
    return [obs, Boolean(ok(obs))];
  } finally {
    drop(schema);
  }
}

export async function main(quiet = false): Promise<number> {
  if (!quiet) console.log(`postgres ${serverVersion()} · bun ${Bun.version}`);
  let failed = 0;
  for (const claim of Object.keys(EXPECT)) {
    const [obs, ok] = await run(claim);
    if (!ok) failed++;
    if (!quiet) console.log(`${ok ? "ok  " : "FAIL"} ${claim}: ${JSON.stringify(obs)}`);
  }
  if (!quiet) console.log(`${Object.keys(EXPECT).length - failed}/${Object.keys(EXPECT).length} 단언 재현`);
  return failed > 0 ? 1 : 0;
}

if (import.meta.main) {
  process.exit(await main());
}
