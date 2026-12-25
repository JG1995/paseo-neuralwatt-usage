import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  balanceToneFromRemaining,
  toneFromUsedPct,
  unavailable,
  usedPctOf,
  type UsageAccount,
  type UsageBalance,
  type UsageDetail,
  type UsageReport,
  type UsageScope,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";
import { inputSchema, type UsageInput } from "../shared/input.js";

const DEFAULT_BASE_URL = "https://api.neuralwatt.com/v1";
const API_KEY_ENV = "NEURALWATT_API_KEY";
const ACCOUNT_KEY = "default";
const SESSION_PROVIDERS = new Set(["pi", "omp", "opencode"]);

const finite = z.number();

const QuotaUsageSectionSchema = z.object({
  cost_usd: finite,
  requests: finite,
  tokens: finite,
  energy_kwh: finite,
});

const QuotaResponseSchema = z.object({
  snapshot_at: z.string().optional(),
  balance: z.object({
    credits_remaining_usd: finite,
    total_credits_usd: finite,
    credits_used_usd: finite,
    accounting_method: z.string().optional(),
  }),
  usage: z
    .object({
      lifetime: QuotaUsageSectionSchema,
      current_month: QuotaUsageSectionSchema,
    })
    .optional(),
  subscription: z
    .object({
      plan: z.string(),
      status: z.string(),
      billing_interval: z.string().nullable().optional(),
      current_period_start: z.string().nullable().optional(),
      current_period_end: z.string().nullable().optional(),
      auto_renew: z.boolean().nullable().optional(),
      kwh_included: finite.nullable().optional(),
      kwh_used: finite.nullable().optional(),
      kwh_remaining: finite.nullable().optional(),
      in_overage: z.boolean().nullable().optional(),
    })
    .nullable()
    .optional(),
  limits: z
    .object({
      overage_limit_usd: finite.nullable().optional(),
      rate_limit_tier: z.string().optional(),
    })
    .optional(),
  daily_free_energy: z
    .object({
      kwh_included: finite.nullable().optional(),
      kwh_used: finite.nullable().optional(),
      kwh_remaining: finite.nullable().optional(),
      reset_at: z.string().nullable().optional(),
      model_labels: z.array(z.string()).optional(),
    })
    .nullable()
    .optional(),
  key: z
    .object({
      name: z.string().nullable().optional(),
      allowance: z
        .object({
          limit_usd: finite,
          period: z.string(),
          spent_usd: finite,
          remaining_usd: finite,
          blocked: z.boolean().optional(),
        })
        .nullable()
        .optional(),
    })
    .optional(),
});

type QuotaResponse = z.infer<typeof QuotaResponseSchema>;
type ReportWindow = UsageWindow;
type SummaryKind = "plan_energy" | "key_allowance" | "credits" | "daily_free_energy";

export function resolvePiAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.PI_CODING_AGENT_DIR?.trim() || process.env.PI_CODING_AGENT_DIR?.trim();
  if (!configured) return join(homedir(), ".pi", "agent");
  if (configured === "~") return homedir();
  if (configured.startsWith("~/")) return join(homedir(), configured.slice(2));
  return configured;
}

function expandEnvReference(value: string, env: NodeJS.ProcessEnv): string | undefined {
  const trimmed = value.trim();
  const match = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/.exec(trimmed);
  if (!match) return trimmed || undefined;
  return env[match[1] ?? match[2]]?.trim() || undefined;
}

async function readKeyFromFile(authPath: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  try {
    const raw: unknown = JSON.parse(await fs.readFile(authPath, "utf8"));
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
    const credential = (raw as Record<string, unknown>).neuralwatt;
    if (typeof credential !== "object" || credential === null || Array.isArray(credential)) {
      return undefined;
    }
    const record = credential as Record<string, unknown>;
    if (record.type !== "api_key" || typeof record.key !== "string") return undefined;
    return expandEnvReference(record.key, env);
  } catch {
    return undefined;
  }
}

async function readKey(input: UsageInput, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  if (input.store === "env") return env[input.locator]?.trim() || undefined;
  return readKeyFromFile(input.locator, env);
}

async function readBaseUrl(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const configPath = join(resolvePiAgentDir(env), "extensions", "neuralwatt.json");
  try {
    const raw: unknown = JSON.parse(await fs.readFile(configPath, "utf8"));
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
      const value = (raw as Record<string, unknown>).baseUrl;
      if (typeof value === "string") {
        const url = value.trim().replace(/\/+$/, "");
        if (/^https?:\/\/.+/.test(url)) return url;
      }
    }
  } catch {
    // Missing or unreadable config falls back to the public API.
  }
  return DEFAULT_BASE_URL;
}

export async function discover(env: NodeJS.ProcessEnv = process.env): Promise<UsageAccount[]> {
  const authPath = join(resolvePiAgentDir(env), "auth.json");
  const stored = await readKeyFromFile(authPath, env);
  if (stored) {
    return [{ key: ACCOUNT_KEY, harness: "Pi", provider: "pi", input: { store: "file", locator: authPath } }];
  }
  if (env[API_KEY_ENV]?.trim()) {
    return [
      {
        key: ACCOUNT_KEY,
        harness: "Pi",
        provider: "pi",
        input: { store: "env", locator: API_KEY_ENV },
      },
    ];
  }
  return [];
}

