// Canary mode, without a browser or any network: `npm run test:unit`.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  cohortFor,
  dealToJobs,
  identityPool,
  rolloutHash,
  selectIdentities,
  syntheticId,
} from "../../scripts/canary/identities.mjs";
import { buildPlan, describePlan, parseArgs, refuseScheduled, summarise } from "../../scripts/canary.mjs";

const FLAG = "aceso-canary-checkout";

test("identities are synthetic-00001 ... and fixed", () => {
  assert.equal(syntheticId(1), "synthetic-00001");
  assert.equal(syntheticId(12345), "synthetic-12345");
  assert.deepEqual(identityPool(3), ["synthetic-00001", "synthetic-00002", "synthetic-00003"]);
  assert.throws(() => syntheticId(0));
  assert.throws(() => syntheticId(100000));
});

test("rollout hash is PostHog's rule: sha1('<flag>.<id>'), 15 hex digits over 0xfffffffffffffff", () => {
  const hex = createHash("sha1").update(`${FLAG}.synthetic-00001`).digest("hex");
  assert.equal(rolloutHash(FLAG, "synthetic-00001"), parseInt(hex.slice(0, 15), 16) / 0xfffffffffffffff);
  // deterministic, in [0, 1], and depends on the flag
  assert.equal(rolloutHash(FLAG, "synthetic-00001"), rolloutHash(FLAG, "synthetic-00001"));
  for (const id of identityPool(200)) {
    const h = rolloutHash(FLAG, id);
    assert.ok(h >= 0 && h <= 1);
  }
  assert.notEqual(rolloutHash(FLAG, "synthetic-00001"), rolloutHash("aceso-canary-search", "synthetic-00001"));
});

test("the share of canary identities follows the rollout", () => {
  const pool = identityPool(10000);
  for (const percent of [5, 25, 50]) {
    const share = pool.filter((id) => cohortFor(FLAG, id, percent) === "canary").length / pool.length;
    assert.ok(Math.abs(share - percent / 100) < 0.015, `${percent}%: ${share}`);
  }
  assert.ok(pool.every((id) => cohortFor(FLAG, id, 100) === "canary"));
  assert.ok(pool.every((id) => cohortFor(FLAG, id, 0) === "control"));
});

test("an identity stays in its group as the rollout grows (5 -> 25 -> 100 only adds canaries)", () => {
  for (const id of identityPool(2000)) {
    if (cohortFor(FLAG, id, 5) === "canary") assert.equal(cohortFor(FLAG, id, 25), "canary", id);
    if (cohortFor(FLAG, id, 25) === "canary") assert.equal(cohortFor(FLAG, id, 100), "canary", id);
  }
});

test("split gives as many canary as control identities, even at 5%", () => {
  const ids = selectIdentities({ flagKey: FLAG, percent: 5, target: "split", count: 8, poolSize: 400 });
  assert.equal(ids.filter((i) => i.cohort === "canary").length, 4);
  assert.equal(ids.filter((i) => i.cohort === "control").length, 4);
  assert.equal(new Set(ids.map((i) => i.id)).size, 8);
  for (const i of ids) assert.equal(cohortFor(FLAG, i.id, 5), i.cohort);
});

test("targeting one group, and what the pool cannot give", () => {
  const canary = selectIdentities({ flagKey: FLAG, percent: 25, target: "canary", count: 5, poolSize: 400 });
  assert.ok(canary.every((i) => i.cohort === "canary"));
  const control = selectIdentities({ flagKey: FLAG, percent: 25, target: "control", count: 5, poolSize: 400 });
  assert.ok(control.every((i) => i.cohort === "control"));
  assert.throws(
    () => selectIdentities({ flagKey: FLAG, percent: 100, target: "control", count: 1, poolSize: 400 }),
    /every visitor is canary/
  );
  assert.throws(() => selectIdentities({ flagKey: FLAG, percent: 5, target: "split", count: 3, poolSize: 400 }), /even/);
  const natural = selectIdentities({ flagKey: FLAG, percent: 25, target: "natural", count: 4, poolSize: 400 });
  assert.deepEqual(natural.map((i) => i.id), identityPool(4));
});

