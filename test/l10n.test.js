"use strict";

/**
 * Localization test.
 *
 * Messages are authored in Chinese, so the Chinese string IS the key. That makes
 * two mistakes easy and silent, and this suite exists to make them loud:
 *
 *   1. `t("…")` used in the source but missing from the English bundle — the
 *      English UI would silently fall back to Chinese.
 *   2. a translation that changes the `{0}` placeholders — the message would
 *      render with a literal `{0}`, or worse, swap two numbers.
 *
 * It also pins the resolution contract itself: Chinese resolves to the authored
 * text unchanged (there is no `bundle.l10n.zh-cn.json` on purpose — see
 * l10n/README.md) and English resolves to different text.
 *
 * Usage: node test/l10n.test.js
 */

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const l10n = require(path.join(ROOT, "src", "core", "l10n.js"));

let pass = 0;
let fail = 0;

function check(label, ok, detail) {
  if (ok) {
    pass += 1;
    console.log(`  [PASS] ${label}`);
  } else {
    fail += 1;
    console.log(`  [FAIL] ${label}${detail === undefined ? "" : `\n         ${detail}`}`);
  }
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

// --- collect every t() call from the shipped sources -----------------------------

function jsFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...jsFiles(p));
    else if (e.name.endsWith(".js")) out.push(p);
  }
  return out;
}

const SOURCES = [path.join(ROOT, "extension.js"), ...jsFiles(path.join(ROOT, "src"))];

/**
 * Pull the first argument of every `t(` call out of one file.
 *
 * Deliberately textual, and deliberately strict: it only understands a plain
 * double-quoted literal, so a message built by concatenation — which could not
 * be translated anyway — shows up as a missing key instead of passing quietly.
 */
function collectCalls(text, file) {
  const calls = [];
  const re = /(?<![A-Za-z0-9_$.])t\(\s*("(?:[^"\\]|\\.)*")/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const line = text.slice(0, m.index).split("\n").length;
    calls.push({ key: JSON.parse(m[1]), file, line });
  }
  return calls;
}

const calls = [];
for (const file of SOURCES) {
  const text = fs.readFileSync(file, "utf8");
  calls.push(...collectCalls(text, path.relative(ROOT, file)));
}

const en = readJson(path.join(ROOT, "l10n", "bundle.l10n.en.json"));
const manifestEn = readJson(path.join(ROOT, "package.nls.json"));
const manifestZh = readJson(path.join(ROOT, "package.nls.zh-cn.json"));

console.log(`sources scanned : ${SOURCES.length} file(s)`);
console.log(`t() calls       : ${calls.length} (${new Set(calls.map((c) => c.key)).size} distinct)`);
console.log(`en bundle       : ${Object.keys(en).length} entries`);
console.log(`package.nls     : ${Object.keys(manifestEn).length} / ${Object.keys(manifestZh).length} entries\n`);

// --- 1. every message used in the source is translatable -------------------------

console.log("every t() message has an English translation");
{
  const missing = calls.filter((c) => !(c.key in en));
  check(
    `all ${new Set(calls.map((c) => c.key)).size} distinct message(s) present`,
    missing.length === 0,
    missing.map((c) => `${c.file}:${c.line}  ${JSON.stringify(c.key)}`).join("\n         ")
  );
}

// --- 2. no dead entries ----------------------------------------------------------

console.log("\nno unused entries in the English bundle");
{
  const used = new Set(calls.map((c) => c.key));
  const orphans = Object.keys(en).filter((k) => !used.has(k));
  check("bundle has no orphans", orphans.length === 0, orphans.map((k) => JSON.stringify(k)).join("\n         "));
}

// --- 3. placeholders survive translation -----------------------------------------

console.log("\nplaceholders match between message and translation");
{
  const sig = (s) => (String(s).match(/\{\d+\}/g) || []).slice().sort().join(",");
  const bad = Object.entries(en).filter(([key, value]) => sig(key) !== sig(value));
  check(
    "no translation adds, drops or renumbers a placeholder",
    bad.length === 0,
    bad.map(([k, v]) => `${JSON.stringify(k)} -> ${JSON.stringify(v)}`).join("\n         ")
  );
}

// --- 4. English really is English ------------------------------------------------

