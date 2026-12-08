// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * MVP 7 — Sprint-close Report (rev 2, 14 Jul 2026).
 *
 * Auto-generates the demo notes / retro data / release notes for a sprint and
 * posts the whole summary inline as a Teams message in the configured group
 * chat — no SharePoint file, no external link. Format follows the template the
 * manager provided (Completed → Deliverables → Deployments → Demo Highlights →
 * Release Notes → Action Items → Sprint Metrics).
 *
 * Triggered from the nightly cron once the sprint's `endDate` has passed, or on
 * demand from `POST /api/internal/nightly-check?force=report`.
 */

import { DateTime } from 'luxon';
import { ConversationReference } from '@microsoft/agents-activity';

import { getJiraClient, JiraIssue, JiraSprint } from '../services/jira';
import { isIssueDone as isDone } from '../services/issue-status';
import { getScheduleConfig } from '../config';
import { listItems, findByField, claimSprintReport, updateItem } from '../services/sharepoint';
import { listTeamMembers } from '../services/team-roster';
import { sendProactive } from '../services/proactive';

interface BlockerFields {
    Title: string; StandupId: string; ReporterAadId: string; OwnerAadId: string;
    BlockerText: string; State: string; MeetingEventId?: string;
}
interface TeamsConfigFields {
    Title: string; TeamId: string; ChannelId: string; ConversationRef: string;
    ConfiguredByAadId: string; ConfiguredAtUtc: string;
}

// --- classification helpers ---------------------------------------------

const RX_DEPLOYMENT = /deploy|devops|ci\/cd|\bpipeline\b|release pipeline|azure app service|github actions/i;
const RX_ACCESSIBILITY = /accessibility|\ba11y\b|\baxe\b|wcag/i;
const RX_E2E = /\be2e\b|end.?to.?end|integration test|playwright|regression test/i;
const RX_PROD_DEPLOY = /production|prod deploy|uat|release/i;
const RX_TAG_PREFIX = /^\s*\[([^\]]+)\]\s*/; // strip leading [BE] / [FE] / [QA] etc.

function cleanSummary(s: string): string {
    return s.replace(RX_TAG_PREFIX, '').trim();
}

function firstLetterUpper(s: string): string {
    return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Strip "As a X, I want Y so that Z" prefix and keep the core capability. */
function cleanUserStorySummary(summary: string): string {
    const m = summary.match(/^\s*As an?\s+[^,]+,\s*I want\s+(?:to\s+)?(.+?)\s+so\s+(?:that\s+)?I?\s*(.+)$/i);
    if (m) return `${firstLetterUpper(m[1].trim())} — ${m[2].trim()}`;
    return summary.trim();
}

function dedupeSimilar(items: string[]): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of items) {
        const key = raw.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().slice(0, 60);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(raw);
    }
    return out;
}

// --- markdown builder ---------------------------------------------------

