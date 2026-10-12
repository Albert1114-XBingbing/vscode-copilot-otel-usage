"use strict";

/**
 * Integration test for the OTel JSONL route, with no VS Code and no real data.
 *
 * A synthetic export file is built in the shape Copilot Chat's `file` exporter
 * actually writes (OTel log records: `hrTime` + `spanContext` + `attributes`
 * object), then the provider/tracker pair is driven exactly the way
 * `extension.js` drives it across simulated window reloads.
 *
 * It asserts the six things that are easy to get wrong and impossible to notice
 * in the status bar:
 *
 *   1. one model call reported twice must count once — even when the two reports
 *      sit in different spans and only one of them carries the cache figure
 *   2. two DIFFERENT calls sharing one span must count twice
 *      (a whole turn reuses one span, so span-level de-duplication loses calls)
 *   3. the surviving record keeps the cache figure from whichever report had it
 *   4. a reload replays the file from byte 0 and must add nothing
 *   5. a record from a previous day must not land in today's bucket
 *   6. a record that names a private endpoint is routed to "my own endpoint"
 *      even when its model name matches nothing the user configured
 *
 * Usage: node test/otel.test.js
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

const REPO = path.join(__dirname, "..");
const core = path.join(REPO, "src", "core");
const provPath = path.join(REPO, "src", "providers", "otel-file.js");

let pass = 0;
let fail = 0;
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    pass += 1;
    console.log(`  [PASS] ${label}`);
  } else {
    fail += 1;
    console.log(
      `  [FAIL] ${label}\n         expected ${JSON.stringify(expected)}\n         actual   ${JSON.stringify(actual)}`
    );
  }
}

// --------------------------------------------------------------- fixture ---

const DAY = 24 * 3600 * 1000;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-otel-usage-"));
const jsonl = path.join(tmp, "copilot-otel.jsonl");

/** Today at a fixed local wall-clock time, so "today" never depends on when this runs. */
function todayAt(hour, minute) {
  const d = new Date();
  d.setHours(hour, minute, 0, 0);
  return d.getTime();
}

const T = {
  d1: todayAt(9, 15),
  d2: todayAt(9, 16),
  d3: todayAt(9, 17),
  d4: todayAt(9, 18),
  g1: todayAt(9, 19),
  g2: todayAt(9, 21),
  old: todayAt(9, 20) - 3 * DAY,
};

/** One line of the export, in the real log-record shape. */
function record({ traceId, spanId, rid, event, model, input, output, cached, at, host }) {
  const attributes = { "event.name": event };
  if (rid) attributes["gen_ai.response.id"] = rid;
  if (model) {
    attributes["gen_ai.request.model"] = model;
    attributes["gen_ai.operation.name"] = "chat";
  }
  // Only a request that went to a non-GitHub endpoint carries this — it is the
  // one attribute Copilot's own models never produce.
  if (host) attributes["server.address"] = host;
  if (input != null) {
    attributes["gen_ai.usage.input_tokens"] = input;
    attributes["gen_ai.usage.output_tokens"] = output;
  }
  if (cached != null) attributes["gen_ai.usage.cache_read.input_tokens"] = cached;
  const sec = Math.floor(at / 1000);
  const nano = (at - sec * 1000) * 1e6;
  return JSON.stringify({
    hrTime: [sec, nano],
    hrTimeObserved: [sec, nano],
    spanContext: { traceId, spanId, traceFlags: 1 },
    resource: { _rawAttributes: [["service.name", "copilot-chat"]] },
    instrumentationScope: { name: "copilot-chat", version: "0.0.0-test" },
    attributes,
    _body: event,
    totalAttributesCount: Object.keys(attributes).length,
    _isReadonly: true,
  });
}

const trace = (c) => c.repeat(32);
const span = (c) => c.repeat(16);
const INFER = "gen_ai.client.inference.operation.details";
const TURN = "copilot_chat.agent.turn";
const HOST = "api.llm.ustc.edu.cn";

