import { afterEach, describe, expect, test } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import {
  SqliteAttemptStore,
  defaultAttemptDatabasePath,
  type PendingAttemptInput,
  type PreparedAttemptInput,
} from "../src/attempt-store.ts";
import type { JudgeResult } from "../src/contracts.ts";

const stores: SqliteAttemptStore[] = [];
const tempDirectories: string[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) {
    store.close();
  }
  for (const directory of tempDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

const SOURCE_SNAPSHOT = "class Solution { /* exact source */ }\n";

function hashSource(sourceSnapshot: string): string {
  return createHash("sha256").update(sourceSnapshot, "utf8").digest("hex");
}

function prepared(
  overrides: Partial<PreparedAttemptInput> = {},
): PreparedAttemptInput {
  return {
    accountUsername: "coder",
    problemRef: "leetcode:two-sum",
    titleSlug: "two-sum",
    language: "typescript",
    sourcePath: "src/temp/two-sum.ts",
    sourceHash: hashSource(SOURCE_SNAPSHOT),
    sourceSnapshot: SOURCE_SNAPSHOT,
    ...overrides,
  };
}

function pending(
  overrides: Partial<PendingAttemptInput> = {},
): PendingAttemptInput {
  return {
    ...prepared(overrides),
    remoteSubmissionId: overrides.remoteSubmissionId ?? "submission-1",
  };
}

function result(
  accepted: boolean,
  overrides: Partial<JudgeResult> = {},
): JudgeResult {
  return {
    kind: "submit",
    id: "submission-1",
    state: "SUCCESS",
    accepted,
    statusCode: accepted ? 10 : 11,
    statusMessage: accepted ? "Accepted" : "Wrong Answer",
    runSuccess: true,
    totalCorrect: accepted ? 63 : 1,
    totalTestcases: 63,
    runtime: "1 ms",
    memory: "10 MB",
    compileError: null,
    runtimeError: null,
    lastTestcase: null,
    codeOutput: null,
    expectedOutput: null,
    standardOutput: null,
    ...overrides,
  };
}

function memoryStore(options: {
  now?: () => Date;
  createId?: () => string;
} = {}): { database: Database.Database; store: SqliteAttemptStore } {
  const database = new Database(":memory:");
  const store = new SqliteAttemptStore({ database, ...options });
  stores.push(store);
  return { database, store };
}

describe("SqliteAttemptStore", () => {
  test("uses platform application-data locations instead of the working tree", () => {
    expect(
      defaultAttemptDatabasePath({
        platform: "darwin",
        homeDirectory: "/Users/coder",
        env: {},
      }),
    ).toBe(
      "/Users/coder/Library/Application Support/leetcode-cli/attempts.sqlite3",
    );
    expect(
      defaultAttemptDatabasePath({
        platform: "linux",
        homeDirectory: "/home/coder",
        env: { XDG_DATA_HOME: "/data" },
      }),
    ).toBe("/data/leetcode-cli/attempts.sqlite3");
    expect(
      defaultAttemptDatabasePath({
        platform: "win32",
        homeDirectory: "C:\\Users\\coder",
        env: { LOCALAPPDATA: "C:\\Local" },
      }),
    ).toContain("leetcode-cli");
  });

  test("records an exact pending source snapshot before a verdict exists", () => {
    const { store } = memoryStore({
      now: () => new Date("2026-07-29T10:00:00.000Z"),
      createId: () => "local-1",
    });

    const attempt = store.createPending(pending());

    expect(attempt).toMatchObject({
      localId: "local-1",
      remoteSubmissionId: "submission-1",
      state: "pending",
      accepted: null,
      result: null,
      sourceSnapshot: "class Solution { /* exact source */ }\n",
      createdAt: "2026-07-29T10:00:00.000Z",
    });
    expect(
      store.latest("leetcode:two-sum", "coder")?.sourceHash,
    ).toBe(hashSource(SOURCE_SNAPSHOT));
  });

  test("returns null when no local attempt exists", () => {
    const { store } = memoryStore();

    expect(store.latest("leetcode:missing", "coder")).toBeNull();
  });

  test("prepares locally before attaching a remote submission id", () => {
    const { store } = memoryStore({ createId: () => "local-prepared" });

    const created = store.createPrepared(prepared());

    expect(created).toMatchObject({
      localId: "local-prepared",
      state: "prepared",
      remoteSubmissionId: null,
      sourceSnapshot: SOURCE_SNAPSHOT,
      sourceHash: hashSource(SOURCE_SNAPSHOT),
    });

    const attached = store.attachRemoteId(
      created.localId,
      "remote-after-create",
    );
    expect(attached).toMatchObject({
      state: "pending",
      remoteSubmissionId: "remote-after-create",
      errorCode: null,
      errorMessage: null,
    });
  });

  test("records an ambiguous start and permits later remote-id recovery", () => {
    const { store } = memoryStore({ createId: () => "local-start-unknown" });
    const created = store.createPrepared(prepared());

    const uncertain = store.markStartUnknown(created.localId, {
      code: "SUBMISSION_START_UNKNOWN",
      message: "The Submit response was lost.",
    });

    expect(uncertain).toMatchObject({
      state: "start_unknown",
      remoteSubmissionId: null,
      errorCode: "SUBMISSION_START_UNKNOWN",
      errorMessage: "The Submit response was lost.",
    });
    expect(store.attachRemoteId(created.localId, "recovered-remote-id")).toMatchObject({
      state: "pending",
      remoteSubmissionId: "recovered-remote-id",
      errorCode: null,
      errorMessage: null,
    });
    expect(() =>
      store.markStartUnknown(created.localId, {
        code: "SUBMISSION_START_UNKNOWN",
        message: "Too late to change the start state.",
      }),
    ).toThrow(expect.objectContaining({ code: "INVALID_USAGE" }));
  });

  test("discards only attempts that have not started remotely", () => {
    let id = 0;
    const { store } = memoryStore({ createId: () => `local-discard-${++id}` });
    const disposable = store.createPrepared(prepared());

    expect(store.discardPrepared(disposable.localId)).toBeUndefined();
    expect(store.list("leetcode:two-sum", "coder")).toHaveLength(0);

    const started = store.createPrepared(prepared());
    store.attachRemoteId(started.localId, "already-started");
    expect(() => store.discardPrepared(started.localId)).toThrow(
      expect.objectContaining({ code: "INVALID_USAGE" }),
    );
    expect(store.list("leetcode:two-sum", "coder")).toHaveLength(1);
  });

  test("rejects a source hash that does not match the stored snapshot", () => {
    const { database, store } = memoryStore();

    expect(() =>
      store.createPrepared(
        prepared({ sourceHash: "a".repeat(64) }),
      ),
    ).toThrow(expect.objectContaining({ code: "INVALID_USAGE" }));
    expect(
      database.prepare("SELECT COUNT(*) AS count FROM attempts").get(),
    ).toEqual({ count: 0 });
  });

  test("rolls back a write when its read-back validation fails", () => {
    const { database, store } = memoryStore({ createId: () => "" });

    expect(() => store.createPrepared(prepared())).toThrow(
      expect.objectContaining({ code: "LOCAL_STORE_ERROR" }),
    );
    expect(
      database.prepare("SELECT COUNT(*) AS count FROM attempts").get(),
    ).toEqual({ count: 0 });
  });

  test("updates a pending attempt and derives accepted plan badges", () => {
    let clock = 0;
    const { store } = memoryStore({
      now: () => new Date(1_700_000_000_000 + clock++ * 1_000),
      createId: () => "local-accepted",
    });
    const created = store.createPending(pending());

    const completed = store.complete(created.localId, result(true));

    expect(completed).toMatchObject({
      state: "completed",
      accepted: true,
      result: { id: "submission-1", statusMessage: "Accepted" },
    });
    expect(
      store.problemStates(
        ["leetcode:two-sum", "leetcode:add-two-numbers"],
        "coder",
      ),
    ).toEqual(
      new Map([
        ["leetcode:two-sum", "accepted"],
        ["leetcode:add-two-numbers", "untouched"],
      ]),
    );
  });

  test("keeps failed attempts and account histories isolated", () => {
    let id = 0;
    const { store } = memoryStore({ createId: () => `local-${++id}` });
    const first = store.createPending(pending());
    store.complete(first.localId, result(false));
    const second = store.createPending(
      pending({
        accountUsername: "other-coder",
        remoteSubmissionId: "submission-2",
      }),
    );
    store.complete(
      second.localId,
      result(true, { id: "submission-2" }),
    );

    expect(store.list("leetcode:two-sum", "coder")).toHaveLength(1);
    expect(store.list("leetcode:two-sum", "other-coder")).toHaveLength(1);
    expect(
      store.problemStates(["leetcode:two-sum"], "coder").get(
        "leetcode:two-sum",
      ),
    ).toBe("failed");
    expect(
      store.problemStates(["leetcode:two-sum"], "other-coder").get(
        "leetcode:two-sum",
      ),
    ).toBe("accepted");
  });

  test("retains the remote id and source when polling becomes unknown", () => {
    const { store } = memoryStore({ createId: () => "local-timeout" });
    const created = store.createPending(pending());

    const unknown = store.markUnknown(created.localId, {
      code: "JUDGE_TIMEOUT",
      message: "Polling timed out.",
    });

    expect(unknown).toMatchObject({
      state: "unknown",
      accepted: null,
      remoteSubmissionId: "submission-1",
      errorCode: "JUDGE_TIMEOUT",
      errorMessage: "Polling timed out.",
      sourceSnapshot: "class Solution { /* exact source */ }\n",
    });
  });

  test("enforces remote-id matching and terminal state transitions", () => {
    const { store } = memoryStore({ createId: () => "local-state-machine" });
    const created = store.createPending(pending());

    expect(() =>
      store.complete(
        created.localId,
        result(true, { id: "different-submission" }),
      ),
    ).toThrow(expect.objectContaining({ code: "INVALID_USAGE" }));
    expect(store.latest("leetcode:two-sum", "coder")?.state).toBe("pending");

    const unknown = store.markUnknown(created.localId, {
      code: "JUDGE_TIMEOUT",
      message: "Polling timed out.",
    });
    expect(unknown.state).toBe("unknown");
    expect(() =>
      store.markUnknown(created.localId, {
        code: "REMOTE_NETWORK_ERROR",
        message: "Still offline.",
      }),
    ).toThrow(expect.objectContaining({ code: "INVALID_USAGE" }));

    const reconciled = store.complete(created.localId, result(false));
    expect(reconciled).toMatchObject({ state: "completed", accepted: false });
    expect(() =>
      store.markUnknown(created.localId, {
        code: "JUDGE_TIMEOUT",
        message: "Must not downgrade a terminal result.",
      }),
    ).toThrow(expect.objectContaining({ code: "INVALID_USAGE" }));
    expect(() => store.complete(created.localId, result(true))).toThrow(
      expect.objectContaining({ code: "INVALID_USAGE" }),
    );
  });

  test("uses unknown for nonterminal plan history with terminal verdict priority", () => {
    let id = 0;
    const { store } = memoryStore({ createId: () => `local-plan-${++id}` });
    store.createPrepared(prepared());

    const pendingAttempt = store.createPending(
      pending({ remoteSubmissionId: "plan-pending" }),
    );
    const startUnknown = store.createPrepared(prepared());
    store.markStartUnknown(startUnknown.localId, {
      code: "REMOTE_NETWORK_ERROR",
      message: "Ambiguous start.",
    });
    store.markUnknown(pendingAttempt.localId, {
      code: "JUDGE_TIMEOUT",
      message: "Ambiguous verdict.",
    });

    expect(
      store.problemStates(["leetcode:two-sum"], "coder").get(
        "leetcode:two-sum",
      ),
    ).toBe("unknown");

    const failed = store.createPending(
      pending({ remoteSubmissionId: "plan-failed" }),
    );
    store.complete(
      failed.localId,
      result(false, { id: "plan-failed" }),
    );
    expect(
      store.problemStates(["leetcode:two-sum"], "coder").get(
        "leetcode:two-sum",
      ),
    ).toBe("failed");

    const accepted = store.createPending(
      pending({ remoteSubmissionId: "plan-accepted" }),
    );
    store.complete(
      accepted.localId,
      result(true, { id: "plan-accepted" }),
    );
    expect(
      store.problemStates(["leetcode:two-sum"], "coder").get(
        "leetcode:two-sum",
      ),
    ).toBe("accepted");
  });

  test("migrates a v1 database to v2 without losing submission history", () => {
    const database = new Database(":memory:");
    database.exec(`CREATE TABLE attempts (
      local_id TEXT PRIMARY KEY,
      origin TEXT NOT NULL,
      account_username TEXT,
      problem_ref TEXT NOT NULL,
      title_slug TEXT NOT NULL,
      remote_submission_id TEXT NOT NULL,
      language TEXT NOT NULL,
      source_path TEXT NOT NULL,
      source_hash TEXT NOT NULL,
      source_snapshot TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'completed', 'unknown')),
      accepted INTEGER CHECK (accepted IN (0, 1) OR accepted IS NULL),
      result_json TEXT,
      error_code TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (origin, remote_submission_id)
    ) STRICT;`);
    database.exec(
      "CREATE INDEX attempts_problem_idx ON attempts (origin, account_username, problem_ref, created_at DESC);",
    );
    database
      .prepare(
        `INSERT INTO attempts (
          local_id, origin, account_username, problem_ref, title_slug,
          remote_submission_id, language, source_path, source_hash,
          source_snapshot, state, accepted, result_json, error_code,
          error_message, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, NULL, ?, ?)`,
      )
      .run(
        "v1-local",
        "https://leetcode.com",
        "coder",
        "leetcode:two-sum",
        "two-sum",
        "v1-remote",
        "typescript",
        "/tmp/two-sum.ts",
        hashSource(SOURCE_SNAPSHOT),
        SOURCE_SNAPSHOT,
        "2026-07-29T10:00:00.000Z",
        "2026-07-29T10:00:00.000Z",
      );
    database.pragma("user_version = 1");

    const store = new SqliteAttemptStore({
      database,
      createId: () => "v2-prepared",
    });
    stores.push(store);

    expect(
      database.prepare("PRAGMA user_version;").get(),
    ).toEqual({ user_version: 2 });
    expect(store.latest("leetcode:two-sum", "coder")).toMatchObject({
      localId: "v1-local",
      remoteSubmissionId: "v1-remote",
      state: "pending",
      sourceSnapshot: SOURCE_SNAPSHOT,
    });
    const remoteColumn = (
      database.prepare("PRAGMA table_info(attempts);").all() as Array<{
        name: string;
        notnull: number;
      }>
    ).find((column) => column.name === "remote_submission_id");
    expect(remoteColumn?.notnull).toBe(0);
    expect(store.createPrepared(prepared())).toMatchObject({
      localId: "v2-prepared",
      state: "prepared",
      remoteSubmissionId: null,
    });
  });

  test("fails closed when stored judge JSON is damaged", () => {
    const { database, store } = memoryStore({ createId: () => "local-bad" });
    store.createPending(pending());
    database
      .prepare(
        "UPDATE attempts SET state = 'completed', accepted = 0, result_json = ? WHERE local_id = ?",
      )
      .run("not-json-and-no-source-leak", "local-bad");

    expect(() => store.list("leetcode:two-sum", "coder")).toThrow(
      expect.objectContaining({ code: "LOCAL_STORE_ERROR" }),
    );
  });

  test("fails closed when a stored source snapshot no longer matches its hash", () => {
    const { database, store } = memoryStore({ createId: () => "local-corrupt-source" });
    store.createPending(pending());
    database
      .prepare("UPDATE attempts SET source_snapshot = ? WHERE local_id = ?")
      .run("tampered source", "local-corrupt-source");

    expect(() => store.list("leetcode:two-sum", "coder")).toThrow(
      expect.objectContaining({
        code: "LOCAL_STORE_ERROR",
        message: expect.stringContaining("corrupted source snapshot"),
      }),
    );
  });

  test("fails closed when a stored error code is not part of the app contract", () => {
    const { database, store } = memoryStore({ createId: () => "local-bad-code" });
    store.createPending(pending());
    database
      .prepare("UPDATE attempts SET error_code = ? WHERE local_id = ?")
      .run("NOT_AN_APP_ERROR", "local-bad-code");

    expect(() => store.list("leetcode:two-sum", "coder")).toThrow(
      expect.objectContaining({ code: "LOCAL_STORE_ERROR" }),
    );
  });

  test("creates production directories and database with private permissions", async () => {
    const root = await mkdtemp(join(tmpdir(), "lc-attempt-store-test-"));
    tempDirectories.push(root);
    const databasePath = join(root, "private", "attempts.sqlite3");
    const store = new SqliteAttemptStore({ databasePath });
    stores.push(store);
    store.createPending(pending());

    if (process.platform !== "win32") {
      const directoryMode = (await stat(join(root, "private"))).mode & 0o777;
      const databaseMode = (await stat(databasePath)).mode & 0o777;
      expect(directoryMode).toBe(0o700);
      expect(databaseMode).toBe(0o600);
    }
  });
});
