import { chmodSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, posix, win32 } from "node:path";
import Database from "better-sqlite3";
import { z } from "zod";
import type { AppErrorCode } from "./errors.ts";
import { AppError } from "./errors.ts";
import type { JudgeResult } from "./contracts.ts";

const SCHEMA_VERSION = 2;
const DEFAULT_ORIGIN = "https://leetcode.com";

export type AttemptState =
  | "prepared"
  | "pending"
  | "completed"
  | "unknown"
  | "start_unknown";
export type ProblemAttemptState =
  | "untouched"
  | "unknown"
  | "failed"
  | "accepted";

export interface PreparedAttemptInput {
  origin?: string;
  accountUsername: string | null;
  problemRef: string;
  titleSlug: string;
  language: string;
  sourcePath: string;
  sourceHash: string;
  sourceSnapshot: string;
}

export interface PendingAttemptInput extends PreparedAttemptInput {
  remoteSubmissionId: string;
}

export interface SubmissionAttempt {
  localId: string;
  origin: string;
  accountUsername: string | null;
  problemRef: string;
  titleSlug: string;
  remoteSubmissionId: string | null;
  language: string;
  sourcePath: string;
  sourceHash: string;
  sourceSnapshot: string;
  state: AttemptState;
  accepted: boolean | null;
  result: JudgeResult | null;
  errorCode: AppErrorCode | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AttemptStore {
  createPrepared(input: PreparedAttemptInput): SubmissionAttempt;
  attachRemoteId(
    localId: string,
    remoteSubmissionId: string,
  ): SubmissionAttempt;
  markStartUnknown(
    localId: string,
    error: { code: AppErrorCode; message: string },
  ): SubmissionAttempt;
  discardPrepared(localId: string): void;
  createPending(input: PendingAttemptInput): SubmissionAttempt;
  complete(localId: string, result: JudgeResult): SubmissionAttempt;
  markUnknown(
    localId: string,
    error: { code: AppErrorCode; message: string },
  ): SubmissionAttempt;
  latest(
    problemRef: string,
    accountUsername: string | null,
    origin?: string,
  ): SubmissionAttempt | null;
  list(
    problemRef: string,
    accountUsername: string | null,
    origin?: string,
  ): SubmissionAttempt[];
  problemStates(
    problemRefs: string[],
    accountUsername: string | null,
    origin?: string,
  ): Map<string, ProblemAttemptState>;
  close(): void;
}

export interface SqliteAttemptStoreOptions {
  database?: Database.Database;
  databasePath?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  homeDirectory?: string;
  now?: () => Date;
  createId?: () => string;
}

const APP_ERROR_CODES = [
  "INVALID_USAGE",
  "AUTH_REQUIRED",
  "AUTH_EXPIRED",
  "AUTH_STORE_ERROR",
  "AUTH_LOGIN_CANCELLED",
  "AUTH_BROWSER_UNAVAILABLE",
  "TUI_REQUIRES_TTY",
  "LOCAL_STORE_ERROR",
  "RATE_LIMITED",
  "REMOTE_HTTP_ERROR",
  "REMOTE_NETWORK_ERROR",
  "REMOTE_SCHEMA_ERROR",
  "REMOTE_REJECTED",
  "SUBMISSION_START_UNKNOWN",
  "JUDGE_TIMEOUT",
  "PROBLEM_NOT_FOUND",
  "FILE_NOT_FOUND",
  "INTERNAL_ERROR",
] as const satisfies readonly AppErrorCode[];

const _appErrorCodesAreExhaustive: Exclude<
  AppErrorCode,
  (typeof APP_ERROR_CODES)[number]
> extends never
  ? true
  : never = true;

const appErrorCodeSchema = z.enum(APP_ERROR_CODES);

const judgeResultSchema = z.object({
  kind: z.enum(["run", "submit"]),
  id: z.string(),
  state: z.string(),
  accepted: z.boolean(),
  statusCode: z.number().nullable(),
  statusMessage: z.string().nullable(),
  runSuccess: z.boolean().nullable(),
  totalCorrect: z.number().nullable(),
  totalTestcases: z.number().nullable(),
  runtime: z.union([z.string(), z.number()]).nullable(),
  memory: z.union([z.string(), z.number()]).nullable(),
  compileError: z.string().nullable(),
  runtimeError: z.string().nullable(),
  lastTestcase: z.unknown().nullable(),
  codeOutput: z.unknown().nullable(),
  expectedOutput: z.unknown().nullable(),
  standardOutput: z.unknown().nullable(),
});

const rowSchema = z.object({
  local_id: z.string().min(1),
  origin: z.string().url(),
  account_username: z.string().nullable(),
  problem_ref: z.string().min(1),
  title_slug: z.string().min(1),
  remote_submission_id: z.string().min(1).nullable(),
  language: z.string().min(1),
  source_path: z.string().min(1),
  source_hash: z.string().regex(/^[a-f0-9]{64}$/),
  source_snapshot: z.string(),
  state: z.enum([
    "prepared",
    "pending",
    "completed",
    "unknown",
    "start_unknown",
  ]),
  accepted: z.union([z.literal(0), z.literal(1)]).nullable(),
  result_json: z.string().nullable(),
  error_code: appErrorCodeSchema.nullable(),
  error_message: z.string().nullable(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});

type AttemptRow = z.infer<typeof rowSchema>;

function localStoreError(message: string, cause?: unknown): AppError {
  return new AppError("LOCAL_STORE_ERROR", message, { cause });
}

function normalizeOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    throw new AppError("INVALID_USAGE", "Attempt origin is not a valid URL.", {
      cause: error,
    });
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new AppError("INVALID_USAGE", "Attempt origin must use HTTP or HTTPS.");
  }
  return url.origin;
}

