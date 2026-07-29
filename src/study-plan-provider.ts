import { z } from "zod";
import type {
  StudyPlan,
  StudyPlanQuestion,
  StudyPlanSlug,
  StudyPlanSummary,
} from "./contracts.ts";
import { AppError } from "./errors.ts";

const DEFAULT_ORIGIN = "https://leetcode.com";
const DEFAULT_USER_AGENT = "leetcode-cli/0.0.1";

export const BUILTIN_STUDY_PLANS = [
  { provider: "leetcode", slug: "leetcode-75", name: "LeetCode 75" },
  {
    provider: "leetcode",
    slug: "top-interview-150",
    name: "Top Interview 150",
  },
  {
    provider: "leetcode",
    slug: "top-100-liked",
    name: "Top 100 Liked",
  },
] as const satisfies readonly StudyPlanSummary[];

const STUDY_PLAN_QUERY = `
query studyPlanV2Detail($slug: String!) {
  studyPlanV2Detail(planSlug: $slug) {
    slug
    name
    description
    premiumOnly
    planSubGroups {
      slug
      name
      questions {
        title
        titleSlug
        questionFrontendId
        difficulty
        paidOnly
        topicTags {
          name
          slug
        }
      }
    }
  }
}`;

const difficultySchema = z
  .enum(["Easy", "Medium", "Hard", "EASY", "MEDIUM", "HARD"])
  .transform((value) => {
    const normalized = value.toLowerCase();
    return `${normalized[0]?.toUpperCase() ?? ""}${normalized.slice(1)}` as
      | "Easy"
      | "Medium"
      | "Hard";
  });

const topicTagSchema = z.object({
  name: z.string(),
  slug: z.string(),
});

const questionSchema = z.object({
  title: z.string(),
  titleSlug: z.string(),
  questionFrontendId: z.union([z.string(), z.number()]).transform(String),
  difficulty: difficultySchema,
  paidOnly: z.boolean(),
  topicTags: z.array(topicTagSchema).nullable().optional(),
});

const sectionSchema = z.object({
  slug: z.string(),
  name: z.string(),
  questions: z.array(questionSchema),
});

const planSchema = z.object({
  slug: z.string(),
  name: z.string(),
  description: z.string().nullable().optional(),
  premiumOnly: z.boolean(),
  planSubGroups: z.array(sectionSchema),
});

