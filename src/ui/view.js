"use strict";

const vscode = require("vscode");
const { fmt, fmtExact, timeOf, estimateCost } = require("../core/format");
const { splitByRouteRecords } = require("../core/gateway");
const { t } = require("../core/l10n");

/**
 * Everything the user actually looks at: the status bar item, its tooltip, the
 * detail picker, and the report document.
 *
 * The UI is deliberately dumb — it receives a tracker and re-renders from it.
 *
 * All prose goes through `t()` (see core/l10n): messages are authored in Chinese
 * and English lives in `l10n/bundle.l10n.en.json`.
 */

/** Prefix on the secondary "the other route" figure in the status bar. */
const gatewayMark = "$(arrow-up)";
/** Must match extension.js: the section the settings gear jumps to. */
const CONFIG_SECTION = "copilotOtelUsage";

const groupGateway = () => t("走自己的端点");
const groupInternal = () => t("Copilot 内置模型");

/** An all-zero route summary, shaped like `core/gateway.emptySummary()`. */
function zeroSummary() {
  return { calls: 0, input: 0, output: 0, cached: 0, reasoning: 0, total: 0, models: 0 };
}

/**
 * Per-route totals for the whole day.
 *
 * The headline numbers come from the tracker's model buckets, because the
 * recent-record window covers only the last `MAX_RECENT` calls and would show a
 * fraction of a busy day. Records are still what decides *which* side a model
 * belongs on, so they override the name list whenever a model's recent records
 * agree about the endpoint they reached: names are what the user typed, but a
 * record naming an endpoint is what actually happened. A model missing from the
 * window keeps its name-based side.
 *
 * Whatever a bucket cannot be split into is reported as `unrouted` rather than
 * silently dropped, so the surfaces never quietly disagree with the day total.
 */
function routeSplit(tracker, cfg) {
  const c = cfg || {};
  const models = tracker.modelsByTotal();
  const split = splitByRouteRecords(tracker.state.recent, models, {
    hosts: c.gatewayHosts || [],
    models: c.gatewayModels || [],
  });
  const gateway = zeroSummary();
  const internal = zeroSummary();
  // Models whose recent records named an endpoint: those records are what
  // actually happened, so they outrank the name list.
  const hostedModels = new Set(split.recordSplit.gatewayRecs.map((r) => r.model));
  for (const [name, m] of models) {
    const known = split.routeOfModel.get(name);
    if (!known) continue;
    let route = known.route;
    if (hostedModels.has(name)) {
      const only = split.recordRouteOfModel.get(name);
      if (only) route = only;
    }
    const into = route === "gateway" ? gateway : internal;
    into.models += 1;
    for (const k of ROUTE_FIELDS) into[k] += m[k] || 0;
  }
  const unrouted = Math.max(0, tracker.state.day.total - gateway.total - internal.total);
  return { ...split, gateway, internal, unrouted };
}

const ROUTE_FIELDS = ["calls", "input", "output", "cached", "reasoning", "total"];

/** Total for one of the `statusBarScope` values, falling back to the whole day. */
function scopedTotal(split, scope, dayTotal) {
  if (!split.configured) return dayTotal;
  if (scope === "gateway") return split.gateway.total;
  if (scope === "internal") return split.internal.total;
  return dayTotal;
}

/**
 * The route split, as markdown. Only meaningful once routing is knowable — with
 * no host evidence and no configured model names, every model would be filed
 * under "Copilot's own", so the section is left out entirely.
 */
function groupMarkdown(tracker, cfg) {
  if (!cfg || cfg.showGroups === false) return "";
  const split = routeSplit(tracker, cfg);
  if (!split.configured) return "";
  const line = (label, s) => t("- {0}：**{1}** / {2} 次\n", label, fmtExact(s.total), s.calls);
  let extra = "";
  if (split.mixedModels.length) {
    extra += t(
      "\n{0} 在两条链路上都用过，已按模型名归到「走自己的端点」。",
      split.mixedModels.map((e) => e[0]).join("、")
    );
  }
  if (split.unrouted) {
    extra += t(
      "\n还有 {0} 个 token 未能归入任一条链路（同一模型两条链路混用），今日合计以「今日累计」为准。",
      fmtExact(split.unrouted)
    );
  }
  return t("按链路：\n\n") + line(groupGateway(), split.gateway) + line(groupInternal(), split.internal) + extra;
}

