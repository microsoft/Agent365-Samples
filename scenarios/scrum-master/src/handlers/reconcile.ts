// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * MVP 2 — Reconcile.
 *
 * After the standup summary posts, walk the collected responses and reconcile the
 * Jira board with what people reported.
 *
 * Design:
 *  - Rules-based classifier maps free-text updates to one of the four states
 *    { To Do, In Progress, In Review, Done }. Explainable in a demo ("saw the
 *    explicit completion assertion") and cheap — no extra LLM tokens per issue.
 *  - Only *safe forward transitions* on the whitelist
 *    `To Do → In Progress → In Review → Done` are auto-applied.
 *  - Backwards moves or skipped steps that Jira offers a transition for are
 *    batched into an Adaptive Card and DM'd to the Scrum Master for approval.
 *  - Targets the Jira workflow has no transition for (e.g. "In Review" on a
 *    To Do / In Progress / Done board) are reported as manual follow-ups only;
 *    they are never offered for approval because they could not be applied.
 */

import { DateTime } from 'luxon';
import { randomUUID } from 'node:crypto';
import { Activity, ConversationReference } from '@microsoft/agents-activity';
import { TurnContext } from '@microsoft/agents-hosting';

import { getJiraClient, JiraIssue, JiraTransition } from '../services/jira';
import { listTeamMembers, TeamMember } from '../services/team-roster';
import { sendProactive } from '../services/proactive';
import {
    buildTransitionConfirmCard,
    ManualFollowUp,
    ProposedTransition,
} from '../cards/transition-confirm.card';
import { StandupSession } from '../services/session-store';

// --- state classifier ----------------------------------------------------

type TargetStatus = 'To Do' | 'In Progress' | 'In Review' | 'Done' | 'unchanged';

const RANK: Record<Exclude<TargetStatus, 'unchanged'>, number> = {
    'To Do': 0,
    'In Progress': 1,
    'In Review': 2,
    'Done': 3,
};

interface PendingProposal {
    id: string;
    state: 'pending' | 'reserved' | 'consumed';
    approverAadId: string;
    expiresAt: number;
    transitions: ProposedTransition[];
}

const pendingProposals = new Map<string, PendingProposal>();

/**
 * Keywords identify candidates, but only a single status can match.
 * Completion additionally requires a whole-statement assertion.
 */
const RULES: Array<{ target: Exclude<TargetStatus, 'unchanged'>; patterns: RegExp[] }> = [
    {
        target: 'Done',
        patterns: [
            /\b(done|completed|finished|merged|shipped|deployed|closed)\b/i,
            /\bready to close\b/i,
        ],
    },
    {
        target: 'In Review',
        patterns: [
            /\bin review\b/i,
            /\b(code[- ]?review|pr\s*(is\s*)?up|pull request|reviewing)\b/i,
            /\bwaiting (for|on) review\b/i,
        ],
    },
    {
        target: 'In Progress',
        patterns: [
            /\b(started|starting|began|beginning|kicked\s*off|working on|in progress|picked up)\b/i,
            /\b(am|i'?m|now)\s+(implementing|building|coding|writing)\b/i,
        ],
    },
];

const EXPLICIT_COMPLETION = /^(?:(?:i|we)\s+(?:have\s+)?|(?:i\s+am|we\s+are|i['’]m|we['’]re|it['’]s)\s+|(?:it|this|that|the\s+(?:task|issue|work|change|pr))\s+(?:is|was|has\s+been)\s+)?(?:done|completed|finished|merged|shipped|deployed|closed)(?:\s+(?:it|this|that|the\s+(?:task|issue|work|change|pr)))?[.!]?$/i;
const EXPLICIT_READY_TO_CLOSE = /^(?:(?:it|this|the\s+(?:task|issue|work|change|pr))\s+is\s+)?ready to close[.!]?$/i;
const EXPLICIT_REVIEW = /^(?:(?:the\s+)?(?:pr|pull request)\s+(?:is\s+)?up|(?:the\s+)?pull request\s+is\s+open|(?:(?:it|this|the\s+(?:task|issue|work|change|pr))\s+is\s+)?in review|(?:(?:i\s+am|we\s+are|i['’]m|we['’]re)\s+)?(?:reviewing|waiting (?:for|on) review)(?:\s+[^?!.]+)?)[.!]?$/i;
const EXPLICIT_PROGRESS = /^(?:(?:(?:i|we)\s+(?:have\s+)?)?(?:started|began|kicked off|picked up)(?:\s+[^?!.]+)?|(?:(?:i\s+am|we\s+are|i['’]m|we['’]re)\s+)?(?:starting|beginning|working on)(?:\s+[^?!.]+)?|(?:i\s+am|we\s+are|i['’]m|we['’]re|now)\s+(?:implementing|building|coding|writing)(?:\s+[^?!.]+)?|(?:(?:it|this|the\s+(?:task|issue|work|change))\s+is\s+)?in progress)[.!]?$/i;

export function classifyUpdateText(text: string, hasBlocker: boolean): TargetStatus {
    // Blocker flag freezes any inferred movement — status should reflect reality,
    // not the update text alone.
    if (hasBlocker) return 'unchanged';
    const t = (text ?? '').trim();
    if (!t) return 'unchanged';
    if (/\?|\b(if|unless|should|would|could|may|might|maybe|whether|when|once|can|please|intend|want|need)\b/i.test(t)) {
        return 'unchanged';
    }
    if (/\b(not|nothing|none|nobody|neither|nor|never|no|cannot|can't|can’t|couldn't|couldn’t|isn't|isn’t|aren't|aren’t|wasn't|wasn’t|weren't|weren’t|haven't|haven’t|hasn't|hasn’t|didn't|didn’t|don't|don’t|doesn't|doesn’t|won't|won’t|will|tomorrow)\b|\b(going to|plan to|planning to|hope to|expect to)\b/i.test(t)) {
        return 'unchanged';
    }
    const matches = RULES.filter(rule => rule.patterns.some(p => p.test(t)));
    if (matches.length !== 1) return 'unchanged';
    const target = matches[0].target;
    // A finite assertion grammar avoids treating arbitrary prose, questions,
    // conditional plans or previously unseen negations as proof of completion.
    if (target === 'Done' && !EXPLICIT_COMPLETION.test(t) && !EXPLICIT_READY_TO_CLOSE.test(t)) {
        return 'unchanged';
    }
    if (target === 'In Review' && !EXPLICIT_REVIEW.test(t)) return 'unchanged';
    if (target === 'In Progress' && !EXPLICIT_PROGRESS.test(t)) return 'unchanged';
    return target;
}

/** Is the transition `from → to` a single forward step on our whitelist? */
export function isSafeForwardTransition(from: string, to: string): boolean {
    const f = RANK[from as keyof typeof RANK];
    const target = RANK[to as keyof typeof RANK];
    if (f == null || target == null) return false;
    return target === f + 1;
}

/** Pick the Jira transition whose `toStatus` matches our target label. */
function findTransition(transitions: JiraTransition[], toLabel: string): JiraTransition | null {
    const match = transitions.find(t => t.toStatus.toLowerCase() === toLabel.toLowerCase());
    return match ?? null;
}

// --- runReconciliation ---------------------------------------------------

interface ReconcileOutcome {
    autoApplied: Array<{ issueKey: string; from: string; to: string }>;
    needsConfirm: ProposedTransition[];
    manualFollowUps: ManualFollowUp[];
    errors: Array<{ issueKey: string; message: string }>;
}

export async function runReconciliation(session: StandupSession): Promise<ReconcileOutcome> {
    const jira = getJiraClient();
    const outcome: ReconcileOutcome = { autoApplied: [], needsConfirm: [], manualFollowUps: [], errors: [] };

    for (const [aadId, response] of session.responses.entries()) {
        void aadId;
        for (const item of response.items) {
            const issue = (session.itemsByAssignee.get(response.userAadId) ?? [])
                .find(i => i.key === item.issueKey);
            if (!issue) continue;

            const target = classifyUpdateText(item.update, item.hasBlocker);

            try {
                const current = await jira.getIssue(issue.key);
                issue.status = current.status;
                if (target === 'unchanged' || target === current.status) continue;
                const transitions = await jira.getTransitions(issue.key);
                const trans = findTransition(transitions, target);
                if (!trans) {
                    outcome.manualFollowUps.push({
                        issueKey: issue.key, url: issue.url, summary: issue.summary,
                        statusFrom: current.status, statusTo: target,
                        reason: `Jira does not offer a "${target}" transition from "${current.status}"; update it manually`,
                    });
                    continue;
                }

                if (isSafeForwardTransition(current.status, target)) {
                    await jira.transitionIssue(issue.key, trans.id, `Auto-updated by Scrum Master (standup ${session.standupId}).`);
                    outcome.autoApplied.push({ issueKey: issue.key, from: current.status, to: target });
                } else {
                    outcome.needsConfirm.push({
                        issueKey: issue.key, url: issue.url, summary: issue.summary,
                        statusFrom: current.status, statusTo: target,
                        transitionId: trans.id,
                        reason: pickReason(current.status, target),
                    });
                }
            } catch (e) {
                outcome.errors.push({ issueKey: issue.key, message: (e as Error).message });
            }
        }
    }

    return outcome;
}

function pickReason(from: string, to: string): string {
    const f = RANK[from as keyof typeof RANK];
    const t = RANK[to as keyof typeof RANK];
    if (f == null || t == null) return 'ambiguous mapping';
    if (t < f) return 'backwards move';
    if (t > f + 1) return 'skips a step';
    return 'needs confirmation';
}

/**
 * Called from summarizeStandup: runs reconciliation and, if any items need SM
 * approval, DMs the Scrum Master the transition-confirm card.
 * Best-effort — reconciliation is non-fatal to the standup summary flow.
 */
export async function reconcileAfterStandup(session: StandupSession): Promise<ReconcileOutcome & { approvalDelivered: boolean }> {
    const outcome = { ...await runReconciliation(session), approvalDelivered: false };

    console.log(`[reconcile] ${session.standupId}: auto-applied=${outcome.autoApplied.length}, needs-confirm=${outcome.needsConfirm.length}, manual=${outcome.manualFollowUps.length}, errors=${outcome.errors.length}`);

    // Manual-only follow-ups are reported in the standup summary; an approval
    // card is sent only when there is something the SM can actually apply.
    if (outcome.needsConfirm.length === 0) return outcome;

    let proposal: PendingProposal | undefined;
    try {
        const members = await listTeamMembers();
        const sm = members.find(m => m.Role === 'SM');
        if (!sm?.conversationReference) {
            console.warn('[reconcile] No Scrum Master conversation ref — skipping confirm card.');
            return outcome;
        }

        proposal = {
            id: randomUUID(),
            state: 'pending',
            approverAadId: sm.AadObjectId,
            expiresAt: Date.now() + 24 * 60 * 60 * 1000,
            transitions: outcome.needsConfirm.map(t => ({ ...t })),
        };
        const card = buildTransitionConfirmCard({
            standupId: session.standupId,
            proposalId: proposal.id,
            sprintName: session.sprintName,
            autoAppliedCount: outcome.autoApplied.length,
            transitions: outcome.needsConfirm,
            manualFollowUps: outcome.manualFollowUps,
        });

        for (const [id, proposal] of pendingProposals) {
            if (proposal.expiresAt <= Date.now()) pendingProposals.delete(id);
        }
        pendingProposals.set(session.standupId, proposal);
        const sent = await sendProactive(sm.conversationReference, async ctx => {
            await ctx.sendActivity({ type: 'message', attachments: [card] } as Partial<Activity> as Activity);
        });
        if (!sent.ok) {
            if (pendingProposals.get(session.standupId) === proposal) proposal.state = 'consumed';
            console.warn(`[reconcile] Approval card delivery failed for ${session.standupId}.`);
        } else {
            outcome.approvalDelivered = true;
        }
    } catch (error) {
        if (proposal && pendingProposals.get(session.standupId) === proposal) proposal.state = 'consumed';
        console.warn(`[reconcile] Approval lookup/delivery failed for ${session.standupId}; preserving reconciliation outcome:`, error);
    }

    return outcome;
}

// --- reconcile.apply / reconcile.skipAll handlers ------------------------

export async function handleReconcileSubmit(context: TurnContext): Promise<void> {
    const value = context.activity.value as Record<string, unknown> | undefined;
    const action = String(value?.action ?? '');
    const standupId = String(value?.standupId ?? '');
    const proposalId = String(value?.proposalId ?? '');
    if (action !== 'reconcile.apply' && action !== 'reconcile.skipAll') return;

    const callerId = context.activity.from?.aadObjectId ||
        (process.env.NODE_ENV === 'development' && process.env.JIRA_MODE !== 'live'
            ? context.activity.from?.id : undefined);
    const members = await listTeamMembers();
    const isScrumMaster = !!callerId && members.some(m =>
        m.Role === 'SM' && m.AadObjectId.toLowerCase() === callerId.toLowerCase());
    const proposal = pendingProposals.get(standupId);
    if (!isScrumMaster || !proposal || proposal.id !== proposalId || proposal.state !== 'pending' || proposal.expiresAt <= Date.now() ||
        proposal.approverAadId.toLowerCase() !== callerId?.toLowerCase()) {
        console.warn(`[reconcile] Rejected unauthorized, expired, or unknown proposal ${standupId}.`);
        await context.sendActivity('This approval is unavailable or you are not its configured Scrum Master. No changes were applied.');
        return;
    }
    if (action === 'reconcile.skipAll') {
        proposal.state = 'consumed';
        await context.sendActivity('Skipped — no board changes applied.');
        return;
    }
    const transitions = proposal.transitions;
    const knownKeys = new Set(transitions.map(t => t.issueKey));
    if (Object.keys(value ?? {}).some(key => key.startsWith('approve_') && !knownKeys.has(key.slice(8)))) {
        console.warn(`[reconcile] Rejected unknown issue selection for ${standupId}.`);
        await context.sendActivity('The approval contains an unknown issue. No changes were applied.');
        return;
    }

    const approvedKeys = new Set<string>();
    for (const t of transitions) {
        const approvedRaw = String(value?.[`approve_${t.issueKey}`] ?? 'false');
        if (approvedRaw === 'true') approvedKeys.add(t.issueKey);
    }
    if (approvedKeys.size === 0) {
        await context.sendActivity('No transitions were approved — nothing to apply.');
        return;
    }
    const ref = context.activity.getConversationReference();
    proposal.state = 'reserved';

    // Ack immediately so the Teams card invoke completes inside its ~15s window.
    // Then do the actual Jira writes in the background and post the outcome via a
    // proactive follow-up message.
    try {
        await context.sendActivity(`Applying ${approvedKeys.size} approved change${approvedKeys.size === 1 ? '' : 's'}…`);
    } catch (error) {
        if (proposal.expiresAt > Date.now() && pendingProposals.get(standupId) === proposal) {
            proposal.state = 'pending';
        }
        console.warn(`[reconcile] Approval acknowledgement failed for ${standupId}; no Jira work was queued:`, error);
        throw error;
    }

    proposal.state = 'consumed';
    setImmediate(() => {
        applyApprovedTransitionsAsync(ref, transitions, approvedKeys, standupId).catch(err =>
            console.error('[reconcile] background apply failed:', (err as Error).message),
        );
    });
}

async function applyApprovedTransitionsAsync(
    ref: ConversationReference,
    transitions: ProposedTransition[],
    approvedKeys: Set<string>,
    standupId: string,
): Promise<void> {
    const jira = getJiraClient();
    const applied: string[] = [];
    const unchanged: string[] = [];
    const failed: string[] = [];
    for (const t of transitions) {
        if (!approvedKeys.has(t.issueKey)) continue;
        try {
            const current = await jira.getIssue(t.issueKey);
            if (current.status.toLowerCase() === t.statusTo.toLowerCase()) {
                unchanged.push(`${t.issueKey} already ${current.status}; no change applied`);
                continue;
            }
            if (current.status.toLowerCase() !== t.statusFrom.toLowerCase()) {
                throw new Error('The issue status has changed since this proposal; request a fresh approval.');
            }
            const available = await jira.getTransitions(t.issueKey);
            if (!available.some(candidate => candidate.id === t.transitionId &&
                candidate.toStatus.toLowerCase() === t.statusTo.toLowerCase())) {
                throw new Error('The proposed transition is no longer available; request a new reconciliation.');
            }
            await jira.transitionIssue(
                t.issueKey,
                t.transitionId,
                `Approved by Scrum Master via Adaptive Card (standup ${standupId}).`,
            );
            applied.push(t.issueKey);
        } catch (e) {
            failed.push(`${t.issueKey}: ${(e as Error).message}`);
        }
    }

    const parts: string[] = [];
    if (applied.length) parts.push(`✅ Applied: ${applied.join(', ')}`);
    if (unchanged.length) parts.push(`Unchanged: ${unchanged.join('; ')}`);
    if (failed.length) parts.push(`⚠️ Failed: ${failed.join('; ')}`);
    const stamp = DateTime.now().toFormat('h:mm a');
    const summary = `Board updates at ${stamp} — ${parts.join(' · ')}`;

    await sendProactive(ref, async ctx => { await ctx.sendActivity(summary); });
}

// Small helper so tests can reach the classifier surface without importing the
// whole reconcile module machinery.
export const _internal = { classifyUpdateText, isSafeForwardTransition };

// (avoid unused-import warning under strict TS)
export type _KeepTypes = TeamMember | JiraIssue;
