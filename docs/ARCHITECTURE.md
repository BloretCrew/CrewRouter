# CrewRouter Architecture

> Crant AI Studio — Multi-Model LLM API Gateway & Platform

## Overview

CrewRouter is an Express.js-based API gateway that provides a unified OpenAI-compatible API to access multiple upstream AI providers (OpenAI, Anthropic, DeepSeek, etc.). It includes user management, billing, rate limiting, team-based model access control, and a "Fusion" multi-model consensus system.

**Tech Stack:**
- **Runtime**: Node.js (>=20)
- **Framework**: Express.js 4
- **Database**: PostgreSQL (via `pg` driver)
- **Frontend**: Vanilla HTML/CSS/JavaScript
- **Port**: 20003 (configurable in `config.json`)

---

## Directory Structure

```
CrewRouter/
├── config.json                 # Central configuration (port, DB, OAuth, providers)
├── package.json                # Dependencies and scripts
├── server/                     # Backend
│   ├── index.js                # Entry point, migrations, middleware, route mounting
│   ├── models/
│   │   └── database.js         # PostgreSQL connection pool
│   ├── middleware/
│   │   └── auth.js             # requireAuth, requireAdmin middleware
│   ├── routes/                 # 38 route modules; see routes/mounts.js for the full mount table
│   │   ├── api.js              # Gateway entry: router wiring + middleware, exports the legacy surface
│   │   ├── gateway/            # Gateway implementation split by domain (see below)
│   │   │   ├── handler-responses.js # Responses conversion, fallback and gateway orchestration
│   │   │   └── native-responses.js  # Native Responses streaming passthrough, usage billing and signatures
│   │   ├── admin.js            # Admin entry: middleware + sub-router mounts; implementation in admin/*
│   │   ├── admin/              # Admin routes split by domain (users, models, providers, stats, …)
│   │   ├── admin-policies.js   # Policy admin entry: middleware and ordered sub-router mounts
│   │   ├── admin-policies/     # Policy admin routes split by domain with shared authorization/helpers
│   │   ├── user.js             # User entry: middleware + sub-router mounts; implementation in user/*
│   │   ├── user/library.js     # User model-library entry: ordered domain module mounts
│   │   ├── user/library/       # Model listing, taxonomy, ordering, preferences and shared access helpers
│   │   ├── user/providers.js   # User provider entry: ordered domain module mounts
│   │   ├── user/providers/    # Quota, current model, provider management and model sync
│   │   ├── sessions-view.js    # Session routes and summary generation
│   │   ├── sessions-view-data.js # Session parsing, pagination and display helpers
│   │   ├── sessions-view-records.js # Session detail record mapping
│   │   ├── sessions-view/      # Session list, search, details and summary route modules
│   │   ├── user/               # User routes split by domain (keys, usage, balance, library, …)
│   │   ├── teams.js            # Team management
│   │   ├── setup.js            # OOBE first-run wizard
│   │   ├── playground.js       # Interactive chat playground
│   │   ├── conversations.js    # Chat history CRUD
│   │   ├── feishu.js           # Feishu/Lark OAuth
│   │   ├── oauth.js            # Built-in OAuth 2.0 authorization server
│   │   ├── oauth-github.js     # Legacy GitHub OAuth (disabled, 410)
│   │   ├── github-auth.js      # Team federated OAuth/OIDC login (alongside claude/google/apple/x/openai/linuxdo/discord/microsoft-auth.js)
│   │   ├── two-factor.js       # TOTP 2FA
│   │   ├── passkey.js          # WebAuthn/FIDO2
│   │   └── balance-alert.js    # Balance alert settings
│   ├── db/
│   │   └── migrations/         # Startup migrations split by domain; index.js holds STARTUP_MIGRATIONS order
│   ├── providers/              # Provider adapter pattern
│   │   ├── base.js             # Abstract adapter
│   │   ├── openai.js           # OpenAI adapter
│   │   ├── anthropic.js        # Anthropic adapter
│   │   ├── gemini.js           # Gemini generateContent adapter
│   │   ├── index.js            # Adapter factory/registry
│   │   └── transforms/         # Format conversion (OpenAI ↔ Anthropic, Gemini via IR)
│   ├── fusion/                 # Multi-model consensus engine
│   │   ├── index.js            # Pipeline orchestrator
│   │   ├── panel-runner.js     # Parallel model execution
│   │   ├── judge-analyzer.js   # Output analysis
│   │   └── synthesizer.js      # Final response generation
│   ├── utils/
│   │   ├── masking/           # 隐私脱敏引擎（规则、占位符、流式还原、配置、网关接入）
│   │   ├── billing.js          # Cost calculation with multipliers
│   │   ├── balance.js          # Transactional balance deduction
│   │   ├── token-normalize.js  # Normalize token formats (OpenAI/Anthropic/Gemini)
│   │   ├── api-signature.js    # Template-based response signature injection
│   │   ├── quota-data.js       # Buffered hourly usage aggregation
│   │   ├── sandbox.js          # Safe JS execution (vm module)
│   │   ├── url-validator.js    # SSRF protection
│   │   ├── error-mapper.js     # Error format conversion
│   │   ├── email.js            # SMTP email via Feishu
│   │   ├── balance-alert.js    # Alert notifications
│   │   └── PassKey.js          # WebAuthn implementation
│   ├── key-refresher.js        # Dynamic API key refresh via sandboxed scripts
│   ├── proxy-pool.js           # HTTP/SOCKS5 proxy pool with 429 cooldown
│   ├── provider-lookup.js      # Provider auto-discovery from models.dev
│   ├── store/
│   │   ├── store.js            # Plugin store API facade
│   │   ├── catalog.js          # Plugin catalog listing and related-plugin queries
│   │   ├── install-targets.js  # Recently logged-in instance lookup
│   │   ├── package-info.js     # Verified package download and manifest cache
│   │   ├── submissions.js      # Plugin create, update and review workflows
│   │   └── ratings.js          # Store ratings and replies
│   └── scripts/
│       └── init-db.js          # Database initialization
├── public/                     # Static frontend
│   ├── pages/                  # HTML pages (8 total)
│   ├── js/                     # Client-side JavaScript
│   │   ├── admin-policies.js   # Policy admin controller bootstrap
│   │   ├── admin-policies-*.js # Policy admin domains (data, editor, members, exceptions, notify)
│   │   ├── playground.js       # Playground controller bootstrap
│   │   ├── playground-*.js     # Playground session, chat, rendering, markdown, history domains
│   │   ├── admin/              # Admin console domains
│   │   │   ├── providers-00-sticky.js
│   │   │   ├── providers-01-form-keys.js
│   │   │   ├── providers-02-batch.js
│   │   │   ├── providers-02-batch-1.js
│   │   │   ├── providers-02-batch-2.js
│   │   │   ├── providers-02-batch-3.js
│   │   │   ├── providers-03-proxy.js
│   │   │   ├── providers-04-quota-import.js
│   │   │   ├── providers-04-quota-import-1.js
│   │   │   ├── providers-04-quota-import-2.js
│   │   │   ├── providers-04-quota-import-3.js
│   │   │   ├── providers-04-quota-import-4.js
│   │   │   ├── providers-04-quota-import-5.js
│   │   │   ├── models-00-list.js
│   │   │   ├── models-01-editor.js
│   │   │   ├── models-02-batch.js
│   │   │   ├── models-03-sticky-series.js
│   │   │   ├── stats-00-multidimension.js
│   │   │   ├── stats-01-overview.js
│   │   │   ├── stats-02-message-latency.js
│   │   │   ├── stats-03-chart-engine.js
│   │   │   ├── stats-04-chart-tables.js
│   │   │   ├── teams-00-list.js
│   │   │   ├── teams-01-members.js
│   │   │   ├── teams-02-models.js
│   │   │   ├── logs-00-error-logs.js
│   │   │   ├── logs-01-usage-logs.js
│   │   │   ├── logs-02-audit.js
│   │   │   └── logs-03-custom-prompts.js
│   │   └── app/                # User console domains
│   │       ├── api-keys-00-oauth-cards.js
│   │       ├── api-keys-01-tags.js
│   │       ├── api-keys-02-sort-model-picker.js
│   │       ├── api-keys-02-sort-model-picker-1.js
│   │       ├── api-keys-02-sort-model-picker-2.js
│   │       ├── api-keys-02-sort-model-picker-3.js
│   │       ├── api-keys-02-sort-model-picker-4.js
│   │       ├── api-keys-02-sort-model-picker-5.js
│   │       ├── api-keys-03-options-permissions.js
│   │       ├── api-keys-04-members.js
│   │       ├── model-library-00-core.js
│   │       ├── model-library-01-filters.js
│   │       ├── model-library-02-order.js
│   │       ├── model-library-03-quota.js
│   │       ├── model-library-04-render.js
│   │       ├── model-library-04-render-1.js
│   │       ├── model-library-04-render-2.js
│   │       ├── model-library-04-render-3.js
│   │       ├── model-library-05-provider-key-picker.js
│   │       ├── model-library-06-key-binding.js
│   │       ├── model-library-07-sticky-selection.js
│   │       ├── api-keys-05-inline-rename.js
│   │       ├── stats-00-project-work.js
│   │       ├── stats-01-overview.js
│   │       ├── stats-02-trends-leaderboard.js
│   │       ├── stats-03-chart-engine.js
│   │       └── stats-04-charts-tables.js
│   └── css/                    # Stylesheets
├── docs/                       # Documentation
├── log/                        # Runtime logs
└── scripts/                    # Utility scripts
```

