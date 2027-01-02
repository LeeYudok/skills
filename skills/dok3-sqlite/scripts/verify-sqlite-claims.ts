#!/usr/bin/env bun
/**
 * SKILL.md 의 SQLite 단언을 bun:sqlite 로 재현한다 (이슈 #201).
 *
 *   bun .claude/skills/dok3-sqlite/scripts/verify-sqlite-claims.ts
 *
 * 각 check_* 함수는 관찰값 객체를 돌려줄 뿐 판정하지 않는다. 판정은 EXPECT 한 곳에 있고,
 * 테스트(tests/sqlite-claims.test.ts)도 같은 함수를 불러 같은 관찰값을 검사한다.
 */
import { constants, Database } from "bun:sqlite";

const OPEN_RO_URI = constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI;
const OPEN_RW_URI = constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_CREATE | constants.SQLITE_OPEN_URI;
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type Obs = Record<string, any>;
const SIDECARS = ["-wal", "-shm", "-journal"] as const;

function sha(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function sidecars(path: string): string[] {
  return SIDECARS.filter((s) => existsSync(path + s));
}

function unlinkSidecars(path: string): void {
  for (const s of SIDECARS) {
    if (existsSync(path + s)) {
      try {
        unlinkSync(path + s);
      } catch {
        // ignore
      }
    }
  }
}

function roUri(path: string): string {
  return `file:${encodeURIComponent(path).replace(/%2F/g, "/")}?mode=ro`;
}

function makeDb(path: string, wal = false): void {
  const db = new Database(path);
  if (wal) db.exec("PRAGMA journal_mode=WAL");
  db.exec("CREATE TABLE t(x); INSERT INTO t VALUES (1), (2), (3);");
  if (wal) db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  unlinkSidecars(path);
}

export function checkRoRejectsWrite(d: string): Obs {
  const dbPath = join(d, "app.db");
  makeDb(dbPath);
  const db = new Database(roUri(dbPath), OPEN_RO_URI);
  let writeError = "";
  try {
    db.exec("DELETE FROM t");
  } catch (e) {
    writeError = e instanceof Error ? e.message : String(e);
  }
  const rows = (db.query("SELECT count(*) AS c FROM t").get() as { c: number }).c;
  db.close();
  return { write_error: writeError, rows_after: rows };
}

export function checkRoLeavesOriginal(d: string): Obs {
  const dbPath = join(d, "app.db");
  makeDb(dbPath);
  const before = sha(dbPath);
  const db = new Database(roUri(dbPath), OPEN_RO_URI);
  db.query("SELECT * FROM t WHERE x > ?").all(1);
  db.query("SELECT count(*) AS c FROM t").get();
  db.close();
  return { hash_same: sha(dbPath) === before, sidecars: sidecars(dbPath) };
}

export function checkRoWalWithoutShm(d: string): Obs {
  const dbPath = join(d, "app.db");
  makeDb(dbPath, true);
  const before = sha(dbPath);
  let openError = "";
  try {
    const db = new Database(roUri(dbPath), OPEN_RO_URI);
    try {
      db.query("SELECT count(*) AS c FROM t").get();
    } finally {
      db.close();
    }
  } catch (e) {
    openError = e instanceof Error ? e.message : String(e);
  }
  const roSidecars = sidecars(dbPath);
  unlinkSidecars(dbPath);
  const imm = new Database(`${roUri(dbPath)}&immutable=1`, OPEN_RO_URI);
  const immRows = (imm.query("SELECT count(*) AS c FROM t").get() as { c: number }).c;
  imm.close();
  return {
    open_error: openError,
    sidecars: roSidecars,
    hash_same: sha(dbPath) === before,
    immutable_rows: immRows,
    immutable_sidecars: sidecars(dbPath),
  };
}

export function checkRwWalCreatesSidecars(d: string): Obs {
  const dbPath = join(d, "app.db");
  makeDb(dbPath, true);
  const db = new Database(dbPath);
  db.query("SELECT count(*) AS c FROM t").get();
  const during = sidecars(dbPath);
  db.close();
  return { sidecars_during_read: during };
}

export function checkUriQuestionMark(d: string): Obs {
  const folder = join(d, "a?b");
  mkdirSync(folder, { recursive: true });
  const dbPath = join(folder, "app.db");
  makeDb(dbPath);
  let rawError = "";
  try {
    const raw = new Database(`file:${dbPath}?mode=ro`, OPEN_RW_URI);
    try {
      raw.query("SELECT count(*) AS c FROM t").get();
    } finally {
      raw.close();
    }
  } catch (e) {
    rawError = e instanceof Error ? e.message : String(e);
  }
  const stray = readdirSync(d)
    .filter((name) => name !== "a?b")
    .sort();
  const enc = new Database(roUri(dbPath), OPEN_RO_URI);
  const rows = (enc.query("SELECT count(*) AS c FROM t").get() as { c: number }).c;
  enc.close();
  return { raw_error: rawError, stray_files: stray, encoded_rows: rows };
}

export function checkMainFileCopyLosesWal(d: string): Obs {
  const dbPath = join(d, "app.db");
  makeDb(dbPath, true);
  const db = new Database(dbPath);
  db.exec("PRAGMA wal_autocheckpoint=0");
  db.exec("INSERT INTO t VALUES (4)");
  const copyPath = join(d, "copy.db");
  copyFileSync(dbPath, copyPath);
  const backupPath = join(d, "backup.db");
  db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
  const backupDb = new Database(backupPath);
  const backupRows = (backupDb.query("SELECT count(*) AS c FROM t").get() as { c: number }).c;
  backupDb.close();
  db.close();
  const copyDb = new Database(copyPath);
  const copyRows = (copyDb.query("SELECT count(*) AS c FROM t").get() as { c: number }).c;
  copyDb.close();
  return { committed_rows: 4, copy_rows: copyRows, backup_rows: backupRows };
}

export function checkForeignKeysPerConnection(d: string): Obs {
  const dbPath = join(d, "app.db");
  const a = new Database(dbPath);
  const def = (a.query("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys;
  a.exec("PRAGMA foreign_keys=ON");
  a.exec("CREATE TABLE p(id INTEGER PRIMARY KEY); CREATE TABLE c(pid INTEGER REFERENCES p(id));");
  let onError = "";
  try {
    a.exec("INSERT INTO c VALUES (99)");
  } catch (e) {
    onError = e instanceof Error ? e.message : String(e);
  }
  const b = new Database(dbPath);
  const other = (b.query("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys;
  b.exec("INSERT INTO c VALUES (99)");
  const orphans = (b.query("SELECT count(*) AS c FROM c WHERE pid NOT IN (SELECT id FROM p)").get() as { c: number }).c;
  a.close();
  b.close();
  return { default: def, on_error: onError, other_connection: other, orphans };
}

function likeQuery(db: Database, query: string, escape: boolean): string[] {
  const q = escape ? query.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_") : query;
  const sql = escape
    ? "SELECT s FROM t WHERE s LIKE ? ESCAPE '\\' ORDER BY s"
    : "SELECT s FROM t WHERE s LIKE ? ORDER BY s";
  return (db.query(sql).all(`%${q}%`) as Array<{ s: string }>).map((r) => r.s);
}

export function checkLikeEscape(_d: string): Obs {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE t(s)");
  const ins = db.prepare("INSERT INTO t VALUES (?)");
  for (const s of ["50% 할인", "500원", "a_b", "axb", "Ünïcode"]) ins.run(s);
  const out: Obs = {
    percent_raw: likeQuery(db, "%", false),
    percent_escaped: likeQuery(db, "%", true),
    fifty_percent_escaped: likeQuery(db, "50%", true),
    underscore_raw: likeQuery(db, "a_b", false),
    underscore_escaped: likeQuery(db, "a_b", true),
    ascii_case: [...likeQuery(db, "ÜNÏ", true), ...likeQuery(db, "ünï", true)],
    ascii_case_ascii: (db.query("SELECT 'ABC' LIKE 'abc' AS v").all() as Array<{ v: number }>).map((r) => r.v),
  };
  db.close();
  return out;
}

export function checkCompositeIndexPrefix(_d: string): Obs {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE m(r, s, body); CREATE INDEX m_rs ON m(r, s);");
  const plan = (q: string) =>
    (db.query(`EXPLAIN QUERY PLAN ${q}`).all() as Array<{ detail: string }>).map((r) => r.detail).join(" ");
  const out: Obs = {
    by_r: plan("SELECT * FROM m WHERE r = 1"),
    by_s: plan("SELECT * FROM m WHERE s = 1"),
  };
  db.close();
  return out;
}

export function checkBusyTimeout(d: string): Obs {
  const dbPath = join(d, "app.db");
  makeDb(dbPath);
  const lockFile = join(d, "holder.ready");
  const releasedFile = join(d, "holder.released");
  const holderScript = `
    import { constants, Database } from "bun:sqlite";

const OPEN_RO_URI = constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI;
const OPEN_RW_URI = constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_CREATE | constants.SQLITE_OPEN_URI;
    import { writeFileSync } from "node:fs";
    const [dbPath, readyPath, releasedPath] = process.argv.slice(1);
    const db = new Database(dbPath);
    db.exec("BEGIN IMMEDIATE");
    db.exec("INSERT INTO t VALUES (10)");
    writeFileSync(readyPath, String(performance.now()));
    await Bun.sleep(300);
    writeFileSync(releasedPath, String(Date.now()));
    db.exec("COMMIT");
    db.close();
  `;
  const holder = Bun.spawn([process.execPath, "-e", holderScript, dbPath, lockFile, releasedFile], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  // Wait for holder to acquire lock
  const waitStart = Date.now();
  while (!existsSync(lockFile) && Date.now() - waitStart < 5000) {
    Bun.sleepSync(10);
  }
  const eager = new Database(dbPath);
  eager.exec("PRAGMA busy_timeout = 0");
  const t0 = performance.now();
  let noTimeoutError = "";
  try {
    eager.exec("INSERT INTO t VALUES (11)");
  } catch (e) {
    noTimeoutError = e instanceof Error ? e.message : String(e);
  }
  const noTimeoutWait = (performance.now() - t0) / 1000;
  eager.close();

  const patient = new Database(dbPath);
  patient.exec("PRAGMA busy_timeout = 5000");
  patient.exec("INSERT INTO t VALUES (12)");
  const doneAt = Date.now();
  const rows = (patient.query("SELECT count(*) AS c FROM t").get() as { c: number }).c;
  patient.close();
  // Wait for child exit synchronously
  spawnSync("true");
  holder.kill();
  const releasedAt = existsSync(releasedFile) ? Number(readFileSync(releasedFile, "utf8")) : Number.POSITIVE_INFINITY;
  const waitedForRelease = Number.isFinite(releasedAt) && doneAt >= releasedAt;
  return {
    no_timeout_error: noTimeoutError,
    no_timeout_wait: Math.round(noTimeoutWait * 100) / 100,
    waited_for_release: waitedForRelease,
    rows,
  };
}

export function checkTransactionBatch(d: string): Obs {
  const n = 300;
  const auto = new Database(join(d, "auto.db"));
  auto.exec("PRAGMA synchronous=FULL; CREATE TABLE t(x);");
  const insAuto = auto.prepare("INSERT INTO t VALUES (?)");
  const t0 = performance.now();
  for (let i = 0; i < n; i++) insAuto.run(i);
  const autoS = (performance.now() - t0) / 1000;
  auto.close();

  const tx = new Database(join(d, "tx.db"));
  tx.exec("PRAGMA synchronous=FULL; CREATE TABLE t(x);");
  const insTx = tx.prepare("INSERT INTO t VALUES (?)");
  const t1 = performance.now();
  tx.exec("BEGIN");
  for (let i = 0; i < n; i++) insTx.run(i);
  tx.exec("COMMIT");
  const txS = (performance.now() - t1) / 1000;
  tx.close();

  return {
    rows: n,
    autocommit_s: Math.round(autoS * 10000) / 10000,
    transaction_s: Math.round(txS * 10000) / 10000,
    ratio: Math.round((autoS / Math.max(txS, 1e-6)) * 10) / 10,
  };
}

export function checkUserVersion(d: string): Obs {
  const dbPath = join(d, "app.db");
  let db = new Database(dbPath);
  const def = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  db.exec("PRAGMA user_version = 3");
  db.close();
  db = new Database(dbPath);
  const after = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  db.close();
  return { default: def, reopened: after };
}

export const EXPECT: Record<string, [(d: string) => Obs, (o: Obs) => boolean]> = {
  "RO-WRITE-REJECTED": [
    checkRoRejectsWrite,
    (o) => String(o.write_error).includes("readonly") && o.rows_after === 3,
  ],
  "RO-ORIGINAL-UNCHANGED": [
    checkRoLeavesOriginal,
    (o) => Boolean(o.hash_same) && o.sidecars.length === 0,
  ],
  "RO-WAL-NOT-CLEAN": [
    checkRoWalWithoutShm,
    (o) => Boolean(o.hash_same) && (o.open_error !== "" || o.sidecars.length > 0),
  ],
  "IMMUTABLE-NO-SIDECAR": [
    checkRoWalWithoutShm,
    (o) => o.immutable_rows === 3 && o.immutable_sidecars.length === 0,
  ],
  "RW-WAL-SIDECARS": [
    checkRwWalCreatesSidecars,
    (o) => o.sidecars_during_read.includes("-wal") && o.sidecars_during_read.includes("-shm"),
  ],
  "URI-QUESTION-MARK": [
    checkUriQuestionMark,
    (o) => o.stray_files.length > 0 && o.encoded_rows === 3,
  ],
  "WAL-COPY-LOSES-DATA": [
    checkMainFileCopyLosesWal,
    (o) => o.copy_rows < o.committed_rows && o.committed_rows === o.backup_rows,
  ],
  "FK-PER-CONNECTION": [
    checkForeignKeysPerConnection,
    (o) =>
      o.default === 0 &&
      String(o.on_error).includes("FOREIGN KEY") &&
      o.other_connection === 0 &&
      o.orphans === 1,
  ],
  "LIKE-ESCAPE": [
    checkLikeEscape,
    (o) =>
      o.percent_raw.length === 5 &&
      JSON.stringify(o.percent_escaped) === JSON.stringify(["50% 할인"]) &&
      JSON.stringify(o.fifty_percent_escaped) === JSON.stringify(["50% 할인"]) &&
      JSON.stringify(o.underscore_raw) === JSON.stringify(["a_b", "axb"]) &&
      JSON.stringify(o.underscore_escaped) === JSON.stringify(["a_b"]),
  ],
  "LIKE-ASCII-CASE": [
    checkLikeEscape,
    (o) => JSON.stringify(o.ascii_case_ascii) === JSON.stringify([1]) && o.ascii_case.length === 0,
  ],
  "INDEX-PREFIX": [
    checkCompositeIndexPrefix,
    (o) => String(o.by_r).includes("USING INDEX m_rs") && String(o.by_s).includes("SCAN m"),
  ],
  "BUSY-TIMEOUT": [
    checkBusyTimeout,
    (o) =>
      String(o.no_timeout_error).includes("locked") &&
      o.no_timeout_wait < 1.0 &&
      Boolean(o.waited_for_release) &&
      o.rows === 5,
  ],
  "TX-BATCH": [checkTransactionBatch, (o) => o.ratio > 1],
  "USER-VERSION": [checkUserVersion, (o) => o.default === 0 && o.reopened === 3],
};

const TIMING = new Set(["BUSY-TIMEOUT", "TX-BATCH"]);

export function run(claim: string): [Obs, boolean] {
  const [fn, ok] = EXPECT[claim];
  const tries = TIMING.has(claim) ? 3 : 1;
  let lastObs: Obs = {};
  for (let i = 0; i < tries; i++) {
    const tmp = mkdtempSync(join(tmpdir(), "yd-sqlite-"));
    try {
      lastObs = fn(tmp);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    if (ok(lastObs)) return [lastObs, true];
  }
  return [lastObs, false];
}

export function main(quiet = false): number {
  const db = new Database(":memory:");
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
