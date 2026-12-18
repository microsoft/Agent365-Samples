// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');
const sessions = require('../src/services/session-store');

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

let sprintId = 991000;
function makeSession(expected = ['dev']) {
    const id = ++sprintId;
    return sessions.upsertSession({
        standupId: sessions.makeStandupId(id), sprintId: id, sprintName: 'Lifecycle sprint',
        state: 'open', startedUtc: new Date().toISOString(),
        cutoffUtc: new Date(Date.now() - 1000).toISOString(), initiatedByAadId: null,
        itemsByAssignee: new Map(expected.map(user => [user, [{
            key: 'SCRUM-1', summary: 'Assigned work', status: 'To Do', url: 'https://jira.invalid/SCRUM-1',
        }]])), expectedResponders: new Set(expected),
        sentTo: new Set(expected), unreachable: new Set(), responses: new Map(),
    });
}

function submitContext(session, user = 'dev', blocked = false) {
    const messages = [];
    return {
        messages,
        activity: {
            from: { aadObjectId: user, name: user },
            value: {
                standupId: session.standupId, assigneeAadId: user,
                'update_SCRUM-1': 'Accepted update before cutoff',
                'blocker_SCRUM-1': String(blocked), 'blockerText_SCRUM-1': 'Dependency',
            },
            getConversationReference: () => ({ messages }),
        },
        sendActivity: async message => { messages.push(message); },
    };
}

async function settleSubmission(session) {
    await sessions.waitForSessionSubmissions(session);
    for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve));
}

async function withStandup(overrides, run) {
    const filename = require.resolve('../src/handlers/standup');
    const load = Module._load;
    const stubs = {
        '../config': {
            getJiraMode: () => 'live',
            getScheduleConfig: () => ({ timezone: 'UTC', cutoffHours: 0 }),
        },
        '../services/sharepoint': {
            saveStandupSnapshot: async content => content,
            loadStandupSnapshot: async content => JSON.parse(content),
            createItem: async () => ({ id: 'response' }),
            claimStandupSession: async fields => ({ id: 'session', fields }),
            findByTitle: async () => null,
            findByField: async () => [{ fields: { ConversationRef: '{}' } }],
            updateItem: async () => {},
        },
        '../services/jira': { getJiraClient: () => ({ addComment: async () => {} }) },
        '../services/team-roster': { listTeamMembers: async () => [] },
        '../services/proactive': {
            sendProactive: async (reference, logic) => {
                await logic({ sendActivity: async message => { reference.messages?.push(message); } });
                return { ok: true };
            },
        },
        '../services/standup-delivery': { deliverStandupRequest: async (_id, _user, send) => {
            const result = await send(() => {}, () => {});
            if (!result.ok) throw new Error(result.error ?? 'Request delivery failed');
        } },
        '../cards/standup-request.card': { buildStandupRequestCard: value => value },
        '../cards/standup-summary.card': {
            ...require('../src/cards/standup-summary.card'),
            buildStandupSummaryCard: value => value,
        },
        './reconcile': { reconcileAfterStandup: async () => ({ autoApplied: [], needsConfirm: [], errors: [] }) },
        './chase': { chaseAfterStandup: async () => {} },
    };
    stubs['../cards/standup-request.card'].buildStandupSubmittedCard = value => value;
    for (const [request, values] of Object.entries(overrides)) {
        stubs[request] = { ...stubs[request], ...values };
    }
    const sendProactive = stubs['../services/proactive'].sendProactive;
    stubs['../services/proactive'].sendProactive = (reference, logic) => sendProactive(reference, context =>
        logic({ ...context, activity: context.activity ?? { getConversationReference: () => reference } }));
    if (!overrides['../services/sharepoint']?.claimStandupResponse) {
        stubs['../services/sharepoint'].claimStandupResponse = async fields => ({
            created: true,
            item: await stubs['../services/sharepoint'].createItem('standupResponses', fields),
        });
    }
    delete require.cache[filename];
    Module._load = function (request, parent, ...args) {
        if (parent?.filename === filename && Object.hasOwn(stubs, request)) return stubs[request];
        return load.call(this, request, parent, ...args);
    };
    try { await run(require(filename)); }
    finally {
        await new Promise(resolve => setImmediate(resolve));
        Module._load = load;
        delete require.cache[filename];
    }
}

