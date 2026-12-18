// LightSpot.ai MCP tools, registered once and shared by the npm stdio server
// (mcp/src/index.ts, API-key auth) and the remote HTTPS connector (app/mcp,
// OAuth). Both pass a McpServer, a client factory and their own options.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  LightSpotError,
  type ApiActionPlan,
  type ApiAuditFull,
  type ApiCompetitorRun,
  type ApiExpertReport,
  type ApiQuestionEdit,
  type ApiQuestions,
  type AuditLang,
  type LightSpotClient,
} from "./client.ts";

/** Shared `lang` input of the tools that return audit texts. */
const auditLang = z
  .enum(["fr", "en"])
  .optional()
  .describe(
    "Language of the issue labels, fixes and details: pass the language the user is writing in (fr or en). " +
      "Defaults to English. Findings written by the AI analysis stay in the language of the audited site.",
  );

/** Noms des outils enregistrés (la parité avec registerLightspotTools est testée). */
export const LIGHTSPOT_TOOL_NAMES = [
  "audit_and_wait", "run_audit", "get_audit_status", "get_audit", "list_sites", "get_site",
  "list_site_audits", "get_competitors", "get_expert_report", "get_action_plan", "get_editorial_calendar",
  "create_editorial_calendar", "get_questions", "update_questions", "run_competitor_analysis",
] as const;

export type ToolsOptions = { mode: "api-key" | "oauth"; auditWaitTimeoutMs: number };

/** Base poll interval of audit_and_wait: two parallel calls stay under 30 requests/minute. */
export const AUDIT_POLL_INTERVAL_MS = 5_000;

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
};

/** `compact` drops the indentation: about a fifth fewer tokens on large payloads (the action plan). */
function ok(data: unknown, compact = false): ToolResult {
  return { content: [{ type: "text", text: compact ? JSON.stringify(data) : JSON.stringify(data, null, 2) }] };
}

function fail(message: string): ToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

