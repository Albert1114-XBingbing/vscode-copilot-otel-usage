"use strict";

const vscode = require("vscode");
const { fmt, fmtExact, timeOf, estimateCost } = require("../core/format");
const { splitByRouteRecords } = require("../core/gateway");

/**
 * Everything the user actually looks at: the status bar item, its tooltip, the
 * detail picker, and the report document.
 *
 * The UI is deliberately dumb — it receives a tracker and re-renders from it.
 */

/** Prefix on the secondary "the other route" figure in the status bar. */
const gatewayMark = "$(arrow-up)";
const GROUP_GATEWAY = "走自己的端点";
const GROUP_INTERNAL = "Copilot 内置模型";
/** Must match extension.js: the section the settings gear jumps to. */
const CONFIG_SECTION = "copilotOtelUsage";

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
  const line = (label, s) => `- ${label}：**${fmtExact(s.total)}** / ${s.calls} 次\n`;
  let extra = "";
  if (split.mixedModels.length) {
    extra += `\n${split.mixedModels.map((e) => e[0]).join("、")} 在两条链路上都用过，已按模型名归到「走自己的端点」。`;
  }
  if (split.unrouted) {
    extra += `\n还有 ${fmtExact(split.unrouted)} 个 token 未能归入任一条链路（同一模型两条链路混用），今日合计以「今日累计」为准。`;
  }
  return `\n按链路：\n\n${line(GROUP_GATEWAY, split.gateway)}${line(GROUP_INTERNAL, split.internal)}${extra}`;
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
    md.appendMarkdown("还没统计到任何请求。\n\n");
    const dead = providerStates.filter((p) => p.status && p.status.state !== "ok");
    if (dead.length === providerStates.length && dead.length > 0) {
      md.appendMarkdown("数据源都还没接上：\n\n");
      for (const p of dead) md.appendMarkdown(`- \`${p.id}\` — ${p.status.detail}\n`);
      md.appendMarkdown("\n跑 **Token Usage: 诊断** 看怎么接。\n\n");
    }
  }

  if (last) {
    md.appendMarkdown(`本次 \`${last.model}\`\n\n`);
    md.appendMarkdown(
      `- 输入 ${fmtExact(last.input)} · 输出 ${fmtExact(last.output)} · **合计 ${fmtExact(
        last.total
      )}**\n`
    );
    if (last.cached || last.reasoning) {
      md.appendMarkdown(`- 缓存命中 ${fmtExact(last.cached)} · 推理 ${fmtExact(last.reasoning)}\n`);
    }
    md.appendMarkdown("\n");
  }

  const d = state.day;
  md.appendMarkdown(`今日累计 (${state.date})：**${fmtExact(d.total)}** / ${d.calls} 次\n\n`);
  if (d.calls) {
    md.appendMarkdown(`- 输入 ${fmtExact(d.input)} · 输出 ${fmtExact(d.output)}\n`);
    if (d.cached) md.appendMarkdown(`- 缓存命中 ${fmtExact(d.cached)}\n`);
  }
  md.appendMarkdown(groupMarkdown(tracker, cfg));

  const models = tracker.modelsByTotal();
  if (models.length) {
    md.appendMarkdown("\n按模型：\n\n");
    for (const [name, m] of models.slice(0, 8)) {
      const cost = estimateCost(Object.assign({ model: name }, m), pricing);
      const costText = cost === null ? "" : ` · ≈$${cost.toFixed(4)}`;
      md.appendMarkdown(`- \`${name}\` — ${fmt(m.total)}（${m.calls} 次）${costText}\n`);
    }
  }

  md.appendMarkdown("\n点击查看明细");
  return md;
}

