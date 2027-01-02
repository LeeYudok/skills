#!/usr/bin/env bun
/**
 * SKILL.md 의 엔진 공통 설계 단언을 bun:sqlite 로 재현한다.
 *
 *   bun .claude/skills/dok3-db/scripts/verify-db-claims.ts
 *
 * 각 check_* 함수는 관찰값 객체를 돌려줄 뿐 판정하지 않는다. 판정은 EXPECT 한 곳에 있고,
 * 테스트(tests/db-claims.test.ts)도 같은 함수를 불러 같은 관찰값을 검사한다.
 */
import { Database } from "bun:sqlite";

export type Obs = Record<string, any>;

function openDb(): Database {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}

export function checkConstraintCatchesBypass(): Obs {
  const out: Obs = {};
  const ddls: Record<string, string> = {
    no_constraint: "CREATE TABLE acct(id INTEGER PRIMARY KEY, email TEXT, balance INT)",
    with_constraint:
      "CREATE TABLE acct(id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, balance INT NOT NULL CHECK (balance >= 0))",
  };
  for (const [name, ddl] of Object.entries(ddls)) {
    const db = openDb();
    db.exec(ddl);
    db.exec("INSERT INTO acct(email, balance) VALUES ('a@x', 10)");
    const rejected: string[] = [];
    for (const bad of [
      "INSERT INTO acct(email, balance) VALUES (NULL, 1)",
      "INSERT INTO acct(email, balance) VALUES ('a@x', 1)",
      "UPDATE acct SET balance = -100",
    ]) {
      try {
        db.exec(bad);
      } catch {
        rejected.push(bad.split(" ")[0]);
      }
    }
    const badRows = db
      .query(
        "SELECT count(*) AS c FROM acct WHERE email IS NULL OR balance < 0 OR email IN (SELECT email FROM acct GROUP BY email HAVING count(*) > 1)",
      )
      .get() as { c: number };
    out[name] = { rejected: rejected.length, bad_rows: badRows.c };
    db.close();
  }
  return out;
}

export function checkNullComparison(): Obs {
  const db = openDb();
  db.exec("CREATE TABLE p(id INT, phone TEXT)");
  const ins = db.prepare("INSERT INTO p VALUES (?, ?)");
  ins.run(1, null);
  ins.run(2, null);
  ins.run(3, "010");
  const out: Obs = {
    null_eq_null: (db.query("SELECT NULL = NULL AS v").get() as { v: unknown }).v,
    eq_null_rows: (db.query("SELECT count(*) AS c FROM p WHERE phone = NULL").get() as { c: number }).c,
    is_null_rows: (db.query("SELECT count(*) AS c FROM p WHERE phone IS NULL").get() as { c: number }).c,
    neq_rows: (db.query("SELECT count(*) AS c FROM p WHERE phone <> '010'").get() as { c: number }).c,
  };
  db.close();
  return out;
}

export function checkNotInWithNull(): Obs {
  const db = openDb();
  db.exec(`
    CREATE TABLE users(id INT);
    CREATE TABLE banned(user_id INT);
    INSERT INTO users VALUES (1), (2), (3);
    INSERT INTO banned VALUES (1), (NULL);
  `);
  const notIn = (db.query("SELECT id FROM users WHERE id NOT IN (SELECT user_id FROM banned) ORDER BY id").all() as Array<{ id: number }>).map(
    (r) => r.id,
  );
  const notExists = (db.query("SELECT id FROM users u WHERE NOT EXISTS (SELECT 1 FROM banned b WHERE b.user_id = u.id) ORDER BY id").all() as Array<{ id: number }>).map(
    (r) => r.id,
  );
  db.close();
  return { not_in: notIn, not_exists: notExists };
}

export function checkUniqueAllowsNulls(): Obs {
  const db = openDb();
  db.exec("CREATE TABLE u(email TEXT UNIQUE)");
  const ins = db.prepare("INSERT INTO u VALUES (?)");
  ins.run(null);
  ins.run(null);
  ins.run(null);
  let dupError = "";
  try {
    db.exec("INSERT INTO u VALUES ('a'), ('a')");
  } catch (e) {
    dupError = e instanceof Error ? e.message : String(e);
  }
  const nullRows = (db.query("SELECT count(*) AS c FROM u WHERE email IS NULL").get() as { c: number }).c;
  db.close();
  return { null_rows: nullRows, dup_error: dupError };
}

