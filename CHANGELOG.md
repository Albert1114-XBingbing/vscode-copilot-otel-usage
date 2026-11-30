# Changelog

[Keep a Changelog](https://keepachangelog.com/) format; [Semantic Versioning](https://semver.org/).

## [0.1.4] — 2026-11-30

### Changed

- Repository, issues and clone links now point at the renamed GitHub account
  (`Albert-code-1114` → `Albert1114-XBingbing`). Documentation and manifest
  metadata only — no code or behaviour change.

## [0.1.3] — 2026-10-12

### Added

- **English UI.** The extension was written in Chinese only; it now follows VS
  Code's display language. Messages are authored in Chinese, so the Chinese
  string *is* the key and `l10n/bundle.l10n.en.json` holds the English text;
  there is deliberately **no** `bundle.l10n.zh-cn.json`, because the host
  resolves an untranslated key to the authored text — a Chinese bundle could
  only ever be an identity map (see `l10n/README.md`). Command titles and every
  settings description come from `package.nls.json` (English, the default) and
  `package.nls.zh-cn.json` (Chinese), the same two-file shape VS Code's own
  built-in extensions ship.
  - `src/core/l10n.js` wraps `vscode.l10n.t` and falls back to in-place `{0}`
    substitution when the host API is missing, so nothing throws on an older
    VS Code and the headless test suites keep working.
  - 85 strings migrated across `extension.js`, `src/ui/view.js` and
    `src/providers/otel-file.js`; 24 manifest strings became `%key%` references.
  - The details QuickPick dispatches on **codicon prefixes** rather than on item
    text, so translated labels cannot break the command wiring.

### Fixed

- `copilotOtelUsage.cycleScope` claimed "no models configured yet" whenever
  `gatewayModels` was empty, even though a correctly grouped display can be
  driven by host evidence alone. It now requires *both* `gatewayModels` and
  `gatewayHosts` to be empty before hinting.

### Tests

- New `test/l10n.test.js` (24 assertions) fails the build if a `t("…")` call has
  no English translation, if the bundle has an entry nothing uses, if a
  translation adds/drops/renumbers a `{0}` placeholder, if a translation is left
  identical to its key, if Han characters survive into the English text, or if
  someone adds the identity `bundle.l10n.zh-cn.json`. `test/run-all.js` now runs
  five suites.

## [0.1.2] — 2026-10-12

### Fixed

- **One API call is reported twice, and the extension counted both.** Copilot
  Chat writes two records per call: a `gen_ai.client.inference.operation.details`
  record, and a second record with no `event.name` at all. They share
  `gen_ai.response.id` but **not** a span, and only one of the two carries
  `gen_ai.usage.cache_read.input_tokens`. The span-based dedupe id therefore
  never matched them, so every call was billed at its full prompt size twice
  over. Measured on one day of real traffic: 1,800 usage records → 923 response
  ids; 837 ids repeated, 817 of them with byte-identical token counts and 827
  with a *different* `cache_read` value. Records are now paired by
  `gen_ai.response.id` and merged with a **per-field maximum, never a sum** —
  the two records are two views of one response, so summing re-bills the whole
  prompt while the max keeps it counted once and still picks up the cache figure
  only one side has.
  - `src/providers/otel-file.js`: the dedupe id and the new `family` field are
    both derived from `gen_ai.response.id` when it is present.
  - `src/core/events.js`: `mergeInto()` merges per field — `takeMax` for every
    numeric field, `takeText` for text — and recomputes
    `total = (input − cached) + output` afterwards.
  - `src/core/tracker.js`: `record()` is now an upsert. A call that is reported
    a second time *replaces* its earlier record in the day bucket and in the
    recent list instead of adding another one, so bucket totals stay exact.
  - `seedDedupe()` restores both the `family:` and `id:` keys after a window
    reload, so the pairing survives a restart.
- Removed a dead `resourceSpans` fan-out in the OTel reader: the file exporter
  writes flat log records (2,234 of them, measured) and OTLP
  `resourceMetrics`/`scopeMetrics` envelopes (6,474), but zero `resourceSpans`.
  Nothing was lost; the branch could only ever double-count envelope-wrapped
  records.
- The "no-id fingerprint" dedupe path never matched anything: it stored an
  object in the seen-ids map and then compared it with `now - seenAt`, which is
  `NaN`. It stores the timestamp itself now, and reads old entries tolerantly.

### Added

- **Per-route split: your own endpoint vs Copilot's built-in models.** The split
  is driven by the `server.address` each record carries — the host that actually
  answered the request — with `copilotOtelUsage.gatewayModels` as a name-based
  net for the paired record that omits the host, and
  `copilotOtelUsage.gatewayHosts` to narrow it to an explicit allow-list. It
  works with no configuration at all: a host that is not GitHub's own is treated
  as yours. The short model name is deliberately *not* used as a discriminator
  (`gen_ai.provider.name` is `github` for both routes, and `deepseek-flash` is a
  substring of `deepseek-v4-flash-ascend1`).
  - Status bar: `copilotOtelUsage.statusBarScope` (`all` / `gateway` /
    `internal`), switchable without opening settings by
    `Copilot Token Usage: 切换统计范围`. When a scope hides a route that has
    traffic, the status bar appends `↑ <amount>` so a number is never silently
    partial. Models whose records disagree about the route are counted as yours
    and listed in `mixedModels`.
  - Details panel and Markdown report: a `按链路` section above `按模型`.
  - `copilotOtelUsage.showGroups` turns the section off.
  - The `cost` format intentionally ignores the scope — pricing rules match by
    model name, so restricting the scope would produce a misleading estimate.
- Tests: `test/otel.test.js` grew to 40 assertions covering the pairing
  (a cross-span pair must merge into one call, two calls inside one span must
  stay two), per-field max, and the route split (including a model absent from
  every configured list that is still recognised from its host).

## [0.1.1] — 2026-10-12

### Fixed

- **The total no longer counts cache-read tokens.** The wire format reports
  cache-read tokens inside `input`, and they were being added to `output` as if
  they were fresh. On a prompt-cached conversation that inflated the status bar
  by ~1.8x against the provider's own usage page (measured: 43.6M shown vs
  20.8M billed on one day of real traffic). The total is now
  `(input − cached) + output` — billable tokens, the same rule gateways use —
  and the cache-read figure still appears separately on the details page, so
  nothing that used to be visible was lost.
  - `src/core/events.js`: `total` is computed after `cached` is known.
  - `src/providers/otel-file.js`: same rule at the OTel boundary.
  - `src/core/tracker.js`: the invariant is re-asserted when a record is built,
    so a bucket total cannot drift from `input − cached + output`.
