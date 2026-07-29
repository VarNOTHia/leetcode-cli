import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  type AuthStatus,
  type LeetCodeCredentials,
  type LeetCodeViewer,
  RESPONSE_SCHEMA,
  type ErrorEnvelope,
  type JudgeResult,
  type Problem,
  type StudyPlan,
  type StudyPlanSummary,
  type SuccessEnvelope,
} from "./contracts.ts";
import {
  PlaywrightBrowserAuthDriver,
  type BrowserAuthDriver,
} from "./browser-auth.ts";
import {
  LeetCodeCredentialStore,
  type CredentialStore,
} from "./credential-store.ts";
import { AppError, asAppError } from "./errors.ts";
import {
  LeetCodeProvider,
  type LeetCodeProviderOptions,
} from "./leetcode-provider.ts";
import {
  LeetCodeStudyPlanProvider,
  type GetStudyPlanOptions,
} from "./study-plan-provider.ts";
import {
  SqliteAttemptStore,
  type AttemptStore,
} from "./attempt-store.ts";

const VERSION = "0.0.1";
type OutputFormat = "human" | "json";
type ParseArgsOptions = NonNullable<Parameters<typeof parseArgs>[0]>["options"];

interface ProviderPort {
  validateSession(): Promise<LeetCodeViewer>;
  getProblem(titleSlug: string): Promise<Problem>;
  run(request: {
    titleSlug: string;
    questionId: string;
    language: string;
    sourceCode: string;
    input: string;
  }): Promise<JudgeResult>;
  submit(request: {
    titleSlug: string;
    questionId: string;
    language: string;
    sourceCode: string;
  }): Promise<JudgeResult>;
  startSubmission?(request: {
    titleSlug: string;
    questionId: string;
    language: string;
    sourceCode: string;
  }): Promise<string>;
  waitForSubmission?(submissionId: string): Promise<JudgeResult>;
}

interface StudyPlanProviderPort {
  listPlans(): StudyPlanSummary[];
  getPlan(
    slug: string,
    options?: GetStudyPlanOptions,
  ): Promise<StudyPlan>;
}

export interface CliDependencies {
  env?: Record<string, string | undefined>;
  writeStdout?: (text: string) => void;
  writeStderr?: (text: string) => void;
  readTextFile?: (path: string) => Promise<string>;
  createProvider?: (options: LeetCodeProviderOptions) => ProviderPort;
  createStudyPlanProvider?: () => StudyPlanProviderPort;
  createAttemptStore?: () => AttemptStore;
  credentialStore?: CredentialStore;
  createBrowserAuthDriver?: () => BrowserAuthDriver;
  isInteractive?: boolean;
}

interface RuntimeDependencies {
  env: Record<string, string | undefined>;
  writeStdout: (text: string) => void;
  writeStderr: (text: string) => void;
  readTextFile: (path: string) => Promise<string>;
  createProvider: (options: LeetCodeProviderOptions) => ProviderPort;
  createStudyPlanProvider: () => StudyPlanProviderPort;
  createAttemptStore: (() => AttemptStore) | null;
  credentialStore: CredentialStore;
  createBrowserAuthDriver: () => BrowserAuthDriver;
  isInteractive: boolean;
}

const HELP = `leetcode-cli ${VERSION} — experimental LeetCode terminal client

Usage:
  lc                          # TUI in an interactive terminal
  lc tui                      # explicit TUI alias
  lc capabilities [--format human|json]
  lc auth status [--format human|json]
  lc auth login [--force] [--timeout <seconds>]
  lc auth logout [--format human|json]
  lc catalog list [--format text|json]
  lc catalog show <slug> [--refresh] [--format text|json]
  lc problem <slug> [--format human|json]
  lc template <slug> --lang <langSlug> [--format text|json]
  lc run <source-file> --slug <slug> --lang <lang> [--input <text> | --input-file <path>] [--format human|json]
  lc submit <source-file> --slug <slug> --lang <lang> --yes [--format human|json]

Safety:
  submit never prompts and always requires --yes. It changes your remote
  LeetCode submission history. Credentials can come from read-only environment
  variables or the user config file populated by 'lc auth login'.

Machine use:
  --format json writes exactly one lc-cli.response/v1 envelope to stdout.
`;

