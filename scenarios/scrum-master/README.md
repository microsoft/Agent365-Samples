<!--
---
name: "Scrum Master Scenario Agent - Node.js"
page_type: sample
languages:
- typescript
products:
- agent-365
description: "Build an autonomous Agent 365 Scrum Master in TypeScript that runs standups, reconciles a Jira board, chases blockers, and posts sprint reports in Teams."
---
-->

# Scrum Master autopilot — Agent 365 scenario sample (Node.js)

An autonomous **Scrum Master** built on the [Microsoft Agent 365 SDK](https://github.com/microsoft/Agent365-nodejs) that runs a scrum team's ceremonies end-to-end: daily standups, board reconciliation, blocker chase, mid-sprint risk warnings, grounded Q&A, and the sprint close report — all as proactive Adaptive Card conversations in Microsoft Teams. This is a **scenario extension** on top of the base [OpenAI + Node.js sample-agent](../../nodejs/openai/sample-agent); see that folder for A365 SDK primer material (user identity, install events, typing indicators).

> **Stack:** Node.js · TypeScript · Microsoft Agent 365 SDK · OpenAI Agents SDK · Jira Cloud REST v3 + Agile 1.0 · Microsoft Graph (delegated) · MCP Calendar tools · Adaptive Cards.

> 📘 Architecture, per-flow sequence diagrams, module responsibilities, and extension points live in **[`docs/design.md`](docs/design.md)**. This README is only about **getting the agent running end-to-end** and trying each capability.

## Contents

1. [What it does](#what-it-does)
2. [Prerequisites](#prerequisites)
3. [Quick start — mock mode (no external services)](#quick-start--mock-mode-no-external-services)
4. [Full setup — live mode](#full-setup--live-mode)
5. [First live proof](#first-live-proof)
6. [Try each capability](#try-each-capability)
7. [Configuration reference](#configuration-reference)
8. [Observability](#observability)
9. [Internal HTTP endpoints](#internal-http-endpoints)
10. [SharePoint schema](#sharepoint-schema)
11. [Reset the demo](#reset-the-demo)
12. [Troubleshooting](#troubleshooting)
13. [Deploy to Azure](#deploy-to-azure)
14. [Known limitations](#known-limitations)
15. [Support · Contributing · Trademarks · License](#support)

## What it does

Seven capabilities, each a handler under [`src/handlers/`](src/handlers). Live mode uses proactive DMs, SharePoint records, and grounded Jira tools. Daily creation and per-member request delivery use durable claims; open assignment snapshots can restore runs after restart. Active aggregation and finalization are still process-local, not coordinated across replicas.

1. **Standup** — Proactively DMs every squad member an Adaptive Card listing their sprint tasks with an update field and blocker toggle. Aggregates responses into a summary posted to the configured channel. Large summaries split into numbered cards within a 90,000-byte serialized UTF-8 activity budget, including the conversation envelope; oversized cells continue without dropping response text. See [`handlers/standup.ts`](src/handlers/standup.ts).
2. **Board reconciliation** — A deterministic phrase classifier reads each update and auto-applies safe forward transitions using current Jira state, or DMs the Scrum Master an approval card for inferred skips/backwards moves. Every automatic target requires an affirmative status assertion; questions, plans, conditional statements and ambiguous prose leave Jira unchanged. Completion additionally uses a finite whole-statement grammar. See [`handlers/reconcile.ts`](src/handlers/reconcile.ts).
3. **Blocker chase** — When someone flags a blocker, the agent matches a subject-matter expert from the helper roster, calls the MCP Calendar tool for open slots, and books an unblock meeting on its own mailbox with the SM + owner + reporter as attendees. See [`handlers/chase.ts`](src/handlers/chase.ts).
4. **Sprint risk warn** — Nightly check: if the sprint is past the halfway mark and too many points are still in "To Do", DMs the SM with a risk assessment. See [`handlers/warn.ts`](src/handlers/warn.ts).
5. **Grounded Q&A** — Free-text questions ("what's the status of Task-14?", "latest update on Task-6?") go to a scenario-specific OpenAI Agent whose tools read only the configured Jira project. Rolling history is isolated by caller and conversation, so follow-ups stay within the same audience. See [`handlers/answer.ts`](src/handlers/answer.ts).
6. **Mid-sprint RAG report** — Two days before sprint end, classifies every task Red/Amber/Green by due date and posts a prioritised risk table to the channel. See [`handlers/sprint-summary.ts`](src/handlers/sprint-summary.ts).
7. **Sprint close report** — On sprint end, auto-generates a management-ready summary (completed stories, deliverables, release notes, action items, metrics) and posts inline to the channel. See [`handlers/report.ts`](src/handlers/report.ts).

Full flow diagrams for each capability are in [`docs/design.md#5-the-seven-flows`](docs/design.md#5-the-seven-flows).

## Prerequisites

Fast path (mock standup): **Node.js and npm are required.** Jira and roster data are in-memory; no Graph/SharePoint setup is needed for this path. Free-text Q&A still requires OpenAI or Azure OpenAI credentials and network access.

| Requirement | Needed for | Notes |
|---|---|---|
| **Node.js 22.23.4+ on 22.x, 24.22.1+ on 24.x, or 26.12.1+** | Agent host | Required by `@microsoft/opentelemetry` 1.6.0 and the OpenAI Agents SDK (`node --version`) |
| **Azure OpenAI or OpenAI API key** | Q&A + calendar tool | `gpt-4o` recommended |
| Atlassian Cloud (free) | Live Jira mode | Skip if `JIRA_MODE=mock`. [Sign up](https://www.atlassian.com/software/jira/free) |
| Microsoft 365 dev tenant | Live SharePoint mode | Skip if you only exercise the Q&A path |
| Agent 365 CLI | Deploying to Teams | Not needed for local Playground testing |

The agent uses the Agent 365 SDK v3 (`3.0.0`) notifications, runtime and tooling packages with Microsoft 365 Agents SDK hosting/activity 1.10.x. OpenAI Agents SDK stays on 0.7.x because the v3 Agent 365 OpenAI tooling extension requires `@openai/agents` `^0.7.0`; it is used with OpenAI 6.x and Zod 4.6.6 or later. Keep these dependencies compatible when upgrading; older Zod releases are affected by [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5).

Telemetry uses the [Microsoft OpenTelemetry distro](https://www.npmjs.com/package/@microsoft/opentelemetry) (`@microsoft/opentelemetry` 1.6.0). The retired `@microsoft/agents-a365-observability*` packages are not used. See [Observability](#observability).

The Zod override applies to SDK transitive consumers too, removing their vulnerable nested 3.25.75 copy. Offline tests exercise the real hosting/activity message, card, semantic-action and feedback schemas, including invalid input rejection, in addition to the OpenAI tool/output schemas.

Both the Graph device-code client and the hosting package use MSAL Node 7.1.2+ for [GHSA-xcx6-jx8p-x3h5](https://github.com/advisories/GHSA-xcx6-jx8p-x3h5), avoiding the legacy MSAL 2.x dependency and its vulnerable UUID dependency. Offline compatibility tests cover hosting client-credentials/OBO calls and Graph cached-account/device-code flows.

Both the agent and timer packages use the registry release `follow-redirects` `^1.16.3`, shared with Axios through an override. The lockfiles include registry tarball integrity hashes; no Git download is needed. A loopback-only regression test verifies normal and cross-realm sensitive-header arrays for [GHSA-mrwp-f3q8-3g9p](https://github.com/advisories/GHSA-mrwp-f3q8-3g9p).

Both packages require the registry release `cross-spawn` 7.1.2 or later within 7.x. The override applies to MCP tooling and build-tool consumers, fixing Windows batch-file argument handling in [GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m) and command-detection bypasses in [GHSA-w3gc-668g-rf8f](https://github.com/advisories/GHSA-w3gc-668g-rf8f). Offline tests verify literal argument round-tripping, including quoted Windows batch commands. Dependency Review remains enabled.

The OpenAI SDK's transitive `ws` dependency is overridden to 8.23.0+ for the automatic Pong buffering fix in [GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr).

## Quick start — mock mode (no external services)

Uses the built-in mock Jira sprint in [`src/mock/jira-mock.ts`](src/mock/jira-mock.ts) and an in-memory roster/standup path. This exercises local card interactions, not real Teams delivery or SharePoint persistence.

```powershell
git clone https://github.com/microsoft/Agent365-Samples.git
cd Agent365-Samples/scenarios/scrum-master

cp .env.template .env
# Leave JIRA_MODE=mock and JIRA_PROJECT_KEY=SCRUM.
# For optional free-text Q&A, set AZURE_OPENAI_* (or OPENAI_API_KEY).

npm install
npm run dev
```

In another terminal:

```powershell
npm run test-tool     # opens the Agents Playground
```

In a personal Playground conversation, DM the agent `/standup`. The first caller is bound to the mock Alex (Scrum Master) roster entry and receives Alex's tasks. Other mock assignees are unreachable until they interact in their own conversations; this is not a four-member delivery proof. Fill in an update and click **Submit**. The summary waits for expected responses or the cutoff. Then try:

Mock standups require that initiating Playground turn. Cron and HTTP triggers without a turn context explicitly skip before creating a daily session; they never fall through to the live proactive adapter.
Deferred submitted cards and cutoff summaries capture the anonymous adapter,
identity and conversation reference, then continue with a fresh SDK turn context.
They do not retain the completed Playground turn's revoked context.

- `What's the status of Task-1?` — grounded Q&A over the mock board (requires LLM credentials)
- Submit an update first, then ask for that task's latest comments — the mock starts without standup comments or seeded blockers
- `/help` — full command list

## Full setup — live mode

For a real Jira + Teams demo. Approximately 20-30 minutes end-to-end.

### 1. Configure Jira

1. [Sign up for a free Atlassian Cloud site](https://www.atlassian.com/software/jira/free).
2. Create a Scrum project (any template). Note the **project key** (e.g. `DEMO`) shown next to the project name.
3. Note the **board id** — it's the number in the board URL, e.g. `.../jira/software/projects/DEMO/boards/1` → `1`.
4. [Create a Jira API token](https://id.atlassian.com/manage-profile/security/api-tokens).

### 2. Configure SharePoint

Pick any SharePoint site your account can write to (a dev-tenant OneDrive-linked site is fine). The setup script creates lists in the `SMA_` namespace and does not modify other site content. If those lists already exist, it backfills key columns and enforces uniqueness on existing items; pause all workers before re-running it.

### 3. Fill `.env`

```powershell
cp .env.template .env
```

Then edit — at minimum:

```bash
AZURE_OPENAI_API_KEY=...
AZURE_OPENAI_ENDPOINT=https://<your-resource>.services.ai.azure.com
AZURE_OPENAI_DEPLOYMENT=gpt-4o

JIRA_MODE=live
JIRA_BASE_URL=https://<your-org>.atlassian.net
JIRA_EMAIL=<your-atlassian-account-email>
JIRA_API_TOKEN=<paste-token>
JIRA_PROJECT_KEY=DEMO
JIRA_BOARD_ID=1

SHAREPOINT_SITE_URL=https://<your-tenant>.sharepoint.com/sites/<your-site>
GRAPH_TENANT_ID=<your-tenant-id>
# Optional override; blank uses the Graph CLI public client. Tenant consent may be required.
GRAPH_CLIENT_ID=
INTERNAL_TRIGGER_TOKEN=<any-random-string>
```

Full var reference in [Configuration reference](#configuration-reference) below.

### 4. Provision & seed

```powershell
npm install

# Signs in via device code (Microsoft Graph delegated). Creates the SMA_*
# lists (including SprintReportsDelivery) + SprintReports library. Idempotent.
npm run setup:sharepoint

# Seed the SMA_TeamMembers list from src/scripts/team.sample.json.
# Edit that file first to insert real AAD Object Ids + Jira accountIds for
# your squad, or accept the four Alice/Bob/Charlie/Dana placeholders.
npm run seed

# Seed SMA_HelperRoster. First replace ivy@contoso.com, sam@contoso.com, and
# dana@contoso.com in src/scripts/seed-helper-roster.ts with real tenant users.
# Chase invites HelperEmail and copies blocker text into the meeting body.
npm run seed:helpers

# Optional: create 2 stories + 5 sub-tasks + 1 future sprint on your Jira
# project. Skip if you already have real sprint data.
npm run seed:jira
```

Helper keywords of three or more characters match substrings; use specific phrases rather than short stems that also occur in unrelated words. For an existing seeded helper roster, review your tenant-specific emails and custom keywords before rerunning `npm run seed:helpers`: it overwrites the three seed rows by topic. The running agent caches helper rows for up to 60 seconds.

If you ran `npm run seed:jira`, open your Jira board and click **Start sprint** on the newly-created sprint before continuing.

The seed resolves the project's enabled subtask type by ID, including `Sub-task`
and localized names. If subtasks are disabled, it fails before creating issues;
enable a subtask issue type in the project's Jira settings and retry.

### 5. Run

```powershell
npm run dev
```

You should see the startup banner listing all resolved config, followed by the Express server binding to `:3978`. In another terminal, either connect via the Agents Playground:

The banner is diagnostic, not validation. Before listening, the host validates
schedule bounds and required live Jira settings without making network calls.
Invalid configuration exits nonzero rather than exposing a healthy endpoint
with missing timers. Mock mode keeps its documented Jira defaults.

```powershell
npm run test-tool
```

Or hire the agent inside your Teams tenant. After provisioning and configuring your own blueprint and template IDs, build the tenant-specific package with the Agent 365 CLI:

```powershell
a365 publish --agent-name "Scrum Master" --aiteammate
```

This generates `manifest/manifest.zip` for upload to the Microsoft 365 admin center. The ZIP is generated locally and must never be committed; the source manifests in [`manifest/`](manifest) contain placeholders, not reusable tenant IDs. See the [Configure Agent Testing guide](https://learn.microsoft.com/en-us/microsoft-agent-365/developer/testing?tabs=nodejs) for the full Teams-side flow.

## First live proof

Sanity check that the runtime is wired correctly, in three minutes:

1. **Health check.** With `npm run dev` running, in another terminal:
   ```powershell
   Invoke-RestMethod http://localhost:3978/api/health
   ```
   Expected: `{ status = 'healthy'; timestamp = '...' }`

2. **Standup fire.** Trigger the flow via the internal endpoint (unlike a DM, this cannot capture a personal conversation reference):
   ```powershell
   Invoke-RestMethod -Method Post `
     -Uri 'http://localhost:3978/api/internal/standup-trigger' `
     -Headers @{ 'x-internal-token' = '<INTERNAL_TRIGGER_TOKEN>' } -Body '{}'
   ```
   On a freshly seeded live roster, expect `sentTo = 0` and `skipped` equal to the number of assignees with work but no stored personal conversation reference. For four such assignees, an example is `{ standupId = '1#2026-07-24'; sentTo = 0; skipped = 4 }`. Seeding real identities does not create these references. Have each assignee DM the agent `hi` once so their personal reference is stored; only then can `sentTo` rise on a subsequent standup run. The HTTP trigger alone cannot prove full-squad fan-out.

3. **Grounded Q&A.** In the Agents Playground (or Teams DM):
   ```
   What's the status of Task-1?
   ```
   Expected: a reply that names the assignee, status, story points, and a link to the Jira issue. If the reply says "Task-1", the [`issue-labels.ts`](src/services/issue-labels.ts) mapping is working; if it says the raw project key (e.g. `DEMO-1`), the mapping is not being applied — see [Troubleshooting](#troubleshooting).

These checks verify health, standup processing and grounded Q&A. Verify card delivery separately after assignees have DM'd the agent and a subsequent standup run reaches them.

Run the local regression suite after `npm install`:

```powershell
npm test
```

These tests do not replace the live service and delivery checks above.

## Try each capability

Slash commands and free-text go to the agent DM. Card actions come back as follow-up DMs or channel posts.

| Capability | How to trigger | Expected behaviour | Handler |
|---|---|---|---|
| Standup | `/standup` | Card DMs to every roster member; summary card in channel after all responses. | [`standup.ts`](src/handlers/standup.ts) |
| Reconcile | Submit a standup update mentioning "PR is up" / "merged" / "started" | Safe transitions auto-apply with a Jira comment; backwards/skipped moves DM an approval card to the SM. Targets your Jira workflow has no transition for (e.g. "In Review" on a To Do / In Progress / Done board) are listed as manual follow-ups, not approvals. | [`reconcile.ts`](src/handlers/reconcile.ts) |
| Chase | Toggle the blocker switch on a standup card and add text | SM gets a blocker card → click **Propose unblock meeting** → SME matched → click **Book it**. | [`chase.ts`](src/handlers/chase.ts) |
| Warn | `POST /api/internal/nightly-check?force=warn&forceAlert=true` | SM gets a risk-alert DM (`forceAlert` bypasses the threshold gate for demos). | [`warn.ts`](src/handlers/warn.ts) |
| Q&A | `What's the status of Task-1?` in a DM | Grounded reply with assignee, story points, link. Follow up with `provide more details` — it remembers the task. | [`answer.ts`](src/handlers/answer.ts) |
| Mid-sprint RAG | `POST /api/internal/sprint-summary?force=true` | Red/Amber/Green table posted to the configured channel. | [`sprint-summary.ts`](src/handlers/sprint-summary.ts) |
| Sprint close | `POST /api/internal/nightly-check?force=report` | Management-ready markdown report posted to the channel. | [`report.ts`](src/handlers/report.ts) |

Set `SMA_ALLOWED_TEAM_ID` to your deployment's Teams team GUID, then have the
configured Scrum Master (`SMA_TeamMembers.Role=SM`, matching their authenticated
AAD object ID) run `/config channel` from **inside** a channel of that team.
The command fails closed if the team setting is missing, the team differs, or
the caller is not an SM. It captures the channel reference for downstream reports.
Authorization compares the setting with `channelData.team.aadGroupId` (the team's
Microsoft 365 group GUID), not `team.id` (the connector's `19:...` routing ID).
Missing AAD group metadata is rejected explicitly; connector IDs are retained for routing.

## Configuration reference

Every scenario-specific env var — see [`.env.template`](.env.template) for the full list including base-sample vars.

| Variable | Default | Required for | Description |
|---|---|---|---|
| `LOG_LEVEL` | `info` | Never | Central console filtering: `error` / `warn` / `info` / `debug` / `trace`; SDK-specific logging may have additional controls |
| `LOG_HTTP` | `false` | Debugging | Traces instrumented axios clients, including Jira; not Graph/fetch or MCP transports |
| `JIRA_MODE` | `mock` | Everything | `mock` uses in-memory Jira/roster data; Q&A still calls the configured LLM. `live` calls Atlassian. |
| `JIRA_BASE_URL` | *(none)* | live | `https://<org>.atlassian.net` |
| `JIRA_EMAIL` | *(none)* | live | Atlassian account email |
| `JIRA_API_TOKEN` | *(none)* | live | Personal API token |
| `JIRA_PROJECT_KEY` | `SCRUM` (mock) | live | Keep `SCRUM` for the bundled mock; replace with your real project key in live mode |
| `JIRA_BOARD_ID` | *(none)* | live | Required positive safe integer board id; missing, blank, placeholder and invalid values fail startup instead of selecting board 1 |
| `SHAREPOINT_SITE_URL` | *(none)* | live | Site that hosts all `SMA_*` lists |
| `SHAREPOINT_LISTS_PREFIX` | `SMA_` | live | Namespace prefix on every list |
| `GRAPH_TENANT_ID` | `common` | live | Set to a single tenant guid to pin the sign-in |
| `GRAPH_CLIENT_ID` | `14d82eec-204b-4c2f-b7e8-296a70dab67e` | live Graph | Microsoft Graph CLI public client when blank/unset. Tenant policy and delegated-permission consent still apply; use your own public client for production. |
| `SMA_ALLOWED_TEAM_ID` | *(none)* | `/config channel` | Allowed Teams team GUID; only configured SMs can set a reporting channel within this team. Missing value denies changes. |
| `STANDUP_CRON` | `0 30 3 * * 1-5` | Local scheduler | UTC cron — default = 09:00 IST weekdays |
| `NIGHTLY_CRON` | `0 0 19 * * *` | Local scheduler | UTC cron — default = 00:30 IST daily |
| `STANDUP_CUTOFF_HOURS` | `4` | Standup | Positive hours before automatic summary; must convert to a Node timer delay of 1–2,147,483,647 ms. Multi-day cutoffs are supported; invalid explicit values fail startup |
| `TIMEZONE` | `Asia/Kolkata` | Local dates | Card labels, mid-sprint date gate, meeting-slot search; both cron schedulers evaluate in UTC independently of this setting |
| `SPRINT_REPORT_LOOKBACK_DAYS` | `7` | Sprint close | Rolling end-date window (1–365 days) for automatic close-report selection; it is not a deployment cutoff. A sprint that ended inside the window is still reported after a fresh deployment when it has no `sent` or `claimed` delivery row. Older sprints are never selected automatically; report them with `sprintId=<n>`. Keep it longer than the nightly interval. Invalid explicit values fail startup |
| `WARN_TODO_PCT` | `0.40` | Warn | Trip if this fraction of committed points is still `To Do`; finite fraction in `[0,1]`, not a whole-number percentage |
| `WARN_SPRINT_PROGRESS_PCT` | `0.50` | Warn | Trip only after this fraction of sprint duration has elapsed; finite fraction in `[0,1]` |
| `LOCAL_CRON` | `true` | Dev | Set `false` in prod once Azure Function timers are wired up |
| `INTERNAL_TRIGGER_TOKEN` | *(none)* | Timer endpoints | Shared secret in the `x-internal-token` header |

## Observability

[`src/otel.ts`](src/otel.ts) configures the [Microsoft OpenTelemetry distro](https://www.npmjs.com/package/@microsoft/opentelemetry) before any SDK, HTTP or OpenAI module loads. It enables the distro's OpenAI Agents instrumentation, and [`src/index.ts`](src/index.ts) installs the distro's A365 hosting middleware so every inbound turn carries caller, tenant and agent baggage. [`src/observability.ts`](src/observability.ts) adds the scenario's `invoke_agent`, `execute_tool` and proactive-turn scopes.

Agent 365 is the only remote telemetry destination. The bootstrap ignores ambient OTLP collector endpoints, keeps Azure Monitor off and disables distro SDKStats. With export off (the default), spans go to the local console exporter.

| Variable | Default | Description |
|---|---|---|
| `ENABLE_A365_OBSERVABILITY_EXPORTER` | `false` | Set `true` to export spans to Agent 365 over the S2S route. Required in any deployed or dev-tunnel environment for MAC Activity to show turns. |
| `A365_OBSERVABILITY_LOG_LEVEL` | *(none)* | Distro A365 logging (`info` / `warn` / `error`) for debugging export failures. |

To enable export, grant the agent `Agent365.Observability.OtelWrite` **application** permission with admin consent, then set `ENABLE_A365_OBSERVABILITY_EXPORTER=true`. [`src/observability-token-service.ts`](src/observability-token-service.ts) uses the hosting connection (the blueprint credential) to get an app-only Observability token for the exporting agent instance. It does not use the user's Graph or MCP token, rejects delegated tokens, and never logs token values. Telemetry is not persisted to disk.

Spans must be tagged with the runtime agent instance (`activity.recipient.agenticAppId`), not the blueprint ID; otherwise MAC Activity stays empty even when export succeeds. An HTTP 200 from the exporter is not proof of ingestion. See [design.md §10](docs/design.md#10-observability) for Defender troubleshooting.

## Internal HTTP endpoints

Standup card submissions require a known open in-memory session, the authenticated
expected responder, and only that responder's server-side assigned issues.
Unknown/post-restart sessions and cross-identity submissions are rejected without
writes; `DEMO_MODE` does not bypass this check.
Blocker dismiss/slot actions and meeting book/cancel actions require the configured
SM. Booking uses a single-use, 30-minute server-side proposal bound to that SM,
the blocker and offered slots. Old cards after restart/expiry require fresh slots.

All three accept the `x-internal-token` header (must match a configured `INTERNAL_TRIGGER_TOKEN`) and are designed for the Azure Function timers in the sibling [`azure-functions/`](azure-functions) folder. A blank token leaves them open only when `NODE_ENV` is exactly `development`; every other value (including unset or `test`) requires a nonempty token at startup.

### `POST /api/internal/standup-trigger`

Fires today's standup. Live mode inserts a unique SharePoint `RunKey`
(`<sprintId>#<UTC-date>`) with a frozen assignment snapshot before fan-out.
New snapshots are JSON documents in the existing `SprintReports` library;
`FanoutSnapshot` stores only the versioned drive/item reference, not the full
JSON in a size-limited text column. Existing inline snapshots remain readable.
The document upload must succeed before the run is claimed or any card is sent.
Each reachable member has a unique `SMA_StandupDeliveries.DeliveryKey`.
Before cutoff, request failures return HTTP 500 until all reachable members have
confirmed delivery. Daily retries and `/standup retry <standupId>` resume only
pending members, including after restart; already-sent cards are not repeated.
An accepted response also proves the request arrived: that member is counted
as reached and is not retried, even if the delivery row remains `claimed` or
`uncertain`. When everyone has responded, the summary can post before cutoff.
At cutoff, request delivery stops blocking finalization: accepted responses are
summarized and absent responders are reported missed, even if a request remains
undelivered or uncertain. New request sends do not start after cutoff, and
existing delivery claims are retained without replay.
Open runs with a snapshot restore assignments, accepted responses and the cutoff
timer. Legacy runs without a snapshot still require manual inspection.
Ordinary triggers target only the active sprint's current UTC day's run; the
next day's tick does not restore an older run. After inspecting its persisted
delivery state and Teams, use `/standup retry <standupId>` for an older run
(for example, `/standup retry 21#2026-11-24`).

```powershell
Invoke-RestMethod -Method Post `
  -Uri 'http://localhost:3978/api/internal/standup-trigger' `
  -Headers @{ 'x-internal-token' = '<INTERNAL_TRIGGER_TOKEN>'; 'content-type' = 'application/json' } `
  -Body '{}'
```

Fresh-roster example (four assignees with work, none with a stored personal reference): `{ "standupId": "1#2026-07-12", "sentTo": 0, "skipped": 4 }`.
`skipped` counts unreachable assignees with work, not the entire roster.
`sentTo` can rise on subsequent runs only after each assignee DMs the agent once.
The daily guard above still applies; retriggering an existing run does not repeat
successful deliveries, but resumes confirmed failed request sends.

### `POST /api/internal/nightly-check`

Runs the **Warn** check, the **Mid-sprint RAG report** when its T-2 gate is met, and the **Sprint close report** if the sprint has ended.

If any check throws or a report returns a delivery `error`, the response is
HTTP 500 with `ok: false`, allowing the Functions retry policy to engage.
Checks that already succeeded are not rolled back. T-2 and sprint-close reports
have separate durable per-sprint delivery claims, so a retry caused by another
check does not resend either confirmed report.
Both report results preserve failed connector messages in `error` and `note`
with `uploaded: false`, and log failed sends before/after the SM fallback.
Eligibility skips and already-delivered/claimed no-ops without an `error` remain
successful HTTP 200 outcomes. Uncertain sends retain their claims for inspection,
not automatic replay.

Query params:
- `force=warn` — Warn only
- `force=report` — Report only, bypasses the "sprint has ended" gate, not the per-sprint delivery guard
- `sprintId=<n>` — Override automatic selection with an explicit sprint, including one that ended before the `SPRINT_REPORT_LOOKBACK_DAYS` window. On both reporting endpoints, this must be a single digits-only positive safe integer; malformed, empty, repeated or out-of-range values return HTTP 400 before any checks, reports or delivery claims run. Omitting it preserves automatic selection.
- `forceAlert=true` — Make Warn DM the SM regardless of thresholds (demo aid)

### `POST /api/internal/sprint-summary`

Fires the mid-sprint RAG report to the configured channel.

This path claims `SMA_SprintReportsDelivery.DeliveryKey = sprint-summary:<sprintId>`
before sending, independently of the sprint-close claim. Repeated eligible or
forced calls skip confirmed deliveries and retained claims. Returned delivery
errors produce HTTP 500; eligibility skips without errors remain HTTP 200.
SM DM fallback is allowed only before the channel send starts or after a
confirmed non-408 4xx rejection. A timeout, 5xx or transport failure after sending
starts is uncertain: no fallback is attempted. Inspect Teams and delivery logs
before manually retrying; the returned `error` and `note` preserve the uncertainty.

Query params:
- `force=true` — bypass the "T-2 days from sprint end" gate, not the delivery claim

## SharePoint schema

Full reference: [`docs/sharepoint-schema.md`](docs/sharepoint-schema.md).

Source of truth: `LIST_SCHEMAS` in [`src/services/sharepoint.ts`](src/services/sharepoint.ts).

## Reset the demo

```powershell
Remove-Item .mstoken-cache.json      # force a fresh device-code sign-in
# Empty the SMA_* lists via SharePoint UI (Site contents → each list → delete all items)
# or delete the lists entirely and re-run `npm run setup:sharepoint`.
```

To reset Jira sprint issues, delete or transition them in the Atlassian UI. `POST /rest/agile/1.0/sprint/{sprintId}/issue` only moves issues into a sprint; it does not clear status, comments, or points.

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Agent says `Couldn't fetch information on Task-N` and the same `Task-N` clearly exists in Jira. | `issue-labels.ts` fallback project key doesn't match `JIRA_PROJECT_KEY`, or nodemon is running stale code. | Confirm `JIRA_PROJECT_KEY` in `.env` matches your project. Restart `npm run dev`. |
| `/standup` responds `sentTo: 0`. | No roster member has an active conversation reference yet — nobody has DM'd the agent since the last SharePoint provisioning. | Ask each squad member to DM the agent `hi` once. `SMA_TeamMembers.ConversationRef` populates on their first turn. |
| `MSAL: no cached account` on any seed script. | Delegated token cache missing / expired. | Run `npm run setup:sharepoint` again to trigger a fresh device-code sign-in. |
| `Multiple cached Microsoft accounts found` during setup or runtime. | More than one account is in the delegated MSAL cache; Graph refuses to choose one implicitly, even after a successful device-code sign-in. | Stop the agent, remove `.mstoken-cache.json` from the sample directory, then run `npm run setup:sharepoint` with the intended Microsoft account and restart. |
| Jira REST calls 401 during standup summarisation. | `JIRA_API_TOKEN` was revoked or `JIRA_EMAIL` is wrong. | Recreate the token in Atlassian Account → Security → API tokens; make sure `JIRA_EMAIL` matches the account the token belongs to. |
| Adaptive Card submit hangs, then Teams says *"Something went wrong"*. | Handler exceeded the ~15 s Invoke SLA. | Standup submits send a recording acknowledgement before deferring Graph work; a submitted card follows only after recording succeeds. Other handlers may still perform inline authorization/lookups. There is no fixed acknowledgement latency guarantee. See [`docs/design.md#9-concurrency-idempotency-and-dedup`](docs/design.md#9-concurrency-idempotency-and-dedup). |
| MCP calendar tool call returns `-32001 Session not found`. | The operation's MCP session was lost. | Read-only availability retries session loss once. Booking never replays creation, because an event may already exist. Both operations close their owned servers. Verify Outlook and invitees before recovering an uncertain booking. |
| `Cannot find module '../services/xxx'` after `git pull`. | ts-node cached the old module tree. | `Ctrl+C` the dev server and restart. If persistent, `rm -rf dist && npm run build`. |
| Duplicate standup summary cards. | Both local `node-cron` and the Azure Function timer fired the same day. | Set `LOCAL_CRON=false` once the Function is deployed. |
| Email notification returns `Unable to process your email`. | The agent's delegated Graph `Mail.Read` scope is missing or the notified message cannot be read. | Grant `Mail.Read` to the blueprint's agentic connection and verify access to the agent mailbox. Email retrieval does not use the SharePoint user's cache. Drafting uses a tool-less agent, not the generic MCP assistant. |
| `Summary delivered, but completion persistence failed` in logs. | The SharePoint completion lookup, PATCH, or refresh GET failed after summary delivery. | Blocker follow-up and in-memory cleanup still run without resending the summary. Inspect the daily `SMA_StandupSessions` row and repair its State to `summarized` before restarting; do not delete the daily claim. |
| `Summary delivered, but blocker follow-up failed` in logs. | SharePoint lookup or blocker notification delivery failed. | Use `/standup retry <standupId>` in the same process, including for a previous day/sprint. Only pending blocker follow-up runs; the summary is not resent and successful blocker notifications are skipped. After restart, inspect blocker records and delivery logs for manual recovery; pending follow-up is process-local. Do not delete the daily claim. |
| `Automatic summary retries exhausted` in logs. | Summary delivery still failed after the cutoff retries. | Once delivery recovers, use `/standup retry <sprintId>#<yyyy-mm-dd>` with the retained run ID printed in the log. This targets that run even after midnight or the sprint ends; it does not create today's run. The summary date remains the run's start date in the configured timezone, including multi-day cutoffs. Unknown/post-restart IDs require manual record inspection. |

### Enable HTTP tracing

For Jira REST diagnostics, set `LOG_HTTP=true` in `.env` and restart. Instrumented axios requests print `method host path status latency` with credential redaction. This does **not** trace Microsoft Graph's fetch transport or MCP traffic; use their SDK diagnostics separately. Keep HTTP tracing off in production.

### Claim recovery

Live operations claim SharePoint records before sending external side effects.
Do not delete or reset a claim merely because a timer/card action was retried.

- **Standup creation:** `SMA_StandupSessions.RunKey` is indexed and unique
  (`<sprintId>#<UTC yyyy-mm-dd>`). `FanoutSnapshot` references a uniquely named
  JSON document in `SprintReports` that preserves assignments
  for an open run. `SMA_StandupDeliveries` tracks each reachable member with a unique
  `<standupId>#<UserAadId>` key: `pending` is retryable, `claimed` prevents competing
  sends, and `sent` blocks repeat delivery. Failures before sending or confirmed
  non-408 4xx rejections return to `pending`; an ambiguous send becomes `uncertain`.
  A crash or post-send persistence failure can leave `claimed`.
  Inspect Teams and logs before recovering `claimed`/`uncertain`: mark a confirmed
  delivery `sent`; reset to `pending` only after confirming no card was delivered.
  Do not delete the run or delivery claim. Legacy rows without a snapshot are not
  automatically resumed.
  At cutoff, failed/uncertain request delivery no longer prevents the summary
  or blocker follow-up. Missing responses remain missed; a failed send does not
  imply the member never installed the agent. Delivery records are not reset
  or falsely marked sent merely to finish the standup.
  Before upgrading an existing deployment, pause **all** agent workers and run
  `npm run setup:sharepoint` with the live site's configuration. The script
  validates distinct nonempty legacy Titles, backfills `RunKey` from `Title`,
  then enforces indexed uniqueness. Duplicate/mismatched legacy keys fail
  migration without modifying records; review and reconcile them manually.
  Setup also adds `FanoutSnapshot` and provisions the new delivery list.
  Keep the `SprintReports` library available: it now stores snapshot documents
  even though reports are sent inline. No new column migration is needed for
  document references; existing inline snapshots still restore. Do not edit or
  delete documents referenced by retained runs. A failed/competing run creation
  can leave an unreferenced upload; remove it only after confirming no session
  references it and no creation attempt remains in flight.
  Resume workers only after successful migration. No live setup is implied by
  building or testing this sample.
- **Sprint reports:** `SMA_SprintReportsDelivery.DeliveryKey` is unique and indexed.
  Sprint-close reports use `sprint-close:<sprintId>`; T-2 summaries use
  `sprint-summary:<sprintId>`. These claims are independent. `sent` blocks another report; `failed` permits a
  later retry. A crash or uncertain send can leave `claimed` indefinitely.
  An uncertain send also stops channel-to-DM fallback; a timeout or transport
  failure is not proof Teams rejected the report.
  An operator must inspect Teams and delivery logs first. Confirm a delivered
  report as `sent`; only after establishing that nothing was delivered should
  an authorized operator mark the record `failed` and retry.
  Both report kinds use the existing list schema; no new column migration is
  needed. When upgrading on the T-2 day, inspect Teams for summaries sent by an
  older version without a claim and record them as `sent` before enabling retries.
  Automatic sprint-close selection is a rolling end-date window
  (`SPRINT_REPORT_LOOKBACK_DAYS`, default 7), not a deployment cutoff: after a
  fresh deployment, a sprint that ended inside the window is still reported if it
  has no `sent` or `claimed` row. Sprints that ended earlier are never selected
  automatically; report them with `sprintId=<n>`.
- **Risk warnings:** `SMA_SprintRisks.RiskKey` is indexed and unique
  (`<sprintId>#<UTC-date>`). Delivery conditionally claims `pending` as `claimed`
  before sending, then records `delivered`. Pause workers and run
  `npm run setup:sharepoint` before upgrading an existing list; the migration
  checks for conflicting keys before backfilling and enforcing uniqueness.
  Confirmed failures can retry; uncertain sends or a persistence failure after
  sending remain `claimed`. Inspect Teams and delivery logs before recovery:
  mark an existing delivery `delivered` with `DeliveredUtc`; reset to `pending`
  only after confirming nothing was delivered. Forced alerts use separate
  UUID-suffixed keys and intentionally bypass the ordinary daily guard.
- **Standup responses:** `SMA_StandupResponses.ResponseKey` is indexed and unique
  (`<StandupId>#<UserAadId>`). The first accepted response wins. Replaying a card
  returns the original acknowledgement without repeating blocker mutations or
  Jira comments; response edits require a new standup, not resubmitting the card.
  Pause all workers and run `npm run setup:sharepoint` before upgrading an existing
  list. The script validates canonical, distinct response Titles and backfills
  `ResponseKey` before enabling uniqueness. Existing duplicates or mismatched
  identities stop migration before any response rows change; inspect and reconcile
  those records manually, then rerun. Do not delete accepted rows merely to retry.
- **Meeting booking:** `SMA_Blockers.State` is conditionally claimed from `open`
  to `booking`, then set to `booked` after a confirmed booking. An uncertain
  Calendar result, including malformed verification output, retains `booking`;
  it does not mark the blocker `booked`. Inspect that retained booking claim,
  Outlook, event details and invitees before recovery. Record an existing event as booked; reset to `open` for a new
  proposal only after verifying that no event/invitations were created.
  Booking uses the participant snapshot whose availability was approved; it
  does not pick a different helper after confirmation. The returned attendee
  count must match the deduplicated requested attendees before success is confirmed.
  Repeating a booked card returns an Outlook link built from the stored event ID,
  without creating another event; when no ID was recorded, inspect Outlook.
- **Standup finalization:** a failed finalization releases the in-memory session
  from `summarizing` back to `open`; it does not remain claimed.
  Preliminary roster lookup failures leave the session open and retryable.
  Finalization waits for already accepted response writes before snapshotting,
  and rejects new submissions once claimed.
  Inspect channel/DM delivery and persisted responses before using
  `/standup retry <standupId>` in the same process; the cutoff path can also retry.
  A process crash drops the session map. Triggering an open live run with a
  snapshot restores accepted responses and its cutoff timer; legacy runs and
  partially delivered summaries still require inspection before recovery.
  For multipart summaries, acknowledged parts and the destination are retained
  in process. Retries resume at the next part and do not switch destinations
  after partial delivery when the failed part was confirmed rejected.
  A timeout, transport failure or 5xx after any part starts sending retains
  the destination and blocks automatic fallback and replay, even on the first
  part. Inspect Teams and delivery logs before manual recovery or restart;
  uncertainty checkpoints remain process-local. Splitting very long
  Markdown across continuations may affect formatting, not the retained text.

## Deploy to Azure

Recommended target: **Azure App Service (Node 22 or later) + Azure Functions timers**.

> **Deployment limitation:** These steps deploy the host, not a fully working live SharePoint integration. The current runtime authenticates SharePoint through the developer's local `.mstoken-cache.json`. Without a replacement production authentication flow, SharePoint-backed standups, roster, blocker and reporting operations on App Service fail with `No cached Microsoft account found…`. This sample does not implement that replacement.
>
> **Never upload `.mstoken-cache.json`**, `.env`, or other developer credentials. The cache contains unencrypted refresh tokens with broad delegated SharePoint/file permissions and `offline_access`; copying it to App Service is not a supported authentication solution. A `.gitignore` entry does not guarantee that deployment tools exclude the file. Deploy only from a clean staging directory and inspect the deployment package before uploading.

Minimum runtime configuration:

- Azure App Service (Linux, Node 22 LTS). Set `WEBSITES_PORT=3978`.
- Configure application settings explicitly; do **not** copy the local `.env` blindly. Required cloud overrides: `NODE_ENV=production`, `HOST=0.0.0.0`, and a nonempty random `INTERNAL_TRIGGER_TOKEN`. Supply live Jira, Graph, LLM and hosting/auth connection settings securely; never commit secrets.
- Every environment other than explicit `NODE_ENV=development` requires a
  nonempty hosting `connections__service_connection__settings__clientId` at
  startup, including staging, test and an unset `NODE_ENV`.
- Health check path: `/api/health`.
- Always-On: enabled for the long-lived agent. Use the sibling [`azure-functions/`](azure-functions) package for timer triggers and set `LOCAL_CRON=false` on the agent so only one scheduler is active.
- Production Graph authentication must be implemented before using SharePoint-backed features. Do not copy the developer cache into a vault as a substitute for a separately authorized production identity; choosing and implementing that flow is outside this sample.

Example deployment commands (replace placeholders; no deployment validation is implied):

```powershell
# Build in the scenario folder, then prepare a clean deployment staging directory.
npm run build
# Run from that staging directory only, after inspecting it for credentials.
az webapp up --name <app-name> --resource-group <rg> --runtime "NODE|22-lts"
```

Wire the Function App to point at your App Service:

```powershell
# From the sibling azure-functions folder
func azure functionapp publish <func-app-name>
```

Set `AGENT_CALLBACK_URL=https://<your-agent-host>` (base URL, without `/api/messages`) and the same nonempty `INTERNAL_TRIGGER_TOKEN` on the Function App so its timers can call `/api/internal/*`. Leave `WEBSITE_TIME_ZONE` unset: timer expressions are UTC. Both schedulers run daily Warn, mid-sprint summary and sprint-close checks, each with its own eligibility gate.

## Known limitations

- **MSAL token cache is unencrypted on disk** (`.mstoken-cache.json`, git-ignored). Local development only; never upload it. Deployed SharePoint features fail until a separate production authentication flow is implemented (see [Deploy to Azure](#deploy-to-azure)).
- **`GRAPH_CLIENT_ID` defaults to the well-known "Microsoft Graph Command Line Tools" public client** when blank/unset. This avoids creating an app for local sign-in, not tenant policy or admin consent. Register your own public client for a real deployment.
- **Single-team by design.** The sample assumes one scrum team per process (single project key, single board, single channel). Multi-team support (per-team config, isolated Jira credentials, sharded timers) is called out as future work in [`docs/design.md#12-known-limitations--hardening-roadmap`](docs/design.md#12-known-limitations--hardening-roadmap).
- **Proactive DMs require prior interaction.** Every squad member must have said "hi" to the agent at least once so their conversation reference is captured in `SMA_TeamMembers`.
- **Use one scheduler and one agent process for standups.** Live daily creation and per-member request delivery use unique durable claims after schema migration; mock guards remain process-local. Open live snapshots can restore accepted responses and cutoff timers on retry, but active aggregation/finalization are not coordinated across replicas. Set `LOCAL_CRON=false` once the Function is deployed.
- **Report delivery claims are separate from standup state.** Live mode uses `SMA_SprintReportsDelivery` with distinct per-sprint keys for sprint-close and T-2 reports. A crash or uncertain send leaves a `claimed` record requiring operator verification; it is not automatically replayed. A confirmed delivery failure can be retried. Force options bypass timing gates, not delivery claims.

## Support

- Issues, questions, feedback: [GitHub Issues](https://github.com/microsoft/Agent365-Samples/issues)
- SDK docs: [Microsoft Agent 365 Developer documentation](https://learn.microsoft.com/en-us/microsoft-agent-365/developer/)
- Security: see the repo-root [`SECURITY.md`](../../SECURITY.md)

## Contributing

This project welcomes contributions and suggestions. Most contributions require you to agree to a Contributor License Agreement (CLA) declaring that you have the right to, and actually do, grant us the rights to use your contribution. For details, visit <https://cla.opensource.microsoft.com>.

When you submit a pull request, a CLA bot will automatically determine whether you need to provide a CLA and decorate the PR appropriately (e.g., status check, comment). Simply follow the instructions provided by the bot. You will only need to do this once across all repos using our CLA.

This project has adopted the [Microsoft Open Source Code of Conduct](https://opensource.microsoft.com/codeofconduct/). For more information see the [Code of Conduct FAQ](https://opensource.microsoft.com/codeofconduct/faq/) or contact [opencode@microsoft.com](mailto:opencode@microsoft.com).

## Trademarks

*Microsoft, Windows, Microsoft Azure and/or other Microsoft products and services referenced in the documentation may be either trademarks or registered trademarks of Microsoft in the United States and/or other countries. The licenses for this project do not grant you rights to use any Microsoft names, logos, or trademarks. Microsoft's general trademark guidelines can be found at <http://go.microsoft.com/fwlink/?LinkID=254653>.*

## License

Copyright (c) Microsoft Corporation. All rights reserved.

Licensed under the MIT License — see the repo-root [`LICENSE.md`](../../LICENSE.md) for details.