---

## Core Architecture

### Request Flow

```
Client Request
    │
    ▼
┌─────────────────┐
│  Express Server  │ (server/index.js)
│  Port 20003      │
└────────┬────────┘
         │
    ┌────┴────┐
    │         │
    ▼         ▼
┌────────┐ ┌────────┐
│ Static │ │  API   │
│ Files  │ │ Routes │
└────────┘ └────┬───┘
                │
    ┌───────────┼───────────┐
    │           │           │
    ▼           ▼           ▼
┌───────┐  ┌───────┐  ┌───────────┐
│ Auth  │  │ Admin │  │  /v1/chat │
│Routes │  │Routes │  │/completions│
└───────┘  └───────┘  └─────┬─────┘
                             │
                    ┌────────┴────────┐
                    │   API Key       │
                    │   Validation    │
                    └────────┬────────┘
                             │
                    ┌────────┴────────┐
                    │   Model         │
                    │   Resolution    │
                    └────────┬────────┘
                             │
                ┌────────────┼────────────┐
                │            │            │
                ▼            ▼            ▼
          ┌──────────┐ ┌──────────┐ ┌──────────┐
          │  OpenAI  │ │Anthropic │ │  Other   │
          │ Provider │ │ Provider │ │ Providers│
          └──────────┘ └──────────┘ └──────────┘
```

