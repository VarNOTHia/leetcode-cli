import React from "react";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, test } from "vitest";
import { cleanup, render } from "ink-testing-library";
import type {
  AuthStatus,
  JudgeResult,
  Problem,
  StudyPlan,
} from "../contracts.ts";
import type {
  AttemptStore,
  SubmissionAttempt,
} from "../attempt-store.ts";
import { AppError } from "../errors.ts";
import { TuiApp } from "./app.tsx";
import type { TuiServices } from "./types.ts";

afterEach(cleanup);

const plan: StudyPlan = {
  provider: "leetcode",
  slug: "leetcode-75",
  name: "LeetCode 75",
  description: null,
  premiumOnly: false,
  sections: [
    {
      slug: "arrays",
      name: "Arrays",
      order: 0,
      questions: [
        {
          provider: "leetcode",
          ref: "leetcode:two-sum",
          frontendId: "1",
          title: "Two Sum",
          titleSlug: "two-sum",
          difficulty: "Easy",
          paidOnly: false,
          topicTags: [],
          order: 0,
        },
      ],
    },
  ],
};

const problem: Problem = {
  provider: "leetcode",
  ref: "leetcode:two-sum",
  questionId: "1",
  frontendId: "1",
  title: "Two Sum",
  titleSlug: "two-sum",
  url: "https://leetcode.com/problems/two-sum/",
  contentHtml: "<p>Find two values.</p>",
  sampleTestCase: "[2,7,11,15]\n9",
  exampleTestcases: null,
  metadata: null,
  metadataRaw: null,
  canRun: true,
  codeSnippets: [{ lang: "TypeScript", langSlug: "typescript", code: "" }],
};

function emptyAttemptStore(): AttemptStore {
  return {
    createPrepared: () => {
      throw new Error("unused");
    },
    attachRemoteId: () => {
      throw new Error("unused");
    },
    markStartUnknown: () => {
      throw new Error("unused");
    },
    discardPrepared: () => {},
    createPending: () => {
      throw new Error("unused");
    },
    complete: () => {
      throw new Error("unused");
    },
    markUnknown: () => {
      throw new Error("unused");
    },
    latest: () => null,
    list: () => [],
    problemStates: (refs) => new Map(refs.map((ref) => [ref, "untouched"])),
    close: () => {},
  };
}

function services(): {
  value: TuiServices;
  loginCalls: () => number;
  statusCalls: () => number;
} {
  let authStatus: AuthStatus = {
    state: "missing",
    source: null,
    writable: true,
    username: null,
  };
  let calls = 0;
  let checks = 0;
  return {
    loginCalls: () => calls,
    statusCalls: () => checks,
    value: {
      plans: {
        listPlans: () => [{ provider: "leetcode", slug: "leetcode-75", name: "LeetCode 75" }],
        getPlan: async () => plan,
        refreshPlan: async () => plan,
      },
      problems: { getProblem: async () => problem },
      auth: {
        status: async () => {
          checks += 1;
          return authStatus;
        },
        login: async () => {
          calls += 1;
          authStatus = {
            state: "authenticated",
            source: "config",
            writable: true,
            username: "local-user",
          };
          return { ...authStatus, changed: true };
        },
        logout: async () => false,
        authenticated: async () => {
          throw new AppError("AUTH_REQUIRED", "unused");
        },
      },
      attempts: emptyAttemptStore(),
      createJudge: () => {
        throw new Error("unused");
      },
    },
  };
}

async function settle(): Promise<void> {
  await sleep(40);
}

