// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

function load(file, mocks) {
    const filename = path.resolve(__dirname, '..', ...file.split(/[\\/]+/));
    const original = Module._load;
    delete require.cache[filename];
    Module._load = function (request, parent, isMain) {
        return Object.hasOwn(mocks, request) ? mocks[request] : original.call(this, request, parent, isMain);
    };
    try { return require(filename); }
    finally { Module._load = original; }
}

const isoDaysAgo = days => new Date(Date.now() - days * 86_400_000).toISOString();
const sprint = { id: 21, name: 'Sprint 21', state: 'closed', startDate: isoDaysAgo(15), endDate: isoDaysAgo(1), goal: null };
function issue(key, issueType, status, summary = key) {
    return { key, id: key, issueType, status, summary, url: `https://example.test/${key}`, assignee: null, storyPoints: 1 };
}
function reportFixture(overrides = {}) {
    const sent = [];
    const updates = [];
    let claimed = false;
    const jira = {
        getSprints: async state => state === 'closed' ? [sprint] : state === 'future'
            ? [{ ...sprint, id: 22, name: 'Quarterly delivery', startDate: isoDaysAgo(0) }] : [],
        getSprint: async () => sprint,
        searchSprintIssues: async () => [issue('T-1', 'Task', 'Done', 'Ship search'), issue('T-2', 'Task', 'To Do', 'Finish search')],
        getSprintSubtasks: async () => [],
    };
    const report = load('src\\handlers\\report.ts', {
        '../services/jira': { getJiraClient: () => jira },
        '../config': { getScheduleConfig: () => ({ timezone: 'UTC', closeReportLookbackDays: 7 }) },
        '../services/sharepoint': {
            listItems: async () => [],
            findByField: async key => key === 'teamsConfig'
                ? (overrides.smOnly ? [] : [{ fields: { ConversationRef: '{"target":"channel"}' } }]) : [],
            claimSprintReport: async () => {
                if (claimed) return null;
                claimed = true;
                return 'claim-1';
            },
            updateItem: async (...args) => {
                updates.push(args);
                if (overrides.persistenceError) throw new Error('Persistence failed');
                if (args[2].State === 'failed') claimed = false;
            },
        },
        '../services/team-roster': { listTeamMembers: async () => [{ Role: 'SM', conversationReference: { target: 'sm' } }] },
        '../services/proactive': {
            sendProactive: async (ref, callback) => {
                sent.push(ref.target);
                if (overrides.proactive) return overrides.proactive(ref, callback);
                if (overrides.send) return overrides.send(ref, callback, sent);
                if (overrides.failAll || ref.target === 'channel') return { ok: false };
                await callback({ sendActivity: async text => { sent.push(text); } });
                return { ok: true };
            },
        },
    });
    return { ...report, sent, updates };
}

test('close report chooses closed sprint, falls back after failed channel send, includes Tasks and next sprint', async () => {
    const fixture = reportFixture();
    const result = await fixture.runSprintCloseReport();
    assert.equal(result.uploaded, true);
    assert.equal(result.counts.tasksDone, 1);
    assert.deepEqual(fixture.sent.slice(0, 2), ['channel', 'sm']);
    const markdown = fixture.sent[2];
    assert.match(markdown, /Sprint 21/);
    assert.match(markdown, /Ship search/);
    assert.match(markdown, /Carry-over: Finish search/);
    assert.match(markdown, /Quarterly delivery/);
    assert.doesNotMatch(markdown, /Nothing shipped|Sprint 2\s*\|/);
    assert.equal(fixture.updates[0][2].State, 'sent');
    assert.equal((await fixture.runSprintCloseReport({ force: true })).uploaded, false);
    assert.equal(fixture.sent.length, 3);
});

test('all failed deliveries remain retryable and never report success', async () => {
    const fixture = reportFixture({ failAll: true });
    assert.equal((await fixture.runSprintCloseReport()).uploaded, false);
    assert.equal(fixture.updates[0][2].State, 'failed');
    assert.equal((await fixture.runSprintCloseReport()).uploaded, false);
    assert.equal(fixture.sent.length, 4);
});