export function buildSprintReportMarkdown(opts: {
    sprint: JiraSprint;
    stories: JiraIssue[];         // parent-level Story / Bug / Task
    subtasks: JiraIssue[];        // Jira sub-tasks
    blockers: BlockerFields[];
    tz: string;
    nextSprintName?: string;
}): string {
    const { sprint, stories, subtasks, blockers, tz } = opts;
    const start = sprint.startDate ? DateTime.fromISO(sprint.startDate).setZone(tz).toFormat('dd LLL yyyy') : '—';
    const end = sprint.endDate ? DateTime.fromISO(sprint.endDate).setZone(tz).toFormat('dd LLL yyyy') : '—';

    // Slice work by outcome.
    const doneStories = stories.filter(i => i.issueType === 'Story' && isDone(i));
    const missedStories = stories.filter(i => ['Story', 'Task'].includes(i.issueType) && !isDone(i));
    const doneBugs = stories.filter(i => i.issueType === 'Bug' && isDone(i));
    const openBugs = stories.filter(i => i.issueType === 'Bug' && !isDone(i));

    const allTasks = Array.from(new Map(
        [...stories.filter(i => i.issueType === 'Task'), ...subtasks].map(i => [i.key, i]),
    ).values());
    const allTasksDone = allTasks.filter(isDone);
    const allTasksTotal = allTasks.length;

    const deploymentTasks = allTasksDone.filter(t => RX_DEPLOYMENT.test(t.summary));
    const prodDeployments = deploymentTasks.filter(t => RX_PROD_DEPLOY.test(t.summary));
    const accessibilityTasks = allTasksDone.filter(t => RX_ACCESSIBILITY.test(t.summary));
    const e2eTasks = allTasksDone.filter(t => RX_E2E.test(t.summary));

    const lines: string[] = [];

    // === Header ===
    lines.push(`### ${sprint.name} — Sprint Summary (${start} – ${end})`);
    lines.push('');

    // === Completed User Stories ===
    lines.push('✅ **Completed User Stories**');
    lines.push('');
    if (doneStories.length === 0) {
        lines.push('- _No user stories reached Done this sprint._');
    } else {
        for (const s of doneStories) {
            lines.push(`- ${cleanUserStorySummary(s.summary)} ([${s.key}](${s.url}))`);
        }
    }
    lines.push('');

    // === Key Deliverables ===
    lines.push('✅ **Key Deliverables**');
    lines.push('');
    const deliverables = dedupeSimilar(
        allTasksDone
            .filter(t => !RX_DEPLOYMENT.test(t.summary))    // deployments have their own section
            .map(t => firstLetterUpper(cleanSummary(t.summary))),
    );
    if (deliverables.length === 0) {
        lines.push('- _No deliverables shipped this sprint._');
    } else {
        for (const d of deliverables.slice(0, 12)) lines.push(`- ${d}`);
    }
    lines.push('');

    // === Deployments ===
    lines.push('✅ **Completed Deployment-related Tasks**');
    lines.push('');
    if (deploymentTasks.length === 0) {
        lines.push('- _No deployment tasks completed._');
    } else {
        for (const d of deploymentTasks) lines.push(`- ${cleanSummary(d.summary)} ([${d.key}](${d.url}))`);
    }
    lines.push('');

    // === Demo Highlights ===
    lines.push('### Demo Highlights');
    lines.push('');
    const highlights = buildDemoHighlights(doneStories, allTasksDone, doneBugs);
    if (highlights.length === 0) {
        lines.push('- _Nothing shipped this sprint._');
    } else {
        for (const h of highlights) lines.push(`- ${h}`);
    }
    lines.push('');

    // === Release Notes ===
    lines.push('### Release Notes');
    lines.push('');
    lines.push('**New Features**');
    if (doneStories.length === 0) {
        lines.push('- _None._');
    } else {
        for (const s of doneStories) lines.push(`- ${cleanUserStorySummary(s.summary)}`);
    }
    lines.push('');
    lines.push('**Improvements**');
    const improvements = extractImprovements(allTasksDone);
    if (improvements.length === 0) {
        lines.push('- _None._');
    } else {
        for (const imp of improvements) lines.push(`- ${imp}`);
    }
    if (doneBugs.length > 0) {
        lines.push('');
        lines.push('**Bug Fixes**');
        for (const b of doneBugs) lines.push(`- ${cleanSummary(b.summary)} ([${b.key}](${b.url}))`);
    }
    lines.push('');

    // === Action Items for Next Sprint ===
    lines.push('### Action Items for Next Sprint');
    lines.push('');
    lines.push('| Action Item | Owner | Target Sprint |');
    lines.push('|---|---|---|');
    const actions = buildActionItems(missedStories, openBugs, allTasksDone, blockers, opts.nextSprintName ?? 'Next sprint (TBD)');
    if (actions.length === 0) {
        lines.push('| _No follow-up actions identified._ | — | — |');
    } else {
        for (const a of actions) lines.push(`| ${a.item} | ${a.owner} | ${a.sprint} |`);
    }
    lines.push('');

    // === Carry-over (only if any) ===
    if (missedStories.length > 0) {
        lines.push('### Carry-over to Next Sprint');
        lines.push('');
        for (const m of missedStories) {
            lines.push(`- [${m.key}](${m.url}) — ${cleanUserStorySummary(m.summary)} — _${m.status}_`);
        }
        lines.push('');
    }

    // === Sprint Metrics ===
    lines.push('### Sprint Metrics');
    lines.push('');
    lines.push('| Metric | Value |');
    lines.push('|---|---|');
    lines.push(`| User Stories Delivered | **${doneStories.length}** of ${stories.filter(i => i.issueType === 'Story').length} committed |`);
    lines.push(`| Tasks Completed | **${allTasksDone.length}** of ${allTasksTotal} |`);
    lines.push(`| Bugs Resolved | **${doneBugs.length}** |`);
    lines.push(`| Deployment-related Tasks Completed | **${deploymentTasks.length}** |`);
    lines.push(`| Production / UAT-related Tasks Completed | **${prodDeployments.length}** |`);
    lines.push(`| Accessibility-related Tasks Completed | **${accessibilityTasks.length}** |`);
    lines.push(`| E2E-related Tasks Completed | **${e2eTasks.length}** |`);
    if (blockers.length > 0) {
        lines.push(`| Blockers Encountered | **${blockers.length}** |`);
    }
    lines.push('');

    return lines.join('\n');
}

function buildDemoHighlights(stories: JiraIssue[], tasksDone: JiraIssue[], bugs: JiraIssue[]): string[] {
    return [...stories.slice(0, 5), ...tasksDone.slice(0, 3), ...bugs.slice(0, 3)]
        .map(issue => `${cleanSummary(issue.summary)} ([${issue.key}](${issue.url}))`);
}

