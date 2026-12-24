import { digestJson } from "../canonical.js";
import type { PanelSlot, SlotIdentity, SlotRun } from "./types.js";

/** Canonical key of the identity tuple; equal keys mean the same slot identity. */
export function slotIdentityKey(identity: SlotIdentity): string {
  // An unverified model identifies nothing: such runs of one executable and profile are one identity, whatever their
  // configured provider, model, auth or credential.
  if (identity.modelVerified === false) return harnessKey(identity);
  const profiled = identity.harnessExecutable !== undefined || identity.harnessProfile !== undefined ? [identity.harnessExecutable ?? null, identity.harnessProfile ?? null] : [];
  return digestJson([identity.harnessAdapter, identity.harnessVersion, identity.provider, identity.model, identity.auth, identity.credentialFingerprint ?? null, ...profiled]);
}
/** Whether two runs are one identity, as collapse treats them: a model-unverified side matches on its harness key. */
export const sameSlotIdentity = (left: SlotIdentity, right: SlotIdentity) => slotIdentityKey(left) === slotIdentityKey(right) || ((left.modelVerified === false || right.modelVerified === false) && harnessKey(left) === harnessKey(right));
const harnessKey = (identity: SlotIdentity) => digestJson(["model_unverified", identity.harnessAdapter, identity.harnessVersion, identity.harnessExecutable ?? null, identity.harnessProfile ?? null]);

/**
 * The slot each counting run of `runs` (in policy order) collapses into, itself when it counts. Within a stage the first
 * run of an identity counts; verified runs go first, so a model-unverified run also collapses into a counted run of its
 * adapter version, executable and profile and never adds an identity a verified run represents.
 */
export function slotCollapseTargets(runs: ReadonlyArray<{ slotId: string; stage: PanelSlot["stage"]; identity: SlotIdentity; terminal?: SlotRun["terminal"] }>): Map<string, string> {
  const targets = new Map<string, string>();
  const counted = new Map<string, string>();
  for (const run of [...runs.filter(item => item.identity.modelVerified !== false), ...runs.filter(item => item.identity.modelVerified === false)]) {
    const target = counted.get(`${String(run.stage)}\u0000${slotIdentityKey(run.identity)}`) ?? run.slotId;
    targets.set(run.slotId, target);
    if (run.terminal === "collapsed") continue; // A stored collapse counts for no later run: its target must precede it.
    for (const key of [slotIdentityKey(run.identity), harnessKey(run.identity)]) if (!counted.has(`${String(run.stage)}\u0000${key}`)) counted.set(`${String(run.stage)}\u0000${key}`, target);
  }
  return targets;
}