function render(tracker, statusItem, providerStates, cfg) {
  if (!tracker || !statusItem) return;
  tracker.rollDay();
  const state = tracker.state;
  const last = tracker.last;

  const live = providerStates.filter((p) => p.status && p.status.state === "ok");
  if (!live.length && !state.day.calls) {
    statusItem.text = "$(circle-slash) 无数据源";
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
    text = `$(pulse) ${cost === null ? "无定价" : "$" + cost.toFixed(3)}`;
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
    label: "$(calendar) 今日累计",
    description: `${fmtExact(d.total)} tokens`,
    detail:
      `输入 ${fmtExact(d.input)} · 输出 ${fmtExact(d.output)} · 缓存 ${fmtExact(d.cached)} · 推理 ${fmtExact(
        d.reasoning
      )} · ${d.calls} 次请求` + (cost === null ? "" : ` · 估算 $${cost.toFixed(4)}`),
  });

  const prev = tracker.previousDay();
  if (prev) {
    items.push({
      label: `$(history) ${prev.date}`,
      description: `${fmtExact(prev.bucket.total)} tokens`,
      detail: `${prev.bucket.calls} 次请求 · 输入 ${fmtExact(prev.bucket.input)} · 输出 ${fmtExact(
        prev.bucket.output
      )}`,
    });
  }

  const split = routeSplit(tracker, cfg);
  const showGroups = split.configured && (!cfg || cfg.showGroups !== false);
  if (showGroups) {
    items.push({ label: "按链路", kind: vscode.QuickPickItemKind.Separator });
    for (const [label, s] of [
      [GROUP_GATEWAY, split.gateway],
      [GROUP_INTERNAL, split.internal],
    ]) {
      items.push({
        label: `$(arrow-up) ${label}`,
        description: `${fmtExact(s.total)} tokens`,
        detail: `输入 ${fmtExact(s.input)} · 输出 ${fmtExact(s.output)} · 缓存 ${fmtExact(s.cached)} · ${s.calls} 次请求 · ${s.models} 个模型`,
      });
    }
    items.push({ label: "按模型", kind: vscode.QuickPickItemKind.Separator });
  }

  for (const [name, m] of tracker.modelsByTotal()) {
    const c = estimateCost(Object.assign({ model: name }, m), pricing);
    items.push({
      label: `$(symbol-method) ${name}`,
      description: `${fmtExact(m.total)} tokens`,
      detail: `输入 ${fmtExact(m.input)} · 输出 ${fmtExact(m.output)} · 缓存 ${fmtExact(m.cached)} · ${
        m.calls
      } 次` + (c === null ? "" : ` · 估算 $${c.toFixed(4)}`),
    });
  }

  if (state.recent.length) {
    items.push({ label: "最近请求", kind: vscode.QuickPickItemKind.Separator });
    for (const r of state.recent.slice(0, 30)) {
      items.push({
        label: `$(history) ${timeOf(r.t)}  ${r.model}`,
        description: `${fmtExact(r.total)} tokens`,
        detail: `输入 ${fmtExact(r.input)} · 输出 ${fmtExact(r.output)}` +
          (r.cached ? ` · 缓存 ${fmtExact(r.cached)}` : "") +
          (r.reasoning ? ` · 推理 ${fmtExact(r.reasoning)}` : "") +
          ` · 来源 ${r.source}`,
      });
    }
  }

  items.push({ label: "操作", kind: vscode.QuickPickItemKind.Separator });
  items.push({ label: "$(pulse) 诊断数据源", description: "copilotOtelUsage.diagnose" });
  items.push({ label: "$(output) 导出报告", description: "copilotOtelUsage.report" });
  items.push({ label: "$(arrow-both) 切换统计范围", description: "copilotOtelUsage.cycleScope" });
  items.push({ label: "$(settings-gear) 打开设置", description: "copilotOtelUsage.gatewayModels / statusBarScope" });
  items.push({ label: "$(trash) 重置今日统计", description: "copilotOtelUsage.reset" });

  const picked = await vscode.window.showQuickPick(items, {
    title: `Token Usage — ${state.date}`,
    placeHolder: `今日 ${fmtExact(d.total)} tokens / ${d.calls} 次请求`,
    matchOnDetail: true,
  });
  if (!picked) return;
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
  lines.push(`- 今日合计：**${fmtExact(d.total)}** tokens / ${d.calls} 次请求`);
  lines.push(`- 输入 ${fmtExact(d.input)} · 输出 ${fmtExact(d.output)} · 缓存 ${fmtExact(d.cached)} · 推理 ${fmtExact(d.reasoning)}`);
  const cost = estimateCost({ model: "", ...d }, pricing);
  if (cost !== null) lines.push(`- 估算成本：$${cost.toFixed(4)}（按本地定价表，仅供参考）`);
  lines.push("");
  const split = routeSplit(tracker, cfg);
  if (split.configured && (!cfg || cfg.showGroups !== false)) {
    lines.push("## 按链路");
    lines.push("");
    lines.push("| 链路 | 合计 | 输入 | 输出 | 缓存 | 次数 | 模型数 |");
    lines.push("|---|---:|---:|---:|---:|---:|---:|");
    for (const [label, s] of [
      [GROUP_GATEWAY, split.gateway],
      [GROUP_INTERNAL, split.internal],
    ]) {
      lines.push(
        `| ${label} | ${s.total} | ${s.input} | ${s.output} | ${s.cached} | ${s.calls} | ${s.models} |`
      );
    }
    if (split.unrouted) lines.push(`| 未归类 | ${split.unrouted} | | | | | |`);
    lines.push("");
  }
  lines.push("## 按模型");
  lines.push("");
  lines.push("| 模型 | 合计 | 输入 | 输出 | 缓存 | 次数 | 估算 |");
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
  lines.push("## 数据源");
  lines.push("");
  for (const p of providerStates) {
    lines.push(`- \`${p.id}\` (${p.label}) — ${p.status ? p.status.state : "unknown"}`);
  }
  lines.push("");
  lines.push("## 最近请求");
  lines.push("");
  lines.push("| 时间 | 模型 | 输入 | 输出 | 合计 | 来源 |");
  lines.push("|---|---|---:|---:|---:|---|");
  for (const r of state.recent.slice(0, 50)) {
    lines.push(`| ${timeOf(r.t)} | \`${r.model}\` | ${r.input} | ${r.output} | ${r.total} | ${r.source} |`);
  }
  lines.push("");
  return lines.join("\n");
}

module.exports = { createStatusBar, render, showDetails, buildTooltip, buildReport };
