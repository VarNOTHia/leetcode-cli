import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Box,
  Text,
  useApp,
  useInput,
  useWindowSize,
  type Key,
} from "ink";
import type {
  AuthStatus,
  CodeSnippet,
  JudgeResult,
  Problem,
  StudyPlan,
  StudyPlanQuestion,
} from "../contracts.ts";
import type {
  ProblemAttemptState,
  SubmissionAttempt,
} from "../attempt-store.ts";
import { AppError, asAppError } from "../errors.ts";
import { renderProblemDocument } from "../problem-renderer.ts";
import {
  readWorkspaceSource,
  resolveLanguage,
  type LanguageOption,
} from "../source-file.ts";
import type { TuiAppProps } from "./types.ts";
import {
  attemptVerdict,
  renderAttemptDocument,
  renderRunDocument,
  statusGlyph,
  wrapDocument,
} from "./text.ts";

type ActionKind = "run" | "submit";

interface PlansScreen {
  kind: "plans";
  cursor: number;
}

interface QuestionsScreen {
  kind: "questions";
  plan: StudyPlan;
  planCursor: number;
  cursor: number;
}

interface ProblemContext {
  questions: QuestionsScreen;
  question: StudyPlanQuestion;
  problem: Problem;
}

interface ProblemScreen {
  kind: "problem";
  context: ProblemContext;
  scroll: number;
}

interface TemplateLanguageScreen {
  kind: "template-language";
  context: ProblemContext;
  returnTo: ProblemScreen;
  snippets: CodeSnippet[];
  cursor: number;
}

interface TemplateScreen {
  kind: "template";
  context: ProblemContext;
  snippet: CodeSnippet;
  languageScreen: TemplateLanguageScreen;
  scroll: number;
}

type AuthReturnScreen = PlansScreen | QuestionsScreen | ProblemScreen;

type Screen =
  | PlansScreen
  | QuestionsScreen
  | ProblemScreen
  | TemplateLanguageScreen
  | TemplateScreen
  | { kind: "auth"; returnTo: AuthReturnScreen }
  | { kind: "auth-required"; context: ProblemContext; action: ActionKind }
  | {
      kind: "source";
      context: ProblemContext;
      action: ActionKind;
      value: string;
    }
  | {
      kind: "language";
      context: ProblemContext;
      action: ActionKind;
      sourcePath: string;
      options: LanguageOption[];
      inferredLangSlug: string | null;
      cursor: number;
    }
  | {
      kind: "confirm";
      context: ProblemContext;
      action: ActionKind;
      sourcePath: string;
      language: LanguageOption;
      languageScreen: Extract<Screen, { kind: "language" }>;
    }
  | {
      kind: "result";
      context: ProblemContext;
      result: JudgeResult | null;
      attempt: SubmissionAttempt | null;
      scroll: number;
    }
  | {
      kind: "history";
      context: ProblemContext;
      attempts: SubmissionAttempt[];
      cursor: number;
    }
  | {
      kind: "history-detail";
      context: ProblemContext;
      attempts: SubmissionAttempt[];
      cursor: number;
      scroll: number;
    };

interface BusyState {
  label: string;
}

interface Notice {
  tone: "error" | "info" | "warning";
  message: string;
}

interface FlatQuestion {
  section: string;
  question: StudyPlanQuestion;
}

interface RememberedSource {
  sourcePath: string;
  langSlug: string | null;
}

function flattenQuestions(plan: StudyPlan): FlatQuestion[] {
  return plan.sections.flatMap((section) =>
    section.questions.map((question) => ({
      section: section.name,
      question,
    })),
  );
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(Math.max(value, minimum), maximum);
}

function moveCursor(cursor: number, count: number, delta: number): number {
  if (count === 0) {
    return 0;
  }
  return clamp(cursor + delta, 0, count - 1);
}

function availableTemplates(problem: Problem): CodeSnippet[] {
  const seen = new Set<string>();
  return problem.codeSnippets.filter((snippet) => {
    if (snippet.code.trim().length === 0 || seen.has(snippet.langSlug)) {
      return false;
    }
    seen.add(snippet.langSlug);
    return true;
  });
}

function renderTemplateDocument(
  problem: Problem,
  snippet: CodeSnippet,
): string {
  return [
    `${snippet.lang} starter template (${snippet.langSlug})`,
    `Exact raw output: lc template ${problem.titleSlug} --lang ${snippet.langSlug}`,
    "",
    snippet.code,
  ].join("\n");
}

function viewportStart(cursor: number, count: number, capacity: number): number {
  if (count <= capacity) {
    return 0;
  }
  return clamp(cursor - Math.floor(capacity / 2), 0, count - capacity);
}