### Database Schema

Key tables (auto-migrated at startup; the ordered migration list lives in
`server/db/migrations/index.js`, implementations in `server/db/migrations/*.js`):

| Table | Purpose |
|-------|---------|
| `users` | User accounts, balance, OAuth bindings, 2FA, passkeys |
| `models` | AI model registry with pricing and provider mapping |
| `providers` | Provider configurations (primary URL/format, extra endpoints, keys, proxy) |
| `api_keys` | User API keys with per-key model binding (`current_model_id` = queue head) |
| `api_key_models` | Ordered model queue per key (`sort_order`); failover top-to-bottom on retryable upstream errors |
| `api_key_harness_models` | Optional single-model override per coding harness (`claude_code`, `codex`, …); missing row → default queue |
| `teams` / `user_teams` / `team_models` | Team-based model access control |
| `user_groups` / `user_group_rules` | Quota rules by user group |
| `usage_records` | Per-request usage tracking |
| `quota_data` | Hourly aggregated usage statistics |
| `conversations` / `conversation_messages` | Playground chat history |
| `fusion_configs` / `fusion_usage_records` | Multi-model consensus system |
| `redemption_codes` / `user_code_balances` | Billing/redemption codes |

---

## Authentication

Three authentication mechanisms:

1. **Session-based** (primary for web UI): Express-session stored in PostgreSQL via `connect-pg-simple`. 30-day cookie TTL.