function createStatusBar(config) {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 98);
  item.name = "Token Usage";
  item.command = "copilotOtelUsage.showDetails";
  void config;
  return item;
}

/** Tooltip: the "what is happening right now" surface. */
function buildTooltip(tracker, providerStates, pricing, cfg) {
  const md = new vscode.MarkdownString();
  md.supportHtml = false;
  md.appendMarkdown("**Token Usage**\n\n");

  const last = tracker.last;
  const state = tracker.state;

  if (!state.day.calls) {
    md.appendMarkdown(t("还没统计到任何请求。\n\n"));
    const dead = providerStates.filter((p) => p.status && p.status.state !== "ok");
    if (dead.length === providerStates.length && dead.length > 0) {
      md.appendMarkdown(t("数据源都还没接上：\n\n"));
      for (const p of dead) md.appendMarkdown(`- \`${p.id}\` — ${p.status.detail}\n`);
      md.appendMarkdown(t("\n跑 **Token Usage: 诊断** 看怎么接。\n\n"));
    }
  }

  if (last) {
    md.appendMarkdown(t("本次 `{0}`\n\n", last.model));
    md.appendMarkdown(t("- 输入 {0} · 输出 {1} · **合计 {2}**\n", fmtExact(last.input), fmtExact(last.output), fmtExact(last.total)));
    if (last.cached || last.reasoning) {
      md.appendMarkdown(t("- 缓存命中 {0} · 推理 {1}\n", fmtExact(last.cached), fmtExact(last.reasoning)));
    }
    md.appendMarkdown("\n");
  }

  const d = state.day;
  md.appendMarkdown(`${t("今日累计 ({0})", state.date)}：**${fmtExact(d.total)}** / ${d.calls}${t(" 次")}\n\n`);
  if (d.calls) {
    md.appendMarkdown(t("- 输入 {0} · 输出 {1}\n", fmtExact(d.input), fmtExact(d.output)));
    if (d.cached) md.appendMarkdown(t("- 缓存命中 {0}\n", fmtExact(d.cached)));
  }
  md.appendMarkdown(groupMarkdown(tracker, cfg));

  const models = tracker.modelsByTotal();
  if (models.length) {
    md.appendMarkdown(t("\n按模型：\n\n"));
    for (const [name, m] of models.slice(0, 8)) {
      const cost = estimateCost(Object.assign({ model: name }, m), pricing);
      const costText = cost === null ? "" : ` · ≈$${cost.toFixed(4)}`;
      md.appendMarkdown(`- \`${name}\` — ${fmt(m.total)}（${m.calls}${t(" 次")}）${costText}\n`);
    }
  }

  md.appendMarkdown(t("\n点击查看明细"));
  return md;
}

function render(tracker, statusItem, providerStates, cfg) {
  if (!tracker || !statusItem) return;
  tracker.rollDay();
  const state = tracker.state;
  const last = tracker.last;

  const live = providerStates.filter((p) => p.status && p.status.state === "ok");
  if (!live.length && !state.day.calls) {
    statusItem.text = `$(circle-slash) ${t("无数据源")}`;
    statusItem.tooltip = buildTooltip(tracker, providerStates, cfg.pricing, cfg);
    statusItem.show();
    return;
  }

  const mode = cfg.statusBarFormat || "lastDay";
  const scope = cfg.statusBarScope || "all";
  const split = routeSplit(tracker, cfg);
  // With nothing configured, every model would land in "internal" and a
  // `gateway` scope would show a flat zero. Fall back to the full day instead
  // of a confident wrong number.
  const scoped = split.configured ? scope : "all";
  const lastTotal = last ? last.total : 0;
  const dayTotal = scopedTotal(split, scoped, state.day.total);
  // The status bar is ~25 characters wide in practice. Say only as much as
  // fits: the split is spelled out in the tooltip and the detail picker.
  const tail =
    scoped === "gateway" && split.internal.calls
      ? ` ${gatewayMark} ${fmt(split.internal.total)}`
      : scoped === "internal" && split.gateway.calls
        ? ` ${gatewayMark} ${fmt(split.gateway.total)}`
        : "";

  let text;
  if (mode === "last") text = `$(pulse) ${fmt(lastTotal)}`;
  else if (mode === "day") text = `$(pulse) ${fmt(dayTotal)}${tail}`;
  else if (mode === "cost") {
    const cost = estimateCost({ model: last ? last.model : "", ...state.day }, cfg.pricing);
    text = `$(pulse) ${cost === null ? t("无定价") : "$" + cost.toFixed(3)}`;
  } else text = `$(pulse) ${fmt(lastTotal)} / ${fmt(dayTotal)}${tail}`;

  statusItem.text = text;
  statusItem.tooltip = buildTooltip(tracker, providerStates, cfg.pricing, cfg);
  statusItem.show();
}

