# Scrum Master Agent Code Walkthrough

This walkthrough describes the scenario implementation, not the smaller base
OpenAI sample. For configuration and commands, see [`README.md`](README.md);
for flow diagrams, see [`docs/design.md`](docs/design.md).

## 1. Entry point and request authentication

[`src/index.ts`](src/index.ts) first imports [`src/otel.ts`](src/otel.ts),
which loads `.env` and configures the Microsoft OpenTelemetry distro before any
SDK, HTTP or OpenAI module loads. It then installs scenario logging,
prints the startup configuration summary and creates the Express server.
Before listening it validates schedule bounds and required live Jira settings;
invalid configuration exits nonzero rather than serving a misleading healthy
response. The banner itself remains diagnostic and non-fatal.

- `GET /api/health` is public.
- `/api/internal/*` routes run **before** JWT middleware. They check the raw
  `x-internal-token` header against `INTERNAL_TRIGGER_TOKEN`; this is a shared
  secret, not an Agent 365 token exchange. Blank is allowed for local
  development only when `NODE_ENV` is exactly `development`. Every other
  value, including unset or `test`, requires a nonempty token at startup.
- `POST /api/messages` sits **after** `authorizeJWT(authConfig)`. Only
  `NODE_ENV=development` uses the empty development auth configuration.
  Other environments load the SDK connection settings and fail startup before
  loading the agent if the hosting client ID is missing or blank, including
  staging, test and an unset `NODE_ENV`.
- `CloudAdapter.process` converts the request into a turn and calls
  `agentApplication.run(context)`. The route returns the processing promise so
  Express can complete requests when activity conversion rejects. Request JWT validation and the agent's
  downstream token acquisition are separate stages.

The listener uses `PORT` (default `3978`) and `HOST`. Cloud hosting must set
`NODE_ENV=production` and `HOST=0.0.0.0`; do not deploy the template's
loopback/development settings.

## 2. Agent application and dispatch

[`src/agent.ts`](src/agent.ts) defines `MyAgent`, an
`AgentApplication<TurnState>` using `MemoryStorage`. Its configured
authorization handler is `agentic`. Message and notification handlers declare
that handler; installation-update events have their own route.

For a message, the application:

1. Wraps dispatch in `runWithTurnBaggage`. Export tokens are acquired
   app-only by the telemetry exporter, so there is no per-turn token warm-up.
2. Best-effort captures the sender's conversation reference for proactive
   delivery. Live mode stores it through the roster service; mock mode keeps
   its roster in-memory.
3. Routes `activity.value.action` prefixes `standup.`, `reconcile.`,
   `blocker.` and `meeting.` to the corresponding card handlers.
4. Routes recognized slash commands through `handlers/commands.ts`.
5. Sends nonempty free text to `handlers/answer.ts` by default.

The routing is important: ordinary sprint questions do **not** go through
`getClient()` and its generic MCP assistant.

## 3. Deterministic scenario handlers

| Handler | Responsibility |
|---|---|
| `handlers/standup.ts` | Group Jira issues by roster assignee, send cards, collect updates and summarize |
| `handlers/reconcile.ts` | Classify update phrases and apply/approve Jira transitions |
| `handlers/chase.ts` | Resolve blockers, propose slots and book a meeting after card actions |
| `handlers/warn.ts` | Evaluate sprint progress and remaining-point thresholds |
| `handlers/sprint-summary.ts` | Classify issue risk and post a mid-sprint RAG table |
| `handlers/report.ts` | Generate deterministic sprint-close markdown with a per-sprint delivery guard |
| `handlers/config.ts` | Capture the destination channel conversation reference |

Reconciliation approval cards submit the standup id, a unique proposal id and approval
toggles. The handler requires the Scrum Master's AAD object id and uses a
server-side pending proposal with a 24-hour lifetime; caller-supplied issue
transitions are not authoritative. Apply/skip consumes the proposal.
Replacing a proposal changes its id: an old card cannot authorize or skip the
replacement's transitions. Late acknowledgement/delivery failures cannot change
a newer proposal. Expired, replayed, missing-id or post-restart submissions fail closed and need a new
proposal. Every automatic target requires an affirmative status assertion;
questions and conditional plans remain unchanged. Completion additionally
requires a finite whole-statement assertion such as `Done` or `I have completed it`;
arbitrary prose with `done` is not sufficient. Safe forward steps use the current Jira status, not the
cached standup snapshot.
Statuses are refreshed for all submitted issues, including blocked responses
and ordinary prose that infer no transition, so the summary can display a change
made during the response window without authorizing a Jira write.
Live Jira comments and transitions resolve and revalidate the issue's current
project before posting, then use its validated canonical key. An assigned issue
moved out of the configured project is rejected rather than written through an
old-key alias.

