export type AppErrorCode =
  | "INVALID_USAGE"
  | "AUTH_REQUIRED"
  | "AUTH_EXPIRED"
  | "AUTH_STORE_ERROR"
  | "AUTH_LOGIN_CANCELLED"
  | "AUTH_BROWSER_UNAVAILABLE"
  | "TUI_REQUIRES_TTY"
  | "LOCAL_STORE_ERROR"
  | "RATE_LIMITED"
  | "REMOTE_HTTP_ERROR"
  | "REMOTE_NETWORK_ERROR"
  | "REMOTE_SCHEMA_ERROR"
  | "REMOTE_REJECTED"
  | "SUBMISSION_START_UNKNOWN"
  | "JUDGE_TIMEOUT"
  | "PROBLEM_NOT_FOUND"
  | "FILE_NOT_FOUND"
  | "INTERNAL_ERROR";

const EXIT_CODES: Record<AppErrorCode, number> = {
  INVALID_USAGE: 2,
  AUTH_REQUIRED: 3,
  AUTH_EXPIRED: 3,
  AUTH_STORE_ERROR: 3,
  AUTH_LOGIN_CANCELLED: 3,
  AUTH_BROWSER_UNAVAILABLE: 3,
  TUI_REQUIRES_TTY: 2,
  LOCAL_STORE_ERROR: 5,
  RATE_LIMITED: 4,
  REMOTE_HTTP_ERROR: 4,
  REMOTE_NETWORK_ERROR: 4,
  REMOTE_SCHEMA_ERROR: 4,
  REMOTE_REJECTED: 4,
  SUBMISSION_START_UNKNOWN: 4,
  JUDGE_TIMEOUT: 4,
  PROBLEM_NOT_FOUND: 5,
  FILE_NOT_FOUND: 5,
  INTERNAL_ERROR: 70,
};

export interface AppErrorOptions {
  details?: unknown;
  cause?: unknown;
}

export class AppError extends Error {
  readonly code: AppErrorCode;
  readonly exitCode: number;
  readonly details: unknown | undefined;

  constructor(
    code: AppErrorCode,
    message: string,
    options: AppErrorOptions = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "AppError";
    this.code = code;
    this.exitCode = EXIT_CODES[code];
    this.details = options.details;
  }

  toJSON(): {
    code: AppErrorCode;
    message: string;
    details?: unknown;
  } {
    if (this.details === undefined) {
      return { code: this.code, message: this.message };
    }
    return { code: this.code, message: this.message, details: this.details };
  }
}

export function asAppError(error: unknown): AppError {
  if (error instanceof AppError) {
    return error;
  }
  return new AppError("INTERNAL_ERROR", "Unexpected internal error.", {
    cause: error,
  });
}