test('concurrent report workers acquire one per-sprint delivery claim', async () => {
    const fixture = reportFixture();
    const results = await Promise.all([fixture.runSprintCloseReport(), fixture.runSprintCloseReport()]);
    assert.equal(results.filter(r => r.uploaded).length, 1);
    assert.equal(fixture.sent.filter(s => s === 'sm').length, 1);
});

test('uncertain close-report sends retain claims and never fall back or replay', async () => {
    for (const smOnly of [false, true]) {
        for (const status of [undefined, 408, 500]) {
            const f = reportFixture({
                smOnly,
                send: async (_ref, callback, sent) => {
                    try {
                        await callback({ sendActivity: async text => {
                            sent.push(text); // Teams accepted it before the acknowledgement was lost.
                            throw Object.assign(new Error('Acknowledgement lost'), { statusCode: status });
                        } });
                    } catch (error) {
                        return { ok: false, error: error.message };
                    }
                },
            });
            const result = await f.runSprintCloseReport();
            assert.equal(result.uploaded, false);
            assert.match(result.note, /delivery is uncertain.*remains claimed/i);
            assert.equal(f.updates.length, 0);
            assert.equal(f.sent.filter(item => item === 'channel' || item === 'sm').length, 1);
            assert.equal((await f.runSprintCloseReport({ force: true })).uploaded, false);
            assert.equal(f.sent.length, 2, 'The claimed report must not send again');
        }
    }
});

test('confirmed close-report rejection permits fallback and retry', async () => {
    for (const status of [400, 401, 403, 413, 429]) {
        const f = reportFixture({
            send: async (ref, callback, sent) => {
                if (ref.target === 'sm') {
                    await callback({ sendActivity: async text => { sent.push(text); } });
                    return { ok: true };
                }
                try {
                    await callback({ sendActivity: async () => {
                        throw Object.assign(new Error('Rejected'), { statusCode: status });
                    } });
                } catch (error) {
                    return { ok: false, error: error.message };
                }
            },
        });
        assert.equal((await f.runSprintCloseReport()).uploaded, true);
        assert.deepEqual(f.sent.slice(0, 2), ['channel', 'sm']);
        assert.equal(f.updates[0][2].State, 'sent');
    }
    const f = reportFixture({ smOnly: true, send: async (_ref, callback) => {
        try {
            await callback({ sendActivity: async () => {
                throw Object.assign(new Error('Rejected'), { status: 403 });
            } });
        } catch (error) { return { ok: false, error: error.message }; }
    } });
    for (let retry = 0; retry < 2; retry++) {
        assert.equal((await f.runSprintCloseReport()).uploaded, false);
        assert.equal(f.updates[retry][2].State, 'failed');
    }
});

test('a report accepted before helper or persistence failure keeps its claim', async () => {
    const f = reportFixture({ send: async (_ref, callback, sent) => {
        await callback({ sendActivity: async text => { sent.push(text); } });
        throw new Error('Failure after sending');
    } });
    assert.match((await f.runSprintCloseReport()).note, /uncertain/);
    assert.equal(f.updates.length, 0);
    assert.equal(f.sent.length, 2);
    assert.equal((await f.runSprintCloseReport()).uploaded, false);
    const stored = reportFixture({ persistenceError: true });
    await assert.rejects(stored.runSprintCloseReport(), /Persistence failed/);
    assert.equal(stored.updates[0][2].State, 'sent');
    assert.equal((await stored.runSprintCloseReport()).uploaded, false);
    assert.equal(stored.sent.length, 3);
});

test('real proactive helper transport failures leave close-report delivery uncertain', async () => {
    const previous = process.env.connections__service_connection__settings__clientId;
    process.env.connections__service_connection__settings__clientId = 'offline-client';
    let accepted = 0;
    try {
        const { sendProactive } = load('src\\services\\proactive.ts', {
            '../agent': { agentApplication: {
                authorization: {},
                adapter: { continueConversation: async (_id, _reference, logic) => {
                    await logic({ sendActivity: async () => {
                        accepted++;
                        throw new Error('Connection reset after Teams accepted report');
                    } });
                } },
            } },
            '../observability': { runWithObservabilityContext: async (_context, _authorization, logic) => logic() },
        });
        const f = reportFixture({ smOnly: true, proactive: sendProactive });
        const result = await f.runSprintCloseReport();
        assert.match(result.note, /delivery is uncertain.*remains claimed/i);
        assert.equal(accepted, 1);
        assert.equal(f.updates.length, 0);
        await f.runSprintCloseReport();
        assert.equal(accepted, 1);
    } finally {
        if (previous === undefined) delete process.env.connections__service_connection__settings__clientId;
        else process.env.connections__service_connection__settings__clientId = previous;
    }
});