test('explicit retained-session retries recover a previous-day run without querying or creating today', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-10T23:30:00Z') });
    const session = makeSession(['absent']);
    const cards = [];
    let summaries = 0, chases = 0, succeeds = false;
    session.cutoffUtc = '2026-11-11T09:00:00Z';
    await withStandup({
        '../config': { getScheduleConfig: () => ({ timezone: 'Asia/Kolkata', cutoffHours: 24 }) },
        '../cards/standup-summary.card': require('../src/cards/standup-summary.card'),
        '../services/jira': { getJiraClient: () => { throw new Error('Retry must not require an active sprint'); } },
        '../services/sharepoint': {
            claimStandupSession: async () => { assert.fail('Retry must not start a new run'); },
        },
        '../services/proactive': { sendProactive: async (_reference, logic) => {
            summaries++;
            if (succeeds) await logic({ sendActivity: async message => { cards.push(message.attachments[0].content); } });
            return { ok: succeeds };
        } },
        './chase': { chaseAfterStandup: async () => { chases++; } },
    }, async standup => {
        t.mock.timers.tick(48 * 3600_000);
        await assert.rejects(standup.summarizeStandup(session), /not delivered/);
        assert.equal(session.state, 'open');
        succeeds = true;
        const options = { source: 'command', retryStandupId: session.standupId };
        const retry = await standup.triggerStandup(options);
        assert.equal(retry.standupId, session.standupId);
        assert.match(retry.note, /without starting a new daily run/);
        assert.equal(summaries, 2);
        assert.equal(chases, 1);
        const subtitle = cards[0].body.find(part => part.text?.includes('**Date:**')).text;
        assert.match(subtitle, /\*\*Date:\*\* Wednesday, 11 November/);
        assert.doesNotMatch(subtitle, /13 November|10 November/);
        const completed = await standup.triggerStandup(options);
        assert.match(completed.note, /not retained.*No new run/);
        assert.equal(summaries, 2);
    });
});

test('daily initialization cannot consume overlapping retained-run retries or their acknowledgements', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-22T09:00:00Z') });
    const dailyLookup = deferred();
    const sessionsToRetry = [makeSession([]), makeSession([])];
    t.mock.timers.tick(24 * 3600_000);
    const acknowledgements = [[], []];
    let activeLookups = 0, summaries = 0;
    await withStandup({
        '../services/jira': { getJiraClient: () => ({
            getActiveSprint: async () => { activeLookups++; return dailyLookup.promise; },
        }) },
        '../services/proactive': { sendProactive: async () => {
            summaries++;
            return { ok: true };
        } },
    }, async standup => {
        const daily = standup.triggerStandup({ source: 'cron' });
        const retries = sessionsToRetry.map((session, index) => standup.triggerStandup({
            source: 'command', retryStandupId: session.standupId,
            turnContext: { sendActivity: async message => { acknowledgements[index].push(message); } },
        }));
        dailyLookup.resolve(null);
        const [dailyResult, ...results] = await Promise.all([daily, ...retries]);
        assert.equal(dailyResult.standupId, '');
        assert.equal(activeLookups, 1);
        assert.equal(summaries, 2);
        for (const [index, session] of sessionsToRetry.entries()) {
            assert.equal(results[index].standupId, session.standupId);
            assert.match(acknowledgements[index][0], /Retried retained standup/);
            assert.equal(session.state, 'summarized');
            assert.equal(session.chaseState, 'complete');
            assert.equal(sessions.getSession(session.standupId), undefined);
        }
    });
});

test('same-run trigger retries share work and release their in-flight entry after failure and success', async () => {
    const session = makeSession([]);
    const firstSend = deferred();
    let sends = 0;
    await withStandup({
        '../services/proactive': { sendProactive: async () => {
            sends++;
            return firstSend.promise;
        } },
    }, async standup => {
        const opts = { source: 'command', retryStandupId: session.standupId };
        const first = standup.triggerStandup(opts);
        assert.equal(standup.triggerStandup(opts), first);
        firstSend.resolve({ ok: false, error: 'Temporary delivery failure' });
        await assert.rejects(first, /not delivered/);
        assert.equal(session.state, 'open');
        const retry = standup.triggerStandup(opts);
        assert.notEqual(retry, first);
        await assert.rejects(retry, /not delivered/);
        assert.equal(sends, 2);
        session.cutoffUtc = new Date(Date.now() + 3600_000).toISOString();
        session.expectedResponders.add('waiting');
        const collecting = await standup.triggerStandup(opts);
        assert.match(collecting.note, /still collecting/);
        session.state = 'summarized';
        const completed = await standup.triggerStandup(opts);
        assert.match(completed.note, /without repeating its summary/);
    });
});