const lines = [
  // (1) ONE call reported twice under one response id -> must count ONCE, and the
  // report that carries the cache figure must survive. This is the shape the real
  // exporter writes: the `details` record omits cache_read, the plain log record
  // carries it, and the two do not share a span.
  record({ traceId: trace("a"), spanId: span("1"), rid: "resp-a", event: INFER, model: "deepseek-chat", input: 1000, output: 100, at: T.d1, host: HOST }),
  record({ traceId: trace("a"), spanId: span("2"), rid: "resp-a", event: TURN, model: "deepseek-chat", input: 1000, output: 100, cached: 900, at: T.d1 }),
  // (2) two DIFFERENT calls sharing one span -> must count TWICE
  record({ traceId: trace("a"), spanId: span("3"), rid: "resp-b", event: INFER, model: "deepseek-chat", input: 2000, output: 200, at: T.d2 }),
  record({ traceId: trace("a"), spanId: span("3"), rid: "resp-c", event: INFER, model: "deepseek-chat", input: 2500, output: 250, at: T.d3 }),
  // a third call, own span, with a cache figure of its own
  record({ traceId: trace("b"), spanId: span("4"), rid: "resp-d", event: INFER, model: "deepseek-chat", input: 3000, output: 300, cached: 2900, at: T.d4 }),
  // a different model, excluded by config (one call, reported once)
  record({ traceId: trace("b"), spanId: span("5"), rid: "resp-e", event: INFER, model: "gpt-4o-mini", input: 50, output: 5, at: T.g1 }),
  // a model nobody listed anywhere, but the record itself names a private
  // endpoint -> the route split must find it without any configuration
  record({ traceId: trace("b"), spanId: span("8"), rid: "resp-f", event: INFER, model: "house-model", input: 700, output: 70, at: T.g2, host: HOST }),
  // a previous day, must not enter today
  record({ traceId: trace("c"), spanId: span("6"), rid: "resp-old", event: INFER, model: "deepseek-chat", input: 9999, output: 999, at: T.old }),
  // no usage at all -> ignored
  record({ traceId: trace("c"), spanId: span("7"), event: "copilot_chat.session.start", at: T.d1 }),
  record({ traceId: trace("c"), spanId: span("7"), event: "copilot_chat.tool.call", at: T.d1 }),
];

fs.writeFileSync(jsonl, lines.join("\n") + "\n", "utf8");

// Expected numbers, derived by hand from the fixture above. `total` is the
// billable figure: (input - cached) + output.
//   resp-a = one call: 1000 in, 900 of it cached, 100 out -> 200
//   resp-b = 2000 in, 200 out                               -> 2200
//   resp-c = 2500 in, 250 out                               -> 2750
//   resp-d = 3000 in, 2900 cached, 300 out                  -> 400
//   resp-e = 50 in, 5 out                                   -> 55
//   resp-f = 700 in, 70 out                                 -> 770
const DEEPSEEK = { calls: 4, input: 8500, output: 850, cached: 3800, total: 5550 };
const GPT = { calls: 1, input: 50, output: 5, cached: 0, total: 55 };
const HOUSE = { calls: 1, input: 700, output: 70, cached: 0, total: 770 };
const ALL = { calls: 6, input: 9250, output: 925, cached: 3800, total: 6375 };

// -------------------------------------------------------------- harness ---

/** Load a completely fresh module graph, the way a window reload would. */
function freshSession() {
  for (const p of [
    path.join(core, "events.js"),
    path.join(core, "tracker.js"),
    path.join(core, "format.js"),
    path.join(core, "gateway.js"),
    provPath,
  ]) {
    delete require.cache[require.resolve(p)];
  }
  return {
    events: require(path.join(core, "events.js")),
    UsageTracker: require(path.join(core, "tracker.js")).UsageTracker,
    gateway: require(path.join(core, "gateway.js")),
    OtelFileProvider: require(provPath).OtelFileProvider,
  };
}