console.log("\nEnglish translations are actually translated");
{
  const same = Object.entries(en).filter(([k, v]) => k === v);
  check("no identity translations", same.length === 0, same.map(([k]) => JSON.stringify(k)).join("\n         "));

  // Han characters must not survive into the English text. The one legitimate
  // exception is a placeholder whose value is data (a model name, a path).
  const han = /[\u3400-\u4dbf\u4e00-\u9fff]/;
  const chinese = Object.entries(en)
    .filter(([, v]) => han.test(String(v).replace(/\{\d+\}/g, "")))
    .map(([k, v]) => `${JSON.stringify(k)} -> ${JSON.stringify(v)}`);
  check("no Han characters left in the English text", chinese.length === 0, chinese.join("\n         "));
}

// --- 5. the resolution contract --------------------------------------------------

console.log("\nresolution: Chinese is the authored text, English differs");
{
  // `l10n.t` without a host falls back to substituting placeholders in the
  // authored message — exactly what a Chinese user sees, since the Chinese
  // bundle deliberately does not exist.
  check(
    "Chinese resolves to the authored text",
    l10n.t("今日累计 ({0})", "2026-10-12") === "今日累计 (2026-10-12)",
    l10n.t("今日累计 ({0})", "2026-10-12")
  );
  check("one argument substitutes", l10n.t("重置") === "重置", l10n.t("重置"));
  check(
    "several arguments substitute",
    l10n.t("- 输入 {0} · 输出 {1} · **合计 {2}**\n", "1", "2", "3") === "- 输入 1 · 输出 2 · **合计 3**\n",
    JSON.stringify(l10n.t("- 输入 {0} · 输出 {1} · **合计 {2}**\n", "1", "2", "3"))
  );
  check(
    "an unknown placeholder is left alone",
    l10n.t("还有 {0} 个 token", undefined) === "还有 {0} 个 token",
    l10n.t("还有 {0} 个 token", undefined)
  );

  // What VS Code would do with the same inputs: resolve through the bundle.
  //
  // Note on `vscode-nls`: it predates the host `vscode.l10n` API and loads the
  // *old* packaging format (`nls.metadata.header.json` + `nls.bundle.<locale>.json`),
  // which is not what `l10n/bundle.l10n.<locale>.json` is. So the bundle is read
  // here exactly the way the host reads it — a plain object keyed by the authored
  // message — and the whole lookup is skipped when the file is absent (a locale
  // with no bundle resolves the key to itself, which is the authored Chinese).
  const bundleFile = (locale) => path.join(ROOT, "l10n", `bundle.l10n.${locale}.json`);
  const onDisk = new Set(
    fs
      .readdirSync(path.join(ROOT, "l10n"))
      .filter((f) => /^bundle\.l10n\..+\.json$/.test(f))
      .map((f) => f.replace(/^bundle\.l10n\./, "").replace(/\.json$/, ""))
  );

  // The host lowercases the locale, then walks it down one `-` segment at a time
  // (`pt-BR` → `pt-br` → `pt`) before falling back to the authored text.
  function pickBundle(locale) {
    let l = String(locale).toLowerCase();
    while (l) {
      if (onDisk.has(l)) return l;
      const i = l.lastIndexOf("-");
      if (i <= 0) break;
      l = l.slice(0, i);
    }
    return null;
  }

  const bundles = new Map();
  const resolve = (locale, message, args) => {
    const pick = pickBundle(locale);
    if (!pick) return l10n.substitute(message, args);
    if (!bundles.has(pick)) bundles.set(pick, readJson(bundleFile(pick)));
    const text = bundles.get(pick)[message];
    return l10n.substitute(text === undefined ? message : text, args);
  };
  console.log(`  (bundles on disk: ${[...onDisk].join(", ") || "none"})`);

  const zh = resolve("zh-cn", "今日累计 ({0})", ["2026-10-12"]);
  const english = resolve("en", "今日累计 ({0})", ["2026-10-12"]);
  check("zh-cn keeps the Chinese wording", zh === "今日累计 (2026-10-12)", zh);
  check("en switches to English", english === "Today (2026-10-12)", english);

  const zhLine = resolve("zh-cn", "- 输入 {0} · 输出 {1} · **合计 {2}**\n", ["1", "2", "3"]);
  const enLine = resolve("en", "- 输入 {0} · 输出 {1} · **合计 {2}**\n", ["1", "2", "3"]);
  check("zh-cn markdown line unchanged", zhLine === "- 输入 1 · 输出 2 · **合计 3**\n", JSON.stringify(zhLine));
  check("en markdown line translated", enLine === "- input 1 · output 2 · **total 3**\n", JSON.stringify(enLine));

  // Every key must resolve to something different in English, or the bundle
  // entry is doing nothing.
  const noop = Object.keys(en).filter((k) => resolve("en", k, []) === k);
  check("every entry changes the text in English", noop.length === 0, noop.map((k) => JSON.stringify(k)).join("\n         "));

  // A regional English locale has to reach the `en` bundle, a locale with no
  // bundle has to fall back to the authored text, and — the invariant that would
  // actually hurt — no Chinese locale may reach the English file.
  check(
    "a regional English locale finds the English bundle",
    resolve("en-GB", "今日累计 ({0})", ["x"]) === "Today (x)",
    resolve("en-GB", "今日累计 ({0})", ["x"])
  );
  check(
    "a language with no bundle falls back to the authored text",
    resolve("ja", "今日累计 ({0})", ["x"]) === "今日累计 (x)",
    resolve("ja", "今日累计 ({0})", ["x"])
  );
  const zhLeak = ["zh-cn", "zh-CN", "zh-hans", "zh-hant", "zh-tw", "zh"].filter((l) => pickBundle(l) === "en");
  check("no Chinese locale resolves to the English bundle", zhLeak.length === 0, zhLeak.join(", "));
}

