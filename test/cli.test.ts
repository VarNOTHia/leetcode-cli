import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, test } from "vitest";
import Database from "better-sqlite3";
import { runCli } from "../src/cli.ts";
import type {
  JudgeResult,
  LeetCodeCredentials,
  Problem,
  ResolvedCredentials,
  StudyPlan,
  StudyPlanSummary,
} from "../src/contracts.ts";
import type { CredentialStore } from "../src/credential-store.ts";
import { AppError } from "../src/errors.ts";
import { LeetCodeProvider } from "../src/leetcode-provider.ts";
import { SqliteAttemptStore } from "../src/attempt-store.ts";
import {
  closeTestHttpServers,
  startTestHttpServer,
  type TestHttpServer,
} from "./http-test-server.ts";

const servers: TestHttpServer[] = [];

const studyPlanSummaries: StudyPlanSummary[] = [
  { provider: "leetcode", slug: "leetcode-75", name: "LeetCode 75" },
  {
    provider: "leetcode",
    slug: "top-interview-150",
    name: "Top Interview 150",
  },
  {
    provider: "leetcode",
    slug: "top-100-liked",
    name: "Top 100 Liked",
  },
];

const studyPlan: StudyPlan = {
  provider: "leetcode",
  slug: "leetcode-75",
  name: "LeetCode 75",
  description: "A focused interview plan.",
  premiumOnly: false,
  sections: [
    {
      slug: "array-string",
      name: "Array / String",
      order: 0,
      questions: [
        {
          provider: "leetcode",
          ref: "leetcode:merge-strings-alternately",
          frontendId: "1768",
          title: "Merge Strings Alternately",
          titleSlug: "merge-strings-alternately",
          difficulty: "Easy",
          paidOnly: false,
          topicTags: [{ name: "String", slug: "string" }],
          order: 0,
        },
      ],
    },
  ],
};

const normalizedProblem: Problem = {
  provider: "leetcode",
  ref: "leetcode:two-sum",
  questionId: "1",
  frontendId: "1",
  title: "Two Sum",
  titleSlug: "two-sum",
  url: "https://leetcode.com/problems/two-sum/",
  contentHtml: "<p>Find two numbers.</p>",
  sampleTestCase: "[2,7,11,15]\n9",
  exampleTestcases: "[2,7,11,15]\n9",
  metadata: null,
  metadataRaw: null,
  canRun: true,
  codeSnippets: [
    { lang: "TypeScript", langSlug: "typescript", code: "function twoSum() {}" },
  ],
};

const acceptedSubmission: JudgeResult = {
  kind: "submit",
  id: "tracked-submit",
  state: "SUCCESS",
  accepted: true,
  statusCode: 10,
  statusMessage: "Accepted",
  runSuccess: true,
  totalCorrect: 63,
  totalTestcases: 63,
  runtime: "42 ms",
  memory: "50 MB",
  compileError: null,
  runtimeError: null,
  lastTestcase: null,
  codeOutput: null,
  expectedOutput: null,
  standardOutput: null,
};

class MemoryCredentialStore implements CredentialStore {
  resolved: ResolvedCredentials | null = null;
  environmentOverride = false;
  saved: Array<{ credentials: LeetCodeCredentials; username: string | null }> = [];
  clears = 0;

  async load(): Promise<ResolvedCredentials | null> {
    return this.resolved;
  }

  async save(
    credentials: LeetCodeCredentials,
    username: string | null,
  ): Promise<void> {
    this.saved.push({ credentials, username });
    this.resolved = {
      credentials,
      source: "config",
      writable: true,
    };
  }

  async clear(): Promise<boolean> {
    this.clears += 1;
    const existed = this.resolved !== null;
    this.resolved = null;
    return existed;
  }

  hasEnvironmentOverride(): boolean {
    return this.environmentOverride;
  }
}

function authOnlyProvider(
  validateSession: () => Promise<{ username: string | null }>,
) {
  const unused = async (): Promise<never> => {
    throw new Error("unused provider operation");
  };
  return {
    validateSession,
    getProblem: unused,
    run: unused,
    submit: unused,
  };
}

async function fixture(name: string): Promise<unknown> {
  return JSON.parse(
    await readFile(new URL(`./fixtures/${name}`, import.meta.url), "utf8"),
  ) as unknown;
}

async function startServer(
  handler: (request: Request) => Response | Promise<Response>,
): Promise<string> {
  const server = await startTestHttpServer(handler);
  servers.push(server);
  return server.origin;
}

afterEach(async () => {
  await closeTestHttpServers(servers);
});