test('report never invents a Sprint 2 target when the next sprint is unknown', () => {
    const fixture = reportFixture();
    const markdown = fixture.buildSprintReportMarkdown({
        sprint,
        stories: [issue('T-2', 'Task', 'To Do', 'Finish search')],
        subtasks: [],
        blockers: [],
        tz: 'UTC',
    });
    assert.match(markdown, /Next sprint \(TBD\)/);
    assert.match(markdown, /Carry-over to Next Sprint/);
    assert.doesNotMatch(markdown, /Sprint 2\s*\|/);
});

function summaryFixture(send, channelRef = '{"target":"channel"}', store, sendToSm) {
    const attempts = [];
    store ??= load('src\\services\\sharepoint.ts', {
        '../config': { getJiraMode: () => 'mock' },
        './graph': { getGraphClient: () => { assert.fail('No live Graph calls expected'); } },
    });
    const summary = load('src\\handlers\\sprint-summary.ts', {
        '../services/jira': { getJiraClient: () => ({
            getActiveSprint: async () => sprint,
            searchSprintIssues: async () => [],
            getSprintSubtasks: async () => [],
        }) },
        '../config': { getScheduleConfig: () => ({ timezone: 'UTC' }) },
        '../services/sharepoint': {
            ...store,
            findByField: async (list, ...args) => list === 'teamsConfig'
                ? [{ fields: { ConversationRef: channelRef } }] : store.findByField(list, ...args),
            updateItem: (...args) => store.updateItem(...args),
        },
        '../services/team-roster': { listTeamMembers: async () => [{ Role: 'SM', conversationReference: { target: 'sm' } }] },
        '../services/proactive': { sendProactive: async (ref, callback) => {
            attempts.push(ref.target);
            if (ref.target === 'channel') return send(callback);
            if (sendToSm) return sendToSm(callback);
            await callback({ sendActivity: async () => {} });
            return { ok: true };
        } },
    });
    return { ...summary, attempts, store };
}

test('mid-sprint summary never falls back after uncertain channel delivery', async () => {
    for (const status of [undefined, 408, 500, 503]) {
        for (const swallowed of [false, true]) {
            const f = summaryFixture(async callback => {
                try {
                    await callback({ sendActivity: async () => {
                        throw Object.assign(new Error('Acknowledgement lost'), { statusCode: status });
                    } });
                } catch (error) {
                    if (!swallowed) throw error;
                    return { ok: false, error: error.message };
                }
            });
            const result = await f.runSprintSummary({ force: true });
            assert.equal(result.uploaded, false);
            assert.match(result.error, /Channel: Acknowledgement lost/);
            assert.match(result.note, /delivery is uncertain.*Inspect Teams/i);
            assert.deepEqual(f.attempts, ['channel']);
            assert.match((await f.runSprintSummary({ force: true })).note, /already delivered or claimed/);
            assert.deepEqual(f.attempts, ['channel']);
            const rows = await f.store.listItems('sprintReportsDelivery');
            assert.equal(rows[0].fields.State, 'claimed');
        }
    }
    for (const swallowed of [false, true]) {
        const f = summaryFixture(async callback => {
            await callback({ sendActivity: async () => {} });
            if (swallowed) return { ok: false, error: 'Adapter failed after sending' };
            throw new Error('Adapter failed after sending');
        });
        assert.match((await f.runSprintSummary({ force: true })).note, /delivery is uncertain/);
        assert.deepEqual(f.attempts, ['channel']);
        await f.runSprintSummary({ force: true });
        assert.deepEqual(f.attempts, ['channel']);
    }
});