function safeChmod(path: string, mode: number): void {
  try {
    chmodSync(path, mode);
  } catch (error) {
    if (process.platform !== "win32") {
      throw localStoreError("Could not secure the local attempt store.", error);
    }
  }
}

export function defaultAttemptDatabasePath(
  options: Pick<
    SqliteAttemptStoreOptions,
    "databasePath" | "env" | "platform" | "homeDirectory"
  > = {},
): string {
  const platform = options.platform ?? process.platform;
  const pathApi = platform === "win32" ? win32 : posix;
  if (options.databasePath !== undefined) {
    return pathApi.isAbsolute(options.databasePath)
      ? options.databasePath
      : pathApi.resolve(options.databasePath);
  }
  const env = options.env ?? process.env;
  const configured = env.LEETCODE_CLI_DATA_DIR;
  if (configured?.length) {
    const directory = pathApi.isAbsolute(configured)
      ? configured
      : pathApi.resolve(configured);
    return pathApi.join(directory, "attempts.sqlite3");
  }

  const home = options.homeDirectory ?? homedir();
  if (platform === "darwin") {
    return pathApi.join(
      home,
      "Library",
      "Application Support",
      "leetcode-cli",
      "attempts.sqlite3",
    );
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA;
    return pathApi.join(
      localAppData?.length
        ? localAppData
        : pathApi.join(home, "AppData", "Local"),
      "leetcode-cli",
      "attempts.sqlite3",
    );
  }
  return pathApi.join(
    env.XDG_DATA_HOME?.length
      ? env.XDG_DATA_HOME
      : pathApi.join(home, ".local", "share"),
    "leetcode-cli",
    "attempts.sqlite3",
  );
}

function openProductionDatabase(path: string): Database.Database {
  const directory = dirname(path);
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    safeChmod(directory, 0o700);
    const database = new Database(path, { timeout: 5_000 });
    safeChmod(path, 0o600);
    return database;
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }
    throw localStoreError("Could not open the local submission history.", error);
  }
}

type AttemptsTableName = "attempts" | "attempts_v2_migration";

