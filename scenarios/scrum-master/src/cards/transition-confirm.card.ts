// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Adaptive Card factory for the "confirm risky transitions" DM to the SM
 * (MVP 2 — Reconcile). Only shown when the reconciler couldn't safely
 * auto-apply an available Jira transition (backwards move, skip step).
 * Changes with no matching Jira transition are listed as information only;
 * they can never be applied, so they get no approval toggle.
 */

import { Attachment } from './standup-request.card';

export interface ProposedTransition {
    issueKey: string;
    url: string;
    summary: string;
    statusFrom: string;
    statusTo: string;
    transitionId: string;
    reason: string;               // human-readable rationale
}

/** A reported status change the Jira workflow offers no transition for. */
export type ManualFollowUp = Omit<ProposedTransition, 'transitionId'>;

export interface TransitionConfirmCardParams {
    standupId: string;
    proposalId: string;
    sprintName: string;
    autoAppliedCount: number;
    transitions: ProposedTransition[];
    manualFollowUps?: ManualFollowUp[];
}

export function buildTransitionConfirmCard(p: TransitionConfirmCardParams): Attachment {
    const rows = p.transitions.map(t => ({
        type: 'Container',
        separator: true,
        items: [
            {
                type: 'TextBlock', wrap: true, weight: 'Bolder',
                text: `[${t.issueKey}](${t.url}) — ${t.summary}`
            },
            {
                type: 'TextBlock', wrap: true,
                text: `**${t.statusFrom} → ${t.statusTo}** (${t.reason})`
            },
            {
                type: 'Input.Toggle',
                id: `approve_${t.issueKey}`,
                title: 'Approve this change',
                value: 'false',
                valueOn: 'true', valueOff: 'false',
            },
        ],
    }));

    const manual = p.manualFollowUps ?? [];
    const manualSection = manual.length === 0 ? [] : [
        {
            type: 'TextBlock', wrap: true, weight: 'Bolder', spacing: 'Large', separator: true,
            text: 'Update manually in Jira (no matching workflow transition)',
        },
        ...manual.map(m => ({
            type: 'TextBlock', wrap: true,
            text: `[${m.issueKey}](${m.url}) — ${m.summary}: **${m.statusFrom} → ${m.statusTo}** (${m.reason})`,
        })),
    ];

    return {
        contentType: 'application/vnd.microsoft.card.adaptive',
        content: {
            type: 'AdaptiveCard',
            $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
            version: '1.5',
            body: [
                {
                    type: 'TextBlock', size: 'Medium', weight: 'Bolder',
                    text: `Review board changes for Sprint ${p.sprintName}`
                },
                {
                    type: 'TextBlock', wrap: true, isSubtle: true,
                    text: `I applied ${p.autoAppliedCount} straightforward status change${p.autoAppliedCount === 1 ? '' : 's'}. The ones below need your call.`
                },
                ...rows,
                ...manualSection,
            ],
            actions: [
                {
                    type: 'Action.Submit', title: 'Apply approved', style: 'positive',
                    data: {
                        action: 'reconcile.apply',
                        standupId: p.standupId,
                        proposalId: p.proposalId,
                    },
                },
                {
                    type: 'Action.Submit', title: 'Skip all',
                    data: { action: 'reconcile.skipAll', standupId: p.standupId, proposalId: p.proposalId },
                },
            ],
        },
    };
}