/** Wire a session the way extension.js does, then drain the provider once. */
function runSession(storageFile, exclude) {
  const s = freshSession();
  const tracker = new s.UsageTracker(storageFile);
  const seen = [];

  // extension.js seeds the de-duplication store from persisted state on activate.
  const seeded = s.events.seedDedupe(tracker.state.seenIds);
  s.events.onUsage((e) => {
    seen.push(e);
    if (exclude && exclude.some((p) => String(e.model).toLowerCase().includes(p))) return;
    tracker.record(e);
  });

  const provider = new s.OtelFileProvider({ filePath: jsonl, log: () => {}, onStatus: () => {} });
  provider._drain();
  tracker.flush();

  return { tracker, seeded, seen, provider, events: s.events, gateway: s.gateway, OtelFileProvider: s.OtelFileProvider };
}

const storage = path.join(tmp, "usage.json");

console.log(`fixture : ${jsonl}`);
console.log(`records : ${lines.length}\n`);

console.log("session 1 - first ever start");
const s1 = runSession(storage, null);
const t1 = s1.tracker.state.day;
console.log(`  calls=${t1.calls} in=${t1.input} out=${t1.output} total=${t1.total}`);
console.log(`  by model: ${Object.entries(s1.tracker.state.byModel).map(([m, b]) => `${m}=${b.calls}/${b.total}`).join("  ")}`);
check("every distinct call counted", t1.calls, ALL.calls);
check("inputs summed", t1.input, ALL.input);
check("outputs summed", t1.output, ALL.output);
check("cache reads are not billed as fresh input", t1.total, ALL.total);
check("cache reads still reported", t1.cached, ALL.cached);
const ds = s1.tracker.state.byModel["deepseek-chat"];
check("deepseek-chat call count", ds && ds.calls, DEEPSEEK.calls);
check("deepseek-chat input", ds && ds.input, DEEPSEEK.input);
check("deepseek-chat output", ds && ds.output, DEEPSEEK.output);
check("deepseek-chat cache reads", ds && ds.cached, DEEPSEEK.cached);
check("deepseek-chat total", ds && ds.total, DEEPSEEK.total);
check("per-model split is present", !!s1.tracker.state.byModel["gpt-4o-mini"], true);
check("ids remembered per call", s1.tracker.state.seenIds.length, ALL.calls);
check(
  "the cache figure survived the merge",
  s1.tracker.state.recent.some((r) => r.family === "resp-a" && r.input === 1000 && r.cached === 900 && r.total === 200),
  true
);
check(
  "the merged call is only in `recent` once",
  s1.tracker.state.recent.filter((r) => r.family === "resp-a").length,
  1
);

console.log("\nroute split - my endpoint vs Copilot's own models");
// Zero configuration: no model list at all, only the host the records name.
const zeroConf = s1.gateway.splitByRouteRecords(s1.tracker.state.recent, s1.tracker.modelsByTotal(), {
  hosts: [],
  models: [],
});
check("host evidence alone activates the split", zeroConf.configured, true);
// Only the two records that named a host can be placed without configuration;
// the host-less reports of those same calls stay on the other side, which is
// exactly the gap the name list closes.
check("a named host is placed with no configuration", zeroConf.recordSplit.gateway.total, 970);
check("the host-less reports are the part configuration has to cover", zeroConf.recordSplit.internal.total, 5405);
check("the unlisted model is on the private side", zeroConf.recordSplit.gatewayRecs.some((r) => r.model === "house-model"), true);
check("a GitHub host would not be treated as mine", s1.gateway.isGithubHost("api.githubcopilot.com"), true);
check("and a private host would", s1.gateway.isGithubHost(HOST), false);
// With the user's name list, the reports carrying no host attribute at all
// (resp-b/resp-c/resp-d join their endpoint) are routed by name — which is the
// number to compare against that provider's own usage page. `house` is listed
// too, deliberately as a fragment: it is not an exact model name, so it also
// proves the substring fallback still works.
const named = s1.gateway.splitByRouteRecords(s1.tracker.state.recent, s1.tracker.modelsByTotal(), {
  hosts: [],
  models: ["deepseek-chat", "house"],
});
check("a name list routes the host-less reports too", named.gateway.total, DEEPSEEK.total + HOUSE.total);
check("a model nobody listed stays on Copilot's side", named.internal.total, GPT.total);
check("each side counts its own models", [named.gateway.models, named.internal.models], [2, 1]);
check("the host survives into the stored record", s1.tracker.state.recent.find((r) => r.family === "resp-f").gateway, HOST);
check("the host is absent from a record that never named one", !!s1.tracker.state.recent.find((r) => r.family === "resp-b").gateway, false);