function terminalDimension(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function difficultyColor(difficulty: StudyPlanQuestion["difficulty"]): string {
  if (difficulty === "Easy") {
    return "green";
  }
  if (difficulty === "Medium") {
    return "yellow";
  }
  return "red";
}

function cleanInput(input: string): string {
  return Array.from(input)
    .filter((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code >= 32 && code !== 127;
    })
    .join("");
}

function deleteLastCharacter(value: string): string {
  return Array.from(value).slice(0, -1).join("");
}

function errorNotice(error: unknown): Notice {
  const appError = asAppError(error);
  return {
    tone: "error",
    message: `${appError.code}: ${appError.message}`,
  };
}

function isNavigationDown(input: string, key: Key): boolean {
  return input === "j" || key.downArrow;
}

function isNavigationUp(input: string, key: Key): boolean {
  return input === "k" || key.upArrow;
}

function Header({ screen }: { screen: Screen }) {
  let location = "Study Plans";
  if (screen.kind === "questions") {
    location = screen.plan.name;
  } else if ("context" in screen) {
    location = `${screen.context.questions.plan.name} / ${screen.context.problem.title}`;
  } else if (screen.kind === "auth") {
    location = "Authentication";
  }
  return (
    <Box justifyContent="space-between">
      <Text bold color="cyan">leetcode-cli</Text>
      <Text dimColor wrap="truncate-end">{location}</Text>
    </Box>
  );
}

function NoticeLine({ notice }: { notice: Notice | null }) {
  if (notice === null) {
    return null;
  }
  const color = notice.tone === "error" ? "red" : notice.tone === "warning" ? "yellow" : "cyan";
  return <Text color={color} wrap="truncate-end">{notice.message}</Text>;
}

function Footer({
  screen,
  busy,
  notice,
}: {
  screen: Screen;
  busy: BusyState | null;
  notice: Notice | null;
}) {
  if (busy !== null) {
    return (
      <Box flexDirection="column">
        <NoticeLine notice={notice} />
        <Text color="yellow">Working: {busy.label}</Text>
      </Box>
    );
  }
  let help = "j/k move  Enter open  a auth  q quit";
  switch (screen.kind) {
    case "questions":
      help = "j/k move  Enter problem  R refresh  a auth  Esc back  q quit";
      break;
    case "problem":
      help = "j/k scroll  t template  r run sample  s submit  h history  a auth  Esc back  q quit";
      break;
    case "template-language":
      help = "j/k choose language  Enter show template  Esc problem  q quit";
      break;
    case "template":
      help = "j/k scroll  Esc language  q quit";
      break;
    case "auth":
      help = "l login  L force login  o local logout  r refresh  Esc back  q quit";
      break;
    case "auth-required":
      help = "y open browser login  Esc cancel  q quit";
      break;
    case "source":
      help = "type relative path  Enter continue  Ctrl+U clear  Esc cancel";
      break;
    case "language":
      help = "j/k choose language  Enter continue  Esc path  q quit";
      break;
    case "confirm":
      help = screen.action === "submit"
        ? "y/Enter submit to LeetCode  Esc language  q quit"
        : "Enter run sample  Esc language  q quit";
      break;
    case "result":
      help = "j/k scroll  h history  Esc problem  q quit";
      break;
    case "history":
      help = "j/k move  Enter detail  Esc problem  q quit";
      break;
    case "history-detail":
      help = "j/k scroll  Esc history  q quit";
      break;
    default:
      break;
  }
  return (
    <Box flexDirection="column">
      <NoticeLine notice={notice} />
      <Text dimColor wrap="truncate-end">{help}</Text>
    </Box>
  );
}

function DocumentView({
  document,
  scroll,
  columns,
  capacity,
}: {
  document: string;
  scroll: number;
  columns: number;
  capacity: number;
}) {
  const lines = useMemo(
    () => wrapDocument(document, Math.max(20, columns - 2)),
    [columns, document],
  );
  const maxScroll = Math.max(0, lines.length - capacity);
  const safeScroll = clamp(scroll, 0, maxScroll);
  return (
    <Box flexDirection="column">
      {lines.slice(safeScroll, safeScroll + capacity).map((line, index) => (
        <Text key={`${safeScroll + index}:${line}`} wrap="truncate-end">{line || " "}</Text>
      ))}
      <Text dimColor>
        lines {lines.length === 0 ? 0 : safeScroll + 1}-{Math.min(lines.length, safeScroll + capacity)} / {lines.length}
      </Text>
    </Box>
  );
}

export function TuiApp({ services, workingDirectory }: TuiAppProps) {
  const { exit } = useApp();
  const windowSize = useWindowSize();
  const rows = terminalDimension(windowSize.rows, 24);
  const columns = terminalDimension(windowSize.columns, 80);
  const contentCapacity = Math.max(4, rows - 5);
  const documentCapacity = Math.max(3, contentCapacity - 1);
  const plans = useMemo(() => services.plans.listPlans(), [services.plans]);
  const [screen, setScreen] = useState<Screen>({ kind: "plans", cursor: 0 });
  const [busy, setBusy] = useState<BusyState | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [sourceMemory, setSourceMemory] = useState<Record<string, RememberedSource>>({});
  const [attemptRevision, setAttemptRevision] = useState(0);
  const mounted = useRef(true);
  const operationActive = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const runOperation = (
    label: string,
    operation: () => Promise<void>,
  ): void => {
    if (operationActive.current) {
      return;
    }
    operationActive.current = true;
    setNotice(null);
    setBusy({ label });
    void operation()
      .catch((error: unknown) => {
        if (mounted.current) {
          setNotice(errorNotice(error));
        }
      })
      .finally(() => {
        operationActive.current = false;
        if (mounted.current) {
          setBusy(null);
        }
      });
  };

  const loadPlan = (planIndex: number, refresh = false): void => {
    const summary = plans[planIndex];
    if (summary === undefined) {
      return;
    }
    runOperation(refresh ? `Refreshing ${summary.name}` : `Loading ${summary.name}`, async () => {
      const plan = refresh
        ? await services.plans.refreshPlan(summary.slug)
        : await services.plans.getPlan(summary.slug);
      if (!mounted.current) {
        return;
      }
      let cursor = 0;
      if (refresh && screen.kind === "questions") {
        const oldQuestion = flattenQuestions(screen.plan)[screen.cursor]?.question;
        const newRows = flattenQuestions(plan);
        const matching = newRows.findIndex(
          (row) => row.question.titleSlug === oldQuestion?.titleSlug,
        );
        cursor = matching >= 0 ? matching : clamp(screen.cursor, 0, Math.max(0, newRows.length - 1));
      }
      setScreen({ kind: "questions", plan, planCursor: planIndex, cursor });
    });
  };

  const loadProblem = (questionsScreen: QuestionsScreen): void => {
    const row = flattenQuestions(questionsScreen.plan)[questionsScreen.cursor];
    if (row === undefined) {
      return;
    }
    runOperation(`Loading ${row.question.title}`, async () => {
      const problem = await services.problems.getProblem(row.question.titleSlug);
      if (mounted.current) {
        setScreen({
          kind: "problem",
          context: { questions: questionsScreen, question: row.question, problem },
          scroll: 0,
        });
      }
    });
  };

  const refreshAuth = (returnTo?: AuthReturnScreen): void => {
    runOperation("Checking LeetCode session", async () => {
      const status = await services.auth.status();
      if (mounted.current) {
        setAuthStatus(status);
        if (returnTo !== undefined) {
          setScreen({ kind: "auth", returnTo });
        }
      }
    });
  };

  const login = (returnTo: AuthReturnScreen, force: boolean, fromRequired: boolean): void => {
    runOperation("Waiting for browser login", async () => {
      const result = await services.auth.login({
        force,
        onProgress: (message) => {
          if (mounted.current) {
            setBusy({ label: message });
          }
        },
      });
      if (!mounted.current) {
        return;
      }
      setAuthStatus({
        state: result.state,
        source: result.source,
        writable: result.writable,
        username: result.username,
      });
      setAttemptRevision((value) => value + 1);
      setScreen(returnTo);
      setNotice({
        tone: "info",
        message: fromRequired
          ? "Logged in. Press Run or Submit again when ready."
          : result.changed
            ? "Browser login completed."
            : "The current LeetCode session is already valid.",
      });
    });
  };

  const logout = (): void => {
    runOperation("Clearing local credentials", async () => {
      const changed = await services.auth.logout();
      const status = await services.auth.status();
      if (mounted.current) {
        setAuthStatus(status);
        setAttemptRevision((value) => value + 1);
        setNotice({
          tone: "info",
          message: changed
            ? "Credentials removed from the user config file; the browser session was not revoked."
            : "No credentials were stored in the user config file.",
        });
      }
    });
  };

  const beginJudgeAction = (problemScreen: ProblemScreen, action: ActionKind): void => {
    if (
      action === "run" &&
      (!problemScreen.context.problem.canRun || problemScreen.context.problem.sampleTestCase === null)
    ) {
      setNotice({ tone: "error", message: "This problem does not expose a runnable sample case." });
      return;
    }
    runOperation("Checking authentication", async () => {
      const status = await services.auth.status();
      if (!mounted.current) {
        return;
      }
      setAuthStatus(status);
      if (status.state !== "authenticated") {
        setScreen({
          kind: "auth-required",
          context: problemScreen.context,
          action,
        });
        return;
      }
      setScreen({
        kind: "source",
        context: problemScreen.context,
        action,
        value: sourceMemory[problemScreen.context.problem.ref]?.sourcePath ?? "",
      });
    });
  };

  const prepareSource = (sourceScreen: Extract<Screen, { kind: "source" }>): void => {
    runOperation("Reading source file", async () => {
      const source = await readWorkspaceSource(sourceScreen.value, workingDirectory);
      const language = resolveLanguage(
        source.relativePath,
        sourceScreen.context.problem.codeSnippets,
      );
      if (language.options.length === 0) {
        throw new AppError(
          "REMOTE_SCHEMA_ERROR",
          "LeetCode did not return any supported languages for this problem.",
        );
      }
      const inferredIndex = language.inferredLangSlug === null
        ? -1
        : language.options.findIndex(
          (option) => option.langSlug === language.inferredLangSlug,
        );
      const remembered = sourceMemory[sourceScreen.context.problem.ref];
      const rememberedIndex = remembered?.langSlug === null || remembered?.langSlug === undefined
        ? -1
        : language.options.findIndex(
          (option) => option.langSlug === remembered.langSlug,
        );
      if (mounted.current) {
        setSourceMemory((current) => ({
          ...current,
          [sourceScreen.context.problem.ref]: {
            sourcePath: source.relativePath,
            langSlug: current[sourceScreen.context.problem.ref]?.langSlug ?? null,
          },
        }));
        setScreen({
          kind: "language",
          context: sourceScreen.context,
          action: sourceScreen.action,
          sourcePath: source.relativePath,
          options: language.options,
          inferredLangSlug: language.inferredLangSlug,
          cursor: rememberedIndex >= 0 ? rememberedIndex : inferredIndex >= 0 ? inferredIndex : 0,
        });
      }
    });
  };

  const executeJudge = (confirm: Extract<Screen, { kind: "confirm" }>): void => {
    runOperation(confirm.action === "run" ? "Running sample on LeetCode" : "Submitting to LeetCode", async () => {
      const session = await services.auth.authenticated();
      if (mounted.current) {
        setAuthStatus({
          state: "authenticated",
          source: session.resolved.source,
          writable: session.resolved.writable,
          username: session.viewer.username,
        });
      }
      const source = await readWorkspaceSource(confirm.sourcePath, workingDirectory);
      const judge = services.createJudge(session.resolved.credentials);
      const request = {
        titleSlug: confirm.context.problem.titleSlug,
        questionId: confirm.context.problem.questionId,
        language: confirm.language.langSlug,
        sourceCode: source.sourceCode,
      };

      if (confirm.action === "run") {
        const sample = confirm.context.problem.sampleTestCase;
        if (sample === null) {
          throw new AppError(
            "INVALID_USAGE",
            "This problem does not expose a sample test case.",
          );
        }
        const result = await judge.run({ ...request, input: sample });
        if (mounted.current) {
          setScreen({
            kind: "result",
            context: confirm.context,
            result,
            attempt: null,
            scroll: 0,
          });
        }
        return;
      }

      let pending = services.attempts.createPrepared({
        accountUsername: session.viewer.username,
        problemRef: confirm.context.problem.ref,
        titleSlug: confirm.context.problem.titleSlug,
        language: confirm.language.langSlug,
        sourcePath: source.relativePath,
        sourceHash: source.sourceHash,
        sourceSnapshot: source.sourceCode,
      });
      let persistenceFailure: Notice | null = null;

      let remoteSubmissionId: string;
      try {
        remoteSubmissionId = await judge.startSubmission(request);
      } catch (error) {
        const startError = asAppError(error);
        if (startError.code === "SUBMISSION_START_UNKNOWN") {
          try {
            pending = services.attempts.markStartUnknown(pending.localId, {
              code: startError.code,
              message: startError.message,
            });
          } catch (storeError) {
            persistenceFailure = errorNotice(storeError);
          }
          if (mounted.current) {
            setAttemptRevision((value) => value + 1);
            setScreen({
              kind: "result",
              context: confirm.context,
              result: null,
              attempt: pending,
              scroll: 0,
            });
            setNotice({
              tone: "warning",
              message: persistenceFailure === null
                ? `${startError.message} The source was retained locally; do not retry until you check remote history.`
                : `${startError.message} Local history update also failed: ${persistenceFailure.message}`,
            });
          }
          return;
        }
        try {
          services.attempts.discardPrepared(pending.localId);
        } catch {
          // The original start error remains the actionable failure. A leftover
          // prepared row contains the exact source and is safer than deleting it.
        }
        throw startError;
      }

      try {
        pending = services.attempts.attachRemoteId(
          pending.localId,
          remoteSubmissionId,
        );
      } catch (error) {
        persistenceFailure = errorNotice(error);
      }

      try {
        const result = await judge.waitForSubmission(remoteSubmissionId);
        if (pending.state === "pending") {
          try {
            pending = services.attempts.complete(pending.localId, result);
          } catch (error) {
            persistenceFailure = errorNotice(error);
          }
        }
        if (mounted.current) {
          setAttemptRevision((value) => value + 1);
          setScreen({
            kind: "result",
            context: confirm.context,
            result,
            attempt: pending,
            scroll: 0,
          });
          if (persistenceFailure !== null) {
            setNotice({
              tone: "warning",
              message: `Judge completed, but local history could not be updated: ${persistenceFailure.message}`,
            });
          }
        }
      } catch (error) {
        const pollError = asAppError(error);
        if (pending.state === "pending") {
          try {
            pending = services.attempts.markUnknown(pending.localId, {
              code: pollError.code,
              message: pollError.message,
            });
          } catch (storeError) {
            persistenceFailure = errorNotice(storeError);
          }
        }
        if (mounted.current) {
          setAttemptRevision((value) => value + 1);
          setScreen({
            kind: "result",
            context: confirm.context,
            result: null,
            attempt: pending,
            scroll: 0,
          });
          setNotice({
            tone: "warning",
            message: persistenceFailure === null
              ? `Submission ${remoteSubmissionId} was recorded as unknown: ${pollError.message}`
              : `Submission outcome is unknown and history update failed: ${persistenceFailure.message}`,
          });
        }
      }
    });
  };

  const openHistory = (context: ProblemContext): void => {
    if (authStatus?.state !== "authenticated") {
      setScreen({ kind: "history", context, attempts: [], cursor: 0 });
      setNotice({
        tone: "info",
        message: "Open Auth and validate the current account to load account-scoped history.",
      });
      return;
    }
    try {
      const attempts = services.attempts.list(
        context.problem.ref,
        authStatus.username,
      );
      setScreen({ kind: "history", context, attempts, cursor: 0 });
      setNotice(null);
    } catch (error) {
      setNotice(errorNotice(error));
    }
  };

  const documentMaxScroll = (document: string): number =>
    Math.max(
      0,
      wrapDocument(document, Math.max(20, columns - 2)).length - documentCapacity,
    );

  const moveDocument = (
    current: number,
    document: string,
    input: string,
    key: Key,
  ): number => {
    const maximum = documentMaxScroll(document);
    if (key.home) {
      return 0;
    }
    if (key.end) {
      return maximum;
    }
    const page = Math.max(1, documentCapacity - 1);
    if (key.pageDown) {
      return clamp(current + page, 0, maximum);
    }
    if (key.pageUp) {
      return clamp(current - page, 0, maximum);
    }
    if (isNavigationDown(input, key)) {
      return clamp(current + 1, 0, maximum);
    }
    if (isNavigationUp(input, key)) {
      return clamp(current - 1, 0, maximum);
    }
    return current;
  };

  useInput((input, key) => {
    if (key.ctrl && input === "c") {
      if (busy === null) {
        exit();
      } else {
        setNotice({
          tone: "warning",
          message: "An operation is in progress. Wait for it to finish; close the login browser to cancel authentication.",
        });
      }
      return;
    }
    if (busy !== null) {
      return;
    }
    if (screen.kind !== "source" && input === "q") {
      exit();
      return;
    }

    switch (screen.kind) {
      case "plans": {
        if (isNavigationDown(input, key)) {
          setScreen({ ...screen, cursor: moveCursor(screen.cursor, plans.length, 1) });
        } else if (isNavigationUp(input, key)) {
          setScreen({ ...screen, cursor: moveCursor(screen.cursor, plans.length, -1) });
        } else if (key.return) {
          loadPlan(screen.cursor);
        } else if (input === "a") {
          setScreen({ kind: "auth", returnTo: screen });
          refreshAuth();
        }
        break;
      }
      case "questions": {
        const questionCount = flattenQuestions(screen.plan).length;
        if (isNavigationDown(input, key)) {
          setScreen({ ...screen, cursor: moveCursor(screen.cursor, questionCount, 1) });
        } else if (isNavigationUp(input, key)) {
          setScreen({ ...screen, cursor: moveCursor(screen.cursor, questionCount, -1) });
        } else if (key.return) {
          loadProblem(screen);
        } else if (input === "R") {
          loadPlan(screen.planCursor, true);
        } else if (input === "a") {
          setScreen({ kind: "auth", returnTo: screen });
          refreshAuth();
        } else if (key.escape) {
          setScreen({ kind: "plans", cursor: screen.planCursor });
        }
        break;
      }
      case "problem": {
        const document = renderProblemDocument(screen.context.problem);
        const nextScroll = moveDocument(screen.scroll, document, input, key);
        if (nextScroll !== screen.scroll) {
          setScreen({ ...screen, scroll: nextScroll });
        } else if (input === "t") {
          const snippets = availableTemplates(screen.context.problem);
          if (snippets.length === 0) {
            setNotice({
              tone: "warning",
              message: "This problem does not expose any non-empty starter code templates.",
            });
          } else {
            setNotice(null);
            setScreen({
              kind: "template-language",
              context: screen.context,
              returnTo: screen,
              snippets,
              cursor: 0,
            });
          }
        } else if (input === "r") {
          beginJudgeAction(screen, "run");
        } else if (input === "s") {
          beginJudgeAction(screen, "submit");
        } else if (input === "h") {
          openHistory(screen.context);
        } else if (input === "a") {
          setScreen({ kind: "auth", returnTo: screen });
          refreshAuth();
        } else if (key.escape) {
          setScreen(screen.context.questions);
        }
        break;
      }
      case "template-language": {
        if (isNavigationDown(input, key)) {
          setScreen({ ...screen, cursor: moveCursor(screen.cursor, screen.snippets.length, 1) });
        } else if (isNavigationUp(input, key)) {
          setScreen({ ...screen, cursor: moveCursor(screen.cursor, screen.snippets.length, -1) });
        } else if (key.return) {
          const snippet = screen.snippets[screen.cursor];
          if (snippet !== undefined) {
            setScreen({
              kind: "template",
              context: screen.context,
              snippet,
              languageScreen: screen,
              scroll: 0,
            });
          }
        } else if (key.escape) {
          setScreen(screen.returnTo);
        }
        break;
      }
      case "template": {
        const document = renderTemplateDocument(
          screen.context.problem,
          screen.snippet,
        );
        const nextScroll = moveDocument(screen.scroll, document, input, key);
        if (nextScroll !== screen.scroll) {
          setScreen({ ...screen, scroll: nextScroll });
        } else if (key.escape) {
          setScreen(screen.languageScreen);
        }
        break;
      }
      case "auth": {
        if (key.escape) {
          setScreen(screen.returnTo);
        } else if (input === "l") {
          login(screen.returnTo, false, false);
        } else if (input === "L") {
          login(screen.returnTo, true, false);
        } else if (input === "o") {
          logout();
        } else if (input === "r") {
          refreshAuth();
        }
        break;
      }
      case "auth-required": {
        if (input === "y" || key.return) {
          login(
            { kind: "problem", context: screen.context, scroll: 0 },
            false,
            true,
          );
        } else if (key.escape || input === "n") {
          setScreen({ kind: "problem", context: screen.context, scroll: 0 });
        }
        break;
      }
      case "source": {
        if (key.escape) {
          setScreen({ kind: "problem", context: screen.context, scroll: 0 });
        } else if (key.return) {
          prepareSource(screen);
        } else if (key.backspace || key.delete) {
          setScreen({ ...screen, value: deleteLastCharacter(screen.value) });
        } else if (key.ctrl && input === "u") {
          setScreen({ ...screen, value: "" });
        } else {
          const appended = cleanInput(input);
          if (appended.length > 0) {
            setScreen({ ...screen, value: screen.value + appended });
          }
        }
        break;
      }
      case "language": {
        if (isNavigationDown(input, key)) {
          setScreen({ ...screen, cursor: moveCursor(screen.cursor, screen.options.length, 1) });
        } else if (isNavigationUp(input, key)) {
          setScreen({ ...screen, cursor: moveCursor(screen.cursor, screen.options.length, -1) });
        } else if (key.return) {
          const language = screen.options[screen.cursor];
          if (language !== undefined) {
            setSourceMemory((current) => ({
              ...current,
              [screen.context.problem.ref]: {
                sourcePath: screen.sourcePath,
                langSlug: language.langSlug,
              },
            }));
            setScreen({
              kind: "confirm",
              context: screen.context,
              action: screen.action,
              sourcePath: screen.sourcePath,
              language,
              languageScreen: screen,
            });
          }
        } else if (key.escape) {
          setScreen({
            kind: "source",
            context: screen.context,
            action: screen.action,
            value: screen.sourcePath,
          });
        }
        break;
      }
      case "confirm": {
        if (
          (screen.action === "run" && key.return) ||
          (screen.action === "submit" && (input === "y" || key.return))
        ) {
          executeJudge(screen);
        } else if (key.escape) {
          setScreen(screen.languageScreen);
        }
        break;
      }
      case "result": {
        const document = screen.result !== null
          ? renderRunDocument(screen.result)
          : screen.attempt !== null
            ? renderAttemptDocument(screen.attempt)
            : "No judge result is available.";
        const nextScroll = moveDocument(screen.scroll, document, input, key);
        if (nextScroll !== screen.scroll) {
          setScreen({ ...screen, scroll: nextScroll });
        } else if (input === "h") {
          openHistory(screen.context);
        } else if (key.escape) {
          setScreen({ kind: "problem", context: screen.context, scroll: 0 });
        }
        break;
      }
      case "history": {
        if (isNavigationDown(input, key)) {
          setScreen({ ...screen, cursor: moveCursor(screen.cursor, screen.attempts.length, 1) });
        } else if (isNavigationUp(input, key)) {
          setScreen({ ...screen, cursor: moveCursor(screen.cursor, screen.attempts.length, -1) });
        } else if (key.return && screen.attempts.length > 0) {
          setScreen({ ...screen, kind: "history-detail", scroll: 0 });
        } else if (key.escape) {
          setScreen({ kind: "problem", context: screen.context, scroll: 0 });
        }
        break;
      }
      case "history-detail": {
        const attempt = screen.attempts[screen.cursor];
        const document = attempt === undefined ? "Attempt not found." : renderAttemptDocument(attempt);
        const nextScroll = moveDocument(screen.scroll, document, input, key);
        if (nextScroll !== screen.scroll) {
          setScreen({ ...screen, scroll: nextScroll });
        } else if (key.escape) {
          setScreen({
            kind: "history",
            context: screen.context,
            attempts: screen.attempts,
            cursor: screen.cursor,
          });
        }
        break;
      }
    }
  });

  let content: React.ReactNode;
  if (screen.kind === "plans") {
    const start = viewportStart(screen.cursor, plans.length, contentCapacity);
    content = (
      <Box flexDirection="column">
        <Text bold>Choose a public Study Plan</Text>
        {plans.slice(start, start + contentCapacity - 1).map((plan, index) => {
          const actualIndex = start + index;
          return (
            <Text key={plan.slug} inverse={actualIndex === screen.cursor}>
              {actualIndex === screen.cursor ? ">" : " "} {plan.name}
            </Text>
          );
        })}
      </Box>
    );
  } else if (screen.kind === "questions") {
    const rowsForPlan = flattenQuestions(screen.plan);
    const start = viewportStart(screen.cursor, rowsForPlan.length, contentCapacity - 1);
    const states: Map<string, ProblemAttemptState> = authStatus?.state === "authenticated"
      ? services.attempts.problemStates(
        rowsForPlan.map((row) => row.question.ref),
        authStatus.username,
      )
      : new Map(
        rowsForPlan.map((row) => [row.question.ref, "untouched"] as const),
      );
    void attemptRevision;
    content = (
      <Box flexDirection="column">
        <Text bold>
          {screen.plan.name} ({rowsForPlan.length} problems){authStatus?.state === "authenticated" ? "" : "  "}
          {authStatus?.state === "authenticated" ? null : <Text dimColor>a Auth to load account progress</Text>}
        </Text>
        {rowsForPlan.slice(start, start + contentCapacity - 1).map((row, index) => {
          const actualIndex = start + index;
          const state = states.get(row.question.ref) ?? "untouched";
          return (
            <Text key={`${row.section}:${row.question.ref}`} inverse={actualIndex === screen.cursor} wrap="truncate-end">
              {actualIndex === screen.cursor ? ">" : " "} {statusGlyph(state)} {row.question.frontendId}. {row.question.title}{" "}
              <Text color={difficultyColor(row.question.difficulty)}>{row.question.difficulty}</Text>{" "}
              <Text dimColor>[{row.section}]</Text>
            </Text>
          );
        })}
      </Box>
    );
  } else if (screen.kind === "problem") {
    content = (
      <DocumentView
        document={renderProblemDocument(screen.context.problem)}
        scroll={screen.scroll}
        columns={columns}
        capacity={documentCapacity}
      />
    );
  } else if (screen.kind === "template-language") {
    const capacity = Math.max(2, contentCapacity - 1);
    const start = viewportStart(screen.cursor, screen.snippets.length, capacity);
    content = (
      <Box flexDirection="column">
        <Text bold>Choose starter template language</Text>
        {screen.snippets.slice(start, start + capacity).map((snippet, index) => {
          const actualIndex = start + index;
          return (
            <Text key={snippet.langSlug} inverse={actualIndex === screen.cursor}>
              {actualIndex === screen.cursor ? ">" : " "} {snippet.lang} ({snippet.langSlug})
            </Text>
          );
        })}
      </Box>
    );
  } else if (screen.kind === "template") {
    content = (
      <DocumentView
        document={renderTemplateDocument(screen.context.problem, screen.snippet)}
        scroll={screen.scroll}
        columns={columns}
        capacity={documentCapacity}
      />
    );
  } else if (screen.kind === "auth") {
    content = (
      <Box flexDirection="column">
        <Text bold>LeetCode authentication</Text>
        <Text>State: {authStatus?.state ?? "checking"}</Text>
        <Text>Account: {authStatus?.username ?? "(unknown)"}</Text>
        <Text>Source: {authStatus?.source ?? "(none)"}</Text>
        <Text>Writable: {authStatus?.writable === false ? "no" : "yes"}</Text>
        <Text dimColor>Logout removes credentials only from the user config file. It never revokes the browser session.</Text>
      </Box>
    );
  } else if (screen.kind === "auth-required") {
    content = (
      <Box flexDirection="column">
        <Text bold color="yellow">Authentication required</Text>
        <Text>{screen.action === "run" ? "Run Code" : "Submit"} requires a valid LeetCode session.</Text>
        <Text>Open an isolated browser login window now? [y/N]</Text>
        <Text dimColor>After login you return here; the action is not replayed automatically.</Text>
      </Box>
    );
  } else if (screen.kind === "source") {
    const visibleValue = screen.value.slice(-Math.max(10, columns - 12));
    content = (
      <Box flexDirection="column">
        <Text bold>{screen.action === "run" ? "Run sample" : "Submit"}: choose source</Text>
        <Text dimColor>Root: {workingDirectory}</Text>
        <Text>Path: {visibleValue}<Text inverse> </Text></Text>
        <Text dimColor>Only regular files inside this directory are accepted (maximum 256 KiB).</Text>
      </Box>
    );
  } else if (screen.kind === "language") {
    const capacity = Math.max(2, contentCapacity - 3);
    const start = viewportStart(screen.cursor, screen.options.length, capacity);
    content = (
      <Box flexDirection="column">
        <Text bold>Choose LeetCode language</Text>
        <Text>Source: {screen.sourcePath}</Text>
        <Text dimColor>Extension inference preselects a language; you can always override it.</Text>
        {screen.options.slice(start, start + capacity).map((option, index) => {
          const actualIndex = start + index;
          const inferred = option.langSlug === screen.inferredLangSlug;
          return (
            <Text key={option.langSlug} inverse={actualIndex === screen.cursor}>
              {actualIndex === screen.cursor ? ">" : " "} {option.label} ({option.langSlug}){inferred ? " [inferred]" : ""}
            </Text>
          );
        })}
      </Box>
    );
  } else if (screen.kind === "confirm") {
    content = (
      <Box flexDirection="column">
        <Text bold color={screen.action === "submit" ? "yellow" : "cyan"}>
          Confirm {screen.action === "submit" ? "remote submission" : "sample run"}
        </Text>
        <Text>Problem: {screen.context.problem.frontendId}. {screen.context.problem.title}</Text>
        <Text>Source: {screen.sourcePath}</Text>
        <Text>Language: {screen.language.label} ({screen.language.langSlug})</Text>
        {screen.action === "submit" ? (
          <Text color="yellow">The latest file contents will be sent to LeetCode and snapshotted locally. Continue? [y/N]</Text>
        ) : (
          <Text>LeetCode sample input: {screen.context.problem.sampleTestCase ?? "(none)"}</Text>
        )}
      </Box>
    );
  } else if (screen.kind === "result") {
    const document = screen.result !== null
      ? renderRunDocument(screen.result)
      : screen.attempt !== null
        ? renderAttemptDocument(screen.attempt)
        : "No judge result is available.";
    content = (
      <DocumentView
        document={document}
        scroll={screen.scroll}
        columns={columns}
        capacity={documentCapacity}
      />
    );
  } else if (screen.kind === "history") {
    const capacity = Math.max(2, contentCapacity - 1);
    const start = viewportStart(screen.cursor, screen.attempts.length, capacity);
    content = (
      <Box flexDirection="column">
        <Text bold>Local Submit history ({screen.attempts.length})</Text>
        {screen.attempts.length === 0 ? <Text dimColor>No submissions recorded by this CLI for the current account.</Text> : null}
        {screen.attempts.slice(start, start + capacity).map((attempt, index) => {
          const actualIndex = start + index;
          return (
            <Text key={attempt.localId} inverse={actualIndex === screen.cursor} wrap="truncate-end">
              {actualIndex === screen.cursor ? ">" : " "} {attemptVerdict(attempt)}  {attempt.language}  {attempt.createdAt}
            </Text>
          );
        })}
      </Box>
    );
  } else {
    const attempt = screen.attempts[screen.cursor];
    content = (
      <DocumentView
        document={attempt === undefined ? "Attempt not found." : renderAttemptDocument(attempt)}
        scroll={screen.scroll}
        columns={columns}
        capacity={documentCapacity}
      />
    );
  }

  return (
    <Box flexDirection="column" height={rows} width={columns}>
      <Header screen={screen} />
      <Box borderStyle="single" borderLeft={false} borderRight={false} flexDirection="column" flexGrow={1} overflow="hidden">
        {content}
      </Box>
      <Footer screen={screen} busy={busy} notice={notice} />
    </Box>
  );
}
