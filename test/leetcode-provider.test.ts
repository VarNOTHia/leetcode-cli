import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, test } from "vitest";
import { AppError } from "../src/errors.ts";
import { LeetCodeProvider } from "../src/leetcode-provider.ts";
import {
  closeTestHttpServers,
  startTestHttpServer,
  type TestHttpServer,
  type TestRequestHandler,
} from "./http-test-server.ts";

const servers: TestHttpServer[] = [];

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status });
}

async function startServer(
  handler: TestRequestHandler,
): Promise<{ origin: string }> {
  const server = await startTestHttpServer(handler);
  servers.push(server);
  return { origin: server.origin };
}

async function fixture(name: string): Promise<unknown> {
  return JSON.parse(
    await readFile(new URL(`./fixtures/${name}`, import.meta.url), "utf8"),
  ) as unknown;
}

afterEach(async () => {
  await closeTestHttpServers(servers);
});

describe("LeetCodeProvider", () => {
  test("loads and normalizes a public problem through GraphQL", async () => {
    const problemResponse = await fixture("problem-two-sum.json");
    const { origin } = await startServer(async (request) => {
      expect(new URL(request.url).pathname).toBe("/graphql");
      expect(request.method).toBe("POST");
      const body = (await request.json()) as {
        operationName: string;
        variables: { titleSlug: string };
      };
      expect(body.operationName).toBe("questionData");
      expect(body.variables.titleSlug).toBe("two-sum");
      expect(request.headers.get("cookie")).toBeNull();
      return json(problemResponse);
    });

    const provider = new LeetCodeProvider({ origin });
    const problem = await provider.getProblem("two-sum");

    expect(problem.ref).toBe("leetcode:two-sum");
    expect(problem.questionId).toBe("1");
    expect(problem.codeSnippets[0]?.langSlug).toBe("typescript");
    expect(problem.metadata).toEqual({
      name: "twoSum",
      params: [
        { name: "nums", type: "integer[]" },
        { name: "target", type: "integer" },
      ],
      return: { type: "integer[]" },
    });
  });

  test("uses configured authentication when loading an account-visible problem", async () => {
    const problemResponse = await fixture("problem-two-sum.json");
    const { origin } = await startServer((request) => {
      expect(request.headers.get("cookie")).toBe(
        "LEETCODE_SESSION=session; csrftoken=csrf",
      );
      expect(request.headers.get("x-csrftoken")).toBe("csrf");
      return json(problemResponse);
    });
    const provider = new LeetCodeProvider({
      origin,
      credentials: { session: "session", csrfToken: "csrf" },
      unsafeAllowCustomJudgeOrigin: true,
    });

    const problem = await provider.getProblem("two-sum");

    expect(problem.title).toBe("Two Sum");
  });

  test("validates the session with userStatus instead of an anonymous resource", async () => {
    const { origin } = await startServer(async (request) => {
      expect(new URL(request.url).pathname).toBe("/graphql");
      expect(request.headers.get("cookie")).toBe(
        "LEETCODE_SESSION=session; csrftoken=csrf",
      );
      expect(request.headers.get("x-csrftoken")).toBe("csrf");
      const body = (await request.json()) as {
        operationName: string;
        query: string;
      };
      expect(body.operationName).toBe("globalData");
      expect(body.query).toContain("userStatus");
      return json({
        data: { userStatus: { isSignedIn: true, username: "coder" } },
      });
    });
    const provider = new LeetCodeProvider({
      origin,
      credentials: { session: "session", csrfToken: "csrf" },
      unsafeAllowCustomJudgeOrigin: true,
    });

    await expect(provider.validateSession()).resolves.toEqual({
      username: "coder",
    });
  });

  test("maps an anonymous userStatus result to an expired session", async () => {
    const { origin } = await startServer(() =>
      json({
        data: { userStatus: { isSignedIn: false, username: null } },
      }),
    );
    const provider = new LeetCodeProvider({
      origin,
      credentials: { session: "session", csrfToken: "csrf" },
      unsafeAllowCustomJudgeOrigin: true,
    });

    await expect(provider.validateSession()).rejects.toMatchObject({
      code: "AUTH_EXPIRED",
      exitCode: 3,
    });
  });

  test("does not misclassify a session validation network failure as expiry", async () => {
    const provider = new LeetCodeProvider({
      credentials: { session: "session", csrfToken: "csrf" },
      fetch: (async () => {
        throw new Error("offline");
      }) as unknown as typeof globalThis.fetch,
    });

    await expect(provider.validateSession()).rejects.toMatchObject({
      code: "REMOTE_NETWORK_ERROR",
      exitCode: 4,
    });
  });

  test("retries a throttled run start, then polls to a terminal result", async () => {
    const pending = await fixture("judge-pending.json");
    const accepted = await fixture("judge-accepted.json");
    let starts = 0;
    let polls = 0;
    const sleeps: number[] = [];
    const { origin } = await startServer(async (request) => {
      const url = new URL(request.url);
      expect(request.headers.get("cookie")).toBe(
        "LEETCODE_SESSION=session-redacted; csrftoken=csrf-redacted",
      );
      expect(request.headers.get("x-csrftoken")).toBe("csrf-redacted");

      if (url.pathname === "/problems/two-sum/interpret_solution/") {
        starts += 1;
        const body = (await request.json()) as Record<string, unknown>;
        expect(body).toMatchObject({
          data_input: "[2,7,11,15]\n9",
          lang: "typescript",
          question_id: "1",
        });
        return starts === 1
          ? json({ error: "You need to wait before running again." })
          : json({ interpret_id: "run-123" });
      }

      if (url.pathname === "/submissions/detail/run-123/check/") {
        polls += 1;
        return json(polls === 1 ? pending : accepted);
      }

      return new Response("not found", { status: 404 });
    });

    const provider = new LeetCodeProvider({
      origin,
      credentials: {
        session: "session-redacted",
        csrfToken: "csrf-redacted",
      },
      unsafeAllowCustomJudgeOrigin: true,
      polling: {
        initialDelayMs: 5,
        maxDelayMs: 20,
        maxAttempts: 4,
        startMaxAttempts: 3,
      },
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds);
      },
    });

    const result = await provider.run({
      titleSlug: "two-sum",
      questionId: "1",
      language: "typescript",
      sourceCode: "function twoSum() { return [0, 1]; }",
      input: "[2,7,11,15]\n9",
    });

    expect(starts).toBe(2);
    expect(polls).toBe(2);
    expect(sleeps).toEqual([5, 5]);
    expect(result.id).toBe("run-123");
    expect(result.accepted).toBe(true);
    expect(result.statusMessage).toBe("Accepted");
    expect(result.memory).toBe(45200000);
  });

  test("starts a submission and returns a normalized verdict", async () => {
    const accepted = await fixture("judge-accepted.json");
    const { origin } = await startServer(async (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/problems/two-sum/submit/") {
        const body = (await request.json()) as Record<string, unknown>;
        expect(body).toMatchObject({
          lang: "typescript",
          question_id: "1",
          typed_code: "const answer = 42;",
        });
        return json({ submission_id: 456 });
      }
      if (url.pathname === "/submissions/detail/456/check/") {
        return json(accepted);
      }
      return new Response("not found", { status: 404 });
    });

    const provider = new LeetCodeProvider({
      origin,
      credentials: { session: "s", csrfToken: "c" },
      unsafeAllowCustomJudgeOrigin: true,
      sleep: async () => {},
    });

    const result = await provider.submit({
      titleSlug: "two-sum",
      questionId: "1",
      language: "typescript",
      sourceCode: "const answer = 42;",
    });

    expect(result.id).toBe("456");
    expect(result.kind).toBe("submit");
    expect(result.accepted).toBe(true);
  });

  test("exposes the remote submission id before polling begins", async () => {
    const accepted = await fixture("judge-accepted.json");
    let polls = 0;
    const { origin } = await startServer((request) => {
      const path = new URL(request.url).pathname;
      if (path === "/problems/two-sum/submit/") {
        return json({ submission_id: "persist-first" });
      }
      if (path === "/submissions/detail/persist-first/check/") {
        polls += 1;
        return json(accepted);
      }
      return new Response("not found", { status: 404 });
    });
    const provider = new LeetCodeProvider({
      origin,
      credentials: { session: "s", csrfToken: "c" },
      unsafeAllowCustomJudgeOrigin: true,
      sleep: async () => {},
    });

    const id = await provider.startSubmission({
      titleSlug: "two-sum",
      questionId: "1",
      language: "typescript",
      sourceCode: "return [];",
    });

    expect(id).toBe("persist-first");
    expect(polls).toBe(0);
    const verdict = await provider.waitForSubmission(id);
    expect(polls).toBe(1);
    expect(verdict).toMatchObject({
      kind: "submit",
      id: "persist-first",
      accepted: true,
    });
  });

  test("rejects remote judge calls before the network when credentials are absent", async () => {
    let called = false;
    const { origin } = await startServer(() => {
      called = true;
      return json({});
    });
    const provider = new LeetCodeProvider({ origin });

    await expect(
      provider.submit({
        titleSlug: "two-sum",
        questionId: "1",
        language: "typescript",
        sourceCode: "",
      }),
    ).rejects.toMatchObject({ code: "AUTH_REQUIRED", exitCode: 3 });
    expect(called).toBe(false);
  });

  test("maps an expired session without leaking credentials", async () => {
    const secretSession = "do-not-leak-session";
    const secretCsrf = "do-not-leak-csrf";
    const { origin } = await startServer(() =>
      new Response("<html>login</html>", {
        status: 403,
        headers: { "content-type": "text/html" },
      }),
    );
    const provider = new LeetCodeProvider({
      origin,
      credentials: { session: secretSession, csrfToken: secretCsrf },
      unsafeAllowCustomJudgeOrigin: true,
    });

    let caught: unknown;
    try {
      await provider.run({
        titleSlug: "two-sum",
        questionId: "1",
        language: "typescript",
        sourceCode: "",
        input: "",
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AppError);
    expect(caught).toMatchObject({ code: "AUTH_EXPIRED", exitCode: 3 });
    expect(JSON.stringify(caught)).not.toContain(secretSession);
    expect(JSON.stringify(caught)).not.toContain(secretCsrf);
  });

  test("fails closed on malformed GraphQL responses", async () => {
    const { origin } = await startServer(() =>
      json({ data: { question: 123 } }),
    );
    const provider = new LeetCodeProvider({ origin });

    await expect(provider.getProblem("two-sum")).rejects.toMatchObject({
      code: "REMOTE_SCHEMA_ERROR",
      exitCode: 4,
    });
  });

  test("stops polling after the configured bound", async () => {
    const pending = await fixture("judge-pending.json");
    let polls = 0;
    const { origin } = await startServer((request) => {
      const path = new URL(request.url).pathname;
      if (path.endsWith("/interpret_solution/")) {
        return json({ interpret_id: "never-finishes" });
      }
      polls += 1;
      return json(pending);
    });
    const provider = new LeetCodeProvider({
      origin,
      credentials: { session: "s", csrfToken: "c" },
      unsafeAllowCustomJudgeOrigin: true,
      polling: {
        initialDelayMs: 1,
        maxDelayMs: 2,
        maxAttempts: 3,
        startMaxAttempts: 1,
      },
      sleep: async () => {},
    });

    await expect(
      provider.run({
        titleSlug: "two-sum",
        questionId: "1",
        language: "typescript",
        sourceCode: "",
        input: "",
      }),
    ).rejects.toMatchObject({ code: "JUDGE_TIMEOUT", exitCode: 4 });
    expect(polls).toBe(3);
  });

  test("reports persistent start throttling as rate limiting", async () => {
    let starts = 0;
    const { origin } = await startServer(() => {
      starts += 1;
      return json({ error: "Please wait before submitting again." });
    });
    const provider = new LeetCodeProvider({
      origin,
      credentials: { session: "s", csrfToken: "c" },
      unsafeAllowCustomJudgeOrigin: true,
      polling: {
        initialDelayMs: 1,
        maxDelayMs: 2,
        maxAttempts: 1,
        startMaxAttempts: 3,
      },
      sleep: async () => {},
    });

    await expect(
      provider.submit({
        titleSlug: "two-sum",
        questionId: "1",
        language: "typescript",
        sourceCode: "",
      }),
    ).rejects.toMatchObject({ code: "RATE_LIMITED", exitCode: 4 });
    expect(starts).toBe(3);
  });

  test("never retries an ambiguous Submit transport failure", async () => {
    let starts = 0;
    const { origin } = await startServer(() => {
      starts += 1;
      return starts === 1
        ? new Response("upstream failed", { status: 500 })
        : json({ submission_id: "would-be-duplicate" });
    });
    const provider = new LeetCodeProvider({
      origin,
      credentials: { session: "s", csrfToken: "c" },
      unsafeAllowCustomJudgeOrigin: true,
      polling: {
        initialDelayMs: 1,
        maxDelayMs: 2,
        maxAttempts: 1,
        startMaxAttempts: 3,
      },
      sleep: async () => {},
    });

    await expect(
      provider.startSubmission({
        titleSlug: "two-sum",
        questionId: "1",
        language: "typescript",
        sourceCode: "return [];",
      }),
    ).rejects.toMatchObject({
      code: "SUBMISSION_START_UNKNOWN",
      exitCode: 4,
      details: { originalCode: "REMOTE_HTTP_ERROR", safeToRetry: false },
    });
    expect(starts).toBe(1);
  });

  test("treats a successful Submit response without an id as ambiguous", async () => {
    let starts = 0;
    const { origin } = await startServer(() => {
      starts += 1;
      return json({ state: "queued" });
    });
    const provider = new LeetCodeProvider({
      origin,
      credentials: { session: "s", csrfToken: "c" },
      unsafeAllowCustomJudgeOrigin: true,
      polling: { startMaxAttempts: 3 },
      sleep: async () => {},
    });

    await expect(
      provider.startSubmission({
        titleSlug: "two-sum",
        questionId: "1",
        language: "typescript",
        sourceCode: "return [];",
      }),
    ).rejects.toMatchObject({
      code: "SUBMISSION_START_UNKNOWN",
      details: { safeToRetry: false },
    });
    expect(starts).toBe(1);
  });

  test("refuses to send credentials to a custom origin by default", () => {
    expect(
      () =>
        new LeetCodeProvider({
          origin: "http://127.0.0.1:12345",
          credentials: { session: "s", csrfToken: "c" },
        }),
    ).toThrow(
      expect.objectContaining({ code: "INVALID_USAGE", exitCode: 2 }),
    );
  });

  test("retries a transient poll rate limit and honors Retry-After", async () => {
    const accepted = await fixture("judge-accepted.json");
    let polls = 0;
    const sleeps: number[] = [];
    const { origin } = await startServer((request) => {
      const path = new URL(request.url).pathname;
      if (path.endsWith("/interpret_solution/")) {
        return json({ interpret_id: "retry-poll" });
      }
      polls += 1;
      if (polls === 1) {
        return new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "0" },
        });
      }
      return json(accepted);
    });
    const provider = new LeetCodeProvider({
      origin,
      credentials: { session: "s", csrfToken: "c" },
      unsafeAllowCustomJudgeOrigin: true,
      polling: {
        initialDelayMs: 5,
        maxDelayMs: 20,
        maxAttempts: 3,
        startMaxAttempts: 1,
      },
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds);
      },
    });

    const result = await provider.run({
      titleSlug: "two-sum",
      questionId: "1",
      language: "typescript",
      sourceCode: "",
      input: "",
    });

    expect(result.accepted).toBe(true);
    expect(polls).toBe(2);
    expect(sleeps).toEqual([0]);
  });

  test("rejects a terminal state that has no verdict fields", async () => {
    const { origin } = await startServer((request) => {
      const path = new URL(request.url).pathname;
      if (path.endsWith("/submit/")) {
        return json({ submission_id: "empty-terminal" });
      }
      return json({ state: "SUCCESS" });
    });
    const provider = new LeetCodeProvider({
      origin,
      credentials: { session: "s", csrfToken: "c" },
      unsafeAllowCustomJudgeOrigin: true,
      sleep: async () => {},
    });

    await expect(
      provider.submit({
        titleSlug: "two-sum",
        questionId: "1",
        language: "typescript",
        sourceCode: "",
      }),
    ).rejects.toMatchObject({ code: "REMOTE_SCHEMA_ERROR", exitCode: 4 });
  });
});