console.log("\ntimestamps come from hrTime, not from the moment of reading");
const first = s1.seen.find((e) => e.t === T.d1);
check("hrTime [sec,nano] decoded to the right millisecond", !!first, true);
check("millisecond precision preserved", s1.seen.some((e) => e.t === T.d2), true);
check("every event carries a fixture timestamp", s1.seen.filter((e) => e.t !== T.old).every((e) => Object.values(T).includes(e.t)), true);

console.log("\nprevious-day record is excluded from today");
check("today's total has no yesterday in it", t1.total, ALL.total);
check("yesterday's 10998 tokens are absent", t1.total < 10998, true);
console.log("\nsession 2 - simulated window reload (replays the same file)");
const s2 = runSession(storage, null);
const t2 = s2.tracker.state.day;
console.log(`  ids seeded=${s2.seeded}  calls=${t2.calls} total=${t2.total}`);
// Each call contributes two keys: the id of the report that was counted, and the
// family of the call itself (so a later report merges instead of re-counting).
check("seeding restored the ids", s2.seeded, ALL.calls * 2);
check("reload added no events", t2.calls, t1.calls);
check("reload did not inflate today's total", t2.total, t1.total);

console.log("\nsession 3 - same file with the utility model excluded");
const s3 = runSession(path.join(tmp, "usage-excluded.json"), ["gpt-4o-mini"]);
const t3 = s3.tracker.state.day;
console.log(`  calls=${t3.calls} in=${t3.input} out=${t3.output} total=${t3.total}`);
check("excluded model absent from the breakdown", !!s3.tracker.state.byModel["gpt-4o-mini"], false);
check("excluded model removed from the total", t3.total, ALL.total - GPT.total);
check("remaining calls unaffected", t3.calls, ALL.calls - GPT.calls);

console.log("\nreset + rescan - rebuild today from the source");
// Exactly what the `copilotOtelUsage.rescan` command does.
s1.tracker.reset();
s1.events.resetDedupe();
const replay = new s1.OtelFileProvider({ filePath: jsonl, log: () => {}, onStatus: () => {} });
replay._drain();
s1.tracker.flush();
check("rescan rebuilt the same total", s1.tracker.state.day.total, ALL.total);
check("rescan did not leave it empty", s1.tracker.state.day.calls > 0, true);

console.log("\nreset alone clears the remembered ids");
const s4 = freshSession();
const tr4 = new s4.UsageTracker(path.join(tmp, "usage-reset.json"));
s4.events.onUsage((e) => tr4.record(e));
new s4.OtelFileProvider({ filePath: jsonl, log: () => {}, onStatus: () => {} })._drain();
tr4.reset();
check("bucket zeroed", tr4.state.day.total, 0);
check("ids zeroed too, so a replay can re-count", tr4.state.seenIds.length, 0);

console.log(`\n${fail === 0 ? "RESULT: PASS" : "RESULT: FAIL"}  (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);