function extractImprovements(tasksDone: JiraIssue[]): string[] {
    return tasksDone.map(task => `${cleanSummary(task.summary)} ([${task.key}](${task.url}))`);
}

interface ActionItem { item: string; owner: string; sprint: string; }

function buildActionItems(
    missedStories: JiraIssue[],
    openBugs: JiraIssue[],
    tasksDone: JiraIssue[],
    blockers: BlockerFields[],
    nextSprintName: string,
): ActionItem[] {
    const actions: ActionItem[] = [];
    // Carry-over stories.
    for (const m of missedStories.slice(0, 3)) {
        actions.push({
            item: `Carry-over: ${cleanUserStorySummary(m.summary)} (${m.key})`,
            owner: m.assignee?.displayName ?? 'Unassigned',
            sprint: nextSprintName,
        });
    }
    // Open bugs.
    for (const b of openBugs.slice(0, 3)) {
        actions.push({
            item: `Close open bug: ${cleanSummary(b.summary)} (${b.key})`,
            owner: b.assignee?.displayName ?? 'Bug triage',
            sprint: nextSprintName,
        });
    }
    // Cross-cutting suggestions when the theme was missing this sprint.
    if (!tasksDone.some(t => RX_E2E.test(t.summary))) {
        actions.push({ item: 'Increase automation coverage (E2E + regression)', owner: 'QA Team', sprint: nextSprintName });
    }
    if (!tasksDone.some(t => RX_ACCESSIBILITY.test(t.summary))) {
        actions.push({ item: 'Introduce accessibility checks in CI/CD', owner: 'Dev Team', sprint: nextSprintName });
    }
    if (!tasksDone.some(t => /deploy.*checklist|readiness|runbook/i.test(t.summary))) {
        actions.push({ item: 'Create deployment readiness checklist', owner: 'Release Team', sprint: nextSprintName });
    }
    if (blockers.length >= 2) {
        actions.push({ item: 'Retro: root-cause the top blockers to prevent recurrence', owner: 'Scrum Master', sprint: nextSprintName });
    }
    return actions.slice(0, 6);
}

// --- entry point --------------------------------------------------------

