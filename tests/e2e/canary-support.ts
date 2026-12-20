// Canary mode support for the journey fixture (see scripts/canary.mjs).
//
// The runner passes each Playwright job its plan in ACESO_CANARY_PLAN. Every repeat of the
// journeys is one synthetic shopper: repeat i uses identity i (mod the job's identities), so
// one identity stays one shopper, with one distinct id and so one group, on every visit.
//
// Unless the runner was started with --live (ACESO_CANARY_LIVE=1), PostHog is replaced by a
// local stand-in: requests to it are answered by Playwright and never leave the machine, and
// the events the shop sent are written to ACESO_CANARY_EVENTS_LOG for the runner's summary.

import { appendFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import type { Page, Request, TestInfo } from "@playwright/test";

export interface CanaryIdentity {
  id: string;
  cohort: "canary" | "control";
}

export interface CanaryPlan {
  flagKey: string;
  percent: number;
  job: number;
  identities: CanaryIdentity[];
}

export function canaryPlan(): CanaryPlan | undefined {
  const raw = process.env.ACESO_CANARY_PLAN;
  if (!raw) return undefined;
  const plan = JSON.parse(raw) as CanaryPlan;
  if (!plan.flagKey || !Array.isArray(plan.identities) || plan.identities.length === 0) {
    throw new Error("ACESO_CANARY_PLAN has no flag key or no identities");
  }
  return plan;
}

export function identityFor(plan: CanaryPlan, testInfo: TestInfo): CanaryIdentity {
  return plan.identities[testInfo.repeatEachIndex % plan.identities.length];
}

export const isLive = () => process.env.ACESO_CANARY_LIVE === "1";

/** Bootstraps the identity, and its expected flag value, before the shop's scripts run. */
export async function bootstrapIdentity(page: Page, plan: CanaryPlan, identity: CanaryIdentity) {
  await page.addInitScript(
    ({ id, flagKey, value }) => {
      window.__ACESO_POSTHOG_BOOTSTRAP__ = { distinctID: id, featureFlags: { [flagKey]: value } };
    },
    { id: identity.id, flagKey: plan.flagKey, value: identity.cohort === "canary" }
  );
}

function decode(request: Request): unknown[] {
  const body = request.postDataBuffer();
  if (!body || body.length === 0) return [];
  let text: string;
  if (body[0] === 0x1f && body[1] === 0x8b) {
    text = gunzipSync(body).toString("utf8");
  } else {
    text = body.toString("utf8");
    if (text.startsWith("data=")) {
      text = Buffer.from(decodeURIComponent(text.slice(5)), "base64").toString("utf8");
    }
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (Array.isArray(parsed)) return parsed;
    const batch = (parsed as { batch?: unknown[] })?.batch;
    return Array.isArray(batch) ? batch : [parsed];
  } catch {
    return [];
  }
}

/** True for a request to PostHog: *.posthog.com, or a host listed in ACESO_CANARY_POSTHOG_HOSTS. */
export function isPosthogUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return false;
  }
  const extra = (process.env.ACESO_CANARY_POSTHOG_HOSTS || "").split(",").filter(Boolean);
  return host === "posthog.com" || host.endsWith(".posthog.com") || extra.includes(host);
}

/** Answers PostHog requests locally: flags as the plan expects, captured events to the log. */
export async function mockPosthog(page: Page, plan: CanaryPlan, identity: CanaryIdentity) {
  const log = process.env.ACESO_CANARY_EVENTS_LOG;
  const value = identity.cohort === "canary";
  await page.route(
    (url) => isPosthogUrl(url.toString()),
    async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (/^\/(flags|decide)\/?$/.test(path)) {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            flags: {
              [plan.flagKey]: {
                key: plan.flagKey,
                enabled: value,
                variant: null,
                reason: { code: value ? "condition_match" : "out_of_rollout_bound" },
                metadata: { id: 1, version: 1 },
              },
            },
            featureFlags: { [plan.flagKey]: value },
            featureFlagPayloads: {},
            errorsWhileComputingFlags: false,
          }),
        });
      }
      if (request.method() === "POST" && /^\/(e|i\/v0\/e|batch|capture|track)\/?$/.test(path)) {
        if (log) {
          const lines = decode(request)
            .map((raw) => raw as { event?: string; properties?: Record<string, unknown> })
            .filter((item) => item?.event)
            .map((item) =>
              JSON.stringify({
                job: plan.job,
                identity: identity.id,
                expected: identity.cohort,
                event: item.event,
                distinct_id: item.properties?.distinct_id,
                aceso_cohort: item.properties?.aceso_cohort ?? null,
                aceso_cohort_flag: item.properties?.aceso_cohort_flag ?? null,
                synthetic: item.properties?.synthetic ?? null,
                url: item.properties?.$current_url ?? null,
              })
            );
          if (lines.length > 0) appendFileSync(log, `${lines.join("\n")}\n`);
        }
        return route.fulfill({ status: 200, contentType: "application/json", body: '{"status":1}' });
      }
      if (path.endsWith(".js")) {
        return route.fulfill({ status: 200, contentType: "application/javascript", body: "" });
      }
      return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
    }
  );
}

/** After a journey: did the shop keep the identity, and did PostHog agree on its group? */
export async function checkIdentity(page: Page, plan: CanaryPlan, identity: CanaryIdentity, testInfo: TestInfo) {
  if (page.isClosed()) return;
  const seen = await page
    .evaluate((flagKey) => {
      const client = window.posthog;
      if (!client || typeof client.get_distinct_id !== "function") return null;
      return {
        distinctId: client.get_distinct_id() as string,
        flag: client.getFeatureFlag(flagKey, { send_event: false }) as unknown,
      };
    }, plan.flagKey)
    .catch(() => null);
  if (!seen) {
    testInfo.annotations.push({ type: "canary-identity", description: "PostHog not started on this page" });
    return;
  }
  const expectedFlag = identity.cohort === "canary";
  if (seen.distinctId !== identity.id || seen.flag !== expectedFlag) {
    testInfo.annotations.push({
      type: "canary-mismatch",
      description:
        `${identity.id} expected ${identity.cohort} (flag ${expectedFlag}), ` +
        `page had distinct id ${seen.distinctId} and flag ${JSON.stringify(seen.flag)}`,
    });
  }
}
