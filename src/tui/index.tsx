import React from "react";
import { render } from "ink";
import { SqliteAttemptStore } from "../attempt-store.ts";
import { AuthService } from "../auth-service.ts";
import { PlaywrightBrowserAuthDriver } from "../browser-auth.ts";
import { LeetCodeCredentialStore } from "../credential-store.ts";
import { AppError } from "../errors.ts";
import { LeetCodeProvider } from "../leetcode-provider.ts";
import { LeetCodeStudyPlanProvider } from "../study-plan-provider.ts";
import { TuiApp } from "./app.tsx";
import type { TuiServices } from "./types.ts";

export interface RunTuiOptions {
  workingDirectory?: string;
  env?: Record<string, string | undefined>;
}

function defaultServices(
  env: Record<string, string | undefined>,
): TuiServices {
  const credentialStore = new LeetCodeCredentialStore({ env });
  const auth = new AuthService({
    credentialStore,
    createValidator: (credentials) => new LeetCodeProvider({ credentials }),
    createBrowserAuthDriver: () => new PlaywrightBrowserAuthDriver({ env }),
  });
  return {
    plans: new LeetCodeStudyPlanProvider(),
    problems: new LeetCodeProvider(),
    auth,
    attempts: new SqliteAttemptStore({ env }),
    createJudge: (credentials) => new LeetCodeProvider({ credentials }),
  };
}

/** Runs one foreground TUI session. It never starts a daemon or watcher. */
export async function runTui(options: RunTuiOptions = {}): Promise<void> {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
    throw new AppError(
      "INVALID_USAGE",
      "The TUI requires an interactive terminal. Use a headless lc subcommand instead.",
    );
  }

  const env = options.env ?? process.env;
  const workingDirectory = options.workingDirectory ?? process.cwd();
  const services = defaultServices(env);
  let instance: ReturnType<typeof render> | null = null;
  try {
    instance = render(
      <TuiApp services={services} workingDirectory={workingDirectory} />,
      {
        alternateScreen: true,
        incrementalRendering: true,
        // The app handles Ctrl+C so an in-flight submission cannot outlive the
        // SQLite store that records its final or unknown state.
        exitOnCtrlC: false,
      },
    );
    await instance.waitUntilExit();
  } finally {
    instance?.cleanup();
    services.attempts.close();
  }
}

export { TuiApp } from "./app.tsx";
export type { TuiAppProps, TuiServices } from "./types.ts";
