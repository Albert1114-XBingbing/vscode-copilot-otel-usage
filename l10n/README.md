# Localization

The extension's messages are authored in **Chinese**, and English lives here. Two
catalogues do the work:

| File | Covers | Notes |
|---|---|---|
| `l10n/bundle.l10n.en.json` | everything in `extension.js` and `src/` that goes through `t()` | Chinese source string → English |
| `../package.nls.json` / `../package.nls.zh-cn.json` | command titles, setting descriptions, enum labels | `%key%` references from `package.json` |

`package.nls.json` is the **default** catalogue — English — and
`package.nls.zh-cn.json` overrides it on a Chinese VS Code. That is exactly the
two-file shape VS Code's own built-in extensions ship, so English is what a user
sees unless their display language asks for Chinese.

## Why there is no `l10n/bundle.l10n.zh-cn.json`

Because the Chinese string *is* the key. `l10n.t("中文")` looks the message up in
`l10n/bundle.l10n.<locale>.json`, and when that file — or just that key — is
missing it returns the message argument unchanged, which is already the Chinese
text. A `zh-cn` bundle could therefore only ever be an identity map, and an
identity map is worse than nothing: it silently rots as messages get edited, and
`test/l10n.test.js` fails if one appears.

## Adding a language

1. Copy `bundle.l10n.en.json` to `bundle.l10n.<locale>.json` (VS Code locale ids:
   `ja`, `de`, `fr`, `zh-tw`, `pt-br`, …) and translate the values.
2. Copy `package.nls.json` to `package.nls.<locale>.json` for the manifest
   strings. That one *is* additive rather than a fallback: the root
   `package.nls.json` is the default catalogue and therefore has to stay English.
3. Run `node test/l10n.test.js`. It fails on a missing key, an unused entry, a
   changed `{0}` placeholder, an untranslated value, or Han characters left in a
   non-Chinese catalogue.

Until a language is added it falls back to the authored Chinese text: the host
walks the locale down one segment at a time (`pt-BR` → `pt-br` → `pt`) and then
gives up, returning the message argument itself. So `zh-cn`, `zh-tw` and
`zh-hans` must never resolve to the English file — that is the one thing a bundle
named `en` could get wrong.

`tools/_l10n-sync.cjs` in the development workspace reports which `t()` keys the
sources use and which of them the bundle is missing (`--prune` removes dead
entries).

## A note on `vscode-nls`

`vscode-nls` is a *different*, older mechanism: it loads the packaged
`nls.metadata.header.json` + `nls.bundle.<locale>.json` files, and it cannot read
`l10n/bundle.l10n.<locale>.json` at all. The `vscode.l10n.t` API is served by the
editor host, not by that library, so `vscode-nls` is not a usable offline
simulator for these files — `test/l10n.test.js` reads the bundle directly instead
and says so in its output.