const graphQlSchema = z
  .object({
    data: z
      .object({
        studyPlanV2Detail: planSchema.nullable().optional(),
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

const supportedSlugs = new Set<string>(
  BUILTIN_STUDY_PLANS.map((plan) => plan.slug),
);

function normalizeOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    throw new AppError("INVALID_USAGE", "Study Plan origin is not a valid URL.", {
      cause: error,
    });
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new AppError(
      "INVALID_USAGE",
      "Study Plan origin must use HTTP or HTTPS.",
    );
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new AppError(
      "INVALID_USAGE",
      "Study Plan origin must not contain credentials.",
    );
  }
  return url.origin;
}

function requireSupportedSlug(value: string): StudyPlanSlug {
  const slug = value.trim();
  if (!supportedSlugs.has(slug)) {
    throw new AppError(
      "INVALID_USAGE",
      "Unknown Study Plan. Choose one of the built-in plans.",
      { details: { supported: BUILTIN_STUDY_PLANS.map((plan) => plan.slug) } },
    );
  }
  return slug as StudyPlanSlug;
}

function clonePlan(plan: StudyPlan): StudyPlan {
  return structuredClone(plan);
}

export interface StudyPlanCache {
  get(slug: StudyPlanSlug): StudyPlan | undefined;
  set(slug: StudyPlanSlug, plan: StudyPlan): void;
  invalidate(slug?: StudyPlanSlug): void;
}

/** A process-local, disposable cache. It never persists account or progress data. */
export class MemoryStudyPlanCache implements StudyPlanCache {
  private readonly plans = new Map<StudyPlanSlug, StudyPlan>();

  get(slug: StudyPlanSlug): StudyPlan | undefined {
    const plan = this.plans.get(slug);
    return plan === undefined ? undefined : clonePlan(plan);
  }

  set(slug: StudyPlanSlug, plan: StudyPlan): void {
    this.plans.set(slug, clonePlan(plan));
  }

  invalidate(slug?: StudyPlanSlug): void {
    if (slug === undefined) {
      this.plans.clear();
      return;
    }
    this.plans.delete(slug);
  }
}

export interface GetStudyPlanOptions {
  refresh?: boolean;
}

export interface LeetCodeStudyPlanProviderOptions {
  origin?: string;
  /** Test-only escape hatch. The production provider is pinned to leetcode.com. */
  unsafeAllowCustomOrigin?: boolean;
  userAgent?: string;
  requestTimeoutMs?: number;
  fetch?: typeof globalThis.fetch;
  cache?: StudyPlanCache;
}

interface InFlightPlan {
  generation: number;
  promise: Promise<StudyPlan>;
}

export class LeetCodeStudyPlanProvider {
  private readonly origin: string;
  private readonly userAgent: string;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly cache: StudyPlanCache;
  private readonly generations = new Map<StudyPlanSlug, number>();
  private readonly inFlight = new Map<StudyPlanSlug, InFlightPlan>();

  constructor(options: LeetCodeStudyPlanProviderOptions = {}) {
    this.origin = normalizeOrigin(options.origin ?? DEFAULT_ORIGIN);
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.cache = options.cache ?? new MemoryStudyPlanCache();

    if (
      this.origin !== DEFAULT_ORIGIN &&
      options.unsafeAllowCustomOrigin !== true
    ) {
      throw new AppError(
        "INVALID_USAGE",
        "Custom Study Plan origins are only allowed by the test escape hatch.",
      );
    }
    if (!Number.isFinite(this.requestTimeoutMs) || this.requestTimeoutMs <= 0) {
      throw new AppError(
        "INVALID_USAGE",
        "Study Plan request timeout must be a positive number.",
      );
    }
    if (this.userAgent.trim().length === 0) {
      throw new AppError("INVALID_USAGE", "Study Plan user agent cannot be empty.");
    }
  }

  listPlans(): StudyPlanSummary[] {
    return BUILTIN_STUDY_PLANS.map((plan) => ({ ...plan }));
  }

  async getPlan(
    value: StudyPlanSlug | string,
    options: GetStudyPlanOptions = {},
  ): Promise<StudyPlan> {
    const slug = requireSupportedSlug(value);
    if (options.refresh !== true) {
      const cached = this.cache.get(slug);
      if (cached !== undefined) {
        return cached;
      }
    }
    return this.loadPlan(slug);
  }

  async refreshPlan(value: StudyPlanSlug | string): Promise<StudyPlan> {
    return this.getPlan(value, { refresh: true });
  }

  invalidate(value?: StudyPlanSlug | string): void {
    if (value === undefined) {
      for (const plan of BUILTIN_STUDY_PLANS) {
        this.bumpGeneration(plan.slug);
      }
      this.cache.invalidate();
      return;
    }
    const slug = requireSupportedSlug(value);
    this.bumpGeneration(slug);
    this.cache.invalidate(slug);
  }

  private loadPlan(slug: StudyPlanSlug): Promise<StudyPlan> {
    const generation = this.generations.get(slug) ?? 0;
    const existing = this.inFlight.get(slug);
    if (existing !== undefined && existing.generation === generation) {
      return existing.promise.then(clonePlan);
    }

    const promise = this.fetchPlan(slug)
      .then((plan) => {
        if ((this.generations.get(slug) ?? 0) === generation) {
          this.cache.set(slug, plan);
        }
        return plan;
      })
      .finally(() => {
        const current = this.inFlight.get(slug);
        if (current?.promise === promise) {
          this.inFlight.delete(slug);
        }
      });
    this.inFlight.set(slug, { generation, promise });
    return promise.then(clonePlan);
  }

  private bumpGeneration(slug: StudyPlanSlug): void {
    this.generations.set(slug, (this.generations.get(slug) ?? 0) + 1);
  }

  private async fetchPlan(slug: StudyPlanSlug): Promise<StudyPlan> {
    const payload = await this.requestJson({
      method: "POST",
      credentials: "omit",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        referer: `${this.origin}/studyplan/${slug}/`,
        "user-agent": this.userAgent,
      },
      body: JSON.stringify({
        operationName: "studyPlanV2Detail",
        variables: { slug },
        query: STUDY_PLAN_QUERY,
      }),
    });

    const parsed = graphQlSchema.safeParse(payload);
    if (!parsed.success) {
      throw new AppError(
        "REMOTE_SCHEMA_ERROR",
        "LeetCode returned an unexpected Study Plan response.",
        { details: { issues: parsed.error.issues.length } },
      );
    }
    if (parsed.data.errors?.length) {
      throw new AppError(
        "REMOTE_REJECTED",
        "LeetCode rejected the Study Plan query.",
        {
          details: {
            remoteMessage: parsed.data.errors[0]?.message.slice(0, 500),
          },
        },
      );
    }

    const remotePlan = parsed.data.data?.studyPlanV2Detail;
    if (remotePlan === undefined || remotePlan === null) {
      throw new AppError(
        "REMOTE_SCHEMA_ERROR",
        "LeetCode Study Plan response did not contain the requested plan.",
      );
    }
    if (remotePlan.slug !== slug) {
      throw new AppError(
        "REMOTE_SCHEMA_ERROR",
        "LeetCode returned a different Study Plan than requested.",
      );
    }

    return {
      provider: "leetcode",
      slug,
      name: remotePlan.name,
      description: remotePlan.description ?? null,
      premiumOnly: remotePlan.premiumOnly,
      sections: remotePlan.planSubGroups.map((section, sectionIndex) => ({
        slug: section.slug,
        name: section.name,
        order: sectionIndex,
        questions: section.questions.map(
          (question, questionIndex): StudyPlanQuestion => ({
            provider: "leetcode",
            ref: `leetcode:${question.titleSlug}`,
            frontendId: question.questionFrontendId,
            title: question.title,
            titleSlug: question.titleSlug,
            difficulty: question.difficulty,
            paidOnly: question.paidOnly,
            topicTags: question.topicTags ?? [],
            order: questionIndex,
          }),
        ),
      })),
    };
  }

  private async requestJson(init: RequestInit): Promise<unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    let response: Response;
    let text: string;
    try {
      response = await this.fetchImpl(`${this.origin}/graphql`, {
        ...init,
        signal: controller.signal,
      });
      text = await response.text();
    } catch (error) {
      const message = controller.signal.aborted
        ? "LeetCode Study Plan request timed out."
        : "Could not reach LeetCode for Study Plans.";
      throw new AppError("REMOTE_NETWORK_ERROR", message, { cause: error });
    } finally {
      clearTimeout(timeout);
    }

    if (response.status === 429) {
      throw new AppError("RATE_LIMITED", "LeetCode rate-limited the Study Plan request.", {
        details: { retryAfter: response.headers.get("retry-after") },
      });
    }
    if (!response.ok) {
      throw new AppError(
        "REMOTE_HTTP_ERROR",
        `LeetCode returned HTTP ${response.status} for the Study Plan request.`,
        { details: { status: response.status } },
      );
    }

    try {
      return JSON.parse(text) as unknown;
    } catch (error) {
      throw new AppError(
        "REMOTE_SCHEMA_ERROR",
        "LeetCode returned a non-JSON Study Plan response.",
        { cause: error },
      );
    }
  }
}
