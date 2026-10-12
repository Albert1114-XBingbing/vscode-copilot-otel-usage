"use strict";

const fs = require("fs");
const path = require("path");
const { dayKey } = require("./format");

/**
 * Aggregates UsageEvents into "today" buckets and keeps a short rolling history.
 *
 * Persistence is best effort and debounced: the tracker is often fed from
 * inside a request pipeline, so nothing here may throw or block.
 */

const MAX_RECENT = 200;
const MAX_HISTORY_DAYS = 14;
/** Ids kept so a replayed source is not counted twice across reloads. */
const MAX_SEEN_IDS = 2000;
const SAVE_DEBOUNCE_MS = 800;

function emptyBucket() {
  return { calls: 0, input: 0, output: 0, cached: 0, reasoning: 0, total: 0 };
}

function addTo(bucket, e) {
  bucket.calls += 1;
  bucket.input += e.input || 0;
  bucket.output += e.output || 0;
  bucket.cached += e.cached || 0;
  bucket.reasoning += e.reasoning || 0;
  bucket.total += e.total || 0;
}

/** A key identifying the CALL a record came from, when the source said so. */
function familyOf(e) {
  return e && typeof e.family === "string" && e.family ? e.family : "";
}

class UsageTracker {
  /**
   * @param {string} storageFile absolute path to the JSON state file
   * @param {{onChange?: Function}} [opts]
   */
  constructor(storageFile, opts) {
    this.storageFile = storageFile;
    this.onChange = (opts && opts.onChange) || (() => {});
    this.saveTimer = null;
    this.errors = 0;
    /** family id -> {rec}: today's calls, so a second report updates the first. */
    this._families = new Map();
    this.state = this._load();
    this._listeners = new Set();
  }

  _fresh() {
    return {
      date: dayKey(),
      day: emptyBucket(),
      byModel: {},
      bySource: {},
      recent: [],
      history: {},
      rejected: 0,
      seenIds: [],
    };
  }