export async function runSprintCloseReport(opts?: { force?: boolean; sprintId?: number }):
    Promise<{ uploaded: boolean; url?: string; note?: string; error?: string; counts?: { stories: number; tasksDone: number; deployments: number; bugs: number } }> {
    const jira = getJiraClient();
    const schedule = getScheduleConfig();
    const tz = schedule.timezone;

    // Closed sprints disappear from the active endpoint as soon as the SM completes them.
    let sprint: JiraSprint | null = null;
    if (opts?.sprintId) sprint = await jira.getSprint(opts.sprintId);
    else if (jira.getSprints) {
        const [active, closed] = await Promise.all([jira.getSprints('active'), jira.getSprints('closed')]);
        // Only recently ended sprints are automatic candidates, so a board's
        // pre-deployment history is never replayed and per-run lookups stay bounded.
        const nowMs = Date.now();
        const oldestEndMs = nowMs - schedule.closeReportLookbackDays * 86_400_000;
        const ended = [...active, ...closed].filter(s => {
            const endMs = s.endDate ? Date.parse(s.endDate) : NaN;
            return endMs < nowMs && endMs >= oldestEndMs;
        }).sort((a, b) => Date.parse(b.endDate!) - Date.parse(a.endDate!));
        for (const candidate of ended) {
            const delivery = (await findByField<{ State: string }>(
                'sprintReportsDelivery', 'DeliveryKey', `sprint-close:${candidate.id}`,
            ))[0];
            if (!delivery || delivery.fields.State === 'failed') {
                sprint = candidate;
                break;
            }
        }
        sprint ??= opts?.force ? active[0] ?? null : null;
    } else sprint = await jira.getActiveSprint(); // Seeded offline client.
    if (!sprint) return { uploaded: false, note: 'No sprint found.' };

    const nowMs = Date.now();
    const endMs = sprint.endDate ? DateTime.fromISO(sprint.endDate).toMillis() : NaN;
    const isEnded = Number.isFinite(endMs) && endMs < nowMs;
    if (!isEnded && !opts?.force) {
        return { uploaded: false, note: `Sprint ${sprint.name} not ended yet (endDate=${sprint.endDate}). Pass force=true for demo.` };
    }

    const [stories, blockersRows] = await Promise.all([
        jira.searchSprintIssues(sprint.id),
        listItems<BlockerFields>('blockers'),
    ]);
    const parentKeys = stories.map(s => s.key);
    const subtasks = await jira.getSprintSubtasks(sprint.id, parentKeys);
    const blockers = blockersRows.map(r => r.fields)
        .filter(blocker => blocker.StandupId?.startsWith(`${sprint.id}#`));

    const following = jira.getSprints
        ? (await Promise.all([jira.getSprints('future'), jira.getSprints('active')])).flat()
        : [];
    const nextSprint = following.filter(s => s.id !== sprint!.id &&
        (!s.startDate || !sprint!.startDate || Date.parse(s.startDate) > Date.parse(sprint!.startDate)))
        .sort((a, b) => (a.startDate ? Date.parse(a.startDate) : Infinity) - (b.startDate ? Date.parse(b.startDate) : Infinity))[0];
    const markdown = buildSprintReportMarkdown({ sprint, stories, subtasks, blockers, tz, nextSprintName: nextSprint?.name });
    // Post inline in the configured Teams channel — no SharePoint upload.
    const configRows = await findByField<TeamsConfigFields>('teamsConfig', 'Title', 'primary').catch(() => []);
    const channelRefRaw = configRows[0]?.fields?.ConversationRef;
    const claimId = await claimSprintReport(sprint.id);
    if (!claimId) return { uploaded: false, note: `Sprint ${sprint.name} report already delivered or claimed; no duplicate sent.` };

    let delivered = false;
    let uncertainDelivery = false;
    const deliveryErrors: string[] = [];
    const deliver = async (ref: Partial<ConversationReference>, label: string) => {
        let sendStarted = false;
        let confirmedRejection = false;
        try {
            const result = await sendProactive(ref, async ctx => {
                sendStarted = true;
                try {
                    await ctx.sendActivity(markdown);
                } catch (error) {
                    const status = typeof error === 'object' && error !== null
                        ? ('statusCode' in error ? error.statusCode : 'status' in error ? error.status : undefined)
                        : undefined;
                    confirmedRejection = typeof status === 'number' && status >= 400 && status < 500 && status !== 408;
                    throw error;
                }
            });
            if (result.ok) {
                delivered = true;
                return;
            }
            deliveryErrors.push(`${label}: ${result.error ?? 'send failed'}`);
        } catch (error) {
            deliveryErrors.push(`${label}: ${(error as Error).message}`);
        }
        uncertainDelivery = sendStarted && !confirmedRejection;
        console.warn(`[report] ${label} delivery ${uncertainDelivery ? 'uncertain; retaining claim without fallback' : 'failed before acceptance'}:`, deliveryErrors[deliveryErrors.length - 1]);
    };
    if (channelRefRaw) {
        try {
            const ref = JSON.parse(channelRefRaw);
            await deliver(ref, 'Channel');
            if (delivered) console.log(`[report] Posted Sprint Close Report inline for ${sprint.name}`);
        } catch (e) {
            deliveryErrors.push(`Channel: ${(e as Error).message}`);
            console.warn('[report] Bad TeamsConfig ref — falling back to SM DM:', (e as Error).message);
        }
    }
    if (!delivered && !uncertainDelivery) {
        try {
            const sm = (await listTeamMembers()).find(m => m.Role === 'SM');
            if (sm?.conversationReference) {
                await deliver(sm.conversationReference, 'SM DM');
                if (delivered) console.log('[report] Posted Sprint Close Report to SM DM (channel unavailable)');
            }
        } catch (e) {
            deliveryErrors.push(`SM DM: ${(e as Error).message}`);
            console.warn('[report] SM delivery failed:', (e as Error).message);
        }
    }

    const doneStories = stories.filter(i => i.issueType === 'Story' && isDone(i)).length;
    if (!uncertainDelivery) {
        await updateItem<{ State: string; DeliveredUtc?: string }>('sprintReportsDelivery', claimId, delivered
            ? { State: 'sent', DeliveredUtc: new Date().toISOString() }
            : { State: 'failed' });
    }
    const allTasks = Array.from(new Map([...stories.filter(i => i.issueType === 'Task'), ...subtasks].map(i => [i.key, i])).values());
    const tasksDone = allTasks.filter(isDone).length;
    const doneBugs = stories.filter(i => i.issueType === 'Bug' && isDone(i)).length;
    const deployments = allTasks.filter(t => isDone(t) && RX_DEPLOYMENT.test(t.summary)).length;

    const error = delivered ? undefined : deliveryErrors.join('; ') || 'No Teams channel or SM destination is configured.';
    return {
        uploaded: delivered,
        error,
        counts: { stories: doneStories, tasksDone, deployments, bugs: doneBugs },
        note: delivered ? undefined : uncertainDelivery
            ? `Report delivery is uncertain: ${error} The sprint claim remains claimed. Inspect Teams and delivery logs before manual recovery.`
            : `Report was not delivered: ${error} The sprint claim is retryable.`,
    };
}
