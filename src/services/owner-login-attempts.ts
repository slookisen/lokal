/**
 * Attempt limit for the owner login form (/eier/:agentId and
 * POST /api/agents/:id/request-magic-link) — punkt 5 A.
 *
 * Counts EVERY attempt, right address or wrong, and is checked BEFORE the
 * address is looked at, so being over the limit says nothing about which
 * address belongs to the profile. Two rolling one-hour windows:
 *   - per visitor IP:  max OWNER_LOGIN_ATTEMPTS_PER_IP
 *   - per profile:     max OWNER_LOGIN_ATTEMPTS_PER_PROFILE (from any IP)
 *
 * The IP is req.ip as decided by middleware/client-ip.ts (`trust proxy` is set
 * once, by installClientIp in src/index.ts) and normalized with
 * express-rate-limit's ipKeyGenerator, the same key every IP limiter in
 * middleware/security.ts uses (an IPv6 visitor is one /56, not 2^72 keys).
 *
 * In memory only (no table). Bounded: an attempt is recorded only when it is
 * allowed, so a key never holds more timestamps than its limit; stale keys are
 * swept, and past OWNER_LOGIN_ATTEMPT_MAX_KEYS the oldest keys are dropped.
 */

import { ipKeyGenerator } from "express-rate-limit";

export const OWNER_LOGIN_ATTEMPT_WINDOW_MS = 60 * 60 * 1000;
export const OWNER_LOGIN_ATTEMPTS_PER_IP = 10;
export const OWNER_LOGIN_ATTEMPTS_PER_PROFILE = 20;
export const OWNER_LOGIN_ATTEMPT_MAX_KEYS = 20_000;

const byIp = new Map<string, number[]>();
const byProfile = new Map<string, number[]>();
let callsSinceSweep = 0;
const SWEEP_EVERY_CALLS = 500;

export function ownerLoginIpKey(ip: string | undefined | null): string {
  const raw = typeof ip === "string" ? ip.trim() : "";
  if (!raw) return "unknown";
  try {
    return ipKeyGenerator(raw);
  } catch {
    return raw;
  }
}

function recent(map: Map<string, number[]>, key: string, cutoff: number): number[] {
  const list = map.get(key);
  if (!list) return [];
  const kept = list.filter((t) => t > cutoff);
  if (kept.length === 0) map.delete(key);
  else if (kept.length !== list.length) map.set(key, kept);
  return kept;
}

function sweep(map: Map<string, number[]>, cutoff: number): void {
  for (const key of Array.from(map.keys())) recent(map, key, cutoff);
  // Still too many live keys: drop the oldest-inserted ones (Map keeps insertion order).
  if (map.size > OWNER_LOGIN_ATTEMPT_MAX_KEYS) {
    let excess = map.size - OWNER_LOGIN_ATTEMPT_MAX_KEYS;
    for (const key of map.keys()) {
      if (excess-- <= 0) break;
      map.delete(key);
    }
  }
}

/**
 * Records one login attempt for (ip, agentId) if both limits allow it.
 * Returns false (and records nothing) when either limit is reached.
 */
export function takeOwnerLoginAttempt(ip: string | undefined | null, agentId: string, now: number = Date.now()): boolean {
  const cutoff = now - OWNER_LOGIN_ATTEMPT_WINDOW_MS;
  if (++callsSinceSweep >= SWEEP_EVERY_CALLS || byIp.size > OWNER_LOGIN_ATTEMPT_MAX_KEYS || byProfile.size > OWNER_LOGIN_ATTEMPT_MAX_KEYS) {
    callsSinceSweep = 0;
    sweep(byIp, cutoff);
    sweep(byProfile, cutoff);
  }
  const ipKey = ownerLoginIpKey(ip);
  const profileKey = String(agentId);
  const ipList = recent(byIp, ipKey, cutoff);
  const profileList = recent(byProfile, profileKey, cutoff);
  if (ipList.length >= OWNER_LOGIN_ATTEMPTS_PER_IP || profileList.length >= OWNER_LOGIN_ATTEMPTS_PER_PROFILE) {
    return false;
  }
  byIp.set(ipKey, [...ipList, now]);
  byProfile.set(profileKey, [...profileList, now]);
  return true;
}

/** Number of tracked keys (for tests of the bound). */
export function ownerLoginAttemptKeyCounts(): { ip: number; profile: number } {
  return { ip: byIp.size, profile: byProfile.size };
}

/** Clears every recorded attempt. Tests only. */
export function __resetOwnerLoginAttemptsForTesting(): void {
  byIp.clear();
  byProfile.clear();
  callsSinceSweep = 0;
}