function createAttemptsTable(
  database: Database.Database,
  tableName: AttemptsTableName,
): void {
  database.exec(`CREATE TABLE ${tableName} (
    local_id TEXT PRIMARY KEY,
    origin TEXT NOT NULL,
    account_username TEXT,
    problem_ref TEXT NOT NULL,
    title_slug TEXT NOT NULL,
    remote_submission_id TEXT,
    language TEXT NOT NULL,
    source_path TEXT NOT NULL,
    source_hash TEXT NOT NULL,
    source_snapshot TEXT NOT NULL,
    state TEXT NOT NULL CHECK (
      state IN ('prepared', 'pending', 'completed', 'unknown', 'start_unknown')
    ),
    accepted INTEGER CHECK (accepted IN (0, 1) OR accepted IS NULL),
    result_json TEXT,
    error_code TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (origin, remote_submission_id),
    CHECK (
      (state IN ('prepared', 'start_unknown') AND remote_submission_id IS NULL)
      OR
      (state IN ('pending', 'completed', 'unknown') AND remote_submission_id IS NOT NULL)
    )
  ) STRICT;`);
}

function createProblemIndex(database: Database.Database): void {
  database.exec(
    "CREATE INDEX attempts_problem_idx ON attempts (origin, account_username, problem_ref, created_at DESC);",
  );
}

function snapshotHash(sourceSnapshot: string): string {
  return createHash("sha256").update(sourceSnapshot, "utf8").digest("hex");
}

function validatePreparedInput(input: PreparedAttemptInput): void {
  if (
    !input.problemRef.startsWith("leetcode:") ||
    input.problemRef.slice("leetcode:".length).trim().length === 0
  ) {
    throw new AppError("INVALID_USAGE", "Attempt problem ref is invalid.");
  }
  for (const [label, value] of [
    ["title slug", input.titleSlug],
    ["language", input.language],
    ["source path", input.sourcePath],
  ] as const) {
    if (value.trim().length === 0) {
      throw new AppError("INVALID_USAGE", `Attempt ${label} cannot be empty.`);
    }
  }
  if (!/^[a-f0-9]{64}$/.test(input.sourceHash)) {
    throw new AppError("INVALID_USAGE", "Attempt source hash is invalid.");
  }
  if (snapshotHash(input.sourceSnapshot) !== input.sourceHash) {
    throw new AppError(
      "INVALID_USAGE",
      "Attempt source hash does not match the source snapshot.",
    );
  }
}

function validateRemoteSubmissionId(remoteSubmissionId: string): void {
  if (remoteSubmissionId.trim().length === 0) {
    throw new AppError(
      "INVALID_USAGE",
      "Attempt remote submission id cannot be empty.",
    );
  }
}

export class SqliteAttemptStore implements AttemptStore {
  private readonly database: Database.Database;
  private readonly ownsDatabase: boolean;
  private readonly now: () => Date;
  private readonly createId: () => string;

  constructor(options: SqliteAttemptStoreOptions = {}) {
    this.database =
      options.database ??
      openProductionDatabase(defaultAttemptDatabasePath(options));
    this.ownsDatabase = options.database === undefined;
    this.now = options.now ?? (() => new Date());
    this.createId = options.createId ?? (() => crypto.randomUUID());
    this.initialize();
  }

  createPrepared(input: PreparedAttemptInput): SubmissionAttempt {
    return this.createInitial(input, null, "prepared");
  }

  attachRemoteId(
    localId: string,
    remoteSubmissionId: string,
  ): SubmissionAttempt {
    validateRemoteSubmissionId(remoteSubmissionId);
    const timestamp = this.now().toISOString();
    try {
      return this.database.transaction(() => {
        const existing = this.requireById(localId);
        if (
          existing.state !== "prepared" &&
          existing.state !== "start_unknown"
        ) {
          throw new AppError(
            "INVALID_USAGE",
            "A remote submission id can only be attached to a prepared or start-unknown attempt.",
          );
        }
        const change = this.database
          .prepare(
            `UPDATE attempts
             SET remote_submission_id = ?, state = 'pending',
                 error_code = NULL, error_message = NULL, updated_at = ?
             WHERE local_id = ? AND state IN ('prepared', 'start_unknown')`,
          )
          .run(remoteSubmissionId, timestamp, localId);
        if (change.changes !== 1) {
          throw localStoreError(
            "The attempt state changed before the remote id could be attached.",
          );
        }
        return this.requireById(localId);
      })();
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw localStoreError(
        "Could not attach the remote submission id.",
        error,
      );
    }
  }

