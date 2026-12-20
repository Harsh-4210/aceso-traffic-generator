// Sticky synthetic identities for canary mode, and which group each falls in.
//
// A canary release (AcesoLoop DL-49) turns a PostHog feature flag on for a share of visitors
// (5%, 25%, 100%). PostHog decides per distinct id, by hashing it with the flag key, so an
// identity that keeps its distinct id keeps its group. Canary mode gives every synthetic
// shopper a fixed distinct id (`synthetic-00001`, ...) and bootstraps it into PostHog before
// the page loads, so it is in one group for the whole stage.
//
// The group is computed here with PostHog's own rollout rule, offline, without asking
// PostHog: the first 15 hex digits of sha1("<flag key>.<distinct id>") over 0xfffffffffffffff
// gives a number in [0, 1]; the identity gets the flag when that number is at most the
// rollout share. This holds for a flag whose only release condition is a percentage rollout
// over everyone (how AcesoLoop's canary adapter sets it). The shop still labels each event
// from the flag value PostHog actually gave (aceso_cohort), so a different rule could only
// unbalance the split, never mislabel an event; the journey fixture records any mismatch.

import { createHash } from "node:crypto";

const LONG_SCALE = 0xfffffffffffffff; // 15 hex digits
export const IDENTITY_PREFIX = "synthetic-";

/** `synthetic-00001` for 1. */
export function syntheticId(n) {
  if (!Number.isInteger(n) || n < 1 || n > 99999) {
    throw new RangeError(`identity number must be 1..99999: ${n}`);
  }
  return `${IDENTITY_PREFIX}${String(n).padStart(5, "0")}`;
}

/** The pool `synthetic-00001` .. `synthetic-<size>`. */
export function identityPool(size) {
  return Array.from({ length: size }, (_, i) => syntheticId(i + 1));
}

/** PostHog's rollout hash of one distinct id for one flag, in [0, 1]. */
export function rolloutHash(flagKey, distinctId, salt = "") {
  const hex = createHash("sha1").update(`${flagKey}.${distinctId}${salt}`, "utf8").digest("hex");
  return parseInt(hex.slice(0, 15), 16) / LONG_SCALE;
}

/** "canary" when the flag is on for this identity at `percent`, else "control". */
export function cohortFor(flagKey, distinctId, percent) {
  if (typeof percent !== "number" || !(percent >= 0 && percent <= 100)) {
    throw new RangeError(`rollout percent must be 0..100: ${percent}`);
  }
  return rolloutHash(flagKey, distinctId) <= percent / 100 ? "canary" : "control";
}

export const TARGETS = ["split", "canary", "control", "natural"];

/**
 * The identities to drive at one stage.
 *
 * - `split`: as many canary as control identities (`count` in all, half each), so both
 *   groups get the same traffic whatever the rollout share. This is the default: the judge
 *   compares the two groups, and at 5% a natural mix would give the canary 1 shopper in 20.
 * - `canary` / `control`: `count` identities of that group only.
 * - `natural`: the first `count` identities, in whatever group PostHog puts them.
 *
 * Throws when the pool cannot give what was asked (e.g. control at 100%).
 */
export function selectIdentities({ flagKey, percent, target, count, poolSize }) {
  if (!TARGETS.includes(target)) throw new Error(`unknown target ${target}; use ${TARGETS.join(", ")}`);
  if (!Number.isInteger(count) || count < 1) throw new RangeError("count must be at least 1");
  const pool = identityPool(poolSize).map((id) => ({ id, cohort: cohortFor(flagKey, id, percent) }));
  if (target === "natural") {
    if (count > pool.length) throw new Error(`the pool has only ${pool.length} identities`);
    return pool.slice(0, count);
  }
  const canary = pool.filter((p) => p.cohort === "canary");
  const control = pool.filter((p) => p.cohort === "control");
  const take = (list, n, name) => {
    if (list.length < n) {
      throw new Error(
        `${name}: needs ${n} identities, the pool of ${poolSize} has ${list.length} at ${percent}%` +
          (name === "control" && percent >= 100 ? " (at 100% every visitor is canary)" : "") +
          "; raise --pool or lower --identities"
      );
    }
    return list.slice(0, n);
  };
  if (target === "canary") return take(canary, count, "canary");
  if (target === "control") return take(control, count, "control");
  if (count % 2 !== 0) throw new Error("split needs an even number of identities");
  const c = take(canary, count / 2, "canary");
  const k = take(control, count / 2, "control");
  // Interleave, so every job gets both groups.
  return c.flatMap((item, i) => [item, k[i]]);
}

/**
 * Deals identities to `jobs` jobs, each identity to exactly one job (so no identity is used
 * by two browsers at once). Canary and control identities are dealt one group after the
 * other, round-robin, so every job gets a share of both groups.
 */
export function dealToJobs(identities, jobs) {
  if (!Number.isInteger(jobs) || jobs < 1) throw new RangeError("jobs must be at least 1");
  if (identities.length < jobs) throw new Error(`${jobs} jobs need at least ${jobs} identities`);
  const out = Array.from({ length: jobs }, () => []);
  const ordered = [
    ...identities.filter((i) => i.cohort === "canary"),
    ...identities.filter((i) => i.cohort !== "canary"),
  ];
  ordered.forEach((identity, i) => out[i % jobs].push(identity));
  return out;
}
