// Canary mode: on-demand synthetic traffic for one stage of an AcesoLoop canary release.
//
// A canary release (DL-49) turns a route's PostHog flag on for 5%, then 25%, then 100% of
// visitors and compares the canary group with the control group, from events the shop labels
// `aceso_cohort`. This drives sticky synthetic shoppers (synthetic-00001, ...) into both
// groups for one stage: it picks identities by the flag's rollout rule (scripts/canary/
// identities.mjs), deals them to N parallel jobs, and runs each job as one Playwright process
// in which every repeat of the journeys is one identity, bootstrapped into PostHog before the
// page loads.
//
// It is never scheduled: it refuses to start from a scheduled CI run, and nothing in
// .github/workflows calls it. By default it only prints its plan (--dry-run). --mock runs the
// journeys with PostHog answered locally (nothing is sent; events are summarised per group).
// Sending real events needs --live.
//
// Usage (PowerShell, from this folder):
//   npm run canary -- --flag aceso-canary-checkout --stage 5                 # plan only
//   npm run canary -- --flag aceso-canary-checkout --stage 5 --mock --url http://localhost:3401
//   npm run canary -- --flag aceso-canary-checkout --stage 25 --jobs 4 --identities 16 --live --url <shop>

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dealToJobs, selectIdentities, TARGETS } from "./canary/identities.mjs";

// Route flags (the shop's .aceso/product.yaml) and the journeys that visit each route.
export const FLAG_JOURNEYS = {
  "aceso-canary-checkout": "@checkout",
  "aceso-canary-search": "@search",
};
const STAGES = [5, 25, 100];

export function parseArgs(argv, env = process.env) {
  const opts = {
    flag: undefined,
    stage: undefined,
    jobs: 2,
    identities: 8,
    pool: 400,
    passes: 1,
    target: "split",
    grep: undefined,
    url: env.TARGET_SHOP_URL,
    mode: "dry-run",
    // Mock mode: extra hosts to treat as PostHog (a shop built against a test host).
    posthogHosts: "",
  };
  const numbers = new Set(["stage", "jobs", "identities", "pool", "passes"]);
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].replace(/^--/, "");
    if (key === "dry-run" || key === "mock" || key === "live") {
      opts.mode = key;
      continue;
    }
    const name = key === "posthog-hosts" ? "posthogHosts" : key;
    const value = argv[i + 1];
    if (!(name in opts) || name === "mode" || value === undefined) {
      throw new Error(`Unknown or incomplete option: ${argv[i]}`);
    }
    opts[name] = numbers.has(name) ? Number(value) : value;
    i++;
  }
  if (!opts.flag) throw new Error("--flag is required (e.g. aceso-canary-checkout)");
  if (!STAGES.includes(opts.stage)) throw new Error(`--stage must be one of ${STAGES.join(", ")}`);
  for (const key of ["jobs", "identities", "pool", "passes"]) {
    if (!Number.isInteger(opts[key]) || opts[key] < 1) throw new Error(`--${key} must be a whole number of at least 1`);
  }
  if (opts.jobs > 16) throw new Error("--jobs is at most 16");
  if (!TARGETS.includes(opts.target)) throw new Error(`--target must be one of ${TARGETS.join(", ")}`);
  opts.grep ??= FLAG_JOURNEYS[opts.flag];
  if (!opts.grep) throw new Error(`no journeys known for ${opts.flag}; pass --grep <tag>`);
  if (opts.mode !== "dry-run" && !opts.url) throw new Error("--url (or TARGET_SHOP_URL) is required to run journeys");
  return opts;
}

/** Refuses scheduled and unattended CI runs: canary traffic is only ever started on demand. */
export function refuseScheduled(env = process.env) {
  if (env.GITHUB_EVENT_NAME === "schedule") {
    return "canary mode never runs on a schedule (GITHUB_EVENT_NAME=schedule)";
  }
  if (env.CI && env.GITHUB_EVENT_NAME !== "workflow_dispatch") {
    return "canary mode runs only on demand: locally, or from a manually dispatched workflow";
  }
  return null;
}

export function buildPlan(opts) {
  const identities = selectIdentities({
    flagKey: opts.flag,
    percent: opts.stage,
    target: opts.target,
    count: opts.identities,
    poolSize: opts.pool,
  });
  return dealToJobs(identities, opts.jobs).map((ids, job) => ({
    job,
    flagKey: opts.flag,
    percent: opts.stage,
    identities: ids,
  }));
}

export function describePlan(opts, plan) {
  const lines = [
    `canary mode: ${opts.mode}, flag ${opts.flag} at ${opts.stage}%, target ${opts.target}, ` +
      `${plan.length} job(s), journeys ${opts.grep}, ${opts.passes} pass(es) per identity` +
      (opts.url ? `, shop ${opts.url}` : ""),
  ];
  for (const job of plan) {
    const count = (c) => job.identities.filter((i) => i.cohort === c).length;
    lines.push(
      `  job ${job.job}: ${count("canary")} canary, ${count("control")} control: ` +
        job.identities.map((i) => `${i.id}=${i.cohort}`).join(" ")
    );
  }
  return lines.join("\n");
}