  markStartUnknown(
    localId: string,
    error: { code: AppErrorCode; message: string },
  ): SubmissionAttempt {
    const timestamp = this.now().toISOString();
    try {
      return this.database.transaction(() => {
        const existing = this.requireById(localId);
        if (existing.state !== "prepared") {
          throw new AppError(
            "INVALID_USAGE",
            "Only a prepared attempt can be marked as start unknown.",
          );
        }
        const change = this.database
          .prepare(
            `UPDATE attempts
             SET state = 'start_unknown', accepted = NULL, result_json = NULL,
                 error_code = ?, error_message = ?, updated_at = ?
             WHERE local_id = ? AND state = 'prepared'`,
          )
          .run(error.code, error.message.slice(0, 1_000), timestamp, localId);
        if (change.changes !== 1) {
          throw localStoreError(
            "The attempt state changed before its start could be marked unknown.",
          );
        }
        return this.requireById(localId);
      })();
    } catch (caught) {
      if (caught instanceof AppError) {
        throw caught;
      }
      throw localStoreError(
        "Could not mark the submission start as unknown.",
        caught,
      );
    }
  }

  discardPrepared(localId: string): void {
    try {
      this.database.transaction(() => {
        const existing = this.requireById(localId);
        if (existing.state !== "prepared") {
          throw new AppError(
            "INVALID_USAGE",
            "Only a prepared attempt can be discarded.",
          );
        }
        const change = this.database
          .prepare(
            "DELETE FROM attempts WHERE local_id = ? AND state = 'prepared'",
          )
          .run(localId);
        if (change.changes !== 1) {
          throw localStoreError(
            "The attempt state changed before it could be discarded.",
          );
        }
      })();
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw localStoreError("Could not discard the prepared submission.", error);
    }
  }

  createPending(input: PendingAttemptInput): SubmissionAttempt {
    validateRemoteSubmissionId(input.remoteSubmissionId);
    return this.createInitial(input, input.remoteSubmissionId, "pending");
  }

