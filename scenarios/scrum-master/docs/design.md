# Scrum Master autopilot — Design

Architecture, per-flow sequences, module responsibilities, and extension
points for the `scrum-master` scenario sample.

> 🔧 For setup and operational instructions, see [`../README.md`](../README.md).

## Contents

1. [Design principles](#1-design-principles)
2. [System context](#2-system-context)
3. [High-level component diagram](#3-high-level-component-diagram)
4. [Runtime model](#4-runtime-model)
5. [The seven flows](#5-the-seven-flows)
6. [Data model](#6-data-model)
7. [Auth model — delegated Graph only](#7-auth-model--delegated-graph-only)
8. [Determinism boundary — where the LLM lives](#8-determinism-boundary--where-the-llm-lives)
9. [Concurrency, idempotency, and dedup](#9-concurrency-idempotency-and-dedup)
10. [Observability](#10-observability)
11. [Extension points](#11-extension-points)
12. [Known limitations + hardening roadmap](#12-known-limitations--hardening-roadmap)

---

## 1. Design principles

Every design decision below reflects one or more of these six principles:

1. **Deterministic-first.** Everything a Scrum Master depends on (which
   transition to apply, when to warn, which helper to match, what a report
   contains) is TypeScript, not the LLM. Ceremony LLM calls are gated to the two
   places where language understanding is genuinely required: free-text
   Q&A (`answer.ts`) and the MCP calendar tool loop (`calendar.ts`).
   Email notifications separately use a tool-less model to summarize and draft.
2. **Card actions must never double-fire.** Teams and the A365 platform
   enforce a short SLA on card-shaped Invoke and Message activities. Standup
   submits validate the local assignment, send a non-success recording ack,
   and defer the response claim, blocker writes and Jira comments with
   `setImmediate`. The submitted card arrives proactively only after recording
   succeeds. The agent entry path also defers token warming and roster-reference
   refresh for standup submits; neither blocks that acknowledgement. SDK
   authentication still runs before the handler. Other handlers defer selected long operations such as booking;
   authorization and some lookups still run inline. There is no universal
   sub-200 ms acknowledgement guarantee.
3. **Graceful degradation, never a crash.** Every scheduled path is wrapped
   in `try/catch`; process-level `unhandledRejection` /
   `uncaughtException` handlers ([`index.ts`](../src/index.ts)) keep the
   server alive even if the connector 502s on an outbound Activity.
4. **Explicit delegated Graph identities.** SharePoint and user lookup
   use a device-code token cached to `.mstoken-cache.json`; provisioning
   and runtime share `GRAPH_SCOPES`. Email retrieval separately uses the
   agentic auth handler's delegated `Mail.Read` token for the agent's
   mailbox, requiring consent on the blueprint. Neither path uses an
   application-permission Graph client. See §7.
5. **SharePoint records with explicit process-local limits.** Live roster,
   response, blocker and report-delivery records live in `SMA_*` lists.
   Standup fan-in, cutoff timers, completed daily session records and Q&A
   history are in-memory. An open live run can restore assignments, accepted
   responses and its cutoff from the durable snapshot on retry, but active
   aggregation/finalization are not coordinated across processes. Mock mode
   uses in-memory services rather than durable SharePoint.
6. **Jira is the source of truth for issue state.** The agent writes back
   via comments and transitions but never invents data. Every LLM reply is
   grounded through a Jira tool call — no hallucinated status.

## 2. System context

```mermaid
flowchart LR
    Users[Squad + SM<br/>Microsoft Teams]
    Timer[Azure Function timer<br/>OR in-process node-cron]
    subgraph Agent[Scrum-master agent — Node/Express]
        Router[agent.ts router]
    end
    Jira[(Jira Cloud<br/>REST v3 + Agile 1.0)]
    SP[(SharePoint<br/>SMA_* lists + SprintReports)]
    MCP[Agent 365 MCP<br/>Calendar tool server]
    LLM[Azure OpenAI / OpenAI<br/>gpt-4o]

    Users <--> Router
    Timer --> Router
    Router --> Jira
    Router --> SP
    Router --> MCP
    Router --> LLM
    LLM -.tool call.-> Jira
    LLM -.tool call.-> MCP
```

- **Users** interact only through Teams (DM and channel).
- **Jira Cloud** is the source of truth for issue state; the agent writes
  comments + transitions.
- **SharePoint** is the source of truth for scenario-specific state
  (roster, standup sessions, blockers, helpers) via delegated Graph.
- **MCP Calendar** creates the unblock meeting on the agent's own mailbox
  so no delegated user-calendar consent is required.
- **LLM** is used for grounded Q&A, MCP tool loops, and tool-less email drafting.

## 3. High-level component diagram

```mermaid
flowchart TB
    subgraph Express
        HTTP[POST /api/messages<br/>JWT-guarded]
        Internal[POST /api/internal/*<br/>x-internal-token]
        Health[GET /api/health]
    end
    HTTP --> Adapter[CloudAdapter]
    Adapter --> App[agentApplication]

    subgraph Router[agent.ts — verb + prefix routing]
        Slash[/standup · /config channel · /help/]
        Cards[standup.* · reconcile.* · blocker.* · meeting.*]
        Free[free-text → answer.ts]
    end
    App --> Router

    subgraph Handlers[src/handlers/*]
        H1[standup.ts]
        H2[reconcile.ts]
        H3[chase.ts]
        H4[warn.ts]
        H5[answer.ts]
        H6[sprint-summary.ts]
        H7[report.ts]
        H8[config.ts]
    end
    Router --> Handlers

    Internal --> H1
    Internal --> H4
    Internal --> H6
    Internal --> H7

    subgraph Services[src/services/*]
        Jira[jira.ts + jira-tool.ts + issue-labels.ts]
        SP[sharepoint.ts + team-roster.ts]
        Graph[graph.ts]
        Proactive[proactive.ts]
        Cal[calendar.ts]
        Helper[helperMatcher.ts]
        Session[session-store.ts]
    end
    Handlers --> Services

    subgraph Cron[src/cron/local-scheduler.ts]
        S1[STANDUP_CRON → standup]
        S2[NIGHTLY_CRON → warn + mid-sprint summary + close report]
    end
    Cron --> Handlers
```

The scheduler shares **state** (SharePoint lists + `session-store`) with the
message handlers but not code. They only touch each other through those stores.

## 4. Runtime model

### 4.1 Boot sequence

`src/index.ts` runs, in order:

1. `configDotenv()` — populate `process.env`.
2. Install the scenario level-based logger and axios HTTP tracing
   (`LOG_LEVEL` and `LOG_HTTP`).
3. `printStartupBanner()` — one-shot config summary so misconfig is loud.
4. Register `unhandledRejection` + `uncaughtException` process handlers.
5. Import `agent.ts`, which wires the router.
6. Mount `/api/health` (unauthenticated), `/api/internal/*` (shared-secret
   guarded), then the JWT middleware, then `/api/messages`.
7. Validate schedule bounds and required live Jira settings before binding;
   configuration errors terminate startup nonzero, even when local cron is
   disabled. Validation is local and does not probe Jira or SharePoint.
8. Bind to `PORT` (default `3978`), then start the local scheduler if enabled.

### 4.2 Every user turn

1. Teams POSTs an Activity to `/api/messages`.
2. `authorizeJWT` validates the token except when `NODE_ENV=development`.
   That development bypass is for local testing, not public hosting. Every
   other environment must supply a nonempty hosting client ID before startup.
3. `CloudAdapter.process` unpacks the activity, calls `agentApplication.run(context)`.
   Express receives the processing promise, including activity-validation rejections.
4. The router in [`agent.ts`](../src/agent.ts):
   - Captures the sender's `ConversationReference` into
     `SMA_TeamMembers.ConversationRef` (idempotent), so future proactive
     DMs can reach them.
   - Sniffs whether the activity is a card submit (`activity.value.action`).
   - If **card submit** → routes by `action` prefix (`standup.*`,
     `reconcile.*`, `blocker.*`, `meeting.*`).
   - If **slash command** → routes to
     [`handlers/commands.ts`](../src/handlers/commands.ts).
   - Otherwise → free-text goes to
     [`handlers/answer.ts`](../src/handlers/answer.ts) for grounded Q&A.

### 4.3 Every scheduled tick

`local-scheduler.ts` fires `node-cron` jobs (dev only — set `LOCAL_CRON=false`
in prod and use the sibling `azure-functions/` package). Each cron callback
hits the same handler as the equivalent internal HTTP endpoint, so the two
paths invoke the same ceremony handlers. Both evaluate cron expressions in
**UTC**; `TIMEZONE` is used for local-date gates, labels and meeting-slot
searches, not cron evaluation. The nightly paths run Warn, mid-sprint summary
and sprint-close checks. Use only one scheduler; shared handlers do not
provide a cross-process standup lock.

## 5. The seven flows

### 5.1 Standup (MVP 1)

```mermaid
sequenceDiagram
    participant Trigger as /standup or STANDUP_CRON
    participant Standup as handlers/standup.ts
    participant Roster as SMA_TeamMembers
    participant Jira as jira.ts
    participant Sessions as In-memory standup session + SharePoint records
    participant DM as proactive.ts → each member
    participant Sub as handleStandupSubmit
    participant Sum as summarizeStandup

    Trigger->>Standup: triggerStandup()
    Standup->>Roster: list active members
    Standup->>Jira: getActiveSprint + searchSprintIssues
    Standup->>Sessions: open process-local session + persist live session record
    Standup->>DM: send request card per member with their tasks
    DM-->>Sub: user submits card {items:[{issueKey,update,blocker?}]}
    Sub->>Sessions: write SMA_StandupResponses row
    Sub->>Jira: addComment per issue with the update
    Sub->>Sum: if expected==received, summarize
    Sum->>Sessions: mark state=summarized
    Sum-->>Sum: build summary card + post to configured channel
```

Standup id = `<sprintId>#<UTC yyyy-mm-dd>`. Completed daily records remain
in-memory in the agent process, preventing a later trigger there from
re-sending the day's cards. Live startup also atomically claims the unique
SharePoint `RunKey` and assignment snapshot before fan-out, after existing-list
migration. Per-member delivery claims resume confirmed failures without replaying
sent cards. Open live snapshots restore accepted responses and cutoff timers
on retry. Mock mode uses
an in-memory roster and binds the first personal Playground caller to Alex;
it needs no SharePoint or LLM credentials for `/standup`.
Mock triggers without an initiating turn context (cron/HTTP) skip before
creating the daily session; mock delivery never uses live hosting credentials.
Deferred mock replies and cutoff summaries use the originating adapter,
anonymous identity and saved conversation reference to create fresh continuation
contexts; the original inbound turn's revocable proxy is never retained.
Summary activities are measured as serialized UTF-8, including SDK conversation
envelope fields, and capped at 90,000 bytes. Oversized summaries become numbered
cards with repeated headers; long cells continue losslessly across cards and
blocker mentions remain attached. Impossible envelope/mention sizes fail closed.
Acknowledged-part progress is retained with the destination in process, so a
retry resumes instead of resending earlier parts after confirmed rejection.
Fallback to the SM is allowed only before sending or after a confirmed non-408
4xx rejection, and only if no earlier part was acknowledged. A timeout,
transport failure or 5xx during any part pins the destination, marks delivery
uncertain and blocks automatic fallback/replay. Partial or uncertain delivery
rejects later submissions. Progress and uncertainty are not reconstructed after
restart; inspect Teams and delivery logs before manual recovery or restart. Very long
Markdown may lose formatting across continuations, but response text is retained.
Jira Story-to-Epic relationships do not count as subtask parents: `parentKey`
is populated only when Jira's `issuetype.subtask` is true, so inherited
subtasks of epic-backed Stories remain eligible for standup fan-out.

Submissions fail closed before writes unless the open in-memory session exists,
the authenticated caller is an expected responder, and every submitted issue key
belongs to their server-side assignment. The claimed assignee must match the
caller; `DEMO_MODE` never bypasses authorization. Unknown/post-restart sessions
cannot accept updates via a client-provided standup ID.

### 5.2 Reconcile (MVP 2)

Free-text updates are classified by a deterministic phrase table in
[`handlers/reconcile.ts`](../src/handlers/reconcile.ts). Exactly one status
candidate must match, and a blocker or negation keeps the issue unchanged.
Every target requires an affirmative assertion rather than a question, plan or
conditional statement. `Done` additionally requires a whole-statement assertion from a finite grammar,
such as `Done`, `I have completed it`, `The issue is closed`, or `Ready to close`.
Arbitrary prose containing a completion keyword is not proof: questions,
conditional plans, partial completion and unseen negative phrasings such as
`Unable to get this done` leave Jira unchanged. This intentionally favors missed
automation over an incorrect completion transition.

| Target | Trigger patterns (case-insensitive) |
|---|---|
| `Done` | Whole-statement completion assertions using `done`, `completed`, `finished`, `merged`, `shipped`, `deployed`, `closed`, or `ready to close`; optional supported subject/object, no arbitrary trailing prose |
| `In Review` | `in review`, `code review`, `pr up`, `pull request`, `reviewing`, `waiting for/on review` |
| `In Progress` | `started`, `starting`, `began`, `beginning`, `kicked off`, `working on`, `in progress`, `picked up`, `am/i'm/now implementing/building/coding/writing` |

A blocker toggle on any item forces `unchanged`. Any classifier output that
maps to a **safe forward step** on `To Do → In Progress → In Review → Done`
auto-applies. Inferred backwards/skipped steps that Jira offers a transition for
become a confirm card DM to the SM, who approves per-row and clicks **Apply approved**.
Targets the workflow has no transition for (for example `In Review` on Jira's
default To Do / In Progress / Done board after "PR is up") are never queued for
approval because they could not be applied. They are listed as manual Jira
follow-ups on the standup summary card itself (so they are delivered and retried
with the summary, not in the best-effort board message), and as information-only
rows (no approval toggle) when an approval card is sent for other changes.
The safe-step decision uses a fresh Jira issue read rather than the status
cached when the standup started; a changed board cannot silently turn a
previously safe step into a skip.
Every submitted issue is read for summary status independently of inference,
including blocked responses and ambiguous prose that authorize no transition.
Successful reads refresh the snapshot; failed reads are recorded as per-issue
reconciliation errors without authorizing writes.
Approval roster lookup or card delivery failures are logged separately and do
not discard completed board changes; the summary still reflects applied transitions.
Proposed changes and approval delivery are tracked separately. The follow-up
announces an approval DM only after successful delivery; otherwise it explicitly
warns of pending approvals that must be reviewed manually in Jira, including
when no automatic transitions were applied.
Unrecognized/ambiguous text remains unchanged; no transition is guessed. The
LLM is *not* involved in reconcile — a demo run has 100 % deterministic
behaviour on this path.

The card carries `standupId`, a unique `proposalId`, and approval toggles. The server requires
the SM's AAD object id and looks up its pending proposal (24-hour TTL);
issue keys and transitions are not trusted from the submission. Apply/skip
consumes that proposal. Apply reserves it before acknowledgement to prevent
concurrent duplicate writes. If acknowledgement fails before Jira work is
queued, the still-valid proposal is restored (without replacing a newer
proposal), so the SM can retry the same card. Expired proposals are not restored.
Every replacement has a new proposal ID bound to its exact transition snapshot.
Older cards cannot apply or skip a newer proposal, even for the same issue and
standup. Replayed, expired, missing-ID or post-restart submissions fail closed
and require a new proposal. Late delivery or acknowledgement failures from an
older proposal cannot clear or restore a replacement, including a consumed one.
Before applying a saved approval, the handler rereads the issue. An already-achieved
target is reported as unchanged; a status different from the card's source status
requires a fresh approval even if Jira still offers the saved global transition.

### 5.3 Chase (MVP 3)

Every blocker/meeting action checks the caller's configured `SM` role on the
server. Slot lookup verifies the blocker ID and issue key together. The picker
targets a specific standup's blocker episode. Later standups create separate
rows for the same issue, leaving prior meeting IDs and booking claims intact;
an earlier booked meeting cannot disable the new episode's actions. The picker
contains only a random proposal ID and the selected slot; the server retains the
blocker, authorized approver and offered slots for 30 minutes. Book/cancel consumes
the proposal once. Forged, expired and post-restart proposals require new slots.
Booking rechecks the SM role and blocker state before any calendar side effect.
Only future, correctly ordered 30-minute slots are offered. The selected start
must remain in the future at submission, after roster/helper lookups, and inside
the proactive callback immediately before creating the event. An elapsed slot
produces an explicit request for fresh availability, never a backdated invitation.
If it elapses while acquiring the claim or starting the proactive turn, the
unused `booking` claim is conditionally released back to `open`.

Booking uses a conditional SharePoint state claim, `open → booking → booked`,
so repeated submissions cannot independently create the same meeting.
Uncertain calendar failures retain the claim rather than inviting twice.
A malformed verification response leaves the blocker in `booking`, not `booked`.
An operator must inspect that retained booking claim and verify Outlook/event
delivery before reopening a blocker or retrying; see
[`Claim recovery`](../README.md#claim-recovery).

```mermaid
sequenceDiagram
    participant Sub as standup submit with blocker
    participant Chase as handlers/chase.ts
    participant Helper as helperMatcher.ts
    participant Roster as SMA_HelperRoster
    participant SM as Scrum Master DM
    participant Owner as Owner DM
    participant Cal as calendar.ts + MCP
    participant Blockers as SMA_Blockers

    Sub->>Blockers: create row (state=open)
    Sub->>Chase: send blocker escalation card to SM
    SM->>Chase: click "Propose unblock meeting"
    Chase->>Helper: match keywords → helper
    Helper->>Roster: keyword lookup
    Chase->>Cal: findMeetingTimes(3 slots)
    Cal->>Cal: MCP tool loop (LLM constrained by Zod schema)
    Cal-->>Chase: [slotA, slotB, slotC]
    Chase->>SM: meeting-propose card
    SM->>Chase: click "Book it" with chosen slot
    Chase->>Cal: mcp_CalendarTools.book_meeting
    Chase->>Blockers: state=booked, MeetingEventId=<id>
    Chase->>Owner: DM the meeting invite confirmation
    Chase->>SM: DM the meeting invite confirmation
```

The event is created on the **agent's own** mailbox; SM + owner + reporter
are attached as attendees and receive Teams meeting invitations. No
delegated user-calendar consent is required.

Each availability or booking operation owns the fresh MCP wrappers created by
A365 registration. It closes all registered servers on success or failure,
including partial registration/connection failure; it does not close the Q&A
client's servers or reuse a previous calendar operation's transport. Cleanup
failures are logged without masking the original error or a confirmed booking.
Empty availability remains empty; lookup failures propagate without invented slots.
Only read-only availability may reconnect and replay on session loss. Booking
never replays its creation prompt: an event may already have been created before
a later SDK iteration failed. Its server-side proposal freezes the helper and
deduplicated participant set checked for availability. Booking reuses that
snapshot and confirms success only when the returned attendee count matches
the requested invitees; incomplete or uncertain results require manual Outlook
verification while retaining the booking claim.

### 5.4 Warn (MVP 4)

`handlers/warn.ts` is called by `NIGHTLY_CRON` (or the internal
`nightly-check` endpoint). Sprint is flagged **at risk** when both hold:

```
progressPct         >= WARN_SPRINT_PROGRESS_PCT     (default 0.50)
pointsInToDo / total >= WARN_TODO_PCT               (default 0.40)
```

If story points are missing on any issue, the check falls back to item
counts. Points are used only when every included issue has a valid estimate
and their total is positive; unestimated work is never silently zeroed.
Daily warnings use an indexed unique `SMA_SprintRisks.RiskKey` =
`<sprintId>#<UTC yyyy-mm-dd>` and conditionally claim delivery before sending.
Concurrent ordinary requests cannot send the same warning. Forced alerts
append a UUID and deliberately bypass daily suppression.

### 5.5 Answer (MVP 5)

```mermaid
sequenceDiagram
    participant User as User DM
    participant Answer as handlers/answer.ts
    participant Hist as conversation/caller history<br/>(tenant, channel, audience and thread scoped)
    participant Agent as OpenAI Agents SDK
    participant Tools as jira-tool.ts
    participant Jira as jira.ts

    User->>Answer: "what's the status of Task-14?"
    Answer->>Hist: getHistory(conversationScope, userAadId) — last 8 turns
    Answer->>Agent: run(agent, [...hist, {role:user, content}])
    Agent->>Tools: jira_get_issue({key:"Task-14"})
    Tools->>Jira: getIssue("EDP-14")  (Task-N ↔ PROJ-N via issue-labels.ts)
    Jira-->>Tools: {key, summary, status, assignee, points, url}
    Tools-->>Agent: cleaned + relabelled to "Task-14"
    Agent-->>Answer: finalOutput
    Answer->>Hist: saveHistory(...history + assistant reply, cap 8)
    Answer-->>User: grounded reply
```

Tools available to the agent: `jira_get_issue`, `jira_list_sprint_issues`,
`jira_get_issue_comments`. Sprint-wide data includes inherited subtasks: the list tool expands
top-level sprint issue keys with `getSprintSubtasks` and deduplicates all
returned issues by key. Failed expansion propagates rather than reporting
a partial sprint as complete. Caller-and-conversation-scoped history means follow-ups
like *"provide more details"* or *"and the assignee?"* resolve against
the last discussed task in the same conversation. Missing scope identifiers
disable history retention. The shared Jira read boundary restricts issue,
comment and collection results to the configured project.

### 5.6 Mid-sprint RAG (MVP 6)

`handlers/sprint-summary.ts` is called by the internal
`sprint-summary?force=true` endpoint or the nightly scheduler's T-2 check. Every task is
classified:

- **RED** — `dueDate < today` and work is not complete
- **AMBER** — `dueDate <= today + AMBER_WINDOW_DAYS` and work is not complete
- **GREEN** — otherwise

The T-2 and sprint-close reports share completion detection: category `done`
means complete regardless of the display name (`Closed`, `Resolved`, etc.).
Only issues without a status category fall back to the exact `Done` label.
This rule drives RAG/SLA, completed/pending sections and returned counts.

The output is a prioritised markdown table posted inline to the configured
channel — no attachments, no SharePoint upload.
Story metrics count actual Jira Stories. Executable work includes standalone
Tasks/Bugs and subtasks, deduplicated by issue key; the presence of a subtask
must not hide an unrelated overdue Task from the RAG table.
The completed-task table displays due dates only; it does not claim completion
was on time because Jira completion timestamps are not collected here.

This path claims the unique `SMA_SprintReportsDelivery.DeliveryKey`
`sprint-summary:<sprintId>` before sending. Concurrent, repeated and forced calls
skip an existing `sent` or `claimed` delivery; confirmed failures become `failed`
and can be conditionally reclaimed. Uncertain sends and post-send persistence
failures retain `claimed` for operator inspection, never automatic replay.
The claim is separate from `sprint-close:<sprintId>`. Successful checks are not
rolled back when another nightly check fails. Thrown errors and returned report
delivery errors produce HTTP 500 with `ok: false`; eligibility skips without an
error remain successful. The direct summary endpoint also returns HTTP 500 for
a returned delivery error.

### 5.7 Sprint close (MVP 7)

Completion metrics, returned counts and follow-up actions use Jira's `done`
status category, so terminal names such as `Closed` are not treated as open.
Legacy/mock issues without a category retain the exact-`Done` fallback.

`handlers/report.ts` builds a management-ready markdown message
(completed user stories, deliverables, deployments, demo highlights,
release notes, action items table, sprint metrics table) and posts it
inline to the channel. Live mode uses `SMA_SprintReportsDelivery`, keyed by
`sprint-close:<sprintId>`, with an indexed, uniqueness-enforced key and conditional
claim updates. A recorded successful delivery prevents nightly re-posts;
`force` bypasses the end-date gate, not the delivery guard. This is not a
transaction spanning SharePoint and Teams: a crash after a send but before
recording success requires operator review rather than assuming exactly-once
delivery. An ambiguous/crashed claim stays `claimed` without automatic expiry;
an explicit delivery failure is marked `failed` and may be retried. Mock
mode's delivery records are in-memory.
Demo highlights and release-note improvements quote completed Jira summaries
with issue links. Keyword matches categorize work; they do not establish
accessibility compliance, successful deployment, test coverage or production
impact.
Blocker metrics and retrospective suggestions use only rows whose `StandupId`
belongs to the selected sprint, not the site's accumulated blocker history.
Automatic selection checks ended active and closed sprints newest-first, limited
to a rolling window of sprints whose end date falls within
`SPRINT_REPORT_LOOKBACK_DAYS` (default 7) of now. This is not a deployment
epoch: a sprint that ended inside the window is still selected after a fresh
deployment when it has no `sent` or `claimed` row. Sprints that ended before the
window are never selected automatically, which also keeps per-run delivery
lookups bounded as the board ages. Within the window it skips
existing `sent`/`claimed` records before choosing an unreported or explicitly
failed candidate; older sprints, including failures that aged out of the window,
are reported only on request with an explicit `sprintId`. The selected candidate must still acquire the
durable delivery claim before sending. Both report handlers return failed send
details in `error`/`note`, log them and retain `uploaded: false` if fallback fails.
For both report kinds, fallback and automatic retry are allowed only before sending
starts or after a confirmed rejection (HTTP 4xx other than 408). A transport
failure, timeout or server error after sending starts is uncertain: no second
destination is attempted and the claim remains `claimed`. A successful send
followed by persistence failure also retains its claim. Inspect Teams and
delivery logs before manual recovery, rather than automatically replaying it.

## 6. Data model

Live persistent records live in SharePoint; session aggregation and Q&A
history remain process-local. Complete column-level reference:
[`sharepoint-schema.md`](./sharepoint-schema.md). Summary:

| List | Purpose | Idempotency key |
|---|---|---|
| `SMA_TeamMembers` | Roster | `AadObjectId` |
| `SMA_TeamsConfig` | Configured channel per team | `TeamId#ChannelId` |
| `SMA_StandupSessions` | One row per standup run | `<sprintId>#<date>` |
| `SMA_StandupResponses` | One row per (standup, user) | `<StandupId>#<UserAadId>` |
| `SMA_Blockers` | One row per flagged blocker | `<StandupId>#<issueKey>` |
| `SMA_SprintRisks` | One row per Warn firing | `<sprintId>#<date>` |
| `SMA_HelperRoster` | SME topics for chase | `Title` (topic) |
| `SMA_SprintReportsDelivery` | Sprint-close and T-2 claim/delivery status (`claimed` / `sent` / `failed`) | Unique `DeliveryKey = sprint-close:<sprintId>` or `sprint-summary:<sprintId>` |

## 7. Auth model — delegated Graph only

The reporting destination is deployment-scoped: `/config channel` requires a
configured SM and a Teams channel in `SMA_ALLOWED_TEAM_ID`. Missing configuration
or a foreign team is denied before modifying `TeamsConfig`. Roster `Role=SM`
assignments and this team setting must be managed by trusted deployment operators.

- **Microsoft Graph (SharePoint + user lookup)** — MSAL device-code flow
  in [`services/graph.ts`](../src/services/graph.ts), scopes
  `Sites.ReadWrite.All`, `Sites.Manage.All`, `Files.ReadWrite.All`,
  `User.Read`, `offline_access`. Tokens cached to `.mstoken-cache.json`.
  `GRAPH_CLIENT_ID` defaults to the well-known **Microsoft Graph Command
  Line Tools** public client id (`14d82eec-204b-4c2f-b7e8-296a70dab67e`)
  when blank/unset. This avoids local app registration, not tenant policy
  or delegated-permission consent. Register your own public client for a
  real deployment.
- **Microsoft Graph (email retrieval)** — the agentic auth handler
  exchanges a separate delegated `https://graph.microsoft.com/Mail.Read`
  token to read `/me/messages/{id}` in the agent's mailbox. Grant and
  consent `Mail.Read` on the agent blueprint's connection before enabling
  email notifications. This token is not the SharePoint user's device-code
  token; `Mail.Read` is not in `GRAPH_SCOPES` or its local cache.
- **Jira Cloud** — Basic auth with `email:apiToken`. Token from
  [id.atlassian.com/manage-profile/security/api-tokens](https://id.atlassian.com/manage-profile/security/api-tokens).
- **Azure OpenAI / OpenAI** — API key from `.env`.
- **MCP Calendar** — Agent 365 platform provides the identity; the sample
  wraps it through [`services/calendar.ts`](../src/services/calendar.ts).

**No application-permission Graph client.** SharePoint/user lookup use the
signed-in user's identity; email retrieval uses the agent's delegated mailbox
identity. The device-code sign-in provisions only the SharePoint/user-lookup
path; email additionally requires the blueprint's delegated `Mail.Read` grant
and consent. Delegated scopes can require admin consent under tenant policy.

## 8. Determinism boundary — where the LLM lives

| Path | LLM? | Why |
|---|---|---|
| Standup card generation | No | Card is templated from Jira sprint data |
| Reconcile classifier | No | Keyword regex table |
| Chase — helper matching | No | Keyword regex over `SMA_HelperRoster` |
| Chase — calendar tool loop | Yes | MCP tools invoked by LLM; output Zod-validated |
| Warn thresholds | No | Pure arithmetic on sprint state |
| Q&A (Answer) | Yes | Free-text intent + tool selection |
| Email notification | Yes | Direct Graph read, then isolated tool-less summarization and drafting |
| Mid-sprint RAG | No | Rule-based due-date classifier |
| Sprint close report | No | Deterministic markdown template over Jira data |

Chase calendar, Q&A, and email drafting depend on model output. Email retrieval
uses the agentic auth handler with Graph `Mail.Read` to GET only the notified
message; it never uses the SharePoint user's cached credentials. Grant that
delegated scope to the agent blueprint before using email notifications.
Email content is passed only to an agent with no tools, MCP servers, or handoffs.
The host sends the draft through the notification response, not a model-selected
mail-send action. The optional `SMA_ANSWER_DISABLED=true` generic assistant is
also model-driven and is never used for inbound email.

## 9. Concurrency, idempotency, and dedup

- **Request fan-out is resumable.** A frozen assignment snapshot is persisted
  as a uniquely named JSON document in `SprintReports` before claiming the daily
  run or sending. The run's `FanoutSnapshot` stores a versioned drive/item reference,
  avoiding the SharePoint text-column limit; legacy inline snapshots remain readable.
  Failed document uploads stop creation. Missing or invalid documents stop recovery
  explicitly. Competing attempts cannot overwrite one another's snapshot.
  Each reachable member has a unique
  delivery row conditionally claimed before sending. Confirmed failures remain
  pending and return HTTP 500; retries resume only those members, also after restart.
  Sent rows are not replayed. An accepted response proves receipt and skips that
  member's request without rewriting their durable delivery claim. Everyone
  responding therefore allows early finalization even after an uncertain send.
  Otherwise, claimed/uncertain sends require operator verification, not replay.
  Before cutoff, finalization waits for successful request fan-out or accepted
  responses from those recipients. At cutoff, missing responders are reported missed and
  accepted responses can be finalized despite undelivered requests. No new
  request send starts after cutoff, including a proactive turn acquired after
  the deadline. Pending/uncertain claims are retained, not replayed or marked sent.
  This applies to timers, daily triggers and explicit recovery after restart.
  Open snapshots restore accepted responses and rearm the cutoff; legacy runs
  without a snapshot require manual inspection.
- **Mock blocker follow-up stays local.** The captured anonymous Playground
  adapter callback used for request/summary delivery also sends owner and SM
  blocker notifications on fresh SDK contexts. Live mode retains authenticated
  proactive routing and ignores the local callback.
- **Trigger coalescing is operation-scoped.** Concurrent daily starts share
  initialization; explicit recovery requests share work only for the same retained
  standup ID. A pending daily start cannot consume a prior-run recovery request,
  and different retained runs can recover independently. In-flight entries are
  released after success or failure.
  Restoration also shares one in-flight load per standup ID across daily and
  explicit retries. It preserves any already-installed session and never
  reinstalls a completed run, so fan-out and finalization use the same object.
- **Early finalization preserves the cutoff.** The synchronous finalization
  claim prevents concurrent summaries but keeps the future deadline armed.
  Configured cutoff hours must produce a positive supported Node timer delay
  (1–2,147,483,647 ms); multi-day cutoffs are scheduled rather than silently
  dropping the timer. Missing/blank settings use the default; explicit invalid
  durations fail configuration validation.
  Failed early delivery reopens the session, so the cutoff can retry without
  manual intervention. If the deadline fires while a finalizer is running, it
  checks again after 60 seconds instead of dropping the timer. Failed cutoff
  attempts get up to three further retries, 60 seconds apart; exhaustion logs
  an explicit `/standup retry <standupId>` recovery instruction and retains the session.
  Successful delivery cancels the timer before cleanup.
- **Response replay is first-write-wins.** A responder-scoped in-memory claim
  serializes submissions; a unique durable `ResponseKey` protects the canonical
  `<StandupId>#<UserAadId>` across competing workers. Replays acknowledge the first
  accepted payload and do not repeat blocker writes or Jira comments. Existing
  response lists require the paused-worker migration described in the README.
- **Standup submits defer Graph work.** After local validation the invoke sends
  `Recording your standup response…` and returns without awaiting SharePoint.
  The agent entry path schedules the roster-reference refresh in the background
  for these submits, preserving baggage wrapping without awaiting that network
  call before dispatch.
  The reserved background submission records the response and blockers before
  sending a submitted card proactively against the captured conversation
  reference (the local turn in mock mode). Storage failures send a retry
  notice instead of a success card; a failure after recording explicitly asks
  the Scrum Master to inspect follow-up records. Other card handlers can
  perform inline authorization/lookups; no fixed acknowledgement latency is
  promised.
- **Failed chase is not an empty chase.** Blocker lookup and notification
  delivery failures leave a summarized session with failed follow-up retained
  in memory. Use `/standup retry <standupId>` in the same process to retry only
  chase, including for prior days/sprints, without reposting the summary,
  reconciling again or repeating fan-out.
  Successfully sent blocker notifications are skipped on retry. After a
  restart, inspect the persisted blocker rows and manually recover follow-up;
  neither pending chase nor notification progress is reconstructed.
- **Deduplication has different scopes.** Standup daily records
  (`<sprintId>#<UTC-date>`) remain in-memory after completion. Risk warnings
  combine a unique daily key with a conditional delivery claim; blocker
  records use their own natural keys and booking claims.
  Sprint-close and T-2 reports use distinct durable per-sprint delivery claims
  described in §5.6–5.7. Retrying a partially successful nightly call skips
  already-delivered or still-claimed reports instead of posting them again.
- **Use one scheduler and one standup agent process.** Set `LOCAL_CRON=false`
  when Functions are deployed. Multiple schedulers/replicas are not made
  safe for response aggregation by the creation guard: active fan-in remains
  process-local even though live creation is atomically claimed in SharePoint.
- **Session state** in `session-store.ts` is in-memory. A restart drops
  active maps and timers; open live snapshots restore assignments, accepted
  responses and cutoff timers when triggered. Live triggers check existing SharePoint records before new
  fanout, then atomically insert an indexed unique `RunKey`; a competing worker
  cannot create the same daily run. Existing deployments must pause workers and
  migrate/backfill this key with the setup script before upgrading (see
  `sharepoint-schema.md`). Legacy runs without a snapshot still require inspection.
  Mock mode enforces the same key within its in-memory store only. Failed
  finalization releases the in-memory `summarizing` claim; SharePoint stores
  `open` or `summarized`, not `summarizing`. Explicitly failed summary
  delivery leaves the session `open` and does not mark it completed. In the
  same process, use `/standup retry <standupId>` after cutoff or when all responses
  are collected to resend the summary without repeating fan-out. An explicit
  retry addresses the retained ID without looking up today's active sprint or
  creating a new daily run; unknown IDs never fall back to creation. Summaries
  display the retained run's start date in the configured timezone, not the
  finalization date, even with multi-day cutoffs. After a restart,
  inspect uncertain deliveries and partially posted summaries before recovery.
  Roster lookup occurs before the finalization claim, so a failed lookup
  leaves the session retryable. Accepted response writes reserve the session
  before their first persistence await; finalization drains them before
  reconciliation and summary generation while rejecting new submissions.

Warn risk detection and notification delivery are separate: `SMA_SprintRisks`
uses unique `RiskKey` creation and conditional ETag state claims
(`pending` → `claimed` → `delivered` with `DeliveredUtc`). Roster or destination
failures and confirmed failed delivery release the claim for retry; ambiguous
sends and persistence failure after successful delivery remain claimed, with
no automatic expiry. Pause workers and run the SharePoint setup migration
before upgrading an existing list. Conflicting keys stop migration before
backfill. Inspect Teams and logs before manual recovery: mark confirmed
delivery `delivered`; reset to `pending` only when no delivery occurred.
This avoids automatic duplicate sends but is not a distributed exactly-once
transaction with Teams.

## 10. Observability

- **Startup banner** — [`src/startup-check.ts`](../src/startup-check.ts)
  prints a one-shot config summary at boot with `[MISSING]` markers for
  unset vars. Runs before any handler is imported. It is diagnostic only;
  separate fail-fast configuration validation runs before the server listens.
- **Level-based logger** — [`src/util/logger.ts`](../src/util/logger.ts)
  installs console level filtering via `LOG_LEVEL`
  (`error|warn|info|debug|trace`). Calls made through its `log` helper also
  receive scope/timestamp formatting and metadata redaction; raw console
  calls are not automatically redacted.
- **HTTP tracing** — [`src/util/httpLogger.ts`](../src/util/httpLogger.ts)
  attaches interceptors to instrumented axios clients, including Jira, when
  `LOG_HTTP=true`, printing `method host path status latency`. It does not
  trace Graph's fetch client or MCP transports. Off by default.
- **Process safety nets** — `unhandledRejection` and `uncaughtException`
  handlers in `index.ts` log and continue. Scheduler survives Graph 502s.
- **Agent 365 observability** — [`src/otel.ts`](../src/otel.ts) configures
  the Microsoft OpenTelemetry distro (`@microsoft/opentelemetry`), which
  replaces the retired `@microsoft/agents-a365-observability*` packages. It
  enables OpenAI Agents instrumentation, keeps Agent 365 as the only remote
  destination (ambient OTLP endpoints, Azure Monitor and SDKStats are off) and
  exports only when `ENABLE_A365_OBSERVABILITY_EXPORTER=true`; otherwise spans
  go to the local console exporter. `index.ts` installs the distro's A365
  hosting middleware for per-turn baggage. This scenario adds runtime-identity
  binding, baggage for proactive turns and handler scopes in
  [`src/observability.ts`](../src/observability.ts); enabling an exporter alone
  is not proof of successful cloud ingestion.

### Troubleshooting missing Defender activity

Purview API audit records and Agent 365 SDK traces use different collection
paths. Successful Purview auditing does not prove that SDK traces are exported
or available in Defender Advanced Hunting.

1. **Check export authentication.** Export uses the S2S route with an
   app-only token: [`src/observability-token-service.ts`](../src/observability-token-service.ts)
   asks the hosting connection (the blueprint credential) for an FMI assertion
   for the agent instance and exchanges it for an Observability API token.
   Grant the agent `Agent365.Observability.OtelWrite` **application**
   permission on the Agent365Observability resource
   (`9b975845-388f-4429-889e-eab1ef63949c`) with admin consent. Preserve
   existing grants. Delegated (`scp`) tokens are rejected; enabling the
   exporter alone does not grant the permission.
2. **Verify the runtime identity.** The export token, exporter URL, and
   `gen_ai.agent.id` must identify the agent instance, not its blueprint.
   Use the blueprint ID only as metadata. See
   [`src/observability.ts`](../src/observability.ts).
3. **Generate a traced operation.** Ask a read-only sprint question in the
   matching agent's chat. `/help` returns before the LLM tracing path.
   Set `A365_OBSERVABILITY_LOG_LEVEL=info` and inspect exporter results for
   rejected spans; an HTTP 200 alone is not proof of ingestion.
4. **Check hunting independently.** First run
   `CloudAppEvents | take 5`. An unresolved-table error is a schema or service
   accessibility problem, not an empty result. Check Defender for Cloud Apps
   provisioning, access permissions, and the Microsoft 365 connector under
   **Settings > Cloud Apps > App Connectors**. Verify that **Microsoft 365
   activities** collection is selected; a **Connected** status alone does
   not establish that activity collection is enabled.
5. Once the table resolves, search by the runtime agent identity or agent-user
   object ID with a suitable time range. Allow for ingestion latency, and
   verify actual query results before declaring Defender visibility working.

`AgentsInfo` is agent inventory, not conversation activity. Its `AgentId` can
be a Defender inventory identifier rather than the blueprint or runtime
identity ID. Inspect the tenant's actual columns and records before filtering;
the published blueprint ID may appear inside `RawAgentInfo`. An inventory row
does not prove that `CloudAppEvents` is available or that a conversation trace
has arrived.

References: [Agent 365 observability concepts](https://learn.microsoft.com/en-us/microsoft-agent-365/developer/observability-concepts),
[CloudAppEvents prerequisites](https://learn.microsoft.com/en-us/defender-xdr/advanced-hunting-cloudappevents-table),
and [Microsoft 365 connector setup](https://learn.microsoft.com/en-us/defender-cloud-apps/protect-office-365).

## 11. Extension points

- **Add a new slash command** — extend `SlashCommand` union in
  [`handlers/commands.ts`](../src/handlers/commands.ts) and the switch it
  dispatches from. The router will pick it up automatically.
- **Add a new card action** — pick a prefix (e.g. `retro.*`), add the
  handler in `src/handlers/retro.ts`, and register the prefix in the
  router in [`src/agent.ts`](../src/agent.ts).
- **Swap the Jira backend** — implement `JiraClient` from
  [`services/jira.ts`](../src/services/jira.ts) against a different
  tracker. `getJiraClient()` picks live vs mock via `JIRA_MODE`.
- **Add a new Q&A tool** — export a `tool({name, description, parameters,
  execute})` from [`services/jira-tool.ts`](../src/services/jira-tool.ts)
  and append it to `JIRA_TOOLS`. The Answer prompt will notice it after
  a restart.
- **Multi-team** — add a `TeamId` column to every list and thread it
  through `resolveTeamContext(userAadId)`. See §12.

## 12. Known limitations + hardening roadmap

- **Single team per process.** One project key + one board + one channel.
  Multi-team support requires a `SMA_Teams` list, a `TeamId` column on
  every existing list, and per-team Jira credentials in Key Vault. Sketch
  is in the README under "Known limitations".
- **Process-local standup aggregation/finalization.** Daily creation and request
  delivery are durably claimed, and open live snapshots support restart recovery.
  Active aggregation/finalization still require one process; scale-out needs
  distributed coordination. Partially posted summaries require operator inspection.
- **`.mstoken-cache.json` is unencrypted and local-development only.** Never
  upload this developer credential cache. App Service SharePoint operations
  fail until a separate production authentication flow is implemented; the
  deployment instructions do not supply one.
- **`GRAPH_CLIENT_ID` uses the shared "Microsoft Graph Command Line Tools"
  public client when blank/unset.** Tenant consent and policies still
  apply; production deployments should register their own public client.
- **No zod validation on Q&A LLM output.** Currently trusts `result.finalOutput`
  as a string. Cheap fix — wrap the return in a `z.string().min(1)` guard.
- **`GRAPH_TENANT_ID=common` allows any tenant to sign in.** Pin to a
  single tenant guid in `.env` for a locked-down deployment.
- **Proactive DMs require prior interaction** — every member must have
  said "hi" to the agent at least once so their `ConversationReference`
  is captured in `SMA_TeamMembers`. Bootstrap via an installation event
  (currently no-op) once A365 supports proactive-first messaging.