test('explicit prior-day retries do not finalize early or repeat an already delivered summary', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-10T09:00:00Z') });
    const session = makeSession(['absent']);
    session.cutoffUtc = '2026-11-12T09:00:00Z';
    let chases = 0;
    await withStandup({
        '../services/jira': { getJiraClient: () => { assert.fail('No active sprint lookup expected'); } },
        '../services/proactive': { sendProactive: async () => { assert.fail('Summary must not be sent'); } },
        './chase': { chaseAfterStandup: async () => { chases++; } },
    }, async standup => {
        t.mock.timers.tick(24 * 3600_000);
        const options = { source: 'command', retryStandupId: session.standupId };
        assert.match((await standup.triggerStandup(options)).note, /still collecting/);
        session.state = 'summarized';
        session.chaseState = 'failed';
        assert.match((await standup.triggerStandup(options)).note, /without repeating its summary/);
        assert.equal(chases, 1);
    });
});

test('transient roster failure leaves finalization retryable and concurrent retries finalize once', async () => {
    const session = makeSession([]);
    let lookups = 0, summaries = 0, reconciliations = 0;
    await withStandup({
        '../services/team-roster': { listTeamMembers: async () => {
            if (++lookups === 1) throw new Error('Transient roster failure');
            await new Promise(resolve => setImmediate(resolve));
            return [];
        } },
        '../cards/standup-summary.card': { buildStandupSummaryCard: value => { summaries++; return value; } },
        './reconcile': { reconcileAfterStandup: async () => {
            reconciliations++;
            return { autoApplied: [], needsConfirm: [], errors: [] };
        } },
    }, async standup => {
        await assert.rejects(standup.summarizeStandup(session), /Transient roster/);
        assert.equal(session.state, 'open');
        assert.equal(reconciliations, 0);
        assert.equal(summaries, 0);
        await Promise.all([standup.summarizeStandup(session), standup.summarizeStandup(session)]);
        assert.equal(reconciliations, 1);
        assert.equal(summaries, 1);
        assert.ok(sessions.getCompletedSession(session.standupId));
    });
});

test('multi-day standup cutoffs fire once through the maximum Node timer delay', async t => {
    for (const durationMs of [86_400_000, 2 * 86_400_000, 2_147_483_647]) {
        t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-11-03T09:00:00Z') });
        const id = ++sprintId;
        let summaries = 0;
        await withStandup({
            '../config': { getScheduleConfig: () => ({ timezone: 'UTC', cutoffHours: durationMs / 3600_000 }) },
            '../services/jira': { getJiraClient: () => ({
                getActiveSprint: async () => ({ id, name: 'Multi-day cutoff sprint' }),
                searchSprintIssues: async () => [],
                getSprintSubtasks: async () => [],
            }) },
            '../services/proactive': { sendProactive: async () => { summaries++; return { ok: true }; } },
        }, async standup => {
            const result = await standup.triggerStandup({ source: 'http' });
            const session = sessions.getSession(result.standupId);
            assert.ok(session.cutoffTimer);
            assert.equal(Date.parse(session.cutoffUtc) - Date.parse(session.startedUtc), durationMs);
            t.mock.timers.tick(durationMs - 1);
            assert.equal(summaries, 0);
            t.mock.timers.tick(1);
            for (let i = 0; i < 10 && !sessions.getCompletedSession(result.standupId); i++) {
                await new Promise(resolve => setImmediate(resolve));
            }
            assert.equal(summaries, 1);
            assert.equal(session.cutoffTimer, undefined);
            assert.equal(sessions.getSession(result.standupId), undefined);
            await standup.summarizeStandup(session);
            assert.equal(summaries, 1);
        });
        t.mock.timers.reset();
    }
});