async function showDetails(tracker, providerStates, pricing, cfg) {
  tracker.rollDay();
  const state = tracker.state;
  const d = state.day;
  const items = [];

  const cost = estimateCost({ model: "", ...d }, pricing);
  items.push({
    label: `$(calendar) ${t("今日累计")}`,
    description: `${fmtExact(d.total)} tokens`,
    detail:
      t(
        "输入 {0} · 输出 {1} · 缓存 {2} · 推理 {3} · {4} 次请求",
        fmtExact(d.input),
        fmtExact(d.output),
        fmtExact(d.cached),
        fmtExact(d.reasoning),
        d.calls
      ) + (cost === null ? "" : t(" · 估算 ${0}", cost.toFixed(4))),
  });

  const prev = tracker.previousDay();
  if (prev) {
    items.push({
      label: `$(history) ${prev.date}`,
      description: `${fmtExact(prev.bucket.total)} tokens`,
      detail: t(
        "{0} 次请求 · 输入 {1} · 输出 {2}",
        prev.bucket.calls,
        fmtExact(prev.bucket.input),
        fmtExact(prev.bucket.output)
      ),
    });
  }

  const split = routeSplit(tracker, cfg);
  const showGroups = split.configured && (!cfg || cfg.showGroups !== false);
  if (showGroups) {
    items.push({ label: t("按链路"), kind: vscode.QuickPickItemKind.Separator });
    for (const [label, s] of [
      [groupGateway(), split.gateway],
      [groupInternal(), split.internal],
    ]) {
      items.push({
        label: `$(arrow-up) ${label}`,
        description: `${fmtExact(s.total)} tokens`,
        detail: t(
          "输入 {0} · 输出 {1} · 缓存 {2} · {3} 次请求 · {4} 个模型",
          fmtExact(s.input),
          fmtExact(s.output),
          fmtExact(s.cached),
          s.calls,
          s.models
        ),
      });
    }
    items.push({ label: t("按模型"), kind: vscode.QuickPickItemKind.Separator });
  }

  for (const [name, m] of tracker.modelsByTotal()) {
    const c = estimateCost(Object.assign({ model: name }, m), pricing);
    items.push({
      label: `$(symbol-method) ${name}`,
      description: `${fmtExact(m.total)} tokens`,
      detail:
        t(
          "输入 {0} · 输出 {1} · 缓存 {2} · {3} 次",
          fmtExact(m.input),
          fmtExact(m.output),
          fmtExact(m.cached),
          m.calls
        ) + (c === null ? "" : t(" · 估算 ${0}", c.toFixed(4))),
    });
  }

  if (state.recent.length) {
    items.push({ label: t("最近请求"), kind: vscode.QuickPickItemKind.Separator });
    for (const r of state.recent.slice(0, 30)) {
      items.push({
        label: `$(history) ${timeOf(r.t)}  ${r.model}`,
        description: `${fmtExact(r.total)} tokens`,
        detail:
          t("输入 {0} · 输出 {1}", fmtExact(r.input), fmtExact(r.output)) +
          (r.cached ? t(" · 缓存 {0}", fmtExact(r.cached)) : "") +
          (r.reasoning ? t(" · 推理 {0}", fmtExact(r.reasoning)) : "") +
          t(" · 来源 {0}", r.source),
      });
    }
  }

  items.push({ label: t("操作"), kind: vscode.QuickPickItemKind.Separator });
  items.push({ label: `$(pulse) ${t("诊断数据源")}`, description: "copilotOtelUsage.diagnose" });
  items.push({ label: `$(output) ${t("导出报告")}`, description: "copilotOtelUsage.report" });
  items.push({ label: `$(arrow-both) ${t("切换统计范围")}`, description: "copilotOtelUsage.cycleScope" });
  items.push({
    label: `$(settings-gear) ${t("打开设置")}`,
    description: "copilotOtelUsage.gatewayModels / statusBarScope",
  });
  items.push({ label: `$(trash) ${t("重置今日统计")}`, description: "copilotOtelUsage.reset" });

  const picked = await vscode.window.showQuickPick(items, {
    title: `Token Usage — ${state.date}`,
    placeHolder: t("今日 {0} tokens / {1} 次请求", fmtExact(d.total), d.calls),
    matchOnDetail: true,
  });
  if (!picked) return;
  // Dispatch on the codicon prefix, never on the localised text.
  if (picked.label.startsWith("$(trash)")) await vscode.commands.executeCommand("copilotOtelUsage.reset");
  else if (picked.label.startsWith("$(pulse)")) await vscode.commands.executeCommand("copilotOtelUsage.diagnose");
  else if (picked.label.startsWith("$(output)")) await vscode.commands.executeCommand("copilotOtelUsage.report");
  else if (picked.label.startsWith("$(arrow-both)")) await vscode.commands.executeCommand("copilotOtelUsage.cycleScope");
  else if (picked.label.startsWith("$(settings-gear)")) {
    await vscode.commands.executeCommand("workbench.action.openSettings", CONFIG_SECTION);
  }
}