  private createInitial(
    input: PreparedAttemptInput,
    remoteSubmissionId: string | null,
    state: "prepared" | "pending",
  ): SubmissionAttempt {
    validatePreparedInput(input);
    const localId = this.createId();
    const origin = normalizeOrigin(input.origin ?? DEFAULT_ORIGIN);
    const timestamp = this.now().toISOString();
    try {
      return this.database.transaction(() => {
        this.database
          .prepare(
            `INSERT INTO attempts (
              local_id, origin, account_username, problem_ref, title_slug,
              remote_submission_id, language, source_path, source_hash,
              source_snapshot, state, accepted, result_json, error_code,
              error_message, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
          )
          .run(
            localId,
            origin,
            input.accountUsername,
            input.problemRef,
            input.titleSlug,
            remoteSubmissionId,
            input.language,
            input.sourcePath,
            input.sourceHash,
            input.sourceSnapshot,
            state,
            timestamp,
            timestamp,
          );
        return this.requireById(localId);
      })();
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw localStoreError("Could not record the submission attempt.", error);
    }
  }

  complete(localId: string, result: JudgeResult): SubmissionAttempt {
    if (result.kind !== "submit") {
      throw new AppError(
        "INVALID_USAGE",
        "Only remote Submit results can be stored permanently.",
      );
    }
    const parsed = judgeResultSchema.safeParse(result);
    if (!parsed.success) {
      throw localStoreError("Refusing to store a malformed judge result.");
    }
    const timestamp = this.now().toISOString();
    try {
      return this.database.transaction(() => {
        const existing = this.requireById(localId);
        if (existing.state !== "pending" && existing.state !== "unknown") {
          throw new AppError(
            "INVALID_USAGE",
            "Only a pending or unknown attempt can be completed.",
          );
        }
        if (existing.remoteSubmissionId !== result.id) {
          throw new AppError(
            "INVALID_USAGE",
            "Judge result id does not match the attempt remote submission id.",
          );
        }
        const change = this.database
          .prepare(
            `UPDATE attempts
             SET state = 'completed', accepted = ?, result_json = ?,
                 error_code = NULL, error_message = NULL, updated_at = ?
             WHERE local_id = ? AND state IN ('pending', 'unknown')`,
          )
          .run(
            result.accepted ? 1 : 0,
            JSON.stringify(result),
            timestamp,
            localId,
          );
        if (change.changes !== 1) {
          throw localStoreError("The attempt state changed before completion.");
        }
        return this.requireById(localId);
      })();
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw localStoreError("Could not update the submission result.", error);
    }
  }

  markUnknown(
    localId: string,
    error: { code: AppErrorCode; message: string },
  ): SubmissionAttempt {
    const timestamp = this.now().toISOString();
    try {
      return this.database.transaction(() => {
        const existing = this.requireById(localId);
        if (existing.state !== "pending") {
          throw new AppError(
            "INVALID_USAGE",
            "Only a pending attempt can be marked as unknown.",
          );
        }
        const change = this.database
          .prepare(
            `UPDATE attempts
             SET state = 'unknown', accepted = NULL, result_json = NULL,
                 error_code = ?, error_message = ?, updated_at = ?
             WHERE local_id = ? AND state = 'pending'`,
          )
          .run(error.code, error.message.slice(0, 1_000), timestamp, localId);
        if (change.changes !== 1) {
          throw localStoreError(
            "The attempt state changed before it could be marked unknown.",
          );
        }
        return this.requireById(localId);
      })();
    } catch (caught) {
      if (caught instanceof AppError) {
        throw caught;
      }
      throw localStoreError("Could not mark the submission result as unknown.", caught);
    }
  }

  latest(
    problemRef: string,
    accountUsername: string | null,
    origin = DEFAULT_ORIGIN,
  ): SubmissionAttempt | null {
    const row = this.database
      .prepare(
        `SELECT * FROM attempts
         WHERE origin = ? AND account_username IS ? AND problem_ref = ?
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(normalizeOrigin(origin), accountUsername, problemRef);
    return row === undefined ? null : this.decodeRow(row);
  }

  list(
    problemRef: string,
    accountUsername: string | null,
    origin = DEFAULT_ORIGIN,
  ): SubmissionAttempt[] {
    const rows = this.database
      .prepare(
        `SELECT * FROM attempts
         WHERE origin = ? AND account_username IS ? AND problem_ref = ?
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all(normalizeOrigin(origin), accountUsername, problemRef);
    return rows.map((row) => this.decodeRow(row));
  }

  problemStates(
    problemRefs: string[],
    accountUsername: string | null,
    origin = DEFAULT_ORIGIN,
  ): Map<string, ProblemAttemptState> {
    const states = new Map<string, ProblemAttemptState>();
    for (const problemRef of problemRefs) {
      states.set(problemRef, "untouched");
    }
    if (problemRefs.length === 0) {
      return states;
    }
    const placeholders = problemRefs.map(() => "?").join(", ");
    const rows = this.database
      .prepare(
        `SELECT problem_ref,
                MAX(CASE WHEN state = 'completed' AND accepted = 1
                         THEN 1 ELSE 0 END) AS has_accepted,
                MAX(CASE WHEN state = 'completed' AND accepted = 0
                         THEN 1 ELSE 0 END) AS has_failed,
                MAX(CASE WHEN state != 'completed' OR accepted IS NULL
                         THEN 1 ELSE 0 END) AS has_unknown
         FROM attempts
         WHERE origin = ? AND account_username IS ?
           AND problem_ref IN (${placeholders})
         GROUP BY problem_ref`,
      )
      .all(normalizeOrigin(origin), accountUsername, ...problemRefs) as Array<{
      problem_ref: string;
      has_accepted: number;
      has_failed: number;
      has_unknown: number;
    }>;
    for (const row of rows) {
      states.set(
        row.problem_ref,
        row.has_accepted === 1
          ? "accepted"
          : row.has_failed === 1
            ? "failed"
            : row.has_unknown === 1
              ? "unknown"
              : "untouched",
      );
    }
    return states;
  }

  close(): void {
    if (this.ownsDatabase) {
      this.database.close();
    }
  }

  private initialize(): void {
    try {
      this.database.pragma("journal_mode = DELETE");
      this.database.pragma("synchronous = FULL");
      this.database.pragma("busy_timeout = 5000");
      const versionRow = this.database.prepare("PRAGMA user_version;").get() as
        | { user_version: number }
        | null;
      const version = versionRow?.user_version ?? 0;
      if (version > SCHEMA_VERSION) {
        throw localStoreError(
          "The local submission history was created by a newer CLI version.",
        );
      }
      if (version === 0) {
        this.database.transaction(() => {
          createAttemptsTable(this.database, "attempts");
          createProblemIndex(this.database);
          this.database.pragma(`user_version = ${SCHEMA_VERSION}`);
        })();
      } else if (version === 1) {
        this.database.transaction(() => {
          createAttemptsTable(this.database, "attempts_v2_migration");
          this.database.exec(`INSERT INTO attempts_v2_migration (
            local_id, origin, account_username, problem_ref, title_slug,
            remote_submission_id, language, source_path, source_hash,
            source_snapshot, state, accepted, result_json, error_code,
            error_message, created_at, updated_at
          )
          SELECT local_id, origin, account_username, problem_ref, title_slug,
                 remote_submission_id, language, source_path, source_hash,
                 source_snapshot, state, accepted, result_json, error_code,
                 error_message, created_at, updated_at
          FROM attempts
          ORDER BY rowid;`);
          this.database.exec("DROP INDEX IF EXISTS attempts_problem_idx;");
          this.database.exec("DROP TABLE attempts;");
          this.database.exec(
            "ALTER TABLE attempts_v2_migration RENAME TO attempts;",
          );
          createProblemIndex(this.database);
          this.database.pragma(`user_version = ${SCHEMA_VERSION}`);
        })();
      }
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw localStoreError("Could not initialize the local submission history.", error);
    }
  }

  private requireById(localId: string): SubmissionAttempt {
    let row: unknown;
    try {
      row = this.database
        .prepare("SELECT * FROM attempts WHERE local_id = ? LIMIT 1")
        .get(localId);
    } catch (error) {
      throw localStoreError("Could not read the local submission history.", error);
    }
    if (row === undefined) {
      throw localStoreError("The local submission record was not found.");
    }
    return this.decodeRow(row);
  }

  private decodeRow(value: unknown): SubmissionAttempt {
    const parsed = rowSchema.safeParse(value);
    if (!parsed.success) {
      throw localStoreError("The local submission history contains invalid data.");
    }
    const row: AttemptRow = parsed.data;
    if (snapshotHash(row.source_snapshot) !== row.source_hash) {
      throw localStoreError(
        "The local submission history contains a corrupted source snapshot.",
      );
    }
    let result: JudgeResult | null = null;
    if (row.result_json !== null) {
      try {
        const resultParsed = judgeResultSchema.safeParse(JSON.parse(row.result_json));
        if (!resultParsed.success) {
          throw new Error("invalid result schema");
        }
        result = resultParsed.data;
      } catch (error) {
        throw localStoreError(
          "The local submission history contains an invalid judge result.",
          error,
        );
      }
    }
    return {
      localId: row.local_id,
      origin: row.origin,
      accountUsername: row.account_username,
      problemRef: row.problem_ref,
      titleSlug: row.title_slug,
      remoteSubmissionId: row.remote_submission_id,
      language: row.language,
      sourcePath: row.source_path,
      sourceHash: row.source_hash,
      sourceSnapshot: row.source_snapshot,
      state: row.state,
      accepted: row.accepted === null ? null : row.accepted === 1,
      result,
      errorCode: row.error_code,
      errorMessage: row.error_message,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
