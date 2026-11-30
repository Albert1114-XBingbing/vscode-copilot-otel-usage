# Copilot Token Usage

**See how many tokens GitHub Copilot Chat actually spends — live, in the VS Code
status bar, including the models you bring with your own API key
(BYOK / custom endpoint).**

No proxy to run. No file patched. No GitHub quota API.

> **Not affiliated with GitHub or Microsoft.** *GitHub*, *Copilot* and *Visual Studio
> Code* are trademarks of their respective owners, used here only to say what this
> extension works with.

```
$(pulse) 2.2K / 34.5K        ← this request / today
```

---

## Why this exists

Every message you send in Copilot Chat is an API request: what you send is billed
as **input tokens**, what the model writes back as **output tokens**. With
GitHub's own models that lands on your Copilot subscription quota. But the moment
you point a Custom Endpoint / BYOK entry at your own provider — DeepSeek, Qwen,
your company gateway — **that is your money**.

VS Code does show the tokens of the request you just made — in the context-window
widget at the bottom of the chat box — but only when your gateway returns `usage`,
and only for that one request. There is no total, no per-model split, and it is
gone the moment you send the next message.

Copilot Token Usage puts the number in the status bar:

- what this one request cost
- today's total, and how many requests it took
- which model is eating the budget
- how much prompt caching saved
- optionally, a rough cost estimate from a price list you supply

Click the status bar item for the full breakdown and the last 30 requests.

**What "tokens" means here.** The wire format reports cache-read tokens *inside*
`input`, so naively adding input and output roughly doubles the number on a
long conversation with prompt caching on. This extension counts **billable
tokens: `(input − cached) + output`**, the same rule a provider's own usage page
uses, and shows the cache-read figure separately on the details page. If your
gateway reports a total, this number should land on it; if it does not, the gap
is cache reads, and you can confirm that by comparing the two figures.

---

## Install

### 1. Install the extension