2. **API Key** (for programmatic access): Validated in `api.js` (`gateway/auth.js:validateApiKey()`). Supports:
   - `X-API-Key` header
   - `Authorization: Bearer` header
   - 60-second in-memory cache

   Query-parameter keys (`?api_key=`) are **not** supported.

3. **OAuth access token** (`crh_...`): Validated by `server/middleware/oauth-bearer.js`
   (gateway, client-events, MCP) and `server/middleware/request-auth.js` (account-scoped
   console/connector/shortcut routes mapped by `server/utils/oauth-scopes.js`).
   Never falls back to a browser session.

4. **OAuth login providers**: Feishu/Lark (`server/routes/feishu.js`), PassPort
   (`server/routes/passport-auth.js`), Team federated OAuth/OIDC providers
   (`github`, `claude`, `google`, `apple`, `x`, `openai`, `linuxdo`, `discord`, `microsoft`),
   and the built-in OAuth 2.0 authorization service (`server/routes/oauth.js`,
   with GitHub Actions OIDC in `server/routes/github-actions-oidc.js`).

Additional security: TOTP 2FA (`speakeasy`), WebAuthn/PassKeys (`@simplewebauthn/server`), bcrypt password hashing.

---

## Provider Adapter System

Located in `server/providers/`:

```
BaseAdapter (abstract)
    ├── getApiFormat()     → 'openai' | 'anthropic' | 'responses' | 'gemini'
    ├── transformRequest() → format-specific request
    ├── transformResponse()→ format-specific response
    ├── buildUrl()         → provider endpoint URL
    ├── buildHeaders()     → auth headers
    └── validateUrl()      → SSRF protection

OpenAIAdapter    → OpenAI Chat Completions format
AnthropicAdapter → Anthropic Messages format (with thinking support)
GeminiAdapter    → Gemini generateContent / streamGenerateContent format

Transforms:
    openai-to-anthropic.js
    anthropic-to-openai.js
    protocol bridge (server/protocol/*) covers Gemini generateContent and Interactions
```

---

## Gateway Model Resolution

`server/utils/resolved-model-access.js` resolves all configured model inputs in
one PostgreSQL statement per authorization preflight. Each input selects an
enabled exact ID, then the first enabled alias by model ID, then an upstream
name where supported. Provider and team checks apply to the selected local row,
never to an alternative match. Catalog-only lookups share this precedence and
resolve in one statement without applying provider or team authorization.
Playground uses the catalog resolver for IDs and aliases, not upstream names.
Request-name bindings only accept ID or alias matches. Execution resolves and
authorizes the selected model again in a separate statement rather than reusing
the preflight result. Partial indexes support enabled alias and upstream lookups
in model-ID order.
Usage-log lookups keep disabled models eligible for historical display. They
prefer a matching local ID, then the first local ID matching both provider
and upstream name, and finally fall back to the local ID alone.
The shared authorization refresh reads key lifecycle, signature policy, queue,
Harness and request-name bindings in one PostgreSQL snapshot, then authorizes
the configured model inputs as one batch.

## Gateway Streaming

`server/protocol/sse.js` shares incremental line scanning between the full SSE
frame parser and legacy upstream adapters that consume individual `data:` lines.
Both accept LF, CRLF and CR across chunk boundaries. The byte reader also
preserves split UTF-8 sequences and passes EOF fragments to the same handler as
complete lines. Protocol adapters still own completion checks and downstream
backpressure.