  _load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.storageFile, "utf8"));
      if (parsed && typeof parsed === "object" && parsed.day) {
        const fresh = this._fresh();
        const merged = Object.assign(fresh, parsed);
        if (!merged.byModel || typeof merged.byModel !== "object") merged.byModel = {};
        if (!merged.bySource || typeof merged.bySource !== "object") merged.bySource = {};
        if (!merged.history || typeof merged.history !== "object") merged.history = {};
        if (!Array.isArray(merged.recent)) merged.recent = [];
        if (!Array.isArray(merged.seenIds)) merged.seenIds = [];
        if (typeof merged.rejected !== "number") merged.rejected = 0;
        // A state file written on a previous day: keep history, clear the day.
        if (merged.date !== dayKey()) {
          merged.history[merged.date] = merged.day;
          merged.date = dayKey();
          merged.day = emptyBucket();
          merged.byModel = {};
          merged.bySource = {};
          merged.recent = [];
          merged.rejected = 0;
        }
        this._trimHistory(merged);
        // Rebuild the family index: a report of a call that arrived before the
        // reload must still find its record, otherwise the next report of the
        // same call is treated as a brand-new request and counted twice.
        for (const rec of merged.recent) {
          if (rec && typeof rec.family === "string" && rec.family) this._families.set(rec.family, { rec });
        }
        return merged;
      }
    } catch (e) {
      /* first run, or an unreadable/corrupt file */
    }
    return this._fresh();
  }

  _trimHistory(state) {
    const keys = Object.keys(state.history).sort();
    while (keys.length > MAX_HISTORY_DAYS) {
      delete state.history[keys.shift()];
    }
  }

  subscribe(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  _notify() {
    for (const fn of this._listeners) {
      try {
        fn(this.state);
      } catch (e) {
        /* ignore */
      }
    }
  }

  save() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, SAVE_DEBOUNCE_MS);
  }

  flush() {
    if (!this.storageFile || !this.state) return;
    try {
      fs.mkdirSync(path.dirname(this.storageFile), { recursive: true });
      fs.writeFileSync(this.storageFile, JSON.stringify(this.state), "utf8");
    } catch (e) {
      this.errors += 1;
    }
  }

  /** Midnight rollover: today's bucket moves into history. */
  rollDay() {
    const key = dayKey();
    if (this.state.date === key) return false;
    this.state.history[this.state.date] = this.state.day;
    this._trimHistory(this.state);
    this.state.date = key;
    this.state.day = emptyBucket();
    this.state.byModel = {};
    this.state.bySource = {};
    this.state.recent = [];
    this.state.rejected = 0;
    this._families.clear();
    this.save();
    return true;
  }

  /**
   * Fold one event in. Returns the stored record, or null when it was rejected
   * (excluded model, or nothing countable).
   *
   * Called twice for the same call whenever a second report of it arrives — once
   * with a cache-less record, once with the richer one. That is an update, not a
   * new request, so the record is looked up by family and *replaced*: the buckets
   * never end up holding two copies of one prompt.
   */
  record(e) {
    if (!e) return null;
    this.rollDay();
    const t = e.t || Date.now();
    // A provider that replays its source from the beginning hands back older
    // events too. They belong to their own day; counting them here would
    // silently inflate today's bucket every time the window reloads.
    if (dayKey(new Date(t)) !== dayKey()) return null;
    const family = familyOf(e);
    if (family) {
      const seen = this._families.get(family);
      if (seen && seen.rec) {
        const before = seen.rec;
        seen.rec = this._toRec(e, t, before.total);
        if (e.id) this._rememberId(e.id, t, family);
        this._replace(before, seen.rec);
        this.save();
        this._notify();
        return seen.rec;
      }
    }
    return this._addNew(e, t, family);
  }

  /** First sighting of a call: a normal, additive insert. */
  _addNew(e, t, family) {
    const rec = this._toRec(e, t, 0);
    if (!rec.total) return null;

    if (e.id) this._rememberId(e.id, t, family);
    if (family) this._families.set(family, { rec });
    addTo(this.state.day, rec);
    const modelBucket = this.state.byModel[rec.model] || (this.state.byModel[rec.model] = emptyBucket());
    addTo(modelBucket, rec);
    modelBucket.model = rec.model;
    const srcBucket = this.state.bySource[rec.source] || (this.state.bySource[rec.source] = emptyBucket());
    addTo(srcBucket, rec);
    srcBucket.model = rec.model;

    this.state.recent.unshift(rec);
    if (this.state.recent.length > MAX_RECENT) this.state.recent.length = MAX_RECENT;

    this.save();
    this._notify();
    return rec;
  }

  /**
   * Swap one record for a richer version of the same call: subtract the old
   * contribution from every bucket, add the new one, and keep `recent` pointing
   * at the current version. Cheap because buckets are flat counters, and it is
   * what keeps day / per-model / per-source totals consistent with the list the
   * user actually reads.
   */
  _replace(before, after) {
    const buckets = new Set([this.state.day]);
    const mb = this.state.byModel[before.model];
    if (mb) buckets.add(mb);
    const sb = this.state.bySource[before.source];
    if (sb) buckets.add(sb);
    const nb = this.state.byModel[after.model] || (this.state.byModel[after.model] = emptyBucket());
    buckets.add(nb);
    const ns = this.state.bySource[after.source] || (this.state.bySource[after.source] = emptyBucket());
    buckets.add(ns);
    for (const b of buckets) {
      this._unadd(b, before);
      addTo(b, after);
    }
    nb.model = after.model;
    ns.model = after.model;
    const at = this.state.recent.indexOf(before);
    if (at >= 0) this.state.recent[at] = after;
    else this.state.recent.unshift(after);
  }

  /** Subtract one record's contribution from a bucket. */
  _unadd(bucket, rec) {
    bucket.calls -= 1;
    bucket.input -= rec.input || 0;
    bucket.output -= rec.output || 0;
    bucket.cached -= rec.cached || 0;
    bucket.reasoning -= rec.reasoning || 0;
    bucket.total -= rec.total || 0;
  }

  _toRec(e, t, previousTotal) {
    // Billable tokens. Sources normalise their own totals, but the invariant
    // is re-asserted here so a bucket total always equals raw input minus
    // cache reads plus output, whatever a future provider hands us. A total the
    // provider stated explicitly is honoured, except when it consists only of
    // cache reads (some gateways report total_tokens that way, while input still
    // carries the cache) — then it would collapse to zero and lose the call.
    const explicit = e.total || 0;
    const cacheOnly = !e.output && e.cached && explicit && explicit <= e.cached;
    const derived = Math.max(0, (e.input || 0) - (e.cached || 0)) + (e.output || 0);
    const total = explicit && (!cacheOnly || previousTotal) ? explicit : derived;
    return {
      t,
      model: e.model || "unknown",
      source: e.source || "unknown",
      input: e.input || 0,
      output: e.output || 0,
      cached: e.cached || 0,
      reasoning: e.reasoning || 0,
      total,
      operation: e.operation,
      // The endpoint that answered, when the source saw one. Not shown today;
      // it is what would let a later version cost each route against its own
      // price list, which needs a host to match a rule against.
      gateway: e.gateway || undefined,
      family: familyOf(e) || undefined,
      // How many raw records of this call have been folded together (1 = one).
      deduped: e.deduped || (familyOf(e) || e.id ? 1 : undefined),
    };
  }

  /** A provider saw something it could not turn into usage. */
  markRejected(n) {
    this.state.rejected += typeof n === "number" ? n : 1;
    this.save();
    this._notify();
  }

  /**
   * Remember an event id so the next session can skip it. Bounded: ids are only
   * useful while the source file still contains the events they refer to.
   */
  _rememberId(id, t, family) {
    const list = this.state.seenIds;
    // A second report of a call updates its record; it must not push a second
    // copy of the id, or the bound below would evict ids that are still needed.
    for (const e of list) {
      if (e && e.id === id) return;
    }
    list.push(family ? { id, t, family } : { id, t });
    const over = list.length - MAX_SEEN_IDS;
    if (over > 0) list.splice(0, over);
  }

  reset() {
    this.state.day = emptyBucket();
    this.state.byModel = {};
    this.state.bySource = {};
    this.state.recent = [];
    this.state.rejected = 0;
    // Ids are cleared too: a reset means "count this day again from the source",
    // and a replayed source must not be suppressed by ids from before the reset.
    this.state.seenIds = [];
    this._families.clear();
    this.state.date = dayKey();
    this.flush();
    this._notify();
  }

  get last() {
    return this.state.recent.length ? this.state.recent[0] : null;
  }

  modelsByTotal() {
    return Object.entries(this.state.byModel).sort((a, b) => b[1].total - a[1].total);
  }

  /** Yesterday's total, when a state file carried one over. */
  previousDay() {
    const keys = Object.keys(this.state.history).sort();
    if (!keys.length) return null;
    const key = keys[keys.length - 1];
    return { date: key, bucket: this.state.history[key] };
  }
}

module.exports = { UsageTracker, emptyBucket };