describe("TuiApp", () => {
  test("selects and previews a non-empty deduplicated starter template, then restores problem scroll", async () => {
    const fixture = services();
    const longStatement = Array.from(
      { length: 40 },
      (_, index) => `<p>statement-marker-${index}</p>`,
    ).join("");
    fixture.value.problems.getProblem = async () => ({
      ...problem,
      contentHtml: longStatement,
      codeSnippets: [
        {
          lang: "TypeScript",
          langSlug: "typescript",
          code: "function twoSum(nums: number[], target: number): number[] {\n  return [];\n}",
        },
        {
          lang: "Empty",
          langSlug: "empty",
          code: " \n ",
        },
        {
          lang: "TypeScript duplicate",
          langSlug: "typescript",
          code: "duplicate must not be selectable",
        },
        {
          lang: "Python3",
          langSlug: "python3",
          code: "class Solution:\n    def twoSum(self, nums, target):\n        return []",
        },
      ],
    });
    const view = render(
      <TuiApp services={fixture.value} workingDirectory={process.cwd()} />,
    );

    view.stdin.write("\r");
    await settle();
    view.stdin.write("\r");
    await settle();
    view.stdin.write("\u001B[F");
    await settle();
    expect(view.lastFrame()).toContain("statement-marker-39");

    view.stdin.write("t");
    await settle();
    expect(view.lastFrame()).toContain("Choose starter template language");
    expect(view.lastFrame()).toContain("TypeScript (typescript)");
    expect(view.lastFrame()).toContain("Python3 (python3)");
    expect(view.lastFrame()).not.toContain("Empty (empty)");
    expect(view.lastFrame()).not.toContain("TypeScript duplicate");

    view.stdin.write("j");
    await settle();
    view.stdin.write("\r");
    await settle();
    expect(view.lastFrame()).toContain("Python3 starter template (python3)");
    expect(view.lastFrame()).toContain(
      "lc template two-sum --lang python3",
    );
    expect(view.lastFrame()).toContain("class Solution:");
    expect(view.lastFrame()).toContain("def twoSum(self, nums, target):");

    view.stdin.write("\u001B");
    await settle();
    expect(view.lastFrame()).toContain("Choose starter template language");
    view.stdin.write("\u001B");
    await settle();
    expect(view.lastFrame()).toContain("statement-marker-39");
    view.unmount();
  });

  test("keeps the problem open and warns when no starter templates are available", async () => {
    const fixture = services();
    fixture.value.problems.getProblem = async () => ({
      ...problem,
      codeSnippets: [],
    });
    const view = render(
      <TuiApp services={fixture.value} workingDirectory={process.cwd()} />,
    );

    view.stdin.write("\r");
    await settle();
    view.stdin.write("\r");
    await settle();
    view.stdin.write("t");
    await settle();

    expect(view.lastFrame()).toContain("Find two values.");
    expect(view.lastFrame()).toContain(
      "This problem does not expose any non-empty starter code templates.",
    );
    expect(view.lastFrame()).not.toContain("Choose starter template language");
    view.unmount();
  });

  test("browses plan to problem and requires an explicit retry after login", async () => {
    const fixture = services();
    const view = render(
      <TuiApp services={fixture.value} workingDirectory={process.cwd()} />,
    );

    expect(view.lastFrame()).toContain("LeetCode 75");
    view.stdin.write("\r");
    await settle();
    expect(view.lastFrame()).toContain("1. Two Sum");

    view.stdin.write("\r");
    await settle();
    expect(view.lastFrame()).toContain("Find two values.");
    expect(fixture.statusCalls()).toBe(0);

    view.stdin.write("r");
    await settle();
    expect(fixture.statusCalls()).toBe(1);
    expect(view.lastFrame()).toContain("Authentication required");

    view.stdin.write("y");
    await settle();
    expect(fixture.loginCalls()).toBe(1);
    expect(view.lastFrame()).toContain("Logged in. Press Run or Submit again");
    expect(view.lastFrame()).not.toContain("Path:");

    view.stdin.write("r");
    await settle();
    expect(view.lastFrame()).toContain("Path:");
    view.unmount();
  });

  test("snapshots before submit and persists the prepared-to-completed lifecycle", async () => {
    const events: string[] = [];
    let attempt: SubmissionAttempt | null = null;
    const result: JudgeResult = {
      kind: "submit",
      id: "remote-1",
      state: "SUCCESS",
      accepted: true,
      statusCode: 10,
      statusMessage: "Accepted",
      runSuccess: true,
      totalCorrect: 1,
      totalTestcases: 1,
      runtime: "1 ms",
      memory: "10 MB",
      compileError: null,
      runtimeError: null,
      lastTestcase: null,
      codeOutput: null,
      expectedOutput: null,
      standardOutput: null,
    };
    const baseAttempt = (state: SubmissionAttempt["state"]): SubmissionAttempt => ({
      localId: "local-1",
      origin: "https://leetcode.com",
      accountUsername: "local-user",
      problemRef: "leetcode:two-sum",
      titleSlug: "two-sum",
      remoteSubmissionId: state === "prepared" ? null : "remote-1",
      language: "typescript",
      sourcePath: "src/tui/app.test.tsx",
      sourceHash: "0".repeat(64),
      sourceSnapshot: "",
      state,
      accepted: state === "completed" ? true : null,
      result: state === "completed" ? result : null,
      errorCode: null,
      errorMessage: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const attemptStore: AttemptStore = {
      createPrepared: (input) => {
        events.push("prepared");
        attempt = {
          ...baseAttempt("prepared"),
          sourceHash: input.sourceHash,
          sourceSnapshot: input.sourceSnapshot,
        };
        return attempt;
      },
      attachRemoteId: () => {
        events.push("attach");
        attempt = { ...(attempt ?? baseAttempt("prepared")), remoteSubmissionId: "remote-1", state: "pending" };
        return attempt;
      },
      markStartUnknown: () => {
        throw new Error("unused");
      },
      discardPrepared: () => {
        throw new Error("unused");
      },
      createPending: () => {
        throw new Error("legacy path must not be used");
      },
      complete: (_localId, judgeResult) => {
        events.push("complete");
        attempt = { ...(attempt ?? baseAttempt("pending")), state: "completed", accepted: judgeResult.accepted, result: judgeResult };
        return attempt;
      },
      markUnknown: () => {
        throw new Error("unused");
      },
      latest: () => attempt,
      list: () => attempt === null ? [] : [attempt],
      problemStates: (refs) => new Map(refs.map((ref) => [ref, "untouched"])),
      close: () => {},
    };
    const authenticated: AuthStatus = {
      state: "authenticated",
      source: "config",
      writable: true,
      username: "local-user",
    };
    const fixture: TuiServices = {
      plans: {
        listPlans: () => [{ provider: "leetcode", slug: "leetcode-75", name: "LeetCode 75" }],
        getPlan: async () => plan,
        refreshPlan: async () => plan,
      },
      problems: { getProblem: async () => problem },
      auth: {
        status: async () => authenticated,
        login: async () => ({ ...authenticated, changed: false }),
        logout: async () => false,
        authenticated: async () => ({
          resolved: {
            credentials: { session: "test-session", csrfToken: "test-csrf" },
            source: "config",
            writable: true,
          },
          viewer: { username: "local-user" },
        }),
      },
      attempts: attemptStore,
      createJudge: () => ({
        run: async () => {
          throw new Error("unused");
        },
        startSubmission: async () => {
          events.push("start");
          return "remote-1";
        },
        waitForSubmission: async () => {
          events.push("poll");
          return result;
        },
      }),
    };
    const view = render(
      <TuiApp services={fixture} workingDirectory={process.cwd()} />,
    );

    view.stdin.write("\r");
    await settle();
    view.stdin.write("\r");
    await settle();
    view.stdin.write("s");
    await settle();
    view.stdin.write("src/tui/app.test.tsx");
    await settle();
    view.stdin.write("\r");
    await settle();
    expect(view.lastFrame()).toContain("TypeScript");
    expect(view.lastFrame()).toContain("[inferred]");
    view.stdin.write("\r");
    await settle();
    expect(view.lastFrame()).toContain("Confirm remote submission");
    view.stdin.write("y");
    await settle();

    expect(events).toEqual(["prepared", "start", "attach", "poll", "complete"]);
    const storedAttempt = attempt as SubmissionAttempt | null;
    expect(storedAttempt?.sourceSnapshot).toContain("snapshots before submit");
    expect(view.lastFrame()).toContain("Accepted");
    view.unmount();
  });
});
