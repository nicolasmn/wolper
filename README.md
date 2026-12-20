<h1 align="center">WoLper</h1>
<p align="center"><strong>One endpoint. Smarter routing for local AI.</strong></p>

Point your clients at WoLper to use **Ollama and OpenAI-compatible servers** together. WoLper discovers models, checks which machines have them loaded and routes requests based on capabilities and current load. If the only suitable machine is asleep, WoLper can [wake it on demand](#waking-a-sleeping-host). The live dashboard shows where each request went and why.

## Why WoLper?

In Bavarian folklore, the [Wolpertinger](https://www.iamexpat.de/lifestyle/lifestyle-news/german-folklore-wolpertinger) is a woodland creature assembled from spare parts. It seemed a fitting namesake for a router that brings different inference servers together on a Raspberry Pi.

The **WoL** in WoLper stands for **Wake-on-LAN**. When only a sleeping machine can handle a request, WoLper sends it a [magic packet](src/network.ts) containing six bytes of `FF` followed by the machine’s MAC address sixteen times.

Apparently, even in networking, the trick to waking someone up is to keep saying their name.

## Quick start

Use Node.js 22 or 24 and npm. From the repository root:

```sh
npm ci
npm run build
npm start
```

Open the dashboard at <http://localhost:8000/>. To use specific Ollama nodes, set `OLLAMA_NODES` to a comma-separated list such as `localhost:11434,10.0.0.12:11434`. For [Unsloth Studio or other OpenAI-compatible servers](#unsloth-studio-and-other-openai-compatible-nodes), set `OPENAI_NODES`. The [example environment](.env.example) covers discovery, memory, timeouts, persistence and cloud credentials.

## Send a request

Point an OpenAI-compatible client at `http://localhost:8000/v1`. For SDK setup examples, see [Ollama’s compatibility guide](https://docs.ollama.com/api/openai-compatibility).

```sh
curl http://localhost:8000/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"Hello"}]}'
```

Choose a model by name from either [model list](#endpoint-compatibility), or use `auto`, `auto-fast`, `auto-think`, or `auto-local`. Use `auto-local` to exclude cloud hosts when cloud routing is configured. Unknown chat model names return 404 by default.

## Endpoint compatibility

Point Ollama clients at the router's root URL and OpenAI clients at `/v1`. WoLper forwards inference requests to the same path on Ollama nodes. For [Unsloth Studio and other `OPENAI_NODES`](#unsloth-studio-and-other-openai-compatible-nodes), WoLper uses only `GET /v1/models` for discovery and `POST /v1/chat/completions` for inference. The selected server and model must support the requested features.

| Task | Ollama client | OpenAI client | How WoLper handles it |
| --- | --- | --- | --- |
| List models | `GET /api/tags` | `GET /v1/models` | Both return the combined catalog, including virtual aliases and known models on sleeping hosts. |
| Chat | `POST /api/chat` | `POST /v1/chat/completions` | Either node type. WoLper translates Ollama messages and replies for `OPENAI_NODES`. Advertise only supported features such as `vision`, `tools`, `thinking`, `audio` and `audio-output`. |
| Generate text | `POST /api/generate` | `POST /v1/completions` | `/api/generate` can use either node type for ordinary prompts and translates `system` and `prompt` to chat messages for `OPENAI_NODES`. `/v1/completions` requires an Ollama node. |
| Embeddings | `POST /api/embed` or `POST /api/embeddings` | `POST /v1/embeddings` | Ollama only. WoLper selects an embedding model, checks node capacity and can wake an eligible local node. |
| Responses | — | `POST /v1/responses`, `POST /v1/responses/compact` | Ollama only. Use stateless requests. WoLper rejects `previous_response_id` and `conversation` with HTTP 400. Compaction requires a local Ollama server that supports it. |
| Audio | — | `POST /v1/audio/speech`, `POST /v1/audio/transcriptions`, `POST /v1/audio/translations` | Ollama only. Send JSON for speech and multipart uploads up to 512 MiB for transcription and translation. WoLper selects models advertising `speech` for synthesis and `audio` for input. |
| Model details | `POST /api/show` | `GET /v1/models/{model}` | `GET /v1/models/{model}` returns the matching public catalog entry, including namespace and tagless model resolution. `/api/show` returns verbose details from a reachable Ollama node when available, otherwise a summary from the combined catalog. |
| Running models | `GET /api/ps` | — | WoLper combines live Ollama results with models marked `loaded: true` by reachable OpenAI-compatible servers. |
| Server version | `GET /api/version` | — | Returns the first successful Ollama version or `0.0.0` if unavailable. |
| Manage models | `POST /api/pull`, `POST /api/push`, `POST /api/create`, `POST /api/copy`, `DELETE /api/delete` | — | WoLper forwards each request to the first reachable Ollama node. Successful local pull, create, copy and delete operations refresh that node's catalog before the response completes. |
| Blobs | `HEAD /api/blobs/:digest` or `POST /api/blobs/:digest` | — | Uses the first reachable Ollama node. |

Other `/v1` routes that require Ollama include [Anthropic Messages](https://docs.ollama.com/api/anthropic-compatibility), which uses `POST /v1/messages` and requires `max_tokens`, and [System One](https://docs.ollama.com/api/systemone), which uses `POST /v1/systemone` for typed decisions with a decision model.

**Streaming** follows the client API. [Ollama chat](https://docs.ollama.com/api/chat) and [generation](https://docs.ollama.com/api/generate) stream newline-delimited JSON by default. Chat Completions, Text Completions and Responses use server-sent events with `"stream":true`. Responses compaction returns one JSON response.

For transcription and translation, set the multipart field `stream=true` to receive incremental server-sent events. Use `auto-local` to keep audio requests on local models.

For **Responses**, send `{"type":"web_search"}` in `tools` to request Ollama's built-in search. WoLper passes the tool to the selected Ollama endpoint, which handles search authorization. A supported local server can use search after `ollama signin`. Named models and routing aliases work with the usual eligibility checks. `auto-local` keeps model inference local, and the search tool can still send queries to Ollama's hosted service. A client-defined function named `web_search` follows the usual function-tool requirements. [Ollama web search through a local server](https://docs.ollama.com/integrations/codex#web-search-through-local-ollama)

Both Responses routes accept plain JSON. For `Content-Encoding: zstd`, use [Node.js 22.15 or later in the 22.x series](https://nodejs.org/download/release/v22.15.0/docs/api/zlib.html#zlibcreatezstddecompressoptions) or Node.js 24. Earlier Node.js 22 releases return HTTP 415 for compressed requests. Decoded zstd bodies are limited to 20 MiB.

**Only Ollama nodes** handle raw prompts, custom templates, infill (`suffix`), prior `context` tokens, render-only requests and empty requests to load or unload a model. See the [registered routes](src/app.ts), [pass-through tests](tests/pass-through-routes.test.ts) and [translation tests](tests/openai-nodes.test.ts).

## Unsloth Studio and other OpenAI-compatible nodes

Set `OPENAI_NODES` for trusted servers that provide [model listing](https://developers.openai.com/api/reference/resources/models/methods/list) and [Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create). Use the base URL with or without a trailing `/v1`. When either node list is configured, automatic Ollama discovery defaults to off. Set `AUTO_DISCOVER=true` to scan for additional Ollama hosts. OpenAI-compatible nodes always require explicit configuration.

```dotenv
OLLAMA_NODES=http://localhost:11434
OPENAI_NODES=http://localhost:8888/v1,http://localhost:1234
```

These addresses are resolved on the router. If the router runs on a Pi and Studio runs on a Mac, use the Mac's private address for Studio. For authenticated servers, use a JSON array in the environment file. Set `STUDIO_API_KEY` separately in the router's environment. Replace the example URL and `org/model` with the server address and exact ID returned by Studio's `GET /v1/models`, then restart the router.

```dotenv
OPENAI_NODES='[{"url":"https://studio.example.com/v1","apiKeyEnv":"STUDIO_API_KEY","models":{"studio":"org/model"}}]'
```

- `apiKeyEnv` names the variable holding this server's bearer key. The router uses it for discovery and inference. Keep the router and its admin routes behind access controls. Anyone who can reach inference can use the configured credentials indirectly. Use a protected connection to Studio and review [Studio's LAN settings](https://unsloth.ai/docs/basics/lan). Disable server-side tools unless needed.
- `models` is an allowlist mapping public names to upstream IDs. Omit it to use the IDs directly. A shared public name enables load balancing and failover. Use distinct names to pin models to different machines. The router treats these nodes as local for `auto-local`.
- An exact chat alias such as `studio` takes precedence over `studio:latest` even while the alias is unloaded. Request `studio:latest` explicitly to select that Ollama tag. Ollama-only requests such as raw generation resolve tags independently.
- To declare capabilities, use a mapping like `"studio":{"id":"org/model","capabilities":["vision","tools","thinking","audio","audio-output"],"contextLength":8192}`. List only capabilities the model and server support. An explicit list applies to named requests too. `audio` marks input audio and `audio-output` marks generated audio on chat requests. Use `"capabilities":[]` for text-only chat. With no capability metadata, automatic selection assumes basic chat and named requests can still use unadvertised features when no matching replica is known.
- The router skips non-chat tasks and [models explicitly marked unloaded by Studio](https://github.com/unslothai/unsloth/blob/245ef037383a654fec32e23b317e027d591595a0/studio/backend/routes/inference.py#L41819-L41866). Load the desired model in Studio first.

The examples below run on the router. From another machine, replace `localhost:8000` with the router's address. Check that `studio` appears in both model lists before sending a prompt.

```sh
curl -sS http://localhost:8000/v1/models
curl -sS http://localhost:8000/api/tags

curl -N http://localhost:8000/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"studio","stream":true,"messages":[{"role":"user","content":"Hello"}]}'

curl -N http://localhost:8000/api/chat \
  -H 'Content-Type: application/json' \
  -d '{"model":"studio","messages":[{"role":"user","content":"Hello"}]}'
```

For Ollama clients, WoLper translates images, function calls, JSON formats, thinking settings, log probabilities and common sampling options. Positive `options.num_predict` values become `max_tokens`. Ollama runner settings such as `keep_alive` and `options.num_ctx` cannot change the remote server's runtime. Token counts are included when the server supplies usage.

For [Ollama tool follow-ups](https://docs.ollama.com/capabilities/tool-calling#tool-calling-with-streaming), include the assistant's `thinking`, `content` and `tool_calls` alongside the tool results. The router maps `thinking` to [Studio's `reasoning_content` field](https://github.com/unslothai/unsloth/blob/245ef037383a654fec32e23b317e027d591595a0/studio/backend/routes/inference.py#L30392-L30413) for models that advertise `thinking` or have returned that field. Configure `thinking` on each compatible replica to preserve history when switching servers.

WoLper can retry a failed connection attempt or an explicit HTTP 429 or 503. It checks that each fallback is still available and enabled. A broken connection during generation or a malformed response ends the request without replaying the prompt. A native Ollama stream that ends before `done: true` returns an error line. For [multiple OpenAI choices](https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events), WoLper checks every requested index in both streaming and single responses.

### Waking a sleeping host

Enable Wake-on-LAN on the host. The router can learn its MAC address while it is online and save the last known models with metrics. To wake on first use, add `"mac":"02:00:00:00:00:01"` alongside `url` and `models`, using the actual MAC address. Model listing and health checks send no magic packets.

WoLper tries live replicas first. If a host fell asleep after its last probe and a chat request cannot connect, that same request can trigger one wake and retry after rediscovery. Services on the same MAC share a wake packet. Requests wait for their own model requirements, so text chat can start while a vision model is still loading.

The router waits up to 90 seconds for a waking OpenAI-compatible service to report a usable model. A rejected API key ends rapid polling for that service. A successful wake starts HTTP keep-alive probes during active requests. These probes cannot guarantee that macOS will stay awake. The router does not start Studio, load weights or control OS sleep.

To check the Mac, first verify both examples while it is awake. Let it sleep, confirm that listing models sends no wake packet, then repeat a chat request using its unique alias. Check that the selected service recovers and a long generation runs past the Mac's idle timeout.

## Adaptive routing

For text generation, **`auto-fast` defaults to the lowest supported reasoning level**. It disables thinking when possible or selects the model's lowest named level. Explicit client settings such as `think: true` or `reasoning_effort: "high"` take priority and pass through unchanged on every retry. All virtual generation models prefer candidates that support the requested thinking level. A null reasoning setting leaves the choice to the router.

The following options in **Settings → Routing** start off. You can enable each independently.

- **Adaptive reasoning for auto** applies only to explicit `auto` generation requests without reasoning settings. Install `embeddinggemma-2:270m` on a trusted local node. The router prefers an already loaded `embeddinggemma-2` or `embeddinggemma` model. If the model is cold, the router uses its normal rules immediately and loads one eligible model in the background when capacity allows. It sends only the four fixed effort descriptions during warm-up and checks `/api/ps` before using the model. Warm-up prefers a free request slot and avoids model combinations that previously caused eviction. If a foreground request exceeds the known memory or model limit, classification on that node waits for the next `/api/ps` scan. Generation continues immediately. It never wakes a node or downloads a model.
  - Once warm, the router sends up to 2,048 characters of the latest user text to [Ollama's embedding API](https://docs.ollama.com/api/embed) and chooses the closest description by cosine similarity. If the reference vectors are missing, the router includes the descriptions in that request. It reuses the vectors for the active model and caches up to 128 successful decisions by input hash for one minute. The classifier cache contains no user text or user vectors.
  - The **Decision timeout** (200 ms by default) applies to classification. A tie, timeout or error falls back to the built-in rules. Background loading has its own 10-second timeout, yields to foreground requests and backs off for 30 seconds after failure. Direct `/v1/systemone` requests still use decision models.
- **Adaptive context** counts prompt text, assistant reasoning, tool definitions and tool results. It reserves room for output and a safety margin. Output schemas do not consume the prompt budget. For local text requests to `/api/chat` and `/api/generate`, the router can set `options.num_ctx` in steps starting at 4K. It counts prior `context` token IDs directly and applies the learned size estimate to new text when checking model fit. It preserves an explicit setting and reuses a larger loaded window. The router leaves the window unchanged for remote-backed models and custom generation templates, or when `/api/ps` is unavailable or the loaded window is unknown. For OpenAI-compatible requests it uses context fit in host selection only. Token counts and memory requirements are estimates.
- **Route by predicted duration** combines prompt processing, expected output length, decode speed, load time and node contention into one scoring factor. A client-specified `num_ctx` that changes the loaded window adds an estimated reload cost even when adaptive context is off. With predictive routing off, virtual model requests still collect observations and show predictions, while the existing scoring weights remain in use. The router learns from normal traffic without benchmark requests or embedding calls.

Open a request's **Routing Decision** to inspect the classification, context and expected duration. Prediction error compares the estimate with the successful upstream attempt. Total time also includes routing and retries. The node dashboard reports time to first token (TTFT) only for observed streams. The old per-model `recentLatency` average is no longer saved or returned by `/admin/inventory`.

## Operate the router

- Open **Settings** in the dashboard to change request concurrency, inference timeouts, model fallback and discovery intervals. On mobile, open the menu in the header to choose a settings section. **Save changes** applies the current section immediately. Overrides are stored in `router-settings.json` next to the metrics file. **Restore defaults** followed by **Save changes** returns that section to the startup configuration.
- Under **Dashboard display**, set the requests per page and toggle request previews or offline nodes for this browser. **Installation** shows the configured port, node count and cloud credential status.
- Check readiness with `GET /health`, inspect models and memory with `GET /admin/inventory`, or trigger a scan with `POST /admin/discovery/scan-now`.
- Use the status filters above recent requests to find running, waiting or failed requests. Open a row to inspect the routing decision or switch to **Conversation** to see captured messages, starting at the latest one. Swipe right to close either view on a touchscreen.
- Search **Nodes** by host or model name. On phones, use the bottom navigation to jump between sections.
- To route the next request to a specific model, expand its node and choose **Use next** (the arrow button on desktop). Choose **Cancel** to clear the override. Scripts can set, inspect and clear it with POST, GET and DELETE on `/admin/force-model`. POST accepts a JSON body such as `{"model":"llama3.2"}`.
- If models repeatedly evict one another, inspect the node’s loaded models, memory source and measured footprints in the inventory. Discovery samples can miss loads between probes. Set `OLLAMA_NODE_MEMORY_GB` using the memory Ollama can allocate on that node.
- The request list and WebSocket feed expose summaries. The dashboard fetches message threads separately from `GET /admin/requests/:id` using the cookie issued at `/`. Anyone who can load the dashboard can obtain that cookie.

## Linux systemd service

Register WoLper with `sudo node scripts/service.js register`. New installations use `wolper.service`, read configuration from `/etc/wolper.env` and store metrics in `/var/lib/wolper`. Follow the logs with `journalctl -u wolper -f`.

After pulling changes, run `sudo node scripts/service.js update`. **Upgrading from Ollama Router?** The same command reuses `ollama-router.service`, its service account, `/etc/ollama-router.env` and the existing data directory. Use `journalctl -u ollama-router -f` for that installation.

Run `npm run service -- --help` for lifecycle and removal commands. The `--purge` option also removes installed data, configuration and the service user.

## Development

Use `npm run dev` for watch mode and `npm run check` for the local CI checks. Run `npm run` to list the available scripts.