Model identity and quota telemetry use the same frame parser with separate
size caps. They discard oversized frames through the next blank line, without
dropping or rewriting bytes delivered to the downstream consumer.
For quota-wrapped gateway responses, model identity registers with the same
observer so each frame is decoded and its JSON parsed only once for telemetry.
Each observer retains its own frame limit and cancellation behavior.
The response adapter owns lazy body consumption and stream locks; quota
persistence only receives completion, error and cancellation notifications.

User and admin latency reports share concurrent reads only for the same
database, caller scope and normalized filters, including the requested window
length. Each report reads totals, breakdowns, and rate-limit observations in
one PostgreSQL statement so concurrent writes cannot split their snapshots.
Each metric computes p50, p75, p95 and p99 in one ordered aggregate.
Model and provider breakdowns rank IDs before resolving catalog names for
the top 50; equal request counts sort by ID.
Successful results are cached for 60 seconds; failed reads can be retried
immediately.

Usage-log pagination orders by creation time and then record ID. The global
and per-user indexes include both fields so tied timestamps do not require a
separate sort before pagination.
The total and page are read in the same SQL statement, including when the page
is empty; the total and page branches can still use separate query plans.
These indexes are built concurrently outside the schema transaction. An
interrupted build is repaired before the legacy indexes are removed.

## Gateway Rate Limits

`server/routes/gateway/rate-limit.js` applies the strictest positive model, user,
or policy limit independently for RPM and TPM. Chat Completions, Messages,
Responses, Gemini generation, and Interactions share in-process counters by user
and resolved upstream model. Each metric keeps its own one-minute window and is
only counted when enabled. Token estimates remain protocol-specific and are
computed at most once per request, only after the RPM check passes and if TPM is
active. A local `429` uses the incoming protocol's error shape and stops model
fallback.

## Provider Multi-Endpoint Fallback

The gateway, Playground and Fusion read the configured provider and its
enabled group peers in one PostgreSQL statement. A missing or disabled provider
does not fall back to peers. Fusion rechecks its selected synthesis provider
before sending, without selecting from the group again.

A provider row keeps `base_url` + `format` as its **primary endpoint**. The
optional `endpoints` JSONB column holds additional endpoints
(`[{ url, format, enabled, label }]`); an empty array means single-endpoint
behaviour, unchanged from before.

- `server/utils/provider-endpoints.js` normalises entries (openai / anthropic /
  responses / gemini), dedupes by `url+format`, and orders candidates
  native-format-first (chat → openai, messages → anthropic, responses →
  responses, Gemini/Interactions → gemini). Gemini entries are valid upstreams
  (generateContent / streamGenerateContent).
- `runWithEndpointFallback` in `server/routes/gateway/key-fallback.js` wraps
  `runWithProviderKeyFallback`: endpoints are the outer loop, API keys the
  inner loop, so all endpoints share the provider's key list.
- Fallback triggers on pre-send connection errors and on HTTP 408/429/5xx
  **before** `res.headersSent`. Streaming Responses paths defer SSE header
  setup until the upstream stream is established.
- Requests carrying `safeguards` only use endpoints whose format is
  `anthropic`.
- Single-endpoint providers keep the legacy semantics: HTTP status errors are
  forwarded to the client without retrying.
- Model-list fetch and connectivity ping iterate every enabled endpoint
  (model lists are unioned so stale-model cleanup cannot delete
  endpoint-only models). Quota queries, key-refresh scripts and quota
  identity still read only the primary endpoint.

---

## Key Services

### Billing (`server/utils/billing.js`)
Cost calculation with multipliers:
```
cost = model_multiplier × (inputCost + outputCost × completion_multiplier)
```
Cache hit discount: 10% off cached tokens.

