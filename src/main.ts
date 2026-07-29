#!/usr/bin/env bun

import { runCli } from "./cli.ts";
import { AppError, asAppError } from "./errors.ts";
import { RESPONSE_SCHEMA, type ErrorEnvelope } from "./contracts.ts";

export interface TuiLaunchOptions {
  workingDirectory: string;
  env: Record<string, string | undefined>;
}

export interface MainDependencies {
  env?: Record<string, string | undefined>;
  workingDirectory?: string;
  stdinIsTTY?: boolean;
  stdoutIsTTY?: boolean;
  writeStdout?: (text: string) => void;
  writeStderr?: (text: string) => void;
  runHeadless?: (argv: string[]) => Promise<number>;
  runInteractive?: (options: TuiLaunchOptions) => Promise<number | void>;
}

function enabledEnvironmentFlag(value: string | undefined): boolean {
  if (value === undefined) {
    return false;
  }
  return !["", "0", "false", "no", "off"].includes(value.toLowerCase());
}

export function canLaunchTui(options: {
  env: Record<string, string | undefined>;
  stdinIsTTY: boolean;
  stdoutIsTTY: boolean;
}): boolean {
  return (
    options.stdinIsTTY &&
    options.stdoutIsTTY &&
    options.env.TERM !== "dumb" &&
    options.env.LEETCODE_CLI_NO_TUI !== "1" &&
    !enabledEnvironmentFlag(options.env.CI)
  );
}

function wantsJson(argv: string[]): boolean {
  return argv.some(
    (argument, index) =>
      argument === "--format=json" ||
      (argument === "--format" && argv[index + 1] === "json"),
  );
}

function writeEntryError(
  command: string,
  error: AppError,
  argv: string[],
  writeStdout: (text: string) => void,
  writeStderr: (text: string) => void,
): void {
  if (wantsJson(argv)) {
    const envelope: ErrorEnvelope = {
      schema: RESPONSE_SCHEMA,
      ok: false,
      command,
      error: error.toJSON(),
    };
    writeStdout(`${JSON.stringify(envelope)}\n`);
    return;
  }
  writeStderr(`error [${error.code}]: ${error.message}\n`);
}

export async function runMain(
  argv: string[],
  overrides: MainDependencies = {},
): Promise<number> {
  const env = overrides.env ?? process.env;
  const workingDirectory = overrides.workingDirectory ?? process.cwd();
  const writeStdout =
    overrides.writeStdout ?? ((text: string) => process.stdout.write(text));
  const writeStderr =
    overrides.writeStderr ?? ((text: string) => process.stderr.write(text));
  const runHeadless = overrides.runHeadless ?? ((args) => runCli(args));
  const runInteractive =
    overrides.runInteractive ??
    (async (options: TuiLaunchOptions) => {
      const { runTui } = await import("./tui/index.tsx");
      await runTui(options);
    });
  const interactive = canLaunchTui({
    env,
    stdinIsTTY: overrides.stdinIsTTY ?? process.stdin.isTTY === true,
    stdoutIsTTY: overrides.stdoutIsTTY ?? process.stdout.isTTY === true,
  });

  const explicitTui = argv[0] === "tui";
  if (explicitTui && argv.length > 1) {
    const error = new AppError(
      "INVALID_USAGE",
      "The TUI command does not accept arguments.",
    );
    writeEntryError("tui", error, argv, writeStdout, writeStderr);
    return error.exitCode;
  }

  if (argv.length === 0 || explicitTui) {
    if (interactive) {
      try {
        return (await runInteractive({ workingDirectory, env })) ?? 0;
      } catch (error) {
        const appError = asAppError(error);
        writeEntryError("tui", appError, argv, writeStdout, writeStderr);
        return appError.exitCode;
      }
    }
    if (explicitTui) {
      const error = new AppError(
        "TUI_REQUIRES_TTY",
        "The TUI requires an interactive terminal. Use headless commands in CI, pipes, or TERM=dumb sessions.",
      );
      writeEntryError("tui", error, argv, writeStdout, writeStderr);
      return error.exitCode;
    }
  }

  return runHeadless(argv);
}

if (import.meta.main) {
  process.exitCode = await runMain(process.argv.slice(2));
}