const COMMAND_HELP: Record<string, string> = {
  capabilities: `Usage: lc capabilities [--format human|json]\n`,
  auth: `Usage:\n  lc auth status [--format human|json]\n  lc auth login [--force] [--timeout <seconds>]\n  lc auth logout [--format human|json]\n`,
  "auth.status": `Usage: lc auth status [--format human|json]\n`,
  "auth.login": `Usage: lc auth login [--force] [--timeout <seconds>]\n`,
  "auth.logout": `Usage: lc auth logout [--format human|json]\n`,
  catalog: `Usage:\n  lc catalog list [--format text|json]\n  lc catalog show <slug> [--refresh] [--format text|json]\n`,
  "catalog.list": `Usage: lc catalog list [--format text|json]\n`,
  "catalog.show": `Usage: lc catalog show <slug> [--refresh] [--format text|json]\n`,
  problem: `Usage: lc problem <slug> [--format human|json]\n`,
  template: `Usage: lc template <slug> --lang <langSlug> [--format text|json]\n`,
  run: `Usage: lc run <source-file> --slug <slug> --lang <lang> [--input <text> | --input-file <path>] [--format human|json]\n`,
  submit: `Usage: lc submit <source-file> --slug <slug> --lang <lang> --yes [--format human|json]\n`,
};

function runtimeDependencies(overrides: CliDependencies): RuntimeDependencies {
  const env = overrides.env ?? process.env;
  const credentialStore =
    overrides.credentialStore ??
    (overrides.env === undefined
      ? new LeetCodeCredentialStore({ env })
      : new LeetCodeCredentialStore({ env, configFile: null }));
  return {
    env,
    writeStdout:
      overrides.writeStdout ?? ((text) => process.stdout.write(text)),
    writeStderr:
      overrides.writeStderr ?? ((text) => process.stderr.write(text)),
    readTextFile:
      overrides.readTextFile ??
      (async (path) => {
        return readFile(path, "utf8");
      }),
    createProvider:
      overrides.createProvider ?? ((options) => new LeetCodeProvider(options)),
    createStudyPlanProvider:
      overrides.createStudyPlanProvider ??
      (() => new LeetCodeStudyPlanProvider()),
    createAttemptStore:
      overrides.createAttemptStore ??
      (overrides.env === undefined
        ? () => new SqliteAttemptStore({ env })
        : null),
    credentialStore,
    createBrowserAuthDriver:
      overrides.createBrowserAuthDriver ??
      (() => new PlaywrightBrowserAuthDriver({ env })),
    isInteractive:
      overrides.isInteractive ??
      Boolean(process.stdin.isTTY && process.stderr.isTTY),
  };
}

function discoverFormat(argv: string[]): OutputFormat {
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--format" && argv[index + 1] === "json") {
      return "json";
    }
    if (argument === "--format=json") {
      return "json";
    }
  }
  return "human";
}

function outputFormat(value: string | undefined): OutputFormat {
  const format = value ?? "human";
  if (format === "text") {
    return "human";
  }
  if (format !== "human" && format !== "json") {
    throw new AppError(
      "INVALID_USAGE",
      `Unsupported output format '${format}'. Use text, human, or json.`,
    );
  }
  return format;
}

function parseCommand(
  args: string[],
  options: ParseArgsOptions,
): ReturnType<typeof parseArgs> {
  try {
    return parseArgs({
      args,
      options,
      allowPositionals: true,
      strict: true,
    });
  } catch (error) {
    throw new AppError(
      "INVALID_USAGE",
      error instanceof Error ? error.message : "Invalid command arguments.",
      { cause: error },
    );
  }
}

function requiredString(value: unknown, option: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new AppError("INVALID_USAGE", `Missing required option --${option}.`);
  }
  return value;
}

function exactlyOnePositional(positionals: string[], label: string): string {
  if (positionals.length !== 1 || positionals[0] === undefined) {
    throw new AppError("INVALID_USAGE", `Expected exactly one ${label}.`);
  }
  return positionals[0];
}

async function providerOptions(
  dependencies: RuntimeDependencies,
): Promise<LeetCodeProviderOptions> {
  const options: LeetCodeProviderOptions = {};
  const resolved = await dependencies.credentialStore.load();
  if (resolved !== null) {
    options.credentials = resolved.credentials;
  }
  return options;
}

async function sourceFile(
  path: string,
  dependencies: RuntimeDependencies,
): Promise<string> {
  const absolutePath = resolve(path);
  try {
    return await dependencies.readTextFile(absolutePath);
  } catch (error) {
    throw new AppError("FILE_NOT_FOUND", `Could not read source file '${absolutePath}'.`, {
      details: { path: absolutePath },
      cause: error,
    });
  }
}

async function inputValue(
  inline: string | undefined,
  inputPath: string | undefined,
  problem: Problem,
  dependencies: RuntimeDependencies,
): Promise<string> {
  if (inline !== undefined && inputPath !== undefined) {
    throw new AppError(
      "INVALID_USAGE",
      "Use only one of --input and --input-file.",
    );
  }
  if (inline !== undefined) {
    return inline;
  }
  if (inputPath !== undefined) {
    return sourceFile(inputPath, dependencies);
  }
  if (problem.sampleTestCase !== null) {
    return problem.sampleTestCase;
  }
  throw new AppError(
    "INVALID_USAGE",
    "This problem has no sample input; provide --input or --input-file.",
  );
}