describe("headless CLI", () => {
  test("advertises a stable machine-readable capability surface", async () => {
    let stdout = "";
    let stderr = "";
    const exitCode = await runCli(["capabilities", "--format", "json"], {
      env: {},
      writeStdout: (text) => {
        stdout += text;
      },
      writeStderr: (text) => {
        stderr += text;
      },
    });

    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    expect(stdout.split("\n").filter(Boolean)).toHaveLength(1);
    expect(JSON.parse(stdout)).toMatchObject({
      schema: "lc-cli.response/v1",
      ok: true,
      command: "capabilities",
      data: {
        provider: {
          id: "leetcode",
          status: "experimental",
          operations: expect.arrayContaining([
            "catalog.list",
            "catalog.show",
            "problem.template",
          ]),
        },
        formats: expect.arrayContaining(["text", "json"]),
        safety: { submitRequiresYes: true },
      },
    });
  });

  test("lists the fixed public catalog as one JSON envelope without authentication", async () => {
    let stdout = "";
    let credentialLoads = 0;
    const credentialStore = new MemoryCredentialStore();
    credentialStore.load = async () => {
      credentialLoads += 1;
      throw new Error("catalog must not read credentials");
    };

    const exitCode = await runCli(["catalog", "list", "--format=json"], {
      env: {},
      credentialStore,
      createStudyPlanProvider: () => ({
        listPlans: () => studyPlanSummaries,
        getPlan: async () => {
          throw new Error("catalog list must not load a plan");
        },
      }),
      writeStdout: (text) => {
        stdout += text;
      },
      writeStderr: () => {
        throw new Error("stderr must stay empty in JSON mode");
      },
    });

    expect(exitCode).toBe(0);
    expect(credentialLoads).toBe(0);
    expect(stdout.split("\n").filter(Boolean)).toHaveLength(1);
    expect(JSON.parse(stdout)).toEqual({
      schema: "lc-cli.response/v1",
      ok: true,
      command: "catalog.list",
      data: studyPlanSummaries,
    });
  });

  test("shows a complete plan and forwards the explicit refresh flag", async () => {
    let stdout = "";
    let receivedSlug: string | undefined;
    let receivedRefresh: boolean | undefined;
    const exitCode = await runCli(
      ["catalog", "show", "leetcode-75", "--refresh", "--format", "json"],
      {
        env: {},
        createStudyPlanProvider: () => ({
          listPlans: () => studyPlanSummaries,
          getPlan: async (slug, options) => {
            receivedSlug = slug;
            receivedRefresh = options?.refresh;
            return studyPlan;
          },
        }),
        writeStdout: (text) => {
          stdout += text;
        },
        writeStderr: () => {
          throw new Error("stderr must stay empty in JSON mode");
        },
      },
    );

    expect(exitCode).toBe(0);
    expect(receivedSlug).toBe("leetcode-75");
    expect(receivedRefresh).toBe(true);
    expect(JSON.parse(stdout)).toEqual({
      schema: "lc-cli.response/v1",
      ok: true,
      command: "catalog.show",
      data: studyPlan,
    });
  });

  test("renders catalog text without terminal control sequences", async () => {
    let stdout = "";
    const exitCode = await runCli(["catalog", "show", "leetcode-75", "--format=text"], {
      env: {},
      createStudyPlanProvider: () => ({
        listPlans: () => studyPlanSummaries,
        getPlan: async () => studyPlan,
      }),
      writeStdout: (text) => {
        stdout += text;
      },
      writeStderr: () => {},
    });

    expect(exitCode).toBe(0);
    expect(stdout).toContain("LeetCode 75 (leetcode-75)");
    expect(stdout).toContain("[1] Array / String");
    expect(stdout).toContain("1768. Merge Strings Alternately [Easy]");
    expect(stdout).not.toMatch(/\x1b\[/);
  });

  test("keeps catalog usage errors scoped to the catalog subcommand", async () => {
    let stdout = "";
    const exitCode = await runCli(
      ["catalog", "show", "--format=json"],
      {
        env: {},
        writeStdout: (text) => {
          stdout += text;
        },
        writeStderr: () => {},
      },
    );

    expect(exitCode).toBe(2);
    expect(JSON.parse(stdout)).toMatchObject({
      ok: false,
      command: "catalog.show",
      error: { code: "INVALID_USAGE" },
    });
  });

  test("returns complete normalized problem data as one JSON envelope", async () => {
    const problem = await fixture("problem-two-sum.json");
    const origin = await startServer(() => Response.json(problem));
    let stdout = "";
    const exitCode = await runCli(["problem", "two-sum", "--format=json"], {
      env: {},
      createProvider: (options) => new LeetCodeProvider({ ...options, origin }),
      writeStdout: (text) => {
        stdout += text;
      },
      writeStderr: () => {
        throw new Error("stderr must stay empty in JSON mode");
      },
    });

    expect(exitCode).toBe(0);
    const envelope = JSON.parse(stdout) as Record<string, unknown>;
    expect(envelope).toMatchObject({
      schema: "lc-cli.response/v1",
      ok: true,
      command: "problem",
      data: {
        ref: "leetcode:two-sum",
        contentHtml: expect.stringContaining("Given an array"),
        metadata: { name: "twoSum" },
      },
    });
  });

  test.each([
    ["class Solution {};", "class Solution {};\n"],
    ["class Solution {};\n", "class Solution {};\n"],
    [
      "\nclass Solution {\n  public:\n\n    int solve() { return 0; }\n};\n\n",
      "\nclass Solution {\n  public:\n\n    int solve() { return 0; }\n};\n\n",
    ],
  ])("prints only the selected official template in text mode", async (code, expected) => {
    let stdout = "";
    let receivedSlug: string | undefined;
    const exitCode = await runCli(
      ["template", "two-sum", "--lang", "cpp", "--format=text"],
      {
        env: {},
        createProvider: () => ({
          validateSession: async () => {
            throw new Error("template must not require authentication");
          },
          getProblem: async (slug) => {
            receivedSlug = slug;
            return {
              ...normalizedProblem,
              codeSnippets: [
                {
                  lang: "TypeScript",
                  langSlug: "typescript",
                  code: "function twoSum() {}",
                },
                { lang: "C++", langSlug: "cpp", code },
              ],
            };
          },
          run: async () => {
            throw new Error("template must not call the judge");
          },
          submit: async () => {
            throw new Error("template must not call the judge");
          },
        }),
        writeStdout: (text) => {
          stdout += text;
        },
        writeStderr: () => {},
      },
    );

    expect(exitCode).toBe(0);
    expect(receivedSlug).toBe("two-sum");
    expect(stdout).toBe(expected);
  });

  test("returns the selected template with stable problem identity as one JSON envelope", async () => {
    let stdout = "";
    let authenticationChecked = false;
    let judgeCalled = false;
    const exitCode = await runCli(
      ["template", "two-sum", "--lang=typescript", "--format=json"],
      {
        env: {},
        createProvider: () => ({
          validateSession: async () => {
            authenticationChecked = true;
            throw new Error("template must not require authentication");
          },
          getProblem: async () => normalizedProblem,
          run: async () => {
            judgeCalled = true;
            throw new Error("template must not call the judge");
          },
          submit: async () => {
            judgeCalled = true;
            throw new Error("template must not call the judge");
          },
        }),
        writeStdout: (text) => {
          stdout += text;
        },
        writeStderr: () => {
          throw new Error("stderr must stay empty in JSON mode");
        },
      },
    );

    expect(exitCode).toBe(0);
    expect(authenticationChecked).toBe(false);
    expect(judgeCalled).toBe(false);
    expect(stdout.split("\n").filter(Boolean)).toHaveLength(1);
    expect(JSON.parse(stdout)).toEqual({
      schema: "lc-cli.response/v1",
      ok: true,
      command: "template",
      data: {
        ref: "leetcode:two-sum",
        title: "Two Sum",
        titleSlug: "two-sum",
        lang: "TypeScript",
        langSlug: "typescript",
        code: "function twoSum() {}",
      },
    });
  });

  test("requires an explicit template language before provider access", async () => {
    let stdout = "";
    let providerCreated = false;
    const exitCode = await runCli(
      ["template", "two-sum", "--format=json"],
      {
        env: {},
        createProvider: () => {
          providerCreated = true;
          throw new Error("missing --lang must fail before provider access");
        },
        writeStdout: (text) => {
          stdout += text;
        },
        writeStderr: () => {},
      },
    );

    expect(exitCode).toBe(2);
    expect(providerCreated).toBe(false);
    expect(JSON.parse(stdout)).toMatchObject({
      ok: false,
      command: "template",
      error: {
        code: "INVALID_USAGE",
        message: "Missing required option --lang.",
      },
    });
  });

  test("rejects a template language that the problem does not advertise", async () => {
    let stdout = "";
    const exitCode = await runCli(
      ["template", "two-sum", "--lang", "cpp", "--format=json"],
      {
        env: {},
        createProvider: () => ({
          validateSession: async () => {
            throw new Error("unused provider operation");
          },
          getProblem: async () => normalizedProblem,
          run: async () => {
            throw new Error("unused provider operation");
          },
          submit: async () => {
            throw new Error("unused provider operation");
          },
        }),
        writeStdout: (text) => {
          stdout += text;
        },
        writeStderr: () => {},
      },
    );

    expect(exitCode).toBe(2);
    expect(JSON.parse(stdout)).toMatchObject({
      ok: false,
      command: "template",
      error: {
        code: "INVALID_USAGE",
        details: {
          language: "cpp",
          availableLanguages: ["typescript"],
        },
      },
    });
  });

  test.each([
    ["no snippets", []],
    [
      "empty selected snippet",
      [{ lang: "TypeScript", langSlug: "typescript", code: " \n\t" }],
    ],
  ])("reports %s as an unavailable remote template", async (_label, codeSnippets) => {
    let stdout = "";
    const exitCode = await runCli(
      ["template", "two-sum", "--lang", "typescript", "--format=json"],
      {
        env: {},
        createProvider: () => ({
          validateSession: async () => {
            throw new Error("unused provider operation");
          },
          getProblem: async () => ({ ...normalizedProblem, codeSnippets }),
          run: async () => {
            throw new Error("unused provider operation");
          },
          submit: async () => {
            throw new Error("unused provider operation");
          },
        }),
        writeStdout: (text) => {
          stdout += text;
        },
        writeStderr: () => {},
      },
    );

    expect(exitCode).toBe(4);
    expect(JSON.parse(stdout)).toMatchObject({
      ok: false,
      command: "template",
      error: { code: "REMOTE_SCHEMA_ERROR" },
    });
  });

  test("blocks submit without --yes before file or network access", async () => {
    let stdout = "";
    let fileRead = false;
    let providerCreated = false;
    const exitCode = await runCli(
      [
        "submit",
        "missing.ts",
        "--slug",
        "two-sum",
        "--lang",
        "typescript",
        "--format",
        "json",
      ],
      {
        env: {},
        writeStdout: (text) => {
          stdout += text;
        },
        writeStderr: () => {},
        readTextFile: async () => {
          fileRead = true;
          return "";
        },
        createProvider: () => {
          providerCreated = true;
          throw new Error("must not create provider");
        },
      },
    );

    expect(exitCode).toBe(2);
    expect(fileRead).toBe(false);
    expect(providerCreated).toBe(false);
    expect(JSON.parse(stdout)).toMatchObject({
      ok: false,
      error: { code: "INVALID_USAGE" },
    });
  });

  test("uses config credentials when running through the real provider boundary", async () => {
    const problem = await fixture("problem-two-sum.json");
    const accepted = await fixture("judge-accepted.json");
    let runBody: Record<string, unknown> | undefined;
    let runCookie = "";
    const origin = await startServer(async (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/graphql") {
        return Response.json(problem);
      }
      if (path.endsWith("/interpret_solution/")) {
        runCookie = request.headers.get("cookie") ?? "";
        runBody = (await request.json()) as Record<string, unknown>;
        return Response.json({ interpret_id: "cli-run" });
      }
      return Response.json(accepted);
    });
    const credentialStore = new MemoryCredentialStore();
    credentialStore.resolved = {
      credentials: { session: "config-session", csrfToken: "config-csrf" },
      source: "config",
      writable: true,
    };
    let stdout = "";
    const exitCode = await runCli(
      ["run", "solution.ts", "--slug", "two-sum", "--lang", "typescript", "--format=json"],
      {
        env: {},
        credentialStore,
        createProvider: (options) =>
          new LeetCodeProvider({
            ...options,
            origin,
            unsafeAllowCustomJudgeOrigin: true,
          }),
        readTextFile: async () => "function twoSum() { return [0, 1]; }",
        writeStdout: (text) => {
          stdout += text;
        },
        writeStderr: () => {},
      },
    );

    expect(exitCode).toBe(0);
    expect(runBody).toMatchObject({
      data_input: "[2,7,11,15]\n9",
      lang: "typescript",
      question_id: "1",
    });
    expect(runCookie).toBe(
      "LEETCODE_SESSION=config-session; csrftoken=config-csrf",
    );
    expect(JSON.parse(stdout)).toMatchObject({
      ok: true,
      command: "run",
      data: { id: "cli-run", accepted: true },
    });
  });

  test("keeps a valid non-accepted verdict in data and exits 10", async () => {
    const problem = await fixture("problem-two-sum.json");
    const origin = await startServer((request) => {
      const path = new URL(request.url).pathname;
      if (path === "/graphql") {
        return Response.json(problem);
      }
      if (path.endsWith("/submit/")) {
        return Response.json({ submission_id: "wrong" });
      }
      return Response.json({
        state: "SUCCESS",
        status_code: 11,
        status_msg: "Wrong Answer",
        total_correct: 1,
        total_testcases: 2,
      });
    });
    let stdout = "";
    const exitCode = await runCli(
      [
        "submit",
        "solution.ts",
        "--slug",
        "two-sum",
        "--lang",
        "typescript",
        "--yes",
        "--format=json",
      ],
      {
        env: {
          LEETCODE_SESSION: "session",
          LEETCODE_CSRF_TOKEN: "csrf",
        },
        createProvider: (options) =>
          new LeetCodeProvider({
            ...options,
            origin,
            unsafeAllowCustomJudgeOrigin: true,
          }),
        readTextFile: async () => "return [];",
        writeStdout: (text) => {
          stdout += text;
        },
        writeStderr: () => {},
      },
    );

    expect(exitCode).toBe(10);
    expect(JSON.parse(stdout)).toMatchObject({
      ok: true,
      data: { accepted: false, statusMessage: "Wrong Answer" },
    });
  });

  test("records the exact source and account around the remote submission lifecycle", async () => {
    const database = new Database(":memory:");
    const attemptStore = new SqliteAttemptStore({ database });
    const sourceCode = "export function twoSum() { return [0, 1]; }\n";
    const lifecycle: string[] = [];
    let stdout = "";

    const exitCode = await runCli(
      [
        "submit",
        "src/temp/two-sum.ts",
        "--slug",
        "two-sum",
        "--lang",
        "typescript",
        "--yes",
        "--format=json",
      ],
      {
        env: {
          LEETCODE_SESSION: "session",
          LEETCODE_CSRF_TOKEN: "csrf",
        },
        readTextFile: async () => sourceCode,
        createAttemptStore: () => attemptStore,
        createProvider: () => ({
          validateSession: async () => {
            lifecycle.push("validate");
            return { username: "coder" };
          },
          getProblem: async () => normalizedProblem,
          run: async () => {
            throw new Error("unused run");
          },
          submit: async () => {
            throw new Error("submit wrapper must use start/wait");
          },
          startSubmission: async () => {
            lifecycle.push("start");
            return "tracked-submit";
          },
          waitForSubmission: async (submissionId) => {
            lifecycle.push(`wait:${submissionId}`);
            return acceptedSubmission;
          },
        }),
        writeStdout: (text) => {
          stdout += text;
        },
        writeStderr: () => {},
      },
    );

    expect(exitCode).toBe(0);
    expect(lifecycle).toEqual(["validate", "start", "wait:tracked-submit"]);
    expect(JSON.parse(stdout)).toMatchObject({
      ok: true,
      command: "submit",
      data: { id: "tracked-submit", accepted: true },
    });
    expect(attemptStore.latest("leetcode:two-sum", "coder")).toMatchObject({
      remoteSubmissionId: "tracked-submit",
      accountUsername: "coder",
      state: "completed",
      accepted: true,
      language: "typescript",
      sourcePath: expect.stringMatching(/src\/temp\/two-sum\.ts$/),
      sourceSnapshot: sourceCode,
      result: { id: "tracked-submit", accepted: true },
    });
    database.close();
  });

  test("keeps a durable unknown record when polling fails after remote creation", async () => {
    const database = new Database(":memory:");
    const attemptStore = new SqliteAttemptStore({ database });
    let stdout = "";
    const exitCode = await runCli(
      [
        "submit",
        "solution.ts",
        "--slug",
        "two-sum",
        "--lang",
        "typescript",
        "--yes",
        "--format=json",
      ],
      {
        env: {
          LEETCODE_SESSION: "session",
          LEETCODE_CSRF_TOKEN: "csrf",
        },
        readTextFile: async () => "return [];\n",
        createAttemptStore: () => attemptStore,
        createProvider: () => ({
          validateSession: async () => ({ username: "coder" }),
          getProblem: async () => normalizedProblem,
          run: async () => {
            throw new Error("unused run");
          },
          submit: async () => {
            throw new Error("submit wrapper must use start/wait");
          },
          startSubmission: async () => "poll-failed",
          waitForSubmission: async () => {
            throw new AppError("REMOTE_NETWORK_ERROR", "offline while polling");
          },
        }),
        writeStdout: (text) => {
          stdout += text;
        },
        writeStderr: () => {},
      },
    );

    expect(exitCode).toBe(4);
    expect(JSON.parse(stdout)).toMatchObject({
      ok: false,
      command: "submit",
      error: { code: "REMOTE_NETWORK_ERROR" },
    });
    expect(attemptStore.latest("leetcode:two-sum", "coder")).toMatchObject({
      remoteSubmissionId: "poll-failed",
      state: "unknown",
      accepted: null,
      errorCode: "REMOTE_NETWORK_ERROR",
    });
    database.close();
  });

  test("retains a prepared source without retrying an ambiguous Submit start", async () => {
    const database = new Database(":memory:");
    const attemptStore = new SqliteAttemptStore({ database });
    const sourceCode = "function twoSum() { return []; }\n";
    let starts = 0;
    let stdout = "";
    const exitCode = await runCli(
      [
        "submit",
        "solution.ts",
        "--slug",
        "two-sum",
        "--lang",
        "typescript",
        "--yes",
        "--format=json",
      ],
      {
        env: {
          LEETCODE_SESSION: "session",
          LEETCODE_CSRF_TOKEN: "csrf",
        },
        readTextFile: async () => sourceCode,
        createAttemptStore: () => attemptStore,
        createProvider: () => ({
          validateSession: async () => ({ username: "coder" }),
          getProblem: async () => normalizedProblem,
          run: async () => {
            throw new Error("unused run");
          },
          submit: async () => {
            throw new Error("submit wrapper must use start/wait");
          },
          startSubmission: async () => {
            starts += 1;
            throw new AppError(
              "SUBMISSION_START_UNKNOWN",
              "The request may have reached LeetCode.",
              { details: { safeToRetry: false } },
            );
          },
          waitForSubmission: async () => {
            throw new Error("an unknown start has no id to poll");
          },
        }),
        writeStdout: (text) => {
          stdout += text;
        },
        writeStderr: () => {},
      },
    );

    expect(exitCode).toBe(4);
    expect(starts).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject({
      ok: false,
      command: "submit",
      error: {
        code: "SUBMISSION_START_UNKNOWN",
        details: {
          safeToRetry: false,
          localAttemptId: expect.any(String),
        },
      },
    });
    expect(attemptStore.latest("leetcode:two-sum", "coder")).toMatchObject({
      remoteSubmissionId: null,
      state: "start_unknown",
      sourceSnapshot: sourceCode,
      errorCode: "SUBMISSION_START_UNKNOWN",
    });
    database.close();
  });

  test("writes structured usage errors only to stdout in JSON mode", async () => {
    let stdout = "";
    let stderr = "";
    const exitCode = await runCli(["unknown", "--format=json"], {
      env: {},
      writeStdout: (text) => {
        stdout += text;
      },
      writeStderr: (text) => {
        stderr += text;
      },
    });

    expect(exitCode).toBe(2);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({
      schema: "lc-cli.response/v1",
      ok: false,
      command: "unknown",
      error: {
        code: "INVALID_USAGE",
        message: "Unknown command 'unknown'.",
      },
    });
  });

  test("keeps command help machine-readable when JSON is requested", async () => {
    let stdout = "";
    const exitCode = await runCli(["submit", "--help", "--format=json"], {
      env: {},
      writeStdout: (text) => {
        stdout += text;
      },
      writeStderr: () => {},
    });

    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({
      schema: "lc-cli.response/v1",
      ok: true,
      command: "help",
      data: { command: "submit", usage: expect.stringContaining("--yes") },
    });
  });

  test("reports missing auth as a machine-readable domain status", async () => {
    const credentialStore = new MemoryCredentialStore();
    let stdout = "";
    const exitCode = await runCli(["auth", "status", "--format=json"], {
      env: {},
      credentialStore,
      writeStdout: (text) => {
        stdout += text;
      },
      writeStderr: () => {},
      createProvider: () => {
        throw new Error("missing credentials must not create a provider");
      },
    });

    expect(exitCode).toBe(3);
    expect(stdout.split("\n").filter(Boolean)).toHaveLength(1);
    expect(JSON.parse(stdout)).toEqual({
      schema: "lc-cli.response/v1",
      ok: true,
      command: "auth.status",
      data: {
        state: "missing",
        source: null,
        writable: true,
        username: null,
      },
    });
  });

  test("reports a validated identity and credential source", async () => {
    const credentialStore = new MemoryCredentialStore();
    credentialStore.resolved = {
      credentials: { session: "session", csrfToken: "csrf" },
      source: "config",
      writable: true,
    };
    let stdout = "";
    const exitCode = await runCli(["auth", "status", "--format=json"], {
      env: {},
      credentialStore,
      createProvider: (options) => {
        expect(options.credentials).toEqual({
          session: "session",
          csrfToken: "csrf",
        });
        return authOnlyProvider(async () => ({ username: "coder" }));
      },
      writeStdout: (text) => {
        stdout += text;
      },
      writeStderr: () => {},
    });

    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({
      ok: true,
      command: "auth.status",
      data: {
        state: "authenticated",
        source: "config",
        username: "coder",
      },
    });
  });

  test("keeps an auth network failure distinct from session expiry", async () => {
    const credentialStore = new MemoryCredentialStore();
    credentialStore.resolved = {
      credentials: { session: "session", csrfToken: "csrf" },
      source: "config",
      writable: true,
    };
    let stdout = "";
    const exitCode = await runCli(["auth", "status", "--format=json"], {
      env: {},
      credentialStore,
      createProvider: () =>
        authOnlyProvider(async () => {
          throw new AppError("REMOTE_NETWORK_ERROR", "offline");
        }),
      writeStdout: (text) => {
        stdout += text;
      },
      writeStderr: () => {},
    });

    expect(exitCode).toBe(4);
    expect(JSON.parse(stdout)).toMatchObject({
      ok: false,
      command: "auth.status",
      error: { code: "REMOTE_NETWORK_ERROR" },
    });
  });

  test("reports a rejected session as an expired domain status", async () => {
    const credentialStore = new MemoryCredentialStore();
    credentialStore.resolved = {
      credentials: { session: "expired-session", csrfToken: "expired-csrf" },
      source: "config",
      writable: true,
    };
    let stdout = "";
    const exitCode = await runCli(["auth", "status", "--format=json"], {
      env: {},
      credentialStore,
      createProvider: () =>
        authOnlyProvider(async () => {
          throw new AppError("AUTH_EXPIRED", "expired");
        }),
      writeStdout: (text) => {
        stdout += text;
      },
      writeStderr: () => {},
    });

    expect(exitCode).toBe(3);
    expect(JSON.parse(stdout)).toMatchObject({
      ok: true,
      command: "auth.status",
      data: {
        state: "expired",
        source: "config",
        writable: true,
        username: null,
      },
    });
  });

  test("browser login validates before atomically saving credentials", async () => {
    const credentialStore = new MemoryCredentialStore();
    const order: string[] = [];
    let stdout = "";
    let stderr = "";
    const secretSession = "browser-secret-session";
    const secretCsrf = "browser-secret-csrf";
    const originalSave = credentialStore.save.bind(credentialStore);
    credentialStore.save = async (credentials, username) => {
      order.push("save");
      await originalSave(credentials, username);
    };

    const exitCode = await runCli(["auth", "login"], {
      env: {},
      credentialStore,
      isInteractive: true,
      createProvider: (options) =>
        authOnlyProvider(async () => {
          order.push("validate");
          expect(options.credentials).toEqual({
            session: secretSession,
            csrfToken: secretCsrf,
          });
          return { username: "coder" };
        }),
      createBrowserAuthDriver: () => ({
        acquireCredentials: async (options) => {
          order.push("browser");
          const credentials = {
            session: secretSession,
            csrfToken: secretCsrf,
          };
          const viewer = await options.validate(credentials);
          return { credentials, viewer };
        },
      }),
      writeStdout: (text) => {
        stdout += text;
      },
      writeStderr: (text) => {
        stderr += text;
      },
    });

    expect(exitCode).toBe(0);
    expect(order).toEqual(["browser", "validate", "save"]);
    expect(credentialStore.saved).toEqual([
      {
        credentials: { session: secretSession, csrfToken: secretCsrf },
        username: "coder",
      },
    ]);
    expect(stdout).toContain("Authenticated as coder");
    expect(`${stdout}${stderr}`).not.toContain(secretSession);
    expect(`${stdout}${stderr}`).not.toContain(secretCsrf);
  });

  test("does not open a browser when stored credentials are already valid", async () => {
    const credentialStore = new MemoryCredentialStore();
    credentialStore.resolved = {
      credentials: { session: "session", csrfToken: "csrf" },
      source: "config",
      writable: true,
    };
    let browserCreated = false;
    let stdout = "";
    const exitCode = await runCli(["auth", "login"], {
      env: {},
      credentialStore,
      isInteractive: false,
      createProvider: () =>
        authOnlyProvider(async () => ({ username: "coder" })),
      createBrowserAuthDriver: () => {
        browserCreated = true;
        throw new Error("browser must not be created");
      },
      writeStdout: (text) => {
        stdout += text;
      },
      writeStderr: () => {},
    });

    expect(exitCode).toBe(0);
    expect(browserCreated).toBe(false);
    expect(stdout).toContain("No credentials were changed");
  });

  test("explains how to remove an explicitly empty environment override before login", async () => {
    let browserCreated = false;
    let stderr = "";
    const exitCode = await runCli(["auth", "login"], {
      env: {
        LEETCODE_SESSION: "",
        LEETCODE_CSRF_TOKEN: "",
      },
      isInteractive: true,
      createProvider: () => {
        throw new Error("malformed environment credentials must not be validated");
      },
      createBrowserAuthDriver: () => {
        browserCreated = true;
        throw new Error("browser must not be created");
      },
      writeStdout: () => {},
      writeStderr: (text) => {
        stderr += text;
      },
    });

    expect(exitCode).toBe(2);
    expect(browserCreated).toBe(false);
    expect(stderr).toContain(
      "Unset LEETCODE_SESSION and LEETCODE_CSRF_TOKEN before browser login",
    );
  });

  test("force login bypasses and replaces a damaged stored record", async () => {
    const saved: Array<{
      credentials: LeetCodeCredentials;
      username: string | null;
    }> = [];
    let loads = 0;
    const credentialStore: CredentialStore = {
      async load() {
        loads += 1;
        throw new AppError("AUTH_STORE_ERROR", "damaged record");
      },
      async save(credentials, username) {
        saved.push({ credentials, username });
      },
      async clear() {
        return false;
      },
      hasEnvironmentOverride() {
        return false;
      },
    };
    const credentials = {
      session: "replacement-session",
      csrfToken: "replacement-csrf",
    };

    const exitCode = await runCli(["auth", "login", "--force"], {
      env: {},
      credentialStore,
      isInteractive: true,
      createProvider: () =>
        authOnlyProvider(async () => ({ username: "coder" })),
      createBrowserAuthDriver: () => ({
        acquireCredentials: async (options) => ({
          credentials,
          viewer: await options.validate(credentials),
        }),
      }),
      writeStdout: () => {},
      writeStderr: () => {},
    });

    expect(exitCode).toBe(0);
    expect(loads).toBe(0);
    expect(saved).toEqual([{ credentials, username: "coder" }]);
  });

  test("logout only clears local config state", async () => {
    const credentialStore = new MemoryCredentialStore();
    credentialStore.resolved = {
      credentials: { session: "session", csrfToken: "csrf" },
      source: "config",
      writable: true,
    };
    let stdout = "";
    const exitCode = await runCli(["auth", "logout", "--format=json"], {
      env: {},
      credentialStore,
      writeStdout: (text) => {
        stdout += text;
      },
      writeStderr: () => {},
    });

    expect(exitCode).toBe(0);
    expect(credentialStore.clears).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject({
      ok: true,
      command: "auth.logout",
      data: {
        cleared: true,
        source: "config",
        serverSessionRevoked: false,
      },
    });
  });

  test("rejects an unavailable language before calling the remote judge", async () => {
    const problem = (await fixture("problem-two-sum.json")) as {
      data: { question: Record<string, unknown> };
    };
    problem.data.question.codeSnippets = [
      { lang: "Python3", langSlug: "python3", code: "class Solution: pass" },
    ];
    const origin = await startServer(() => Response.json(problem));
    let judgeCalled = false;
    let stdout = "";
    const exitCode = await runCli(
      ["run", "solution.ts", "--slug", "two-sum", "--lang", "typescript", "--format=json"],
      {
        env: {
          LEETCODE_SESSION: "session",
          LEETCODE_CSRF_TOKEN: "csrf",
        },
        readTextFile: async () => "return [];",
        createProvider: (options) => {
          const provider = new LeetCodeProvider({
            ...options,
            origin,
            unsafeAllowCustomJudgeOrigin: true,
          });
          return {
            validateSession: () => provider.validateSession(),
            getProblem: (slug) => provider.getProblem(slug),
            run: async (request) => {
              judgeCalled = true;
              return provider.run(request);
            },
            submit: (request) => provider.submit(request),
          };
        },
        writeStdout: (text) => {
          stdout += text;
        },
        writeStderr: () => {},
      },
    );

    expect(exitCode).toBe(2);
    expect(judgeCalled).toBe(false);
    expect(JSON.parse(stdout)).toMatchObject({
      ok: false,
      error: {
        code: "INVALID_USAGE",
        details: { availableLanguages: ["python3"] },
      },
    });
  });
});