export function checkFkNotAutoIndexed(): Obs {
  const db = openDb();
  db.exec(`
    CREATE TABLE parent(id INTEGER PRIMARY KEY);
    CREATE TABLE child(id INTEGER PRIMARY KEY, parent_id INT REFERENCES parent(id));
  `);
  const plan = () =>
    (db.query("EXPLAIN QUERY PLAN SELECT id FROM child WHERE parent_id = 1").all() as Array<{ detail: string }>)
      .map((r) => r.detail)
      .join(" ");
  const childIndexes = (db.query("PRAGMA index_list('child')").all() as Array<{ name: string }>).map((r) => r.name);
  const planWithout = plan();
  db.exec("CREATE INDEX child_parent ON child(parent_id)");
  const planWith = plan();
  db.close();
  return { child_indexes: childIndexes, plan_without: planWithout, plan_with: planWith };
}

export function checkFunctionOnColumn(): Obs {
  const db = openDb();
  db.exec("CREATE TABLE person(id INTEGER PRIMARY KEY, name TEXT)");
  db.exec("CREATE INDEX person_name ON person(name)");
  const plan = () =>
    (db.query("EXPLAIN QUERY PLAN SELECT id FROM person WHERE lower(name) = 'kim'").all() as Array<{ detail: string }>)
      .map((r) => r.detail)
      .join(" ");
  const plainIndex = plan();
  db.exec("CREATE INDEX person_lower ON person(lower(name))");
  const expressionIndex = plan();
  db.close();
  return { plain_index: plainIndex, expression_index: expressionIndex };
}

function seedOrders(db: Database): void {
  db.exec(`
    CREATE TABLE customer(id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE orders(id INTEGER PRIMARY KEY, customer_id INT, total INT);
  `);
  const insCust = db.prepare("INSERT INTO customer VALUES (?, ?)");
  for (let i = 1; i <= 50; i++) insCust.run(i, `c${i}`);
  const insOrd = db.prepare("INSERT INTO orders(customer_id, total) VALUES (?, ?)");
  for (let i = 0; i < 200; i++) insOrd.run((i % 50) + 1, i);
}

export function checkNPlusOne(): Obs {
  const db = openDb();
  seedOrders(db);
  let count = 0;
  const queryAll = <T>(sql: string, params: Array<string | number | null> = []): T[] => {
    count++;
    return db.query(sql).all(...params) as T[];
  };
  const queryOne = <T>(sql: string, params: Array<string | number | null> = []): T => {
    count++;
    return db.query(sql).get(...params) as T;
  };

  const loop: Record<number, number> = {};
  for (const row of queryAll<{ id: number }>("SELECT id FROM customer ORDER BY id")) {
    loop[row.id] = queryOne<{ c: number }>("SELECT count(*) AS c FROM orders WHERE customer_id = ?", [row.id]).c;
  }
  const loopCount = count;

  count = 0;
  const ids = queryAll<{ id: number }>("SELECT id FROM customer ORDER BY id").map((r) => r.id);
  const marks = ids.map(() => "?").join(",");
  const batched: Record<number, number> = {};
  for (const row of queryAll<{ customer_id: number; c: number }>(
    `SELECT customer_id, count(*) AS c FROM orders WHERE customer_id IN (${marks}) GROUP BY customer_id`,
    ids,
  )) {
    batched[row.customer_id] = row.c;
  }
  const batchedCount = count;
  db.close();
  return {
    customers: ids.length,
    loop_statements: loopCount,
    batched_statements: batchedCount,
    same_result: JSON.stringify(loop) === JSON.stringify(batched),
  };
}

export function checkOffsetPagingDrift(): Obs {
  const db = openDb();
  db.exec("CREATE TABLE post(id INTEGER PRIMARY KEY, title TEXT)");
  const ins = db.prepare("INSERT INTO post VALUES (?, ?)");
  for (let i = 1; i <= 10; i++) ins.run(i, `p${i}`);
  const page = 3;
  const first = (db.query("SELECT id FROM post ORDER BY id DESC LIMIT ?").all(page) as Array<{ id: number }>).map(
    (r) => r.id,
  );
  db.exec("INSERT INTO post VALUES (11, 'new')");
  const offsetNext = (
    db.query("SELECT id FROM post ORDER BY id DESC LIMIT ? OFFSET ?").all(page, page) as Array<{ id: number }>
  ).map((r) => r.id);
  const cursorNext = (
    db.query("SELECT id FROM post WHERE id < ? ORDER BY id DESC LIMIT ?").all(first[first.length - 1], page) as Array<{
      id: number;
    }>
  ).map((r) => r.id);
  db.close();
  const firstSet = new Set(first);
  return {
    first,
    offset_next: offsetNext,
    cursor_next: cursorNext,
    offset_duplicates: offsetNext.filter((id) => firstSet.has(id)).sort((a, b) => a - b),
    cursor_duplicates: cursorNext.filter((id) => firstSet.has(id)).sort((a, b) => a - b),
  };
}