### Balance (`server/utils/billing.js`)
Transactional deduction with `FOR UPDATE` row locking:
- Priority: regular balance → refundable code balances (by fee_rate descending)
- Pre-consume/settle pattern for request-level billing

Gateway and Playground points admission use team quota only when the regular
balance is non-positive. Positive balance skips quota reads at admission, not
at settlement: the billing transaction still checks the locked account's
current team quota before deciding whether and how much to debit.

### Token Normalization (`server/utils/token-normalize.js`)
Normalizes usage from OpenAI, Anthropic, and Gemini formats into:
```javascript
{ promptTokens, completionTokens, cachedTokens }
```

### API Signature (`server/utils/api-signature.js`)
Template-based **response footer** injection (optional product feature).

**Configuration model:**
- User defaults: `users.api_signature_enabled` (default `false`) + `api_signature_template` (default empty).
- Key overrides: `api_keys.signature_enabled` is tri-state (`NULL` inherits the user, `true`/`false` forces), `api_keys.signature_template` overrides when non-empty. The user's switch is a master gate: a Key cannot force signatures on while the user switch is off.
- `resolveSignatureConfig()` is the only inheritance implementation; the resolved config is stored on `req.apiUser.signature` on every request.
- **Empty template means no signature.** There is no fallback to the default template; the default template exists only for the settings UI.

**Delivery:**
1. **HTTP headers** (non-stream): `X-CrewRouter-Signature`, or `X-CrewRouter-Signature-B64` when the text is not header-safe; exposed via `Access-Control-Expose-Headers`.
2. **Content footer**: appended only to existing text in OpenAI messages, Anthropic text blocks, Responses `output_text`, or IR text blocks.

`X-CrewRouter-Signature-Mode` request header selects `header`, `content`, or `both` (default). Streaming responses cannot set late headers, so `header` mode produces no signature there; `content`/`both` append to the stream. Structured output (`json_object` / `json_schema` / Gemini `responseMimeType=application/json`), tool-only responses, and empty bodies are always skipped, and content injection never creates a missing message or text block.

All gateway paths use `finalizeJsonSignature()` / `finalizeStreamSignature()`: Chat Completions (OpenAI and Anthropic upstreams), native Anthropic, Responses (native, converted, and streaming), Gemini/Bridge, and Fusion. Display responses are separated from clean model-output snapshots, so `usage_records.response`, billing estimates, and output-policy scans never include the footer. Native streaming adapters use `signature-stream-relay.js` to insert the footer before text/message completion events without inventing a new text block.

Supported placeholders include:
`{model}`, `{tokens}`, `{cache_hit}`, `{cached_tokens}`, `{provider}`, `{cost}`, `{username}`, `{key_name}`, `{balance}`, `{quota_info}`, `{team_name}`, `{today_requests}`, `{today_tokens}`. `{group_name}` remains a legacy alias of `{team_name}`.

### Quota Data (`server/utils/quota-data.js`)
In-memory buffered aggregation, flushed to `quota_data` table every 60 seconds.

### Sandbox (`server/utils/sandbox.js`)
Safe JavaScript execution using Node.js `vm` module. Used for:
- Provider key refresh scripts
- Quota extractors

### Key Refresher (`server/key-refresher.js`)
Dynamic API key refresh for providers with `key_mode: 'script'`:
- Executes sandboxed scripts to fetch new keys
- Caches with TTL
- Auto-refreshes on expiry

### Proxy Pool (`server/proxy-pool.js`)
HTTP/SOCKS5 proxy pool per provider:
- Smart selection excludes recently 429'd proxies (60s cooldown)
- Automatic retry on rate limit

---

## Fusion System (Multi-Model Consensus)

Three-stage pipeline in `server/fusion/`:

```
┌─────────────┐
│   Panel     │  Run N models in parallel
│   Runner    │  on same prompt
└──────┬──────┘
       │
       ▼
┌─────────────┐
│   Judge     │  Analyze outputs for
│   Analyzer  │  consensus/contradictions
└──────┬──────┘
       │
       ▼
┌─────────────┐
│ Synthesizer │  Generate final response
│             │  based on judge analysis
└─────────────┘
```