test('failed early delivery preserves the future cutoff and recovery finalizes exactly once automatically', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-11-03T09:00:00Z') });
    const id = ++sprintId;
    let succeeds = false, deliveries = 0, summaries = 0, chases = 0;
    await withStandup({
        '../config': { getScheduleConfig: () => ({ timezone: 'UTC', cutoffHours: 4 }) },
        '../services/jira': { getJiraClient: () => ({
            getActiveSprint: async () => ({ id, name: 'Cutoff retry sprint' }),
            searchSprintIssues: async () => [],
            getSprintSubtasks: async () => [],
        }) },
        '../services/team-roster': { listTeamMembers: async () => [{
            Title: 'SM', Role: 'SM', AadObjectId: 'sm',
            conversationReference: { conversation: { id: 'sm-dm' } },
        }] },
        '../services/sharepoint': {
            findByTitle: async () => sessions.getSession(sessions.makeStandupId(id))
                ? { id: 'session' } : null,
        },
        '../services/proactive': { sendProactive: async () => {
            deliveries++;
            if (succeeds) summaries++;
            return { ok: succeeds, error: 'Temporary connector failure' };
        } },
        './chase': { chaseAfterStandup: async () => { chases++; } },
    }, async standup => {
        const result = await standup.triggerStandup({ source: 'http' });
        const session = sessions.getSession(result.standupId);
        const cutoffTimer = session.cutoffTimer;
        assert.ok(cutoffTimer);
        await assert.rejects(standup.summarizeStandup(session), /not delivered/);
        assert.equal(session.state, 'open');
        assert.equal(session.cutoffTimer, cutoffTimer);
        assert.equal(deliveries, 2);
        succeeds = true;
        t.mock.timers.tick(4 * 3600_000 - 1);
        assert.equal(deliveries, 2);
        t.mock.timers.tick(1);
        for (let i = 0; i < 10 && !sessions.getCompletedSession(result.standupId); i++) {
            await new Promise(resolve => setImmediate(resolve));
        }
        assert.equal(summaries, 1);
        assert.equal(chases, 1);
        assert.equal(session.cutoffTimer, undefined);
        assert.equal(sessions.getSession(result.standupId), undefined);
        assert.ok(sessions.getCompletedSession(result.standupId));
        await standup.summarizeStandup(session);
        t.mock.timers.tick(3600_000);
        assert.equal(summaries, 1);
        assert.equal(chases, 1);
    });
});

test('an early failure straddling cutoff recovers automatically once the in-flight delivery ends', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-11-06T09:00:00Z') });
    const id = ++sprintId;
    const entered = deferred(), delivery = deferred();
    let recovered = false, summaries = 0, chases = 0;
    await withStandup({
        '../config': { getScheduleConfig: () => ({ timezone: 'UTC', cutoffHours: 1 }) },
        '../services/jira': { getJiraClient: () => ({
            getActiveSprint: async () => ({ id, name: 'Deadline straddle' }),
            searchSprintIssues: async () => [], getSprintSubtasks: async () => [],
        }) },
        '../services/sharepoint': {
            findByTitle: async () => sessions.getSession(sessions.makeStandupId(id)) ? { id: 'session' } : null,
        },
        '../services/proactive': { sendProactive: async () => {
            if (!recovered) {
                entered.resolve();
                await delivery.promise;
                return { ok: false, error: 'Transient delivery failure' };
            }
            summaries++;
            return { ok: true };
        } },
        './chase': { chaseAfterStandup: async () => { chases++; } },
    }, async standup => {
        const result = await standup.triggerStandup({ source: 'http' });
        const session = sessions.getSession(result.standupId);
        const early = standup.summarizeStandup(session);
        await entered.promise;
        assert.equal(session.state, 'summarizing');
        t.mock.timers.tick(3600_000);
        assert.ok(session.cutoffTimer);
        delivery.resolve();
        await assert.rejects(early, /not delivered/);
        assert.equal(session.state, 'open');
        recovered = true;
        t.mock.timers.tick(60_000);
        for (let i = 0; i < 10 && !sessions.getCompletedSession(result.standupId); i++) {
            await new Promise(resolve => setImmediate(resolve));
        }
        assert.equal(summaries, 1);
        assert.equal(chases, 1);
        assert.ok(sessions.getCompletedSession(result.standupId));
        assert.equal(session.cutoffTimer, undefined);
        t.mock.timers.tick(60_000);
        assert.equal(summaries, 1);
    });
});

