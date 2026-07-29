import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, test } from "vitest";
import { AppError } from "../src/errors.ts";
import {
  BUILTIN_STUDY_PLANS,
  LeetCodeStudyPlanProvider,
} from "../src/study-plan-provider.ts";
import {
  closeTestHttpServers,
  startTestHttpServer,
  type TestHttpServer,
  type TestRequestHandler,
} from "./http-test-server.ts";

const servers: TestHttpServer[] = [];

function json(value: unknown, status = 200, headers?: HeadersInit): Response {
  return Response.json(
    value,
    headers === undefined ? { status } : { status, headers },
  );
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

describe("LeetCodeStudyPlanProvider", () => {
  test("exposes only the three built-in public plans in product order", () => {
    const provider = new LeetCodeStudyPlanProvider({
      fetch: (() => {
        throw new Error("should not fetch");
      }) as unknown as typeof globalThis.fetch,
    });

    const plans = provider.listPlans();
    expect(plans).toEqual([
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
    ]);

    plans[0]!.name = "changed by caller";
    expect(provider.listPlans()[0]?.name).toBe("LeetCode 75");
    expect(BUILTIN_STUDY_PLANS).toHaveLength(3);
  });

  test("loads an anonymous Study Plan and preserves section and question order", async () => {
    const response = await fixture("study-plan-leetcode-75.json");
    const { origin } = await startServer(async (request) => {
      expect(new URL(request.url).pathname).toBe("/graphql");
      expect(request.method).toBe("POST");
      expect(request.headers.get("cookie")).toBeNull();
      expect(request.headers.get("authorization")).toBeNull();
      expect(request.headers.get("referer")).toBe(
        `${origin}/studyplan/leetcode-75/`,
      );
      const body = (await request.json()) as {
        operationName: string;
        variables: { slug: string };
        query: string;
      };
      expect(body.operationName).toBe("studyPlanV2Detail");
      expect(body.variables).toEqual({ slug: "leetcode-75" });
      expect(body.query).toContain("planSubGroups");
      return json(response);
    });
    const provider = new LeetCodeStudyPlanProvider({
      origin,
      unsafeAllowCustomOrigin: true,
    });

    const plan = await provider.getPlan("leetcode-75");

    expect(plan).toMatchObject({
      provider: "leetcode",
      slug: "leetcode-75",
      name: "LeetCode 75",
      premiumOnly: false,
    });
    expect(plan.sections.map(({ slug, order }) => ({ slug, order }))).toEqual([
      { slug: "array-string", order: 0 },
      { slug: "two-pointers", order: 1 },
    ]);
    expect(plan.sections[0]?.questions.map(({ titleSlug, order }) => ({
      titleSlug,
      order,
    }))).toEqual([
      { titleSlug: "merge-strings-alternately", order: 0 },
      { titleSlug: "greatest-common-divisor-of-strings", order: 1 },
    ]);
    expect(plan.sections[0]?.questions[0]).toMatchObject({
      ref: "leetcode:merge-strings-alternately",
      frontendId: "1768",
      difficulty: "Easy",
      topicTags: [
        { name: "Two Pointers", slug: "two-pointers" },
        { name: "String", slug: "string" },
      ],
    });
    expect(plan.sections[0]?.questions[1]?.frontendId).toBe("1071");
    expect(plan.sections[0]?.questions[1]?.topicTags).toEqual([]);
  });

  test("caches successful responses, clones values, refreshes, and invalidates", async () => {
    const response = await fixture("study-plan-leetcode-75.json");
    let requests = 0;
    const { origin } = await startServer(() => {
      requests += 1;
      return json(response);
    });
    const provider = new LeetCodeStudyPlanProvider({
      origin,
      unsafeAllowCustomOrigin: true,
    });

    const [first, concurrent] = await Promise.all([
      provider.getPlan("leetcode-75"),
      provider.getPlan("leetcode-75"),
    ]);
    first.sections[0]!.name = "caller mutation";

    expect(requests).toBe(1);
    expect(concurrent.sections[0]?.name).toBe("Array / String");
    expect((await provider.getPlan("leetcode-75")).sections[0]?.name).toBe(
      "Array / String",
    );
    expect(requests).toBe(1);

    await provider.refreshPlan("leetcode-75");
    expect(requests).toBe(2);

    provider.invalidate("leetcode-75");
    await provider.getPlan("leetcode-75");
    expect(requests).toBe(3);

    provider.invalidate();
    await provider.getPlan("leetcode-75");
    expect(requests).toBe(4);
  });

  test("rejects unsupported plans before making a request", async () => {
    let called = false;
    const provider = new LeetCodeStudyPlanProvider({
      fetch: (async () => {
        called = true;
        return json({});
      }) as unknown as typeof globalThis.fetch,
    });

    await expect(provider.getPlan("not-a-plan")).rejects.toMatchObject({
      code: "INVALID_USAGE",
      exitCode: 2,
      details: {
        supported: ["leetcode-75", "top-interview-150", "top-100-liked"],
      },
    });
    expect(called).toBe(false);
  });

  test("keeps custom origins behind the explicit test escape hatch", () => {
    expect(
      () =>
        new LeetCodeStudyPlanProvider({
          origin: "http://127.0.0.1:12345",
        }),
    ).toThrow(expect.objectContaining({ code: "INVALID_USAGE", exitCode: 2 }));
  });

  test("fails closed on malformed and mismatched GraphQL responses", async () => {
    const responses = [
      { data: { studyPlanV2Detail: { slug: "leetcode-75" } } },
      {
        data: {
          studyPlanV2Detail: {
            slug: "top-100-liked",
            name: "Wrong plan",
            description: null,
            premiumOnly: false,
            planSubGroups: [],
          },
        },
      },
    ];
    const { origin } = await startServer(() => json(responses.shift()));
    const provider = new LeetCodeStudyPlanProvider({
      origin,
      unsafeAllowCustomOrigin: true,
    });

    await expect(provider.getPlan("leetcode-75")).rejects.toMatchObject({
      code: "REMOTE_SCHEMA_ERROR",
      exitCode: 4,
    });
    await expect(provider.getPlan("leetcode-75")).rejects.toMatchObject({
      code: "REMOTE_SCHEMA_ERROR",
      exitCode: 4,
    });
  });

  test("maps GraphQL rejection, HTTP rate limiting, and network timeout", async () => {
    const gql = await startServer(() =>
      json({ errors: [{ message: "Plan is temporarily unavailable" }] }),
    );
    const rejectedProvider = new LeetCodeStudyPlanProvider({
      origin: gql.origin,
      unsafeAllowCustomOrigin: true,
    });
    await expect(rejectedProvider.getPlan("leetcode-75")).rejects.toMatchObject({
      code: "REMOTE_REJECTED",
      exitCode: 4,
      details: { remoteMessage: "Plan is temporarily unavailable" },
    });

    const rateLimited = await startServer(() =>
      new Response("slow down", {
        status: 429,
        headers: { "retry-after": "3" },
      }),
    );
    const rateLimitedProvider = new LeetCodeStudyPlanProvider({
      origin: rateLimited.origin,
      unsafeAllowCustomOrigin: true,
    });
    await expect(rateLimitedProvider.getPlan("leetcode-75")).rejects.toMatchObject({
      code: "RATE_LIMITED",
      exitCode: 4,
      details: { retryAfter: "3" },
    });

    const timeoutProvider = new LeetCodeStudyPlanProvider({
      requestTimeoutMs: 5,
      fetch: ((_: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_, reject) => {
          const signal = init?.signal;
          if (signal?.aborted) {
            reject(signal.reason);
            return;
          }
          signal?.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        })) as typeof globalThis.fetch,
    });
    let caught: unknown;
    try {
      await timeoutProvider.getPlan("leetcode-75");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect(caught).toMatchObject({
      code: "REMOTE_NETWORK_ERROR",
      exitCode: 4,
      message: "LeetCode Study Plan request timed out.",
    });
  });
});