- Supports both OpenAI and Anthropic streaming formats
- Configurable per API key or via named presets (`fusion_configs` table)

---

## Frontend Architecture

Pure vanilla HTML/CSS/JavaScript (no framework):

| Page | Purpose |
|------|---------|
| `/` | Login (username/password + OAuth) |
| `/console` | User dashboard: models, API keys, usage, balance |
| `/admin` | Admin panel: user/model/provider/team management |
| `/playground` | Interactive AI chat playground |
| `/setup` | OOBE first-run wizard |
| `/purchase` | Store/products page |
| `/feishu-bind` | Feishu account binding |

---

## API Endpoints

### Core Proxy
- `POST /v1/chat/completions` — OpenAI-compatible chat completions
- `POST /v1/messages` — Anthropic-compatible Messages API
- `POST /v1/responses` — OpenAI Responses API (with conversion when upstream is chat/messages)
- `GET /v1/models` — Virtual model list for the current API key (see “Intentional Deviations”)
- `POST /v1beta/models/{model}:generateContent` — Gemini generateContent (also `/v1`)
- `POST /v1beta/models/{model}:streamGenerateContent` — Gemini streaming (`?alt=sse`, default JSON array)
- `POST /v1beta/models/{model}:countTokens` — Gemini token count (native forward or local estimate)
- `GET /v1beta/models` — Gemini model list (also `/v1/models/*` for per-model reads)
- `POST /v1beta/interactions` and `GET/DELETE /v1beta/interactions/{id}` — Gemini Interactions API
- `POST /api/chat/completions` (and `/api/messages`, `/api/responses`) — Same handlers under `/api`

### Auth
- `POST /auth/login` — Username/password login
- `POST /auth/login/2fa` — TOTP 2FA verification
- `GET /auth/logout` — Session destroy
- `GET /auth/me` — Current user info

### User
- `GET/POST/PUT/DELETE /api/user/keys` — API key CRUD
- `GET /api/user/models` — Available models
- `GET /api/user/usage` — Usage statistics
- `GET /api/user/balance` — Balance info

### Admin
- `GET/PUT /api/admin/users` — User management
- `GET/POST/PUT/DELETE /api/admin/models` — Model CRUD
- `GET/POST/PUT/DELETE /api/admin/providers` — Provider CRUD
- `GET /api/admin/stats` — System statistics

### Playground
- `POST /api/playground/chat` — Direct model testing
- `GET/POST/DELETE /api/conversations` — Chat history

---

## External Integrations

| Service | Purpose |
|---------|---------|
| Feishu/Lark | OAuth login, enterprise tenant isolation |
| Federated OAuth/OIDC | Team login & account binding (GitHub, Claude, Google, Apple, X, ChatGPT, LinuxDo, Discord, Microsoft) |
| models.dev | Provider auto-discovery index |
| img.bloret.net | Image hosting for avatars |
| SMTP (Feishu) | Email notifications |

---

## Key Architectural Patterns

1. **Auto-migration at startup**: ~30 migration functions create/alter tables on boot — no separate migration tooling needed.

2. **Unified OpenAI-compatible API**: Upstream providers are proxied through `/v1/chat/completions`, `/v1/messages`, and `/v1/responses` with format conversion where needed.

3. **Per-key model routing** (intentional product design): Each API key has a `current_model_id` (plus optional ordered queue in `api_key_models`). The gateway **ignores** the request body's `model` field and routes to the model bound on that key (except special names like `fusion`). Clients still may send `model` for SDK compatibility; it does not select the upstream model.

   **Per-harness override** (optional): Table `api_key_harness_models` stores a single model per coding harness (`claude_code`, `codex`, `grok`, `opencode`, `qwen_code`, `hermes`, `openclaw`, `deepseek_harness`). On each request the gateway first detects the client via `request-source.js` (headers / prompt fingerprint / UA). If the source is a known harness and that key has an override row, routing uses **only** that model; otherwise it falls back to the key’s default queue. `unknown` always uses the default binding.

