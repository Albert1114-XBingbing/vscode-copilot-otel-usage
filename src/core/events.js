"use strict";

/**
 * The one contract every data source must satisfy.
 *
 * A provider's ONLY job is to turn whatever it can observe into calls to
 * `emit(event)`. It must not know about the status bar, storage, or formatting.
 *
 * @typedef {Object} UsageEvent
 * @property {number}  t          epoch ms when the request finished
 * @property {string}  model      model id as reported by the data source
 * @property {number}  input      prompt / input tokens
 * @property {number}  output     completion / output tokens
 * @property {number}  total      input + output unless the source says otherwise
 * @property {number} [cached]    cached / cache-read input tokens
 * @property {number} [reasoning] reasoning tokens (already counted inside output)
 * @property {string}  source     provider id that produced the event
 * @property {string} [id]        stable id used for de-duplication
 * @property {string} [family]    id of the *call* this event describes
 * @property {number} [deduped]   how many raw records this event already merged
 * @property {boolean} [merged]   true when more of this call's reports arrived
 * @property {string} [operation] source-specific operation name (e.g. "chat")
 * @property {string} [gateway]   endpoint host that answered, when the source saw one
 * @property {string} [providerId] which configured model list this model came from
 */

const providers = new Map();
const listeners = new Set();

/**
 * Dedupe window. A provider that re-reads a file from the start (or a provider
 * that both tails a file AND receives an in-process hook) can legitimately see
 * the same request twice; the store drops repeats by `id` or by a synthetic
 * fingerprint within this window.
 */
const DEDUPE_WINDOW_MS = 15 * 60 * 1000;

let recentIds = new Map(); // id -> t

function fingerprint(e) {
  return `${e.t}|${e.model}|${e.input}|${e.output}`;
}

/** Numbers inside one call's reports never go down; take the richest value. */
function takeMax(into, e, key) {
  const v = num(e[key]);
  if (v > (into[key] || 0)) into[key] = v;
}

/** First non-empty of model / source / operation wins — within one call they agree. */
function takeText(into, e, key) {
  if (!e[key]) return;
  if (!into[key] || into[key] === "unknown") into[key] = e[key];
}

/**
 * Fold another report of the SAME call into the event already counted.
 *
 * Every field is combined with max(), never by addition, because the reports are
 * two views of one response rather than two responses. Copilot reports a call
 * twice in the OTel file — a log record carrying `cache_read.input_tokens`, and
 * a `…inference.operation.details` record without it — and both state the same
 * full `input_tokens`. Summing them counts the whole prompt twice; max() keeps
 * the prompt once and still recovers the cache figure that only one view has.
 */
function mergeInto(into, e) {
  if (!into) return false;
  let changed = false;
  for (const key of ["input", "output", "cached", "reasoning"]) {
    const before = into[key] || 0;
    takeMax(into, e, key);
    if ((into[key] || 0) !== before) changed = true;
  }
  for (const key of ["model", "source", "operation"]) {
    const before = into[key];
    takeText(into, e, key);
    if (into[key] !== before) changed = true;
  }
  // Only some of a call's reports name the endpoint that answered — usually the
  // `…inference.operation.details` one, not its twin. Learning the host later is
  // a real change: it moves the call from "Copilot's own model" to "mine".
  if (e.gateway && into.gateway !== e.gateway) {
    into.gateway = e.gateway;
    changed = true;
  }
  takeText(into, e, "providerId");
  // Older reports can carry a zero `t` (the exporter writes [0,0] for some
  // records). A real timestamp arriving later is an improvement, not a change
  // of identity, so the event keeps its original `id`.
  if (!into.t && e.t) {
    into.t = e.t;
    changed = true;
  }
  const total = Math.max(0, (into.input || 0) - (into.cached || 0)) + (into.output || 0);
  if (total !== (into.total || 0)) {
    into.total = total;
    changed = true;
  }
  into.deduped = (into.deduped || 1) + 1;
  return changed;
}

/**
 * The identity of the CALL an event describes, when the source knows it.
 *
 * Copilot stamps one `gen_ai.response.id` on every report of a response, so
 * this — not the span — is what tells two records apart from two views of one
 * record. Same call => merge. Different call => count separately, even when the
 * two calls happen to consume the same number of tokens.
 */
function familyKey(e) {
  return e && typeof e.family === "string" && e.family ? `fam:${e.family}` : null;
}

function isDuplicate(e) {
  const now = Date.now();

  // 1. Another report of a call we already counted: merge it in, do not re-count.
  const fam = familyKey(e);
  if (fam) {
    const prev = recentIds.get(fam);
    if (prev) {
      const changed = mergeInto(prev, e);
      prev.t = prev.t || e.t || now;
      if (changed && Array.isArray(prev.__sinks)) {
        for (const sink of prev.__sinks) {
          try {
            sink(prev);
          } catch (err) {
            /* one bad sink must not stop the others */
          }
        }
      }
      return true;
    }
    if (e.id && recentIds.has(`id:${e.id}`)) return true;
    recentIds.set(fam, e);
    if (e.id) recentIds.set(`id:${e.id}`, e);
    evict();
    return false;
  }

  // 2. No family: fall back to the id, then to a time-bound fingerprint.
  const key = e.id ? `id:${e.id}` : `fp:${fingerprint(e)}`;
  // Always a timestamp, never an event object: the window test below is
  // arithmetic, and an object would make it NaN — a silent "never a duplicate".
  const seenAt = seenTime(recentIds.get(key));
  if (seenAt && (e.id || now - seenAt < DEDUPE_WINDOW_MS)) return true;
  recentIds.set(key, e.t || now);
  evict();
  return false;
}