test('cutoff delivery failures retry three times at sixty-second intervals then retain the session for manual recovery', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-11-06T09:00:00Z') });
    const id = ++sprintId;
    let attempts = 0, recovered = false;
    const errors = [];
    const original = console.error;
    console.error = (...args) => errors.push(args.join(' '));
    try {
        await withStandup({
            '../config': { getScheduleConfig: () => ({ timezone: 'UTC', cutoffHours: 1 }) },
            '../services/jira': { getJiraClient: () => ({
                getActiveSprint: async () => ({ id, name: 'Retry cap' }),
                searchSprintIssues: async () => [], getSprintSubtasks: async () => [],
            }) },
            '../services/sharepoint': {
                findByTitle: async () => sessions.getSession(sessions.makeStandupId(id)) ? { id: 'session' } : null,
            },
            '../services/proactive': { sendProactive: async () => {
                attempts++;
                return { ok: recovered, error: 'Transient delivery failure' };
            } },
        }, async standup => {
            const result = await standup.triggerStandup({ source: 'http' });
            const session = sessions.getSession(result.standupId);
            for (let attempt = 0; attempt < 4; attempt++) {
                t.mock.timers.tick(attempt === 0 ? 3600_000 : 60_000);
                for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
                assert.equal(attempts, attempt + 1);
            }
            assert.equal(session.state, 'open');
            assert.equal(session.cutoffTimer, undefined);
            assert.match(errors.join('\n'), /retries exhausted/);
            t.mock.timers.tick(60_000);
            assert.equal(attempts, 4);
            recovered = true;
            await standup.triggerStandup({ source: 'http' });
            assert.equal(attempts, 5);
            assert.ok(sessions.getCompletedSession(result.standupId));
        });
    } finally { console.error = original; }
});

test('a roster lookup failure spanning cutoff leaves an automatic retry armed', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-11-06T09:00:00Z') });
    const id = ++sprintId;
    const entered = deferred(), release = deferred();
    let lookups = 0, summaries = 0;
    await withStandup({
        '../config': { getScheduleConfig: () => ({ timezone: 'UTC', cutoffHours: 1 }) },
        '../services/jira': { getJiraClient: () => ({
            getActiveSprint: async () => ({ id, name: 'Roster recovery' }),
            searchSprintIssues: async () => [], getSprintSubtasks: async () => [],
        }) },
        '../services/team-roster': { listTeamMembers: async () => {
            if (++lookups === 2) {
                entered.resolve();
                await release.promise;
                throw new Error('Temporary roster failure');
            }
            if (lookups === 3) throw new Error('Cutoff roster failure');
            return [];
        } },
        '../cards/standup-summary.card': { buildStandupSummaryCard: value => { summaries++; return value; } },
    }, async standup => {
        const result = await standup.triggerStandup({ source: 'http' });
        const session = sessions.getSession(result.standupId);
        const early = standup.summarizeStandup(session);
        await entered.promise;
        t.mock.timers.tick(3600_000);
        for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve));
        release.resolve();
        await assert.rejects(early, /Temporary roster/);
        assert.equal(session.state, 'open');
        assert.ok(session.cutoffTimer);
        t.mock.timers.tick(60_000);
        for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
        assert.equal(summaries, 1);
        assert.ok(sessions.getCompletedSession(session.standupId));
        assert.equal(session.cutoffTimer, undefined);
    });
});

test('completion lookup or write failure cannot skip chase, cleanup or the summary delivery guard', async () => {
    for (const failure of ['lookup', 'write']) {
        const session = makeSession([]);
        let summaries = 0, chases = 0;
        const errors = [];
        const original = console.error;
        console.error = (...args) => errors.push(args.join(' '));
        try {
            await withStandup({
                '../services/sharepoint': {
                    findByTitle: async () => {
                        if (failure === 'lookup') throw new Error('lookup unavailable');
                        return { id: 'session' };
                    },
                    updateItem: async () => { throw new Error('PATCH succeeded but refresh GET failed'); },
                },
                '../cards/standup-summary.card': { buildStandupSummaryCard: value => { summaries++; return value; } },
                './chase': { chaseAfterStandup: async () => { chases++; } },
            }, async standup => {
                await standup.summarizeStandup(session);
                await standup.summarizeStandup(session);
                assert.equal(summaries, 1);
                assert.equal(chases, 1);
                assert.equal(sessions.getSession(session.standupId), undefined);
                assert.ok(sessions.getCompletedSession(session.standupId));
                assert.match(errors.join('\n'), /Summary delivered, but completion persistence failed/);
            });
        } finally {
            console.error = original;
        }
    }
});

test('mock cron and HTTP without a turn context skip before daily session lookup or persistence', async () => {
    const forbidden = () => { throw new Error('Must skip before accessing services'); };
    await withStandup({
        '../config': { getJiraMode: () => 'mock' },
        '../services/jira': { getJiraClient: forbidden },
        '../services/sharepoint': { createItem: forbidden, findByTitle: forbidden },
        '../services/team-roster': { listTeamMembers: forbidden },
        '../services/proactive': { sendProactive: forbidden },
    }, async standup => {
        for (const source of ['cron', 'http']) {
            const result = await standup.triggerStandup({ source });
            assert.equal(result.standupId, '');
            assert.equal(result.sentTo, 0);
            assert.match(result.note, /Mock standup skipped.*\/standup/);
        }
    });
});