// --- 6. the manifest side (package.nls) ------------------------------------------

console.log("\npackage.nls catalogues cover the manifest");
{
  const pkg = readJson(path.join(ROOT, "package.json"));
  const refs = [];
  const walk = (v) => {
    if (typeof v === "string") {
      const m = /^%(.*)%$/.exec(v);
      if (m) refs.push(m[1]);
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(pkg.contributes);

  check("the manifest uses %key% references", refs.length > 0, `${refs.length} reference(s)`);
  const missingEn = refs.filter((r) => !(r in manifestEn));
  const missingZh = refs.filter((r) => !(r in manifestZh));
  check("every reference resolves in package.nls.json", missingEn.length === 0, missingEn.join(", "));
  check("every reference resolves in package.nls.zh-cn.json", missingZh.length === 0, missingZh.join(", "));

  const orphanEn = Object.keys(manifestEn).filter((k) => !refs.includes(k));
  const orphanZh = Object.keys(manifestZh).filter((k) => !refs.includes(k));
  check("package.nls.json has no orphans", orphanEn.length === 0, orphanEn.join(", "));
  check("package.nls.zh-cn.json has no orphans", orphanZh.length === 0, orphanZh.join(", "));

  const keysEn = Object.keys(manifestEn).sort().join(",");
  const keysZh = Object.keys(manifestZh).sort().join(",");
  check("both catalogues define the same keys", keysEn === keysZh, `${keysEn}\n         ${keysZh}`);

  // Chinese must be the placeholder-free counterpart here: the manifest keys are
  // whole labels, and the Chinese catalogue is the authored wording.
  check(
    "the Chinese label differs from the English one",
    manifestEn["cmd.cycleScope"] !== manifestZh["cmd.cycleScope"],
    `${manifestEn["cmd.cycleScope"]} / ${manifestZh["cmd.cycleScope"]}`
  );
  const noTitle = pkg.contributes.commands.filter((c) => !/^%.*%$/.test(c.title));
  check("no command title is left untranslated", noTitle.length === 0, noTitle.map((c) => c.command).join(", "));
}

// --- 7. the Chinese bundle must NOT exist ----------------------------------------

console.log("\nthe Chinese bundle is intentionally absent");
{
  const zhPath = path.join(ROOT, "l10n", "bundle.l10n.zh-cn.json");
  check("l10n/bundle.l10n.zh-cn.json does not exist", !fs.existsSync(zhPath), zhPath);
  const entries = fs.readdirSync(path.join(ROOT, "l10n")).sort();
  check(
    "l10n/ contains only the English bundle and its README",
    JSON.stringify(entries) === JSON.stringify(["README.md", "bundle.l10n.en.json"]),
    entries.join(", ")
  );
}

console.log(`\n${fail === 0 ? "RESULT: PASS" : "RESULT: FAIL"}  (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);