/** Dedupe entries are timestamps; tolerate event objects left by older code. */
function seenTime(entry) {
  if (typeof entry === "number" && isFinite(entry)) return entry;
  if (entry && typeof entry === "object") return num(entry.t);
  return 0;
}

function evict() {
  if (recentIds.size <= 4000) return;
  // Cheap eviction: drop the oldest half. Entries are either event objects
  // (from the family path, carrying `t`) or bare timestamps (fingerprint path).
  const entries = [...recentIds.entries()].sort((a, b) => {
    const ta = seenTime(a[1]);
    const tb = seenTime(b[1]);
    return ta - tb;
  });
  recentIds = new Map(entries.slice(Math.floor(entries.length / 2)));
}

function num(v) {
  return typeof v === "number" && isFinite(v) && v > 0 ? Math.round(v) : 0;
}

/**
 * Normalise the many `usage` shapes seen in the wild (OpenAI chat-completions,
 * Anthropic-style, OTel attribute names, ...) into a UsageEvent.
 *
 * @returns {UsageEvent|null} null when there is nothing countable
 */
function normalize(raw, model, source, extra) {
  if (!raw || typeof raw !== "object") return null;

  const inDetails = raw.prompt_tokens_details || raw.input_tokens_details || {};
  const outDetails = raw.completion_tokens_details || raw.output_tokens_details || {};

  const input = num(raw.input) || num(raw.prompt_tokens) || num(raw.input_tokens);
  const output = num(raw.output) || num(raw.completion_tokens) || num(raw.output_tokens);

  const cached =
    num(raw.cached) ||
    num(inDetails.cached_tokens) ||
    num(raw.cache_read_input_tokens) ||
    num(raw.prompt_cache_hit_tokens);

  // `total` counts *billable* tokens, not raw ones: the wire format reports
  // cache-read tokens inside `input`, but providers give them back at a
  // discount or for free, and the gateway's own usage page leaves them out.
  // Counting them here made this tool report ~1.8x the number on the bill.
  let total = num(raw.total) || num(raw.total_tokens);
  if (!total) total = Math.max(0, input - cached) + output;
  if (!total) return null;

  const reasoning =
    num(raw.reasoning) || num(outDetails.reasoning_tokens) || num(raw.reasoning_tokens);

  const event = {
    t: num(raw.t) || Date.now(),
    model: typeof model === "string" && model ? model : "unknown",
    input,
    output,
    total,
    cached,
    reasoning,
    source: source || "unknown",
  };
  if (extra) Object.assign(event, extra);
  return event;
}

/**
 * Register a provider. Called by the composition root only.
 * @param {{id: string, label: string, start: Function, stop?: Function}} provider
 */
function registerProvider(provider) {
  providers.set(provider.id, provider);
  return provider;
}

function getProviders() {
  return [...providers.values()];
}

/** Subscribe to normalised usage events. Returns an unsubscribe function. */
function onUsage(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * Publish an event. Providers call this; never throws (a broken provider must
 * not take down chat, and must not take down the status bar either).
 */
function emit(event) {
  try {
    if (!event) return false;
    if (!event.total && !event.input && !event.output) return false;
    // Listeners are attached BEFORE the duplicate check: when a later record
    // turns out to be another report of a call already counted, the merged
    // (richer) version of that call is pushed to the same listeners, so the
    // tracker can replace the earlier, cache-less record instead of adding one.
    if (familyKey(event) && listeners.size) {
      const sinks = [];
      for (const fn of listeners) {
        sinks.push((merged) => {
          try {
            fn(merged);
          } catch (e) {
            /* one bad listener must not stop the others */
          }
        });
      }
      event.__sinks = sinks;
    }
    if (isDuplicate(event)) return false;
    for (const fn of listeners) {
      try {
        fn(event);
      } catch (e) {
        /* one bad listener must not stop the others */
      }
    }
    return true;
  } catch (e) {
    return false;
  }
}

function resetDedupe() {
  recentIds = new Map();
}

/**
 * Seed the de-duplication store from persisted state.
 *
 * `recentIds` lives in memory only. A provider that replays its source from the
 * beginning on every start (the OTel file tailer reads the file from byte 0 so a
 * reload does not lose the day's tail) would otherwise re-count everything the
 * previous session already counted. Restoring the ids makes a reload idempotent.
 *
 * @param {Array<{id: string, t?: number, family?: string}>} entries
 */
function seedDedupe(entries) {
  if (!Array.isArray(entries)) return 0;
  let n = 0;
  for (const e of entries) {
    if (!e || typeof e !== "object") continue;
    const t = num(e.t) || Date.now();
    if (typeof e.family === "string" && e.family) {
      // Any placeholder: a replayed report of this call must merge, not re-count.
      recentIds.set(`fam:${e.family}`, { t });
      n += 1;
    }
    if (typeof e.id === "string" && e.id) {
      recentIds.set(`id:${e.id}`, { t });
      n += 1;
    }
  }
  return n;
}

module.exports = { normalize, registerProvider, getProviders, onUsage, emit, resetDedupe, seedDedupe };
