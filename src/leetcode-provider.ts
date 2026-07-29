import { z } from "zod";
import type {
  LeetCodeCredentials,
  LeetCodeViewer,
  JudgeKind,
  JudgeRequest,
  JudgeResult,
  Problem,
  RunRequest,
} from "./contracts.ts";
import { AppError } from "./errors.ts";

const DEFAULT_ORIGIN = "https://leetcode.com";
const DEFAULT_USER_AGENT = "leetcode-cli/0.0.1";

const QUESTION_QUERY = `
query questionData($titleSlug: String!) {
  question(titleSlug: $titleSlug) {
    questionId
    questionFrontendId
    title
    titleSlug
    content
    sampleTestCase
    exampleTestcases
    metaData
    enableRunCode
    codeSnippets {
      lang
      langSlug
      code
    }
  }
}`;

const USER_STATUS_QUERY = `
query globalData {
  userStatus {
    isSignedIn
    username
  }
}`;

const codeSnippetSchema = z.object({
  lang: z.string(),
  langSlug: z.string(),
  code: z.string(),
});

const problemSchema = z.object({
  questionId: z.string(),
  questionFrontendId: z.string(),
  title: z.string(),
  titleSlug: z.string(),
  content: z.string().nullable().optional(),
  sampleTestCase: z.string().nullable().optional(),
  exampleTestcases: z.string().nullable().optional(),
  metaData: z.string().nullable().optional(),
  enableRunCode: z.boolean().optional(),
  codeSnippets: z.array(codeSnippetSchema).nullable().optional(),
});

const graphQlSchema = z
  .object({
    data: z
      .object({
        question: problemSchema.nullable().optional(),
      })
      .nullable()
      .optional(),
    errors: z
      .array(
        z.object({
          message: z.string(),
        }),
      )
      .optional(),
  })
  .passthrough();

const userStatusGraphQlSchema = z
  .object({
    data: z
      .object({
        userStatus: z.object({
          isSignedIn: z.boolean(),
          username: z.string().nullable().optional(),
        }),
      })
      .nullable()
      .optional(),
    errors: z
      .array(
        z.object({
          message: z.string(),
        }),
      )
      .optional(),
  })
  .passthrough();

const idSchema = z.union([z.string(), z.number()]).transform(String);

const numberLikeSchema = z.union([
  z.number(),
  z.string().regex(/^-?\d+$/).transform(Number),
]);

const metricSchema = z.union([z.string(), z.number()]);

const judgePollSchema = z
  .object({
    state: z.string(),
    status_code: numberLikeSchema.nullable().optional(),
    status_msg: z.string().nullable().optional(),
    run_success: z.boolean().nullable().optional(),
    total_correct: numberLikeSchema.nullable().optional(),
    total_testcases: numberLikeSchema.nullable().optional(),
    runtime: metricSchema.nullable().optional(),
    memory: metricSchema.nullable().optional(),
    compile_error: z.string().nullable().optional(),
    runtime_error: z.string().nullable().optional(),
    last_testcase: z.unknown().optional(),
    code_output: z.unknown().optional(),
    expected_output: z.unknown().optional(),
    std_output: z.unknown().optional(),
  })
  .passthrough();

export interface PollingOptions {
  initialDelayMs: number;
  maxDelayMs: number;
  maxAttempts: number;
  startMaxAttempts: number;
}

export interface LeetCodeProviderOptions {
  origin?: string;
  credentials?: LeetCodeCredentials;
  /** Test-only escape hatch. Never expose this through end-user CLI configuration. */
  unsafeAllowCustomJudgeOrigin?: boolean;
  userAgent?: string;
  requestTimeoutMs?: number;
  polling?: Partial<PollingOptions>;
  fetch?: typeof globalThis.fetch;
  sleep?: (milliseconds: number) => Promise<void>;
}

const DEFAULT_POLLING: PollingOptions = {
  initialDelayMs: 500,
  maxDelayMs: 4_000,
  maxAttempts: 30,
  startMaxAttempts: 3,
};

function defaultSleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function parseMetadata(raw: string | null): unknown | null {
  if (raw === null || raw.length === 0) {
    return null;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function remoteMessage(value: unknown): string | null {
  if (!isRecord(value)) {
    return null;
  }
  for (const key of ["error", "message", "msg"] as const) {
    if (typeof value[key] === "string") {
      return value[key];
    }
  }
  return null;
}

function isThrottleMessage(message: string): boolean {
  return /too soon|too frequently|please wait|wait before/i.test(message);
}

function retryableJudgeError(error: unknown): error is AppError {
  if (!(error instanceof AppError)) {
    return false;
  }
  if (error.code === "RATE_LIMITED" || error.code === "REMOTE_NETWORK_ERROR") {
    return true;
  }
  if (error.code !== "REMOTE_HTTP_ERROR" || !isRecord(error.details)) {
    return false;
  }
  const status = error.details.status;
  return typeof status === "number" && (status === 408 || status >= 500);
}

function uncertainSubmissionTransport(error: unknown): error is AppError {
  if (!(error instanceof AppError)) {
    return false;
  }
  if (
    error.code === "REMOTE_NETWORK_ERROR" ||
    error.code === "REMOTE_SCHEMA_ERROR"
  ) {
    return true;
  }
  if (error.code !== "REMOTE_HTTP_ERROR" || !isRecord(error.details)) {
    return false;
  }
  const status = error.details.status;
  return typeof status === "number" && (status === 408 || status >= 500);
}

function submissionStartUnknown(error: AppError): AppError {
  return new AppError(
    "SUBMISSION_START_UNKNOWN",
    "The Submit request had an ambiguous response and may have created a remote submission. It was not retried; check LeetCode submission history before submitting again.",
    {
      cause: error,
      details: {
        originalCode: error.code,
        safeToRetry: false,
      },
    },
  );
}

function retryAfterMilliseconds(error: AppError): number | null {
  if (!isRecord(error.details) || typeof error.details.retryAfter !== "string") {
    return null;
  }
  const retryAfter = error.details.retryAfter.trim();
  if (/^\d+$/.test(retryAfter)) {
    return Number(retryAfter) * 1_000;
  }
  const date = Date.parse(retryAfter);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

function safeOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    throw new AppError("INVALID_USAGE", "LeetCode origin is not a valid URL.", {
      cause: error,
    });
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new AppError(
      "INVALID_USAGE",
      "LeetCode origin must use HTTP or HTTPS.",
    );
  }
  return url.origin;
}

export class LeetCodeProvider {
  private readonly origin: string;
  private readonly credentials: LeetCodeCredentials | undefined;
  private readonly userAgent: string;
  private readonly requestTimeoutMs: number;
  private readonly polling: PollingOptions;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly sleep: (milliseconds: number) => Promise<void>;

  constructor(options: LeetCodeProviderOptions = {}) {
    this.origin = safeOrigin(options.origin ?? DEFAULT_ORIGIN);
    this.credentials = options.credentials;
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    this.polling = { ...DEFAULT_POLLING, ...options.polling };
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.sleep = options.sleep ?? defaultSleep;

    if (
      this.credentials !== undefined &&
      this.origin !== DEFAULT_ORIGIN &&
      options.unsafeAllowCustomJudgeOrigin !== true
    ) {
      throw new AppError(
        "INVALID_USAGE",
        "Refusing to send LeetCode credentials to a custom origin.",
      );
    }

    if (
      this.requestTimeoutMs <= 0 ||
      this.polling.initialDelayMs < 0 ||
      this.polling.maxDelayMs < this.polling.initialDelayMs ||
      this.polling.maxAttempts < 1 ||
      this.polling.startMaxAttempts < 1
    ) {
      throw new AppError("INVALID_USAGE", "Provider timing options are invalid.");
    }
  }

  async getProblem(titleSlug: string): Promise<Problem> {
    if (titleSlug.trim().length === 0) {
      throw new AppError("INVALID_USAGE", "Problem slug cannot be empty.");
    }

    const referer = `${this.origin}/problems/${titleSlug}/`;
    const authenticated = this.credentials !== undefined;
    const payload = await this.requestJson(`${this.origin}/graphql`, {
      method: "POST",
      headers: authenticated ? this.authHeaders(referer) : this.commonHeaders(referer),
      body: JSON.stringify({
        operationName: "questionData",
        variables: { titleSlug },
        query: QUESTION_QUERY,
      }),
    }, authenticated);

    const parsed = graphQlSchema.safeParse(payload);
    if (!parsed.success) {
      throw new AppError(
        "REMOTE_SCHEMA_ERROR",
        "LeetCode returned an unexpected problem response.",
        { details: { issues: parsed.error.issues.length } },
      );
    }

    if (parsed.data.errors?.length) {
      throw new AppError("REMOTE_REJECTED", "LeetCode rejected the problem query.", {
        details: {
          remoteMessage: this.redact(parsed.data.errors[0]?.message ?? "Unknown error"),
        },
      });
    }

    const question = parsed.data.data?.question;
    if (question === null) {
      throw new AppError(
        "PROBLEM_NOT_FOUND",
        `Problem '${titleSlug}' was not found.`,
      );
    }
    if (question === undefined) {
      throw new AppError(
        "REMOTE_SCHEMA_ERROR",
        "LeetCode problem response did not contain a question.",
      );
    }

    const metadataRaw = question.metaData ?? null;
    return {
      provider: "leetcode",
      ref: `leetcode:${question.titleSlug}`,
      questionId: question.questionId,
      frontendId: question.questionFrontendId,
      title: question.title,
      titleSlug: question.titleSlug,
      url: `${this.origin}/problems/${question.titleSlug}/`,
      contentHtml: question.content ?? null,
      sampleTestCase: question.sampleTestCase ?? null,
      exampleTestcases: question.exampleTestcases ?? null,
      metadata: parseMetadata(metadataRaw),
      metadataRaw,
      canRun: question.enableRunCode ?? false,
      codeSnippets: question.codeSnippets ?? [],
    };
  }

  async validateSession(): Promise<LeetCodeViewer> {
    const payload = await this.requestJson(`${this.origin}/graphql`, {
      method: "POST",
      headers: this.authHeaders(`${this.origin}/`),
      body: JSON.stringify({
        operationName: "globalData",
        variables: {},
        query: USER_STATUS_QUERY,
      }),
    }, true);

    const parsed = userStatusGraphQlSchema.safeParse(payload);
    if (!parsed.success) {
      throw new AppError(
        "REMOTE_SCHEMA_ERROR",
        "LeetCode returned an unexpected authentication response.",
        { details: { issues: parsed.error.issues.length } },
      );
    }
    if (parsed.data.errors?.length) {
      throw new AppError(
        "REMOTE_REJECTED",
        "LeetCode rejected the authentication query.",
        {
          details: {
            remoteMessage: this.redact(
              parsed.data.errors[0]?.message ?? "Unknown error",
            ),
          },
        },
      );
    }

    const userStatus = parsed.data.data?.userStatus;
    if (userStatus === undefined) {
      throw new AppError(
        "REMOTE_SCHEMA_ERROR",
        "LeetCode authentication response did not contain user status.",
      );
    }
    if (!userStatus.isSignedIn) {
      throw new AppError(
        "AUTH_EXPIRED",
        "LeetCode does not recognize the current session.",
      );
    }
    return { username: userStatus.username ?? null };
  }

  async run(request: RunRequest): Promise<JudgeResult> {
    const id = await this.startJudgeRequest("run", request);
    return this.pollJudge("run", id);
  }

  async submit(request: JudgeRequest): Promise<JudgeResult> {
    const id = await this.startSubmission(request);
    return this.waitForSubmission(id);
  }

  /** Starts a remote Submit without polling, so callers can persist its id first. */
  async startSubmission(request: JudgeRequest): Promise<string> {
    return this.startJudgeRequest("submit", request);
  }

  /** Polls a previously started Submit to a terminal verdict. */
  async waitForSubmission(id: string): Promise<JudgeResult> {
    if (id.trim().length === 0) {
      throw new AppError("INVALID_USAGE", "Submission id cannot be empty.");
    }
    return this.pollJudge("submit", id);
  }

  private async startJudgeRequest(
    kind: JudgeKind,
    request: JudgeRequest | RunRequest,
  ): Promise<string> {
    const authHeaders = this.authHeaders(
      `${this.origin}/problems/${request.titleSlug}/`,
    );
    const endpoint =
      kind === "run"
        ? `/problems/${request.titleSlug}/interpret_solution/`
        : `/problems/${request.titleSlug}/submit/`;
    const body: Record<string, string> = {
      lang: request.language,
      typed_code: request.sourceCode,
      question_id: request.questionId,
    };
    if (kind === "run") {
      body.data_input = (request as RunRequest).input;
    }

    let delay = this.polling.initialDelayMs;
    for (let attempt = 1; attempt <= this.polling.startMaxAttempts; attempt += 1) {
      let payload: unknown;
      try {
        payload = await this.requestJson(`${this.origin}${endpoint}`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify(body),
        }, true);
      } catch (error) {
        if (kind === "submit" && uncertainSubmissionTransport(error)) {
          throw submissionStartUnknown(error);
        }
        if (retryableJudgeError(error) && attempt < this.polling.startMaxAttempts) {
          const retryAfter = retryAfterMilliseconds(error);
          await this.sleep(
            retryAfter === null ? delay : Math.min(retryAfter, this.polling.maxDelayMs),
          );
          delay = Math.min(Math.max(delay * 2, 1), this.polling.maxDelayMs);
          continue;
        }
        throw error;
      }

      const id = this.readJudgeId(kind, payload);
      if (id !== null) {
        return id;
      }

      const message = remoteMessage(payload);
      if (message !== null && isThrottleMessage(message)) {
        if (attempt < this.polling.startMaxAttempts) {
          await this.sleep(delay);
          delay = Math.min(Math.max(delay * 2, 1), this.polling.maxDelayMs);
          continue;
        }
        throw new AppError(
          "RATE_LIMITED",
          `LeetCode kept throttling the ${kind} request.`,
        );
      }

      if (message !== null) {
        throw new AppError("REMOTE_REJECTED", `LeetCode rejected the ${kind} request.`, {
          details: { remoteMessage: this.redact(message).slice(0, 500) },
        });
      }
      throw new AppError(
        kind === "submit" ? "SUBMISSION_START_UNKNOWN" : "REMOTE_SCHEMA_ERROR",
        kind === "submit"
          ? "LeetCode did not return a submission id. The submission may exist remotely; check LeetCode submission history before submitting again."
          : "LeetCode run response did not contain a judge id.",
        kind === "submit"
          ? { details: { safeToRetry: false } }
          : undefined,
      );
    }

    throw new AppError("RATE_LIMITED", `LeetCode kept throttling the ${kind} request.`);
  }

  private readJudgeId(kind: JudgeKind, payload: unknown): string | null {
    if (!isRecord(payload)) {
      return null;
    }
    const key = kind === "run" ? "interpret_id" : "submission_id";
    const parsed = idSchema.safeParse(payload[key]);
    return parsed.success ? parsed.data : null;
  }

  private async pollJudge(kind: JudgeKind, id: string): Promise<JudgeResult> {
    let delay = this.polling.initialDelayMs;
    for (let attempt = 1; attempt <= this.polling.maxAttempts; attempt += 1) {
      let payload: unknown;
      try {
        payload = await this.requestJson(
          `${this.origin}/submissions/detail/${encodeURIComponent(id)}/check/`,
          {
            method: "GET",
            headers: this.authHeaders(`${this.origin}/submissions/detail/${id}/`),
          },
          true,
        );
      } catch (error) {
        if (retryableJudgeError(error) && attempt < this.polling.maxAttempts) {
          const retryAfter = retryAfterMilliseconds(error);
          await this.sleep(
            retryAfter === null ? delay : Math.min(retryAfter, this.polling.maxDelayMs),
          );
          delay = Math.min(Math.max(delay * 2, 1), this.polling.maxDelayMs);
          continue;
        }
        throw error;
      }
      const parsed = judgePollSchema.safeParse(payload);
      if (!parsed.success) {
        throw new AppError(
          "REMOTE_SCHEMA_ERROR",
          "LeetCode returned an unexpected judge response.",
          {
            details: {
              issues: parsed.error.issues.map((issue) => ({
                code: issue.code,
                path: issue.path.map(String),
                message: issue.message,
              })),
            },
          },
        );
      }

      if (parsed.data.state === "SUCCESS" || parsed.data.state === "FAILURE") {
        if (
          parsed.data.status_code == null &&
          parsed.data.status_msg == null &&
          parsed.data.run_success == null
        ) {
          throw new AppError(
            "REMOTE_SCHEMA_ERROR",
            "LeetCode returned a terminal judge state without a verdict.",
          );
        }
        return this.normalizeJudgeResult(kind, id, parsed.data);
      }

      if (attempt < this.polling.maxAttempts) {
        await this.sleep(delay);
        delay = Math.min(Math.max(delay * 2, 1), this.polling.maxDelayMs);
      }
    }

    throw new AppError(
      "JUDGE_TIMEOUT",
      `LeetCode ${kind} did not finish within the polling limit.`,
      { details: { id, attempts: this.polling.maxAttempts } },
    );
  }

  private normalizeJudgeResult(
    kind: JudgeKind,
    id: string,
    value: z.infer<typeof judgePollSchema>,
  ): JudgeResult {
    const statusCode = value.status_code ?? null;
    const statusMessage = value.status_msg ?? null;
    return {
      kind,
      id,
      state: value.state,
      accepted: statusCode === 10 || statusMessage === "Accepted",
      statusCode,
      statusMessage,
      runSuccess: value.run_success ?? null,
      totalCorrect: value.total_correct ?? null,
      totalTestcases: value.total_testcases ?? null,
      runtime: value.runtime ?? null,
      memory: value.memory ?? null,
      compileError: value.compile_error ?? null,
      runtimeError: value.runtime_error ?? null,
      lastTestcase: value.last_testcase ?? null,
      codeOutput: value.code_output ?? null,
      expectedOutput: value.expected_output ?? null,
      standardOutput: value.std_output ?? null,
    };
  }

  private commonHeaders(referer: string): Record<string, string> {
    return {
      accept: "application/json",
      "content-type": "application/json",
      referer,
      "user-agent": this.userAgent,
    };
  }

  private authHeaders(referer: string): Record<string, string> {
    const credentials = this.requireCredentials();
    return {
      ...this.commonHeaders(referer),
      cookie: `LEETCODE_SESSION=${credentials.session}; csrftoken=${credentials.csrfToken}`,
      "x-csrftoken": credentials.csrfToken,
      "x-requested-with": "XMLHttpRequest",
    };
  }

  private requireCredentials(): LeetCodeCredentials {
    const credentials = this.credentials;
    if (
      credentials === undefined ||
      credentials.session.length === 0 ||
      credentials.csrfToken.length === 0
    ) {
      throw new AppError(
        "AUTH_REQUIRED",
        "Remote judging requires LEETCODE_SESSION and LEETCODE_CSRF_TOKEN.",
      );
    }
    if (
      /[\r\n;]/.test(credentials.session) ||
      /[\r\n;]/.test(credentials.csrfToken)
    ) {
      throw new AppError("AUTH_REQUIRED", "LeetCode credentials are malformed.");
    }
    return credentials;
  }

  private async requestJson(
    url: string,
    init: RequestInit,
    authenticated = false,
  ): Promise<unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    let response: Response;
    let text: string;
    try {
      response = await this.fetchImpl(url, { ...init, signal: controller.signal });
      text = await response.text();
    } catch (error) {
      const message = controller.signal.aborted
        ? "LeetCode request timed out."
        : "Could not reach LeetCode.";
      throw new AppError("REMOTE_NETWORK_ERROR", message, { cause: error });
    } finally {
      clearTimeout(timeout);
    }

    if (authenticated && (response.status === 401 || response.status === 403)) {
      throw new AppError(
        "AUTH_EXPIRED",
        "LeetCode rejected the current session. Refresh the configured credentials.",
      );
    }
    if (response.status === 429) {
      throw new AppError("RATE_LIMITED", "LeetCode rate-limited the request.", {
        details: { retryAfter: response.headers.get("retry-after") },
      });
    }
    if (!response.ok) {
      throw new AppError(
        "REMOTE_HTTP_ERROR",
        `LeetCode returned HTTP ${response.status}.`,
        { details: { status: response.status } },
      );
    }

    if (authenticated && /^\s*<(?:!doctype|html)/i.test(text)) {
      throw new AppError(
        "AUTH_EXPIRED",
        "LeetCode returned a login page; the current session is no longer valid.",
      );
    }
    try {
      return JSON.parse(text) as unknown;
    } catch (error) {
      throw new AppError(
        "REMOTE_SCHEMA_ERROR",
        "LeetCode returned a non-JSON response.",
        { cause: error },
      );
    }
  }

  private redact(value: string): string {
    let redacted = value;
    if (this.credentials?.session) {
      redacted = redacted.replaceAll(this.credentials.session, "[REDACTED]");
    }
    if (this.credentials?.csrfToken) {
      redacted = redacted.replaceAll(this.credentials.csrfToken, "[REDACTED]");
    }
    return redacted;
  }
}