`/standup` and `/help` do not require LLM inference. In mock mode the first
personal Playground caller becomes the mock Alex (SM) persona and receives
Alex's issue card; other mock assignees are separate identities, not silently
merged into the caller. Live delivery requires real roster mappings and prior
conversations.
Deferred mock notifications and cutoff summaries capture the adapter, anonymous
identity and conversation reference while the turn is valid, then continue the
conversation with fresh SDK contexts after the originating turn has completed.
Summary activities include the SDK conversation envelope in a 90,000-byte
serialized UTF-8 budget. Large summaries split into numbered cards and long
cells continue without dropping text. Same-process retries retain the next part
and destination; after partial delivery they never fall back to another
destination or accept later submissions. Restart recovery and uncertain
connector acknowledgements require inspection rather than an exactly-once claim.

`/standup retry <sprintId>#<yyyy-mm-dd>` targets a retained run, even after midnight
or the sprint ends, or restores an open live run from its assignment snapshot.
Before cutoff it resumes pending request delivery; at cutoff it stops waiting for
undelivered requests, reports absent responders as missed and preserves accepted
updates. It can recover an eligible failed summary or pending blocker
follow-up without creating a new daily run. Legacy rows and uncertain/partial
summary deliveries require inspection. Summary cards preserve an empty optional
blocker description as `Blocked (no details provided)` and still mention the SM.

## 4. Grounded Jira Q&A

[`handlers/answer.ts`](src/handlers/answer.ts) creates a scenario-specific
`Agent` named `Scrum Master — Answer` using `JIRA_TOOLS` from
[`services/jira-tool.ts`](src/services/jira-tool.ts).

The model selects Jira tools for issue status, sprint issues and comments.
Friendly `Task-N` labels are translated at the tool boundary. `JIRA_MODE`
selects live REST or the mutable mock board; even with mocked Jira, inference
requires the configured OpenAI/Azure OpenAI service.

The handler retains at most eight user/assistant history items per caller and
conversation in a process-local map, scoped by tenant, channel, audience and
thread. Missing scope identifiers disable retention; private DM history is
not reused in a group or channel. Jira reads are restricted to the configured
project. A restart loses this context. Empty model output receives
a fallback message; exceptions produce an error reply, not invented Jira data.

## 5. Generic MCP assistant and notifications

Setting `SMA_ANSWER_DISABLED=true` switches ordinary free text to the generic
client in [`src/client.ts`](src/client.ts). This path acknowledges the message,
sends typing activities and calls `getClient(authorization, authHandlerName,
turnContext, displayName)`.

`getClient()` creates an OpenAI agent with the configured model and registers
MCP servers through `McpToolRegistrationService`. Registration receives the
authorization object, handler name, turn context and optional `BEARER_TOKEN`.
It does not read `MCP_AUTH_TOKEN` or `AGENTIC_USER_ID`. If registration fails,
the warning is logged and the agent can continue without those tools; that is
not proof that an external operation succeeded.
Each fallback turn creates a fresh client. Its invocation closes every owned
MCP server in `finally`, including partially connected server sets; cleanup
failures are logged without replacing the response or original invocation error.

The notification route retrieves only the notified message through Graph with
the agentic auth handler's `Mail.Read` token (this delegated scope must be granted
on the blueprint). It then uses an isolated client with no tools, MCP servers,
or handoffs to summarize/draft a response. The generic tool-enabled client never
receives the email body. Other notification types receive a generic
notification-type response. Installation updates send welcome/farewell text.

## 6. Calendar tools, availability and connection lifecycle

[`services/calendar.ts`](src/services/calendar.ts) creates a separate
`Scrum Master — Calendar` agent with Zod-structured output and the same MCP
registration service pattern. It attempts calendar availability lookup and
event creation through the configured Calendar server.

- In mock mode the meeting-booking handler returns an offline notice rather
  than attempting Graph-backed booking; it does not create a real event.
- Empty availability stays empty and the handler reports that no slots were
  found. Lookup, MCP registration and malformed structured-output failures
  propagate and produce an explicit retry notice, never synthetic bookable slots.
- Booking failures are errors; suggested slots alone do not prove an event
  was created. Successful booking requires the returned event details.