test('successful delayed response insertion crossing cutoff is included once and rejects later submissions', async () => {
    const session = makeSession(['dev', 'late']);
    const entered = deferred(), insertion = deferred();
    const summaries = [];
    let writes = 0;
    await withStandup({
        '../services/sharepoint': { createItem: async () => {
            writes++;
            entered.resolve();
            await insertion.promise;
            return { id: 'response' };
        } },
        '../cards/standup-summary.card': { buildStandupSummaryCard: value => { summaries.push(value); return value; } },
        './reconcile': { reconcileAfterStandup: async current => {
            assert.equal(current.responses.get('dev').items[0].update, 'Accepted update before cutoff');
            return { autoApplied: [], needsConfirm: [], errors: [] };
        } },
    }, async standup => {
session.cutoffUtc = new Date(Date.now() + 60_000).toISOString();
        const submission = standup.handleStandupSubmit(submitContext(session));
        await entered.promise;
        assert.ok(Date.now() < Date.parse(session.cutoffUtc));
        session.cutoffUtc = new Date(Date.now() - 1).toISOString();
        assert.equal(session.responses.size, 0);
        const finalization = standup.summarizeStandup(session);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(session.state, 'summarizing');
        assert.equal(summaries.length, 0);
        const late = submitContext(session, 'late');
        await standup.handleStandupSubmit(late);
        assert.match(late.messages[0], /no further updates/);
        assert.equal(writes, 1);
        insertion.resolve();
        await Promise.all([submission, finalization]);
        await standup.summarizeStandup(session);
        assert.equal(summaries.length, 1);
        assert.equal(summaries[0].respondedCount, 1);
        assert.equal(summaries[0].updatesByPerson[0].items[0].update, 'Accepted update before cutoff');
        assert.equal(summaries[0].missed.length, 1);
        assert.ok(sessions.getCompletedSession(session.standupId));
    });
});

test('submission guard releases on blocker failure and preserves the accepted response', async () => {
    const session = makeSession();
    let writes = 0, summary;
    await withStandup({
        '../services/sharepoint': { createItem: async () => {
            if (++writes === 2) throw new Error('Blocker insert failed');
            return { id: 'response' };
        } },
        '../cards/standup-summary.card': { buildStandupSummaryCard: value => { summary = value; return value; } },
    }, async standup => {
        const context = submitContext(session, 'dev', true);
        await standup.handleStandupSubmit(context);
        await settleSubmission(session);
        assert.match(context.messages[0], /Recording/);
        assert.match(context.messages[1], /recorded, but follow-up failed/);
        await standup.summarizeStandup(session);
        assert.equal(summary.respondedCount, 1);
        assert.equal(session.state, 'summarized');
    });
});

test('concurrent and sequential response replays return the original ack without repeating writes or comments', async () => {
    const session = makeSession(['dev', 'pending']);
    const entered = deferred(), persist = deferred();
    let responses = 0, blockers = 0, comments = 0;
    await withStandup({
        '../services/sharepoint': {
            claimStandupResponse: async fields => {
                responses++;
                entered.resolve();
                await persist.promise;
                return { created: true, item: { id: 'response', fields } };
            },
            createItem: async () => { blockers++; return { id: 'blocker' }; },
        },
        '../services/jira': { getJiraClient: () => ({ addComment: async () => { comments++; } }) },
    }, async standup => {
        const first = submitContext(session, 'dev', true);
        const replay = submitContext(session, 'dev', true);
        const initial = standup.handleStandupSubmit(first);
        await entered.promise;
        const concurrent = standup.handleStandupSubmit(replay);
        assert.equal(responses, 1);
        persist.resolve();
        await Promise.all([initial, concurrent]);
        await settleSubmission(session);
        const changed = submitContext(session, 'dev', true);
        changed.activity.value['update_SCRUM-1'] = 'Should not overwrite the accepted response';
        await standup.handleStandupSubmit(changed);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(responses, 1);
        assert.equal(blockers, 1);
        assert.equal(comments, 1);
        assert.deepEqual(replay.messages, first.messages);
        assert.deepEqual(changed.messages, first.messages.slice(1));
        assert.equal(session.responses.size, 1);
    });
    sessions.removeSession(session.standupId);
});