test('T-2 report claims survive handler reload and prevent concurrent or forced duplicate sends', async () => {
    let release, entered;
    const started = new Promise(resolve => { entered = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    const first = summaryFixture(async callback => {
        entered();
        await held;
        await callback({ sendActivity: async () => {} });
        return { ok: true };
    });
    const send = first.runSprintSummary({ force: true });
    await started;
    const otherWorker = summaryFixture(async () => { assert.fail('Concurrent worker must not send'); }, undefined, first.store);
    assert.match((await otherWorker.runSprintSummary({ force: true })).note, /already delivered or claimed/);
    release();
    assert.equal((await send).uploaded, true);
    const restarted = summaryFixture(async () => { assert.fail('Confirmed delivery must not replay'); }, undefined, first.store);
    assert.match((await restarted.runSprintSummary({ force: true })).note, /already delivered or claimed/);
    const rows = await first.store.listItems('sprintReportsDelivery');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].fields.DeliveryKey, 'sprint-summary:21');
    assert.equal(rows[0].fields.State, 'sent');
    assert.ok(rows[0].fields.DeliveredUtc);
    assert.ok(await first.store.claimSprintReport(21), 'Close-report key must remain independent');
});

test('T-2 delivery persistence failure after acceptance retains its claim', async () => {
    const f = summaryFixture(async callback => {
        await callback({ sendActivity: async () => {} });
        return { ok: true };
    });
    f.store.updateItem = async () => { throw new Error('Persistence failed'); };
    await assert.rejects(f.runSprintSummary({ force: true }), /Persistence failed/);
    assert.match((await f.runSprintSummary({ force: true })).note, /already delivered or claimed/);
    assert.deepEqual(f.attempts, ['channel']);
    assert.equal((await f.store.listItems('sprintReportsDelivery'))[0].fields.State, 'claimed');
});

test('confirmed T-2 delivery failures release the durable claim for later retry', async () => {
    for (const status of [undefined, 403]) {
        let failing = true;
        const send = async callback => {
            if (failing && status === undefined) return { ok: false, error: 'Adapter unavailable' };
            try {
                await callback({ sendActivity: async () => {
                    if (failing) throw Object.assign(new Error('Rejected'), { statusCode: status });
                } });
                return { ok: true };
            } catch (error) { return { ok: false, error: error.message }; }
        };
        const f = summaryFixture(send, undefined, undefined, send);
        const result = await f.runSprintSummary({ force: true });
        assert.equal(result.uploaded, false);
        assert.ok(result.error);
        assert.equal((await f.store.listItems('sprintReportsDelivery'))[0].fields.State, 'failed');
        failing = false;
        assert.equal((await f.runSprintSummary({ force: true })).uploaded, true);
        assert.deepEqual(f.attempts, ['channel', 'sm', 'channel']);
        assert.equal((await f.store.listItems('sprintReportsDelivery'))[0].fields.State, 'sent');
    }
});
test('mid-sprint summary falls back only before send or after confirmed rejection', async () => {
    for (const field of ['statusCode', 'status']) {
        for (const status of [400, 401, 403, 413, 429]) {
            const f = summaryFixture(async callback => {
                try {
                    await callback({ sendActivity: async () => {
                        throw Object.assign(new Error('Rejected'), { [field]: status });
                    } });
                } catch (error) { return { ok: false, error: error.message }; }
            });
            assert.equal((await f.runSprintSummary({ force: true })).uploaded, true);
            assert.deepEqual(f.attempts, ['channel', 'sm']);
        }
    }
    for (const send of [
        async () => ({ ok: false, error: 'Could not start proactive turn' }),
        async () => { throw new Error('Could not start proactive turn'); },
    ]) {
        const f = summaryFixture(send);
        assert.equal((await f.runSprintSummary({ force: true })).uploaded, true);
        assert.deepEqual(f.attempts, ['channel', 'sm']);
    }
    const invalid = summaryFixture(async () => { throw new Error('Must not send'); }, '{invalid');
    assert.equal((await invalid.runSprintSummary({ force: true })).uploaded, true);
    assert.deepEqual(invalid.attempts, ['sm']);
    const success = summaryFixture(async callback => {
        await callback({ sendActivity: async () => {} });
        return { ok: true };
    });
    assert.equal((await success.runSprintSummary({ force: true })).uploaded, true);
    assert.deepEqual(success.attempts, ['channel']);
});