async function run(fn: () => Promise<unknown>, { compact = false }: { compact?: boolean } = {}): Promise<ToolResult> {
  try {
    return ok(await fn(), compact);
  } catch (e) {
    if (e instanceof LightSpotError) {
      const retry = e.retryAfter ? ` Retry in ${e.retryAfter}s.` : "";
      return fail(`${e.message} (code: ${e.code}).${retry}`);
    }
    return fail(e instanceof Error ? e.message : String(e));
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Trim a full audit into an LLM-friendly summary (keeps the actionable parts). */
function summarize(a: ApiAuditFull) {
  return {
    id: a.id,
    url: a.url,
    status: a.status,
    score: a.score, // { global, seo, geo, grade }
    detectedStack: a.detectedStack,
    pagesAudited: a.pages.length,
    issueCount: a.issues.length,
    topActions: a.topActions,
    topIssues: a.issues.slice(0, 10).map((i) => ({
      id: i.id,
      label: i.label,
      severity: i.severity,
      affectedPages: i.affectedPages,
      // What the audit found on the page (counts, names, URLs): the fix may be
      // the report's general wording, the specifics live here.
      detail: i.detail ?? null,
      fix: i.fix ?? null,
    })),
    topKeywords: a.keywords.slice(0, 10),
    shareToken: a.shareToken,
  };
}

/** Pages listed per action in the summary (the full plan lists them all). */
const PLAN_SUMMARY_PAGES = 10;

type PlanSource = ApiActionPlan["actions"][number]["source"];

/** Summary text cap: the full text comes with actionId. */
const PLAN_SUMMARY_TEXT = 200;

/** Cut a long text at a word boundary, marked with an ellipsis. */
function clip(text: string | null, max = PLAN_SUMMARY_TEXT): string | null {
  if (text === null || text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/**
 * Trim an action plan into an LLM-friendly summary: every action (or those of
 * one source), capped page lists, no link or fix prompt — get_action_plan with
 * actionId returns them for the action being worked on.
 */
function summarizeActionPlan(p: ApiActionPlan, source?: PlanSource) {
  const actions = source ? p.actions.filter((a) => a.source === source) : p.actions;
  // Pages on the site's own domain are listed as paths (siteUrl gives the origin):
  // long product URLs would otherwise weigh on the summary.
  let origin: string | null = null;
  try { origin = new URL(p.siteUrl).origin; } catch { /* keep absolute URLs */ }
  const shorten = (page: string) => (origin && page.startsWith(`${origin}/`) ? page.slice(origin.length) : page);
  return {
    siteId: p.siteId,
    siteUrl: p.siteUrl,
    locale: p.locale,
    audit: p.audit,
    progress: p.progress,
    criteria: p.criteria,
    validated: p.validated.map((v) => ({ criterionId: v.criterionId, title: v.title, pageCount: v.pages.length })),
    sources: p.sources,
    weightedByTraffic: p.weightedByTraffic,
    hiddenCount: p.hiddenCount,
    actionCount: actions.length,
    ...(source ? { totalActionCount: p.actions.length } : {}),
    actions: actions.map((a) => ({
      id: a.id,
      position: a.position,
      source: a.source,
      title: a.title,
      description: clip(a.description),
      evidence: clip(a.evidence),
      impact: a.impact,
      effort: a.effort,
      regression: a.regression,
      pageCount: a.pages.length,
      pages: a.pages.slice(0, PLAN_SUMMARY_PAGES).map(shorten),
      questions: a.questions,
      progress: a.progress,
    })),
  };
}

/** Trim a competitor run into an LLM-friendly summary. */
function summarizeCompetitors(r: ApiCompetitorRun) {
  // While a newer analysis runs (or after it failed), show the previous results.
  const shown = r.status !== "DONE" && r.lastCompleted ? r.lastCompleted : r;
  const note =
    shown === r
      ? undefined
      : r.status === "FAILED"
        ? `The latest analysis failed; these are the results of the previous one (${shown.completedAt}).`
        : `A new analysis is ${r.status.toLowerCase()}; these are the results of the previous one (${shown.completedAt}).`;
  return {
    status: r.status,
    runId: r.runId,
    completedAt: shown.completedAt,
    competitors: shown.competitors, // already sorted by descending citationCount by the API
    topActions: shown.recommendations?.actions.slice(0, 5) ?? [],
    ...(note ? { note } : {}),
  };
}

/** Shared `market` input of the question tools. */
const questionMarket = z
  .string()
  .min(1)
  .max(20)
  .optional()
  .describe('Market key, as listed by get_questions: "primary" (default) or a secondary market such as "be".');

/** Trim the tracked questions into an LLM-friendly view. */
function summarizeQuestions(q: ApiQuestions) {
  const notes: string[] = [];
  if (q.version === null) {
    notes.push(
      "No tracked questions yet for this market: LightSpot generates them at the site's first visibility check (on Halo and Zenith, the first competitor analysis also generates them for the primary market). " +
        "They can be changed with update_questions after that.",
    );
  } else if (q.summary.pending > 0) {
    notes.push(
      "Pending questions have no valid result yet (added or reworded since the last check, or no assistant answered): they are measured at the next visibility check.",
    );
  }
  return {
    market: q.market,
    otherMarkets: q.markets.filter((m) => m.key !== q.market.key).map((m) => m.key),
    cap: q.cap,
    lastCheckedAt: q.lastCheckedAt,
    summary: q.summary,
    questions: q.questions.map(({ text, status, citedBy }) => ({ text, status, citedBy })),
    ...(notes.length ? { notes } : {}),
  };
}

function summarizeQuestionEdit(e: ApiQuestionEdit) {
  return {
    changed: e.changed,
    market: e.market,
    total: e.total,
    cap: e.cap,
    added: e.added,
    removed: e.removed,
    replaced: e.replaced,
    skipped: e.skipped,
    questions: e.questions.map((q) => q.text),
    ...(e.changed
      ? { note: "New or reworded questions show results after the next visibility check; until then the share-of-voice figures restart from zero." }
      : {}),
  };
}

const EXPERT_KEYS = [
  "seo-technical",
  "seo-content",
  "seo-geo",
  "seo-schema",
  "seo-sitemap",
  "seo-performance",
  "seo-visual",
  "brand-authority",
] as const;

const EXPERT_REPORT_HINTS: Partial<Record<ApiExpertReport["status"], string>> = {
  NONE: "No expert analysis exists for this site (or this audit). It starts after an audit from the LightSpot app or via audit_and_wait, depending on the plan.",
  PENDING: "The expert analysis is queued. Try again in a few minutes.",
  RUNNING:
    "The expert analysis is running (allow ~5 minutes). Try again in a few minutes; progress shows the experts already finished.",
  FAILED: "The expert analysis failed: no chapter completed.",
  CANCELLED: "The expert analysis was cancelled.",
};

/** Trim an expert report into an LLM-friendly summary (findings + actions, no artifacts/evidence). */
function summarizeExpertReport(r: ApiExpertReport) {
  return {
    status: r.status,
    id: r.id,
    auditId: r.auditId,
    // Language the experts wrote the report in (translate it for the user if needed).
    locale: r.locale,
    completedAt: r.completedAt,
    progress: r.progress,
    experts: r.experts.map((chapter) => ({
      expert: chapter.expert,
      status: chapter.status,
      errorCode: chapter.errorCode,
      title: chapter.report?.title ?? null,
      summary: chapter.report?.summary ?? null,
      findings:
        chapter.report?.findings.map((f) => ({ title: f.title, priority: f.priority, detail: f.detail })) ?? [],
      actions: chapter.report?.actions.map((a) => ({ title: a.title, effort: a.effort, steps: a.steps })) ?? [],
      artifactCount: chapter.report?.artifacts.length ?? 0,
    })),
  };
}

/**
 * Poll an audit until DONE/FAILED or the timeout. A 429 does not fail the
 * call: wait the API's retryAfter (at least the base interval), then retry.
 */
async function pollAudit(
  c: LightSpotClient,
  id: string,
  timeoutMs: number,
  lang?: AuditLang,
): Promise<{ kind: "done"; audit: ApiAuditFull } | { kind: "timeout"; lastStatus: string }> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = "PENDING";
  while (Date.now() < deadline) {
    let wait = AUDIT_POLL_INTERVAL_MS;
    try {
      const s = await c.getAuditStatus(id);
      lastStatus = s.status;
      if (s.status === "DONE" || s.status === "FAILED") {
        return { kind: "done", audit: await c.getAudit(id, lang) };
      }
    } catch (e) {
      if (e instanceof LightSpotError && e.status === 429) {
        wait = Math.max(AUDIT_POLL_INTERVAL_MS, (e.retryAfter ?? 0) * 1000);
      } else {
        throw e;
      }
    }
    // Never sleep past the budget: the caller must get still_running in time.
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(wait, remaining));
  }
  return { kind: "timeout", lastStatus };
}

// Site identity, same rule as siteIdentityKey in lib/sites.ts (host without
// "www.", path without trailing slash). Duplicated: mcp/ ships alone on npm.
function siteKey(url: string): string | null {
  try {
    const u = new URL(url.trim());
    return `${u.hostname.toLowerCase().replace(/^www\./, "")}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

// An audit created without siteId stays out of the site's history and escapes
// the "one audit per site per day" rule. When the audited URL is one of the
// team's sites, attach it. Soft-fail: a failed lookup never blocks the audit.
async function siteIdForUrl(c: LightSpotClient, url: string): Promise<string | undefined> {
  const key = siteKey(url);
  if (!key) return undefined;
  try {
    const { data } = await c.listSites({ limit: 100 });
    return data.find((s) => siteKey(s.url) === key)?.id;
  } catch {
    return undefined;
  }
}

// Tool annotations (title + readOnlyHint/destructiveHint): required by the
// Claude connectors directory, and read by MCP clients to decide when to ask
// for confirmation. The title is published twice, at the top level (MCP spec
// 2025-06-18) and in annotations.title (earlier spec, the field the directory
// portal checks). Read-only = no side effect; audits write (they consume
// quota) and reach out to the web (openWorld); the calendar import is
// idempotent but overwrites an existing slot with the same externalId
// (destructive).
export function registerLightspotTools(
  server: McpServer,
  getClient: () => LightSpotClient,
  opts: ToolsOptions,
): void {
  server.registerTool(
    "audit_and_wait",
    {
      title: "Audit a URL and wait for the result",
      annotations: { title: "Audit a URL and wait for the result", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      description:
        "Runs a LightSpot SEO and AI-visibility audit on a URL, waits for it to finish, and returns a summary (score, top actions, main issues). " +
        'Ideal for "audit this site and tell me what to fix". Can take 1 to 3 minutes; past the time limit, it returns the id so you can follow up with get_audit_status / get_audit. ' +
        "An audit of one of your sites appears in its history, and each site can be audited once per day.",
      inputSchema: {
        url: z.string().url().describe("URL to audit (home page or a specific page)."),
        maxPages: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Number of pages to crawl (capped by your plan)."),
        siteId: z
          .string()
          .optional()
          .describe("Attach the audit to one of your sites (optional). When omitted, the audit is attached to your site with the same URL, if there is one."),
        lang: auditLang,
      },
    },
    async ({ url, maxPages, siteId, lang }) =>
      run(async () => {
        const c = getClient();
        const created = await c.createAudit({ url, maxPages, siteId: siteId ?? (await siteIdForUrl(c, url)) });
        let res: Awaited<ReturnType<typeof pollAudit>>;
        try {
          res = await pollAudit(c, created.id, opts.auditWaitTimeoutMs, lang);
        } catch (e) {
          // Keep the audit id so the user can resume with get_audit_status.
          const hint = `The audit is still running: use get_audit_status with auditId ${created.id}.`;
          if (e instanceof LightSpotError) {
            throw new LightSpotError(`Polling failed (${e.message}). ${hint}`, e.code, e.status, e.retryAfter);
          }
          throw new Error(`Polling failed (${e instanceof Error ? e.message : String(e)}). ${hint}`);
        }
        if (res.kind === "timeout") {
          return {
            status: "still_running",
            auditId: created.id,
            lastStatus: res.lastStatus,
            message:
              "The audit did not finish within the time limit. Follow it with get_audit_status, then fetch the result with get_audit using this auditId.",
          };
        }
        return summarize(res.audit);
      }),
  );

  server.registerTool(
    "run_audit",
    {
      title: "Start an audit (non-blocking)",
      annotations: { title: "Start an audit (non-blocking)", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      description:
        "Starts an SEO and AI-visibility audit on a URL without waiting. Returns the id and status. Use get_audit_status to follow progress and get_audit for the results. " +
        "An audit of one of your sites appears in its history, and each site can be audited once per day.",
      inputSchema: {
        url: z.string().url().describe("URL to audit."),
        maxPages: z.number().int().min(1).max(50).optional().describe("Number of pages to crawl."),
        siteId: z
          .string()
          .optional()
          .describe("Attach the audit to one of your sites (optional). When omitted, the audit is attached to your site with the same URL, if there is one."),
      },
    },
    async ({ url, maxPages, siteId }) =>
      run(async () => {
        const c = getClient();
        return c.createAudit({ url, maxPages, siteId: siteId ?? (await siteIdForUrl(c, url)) });
      }),
  );

  server.registerTool(
    "get_audit_status",
    {
      title: "Get audit status",
      annotations: { title: "Get audit status", readOnlyHint: true, openWorldHint: false },
      description: "Lightweight status of an audit (PENDING/RUNNING/DONE/FAILED) with a progress value from 0 to 1.",
      inputSchema: { id: z.string().describe("Audit identifier.") },
    },
    async ({ id }) => run(() => getClient().getAuditStatus(id)),
  );

  server.registerTool(
    "get_audit",
    {
      title: "Get audit results",
      annotations: { title: "Get audit results", readOnlyHint: true, openWorldHint: false },
      description:
        "Fetches the results of an audit: a summary by default (score, top actions, main issues), or the full payload with full=true (all pages and all issues).",
      inputSchema: {
        id: z.string().describe("Audit identifier."),
        full: z.boolean().optional().describe("true for the full payload, otherwise a summary."),
        lang: auditLang,
      },
    },
    async ({ id, full, lang }) =>
      run(async () => {
        const audit = await getClient().getAudit(id, lang);
        return full ? audit : summarize(audit);
      }),
  );

  server.registerTool(
    "list_sites",
    {
      title: "List your sites",
      annotations: { title: "List your sites", readOnlyHint: true, openWorldHint: false },
      description: "Paginated list of your LightSpot team's sites (with their latest score).",
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().describe("Page size (default 50)."),
        offset: z.number().int().min(0).optional().describe("Pagination offset."),
      },
    },
    async ({ limit, offset }) => run(() => getClient().listSites({ limit, offset })),
  );

  server.registerTool(
    "get_site",
    {
      title: "Get a site",
      annotations: { title: "Get a site", readOnlyHint: true, openWorldHint: false },
      description: "A site's metadata and its recent audits.",
      inputSchema: { id: z.string().describe("Site identifier.") },
    },
    async ({ id }) => run(() => getClient().getSite(id)),
  );

  server.registerTool(
    "list_site_audits",
    {
      title: "List a site's audit history",
      annotations: { title: "List a site's audit history", readOnlyHint: true, openWorldHint: false },
      description: "Paginated audit history of a site.",
      inputSchema: {
        id: z.string().describe("Site identifier."),
        limit: z.number().int().min(1).max(100).optional().describe("Page size (default 50)."),
        offset: z.number().int().min(0).optional().describe("Pagination offset."),
      },
    },
    async ({ id, limit, offset }) => run(() => getClient().listSiteAudits(id, { limit, offset })),
  );

  server.registerTool(
    "get_competitors",
    {
      title: "Get a site's competitor analysis",
      annotations: { title: "Get a site's competitor analysis", readOnlyHint: true, openWorldHint: false },
      description:
        "Fetches a site's latest existing competitor analysis (detected competitors, tiers, citations, recommendations). Requires the Halo or Zenith plan. " +
        'Does NOT trigger a new analysis — if none has been started yet, returns status: "NONE"; use run_competitor_analysis to start one.',
      inputSchema: { siteId: z.string().describe("Site identifier.") },
    },
    async ({ siteId }) => run(async () => summarizeCompetitors(await getClient().getCompetitors(siteId))),
  );

  server.registerTool(
    "get_expert_report",
    {
      title: "Get a site's expert report",
      annotations: { title: "Get a site's expert report", readOnlyHint: true, openWorldHint: false },
      description:
        "Fetches the latest report from our 8 experts (technical SEO, editorial quality, AI visibility, structured data, sitemaps, performance, visual analysis, brand authority) produced after a site audit: " +
        "prioritized findings, recommended actions with their steps, limitations and ready-to-apply artifacts (JSON-LD, sitemap…). " +
        "Summary by default (findings + actions); full=true adds the rationale of the actions, the limitations, the artifacts and the evidence; expert=… limits the read to a single expert (useful with full=true to read one whole chapter without loading everything). " +
        "auditId targets the analysis of a specific audit, otherwise the site's most recent one. " +
        'Does NOT trigger an analysis — if none exists, returns status: "NONE"; PENDING/RUNNING = try again later. ' +
        "The report stays in the language the experts wrote it in (locale): translate it for the user if needed.",
      inputSchema: {
        siteId: z.string().describe("LightSpot site identifier."),
        auditId: z
          .string()
          .optional()
          .describe("Identifier of a specific audit (otherwise the site's latest analysis)."),
        expert: z.enum(EXPERT_KEYS).optional().describe("Return only this expert's chapter."),
        full: z
          .boolean()
          .optional()
          .describe("true for the full report (rationale, limitations, artifacts, evidence), otherwise a summary."),
      },
    },
    async ({ siteId, auditId, expert, full }) =>
      run(async () => {
        const report = await getClient().getExpertReport(siteId, { auditId, expert });
        const hint = EXPERT_REPORT_HINTS[report.status];
        const body = full ? report : summarizeExpertReport(report);
        return hint ? { ...body, message: hint } : body;
      }),
  );

  server.registerTool(
    "get_action_plan",
    {
      title: "Get a site's action plan",
      annotations: { title: "Get a site's action plan", readOnlyHint: true, openWorldHint: false },
      description:
        "Reads a site's action plan, exactly as the LightSpot \"To do\" page builds it: the open actions of the latest audit with the pages still to fix, " +
        "the recommendations against competitors and our experts' recommendations, in the app's order (regressions first, then audit and competitor actions by impact and effort, " +
        "weighted by Search Console traffic when connected, then our experts' recommendations), plus the progress of every check " +
        "(validated, applied and awaiting verification, modified and to confirm, remaining). " +
        "A fixed page leaves the plan once LightSpot re-checks it (automatic check without AI, or the next audit), not right after the fix. " +
        "The summary lists every action with up to 10 pages each (paths on the site's domain) and texts shortened to 200 characters (source=… keeps one kind); actionId=… returns one action in full, " +
        "with every page, its link in LightSpot and a ready-to-use fix prompt: call it for the action you work on. " +
        "Read-only: it never starts an audit or an analysis.",
      inputSchema: {
        siteId: z.string().describe("LightSpot site identifier."),
        lang: z
          .enum(["fr", "en"])
          .optional()
          .describe(
            "Language of the measured checks (titles, fixes, findings): pass the language the user is writing in (fr or en). " +
              "Defaults to English. Recommendations from our experts and against competitors stay in the language they were written in.",
          ),
        source: z
          .enum(["audit", "competition", "expert"])
          .optional()
          .describe("Keep only one kind of action in the summary: audit (measured checks), competition or expert."),
        actionId: z
          .string()
          .optional()
          .describe("Return only this action, in full (its id from the summary, e.g. audit:G5)."),
      },
    },
    async ({ siteId, lang, source, actionId }) =>
      run(async () => {
        const plan = await getClient().getActionPlan(siteId, lang);
        if (actionId) {
          const action = plan.actions.find((a) => a.id === actionId);
          if (!action) {
            throw new Error(`No action ${actionId} in this site's plan. Call get_action_plan without actionId to list the current actions.`);
          }
          return { siteId: plan.siteId, locale: plan.locale, audit: plan.audit, action };
        }
        return summarizeActionPlan(plan, source);
      }, { compact: true }),
  );

  server.registerTool(
    "get_editorial_calendar",
    {
      title: "Read a site's editorial calendar",
      annotations: { title: "Read a site's editorial calendar", readOnlyHint: true, openWorldHint: false },
      description:
        "Reads a site's LightSpot editorial calendar over a period: imported slots, content being prepared, scheduled or published, and upcoming autopilot runs.",
      inputSchema: {
        siteId: z.string().describe("LightSpot site identifier."),
        from: z.string().describe("Inclusive start of the period, ISO 8601 with time zone."),
        to: z.string().describe("Exclusive end of the period, ISO 8601 with time zone (366 days maximum)."),
      },
    },
    async ({ siteId, from, to }) => run(() => getClient().getEditorialCalendar(siteId, from, to)),
  );

  server.registerTool(
    "create_editorial_calendar",
    {
      title: "Create or update an editorial calendar",
      annotations: { title: "Create or update an editorial calendar", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      description:
        "Imports up to 50 dated editorial slots into a LightSpot site's calendar. " +
        "The import is idempotent: externalId lets you update a slot without creating a duplicate. " +
        "This action only creates the schedule; it does not generate, schedule or publish any content and consumes no AI credit.",
      inputSchema: {
        siteId: z.string().describe("LightSpot site identifier."),
        items: z
          .array(
            z.object({
              externalId: z
                .string()
                .min(1)
                .max(160)
                .optional()
                .describe("Optional stable identifier for re-imports."),
              kind: z.enum(["SOCIAL", "ARTICLE"]).describe("Intended content type."),
              topic: z.string().min(1).max(300).describe("Slot topic or title."),
              platforms: z
                .array(z.enum(["LINKEDIN", "X"]))
                .max(2)
                .optional()
                .describe("Required for SOCIAL, empty or omitted for ARTICLE."),
              format: z
                .string()
                .min(1)
                .max(80)
                .optional()
                .describe("Editorial format: post, carousel, thread, guide…"),
              notes: z
                .string()
                .min(1)
                .max(1_000)
                .optional()
                .describe("Angle, goal, CTA or writing instructions."),
              plannedFor: z.string().describe("Future date, ISO 8601 with time zone."),
            }),
          )
          .min(1)
          .max(50)
          .describe("Slots to show in the LightSpot calendar."),
      },
    },
    async ({ siteId, items }) => run(() => getClient().createEditorialCalendar(siteId, items)),
  );

  server.registerTool(
    "get_questions",
    {
      title: "Get a site's tracked questions",
      annotations: { title: "Get a site's tracked questions", readOnlyHint: true, openWorldHint: false },
      description:
        "Lists the questions LightSpot asks AI assistants (ChatGPT, Claude, Gemini, Google AI Overviews, Perplexity) to check whether they cite one of your sites, " +
        "with the latest result for each: cited (and by which assistants), not cited, or pending. " +
        "Also returns the market's question cap and the site's other markets. Requires the Eclat, Halo or Zenith plan. " +
        "Read-only: never starts a new check.",
      inputSchema: {
        siteId: z.string().describe("Site identifier."),
        market: questionMarket,
      },
    },
    async ({ siteId, market }) => run(async () => summarizeQuestions(await getClient().getQuestions(siteId, market)), { compact: true }),
  );

  server.registerTool(
    "update_questions",
    {
      title: "Add, remove or reword tracked questions",
      annotations: { title: "Add, remove or reword tracked questions", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      description:
        "Changes the questions LightSpot tracks for one of your sites, in one call: name only the questions to add, remove or reword, never the whole list. " +
        "Matching ignores case and extra spaces. A question already tracked (add) or not found (remove, replace) is skipped and reported, so replaying the call is safe. " +
        "A question both removed and added, or reworded twice, in the same call is skipped as conflicting_edit and left as it was. " +
        "Each question is 10 to 200 characters; a market keeps at least one question and at most its cap (see get_questions). " +
        "Removals apply first, so you can swap a question when the list is full. " +
        "Changing the list restarts the share-of-voice figures: new or reworded questions show results after the next visibility check. " +
        "Questions can be changed once LightSpot has generated them at the site's first visibility check (on Halo and Zenith, the first competitor analysis also generates them for the primary market). " +
        "Requires the Eclat, Halo or Zenith plan. Call get_questions first to get the exact texts.",
      inputSchema: {
        siteId: z.string().describe("Site identifier."),
        market: questionMarket,
        add: z
          .array(z.string().trim().min(10).max(200))
          .max(50)
          .optional()
          .describe("Questions to start tracking, phrased the way a customer would ask an AI assistant."),
        remove: z.array(z.string().min(1).max(500)).max(50).optional().describe("Tracked questions to stop tracking."),
        replace: z
          .array(
            z.object({
              from: z.string().min(1).max(500).describe("Tracked question to reword."),
              to: z.string().trim().min(10).max(200).describe("New wording."),
            }),
          )
          .max(50)
          .optional()
          .describe("Questions to reword. A reworded question loses its past results."),
      },
    },
    async ({ siteId, market, add, remove, replace }) =>
      run(async () => summarizeQuestionEdit(await getClient().updateQuestions(siteId, { add, remove, replace }, market)), { compact: true }),
  );

  server.registerTool(
    "run_competitor_analysis",
    {
      title: "Start a competitor analysis",
      annotations: { title: "Start a competitor analysis", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      description:
        "Starts a new competitor analysis for one of your sites: LightSpot asks AI assistants the site's questions, measures which other sites they cite and suggests what to do. " +
        "Runs in the background and returns at once; read the result later with get_competitors. If an analysis is already running for the site, returns it instead of starting another. " +
        "Requires the Halo or Zenith plan, counts against your workspace's monthly analysis quota, and a site can be analysed again only after a waiting period (the error gives the next available time).",
      inputSchema: { siteId: z.string().describe("Site identifier.") },
    },
    async ({ siteId }) =>
      run(async () => {
        const r = await getClient().runCompetitorAnalysis(siteId);
        return {
          ...r,
          next:
            "The analysis runs in the background. get_competitors keeps showing the previous results, with status PENDING or RUNNING, " +
            "until the new analysis ends with DONE or FAILED. Do not poll in a loop: check back later.",
        };
      }),
  );
}