function validateLanguage(problem: Problem, language: string): void {
  const availableLanguages = problem.codeSnippets.map((snippet) => snippet.langSlug);
  if (availableLanguages.length > 0 && !availableLanguages.includes(language)) {
    throw new AppError(
      "INVALID_USAGE",
      `Language '${language}' is not advertised for '${problem.titleSlug}'.`,
      { details: { language, availableLanguages } },
    );
  }
}

function selectTemplate(problem: Problem, language: string) {
  const availableLanguages = problem.codeSnippets.map((snippet) => snippet.langSlug);
  if (availableLanguages.length === 0) {
    throw new AppError(
      "REMOTE_SCHEMA_ERROR",
      `LeetCode did not return any code templates for '${problem.titleSlug}'.`,
    );
  }

  const snippet = problem.codeSnippets.find(
    (candidate) => candidate.langSlug === language,
  );
  if (snippet === undefined) {
    throw new AppError(
      "INVALID_USAGE",
      `Language '${language}' is not advertised for '${problem.titleSlug}'.`,
      { details: { language, availableLanguages } },
    );
  }
  if (snippet.code.trim().length === 0) {
    throw new AppError(
      "REMOTE_SCHEMA_ERROR",
      `LeetCode returned an empty '${language}' code template for '${problem.titleSlug}'.`,
      { details: { language } },
    );
  }
  return snippet;
}

function decodeHtml(value: string): string {
  const entities: Record<string, string> = {
    amp: "&",
    apos: "'",
    gt: ">",
    lt: "<",
    nbsp: " ",
    quot: '"',
  };
  return value
    .replace(/<(?:br|\/p|\/li|\/pre|\/h[1-6])\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&#(\d+);/g, (_match, digits: string) =>
      String.fromCodePoint(Number(digits)),
    )
    .replace(/&([a-z]+);/gi, (match, name: string) => entities[name] ?? match)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function renderProblem(problem: Problem): string {
  const languages = problem.codeSnippets.map((snippet) => snippet.langSlug).join(", ");
  const statement =
    problem.contentHtml === null
      ? "(Statement unavailable; it may require an authenticated or premium account.)"
      : decodeHtml(problem.contentHtml);
  const sample = problem.sampleTestCase ?? "(none)";
  return `${problem.frontendId}. ${problem.title}\n${problem.url}\n\nLanguages: ${languages || "(none)"}\n\n${statement}\n\nSample input:\n${sample}\n`;
}

function renderStudyPlanList(plans: StudyPlanSummary[]): string {
  const rows = plans.map((plan) => `${plan.slug}\t${plan.name}`);
  return `Public Study Plans\n${rows.join("\n")}\n`;
}

function renderStudyPlan(plan: StudyPlan): string {
  const header = `${plan.name} (${plan.slug})${plan.premiumOnly ? " [Premium]" : ""}`;
  const description =
    plan.description === null ? "" : `\n${decodeHtml(plan.description)}`;
  const sections = plan.sections.map((section) => {
    const questions = section.questions.map((question) => {
      const premium = question.paidOnly ? " [Premium]" : "";
      return `  ${question.order + 1}. ${question.frontendId}. ${question.title} [${question.difficulty}] (${question.titleSlug})${premium}`;
    });
    return `[${section.order + 1}] ${section.name}\n${questions.join("\n")}`;
  });
  return `${header}${description}\n\n${sections.join("\n\n")}\n`;
}

function renderJudge(result: JudgeResult): string {
  const verdict = result.statusMessage ?? result.state;
  const metrics = [result.runtime, result.memory]
    .filter((value) => value !== null)
    .map(String);
  return `${result.kind} ${result.id}: ${verdict}${metrics.length ? ` (${metrics.join(", ")})` : ""}\n`;
}

function writeSuccess<T>(
  command: string,
  data: T,
  format: OutputFormat,
  dependencies: RuntimeDependencies,
  human: (value: T) => string,
): void {
  if (format === "json") {
    const envelope: SuccessEnvelope<T> = {
      schema: RESPONSE_SCHEMA,
      ok: true,
      command,
      data,
    };
    dependencies.writeStdout(`${JSON.stringify(envelope)}\n`);
    return;
  }
  dependencies.writeStdout(human(data));
}

function writeError(
  command: string,
  error: AppError,
  format: OutputFormat,
  dependencies: RuntimeDependencies,
): void {
  if (format === "json") {
    const serialized = error.toJSON();
    const envelope: ErrorEnvelope = {
      schema: RESPONSE_SCHEMA,
      ok: false,
      command,
      error: serialized,
    };
    dependencies.writeStdout(`${JSON.stringify(envelope)}\n`);
    return;
  }
  dependencies.writeStderr(`error [${error.code}]: ${error.message}\n`);
}

async function inspectAuth(
  dependencies: RuntimeDependencies,
): Promise<AuthStatus> {
  const resolved = await dependencies.credentialStore.load();
  if (resolved === null) {
    return {
      state: "missing",
      source: null,
      writable: true,
      username: null,
    };
  }

  const provider = dependencies.createProvider({
    credentials: resolved.credentials,
  });
  try {
    const viewer = await provider.validateSession();
    return {
      state: "authenticated",
      source: resolved.source,
      writable: resolved.writable,
      username: viewer.username,
    };
  } catch (error) {
    if (error instanceof AppError && error.code === "AUTH_EXPIRED") {
      return {
        state: "expired",
        source: resolved.source,
        writable: resolved.writable,
        username: null,
      };
    }
    throw error;
  }
}

function renderAuthStatus(status: AuthStatus): string {
  if (status.state === "authenticated") {
    const identity = status.username === null ? "LeetCode account" : status.username;
    return `Authenticated as ${identity} via ${status.source}.\n`;
  }
  if (status.state === "expired") {
    return `Stored ${status.source} credentials are expired or rejected.\n`;
  }
  return "No LeetCode credentials are configured.\n";
}

function parseLoginTimeout(value: unknown): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new AppError(
      "INVALID_USAGE",
      "--timeout must be an integer number of seconds.",
    );
  }
  const seconds = Number(value);
  if (seconds < 10 || seconds > 900) {
    throw new AppError(
      "INVALID_USAGE",
      "--timeout must be between 10 and 900 seconds.",
    );
  }
  return seconds * 1_000;
}

