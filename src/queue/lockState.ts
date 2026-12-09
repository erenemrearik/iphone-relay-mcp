import { z } from "zod";
import type { LockEntry, LockState, QueueStatus } from "../types.ts";

/**
 * Pure state transitions for the device queue. Every function returns a new state, or the same
 * object when nothing changed, so callers can skip writing an unchanged file.
 */

export const EMPTY_STATE: LockState = { version: 1, holder: null, queue: [] };

const entrySchema = z.object({
  id: z.string().min(1),
  pid: z.number().int().positive(),
  label: z.string(),
  enqueuedAt: z.number(),
  heartbeatAt: z.number(),
});

const stateSchema = z.object({
  version: z.literal(1),
  holder: entrySchema.extend({ acquiredAt: z.number() }).nullable(),
  queue: z.array(entrySchema),
});

/** Returns null when the file content is not a valid lock state. */
export function parseState(json: string): LockState | null {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return null;
  }
  const parsed = stateSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export interface StaleCheck {
  readonly now: number;
  readonly staleMs: number;
  readonly isProcessAlive: (pid: number) => boolean;
}

export function isStale(entry: LockEntry, check: StaleCheck): boolean {
  return check.now - entry.heartbeatAt > check.staleMs || !check.isProcessAlive(entry.pid);
}

/** Drops the holder and any waiter whose process died or stopped sending heartbeats. */
export function pruneStale(state: LockState, check: StaleCheck): LockState {
  const holder = state.holder !== null && isStale(state.holder, check) ? null : state.holder;
  const queue = state.queue.filter((entry) => !isStale(entry, check));
  if (holder === state.holder && queue.length === state.queue.length) return state;
  return { ...state, holder, queue };
}

export function enqueue(state: LockState, entry: LockEntry): LockState {
  return { ...state, queue: [...state.queue, entry] };
}

export function removeEntry(state: LockState, id: string): LockState {
  const holder = state.holder?.id === id ? null : state.holder;
  const queue = state.queue.filter((entry) => entry.id !== id);
  if (holder === state.holder && queue.length === state.queue.length) return state;
  return { ...state, holder, queue };
}

/** Refreshes the heartbeat of `id` if it is older than `minIntervalMs`. */
export function touch(state: LockState, id: string, now: number, minIntervalMs: number): LockState {
  const due = (entry: LockEntry): boolean => entry.id === id && now - entry.heartbeatAt >= minIntervalMs;
  if (state.holder !== null && due(state.holder)) {
    return { ...state, holder: { ...state.holder, heartbeatAt: now } };
  }
  if (!state.queue.some(due)) return state;
  return { ...state, queue: state.queue.map((entry) => (due(entry) ? { ...entry, heartbeatAt: now } : entry)) };
}

/** Makes `id` the holder if the device is free and `id` is first in line. */
export function promote(state: LockState, id: string, now: number): LockState {
  const next = state.queue[0];
  if (state.holder !== null || next === undefined || next.id !== id) return state;
  return { ...state, holder: { ...next, acquiredAt: now, heartbeatAt: now }, queue: state.queue.slice(1) };
}

/** Number of jobs ahead of `id` (including the holder), or null if `id` is not waiting. */
export function jobsAhead(state: LockState, id: string): number | null {
  const index = state.queue.findIndex((entry) => entry.id === id);
  if (index === -1) return null;
  return index + (state.holder === null ? 0 : 1);
}

export function toStatus(state: LockState, now: number): QueueStatus {
  const { holder } = state;
  return {
    state: holder === null ? "idle" : "busy",
    holder: holder === null ? null : { label: holder.label, pid: holder.pid, heldForMs: now - holder.acquiredAt },
    waiting: state.queue.map((entry) => ({ label: entry.label, pid: entry.pid, waitingForMs: now - entry.enqueuedAt })),
  };
}
