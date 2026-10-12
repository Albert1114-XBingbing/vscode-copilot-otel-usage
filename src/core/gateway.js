"use strict";

/**
 * Splitting today's tokens by ROUTE: traffic that leaves the machine for the
 * user's own endpoint, versus traffic Copilot served with a model it hosts.
 *
 * The distinction matters because the two are not comparable. A custom endpoint
 * is billed by whoever runs it, and the number there is the one the user can
 * check against that provider's own usage page. Copilot's built-in models are
 * part of the subscription — they show up in the same file, they are real
 * tokens, but they never appear on the endpoint's bill.
 *
 * There is no boolean flag in the OTel file that says "this went through a
 * gateway", but there is better evidence than the model name: `server.address`
 * on the record, which names the host that actually answered. Copilot's own
 * models never carry it, so ANY host other than GitHub's own means the request
 * left for somewhere the user configured. That makes the split work with no
 * configuration at all — which matters, because a user who has just added an
 * endpoint has no idea the setting exists.
 *
 * On top of that, `gatewayModels` holds model names the user configured in
 * `chatLanguageModels.json`; a model matches when its name equals a pattern or
 * contains one, case-insensitively. That list covers the reports where the host
 * attribute is simply absent — in a pair of reports of one call, usually only
 * one of them names the endpoint.
 *
 * With neither evidence available nothing is classified and both routes stay
 * empty; the caller then shows the plain day total rather than a wrong split.
 */

/** Bucket fields a route summary carries. `calls` is counted; the rest summed. */
const NUMERIC_FIELDS = ["calls", "input", "output", "cached", "reasoning", "total"];

/**
 * GitHub's own inference hosts. A record that names one of these went to
 * Copilot's models, not to the user's endpoint — this is what makes "any other
 * host is mine" safe.
 */
const GITHUB_HOSTS = ["githubcopilot.com", "github.com", "githubusercontent.com"];

/** Is this host one of GitHub's own? */
function isGithubHost(host) {
  const h = String(host || "").toLowerCase();
  if (!h) return false;
  return GITHUB_HOSTS.some((g) => h === g || h.endsWith("." + g));
}

function emptySummary() {
  const s = { calls: 0, input: 0, output: 0, cached: 0, reasoning: 0, total: 0, models: 0 };
  return s;
}

function summarize(buckets) {
  const out = emptySummary();
  for (const [, b] of buckets) {
    out.models += 1;
    for (const k of NUMERIC_FIELDS) out[k] += b[k] || 0;
  }
  return out;
}

/**
 * Summarise a flat list of per-call records (each already carrying its own
 * `total`, `input`, …) into one route summary.
 */
function summarizeRecords(recs) {
  const out = emptySummary();
  const models = new Set();
  for (const r of recs || []) {
    if (!r) continue;
    models.add(r.model);
    for (const k of NUMERIC_FIELDS) out[k] += r[k] || 0;
  }
  out.models = models.size;
  return out;
}

/**
 * Is this model one the user routed through their own endpoint?
 * @param {string} model
 * @param {string[]} patterns `copilotOtelUsage.gatewayModels`
 */
/**
 * Does a model name match the configured list?
 *
 * An exact name (case-insensitive) wins outright, so a precise entry can never
 * be shadowed by a looser one. Only when nothing matches exactly does a
 * substring count, which is what lets `deepseek-flash` cover a suffixed variant
 * the exporter reports differently. That fallback can over-match — a very short
 * pattern would catch unrelated models — so the setting is documented as taking
 * full model names.
 */
function isGatewayModel(model, patterns) {
  if (!patterns || !patterns.length) return false;
  const lower = String(model || "").toLowerCase();
  if (!lower) return false;
  const needles = patterns.map((p) => String(p || "").trim().toLowerCase()).filter(Boolean);
  if (!needles.length) return false;
  if (needles.includes(lower)) return true;
  return needles.some((needle) => lower.includes(needle));
}

/**
 * Did this request go to the user's own endpoint?
 *
 * Two independent pieces of evidence, and either one is enough:
 *   - the record itself names an endpoint host (`server.address`). Listed hosts
 *     are an allow-list; with none listed, any host that is not GitHub's own
 *     counts, because Copilot does not report a third-party host by accident;
 *   - the model is one of the names in `gatewayModels`, which covers records
 *     where the host attribute is missing (in a pair of reports, usually only
 *     one of them names it).
 *
 * @param {{gateway?: string, model?: string}} rec  a record or an event
 * @param {string[]} hosts    `copilotOtelUsage.gatewayHosts`
 * @param {string[]} patterns `copilotOtelUsage.gatewayModels`
 */
function isGatewayRecord(rec, hosts, patterns) {
  if (!rec) return false;
  const host = String(rec.gateway || "").toLowerCase();
  if (host) {
    if (hosts && hosts.length) {
      for (const h of hosts) {
        const needle = String(h || "").trim().toLowerCase();
        if (needle && host.includes(needle)) return true;
      }
    } else if (!isGithubHost(host)) {
      return true;
    }
  }
  return isGatewayModel(rec.model, patterns);
}

/**
 * Partition `tracker.modelsByTotal()` output into the two routes.
 *
 * @param {Array<[string, object]>} models as returned by `modelsByTotal()`
 * @param {string[]|{hosts?: string[], models?: string[]}} opts patterns, or an
 *        options object — `hosts` is `gatewayHosts`, `models` is `gatewayModels`
 * @returns {{configured: boolean, gateway: object, internal: object,
 *            gatewayModels: Array<[string, object]>, internalModels: Array<[string, object]>}}
 */