export function checkKeysetTiebreak(): Obs {
  const db = openDb();
  db.exec("CREATE TABLE ev(id INTEGER PRIMARY KEY, at TEXT)");
  const ins = db.prepare("INSERT INTO ev VALUES (?, ?)");
  for (const [id, at] of [
    [1, "09:00"],
    [2, "09:01"],
    [3, "09:01"],
    [4, "09:01"],
    [5, "09:02"],
  ] as const) {
    ins.run(id, at);
  }
  const firstRows = db.query("SELECT id, at FROM ev ORDER BY at, id LIMIT 2").all() as Array<{
    id: number;
    at: string;
  }>;
  const last = firstRows[firstRows.length - 1];
  const byKey = (db.query("SELECT id FROM ev WHERE at > ? ORDER BY at, id LIMIT 3").all(last.at) as Array<{
    id: number;
  }>).map((r) => r.id);
  const byPair = (
    db.query("SELECT id FROM ev WHERE (at, id) > (?, ?) ORDER BY at, id LIMIT 3").all(last.at, last.id) as Array<{
      id: number;
    }>
  ).map((r) => r.id);
  db.close();
  const all = [1, 2, 3, 4, 5];
  const seen = new Set(firstRows.map((r) => r.id));
  const keySet = new Set(byKey);
  const pairSet = new Set(byPair);
  return {
    first: firstRows.map((r) => r.id),
    key_only_next: byKey,
    pair_next: byPair,
    key_only_missing: all.filter((x) => !seen.has(x) && !keySet.has(x)),
    pair_missing: all.filter((x) => !seen.has(x) && !pairSet.has(x)),
  };
}

export function checkTransactionAtomicity(): Obs {
  const out: Obs = {};
  for (const atomic of [false, true]) {
    const db = openDb();
    db.exec("CREATE TABLE acct(id INTEGER PRIMARY KEY, balance INT CHECK (balance >= 0))");
    db.exec("INSERT INTO acct VALUES (1, 100), (2, 100)");
    if (atomic) db.exec("BEGIN");
    try {
      db.exec("UPDATE acct SET balance = balance + 500 WHERE id = 2");
      db.exec("UPDATE acct SET balance = balance - 500 WHERE id = 1");
      if (atomic) db.exec("COMMIT");
    } catch {
      if (atomic) db.exec("ROLLBACK");
    }
    const balances = (db.query("SELECT balance FROM acct ORDER BY id").all() as Array<{ balance: number }>).map(
      (r) => r.balance,
    );
    const total = (db.query("SELECT sum(balance) AS s FROM acct").get() as { s: number }).s;
    out[atomic ? "transaction" : "autocommit"] = { balances, total };
    db.close();
  }
  return out;
}

export function checkStringConcatInjection(): Obs {
  const db = openDb();
  db.exec("CREATE TABLE member(name TEXT)");
  const ins = db.prepare("INSERT INTO member VALUES (?)");
  for (const n of ["kim", "lee", "O'Brien"]) ins.run(n);
  const attack = "x' OR '1'='1";
  const concatRows = db.query(`SELECT name FROM member WHERE name = '${attack}'`).all().length;
  const boundRows = db.query("SELECT name FROM member WHERE name = ?").all(attack).length;
  let concatQuoteError = "";
  try {
    db.query("SELECT name FROM member WHERE name = 'O'Brien'").all();
  } catch (e) {
    concatQuoteError = e instanceof Error ? e.message : String(e);
  }
  const boundQuote = (db.query("SELECT name FROM member WHERE name = ?").all("O'Brien") as Array<{ name: string }>).map(
    (r) => r.name,
  );
  db.close();
  return {
    concat_rows: concatRows,
    bound_rows: boundRows,
    concat_quote_error: concatQuoteError,
    bound_quote: boundQuote,
  };
}