export async function discoverSession(
  scope: Extract<UsageScope, { kind: "session" }>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<UsageAccount[]> {
  if (!SESSION_PROVIDERS.has(scope.provider) || !scope.model?.startsWith("neuralwatt/")) return [];
  return discover({ ...env, ...scope.env });
}

export function fetchUsage(
  value: unknown,
  fetchApi: typeof fetch = fetch,
  env: NodeJS.ProcessEnv = process.env,
): Promise<UsageReport> {
  return fetchUsageWithInput(inputSchema.parse(value), fetchApi, env);
}

async function fetchUsageWithInput(
  input: UsageInput,
  fetchApi: typeof fetch,
  env: NodeJS.ProcessEnv,
): Promise<UsageReport> {
  const apiKey = await readKey(input, env);
  if (!apiKey) throw new Error("Neuralwatt API key no longer exists");

  const baseUrl = await readBaseUrl(env);
  const response = await fetchApi(`${baseUrl}/quota`, {
    headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 401 || response.status === 403) {
    return unavailable({ kind: "rejected", status: response.status });
  }
  if (!response.ok) throw new Error(`Neuralwatt usage API returned ${response.status}`);

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error("Neuralwatt usage API returned invalid JSON");
  }
  const quota = QuotaResponseSchema.parse(body);
  return buildReport(quota);
}

function clampPct(value: number): number {
  const clamped = Math.max(0, Math.min(100, value));
  return Math.round(clamped * 10) / 10;
}

function percentageFrom(used: number | null | undefined, included: number | null | undefined): number | null {
  if (typeof used !== "number" || typeof included !== "number" || included <= 0) return null;
  return clampPct((used / included) * 100);
}

function formatUsd(value: number): string {
  return `${value < 0 ? "-" : ""}$${Math.abs(value).toFixed(2)}`;
}

function formatTokens(value: number): string {
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(Math.round(value));
}

function formatKwh(value: number): string {
  if (value === 0) return "0";
  if (Math.abs(value) < 0.01) return value.toFixed(4);
  if (Math.abs(value) < 1) return value.toFixed(2);
  return value.toFixed(1);
}

function formatCount(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

function windowShortLabelForPeriod(period: string | null | undefined): string | undefined {
  switch (period?.trim().toLowerCase()) {
    case "daily":
    case "day":
      return "1d";
    case "weekly":
    case "week":
      return "wk";
    case "monthly":
    case "month":
      return "mo";
    default:
      return undefined;
  }
}

function periodDurationSeconds(start: string | null | undefined, end: string | null | undefined): number | undefined {
  if (!start || !end) return undefined;
  const started = Date.parse(start);
  const ended = Date.parse(end);
  if (!Number.isFinite(started) || !Number.isFinite(ended) || ended <= started) return undefined;
  return Math.round((ended - started) / 1000);
}

function shortLabelForDuration(seconds: number | undefined): string | undefined {
  if (seconds === undefined) return undefined;
  const days = seconds / 86400;
  if (Math.abs(days - 7) < 0.5) return "wk";
  if (days >= 27 && days <= 32) return "mo";
  if (Math.abs(days - 1) < 0.5) return "1d";
  if (days >= 350 && days <= 380) return "yr";
  return undefined;
}

function buildReport(quota: QuotaResponse): UsageReport {
  const { balance } = quota;
  const windows: ReportWindow[] = [];
  const balances: UsageBalance[] = [];
  const details: UsageDetail[] = [];

  const creditsUsedPct = usedPctOf(balance.credits_used_usd, balance.total_credits_usd);
  const subscription = quota.subscription ?? null;
  const subscriptionUsedPct = subscription
    ? percentageFrom(
        subscription.kwh_used ?? (subscription.kwh_included != null && subscription.kwh_remaining != null
          ? subscription.kwh_included - subscription.kwh_remaining
          : null),
        subscription.kwh_included,
      )
    : null;
  const allowance = quota.key?.allowance ?? null;
  const allowanceUsedPct = allowance ? percentageFrom(allowance.spent_usd, allowance.limit_usd) : null;
  const daily = quota.daily_free_energy ?? null;
  const dailyUsed = daily
    ? (daily.kwh_used ?? (daily.kwh_included != null && daily.kwh_remaining != null
        ? daily.kwh_included - daily.kwh_remaining
        : null))
    : null;
  const dailyUsedPct = daily ? percentageFrom(dailyUsed, daily.kwh_included) : null;

  // Exactly one percent-based window drives the sidebar footer meter by default; the rest stay
  // available to pin from the Usage view. Prefer a real quota window over the prepaid balance.
  let summary: SummaryKind | null = null;
  if (subscriptionUsedPct !== null) summary = "plan_energy";
  else if (allowanceUsedPct !== null) summary = "key_allowance";
  else if (creditsUsedPct !== null) summary = "credits";
  else if (dailyUsedPct !== null) summary = "daily_free_energy";

  if (subscription && subscriptionUsedPct !== null) {
    const durationSeconds = periodDurationSeconds(
      subscription.current_period_start,
      subscription.current_period_end,
    );
    const shortLabel =
      shortLabelForDuration(durationSeconds) ??
      windowShortLabelForPeriod(subscription.billing_interval) ??
      "plan";
    windows.push({
      id: "plan_energy",
      label: "Plan energy",
      shortLabel,
      ...(summary === "plan_energy" ? { summary: true } : {}),
      usedPct: subscriptionUsedPct,
      remainingPct: clampPct(100 - subscriptionUsedPct),
      resetsAt: subscription.current_period_end ?? null,
      ...(durationSeconds !== undefined ? { durationSeconds } : {}),
      tone: toneFromUsedPct(subscriptionUsedPct),
    });
  }

  if (allowance && allowanceUsedPct !== null) {
    const shortLabel = windowShortLabelForPeriod(allowance.period);
    windows.push({
      id: "key_allowance",
      label: allowance.blocked ? "Key allowance (blocked)" : "Key allowance",
      ...(shortLabel ? { shortLabel } : {}),
      ...(summary === "key_allowance" ? { summary: true } : {}),
      usedPct: allowanceUsedPct,
      remainingPct: clampPct(100 - allowanceUsedPct),
      resetsAt: null,
      tone: toneFromUsedPct(allowanceUsedPct),
    });
  }

  if (creditsUsedPct !== null) {
    const usedPct = clampPct(creditsUsedPct);
    windows.push({
      id: "credits_used",
      label: "Credits used",
      shortLabel: "cr",
      ...(summary === "credits" ? { summary: true } : {}),
      usedPct,
      remainingPct: clampPct(100 - usedPct),
      resetsAt: null,
      tone: toneFromUsedPct(usedPct),
    });
    const limit = balance.total_credits_usd;
    const used = balance.credits_used_usd;
    const remaining = balance.credits_remaining_usd;
    balances.push({
      id: "credits",
      label: "Credits",
      shortLabel: "cr",
      used,
      remaining,
      limit,
      unit: "usd",
      tone: toneFromUsedPct(creditsUsedPct) ?? balanceToneFromRemaining(remaining),
    });
  } else if (balance.credits_remaining_usd !== 0) {
    balances.push({
      id: "credits",
      label: "Credits",
      shortLabel: "cr",
      remaining: balance.credits_remaining_usd,
      unit: "usd",
      tone: balanceToneFromRemaining(balance.credits_remaining_usd),
    });
  }

  if (daily && dailyUsedPct !== null) {
    windows.push({
      id: "daily_free_energy",
      label: "Daily free energy",
      shortLabel: "1d",
      ...(summary === "daily_free_energy" ? { summary: true } : {}),
      usedPct: dailyUsedPct,
      remainingPct: clampPct(100 - dailyUsedPct),
      resetsAt: daily.reset_at ?? null,
      durationSeconds: 86400,
      tone: toneFromUsedPct(dailyUsedPct),
    });
  }

  if (quota.key?.name) {
    details.push({ id: "key", label: "API key", value: quota.key.name });
  }
  if (subscription) {
    details.push({
      id: "subscription",
      label: "Subscription",
      value: [subscription.plan, subscription.status].filter(Boolean).join(" · "),
    });
  }
  if (allowance) {
    details.push({
      id: "allowance",
      label: "Key allowance",
      value: `${formatUsd(allowance.spent_usd)} spent of ${formatUsd(allowance.limit_usd)} ${allowance.period} allowance`,
    });
  }
  if (quota.usage?.current_month) {
    const month = quota.usage.current_month;
    details.push({
      id: "current_month",
      label: "This month",
      value: `${formatUsd(month.cost_usd)} · ${formatCount(month.requests)} requests · ${formatTokens(month.tokens)} tokens · ${formatKwh(month.energy_kwh)} kWh`,
    });
  }
  if (quota.usage?.lifetime) {
    const lifetime = quota.usage.lifetime;
    details.push({
      id: "lifetime",
      label: "Lifetime",
      value: `${formatUsd(lifetime.cost_usd)} · ${formatCount(lifetime.requests)} requests · ${formatTokens(lifetime.tokens)} tokens`,
    });
  }
  if (daily?.model_labels?.length) {
    details.push({
      id: "daily_free_models",
      label: "Daily free models",
      value: daily.model_labels.join(", "),
    });
  }

  const planLabel = subscription
    ? `${subscription.plan}${subscription.status && subscription.status !== "active" ? ` (${subscription.status})` : ""}`
    : "Pay as you go";

  return {
    status: "available",
    planLabel,
    ...(quota.snapshot_at ? { observedAt: quota.snapshot_at } : {}),
    windows,
    balances,
    details,
  };
}