/** Markdown report: for pasting into an issue or a cost review. */
function buildReport(tracker, providerStates, pricing, cfg) {
  const state = tracker.state;
  const d = state.day;
  const lines = [];
  lines.push(`# Token Usage — ${state.date}`);
  lines.push("");
  lines.push(t("- 今日合计：**{0}** tokens / {1} 次请求", fmtExact(d.total), d.calls));
  lines.push(
    t(
      "- 输入 {0} · 输出 {1} · 缓存 {2} · 推理 {3}",
      fmtExact(d.input),
      fmtExact(d.output),
      fmtExact(d.cached),
      fmtExact(d.reasoning)
    )
  );
  const cost = estimateCost({ model: "", ...d }, pricing);
  if (cost !== null) lines.push(t("- 估算成本：${0}（按本地定价表，仅供参考）", cost.toFixed(4)));
  lines.push("");
  const split = routeSplit(tracker, cfg);
  if (split.configured && (!cfg || cfg.showGroups !== false)) {
    lines.push(t("## 按链路"));
    lines.push("");
    lines.push(t("| 链路 | 合计 | 输入 | 输出 | 缓存 | 次数 | 模型数 |"));
    lines.push("|---|---:|---:|---:|---:|---:|---:|");
    for (const [label, s] of [
      [groupGateway(), split.gateway],
      [groupInternal(), split.internal],
    ]) {
      lines.push(
        `| ${label} | ${s.total} | ${s.input} | ${s.output} | ${s.cached} | ${s.calls} | ${s.models} |`
      );
    }
    if (split.unrouted) lines.push(t("| 未归类 | {0} | | | | | |", split.unrouted));
    lines.push("");
  }
  lines.push(t("## 按模型"));
  lines.push("");
  lines.push(t("| 模型 | 合计 | 输入 | 输出 | 缓存 | 次数 | 估算 |"));
  lines.push("|---|---:|---:|---:|---:|---:|---:|");
  for (const [name, m] of tracker.modelsByTotal()) {
    const c = estimateCost(Object.assign({ model: name }, m), pricing);
    lines.push(
      `| \`${name}\` | ${m.total} | ${m.input} | ${m.output} | ${m.cached} | ${m.calls} | ${
        c === null ? "—" : "$" + c.toFixed(4)
      } |`
    );
  }
  lines.push("");
  lines.push(t("## 数据源"));
  lines.push("");
  for (const p of providerStates) {
    lines.push(`- \`${p.id}\` (${p.label}) — ${p.status ? p.status.state : "unknown"}`);
  }
  lines.push("");
  lines.push(t("## 最近请求"));
  lines.push("");
  lines.push(t("| 时间 | 模型 | 输入 | 输出 | 合计 | 来源 |"));
  lines.push("|---|---|---:|---:|---:|---|");
  for (const r of state.recent.slice(0, 50)) {
    lines.push(`| ${timeOf(r.t)} | \`${r.model}\` | ${r.input} | ${r.output} | ${r.total} | ${r.source} |`);
  }
  lines.push("");
  return lines.join("\n");
}

module.exports = { createStatusBar, render, showDetails, buildTooltip, buildReport };