async function executeAuthStatus(
  args: string[],
  dependencies: RuntimeDependencies,
): Promise<number> {
  const parsed = parseCommand(args, {
    format: { type: "string" },
    help: { type: "boolean" },
  });
  const format = outputFormat(parsed.values.format as string | undefined);
  if (parsed.values.help) {
    const usage = COMMAND_HELP["auth.status"] ?? HELP;
    writeSuccess(
      "help",
      { command: "auth.status", usage },
      format,
      dependencies,
      () => usage,
    );
    return 0;
  }
  if (parsed.positionals.length !== 0) {
    throw new AppError("INVALID_USAGE", "auth status takes no positional arguments.");
  }
  const status = await inspectAuth(dependencies);
  writeSuccess("auth.status", status, format, dependencies, renderAuthStatus);
  return status.state === "authenticated" ? 0 : 3;
}

async function validateCandidate(
  credentials: LeetCodeCredentials,
  dependencies: RuntimeDependencies,
): Promise<LeetCodeViewer> {
  const provider = dependencies.createProvider({ credentials });
  return provider.validateSession();
}

async function executeAuthLogin(
  args: string[],
  dependencies: RuntimeDependencies,
): Promise<number> {
  const parsed = parseCommand(args, {
    force: { type: "boolean" },
    timeout: { type: "string" },
    format: { type: "string" },
    help: { type: "boolean" },
  });
  const format = outputFormat(parsed.values.format as string | undefined);
  if (parsed.values.help) {
    const usage = COMMAND_HELP["auth.login"] ?? HELP;
    writeSuccess(
      "help",
      { command: "auth.login", usage },
      format,
      dependencies,
      () => usage,
    );
    return 0;
  }
  if (parsed.positionals.length !== 0) {
    throw new AppError("INVALID_USAGE", "auth login takes no positional arguments.");
  }
  if (format === "json") {
    throw new AppError(
      "INVALID_USAGE",
      "Browser login is interactive and cannot run in JSON mode. Run 'lc auth login' in a terminal.",
    );
  }

  const force = parsed.values.force === true;
  const timeoutMs = parseLoginTimeout(parsed.values.timeout);
  if (dependencies.credentialStore.hasEnvironmentOverride()) {
    if (!force) {
      try {
        const status = await inspectAuth(dependencies);
        if (status.state === "authenticated") {
          writeSuccess(
            "auth.login",
            { ...status, changed: false },
            format,
            dependencies,
            (value) => `${renderAuthStatus(value)}No credentials were changed.\n`,
          );
          return 0;
        }
      } catch (error) {
        if (!(error instanceof AppError) || error.code !== "AUTH_REQUIRED") {
          throw error;
        }
      }
    }
    throw new AppError(
      "INVALID_USAGE",
      "Environment credentials are read-only. Unset LEETCODE_SESSION and LEETCODE_CSRF_TOKEN before browser login.",
      {
        details: {
          source: "environment",
          hint: "Unset LEETCODE_SESSION and LEETCODE_CSRF_TOKEN first.",
        },
      },
    );
  }

  if (!force) {
    const status = await inspectAuth(dependencies);
    if (status.state === "authenticated") {
      writeSuccess(
        "auth.login",
        { ...status, changed: false },
        format,
        dependencies,
        (value) => `${renderAuthStatus(value)}No credentials were changed.\n`,
      );
      return 0;
    }
  }

  if (!dependencies.isInteractive) {
    throw new AppError(
      "AUTH_BROWSER_UNAVAILABLE",
      "Browser login requires an interactive terminal. Run 'lc auth login' directly in your terminal.",
    );
  }

  const driver = dependencies.createBrowserAuthDriver();
  const acquireOptions = {
    validate: (credentials: LeetCodeCredentials) =>
      validateCandidate(credentials, dependencies),
    onProgress: (message: string) => dependencies.writeStderr(`${message}\n`),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
  const result = await driver.acquireCredentials(acquireOptions);
  await dependencies.credentialStore.save(
    result.credentials,
    result.viewer.username,
  );

  const status: AuthStatus & { changed: true } = {
    state: "authenticated",
    source: "config",
    writable: true,
    username: result.viewer.username,
    changed: true,
  };
  writeSuccess(
    "auth.login",
    status,
    format,
    dependencies,
    (value) => `${renderAuthStatus(value)}Credentials saved to the user config file.\n`,
  );
  return 0;
}

async function executeAuthLogout(
  args: string[],
  dependencies: RuntimeDependencies,
): Promise<number> {
  const parsed = parseCommand(args, {
    format: { type: "string" },
    help: { type: "boolean" },
  });
  const format = outputFormat(parsed.values.format as string | undefined);
  if (parsed.values.help) {
    const usage = COMMAND_HELP["auth.logout"] ?? HELP;
    writeSuccess(
      "help",
      { command: "auth.logout", usage },
      format,
      dependencies,
      () => usage,
    );
    return 0;
  }
  if (parsed.positionals.length !== 0) {
    throw new AppError("INVALID_USAGE", "auth logout takes no positional arguments.");
  }
  const cleared = await dependencies.credentialStore.clear();
  const data = {
    cleared,
    source: "config" as const,
    serverSessionRevoked: false,
  };
  writeSuccess("auth.logout", data, format, dependencies, (value) =>
    value.cleared
      ? "Credentials removed from the user config file. The browser and server sessions were not changed.\n"
      : "No credentials were stored in the user config file.\n",
  );
  return 0;
}

async function executeAuth(
  args: string[],
  dependencies: RuntimeDependencies,
): Promise<number> {
  const subcommand = args[0];
  if (subcommand === undefined || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    const format = discoverFormat(args);
    const usage = COMMAND_HELP.auth ?? HELP;
    writeSuccess("help", { command: "auth", usage }, format, dependencies, () => usage);
    return 0;
  }
  switch (subcommand) {
    case "status":
      return executeAuthStatus(args.slice(1), dependencies);
    case "login":
      return executeAuthLogin(args.slice(1), dependencies);
    case "logout":
      return executeAuthLogout(args.slice(1), dependencies);
    default:
      throw new AppError(
        "INVALID_USAGE",
        `Unknown auth command '${subcommand}'.`,
      );
  }
}

async function executeCapabilities(
  args: string[],
  dependencies: RuntimeDependencies,
): Promise<number> {
  const parsed = parseCommand(args, {
    format: { type: "string" },
    help: { type: "boolean" },
  });
  const format = outputFormat(parsed.values.format as string | undefined);
  if (parsed.values.help) {
    const usage = COMMAND_HELP.capabilities ?? HELP;
    writeSuccess("help", { command: "capabilities", usage }, format, dependencies, () => usage);
    return 0;
  }
  if (parsed.positionals.length !== 0) {
    throw new AppError("INVALID_USAGE", "capabilities takes no positional arguments.");
  }
  const data = {
    version: VERSION,
    responseSchema: RESPONSE_SCHEMA,
    provider: {
      id: "leetcode",
      status: "experimental",
      operations: [
        "auth.status",
        "auth.login",
        "auth.logout",
        "catalog.list",
        "catalog.show",
        "problem.get",
        "problem.template",
        "judge.run",
        "judge.submit",
      ],
    },
    formats: ["text", "human", "json"],
    safety: {
      submitRequiresYes: true,
      credentialsFromEnvironmentOnly: false,
      credentialSources: ["environment", "config"],
      browserLoginIsExplicit: true,
    },
  };
  writeSuccess("capabilities", data, format, dependencies, (value) =>
    `${JSON.stringify(value, null, 2)}\n`,
  );
  return 0;
}

async function executeCatalogList(
  args: string[],
  dependencies: RuntimeDependencies,
): Promise<number> {
  const parsed = parseCommand(args, {
    format: { type: "string" },
    help: { type: "boolean" },
  });
  const format = outputFormat(parsed.values.format as string | undefined);
  if (parsed.values.help) {
    const usage = COMMAND_HELP["catalog.list"] ?? HELP;
    writeSuccess(
      "help",
      { command: "catalog.list", usage },
      format,
      dependencies,
      () => usage,
    );
    return 0;
  }
  if (parsed.positionals.length !== 0) {
    throw new AppError(
      "INVALID_USAGE",
      "catalog list takes no positional arguments.",
    );
  }
  const plans = dependencies.createStudyPlanProvider().listPlans();
  writeSuccess("catalog.list", plans, format, dependencies, renderStudyPlanList);
  return 0;
}

async function executeCatalogShow(
  args: string[],
  dependencies: RuntimeDependencies,
): Promise<number> {
  const parsed = parseCommand(args, {
    refresh: { type: "boolean" },
    format: { type: "string" },
    help: { type: "boolean" },
  });
  const format = outputFormat(parsed.values.format as string | undefined);
  if (parsed.values.help) {
    const usage = COMMAND_HELP["catalog.show"] ?? HELP;
    writeSuccess(
      "help",
      { command: "catalog.show", usage },
      format,
      dependencies,
      () => usage,
    );
    return 0;
  }
  const slug = exactlyOnePositional(parsed.positionals, "Study Plan slug");
  const options: GetStudyPlanOptions =
    parsed.values.refresh === true ? { refresh: true } : {};
  const plan = await dependencies.createStudyPlanProvider().getPlan(slug, options);
  writeSuccess("catalog.show", plan, format, dependencies, renderStudyPlan);
  return 0;
}

async function executeCatalog(
  args: string[],
  dependencies: RuntimeDependencies,
): Promise<number> {
  const subcommand = args[0];
  if (
    subcommand === undefined ||
    subcommand === "help" ||
    subcommand === "--help" ||
    subcommand === "-h"
  ) {
    const format = discoverFormat(args);
    const usage = COMMAND_HELP.catalog ?? HELP;
    writeSuccess(
      "help",
      { command: "catalog", usage },
      format,
      dependencies,
      () => usage,
    );
    return 0;
  }
  switch (subcommand) {
    case "list":
      return executeCatalogList(args.slice(1), dependencies);
    case "show":
      return executeCatalogShow(args.slice(1), dependencies);
    default:
      throw new AppError(
        "INVALID_USAGE",
        `Unknown catalog command '${subcommand}'.`,
      );
  }
}

async function executeProblem(
  args: string[],
  dependencies: RuntimeDependencies,
): Promise<number> {
  const parsed = parseCommand(args, {
    format: { type: "string" },
    help: { type: "boolean" },
  });
  const format = outputFormat(parsed.values.format as string | undefined);
  if (parsed.values.help) {
    const usage = COMMAND_HELP.problem ?? HELP;
    writeSuccess("help", { command: "problem", usage }, format, dependencies, () => usage);
    return 0;
  }
  const slug = exactlyOnePositional(parsed.positionals, "problem slug");
  const provider = dependencies.createProvider(await providerOptions(dependencies));
  const problem = await provider.getProblem(slug);
  writeSuccess("problem", problem, format, dependencies, renderProblem);
  return 0;
}

async function executeTemplate(
  args: string[],
  dependencies: RuntimeDependencies,
): Promise<number> {
  const parsed = parseCommand(args, {
    lang: { type: "string" },
    format: { type: "string" },
    help: { type: "boolean" },
  });
  const format = outputFormat(parsed.values.format as string | undefined);
  if (parsed.values.help) {
    const usage = COMMAND_HELP.template ?? HELP;
    writeSuccess(
      "help",
      { command: "template", usage },
      format,
      dependencies,
      () => usage,
    );
    return 0;
  }

  const slug = exactlyOnePositional(parsed.positionals, "problem slug");
  const language = requiredString(parsed.values.lang, "lang");
  const provider = dependencies.createProvider(await providerOptions(dependencies));
  const problem = await provider.getProblem(slug);
  const snippet = selectTemplate(problem, language);
  const data = {
    ref: problem.ref,
    title: problem.title,
    titleSlug: problem.titleSlug,
    lang: snippet.lang,
    langSlug: snippet.langSlug,
    code: snippet.code,
  };
  writeSuccess("template", data, format, dependencies, (value) =>
    value.code.endsWith("\n") ? value.code : `${value.code}\n`,
  );
  return 0;
}

async function executeRun(
  args: string[],
  dependencies: RuntimeDependencies,
): Promise<number> {
  const parsed = parseCommand(args, {
    slug: { type: "string" },
    lang: { type: "string" },
    input: { type: "string" },
    "input-file": { type: "string" },
    format: { type: "string" },
    help: { type: "boolean" },
  });
  const format = outputFormat(parsed.values.format as string | undefined);
  if (parsed.values.help) {
    const usage = COMMAND_HELP.run ?? HELP;
    writeSuccess("help", { command: "run", usage }, format, dependencies, () => usage);
    return 0;
  }
  const path = exactlyOnePositional(parsed.positionals, "source file");
  const slug = requiredString(parsed.values.slug, "slug");
  const language = requiredString(parsed.values.lang, "lang");
  const provider = dependencies.createProvider(await providerOptions(dependencies));
  const [sourceCode, problem] = await Promise.all([
    sourceFile(path, dependencies),
    provider.getProblem(slug),
  ]);
  if (!problem.canRun) {
    throw new AppError(
      "INVALID_USAGE",
      `Problem '${problem.titleSlug}' does not advertise Run Code support.`,
    );
  }
  validateLanguage(problem, language);
  const input = await inputValue(
    parsed.values.input as string | undefined,
    parsed.values["input-file"] as string | undefined,
    problem,
    dependencies,
  );
  const result = await provider.run({
    titleSlug: problem.titleSlug,
    questionId: problem.questionId,
    language,
    sourceCode,
    input,
  });
  writeSuccess("run", result, format, dependencies, renderJudge);
  return result.accepted ? 0 : 10;
}

function persistenceFailureAfterRemote(options: {
  remoteSubmissionId: string;
  storageError: AppError;
  judgeResult?: JudgeResult;
  judgeError?: AppError;
}): AppError {
  return new AppError(
    "LOCAL_STORE_ERROR",
    "The remote submission was created, but its local history record could not be completed.",
    {
      cause: options.storageError,
      details: {
        remoteSubmissionId: options.remoteSubmissionId,
        storageError: options.storageError.toJSON(),
        ...(options.judgeResult === undefined
          ? {}
          : { judgeResult: options.judgeResult }),
        ...(options.judgeError === undefined
          ? {}
          : { judgeError: options.judgeError.toJSON() }),
      },
    },
  );
}

async function submitWithLocalHistory(options: {
  provider: ProviderPort;
  attemptStore: AttemptStore;
  problem: Problem;
  language: string;
  sourceCode: string;
  sourcePath: string;
}): Promise<JudgeResult> {
  const { provider, attemptStore, problem, language, sourceCode, sourcePath } =
    options;
  if (
    provider.startSubmission === undefined ||
    provider.waitForSubmission === undefined
  ) {
    throw new AppError(
      "INTERNAL_ERROR",
      "The configured provider does not expose the submission lifecycle required for local history.",
    );
  }

  const viewer = await provider.validateSession();
  const sourceHash = createHash("sha256")
    .update(sourceCode, "utf8")
    .digest("hex");
  let pending = attemptStore.createPrepared({
    accountUsername: viewer.username,
    problemRef: problem.ref,
    titleSlug: problem.titleSlug,
    language,
    sourcePath,
    sourceHash,
    sourceSnapshot: sourceCode,
  });

  let remoteSubmissionId: string;
  try {
    remoteSubmissionId = await provider.startSubmission({
      titleSlug: problem.titleSlug,
      questionId: problem.questionId,
      language,
      sourceCode,
    });
  } catch (error) {
    const startError = asAppError(error);
    if (startError.code === "SUBMISSION_START_UNKNOWN") {
      try {
        pending = attemptStore.markStartUnknown(pending.localId, {
          code: startError.code,
          message: startError.message,
        });
      } catch (storageError) {
        throw new AppError(
          "LOCAL_STORE_ERROR",
          "The remote Submit start is ambiguous and its prepared local record could not be updated.",
          {
            cause: storageError,
            details: {
              localAttemptId: pending.localId,
              sourceHash,
              startError: startError.toJSON(),
            },
          },
        );
      }
      throw new AppError(startError.code, startError.message, {
        cause: startError,
        details: {
          ...(typeof startError.details === "object" && startError.details !== null
            ? startError.details
            : {}),
          localAttemptId: pending.localId,
          sourceHash,
        },
      });
    }

    let retainedPreparedRecord = false;
    try {
      attemptStore.discardPrepared(pending.localId);
    } catch {
      retainedPreparedRecord = true;
    }
    if (retainedPreparedRecord) {
      throw new AppError(startError.code, startError.message, {
        cause: startError,
        details: {
          ...(typeof startError.details === "object" && startError.details !== null
            ? startError.details
            : {}),
          localAttemptId: pending.localId,
          localPreparedRecordRetained: true,
        },
      });
    }
    throw startError;
  }

  let storageError: AppError | null = null;
  try {
    pending = attemptStore.attachRemoteId(pending.localId, remoteSubmissionId);
  } catch (error) {
    storageError = asAppError(error);
  }

  let result: JudgeResult;
  try {
    result = await provider.waitForSubmission(remoteSubmissionId);
  } catch (error) {
    const judgeError = asAppError(error);
    if (pending.state === "pending") {
      try {
        attemptStore.markUnknown(pending.localId, {
          code: judgeError.code,
          message: judgeError.message,
        });
      } catch (caught) {
        storageError = asAppError(caught);
      }
    }
    if (storageError !== null) {
      throw persistenceFailureAfterRemote({
        remoteSubmissionId,
        storageError,
        judgeError,
      });
    }
    throw judgeError;
  }

  if (pending.state === "pending") {
    try {
      attemptStore.complete(pending.localId, result);
    } catch (error) {
      storageError = asAppError(error);
    }
  }
  if (storageError !== null) {
    throw persistenceFailureAfterRemote({
      remoteSubmissionId,
      storageError,
      judgeResult: result,
    });
  }
  return result;
}

async function executeSubmit(
  args: string[],
  dependencies: RuntimeDependencies,
): Promise<number> {
  const parsed = parseCommand(args, {
    slug: { type: "string" },
    lang: { type: "string" },
    yes: { type: "boolean" },
    format: { type: "string" },
    help: { type: "boolean" },
  });
  const format = outputFormat(parsed.values.format as string | undefined);
  if (parsed.values.help) {
    const usage = COMMAND_HELP.submit ?? HELP;
    writeSuccess("help", { command: "submit", usage }, format, dependencies, () => usage);
    return 0;
  }
  if (parsed.values.yes !== true) {
    throw new AppError(
      "INVALID_USAGE",
      "Remote submit changes LeetCode history and requires explicit --yes.",
    );
  }
  const path = exactlyOnePositional(parsed.positionals, "source file");
  const slug = requiredString(parsed.values.slug, "slug");
  const language = requiredString(parsed.values.lang, "lang");
  const provider = dependencies.createProvider(await providerOptions(dependencies));
  const [sourceCode, problem] = await Promise.all([
    sourceFile(path, dependencies),
    provider.getProblem(slug),
  ]);
  validateLanguage(problem, language);
  const attemptStore = dependencies.createAttemptStore?.() ?? null;
  let result: JudgeResult;
  try {
    result =
      attemptStore === null
        ? await provider.submit({
            titleSlug: problem.titleSlug,
            questionId: problem.questionId,
            language,
            sourceCode,
          })
        : await submitWithLocalHistory({
            provider,
            attemptStore,
            problem,
            language,
            sourceCode,
            sourcePath: resolve(path),
          });
  } finally {
    attemptStore?.close();
  }
  writeSuccess("submit", result, format, dependencies, renderJudge);
  return result.accepted ? 0 : 10;
}

async function dispatch(
  argv: string[],
  dependencies: RuntimeDependencies,
): Promise<number> {
  const command = argv[0];
  const args = argv.slice(1);
  if (command === undefined || command === "help" || command === "--help" || command === "-h") {
    const format = discoverFormat(argv);
    writeSuccess("help", { version: VERSION, usage: HELP }, format, dependencies, () => HELP);
    return 0;
  }
  if (command === "--version" || command === "-v") {
    const format = discoverFormat(argv);
    writeSuccess("version", { version: VERSION }, format, dependencies, ({ version }) => `${version}\n`);
    return 0;
  }
  switch (command) {
    case "capabilities":
      return executeCapabilities(args, dependencies);
    case "auth":
      return executeAuth(args, dependencies);
    case "catalog":
      return executeCatalog(args, dependencies);
    case "problem":
      return executeProblem(args, dependencies);
    case "template":
      return executeTemplate(args, dependencies);
    case "run":
      return executeRun(args, dependencies);
    case "submit":
      return executeSubmit(args, dependencies);
    default:
      throw new AppError("INVALID_USAGE", `Unknown command '${command}'.`);
  }
}

export async function runCli(
  argv: string[],
  overrides: CliDependencies = {},
): Promise<number> {
  const dependencies = runtimeDependencies(overrides);
  const format = discoverFormat(argv);
  const command =
    (argv[0] === "auth" || argv[0] === "catalog") && argv[1] !== undefined
      ? `${argv[0]}.${argv[1]}`
      : (argv[0] ?? "help");
  try {
    return await dispatch(argv, dependencies);
  } catch (error) {
    const appError = asAppError(error);
    writeError(command, appError, format, dependencies);
    return appError.exitCode;
  }
}
