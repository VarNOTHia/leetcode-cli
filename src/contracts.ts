export const RESPONSE_SCHEMA = "lc-cli.response/v1" as const;

export interface LeetCodeCredentials {
  session: string;
  csrfToken: string;
}

export type CredentialSource = "environment" | "keychain";

export interface ResolvedCredentials {
  credentials: LeetCodeCredentials;
  source: CredentialSource;
  writable: boolean;
}

export interface LeetCodeViewer {
  username: string | null;
}

export interface AuthStatus {
  state: "authenticated" | "missing" | "expired";
  source: CredentialSource | null;
  writable: boolean;
  username: string | null;
}

export interface CodeSnippet {
  lang: string;
  langSlug: string;
  code: string;
}

export interface Problem {
  provider: "leetcode";
  ref: string;
  questionId: string;
  frontendId: string;
  title: string;
  titleSlug: string;
  url: string;
  contentHtml: string | null;
  sampleTestCase: string | null;
  exampleTestcases: string | null;
  metadata: unknown | null;
  metadataRaw: string | null;
  canRun: boolean;
  codeSnippets: CodeSnippet[];
}

export type StudyPlanSlug =
  | "leetcode-75"
  | "top-interview-150"
  | "top-100-liked";

export type LeetCodeDifficulty = "Easy" | "Medium" | "Hard";

export interface StudyPlanSummary {
  provider: "leetcode";
  slug: StudyPlanSlug;
  name: string;
}

export interface StudyPlanTopicTag {
  name: string;
  slug: string;
}

export interface StudyPlanQuestion {
  provider: "leetcode";
  ref: `leetcode:${string}`;
  frontendId: string;
  title: string;
  titleSlug: string;
  difficulty: LeetCodeDifficulty;
  paidOnly: boolean;
  topicTags: StudyPlanTopicTag[];
  order: number;
}

export interface StudyPlanSection {
  slug: string;
  name: string;
  order: number;
  questions: StudyPlanQuestion[];
}

export interface StudyPlan {
  provider: "leetcode";
  slug: StudyPlanSlug;
  name: string;
  description: string | null;
  premiumOnly: boolean;
  sections: StudyPlanSection[];
}

export interface JudgeRequest {
  titleSlug: string;
  questionId: string;
  language: string;
  sourceCode: string;
}

export interface RunRequest extends JudgeRequest {
  input: string;
}

export type JudgeKind = "run" | "submit";

export interface JudgeResult {
  kind: JudgeKind;
  id: string;
  state: string;
  accepted: boolean;
  statusCode: number | null;
  statusMessage: string | null;
  runSuccess: boolean | null;
  totalCorrect: number | null;
  totalTestcases: number | null;
  runtime: string | number | null;
  memory: string | number | null;
  compileError: string | null;
  runtimeError: string | null;
  lastTestcase: unknown | null;
  codeOutput: unknown | null;
  expectedOutput: unknown | null;
  standardOutput: unknown | null;
}

export interface SuccessEnvelope<T> {
  schema: typeof RESPONSE_SCHEMA;
  ok: true;
  command: string;
  data: T;
}

export interface ErrorEnvelope {
  schema: typeof RESPONSE_SCHEMA;
  ok: false;
  command: string;
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}