test("jobs: each identity in exactly one job, every job gets both groups", () => {
  const ids = selectIdentities({ flagKey: FLAG, percent: 5, target: "split", count: 8, poolSize: 400 });
  for (const jobs of [1, 2, 4]) {
    const dealt = dealToJobs(ids, jobs);
    assert.equal(dealt.length, jobs);
    const all = dealt.flat().map((i) => i.id);
    assert.equal(all.length, 8);
    assert.equal(new Set(all).size, 8);
    for (const job of dealt) {
      assert.ok(job.some((i) => i.cohort === "canary") && job.some((i) => i.cohort === "control"), `jobs=${jobs}`);
    }
  }
  assert.throws(() => dealToJobs(ids, 9));
});

test("options: dry run by default, url needed to run, journeys from the flag", () => {
  const opts = parseArgs(["--flag", FLAG, "--stage", "5"], {});
  assert.equal(opts.mode, "dry-run");
  assert.equal(opts.grep, "@checkout");
  assert.equal(parseArgs(["--flag", "aceso-canary-search", "--stage", "25"], {}).grep, "@search");
  assert.throws(() => parseArgs(["--flag", FLAG, "--stage", "10"], {}), /stage/);
  assert.throws(() => parseArgs(["--stage", "5"], {}), /--flag/);
  assert.throws(() => parseArgs(["--flag", FLAG, "--stage", "5", "--mock"], {}), /--url/);
  assert.throws(() => parseArgs(["--flag", FLAG, "--stage", "5", "--target", "half"], {}), /target/);
  const mock = parseArgs(["--flag", FLAG, "--stage", "5", "--mock", "--url", "http://localhost:3401"], {});
  assert.equal(mock.mode, "mock");
});

test("plan: N jobs, each with its identities and the stage", () => {
  const opts = parseArgs(["--flag", FLAG, "--stage", "25", "--jobs", "3", "--identities", "6"], {});
  const plan = buildPlan(opts);
  assert.equal(plan.length, 3);
  assert.deepEqual(plan.map((j) => j.job), [0, 1, 2]);
  assert.ok(plan.every((j) => j.percent === 25 && j.flagKey === FLAG && j.identities.length === 2));
  assert.match(describePlan(opts, plan), /job 2: 1 canary, 1 control/);
});

test("never on a schedule", () => {
  assert.match(refuseScheduled({ GITHUB_EVENT_NAME: "schedule", CI: "true" }), /never runs on a schedule/);
  assert.match(refuseScheduled({ CI: "true", GITHUB_EVENT_NAME: "push" }), /on demand/);
  assert.equal(refuseScheduled({ CI: "true", GITHUB_EVENT_NAME: "workflow_dispatch" }), null);
  assert.equal(refuseScheduled({}), null);
  // and no workflow calls it
  const dir = path.join(process.cwd(), ".github", "workflows");
  for (const file of readdirSync(dir)) {
    assert.doesNotMatch(readFileSync(path.join(dir, file), "utf8"), /canary/i, file);
  }
});

test("summary: counts per group, and catches an identity seen in two groups", () => {
  const line = (o) => JSON.stringify({ job: 0, synthetic: true, ...o });
  const ok = summarise([
    line({ identity: "synthetic-00001", expected: "canary", event: "checkout_started", distinct_id: "synthetic-00001", aceso_cohort: "canary" }),
    line({ identity: "synthetic-00001", expected: "canary", event: "checkout_completed", distinct_id: "synthetic-00001", aceso_cohort: "canary" }),
    line({ identity: "synthetic-00002", expected: "control", event: "checkout_started", distinct_id: "synthetic-00002", aceso_cohort: "control" }),
    line({ identity: "synthetic-00002", expected: "control", event: "$pageview", distinct_id: "synthetic-00002", aceso_cohort: null }),
    "",
  ]);
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.groups.canary.checkout_completed, 1);
  assert.equal(ok.groups.control.checkout_started, 1);
  assert.equal(ok.groups.untagged.events, 1);
  const bad = summarise([
    line({ identity: "synthetic-00003", expected: "canary", event: "a", distinct_id: "synthetic-00003", aceso_cohort: "canary" }),
    line({ identity: "synthetic-00003", expected: "canary", event: "b", distinct_id: "x", aceso_cohort: "control" }),
  ]);
  assert.equal(bad.problems.length, 3);
});