4. **Team-based model access**: Users belong to Teams; Teams have model lists; users can only access their Teams' models.

5. **Dual balance system**: Regular balance + refundable code balances with priority-based deduction.

6. **Buffered usage recording**: In-memory aggregation flushed every 60 seconds for performance.

7. **SSE streaming with backpressure**: Full backpressure handling with drain events, client disconnect detection, and proxy retry on 429.

8. **Dynamic key refresh**: Providers can use sandboxed JavaScript scripts to refresh API keys periodically.

---

## SDK and Contract

The repository ships a Node/TypeScript client SDK under `sdk/typescript` and
generates a language-neutral operation catalog:

- `server/routes/mounts.js` — declarative mount table (also used by the contract
  generator and route coverage tests).
- `server/constants/route-access.js` — session-only, public and gateway route
  classification, dependency-free.
- `sdk/codegen/generate.mjs` — parses Express routers with acorn, joins them with
  `public/js/api-key-permissions.json`, and writes `sdk/contract/operations.json`,
  `sdk/contract/openapi.json`, the TypeScript operation catalog and
  `docs/api/reference.md`.
- `npm run sdk:generate` / `npm run sdk:check` — regenerate or verify the
  committed artifacts.

Gateway methods (`chat.completions`, `messages`, `responses`) are hand-written
for streaming. Management operations are generated and callable through
`client.call(operationId, options)`; core resources have typed convenience
wrappers. Session-only routes appear in the catalog as excluded and cannot be
called with an API key.

Three SDKs read the same fixtures in `sdk/contract/conformance/cases.json`
(request construction, auth headers, query serialization, error normalization,
SSE parsing and retry policy); run them with `npm run sdk:conformance`.

The embedded server SDK (`crewrouter/embedded`) is available as a preview: it
mounts the app in-process with `createCrewRouter` and supports `config` /
`configPath`, an external pg Pool, session modes (`false`, `memory`, `pg`, or a
store), feature presets, console/static toggling, `migrate`, `backgroundTasks`,
`plugins`, `store` and `handleSignals`. Sub-path mounting and multiple instances
per process remain unsupported. See `docs/sdk/embedded-server.md`.

---

## Intentional Deviations from Upstream “Standard” APIs

These behaviors look non-standard vs pure OpenAI/Anthropic docs but are **deliberate product design**, not bugs. Do not “fix” them without a product decision.

| Behavior | What clients see | Why |
|----------|------------------|-----|
| **Body `model` ignored** | Routing uses API key’s `current_model_id` / queue, or per-harness override when the client is recognized | Per-key lock-in; avoids users bypassing billing/ACL by inventing model IDs in the request |
| **`GET /v1/models` virtual list** | Returns the key’s display/custom model name + optional `fusion`, not full admin catalog | Public surface stays simple; real catalog is in console (`/api/user/models` / admin) |
| **Optional response signature** | Dual-channel: response headers + optional content footer; smart-skip for tools/JSON; uniform across all gateway protocols | Branding / usage footer without breaking structured/tool outputs; see API Signature section |
| **Messages top-level passthrough** | `/v1/messages` forwards every client top-level field to native Anthropic upstreams, overriding only `model`/`stream`/`response_format`; when `safeguards` (or the `dangerous-tool-use-2026-09-03` beta) is present and the selected upstream is not native Anthropic, the gateway returns `400 invalid_request_error` naming `safeguards` | Claude Code auto mode's server-side safety check needs byte-level passthrough; a named 400 makes the client retry without the field and classify locally, while silent stripping would latch “no result” and deny tool calls |

Error shapes and cross-format conversion (tools, images, streaming `finish_reason`, etc.) should still track OpenAI/Anthropic conventions where possible; the rows above are the exceptions.
