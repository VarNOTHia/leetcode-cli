import type {
  AuthStatus,
  JudgeResult,
  LeetCodeCredentials,
  Problem,
  StudyPlan,
  StudyPlanSlug,
  StudyPlanSummary,
} from "../contracts.ts";
import type {
  AuthenticatedSession,
  LoginOptions,
  LoginResult,
} from "../auth-service.ts";
import type {
  AttemptStore,
  SubmissionAttempt,
} from "../attempt-store.ts";

export interface StudyPlanPort {
  listPlans(): StudyPlanSummary[];
  getPlan(slug: StudyPlanSlug | string): Promise<StudyPlan>;
  refreshPlan(slug: StudyPlanSlug | string): Promise<StudyPlan>;
}

export interface ProblemPort {
  getProblem(titleSlug: string): Promise<Problem>;
}

export interface JudgePort {
  run(request: {
    titleSlug: string;
    questionId: string;
    language: string;
    sourceCode: string;
    input: string;
  }): Promise<JudgeResult>;
  startSubmission(request: {
    titleSlug: string;
    questionId: string;
    language: string;
    sourceCode: string;
  }): Promise<string>;
  waitForSubmission(id: string): Promise<JudgeResult>;
}

export interface AuthPort {
  status(): Promise<AuthStatus>;
  login(options?: LoginOptions): Promise<LoginResult>;
  logout(): Promise<boolean>;
  authenticated(): Promise<AuthenticatedSession>;
}

export interface TuiServices {
  plans: StudyPlanPort;
  problems: ProblemPort;
  auth: AuthPort;
  attempts: AttemptStore;
  createJudge(credentials: LeetCodeCredentials): JudgePort;
}

export interface TuiAppProps {
  services: TuiServices;
  workingDirectory: string;
}

export type SubmissionHistory = SubmissionAttempt[];