Grab `copilot-otel-usage-0.1.3.vsix` from
[Releases](https://github.com/Albert1114-XBingbing/vscode-copilot-otel-usage/releases)
and install it:

```bash
code --install-extension copilot-otel-usage-0.1.3.vsix
```

Or from VS Code itself: <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> →
**Extensions: Install from VSIX…**

There is no Marketplace listing yet. To build the `.vsix` yourself instead of
downloading it:

```bash
git clone https://github.com/Albert1114-XBingbing/vscode-copilot-otel-usage
cd vscode-copilot-otel-usage
npx @vscode/vsce package
```

> **Why not just copy the folder in?** Unpacking the repo into
> `~/.vscode/extensions/xbingbing.copilot-otel-usage-0.1.0` looks like it should work,
> and on a brand-new profile it does. But VS Code keeps an index of that directory and
> does not reliably rescan it, so a hand-copied folder can sit there completely
> invisible — the extension never activates, with no error anywhere. The `.vsix` route
> goes through the same registration path VS Code uses for Marketplace installs.

> **Don't** copy it into VS Code's own `resources/app/extensions` folder either. That
> directory is replaced wholesale on every update, and while it is there VS Code treats
> the extension as built-in and refuses to install or update it from a `.vsix`.

### 2. Let Copilot Chat export its own usage

Copilot Chat can export OpenTelemetry. One of its exporters writes to a file, and
that file contains the token usage of every model call. Add this to your
`settings.json`:

```jsonc
{
  "github.copilot.chat.otel.enabled": true,
  "github.copilot.chat.otel.exporterType": "file",
  "github.copilot.chat.otel.outfile": "C:\\Users\\you\\copilot-otel.jsonl"
}
```

> These are **application-scoped** settings: reload the window afterwards
> (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> → `Developer: Reload Window`).
>
> Environment variables work too and take precedence:
> `COPILOT_OTEL_ENABLED=true`, `COPILOT_OTEL_EXPORTER_TYPE=file`,
> `COPILOT_OTEL_FILE_EXPORTER_PATH=<path>`.

### 3. Point Copilot Token Usage at the same file

```jsonc
{
  "copilotOtelUsage.outfile": "C:\\Users\\you\\copilot-otel.jsonl"
}
```

The paths must match. The status bar starts moving as soon as a request finishes.

### 4. Optional — see money instead of tokens

```jsonc
{
  "copilotOtelUsage.pricing": {
    "deepseek": { "in": 0.27, "out": 1.10 },
    "gpt-4o":   { "in": 2.50, "out": 10.00 }
  },
  "copilotOtelUsage.statusBarFormat": "cost"
}
```

Keys are **model-name substrings** (case-insensitive, longest match wins); values
are **US dollars per million tokens**. Set `copilotOtelUsage.statusBarFormat` to `cost`
to show today's estimate instead of tokens.

> It is an order-of-magnitude estimate, not a bill. Subscription plans, cache
> discounts, batch discounts and tiered pricing are all outside its knowledge.

---

## Splitting the two routes: your endpoint vs Copilot's own models

One export file contains both the models you configured in `chatLanguageModels.json`
and Copilot's own models. Pooled together the number is neither your bill nor
Copilot's, so the extension splits them:

| Route | How it is recognised |
|---|---|
| **Your endpoint** | the record's `server.address` is a **non-GitHub** host (e.g. `api.llm.ustc.edu.cn`) |
| **Copilot's built-in models** | everything else |

**This works with no configuration.** `server.address` is direct testimony about
who answered the request and is far more reliable than a model name — note that
`gen_ai.provider.name` is **not** a discriminator here (it is `github` for both
routes), and that `deepseek-flash` is a substring of `deepseek-v4-flash-ascend1`,
so short-name matching misfires easily.

Two settings tighten it when you want:

- `copilotOtelUsage.gatewayModels` — an explicit name list. **Prefer full model
  names** (exact comparison first, substring fallback second). Its real job is to
  catch the paired record that carries **no host** at all: of the two records per
  call, normally only the `…inference.operation.details` one names the endpoint.
- `copilotOtelUsage.gatewayHosts` — an allow-list of hosts; once you fill it in,
  only those hosts count as yours.

**The status bar can show one route at a time.** Set
`copilotOtelUsage.statusBarScope` to `gateway` and the number is the one that
lines up with your provider's usage page; the command
`Copilot Token Usage: Switch scope (all / your endpoint / built-in)` cycles
`all → gateway → internal` without opening settings. When the current scope hides
a route that does have traffic, the status bar appends `↑ 12.3K` so you can see
that the figure is deliberately partial rather than broken.

A model that was used on both routes is counted as yours (that is the number you
reconcile against) and listed in the details panel; `copilotOtelUsage.showGroups`
turns the whole section off.

---

## Commands

| Command | What it does |
|---|---|
| `Copilot Token Usage: Show token usage details` | Today's summary / per-route / per-model split / last 30 requests |
| `Copilot Token Usage: Diagnose data source` | Is the source connected, how much was read, why is it zero |
| `Copilot Token Usage: Export Markdown report` | A pasteable usage report (includes the per-route table) |
| `Copilot Token Usage: Switch status bar format` | `this/today` → `this only` → `today only` → `cost` |
| `Copilot Token Usage: Switch scope (all / your endpoint / built-in)` | `all` → `your endpoint` → `built-in` |
| `Copilot Token Usage: Re-scan data source` | Rebuild today from the source; no window reload needed |
| `Copilot Token Usage: Reset today` | Clear today's counters |

> Titles shown as they appear in an **English** VS Code. Chinese is the authored
> language, so an English display language reads `l10n/bundle.l10n.en.json` while
> a Chinese one keeps the original text; a display language with no bundle of its
> own (`ja`, `de`, …) falls back to that same Chinese text, which is why English
> is the only translation shipped today. Adding
> `l10n/bundle.l10n.<locale>.json` is all another language needs — see
> [l10n/README.md](l10n/README.md).

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `copilotOtelUsage.outfile` | `""` | Path to the Copilot Chat OTel JSONL file |
| `copilotOtelUsage.statusBarFormat` | `lastDay` | `lastDay` / `last` / `day` / `cost` |
| `copilotOtelUsage.statusBarScope` | `all` | Which route the status bar counts: `all` / `gateway` / `internal` |
| `copilotOtelUsage.gatewayModels` | `[]` | Names of the models served by your own endpoint (full names preferred) |
| `copilotOtelUsage.gatewayHosts` | `[]` | Allow-list of your endpoint hosts; empty means "any non-GitHub host" |
| `copilotOtelUsage.showGroups` | `true` | Show the per-route section in the details panel, tooltip and report |
| `copilotOtelUsage.excludeModels` | `[]` | Substring match on model name; e.g. exclude the utility model Copilot uses to title conversations |
| `copilotOtelUsage.pricing` | `{}` | Local price list for the cost estimate |

> The `cost` format deliberately **ignores** `statusBarScope`: pricing rules match
> by model name, so restricting the scope would make the estimate meaningless.

State lives in `globalStorage/<publisher>.copilot-otel-usage/usage.json`, one bucket per
day, and the last 14 days are kept.

> **Coming from 0.1.1 or earlier, do three things**: reload the window →
> `Copilot Token Usage: Reset today` → `Copilot Token Usage: Re-scan data source`.
> The stored state still holds the pre-fix (double-billed) totals, and it will
> keep showing them until you reset. 0.1.3 changes no numbers, so nothing beyond
> a reload is needed to pick it up.

---

## What the export file actually contains

This is the part worth reading if you intend to change the parser, because the
obvious assumptions are all wrong.

`github.copilot.chat.otel.exporterType: "file"` creates **three** file exporters
— spans, logs and metrics — all appending to the *same* path. So one file holds a
mixture of:

| What | Shape | Used? |
|---|---|---|
| **Log records** | flat object, `attributes` is a plain **object**, time in `hrTime`, ids under `spanContext` | **yes — this is the data source** |
| OTLP metric envelopes | `{ resource, scopeMetrics }` | ignored |
| `{}` | the span exporter's empty output | ignored |

The token counts live on the log records, and they are **log records, not
spans**: there is no top-level `name`, no `startTimeUnixNano`, no `kind`. A
parser written against the OTLP span shape reads exactly zero fields from them
and still "works" — it just reports nothing, or reports wall-clock timestamps
instead of the real ones.

Two more traps, both of which were real bugs here before they were tests:

1. **One call is written twice — and both copies were being billed.** Each model
   call produces a `gen_ai.client.inference.operation.details` record *and* a
   second record with **no `event.name`** at all. They do **not** share a span;
   they are paired only by `gen_ai.response.id`, and **only one of the two
   carries `gen_ai.usage.cache_read.input_tokens`** (measured: 1,800 usage
   records → 923 response ids; 837 ids repeated, 817 of them with byte-identical
   token counts, 827 with a *different* cache value). A span-based de-dupe id
   never matches the pair, so every call was billed at its full prompt size
   twice over.
2. **A whole turn reuses one span.** Several distinct model calls can share a
   single `spanId`. In one measured session, 6 real calls shared 2 spans.
   De-duplicating on the span alone therefore loses two thirds of the traffic.

The id that works is built from `gen_ai.response.id` (falling back to
`traceId:spanId:input:output` when it is absent), and the two reports of one call
are merged with a **per-field maximum, never a sum**: they are two views of one
response, so summing re-bills the entire prompt, while the max keeps the prompt
counted once and still picks up the cache figure that only one side has. The
total is then recomputed as `(input − cached) + output`.

Two further behaviours worth knowing:

- The file is **replayed from byte 0** on every window reload, so the ids that
  were already counted are persisted in `usage.json` and fed back into the
  de-duplication store on activation. Without that, every reload re-adds the
  whole file to today's total.
- The file is **never rotated by Copilot**, so it accumulates across days. Events
  whose local date is not today are dropped instead of being folded into today.

## How it differs from the alternatives

| Approach | Where the data comes from | Live | Sees your BYOK models | Cost |
|---|---|---|---|---|
| **① GitHub quota extensions** | GitHub account API (premium requests) | yes | ❌ BYOK traffic never reaches GitHub | subscription quota only |
| **② Chat-session log parsers** | VS Code's on-disk chat session files | after the fact | ✅, estimated per message | private format, breaks on upgrade |
| **③ Local proxies** (LiteLLM, one-api, Helicone) | traffic actually flows through your proxy | yes, most accurate | ✅ most accurate | a service to run, endpoint config to change |
| **④ Raw OTel** | the same export this extension reads | yes | ✅ | you get data, not answers |
| **⑤ Copilot Token Usage** | ④, turned into a product | yes | ✅ | one setting + one extension |

The core claim: Copilot Token Usage **does not invent a new way to get the data — it turns
the OpenTelemetry that Copilot Chat already exports into something readable.**

It stays on the officially exported surface: it reads the GenAI semantic
convention fields (`gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`,
`gen_ai.request.model`) and understands OTel log records, OTLP span envelopes and
raw SDK spans.

**It deliberately does not patch or hook Copilot.** The alternative — injecting an
instrumentation call into the bundled Copilot extension at the point where the
response is parsed — does yield the rawest possible numbers, but it means rewriting
a minified proprietary bundle that sits in a version-specific directory and is
replaced wholesale on every VS Code update, so every anchor breaks each time. The
official export carries the *same* `usage` from the *same* call, so there is nothing
to gain by going that way. This extension reads a file; it never modifies anything.

### Prior art, and the difference that actually matters

Several good tools already cover parts of this. They deserve naming, and the
difference between them and this extension is not a matter of taste:

| Project | What it actually is | Where its numbers come from |
|---|---|---|
| [`kafumanto/copilot-tokens`](https://github.com/kafumanto/copilot-tokens) | CLI / container image. Per-session and per-model tables, JSON or CSV export, cost from OpenRouter pricing | **Re-tokenizes** the text persisted in VS Code's chat session files with the `o200k_base` tokenizer — an **estimate**. Its own README is candid about the ceiling: the counts *"do not include hidden system prompts, server-side context assembly, or any Copilot-internal tokens that are not written to disk"* |
| [`rajbos/ai-engineering-fluency`](https://github.com/rajbos/ai-engineering-fluency) *(formerly `github-copilot-token-usage`)* | Marketplace extension + CLI. Status bar, dashboard, optional cloud sync, and support for many tools (Copilot, Claude Code, Gemini CLI, Continue, …) | Local session logs of whichever tool produced them — same estimate-by-counting-the-text approach |
| [`UncleBats/github-copilot-token-usage`](https://github.com/UncleBats/github-copilot-token-usage) | VS Code extension showing estimated usage | The same kind of local sources |
| **Copilot Token Usage** | Status bar + panel, one setting | The `gen_ai.usage.*` fields Copilot Chat writes to its **own OTel export** — the numbers the endpoint returned for that exact request |

**Estimate vs. report is the whole difference.** Counting the text that happens to be
on disk gives you a number derived from what is visible locally. It cannot see the
system prompt, the tool schemas, the retrieved context, or anything the server
assembles after the request leaves your machine — and in an agentic chat that
invisible part is most of the input, so an estimate from visible text tends to
undercount input badly. Reading `gen_ai.usage.input_tokens` gives you the number the
endpoint itself counted and billed.

That distinction is why this extension exists at all. For a **subscription** Copilot
user it hardly matters — GitHub's own quota UI is authoritative, and plenty of
extensions surface it. But BYOK traffic never reaches GitHub, so GitHub has nothing
to show you, and the only honest source of truth is the endpoint that did the
billing. That is exactly what it writes into the OTel export.

---

## Development

```bash
git clone https://github.com/Albert1114-XBingbing/vscode-copilot-otel-usage
cd vscode-copilot-otel-usage

npm test     # 4 suites, 87 assertions, no VS Code required
npm run check  # node --check every .js file
```

| Suite | Covers |
|---|---|
| `test/parser.test.js` | all three record shapes, edge cases, id stability |
| `test/smoke.test.js` | provider → event bus → tracker, re-drain, append, truncation |
| `test/activate.test.js` | real `activate()` against a fake `vscode` module: command registration, status bar, diagnose |
| `test/otel.test.js` | twin records, shared spans, reload idempotency, date filter, exclude list, rescan |

`test/otel.test.js` builds its own synthetic export file in a temp directory, so
no real usage data is ever involved.

To debug the extension itself, open the folder in VS Code and press <kbd>F5</kbd>
for an Extension Development Host, configure both `otel` settings there and chat
normally.

Zero runtime dependencies: Node built-ins and the `vscode` API only.

## Known limitations

- **It counts, it does not bill.** The numbers are the `usage` the provider
  returned. If a gateway does not return `usage` in a streaming response, no
  local tool can conjure it — `Copilot Token Usage: Diagnose data source` will say
  "file present, 0 records with usage" rather than pretend the answer is zero.
- **No GitHub subscription quota.** Premium requests are a different thing; see
  category ① above.
- **The JSONL only grows.** The extension reads, never deletes. Rotate or trim it
  yourself; if the file is truncated, the reader restarts from 0 and
  de-duplication keeps the count honest.
- **Cost is an estimate.** Cache discounts, tiered pricing and included
  subscription volume are not modelled, and the `cost` format does not follow
  `statusBarScope` (pricing matches by model name, so restricting the scope would
  make the estimate meaningless).
- **Reconciling against a provider usage page always leaves a residual.** The
  export file only starts at the moment you enabled OTel, while the provider's
  total covers your whole history; the provider column may also fold cache hits
  in differently. Compare **one day, one route**: set `statusBarScope` to
  `gateway` and look at today.

## Contributing

Issues and PRs are welcome. The most useful things right now:

- another language — drop in `l10n/bundle.l10n.<locale>.json` and
  `test/l10n.test.js` will check it for missing keys and broken placeholders
  (see [l10n/README.md](l10n/README.md))
- a provider for metric envelopes / other OTel exporters
- reports of the export shape from other Copilot Chat versions — if a field name
  changes, `test/parser.test.js` is where to pin it down

## License

MIT — see [LICENSE](LICENSE).
