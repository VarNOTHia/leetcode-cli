import { describe, expect, test } from "bun:test";
import { canLaunchTui, runMain } from "../src/main.ts";

describe("CLI entry point", () => {
  test("launches the TUI for an empty interactive invocation", async () => {
    const launches: unknown[] = [];
    let headless = false;
    const exitCode = await runMain([], {
      env: {},
      workingDirectory: "/workspace",
      stdinIsTTY: true,
      stdoutIsTTY: true,
      runInteractive: async (options) => {
        launches.push(options);
      },
      runHeadless: async () => {
        headless = true;
        return 0;
      },
    });

    expect(exitCode).toBe(0);
    expect(headless).toBe(false);
    expect(launches).toEqual([{ workingDirectory: "/workspace", env: {} }]);
  });

  test("supports an explicit tui alias", async () => {
    let launches = 0;
    const exitCode = await runMain(["tui"], {
      env: {},
      stdinIsTTY: true,
      stdoutIsTTY: true,
      runInteractive: async () => {
        launches += 1;
      },
    });

    expect(exitCode).toBe(0);
    expect(launches).toBe(1);
  });

  test("falls back to headless help without a TTY", async () => {
    const calls: string[][] = [];
    const exitCode = await runMain([], {
      env: {},
      stdinIsTTY: false,
      stdoutIsTTY: true,
      runInteractive: async () => {
        throw new Error("must not launch");
      },
      runHeadless: async (argv) => {
        calls.push(argv);
        return 0;
      },
    });

    expect(exitCode).toBe(0);
    expect(calls).toEqual([[]]);
  });

  test.each([
    [{ CI: "1" }, true, true],
    [{ CI: "true" }, true, true],
    [{ TERM: "dumb" }, true, true],
    [{ LEETCODE_CLI_NO_TUI: "1" }, true, true],
    [{}, false, true],
    [{}, true, false],
  ])("does not launch under non-interactive conditions", (env, stdinIsTTY, stdoutIsTTY) => {
    expect(canLaunchTui({ env, stdinIsTTY, stdoutIsTTY })).toBe(false);
  });

  test("reports an explicit non-TTY TUI request without importing it", async () => {
    let stdout = "";
    let launches = 0;
    const exitCode = await runMain(["tui"], {
      env: { CI: "1" },
      stdinIsTTY: true,
      stdoutIsTTY: true,
      writeStdout: (text) => {
        stdout += text;
      },
      writeStderr: () => {},
      runInteractive: async () => {
        launches += 1;
      },
    });

    expect(exitCode).toBe(2);
    expect(launches).toBe(0);
    expect(stdout).toBe("");
  });

  test("keeps all named commands headless even in a TTY", async () => {
    const calls: string[][] = [];
    const exitCode = await runMain(["problem", "two-sum"], {
      env: {},
      stdinIsTTY: true,
      stdoutIsTTY: true,
      runInteractive: async () => {
        throw new Error("must not launch");
      },
      runHeadless: async (argv) => {
        calls.push(argv);
        return 7;
      },
    });

    expect(exitCode).toBe(7);
    expect(calls).toEqual([["problem", "two-sum"]]);
  });
});