- The booking handler conditionally claims the blocker `open → booking`
  before attempting Calendar and records `booked` afterwards. Uncertain
  results retain a duplicate-prevention claim; inspect Outlook before
  manually recovering it, rather than automatically retrying invitations.
- `withCalendarAgent()` owns registration, connection and execution. Only
  read-only availability retries once on `Session not found` / `-32001`;
  booking never replays the creation prompt after an uncertain failure.
  Booking uses the proposal's availability-checked participant snapshot and
  requires the returned attendee count to match all deduplicated invitees.
  Each availability or booking call
  receives fresh MCP wrappers and closes them in `finally`, including on
  registration or connection failure. Cleanup failures are logged without
  masking the operation's outcome.
- Calendar cleanup owns only its operation's wrappers. The generic fallback
  client's invocation separately closes its own per-turn MCP servers.

## 7. Observability and logging

[`src/otel.ts`](src/otel.ts) configures the Microsoft OpenTelemetry distro
with the service name `Scrum Master Sample Agent`, OpenAI Agents
instrumentation, and the app-only export token resolver in
[`src/observability-token-service.ts`](src/observability-token-service.ts).
[`src/index.ts`](src/index.ts) installs the distro's A365 hosting middleware
and drains telemetry on shutdown.
[`src/observability.ts`](src/observability.ts) supplies runtime identity,
baggage and invoke/tool scope helpers. Missing identity information skips
these scopes without blocking the user flow.

The generic client wraps inference in `InferenceScope`, records input/output
messages and finish reasons, and disposes the scope in `finally`. It does
**not** record fabricated fixed token counts. Exporter configuration is not
evidence of successful Defender/MAC ingestion.

`LOG_LEVEL` centrally filters console output; SDK-specific logging may also
have separate controls. `LOG_HTTP=true` traces instrumented axios clients including Jira,
not Graph's fetch client or MCP transports.

## 8. Scheduling and persistence boundaries

[`cron/local-scheduler.ts`](src/cron/local-scheduler.ts) and the sibling
[`azure-functions/`](azure-functions) app drive standup and nightly ceremonies.
Both evaluate cron expressions in UTC; nightly checks cover Warn, mid-sprint
summary and sprint close with their eligibility gates. Deploy only one
scheduler (`LOCAL_CRON=false` when Functions is active).

Live mode uses delegated Graph device-code authentication for SharePoint,
separate from inbound request authentication and MCP authorization. The
file-backed MSAL cache is unencrypted and intended for local development.

Standup response fan-in, cutoff timers, completed daily guard and Q&A history
are process-local. Open live snapshots restore accepted responses and cutoff
timers on retry, but these maps are not a distributed lock. Sprint-close and T-2
delivery each have an independent durable per-sprint claim in live mode; `force`
bypasses timing, not those guards. Returned report delivery errors make the nightly
and direct summary HTTP routes fail with 500; no-error eligibility skips remain 200.
Mock services and their changes are in-memory and reset with the process.
Risk warnings use a unique daily `RiskKey` and conditional
`pending` → `claimed` → `delivered` state changes before/after sending.
Existing sites require a paused-worker `npm run setup:sharepoint` migration.
Uncertain sends remain claimed; inspect Teams before marking them delivered or
returning them to pending. Forced alerts use distinct UUID-suffixed keys.
Live standup startup checks existing SharePoint session records, then inserts
an indexed unique `RunKey` after uploading a uniquely named frozen assignment
snapshot JSON document to `SprintReports`, before fan-out. `FanoutSnapshot` stores
only the versioned drive/item reference, keeping large sprints out of SharePoint's
size-limited text fields. Existing inline snapshots still restore without migration.
Upload and recovery read/validation failures propagate without sending cards.
`SMA_StandupDeliveries` conditionally claims each recipient before sending;
confirmed failures return HTTP 500 and remain pending for retries, while
sent/claimed/uncertain rows are not replayed. Mock blocker notifications use the
captured local adapter callback; live notifications retain authenticated routing.
Existing sites must pause workers and run `npm run setup:sharepoint` to migrate
RunKey, add `FanoutSnapshot` and provision the delivery list before upgrading.
The claims do not distribute response fan-in/finalization. Failed finalization releases the
live session from `summarizing` back to `open`. Inspect channel/DM delivery and
persisted responses before `/standup retry <standupId>` in the same process;
the cutoff path can also retry. A process crash drops the session map rather
than preserving a `summarizing` claim.