test('a failed durable response insert remains retryable and never produces a success acknowledgement', async () => {
    const session = makeSession(['dev', 'pending']);
    let attempts = 0;
    await withStandup({
        '../services/sharepoint': {
            claimStandupResponse: async fields => {
                if (++attempts === 1) throw new Error('Storage unavailable');
                return { created: true, item: { id: 'response', fields } };
            },
        },
    }, async standup => {
        const failed = submitContext(session);
        await standup.handleStandupSubmit(failed);
        await settleSubmission(session);
        assert.equal(session.responses.size, 0);
        assert.match(failed.messages[0], /Recording/);
        assert.match(failed.messages[1], /could not be confirmed.*retry/i);
        assert.ok(failed.messages.every(message => typeof message === 'string'));
        const retry = submitContext(session);
        await standup.handleStandupSubmit(retry);
        await settleSubmission(session);
        assert.equal(attempts, 2);
        assert.equal(retry.messages.length, 2);
    });
    sessions.removeSession(session.standupId);
});

test('an existing durable response is acknowledged without repeating blockers or Jira comments', async () => {
    const session = makeSession(['dev', 'pending']);
    const storedItems = [{ issueKey: 'SCRUM-1', update: 'Already accepted', hasBlocker: true, blockerText: 'Dependency' }];
    let mutations = 0;
    await withStandup({
        '../services/sharepoint': {
            claimStandupResponse: async fields => ({ created: false, item: { id: 'existing', fields: {
                ...fields, Items: JSON.stringify(storedItems),
            } } }),
            createItem: async () => { mutations++; },
            updateItem: async () => { mutations++; },
        },
        '../services/jira': { getJiraClient: () => ({ addComment: async () => { mutations++; } }) },
    }, async standup => {
        const replay = submitContext(session);
        await standup.handleStandupSubmit(replay);
        await settleSubmission(session);
        assert.equal(mutations, 0);
        assert.deepEqual(session.responses.get('dev').items, storedItems);
        assert.deepEqual(replay.messages[1].attachments[0].items, storedItems);
    });
    sessions.removeSession(session.standupId);
});

test('slow response claims and blocker writes never hold the submit invoke open', async () => {
    const session = makeSession(['dev', 'pending']);
    const claiming = deferred(), claim = deferred(), blocking = deferred(), blocker = deferred();
    let comments = 0;
    await withStandup({
        '../services/sharepoint': {
            claimStandupResponse: async fields => {
                claiming.resolve();
                await claim.promise;
                return { created: true, item: { id: 'response', fields } };
            },
            createItem: async () => {
                blocking.resolve();
                await blocker.promise;
                return { id: 'blocker' };
            },
        },
        '../services/jira': { getJiraClient: () => ({ addComment: async () => { comments++; } }) },
    }, async standup => {
        const context = submitContext(session, 'dev', true);
        await standup.handleStandupSubmit(context);
        assert.deepEqual(context.messages, ['Recording your standup response…']);
        assert.equal(session.responses.size, 0);
        await claiming.promise;
        claim.resolve();
        await blocking.promise;
        assert.equal(context.messages.length, 1);
        assert.equal(comments, 0);
        blocker.resolve();
        await settleSubmission(session);
        assert.equal(context.messages.length, 2);
        assert.ok(context.messages[1].attachments);
        assert.equal(comments, 1);
    });
    sessions.removeSession(session.standupId);
});

test('failed blocker follow-up retries independently without repeating summary, reconciliation or fan-out', async () => {
    const session = makeSession([]);
    let summaries = 0, reconciliations = 0, chases = 0;
    await withStandup({
        '../services/jira': { getJiraClient: () => ({ getActiveSprint: async () => ({
            id: session.sprintId, name: session.sprintName,
        }) }) },
        '../cards/standup-summary.card': { buildStandupSummaryCard: value => { summaries++; return value; } },
        './reconcile': { reconcileAfterStandup: async () => {
            reconciliations++;
            return { autoApplied: [], needsConfirm: [], errors: [] };
        } },
        './chase': { chaseAfterStandup: async () => {
            if (++chases === 1) throw new Error('SharePoint 503');
        } },
    }, async standup => {
        await standup.summarizeStandup(session);
        assert.equal(session.state, 'summarized');
        assert.equal(session.chaseState, 'failed');
        assert.equal(sessions.getSession(session.standupId), session);
        assert.equal(sessions.getCompletedSession(session.standupId), undefined);
        const retry = await standup.triggerStandup({ source: 'http' });
        assert.match(retry.note, /follow-up completed without repeating/);
        assert.equal(chases, 2);
        assert.equal(summaries, 1);
        assert.equal(reconciliations, 1);
        assert.equal(sessions.getSession(session.standupId), undefined);
        assert.ok(sessions.getCompletedSession(session.standupId));
    });
});

