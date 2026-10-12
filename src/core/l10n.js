/**
 * Localization for user-visible text.
 *
 * Messages are authored in Chinese, because that is the language the extension's
 * UI was written in, and English lives in `l10n/bundle.l10n.en.json`. VS Code
 * resolves `l10n.t("中文")` for every non-Chinese locale (and for Chinese it
 * simply returns the argument unchanged), so the Chinese string is also the
 * message *key* — see `test/l10n.test.js`, which enforces that every key used in
 * the source exists in both bundles. `package.nls.json` /
 * `package.nls.zh-cn.json` cover the `%key%` references in package.json.
 *
 * ## Placeholders
 *
 * `{0}`, `{1}` … are the VS Code contract. `l10n.t()` substitutes them in the
 * language of the *translation*, which is exactly what a translated sentence
 * needs, since word order differs.
 *
 * This wrapper takes (message, ...args) instead of (message, arg) so a call
 * site does not have to know how many placeholders its own message has — a
 * single value is passed unwrapped, several as an array, which is the shape
 * `vscode.l10n.t` documents.
 *
 * ## Why a wrapper at all
 *
 * `vscode.l10n` exists since VS Code 1.73, but this module is also loaded by
 * the headless test harness, which installs only a partial fake of `vscode`.
 * The fallback keeps every suite runnable and keeps the extension working on an
 * old host: without the API, text stays in the language it was authored in.
 */

let api = null;
try {
  // eslint-disable-next-line global-require
  const vscode = require("vscode");
  if (vscode && vscode.l10n && typeof vscode.l10n.t === "function") api = vscode.l10n;
} catch (e) {
  /* no host: fall through to the identity implementation */
}

/** Translate `message`, substituting `{0}`, `{1}` … from `args`. */
function t(message, ...args) {
  if (!api) return substitute(message, args);
  try {
    if (args.length === 0) return api.t(message);
    return args.length === 1 ? api.t(message, args[0]) : api.t(message, args);
  } catch (e) {
    return substitute(message, args);
  }
}

/** The identity fallback: substitute placeholders in the authored message. */
function substitute(message, args) {
  if (!args || !args.length) return message;
  return String(message).replace(/\{(\d+)\}/g, (whole, i) => {
    const v = args[Number(i)];
    return v === undefined || v === null ? whole : String(v);
  });
}

module.exports = { t, substitute, hasHostApi: () => !!api };