function splitByRoute(models, opts) {
  const o = opts || {};
  const hosts = Array.isArray(o) ? [] : o.hosts || [];
  const patterns = Array.isArray(o) ? o : o.models || [];
  const list = models || [];
  const gatewayModels = [];
  const internalModels = [];
  for (const entry of list) {
    if (isGatewayModel(entry[0], patterns)) gatewayModels.push(entry);
    else internalModels.push(entry);
  }
  return {
    configured: !!(patterns.length || hosts.length),
    gatewayModels,
    internalModels,
    gateway: summarize(gatewayModels),
    internal: summarize(internalModels),
  };
}

/**
 * Add one per-call record into a route summary.
 *
 * `calls` is not stored on records — one record *is* one call — so it is
 * counted rather than summed, which is also why the totals here can disagree
 * with `tracker.modelsByTotal()`: those buckets are all-time, while records are
 * only the recent window.
 */
function accumulate(summary, rec) {
  summary.calls += 1;
  for (const k of NUMERIC_FIELDS) {
    if (k === "calls") continue;
    summary[k] += rec[k] || 0;
  }
}

/**
 * Partition per-call records — and, separately, whole models — by route.
 *
 * Records are the interesting half: routing is a property of one request, so a
 * record that named an endpoint host is hard evidence, and one that only has a
 * matching model name is a supported guess. The two passes below differ in which
 * of those counts, because the guess depends on the name list the user wrote:
 *
 *   - `recordSplit.gateway`  strict: hosts as named, and any host at all when
 *     none are. With no configuration this is still real evidence, so it is what
 *     decides whether the split is worth showing at all.
 *   - `gateway` / `internal` the user's actual configuration applied: strict
 *     evidence plus the name list.
 *
 * A host-less report of a call whose twin named the endpoint is the reason both
 * passes exist — that twin is on the gateway, and only the name list knows it.
 *
 * The model buckets are partitioned as a whole, by name only, since a name is
 * all a bucket has. A model whose records straddle both routes shows up in both
 * lists, which is the honest answer: this model really is used both ways.
 *
 * @param {Array<object>} records per-call records, each with `model`/`total`/…
 * @param {Array<[string, object]>} models `tracker.modelsByTotal()` output
 * @param {{hosts?: string[], models?: string[]}} opts settings
 */
function splitByRouteRecords(records, models, opts) {
  const o = opts || {};
  const hosts = o.hosts || [];
  const patterns = o.models || [];
  const gateway = emptySummary();
  const internal = emptySummary();
  const gatewayRecs = [];
  const internalRecs = [];
  const gatewaySeen = new Set();
  const internalSeen = new Set();
  // Pass 1 - record-level evidence only: a named host, or any non-GitHub host
  // when the user listed none. A model name is not evidence about a request.
  const recordSplit = { gateway: emptySummary(), internal: emptySummary(), gatewayRecs: [], internalRecs: [] };
  for (const rec of records || []) {
    if (!rec) continue;
    const target = isGatewayRecord(rec, hosts, []) ? recordSplit.gateway : recordSplit.internal;
    (target === recordSplit.gateway ? recordSplit.gatewayRecs : recordSplit.internalRecs).push(rec);
    accumulate(target, rec);
  }
  // Pass 2 - the same, with the configured model names allowed to vote.
  for (const rec of records || []) {
    if (!rec) continue;
    if (isGatewayRecord(rec, hosts, patterns)) {
      gatewayRecs.push(rec);
      gatewaySeen.add(rec.model);
      accumulate(gateway, rec);
    } else {
      internalRecs.push(rec);
      internalSeen.add(rec.model);
      accumulate(internal, rec);
    }
  }
  gateway.models = gatewaySeen.size;
  internal.models = internalSeen.size;
  const byModel = splitByRoute(models, { hosts, models: patterns });
  const mixedModels = byModel.gatewayModels.filter((e) => internalSeen.has(e[0]));
  // Which route does a whole model belong to?
  //
  // The name list decides, because that is the only evidence that exists at
  // model level and it is what the user asked for. Host evidence per record
  // cannot be used here: a model split across both routes has no single bucket
  // answer, and picking the host side would push its host-less records onto the
  // wrong route — overcounting exactly the number the user checks against their
  // provider's usage page. `unrouted` is what covers that gap.
  const routeOfModel = new Map();
  for (const [name, bucket] of models || []) {
    routeOfModel.set(name, { route: isGatewayModel(name, patterns) ? "gateway" : "internal", bucket });
  }
  // What the records say about a whole model, but only when they agree. A model
  // seen on both sides has no single answer, so it is left out and the caller
  // keeps its name-based side instead of guessing. Callers that hold explicit
  // host configuration use this to correct the name list.
  const recordRouteOfModel = new Map();
  for (const name of gatewaySeen) {
    if (!internalSeen.has(name)) recordRouteOfModel.set(name, "gateway");
  }
  for (const name of internalSeen) {
    if (!gatewaySeen.has(name)) recordRouteOfModel.set(name, "internal");
  }
  // Something to actually split by: a configured name list, OR hard host
  // evidence, which needs no configuration — that is the point of auto-detection.
  return {
    configured: !!(patterns.length || hosts.length || recordSplit.gateway.calls),
    hostsConfigured: !!hosts.length,
    gatewayRecs,
    internalRecs,
    recordSplit,
    recordRouteOfModel,
    gatewayModels: byModel.gatewayModels,
    internalModels: byModel.internalModels,
    mixedModels,
    routeOfModel,
    gateway,
    internal,
  };
}

module.exports = {
  isGatewayModel,
  isGatewayRecord,
  isGithubHost,
  splitByRoute,
  splitByRouteRecords,
  emptySummary,
  NUMERIC_FIELDS,
  GITHUB_HOSTS,
};