test('report quotes completed work instead of inventing compliance, deployment or production outcomes', () => {
    const { buildSprintReportMarkdown } = reportFixture();
    const markdown = buildSprintReportMarkdown({
        sprint,
        stories: [
            issue('T-1', 'Task', 'Done', 'Investigate WCAG gaps'),
            issue('T-2', 'Task', 'Done', 'Create CI/CD pipeline'),
            issue('T-3', 'Bug', 'Done', 'Fix local test fixture'),
            issue('T-4', 'Task', 'To Do', 'Achieve accessibility compliance'),
            issue('T-6', 'Task', 'Done', 'Create UAT deployment checklist'),
        ],
        subtasks: [issue('T-5', 'Sub-task', 'Done', 'Investigate E2E testing')],
        blockers: [], tz: 'UTC',
    });
    assert.match(markdown, /Investigate WCAG gaps \(\[T-1\]/);
    assert.match(markdown, /Create CI\/CD pipeline \(\[T-2\]/);
    assert.match(markdown, /Fix local test fixture \(\[T-3\]/);
    assert.match(markdown, /Investigate E2E testing \(\[T-5\]/);
    assert.doesNotMatch(markdown, /Accessibility compliance \(WCAG|Deployed across environments|production issue|safeguarding critical flows|Accessible and inclusive UI/);
    assert.doesNotMatch(markdown, /\| (Deployments|Production \/ UAT Releases|Accessibility Reviews|E2E Test Executions) \|/);
    assert.match(markdown, /\| Production \/ UAT-related Tasks Completed \| \*\*1\*\*/);
    const improvements = markdown.split('**Improvements**')[1].split('**Bug Fixes**')[0];
    assert.doesNotMatch(improvements, /Achieve accessibility compliance/);
});

test('chase propagates lookup failures and retries failed sends without repeating successful notifications', async () => {
    let lookupFails = true, sendFails = true, ownerPings = 0, escalations = 0;
    const chase = load('src\\handlers\\chase.ts', {
        '../services/sharepoint': { findByField: async () => {
            if (lookupFails) throw new Error('SharePoint 503');
            return [{ id: 'blocker-1', fields: {
                Title: 'T-1', State: 'open', OwnerAadId: 'owner', ReporterAadId: 'reporter',
            } }];
        } },
        '../services/team-roster': { listTeamMembers: async () => [
            { AadObjectId: 'owner', conversationReference: { target: 'owner' } },
            { AadObjectId: 'sm', Role: 'SM', conversationReference: { target: 'sm' } },
        ] },
        '../services/jira': { getJiraClient: () => ({ getIssue: async () => ({ summary: 'Task', status: 'To Do' }) }) },
        '../services/proactive': { sendProactive: async ref => {
            if (ref.target === 'owner') { ownerPings++; return { ok: true }; }
            escalations++;
            return { ok: !sendFails, error: 'Connector unavailable' };
        } },
        '../config': { getJiraMode: () => 'live' }, '../agent': {},
    });
    const session = { standupId: 'retry-chase', sprintName: 'Sprint' };
    await assert.rejects(chase.chaseAfterStandup(session), /SharePoint 503/);
    assert.equal(ownerPings, 0);
    assert.equal(escalations, 0);
    lookupFails = false;
    await assert.rejects(chase.chaseAfterStandup(session), /escalation delivery failed/);
    assert.equal(ownerPings, 1);
    sendFails = false;
    await chase.chaseAfterStandup(session);
    assert.equal(ownerPings, 1);
    assert.equal(escalations, 2);
});

test('offline SharePoint CRUD and per-sprint claim are isolated and atomic', async () => {
    const sp = load('src\\services\\sharepoint.ts', {
        './graph': { getGraphClient: () => { throw new Error('Offline mode must not use Graph'); } },
        '../config': { getJiraMode: () => 'mock' },
    });
    const row = await sp.createItem('blockers', { Title: 'TASK-1', State: 'open' });
    const claims = await Promise.all([sp.claimItemState('blockers', row.id, 'open', 'booking'), sp.claimItemState('blockers', row.id, 'open', 'booking')]);
    assert.deepEqual(claims, [true, false]);
    const read = await sp.findByTitle('blockers', 'TASK-1');
    read.fields.State = 'tampered';
    assert.equal((await sp.listItems('blockers'))[0].fields.State, 'booking');
    const reportClaims = await Promise.all([sp.claimSprintReport(21), sp.claimSprintReport(21)]);
    assert.equal(reportClaims.filter(Boolean).length, 1);
    await sp.updateItem('sprintReportsDelivery', reportClaims.find(Boolean), { State: 'failed' });
    assert.ok(await sp.claimSprintReport(21));
    assert.deepEqual(sp.LIST_SCHEMAS.sprintReportsDelivery.columns.find(c => c.name === 'DeliveryKey'), {
        name: 'DeliveryKey', type: 'text', unique: true,
    });
});

test('SharePoint live claims use ETag conditional writes and reject a losing worker', async () => {
    const headers = [];
    const sp = load('src\\services\\sharepoint.ts', {
        '../config': { getJiraMode: () => 'live', getSharePointConfig: () => ({ siteUrl: 'https://example.test/sites/test', listsPrefix: 'SMA_' }) },
        './graph': {
            getGraphClient: () => ({
                api: endpoint => ({
                    get: async () => endpoint.includes('?$expand')
                        ? { fields: { State: 'open' }, eTag: '"1"' } : { id: 'site' },
                    header: (name, value) => {
                        headers.push([name, value]);
                        return { update: async () => { throw Object.assign(new Error('Conflict'), { statusCode: 412 }); } };
                    },
                }),
            }),
        },
    });
    assert.equal(await sp.claimItemState('blockers', '1', 'open', 'booking'), false);
    assert.deepEqual(headers, [['If-Match', '"1"']]);
});

test('meeting cards cannot book twice concurrently, after success, or after resolution', async () => {
    let state = 'open';
    let meetingId;
    let creations = 0;
    let proposalId;
    const sm = { AadObjectId: 'sm', Role: 'SM', Email: 'sm@example.test', Title: 'SM' };
    const chase = load('src\\handlers\\chase.ts', {
        '../services/jira': {},
        '../services/team-roster': { getMemberByAadId: async () => ({ Email: 'test@example.test', Title: 'Test' }) },
        '../services/proactive': {
            sendProactive: async (_ref, callback) => {
                await callback({ sendActivity: async activity => {
                    if (activity?.attachments) proposalId = activity.attachments[0].proposalId;
                } });
                return { ok: true };
            },
        },
        '../services/sharepoint': {
            findByField: async () => [{ id: 'blocker-1', fields: { Title: 'T-1', State: state, MeetingEventId: meetingId, OwnerAadId: 'owner', ReporterAadId: 'reporter', BlockerText: 'Help' } }],
            findByTitle: async () => null,
            claimItemState: async (_key, _id, expected, next) => {
                if (state !== expected) return false;
                state = next;
                return true;
            },
            updateItem: async (_key, _id, fields) => { state = fields.State; meetingId = fields.MeetingEventId; },
        },
        '../config': { getScheduleConfig: () => ({ timezone: 'UTC' }), getJiraMode: () => 'live' },
        '../services/authorization': { requireScrumMaster: async () => sm, getScrumMaster: async () => sm },
        '../cards/blocker-escalation.card': {},
        '../cards/meeting-propose.card': { buildMeetingProposeCard: value => value },
        '../services/calendar': {
            findUnblockSlots: async () => [{
                startIso: '2030-01-01T10:00:00Z', endIso: '2030-01-01T10:30:00Z', label: 'Offered slot',
            }],
            createUnblockMeeting: async () => { creations++; return { id: 'event-1', webLink: 'https://example.test/event' }; },
        },
        '../services/helperMatcher': { findHelperForBlocker: async () => null },
        '../agent': { agentApplication: { authorization: {} } },
    });
    const context = value => ({ activity: { value, from: { aadObjectId: 'sm' },
        getConversationReference: () => ({}) }, sendActivity: async () => {} });
    await chase.handleBlockerSubmit(context({ action: 'blocker.proposeSlots', blockerId: 'blocker-1', issueKey: 'T-1' }));
    for (let i = 0; i < 10 && !proposalId; i++) await new Promise(resolve => setImmediate(resolve));
    assert.ok(proposalId);
    const value = { action: 'meeting.book', proposalId, slot: '2030-01-01T10:00:00Z|2030-01-01T10:30:00Z' };
    await Promise.all([chase.handleMeetingSubmit(context(value)), chase.handleMeetingSubmit(context(value))]);
    for (let i = 0; i < 10 && state !== 'booked'; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(creations, 1);
    assert.equal(state, 'booked');
    assert.equal(meetingId, 'event-1');
    await chase.handleMeetingSubmit(context(value));
    state = 'resolved';
    await chase.handleMeetingSubmit(context(value));
    assert.equal(creations, 1);
});

test('Jira reads all sprint, issue and token-based subtask pages', async () => {
    const calls = [];
    const raw = n => ({ id: String(n), key: `T-${n}`, fields: {
        summary: `Issue ${n}`, status: { name: 'Done' }, project: { key: 'T' },
        issuetype: { name: n >= 3 ? 'Sub-task' : 'Task', subtask: n >= 3 },
        ...(n >= 3 ? { parent: { key: 'T-1' } } : {}),
    } });
    const http = {
        get: async (url, options) => {
            calls.push([url, options.params]);
            if (url.endsWith('/sprint')) return { data: options.params.startAt === 0
                ? { values: [sprint], isLast: false } : { values: [{ ...sprint, id: 22 }], isLast: true } };
            return { data: options.params.startAt === 0 ? { issues: [raw(1)], total: 2 } : { issues: [raw(2)], total: 2 } };
        },
        post: async (_url, body) => {
            calls.push(['post', body]);
            return { data: body.nextPageToken ? { issues: [raw(4)], isLast: true } : { issues: [raw(3)], nextPageToken: 'next' } };
        },
    };
    let attached = false;
    const { LiveJiraClient } = load('src\\services\\jira.ts', {
        axios: { create: () => http },
        '../config': {},
        '../mock/jira-mock': {},
        '../util/httpLogger': { attachHttpLogging: client => { attached = client === http; } },
    });
    const client = new LiveJiraClient({ email: 'test', apiToken: 'placeholder', baseUrl: 'https://example.test', boardId: 1, projectKey: 'T' });
    assert.equal(attached, true);
    assert.equal((await client.getSprints('closed')).length, 2);
    assert.deepEqual((await client.searchSprintIssues(21)).map(i => i.key), ['T-1', 'T-2']);
    assert.deepEqual((await client.getSprintSubtasks(21, ['T-1'])).map(i => i.key), ['T-3', 'T-4']);
    assert.equal(calls.find(c => c[0] === 'post' && c[1].nextPageToken)[1].nextPageToken, 'next');
});

test('local schedules use UTC and nightly includes mid-sprint summary even if Warn fails', async () => {
    const jobs = [];
    const calls = [];
    const { startLocalScheduler } = load('src\\cron\\local-scheduler.ts', {
        'node-cron': { schedule: (...args) => jobs.push(args) },
        '../config': { getScheduleConfig: () => ({ localCron: true, timezone: 'Asia/Kolkata', standupCron: 'standup', nightlyCron: 'nightly' }) },
        '../handlers/standup': { triggerStandup: async () => {} },
        '../handlers/warn': { runWarnCheck: async () => { calls.push('warn'); throw new Error('test failure'); } },
        '../handlers/report': { runSprintCloseReport: async () => calls.push('close') },
        '../handlers/sprint-summary': { runSprintSummary: async () => calls.push('mid') },
    });
    startLocalScheduler();
    assert.deepEqual(jobs.map(j => j[2].timezone), ['UTC', 'UTC']);
    await jobs[1][1]();
    assert.deepEqual(calls, ['warn', 'close', 'mid']);
});

test('Functions timers declare explicit retries and reject non-UTC host timezone', () => {
    const timers = [];
    const oldTimezone = process.env.WEBSITE_TIME_ZONE;
    delete process.env.WEBSITE_TIME_ZONE;
    const mocks = { '@azure/functions': { app: { timer: (name, options) => timers.push([name, options]) } }, axios: {} };
    try {
        load('azure-functions\\src\\index.ts', mocks);
        assert.equal(timers.length, 2);
        for (const [name, options] of timers) {
            assert.deepEqual(options.retry, {
                strategy: 'fixedDelay', maxRetryCount: 3,
                delayInterval: { seconds: name === 'StandupTimer' ? 90 : 150 },
            });
        }
        process.env.WEBSITE_TIME_ZONE = 'India Standard Time';
        assert.throws(() => load('azure-functions\\src\\index.ts', mocks), /UTC/);
    } finally {
        if (oldTimezone === undefined) delete process.env.WEBSITE_TIME_ZONE;
        else process.env.WEBSITE_TIME_ZONE = oldTimezone;
    }
});