/** Per-group summary of the mock run's event log, and any identity seen in two groups. */
export function summarise(lines) {
  const groups = {};
  const identityCohorts = new Map();
  const problems = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const e = JSON.parse(line);
    const cohort = e.aceso_cohort ?? "untagged";
    groups[cohort] ??= { events: 0, checkout_started: 0, checkout_completed: 0, search_performed: 0, identities: new Set() };
    const g = groups[cohort];
    g.events++;
    if (e.event in g) g[e.event]++;
    g.identities.add(e.identity);
    if (e.distinct_id && e.distinct_id !== e.identity) {
      problems.push(`${e.identity}: event ${e.event} sent with distinct id ${e.distinct_id}`);
    }
    if (e.aceso_cohort) {
      if (e.aceso_cohort !== e.expected) {
        problems.push(`${e.identity}: expected ${e.expected}, event ${e.event} labelled ${e.aceso_cohort}`);
      }
      const seen = identityCohorts.get(e.identity) ?? new Set();
      seen.add(e.aceso_cohort);
      identityCohorts.set(e.identity, seen);
    }
  }
  for (const [id, seen] of identityCohorts) {
    if (seen.size > 1) problems.push(`${id} was in ${[...seen].join(" and ")}`);
  }
  const table = Object.fromEntries(
    Object.entries(groups).map(([k, g]) => [k, { ...g, identities: g.identities.size }])
  );
  return { groups: table, problems: [...new Set(problems)] };
}

function runJob(job, opts, eventsLog, resultsDir) {
  const require = createRequire(import.meta.url);
  const cli = path.join(path.dirname(require.resolve("@playwright/test/package.json")), "cli.js");
  const jsonFile = path.join(resultsDir, `job-${job.job}.json`);
  const args = [
    cli,
    "test",
    `--grep=${opts.grep}`,
    `--repeat-each=${job.identities.length * opts.passes}`,
    // One browser per job: the job's identities run one after another, never two at once.
    "--workers=1",
    "--reporter=dot,json",
  ];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      stdio: ["ignore", "inherit", "inherit"],
      env: {
        ...process.env,
        TARGET_SHOP_URL: opts.url,
        PLAYWRIGHT_JSON_OUTPUT_NAME: jsonFile,
        ACESO_CANARY_PLAN: JSON.stringify(job),
        ACESO_CANARY_LIVE: opts.mode === "live" ? "1" : "0",
        ACESO_CANARY_EVENTS_LOG: eventsLog,
        ACESO_CANARY_POSTHOG_HOSTS: opts.posthogHosts,
      },
    });
    child.on("close", (code) => {
      let stats = null;
      if (existsSync(jsonFile)) {
        try {
          stats = JSON.parse(readFileSync(jsonFile, "utf8")).stats;
        } catch {
          stats = null;
        }
      }
      resolve({ job: job.job, code, stats });
    });
  });
}

async function main() {
  const refusal = refuseScheduled();
  if (refusal) {
    console.error(refusal);
    process.exit(3);
  }
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  let plan;
  try {
    plan = buildPlan(opts);
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  console.log(describePlan(opts, plan));
  if (opts.mode === "dry-run") {
    console.log("dry run: nothing started (use --mock to run with PostHog answered locally, --live to send)");
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const resultsDir = path.resolve("results", "canary", `${stamp}-${opts.stage}pct`);
  mkdirSync(resultsDir, { recursive: true });
  const eventsLog = path.join(resultsDir, "mock-events.jsonl");
  rmSync(eventsLog, { force: true });

  const results = await Promise.all(plan.map((job) => runJob(job, opts, eventsLog, resultsDir)));
  for (const r of results) {
    const s = r.stats;
    console.log(
      `job ${r.job}: ` +
        (s ? `passed ${s.expected}, failed ${s.unexpected}, flaky ${s.flaky}` : "no result file") +
        `, exit ${r.code}`
    );
  }
  let failed = results.some((r) => r.code !== 0);
  if (opts.mode === "mock") {
    const lines = existsSync(eventsLog) ? readFileSync(eventsLog, "utf8").split("\n") : [];
    const { groups, problems } = summarise(lines);
    console.log("events the shop sent (mock PostHog), by aceso_cohort:");
    console.table(groups);
    for (const p of problems) console.log(`  problem: ${p}`);
    if (!groups.canary && !groups.control) {
      console.log("  no labelled events: is the shop built with the cohort tag and a PostHog key?");
    }
    if (problems.length > 0) failed = true;
  }
  console.log(`results in ${resultsDir}`);
  process.exit(failed ? 1 : 0);
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) await main();