export function checkPlaceholderNotForIdentifier(): Obs {
  const db = openDb();
  db.exec("CREATE TABLE member(name TEXT)");
  let error = "";
  try {
    db.query("SELECT * FROM ?").all("member");
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  db.close();
  return { error };
}

export function checkSoftDeleteUnique(): Obs {
  const out: Obs = {};
  const indexes: Record<string, string> = {
    plain_unique: "CREATE UNIQUE INDEX u_email ON u(email)",
    partial_unique: "CREATE UNIQUE INDEX u_email ON u(email) WHERE deleted_at IS NULL",
  };
  for (const [name, idx] of Object.entries(indexes)) {
    const db = openDb();
    db.exec("CREATE TABLE u(id INTEGER PRIMARY KEY, email TEXT NOT NULL, deleted_at TEXT)");
    db.exec(idx);
    db.exec("INSERT INTO u(email, deleted_at) VALUES ('a@x', '2026-01-01')");
    const result: Record<string, string> = {};
    for (const label of ["rejoin", "active_duplicate"]) {
      try {
        db.exec("INSERT INTO u(email) VALUES ('a@x')");
        result[label] = "ok";
      } catch {
        result[label] = "rejected";
      }
    }
    out[name] = result;
    db.close();
  }
  return out;
}

export const EXPECT: Record<string, [() => Obs, (o: Obs) => boolean]> = {
  "CONSTRAINT-IN-DB": [
    checkConstraintCatchesBypass,
    (o) =>
      o.no_constraint.rejected === 0 &&
      o.no_constraint.bad_rows === 3 &&
      o.with_constraint.rejected === 3 &&
      o.with_constraint.bad_rows === 0,
  ],
  "NULL-COMPARISON": [
    checkNullComparison,
    (o) => o.null_eq_null === null && o.eq_null_rows === 0 && o.is_null_rows === 2 && o.neq_rows === 0,
  ],
  "NOT-IN-NULL": [
    checkNotInWithNull,
    (o) => o.not_in.length === 0 && JSON.stringify(o.not_exists) === JSON.stringify([2, 3]),
  ],
  "UNIQUE-NULLS": [
    checkUniqueAllowsNulls,
    (o) => o.null_rows === 3 && String(o.dup_error).includes("UNIQUE"),
  ],
  "FK-NOT-INDEXED": [
    checkFkNotAutoIndexed,
    (o) =>
      o.child_indexes.length === 0 &&
      String(o.plan_without).startsWith("SCAN") &&
      String(o.plan_with).includes("child_parent"),
  ],
  "FUNCTION-ON-COLUMN": [
    checkFunctionOnColumn,
    (o) => String(o.plain_index).startsWith("SCAN") && String(o.expression_index).includes("person_lower"),
  ],
  "N-PLUS-ONE": [
    checkNPlusOne,
    (o) => o.loop_statements === o.customers + 1 && o.batched_statements === 2 && Boolean(o.same_result),
  ],
  "OFFSET-DRIFT": [
    checkOffsetPagingDrift,
    (o) => o.offset_duplicates.length > 0 && o.cursor_duplicates.length === 0,
  ],
  "KEYSET-TIEBREAK": [
    checkKeysetTiebreak,
    (o) => o.key_only_missing.length > 0 && o.pair_missing.length === 0,
  ],
  "TX-ATOMICITY": [
    checkTransactionAtomicity,
    (o) => o.autocommit.total === 700 && JSON.stringify(o.transaction.balances) === JSON.stringify([100, 100]),
  ],
  "CONCAT-INJECTION": [
    checkStringConcatInjection,
    (o) =>
      o.concat_rows === 3 &&
      o.bound_rows === 0 &&
      String(o.concat_quote_error).includes("syntax error") &&
      JSON.stringify(o.bound_quote) === JSON.stringify(["O'Brien"]),
  ],
  "PLACEHOLDER-NOT-IDENTIFIER": [
    checkPlaceholderNotForIdentifier,
    (o) => String(o.error).includes("syntax error"),
  ],
  "SOFT-DELETE-UNIQUE": [
    checkSoftDeleteUnique,
    (o) =>
      o.plain_unique.rejoin === "rejected" &&
      o.partial_unique.rejoin === "ok" &&
      o.partial_unique.active_duplicate === "rejected",
  ],
};

export function run(claim: string): [Obs, boolean] {
  const [fn, ok] = EXPECT[claim];
  const obs = fn();
  return [obs, Boolean(ok(obs))];
}

export function main(quiet = false): number {
  const db = openDb();
  const ver = (db.query("SELECT sqlite_version() AS v").get() as { v: string }).v;
  db.close();
  if (!quiet) console.log(`sqlite ${ver} · bun ${Bun.version}`);
  let failed = 0;
  for (const claim of Object.keys(EXPECT)) {
    const [obs, ok] = run(claim);
    if (!ok) failed++;
    if (!quiet) console.log(`${ok ? "ok  " : "FAIL"} ${claim}: ${JSON.stringify(obs)}`);
  }
  if (!quiet) console.log(`${Object.keys(EXPECT).length - failed}/${Object.keys(EXPECT).length} 단언 재현`);
  return failed > 0 ? 1 : 0;
}

if (import.meta.main) {
  process.exit(main());
}