- New test coverage: a cache-read span (`input 10000 / cached 9000 / output 500`)
  must produce `total === 1500`.

## [0.1.0] — 2026-09-26

First release.

### Added

- Status bar readout of **this request / today's total** tokens, in four formats
  (`lastDay`, `last`, `day`, `cost`).
- `otel-file` data source: reads the OpenTelemetry JSON Lines file that Copilot
  Chat can export itself (`github.copilot.chat.otel.*`).
  - Understands all three record shapes that can appear: OTel log records (what
    the file exporter actually writes), OTLP span envelopes, and raw SDK spans.
  - Incremental reads — only new bytes are parsed, the whole file is not re-scanned.
  - Per-call de-duplication id built from the span *plus* the usage numbers
    (`traceId:spanId:input:output`, falling back to `time:model:usage` for the
    span-less records Copilot writes for utility models), persisted across window
    reloads, so replaying the file from byte 0 never double-counts.
  - Events whose local date is not today are discarded rather than folded into
    today's bucket.
- Details panel: today's summary, per-model split, last 30 requests.
- Markdown report export.
- `诊断数据源` command: per-source connection state, lines read, and a verdict
  explaining a zero.
- Optional local price list and cost estimation.
- Model exclusion by substring (e.g. the small utility model Copilot uses to
  title conversations).
- Offline test suite — 4 suites / 87 assertions, no VS Code required.

### Notes

- The extension reads only the officially exported surface. It does not patch,
  instrument, or modify VS Code or the Copilot extension.
- Command titles and UI text are Chinese in this release; see *Contributing* in
  the README if you want to add a localization.

[0.1.4]: https://github.com/Albert1114-XBingbing/vscode-copilot-otel-usage/releases/tag/v0.1.4
[0.1.1]: https://github.com/Albert1114-XBingbing/vscode-copilot-otel-usage/releases/tag/v0.1.1
[0.1.0]: https://github.com/Albert1114-XBingbing/vscode-copilot-otel-usage/releases/tag/v0.1.0