test('finalization guard releases when summary construction fails before delivery', async () => {
    const session = makeSession([]);
    let builds = 0;
    await withStandup({
        '../cards/standup-summary.card': { buildStandupSummaryCard: value => {
            if (++builds === 1) throw new Error('Card build failed');
            return value;
        } },
    }, async standup => {
        await assert.rejects(standup.summarizeStandup(session), /Card build/);
        assert.equal(session.state, 'open');
        await standup.summarizeStandup(session);
        assert.equal(session.state, 'summarized');
    });

});

test('live Story under a foreign-project epic expands subtasks without exposing the epic', async () => {
        const jiraFilename = require.resolve('../src/services/jira');
        const cachedJira = require.cache[jiraFilename];
        const load = Module._load;
        const id = ++sprintId;
        const rawIssue = (key, subtask, parent, accountId) => ({
            id: key, key,
            fields: {
                summary: key, status: { name: 'To Do', statusCategory: { key: 'new' } },
                issuetype: { name: subtask ? 'Sub-task' : 'Story', subtask },
                parent: { key: parent }, assignee: { accountId, displayName: accountId },
            },
        });
        const members = ['first', 'second'].map(user => ({
            AadObjectId: user, JiraAccountId: user, Title: user, Role: 'Dev',
            conversationReference: { conversation: { id: `dm-${user}` } },
        }));
        const cards = [];
        let inheritedSearches = 0;
        const http = {
            get: async url => {
                if (url.endsWith('/sprint')) {
                    return { data: { values: [{ id, name: 'Live fixture sprint', state: 'active' }] } };
                }
                assert.match(url, new RegExp(`/sprint/${id}/issue$`));
                return { data: { total: 1, issues: [rawIssue('TEAM-1', false, 'PROGRAM-1', 'first')] } };
            },
            post: async (url, body) => {
                assert.equal(url, '/rest/api/3/search/jql');
                assert.match(body.jql, /parent in \("TEAM-1"\)/);
                inheritedSearches++;
                return { data: { isLast: true, issues: [rawIssue('TEAM-2', true, 'TEAM-1', 'second')] } };
            },
        };
        delete require.cache[jiraFilename];
        Module._load = function (request, parent, ...args) {
            if (parent?.filename === jiraFilename) {
                if (request === 'axios') return { create: () => http };
                if (request === '../util/httpLogger') return { attachHttpLogging() {} };
            }
            return load.call(this, request, parent, ...args);
        };
        try {
            const { LiveJiraClient } = require(jiraFilename);
            const jira = new LiveJiraClient({
                baseUrl: 'https://jira.example.test', email: 'fixture@example.test',
                apiToken: 'fixture-token', boardId: 7, projectKey: 'TEAM',
            });
            await withStandup({
                '../config': { getScheduleConfig: () => ({ timezone: 'UTC', cutoffHours: 4 }) },
                '../services/jira': { getJiraClient: () => jira },
                '../services/team-roster': { listTeamMembers: async () => members, isReachable: () => true },
                '../services/proactive': { sendProactive: async (reference, logic) => {
                    await logic({ sendActivity: async message => { cards.push({ reference, card: message.attachments[0] }); } });
                    return { ok: true };
                } },
            }, async standup => {
                const result = await standup.triggerStandup({ source: 'http' });
                assert.equal(result.sentTo, 2);
                assert.equal(inheritedSearches, 1);
                assert.deepEqual(cards.map(entry => entry.reference.conversation.id), ['dm-first', 'dm-second']);
                assert.deepEqual(cards[1].card.items.map(issue => issue.key), ['TEAM-2']);
                assert.equal(sessions.getSession(result.standupId).itemsByAssignee.get('first')[0].parentKey, null);
                assert.doesNotMatch(JSON.stringify(cards), /PROGRAM-1/);
                sessions.removeSession(result.standupId);
            });
        } finally {
            Module._load = load;
            delete require.cache[jiraFilename];
            if (cachedJira) require.cache[jiraFilename] = cachedJira;
        }
});
