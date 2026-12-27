// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const Module = require('node:module');
const path = require('node:path');

function loadWithMocks(relative, mocks) {
    const filename = path.resolve(__dirname, relative);
    const original = Module._load;
    delete require.cache[filename];
    Module._load = function (request, parent, isMain) {
        if (parent?.filename === filename && Object.hasOwn(mocks, request)) return mocks[request];
        return original.call(this, request, parent, isMain);
    };
    try { return require(filename); }
    finally { Module._load = original; }
}

test('reconciliation rejects unsafe inference and preserves clear single-status updates', () => {
    const { classifyUpdateText, isSafeForwardTransition } = loadWithMocks('../src/handlers/reconcile.ts', {
        '../services/jira': {},
        '../services/team-roster': {},
        '../services/proactive': {},
    });
    for (const text of ['Not done yet, still reviewing', 'not started', 'will be finished',
        'going to deploy', 'finished coding and started review', 'done but not deployed',
        "We aren't done yet", "We weren't finished", 'We aren’t done yet', 'They weren’t deployed',
        "I couldn't get it done", 'I couldn’t get it done', "Couldn't deploy", 'Couldn’t finish',
        'Nothing is done yet', 'None of the changes are completed', 'Nobody has finished',
        'Neither task is done', 'Neither merged nor deployed',
        'Unable to get this done', 'Unable to deploy', 'Still trying to get it done',
        'Failed to get the task finished', 'Almost done', 'Partially completed',
        'If approved this can be closed', 'Can this be marked done?', 'Done?',
        'Needs to be completed', 'It should be done', 'I wish it was finished',
        'I got the tests done but the task remains', 'The review is done, implementation is pending',
        'Done except for testing', 'Ready to close once approved']) {
        assert.equal(classifyUpdateText(text, false), 'unchanged', text);
    }
    for (const text of ['Merged', 'Done!', 'I have completed it.', 'We finished the task',
        'The issue is closed', 'It has been deployed', 'Ready to close', 'This is ready to close.',
        "I'm done", 'I’m done', 'I am done', "We're finished", 'We’re finished', 'We are finished',
        "It's completed"]) {
        assert.equal(classifyUpdateText(text, false), 'Done', text);
    }
    assert.equal(classifyUpdateText('Working on the fix', false), 'In Progress');
    assert.equal(classifyUpdateText('PR up', false), 'In Review');
    assert.equal(classifyUpdateText('done', true), 'unchanged');
    assert.equal(isSafeForwardTransition('In Review', 'Done'), true);
    assert.equal(isSafeForwardTransition('To Do', 'Done'), false);
});

test('all automatic targets require affirmative assertions, not questions or conditional plans', async () => {
    let writes = 0, reads = 0;
    const reconcile = loadWithMocks('../src/handlers/reconcile.ts', {
        '../services/jira': { getJiraClient: () => ({
            getIssue: async () => { reads++; return { status: 'In Progress' }; },
            getTransitions: async () => [{ id: 'review', toStatus: 'In Review' }],
            transitionIssue: async () => { writes++; },
        }) },
        '../services/team-roster': {}, '../services/proactive': {},
    });
    for (const text of [
        'Should I open a pull request?', 'Can I start working on this?', 'Working on this?',
        'If approved, PR is up', 'I would be working on the fix', 'Maybe in review',
        'Please mark this in review', 'Consider working on the fix', 'Do we have a pull request',
        'I wish I had started', 'When should I begin code review?', 'Ready for review?',
    ]) {
        assert.equal(reconcile.classifyUpdateText(text, false), 'unchanged', text);
        const outcome = await reconcile.runReconciliation({
            standupId: 'assertion-test',
            itemsByAssignee: new Map([['dev', [{ key: 'TEAM-1', status: 'In Progress' }]]]),
            responses: new Map([['dev', { userAadId: 'dev', items: [{ issueKey: 'TEAM-1', update: text, hasBlocker: false }] }]]),
        });
        assert.equal(outcome.autoApplied.length, 0, text);
    }
    assert.equal(writes, 0);
    assert.equal(reads, 12, 'Non-assertive updates refresh display status without writing');
    for (const [text, target] of [
        ['PR is up', 'In Review'], ['The pull request is open', 'In Review'],
        ['I am waiting for review', 'In Review'], ['In review', 'In Review'],
        ['I started the fix', 'In Progress'], ['Working on the fix', 'In Progress'],
        ["I'm coding the change", 'In Progress'], ['In progress', 'In Progress'], ['Done', 'Done'],
    ]) assert.equal(reconcile.classifyUpdateText(text, false), target, text);
});

test('approval card carries only the proposal identifier and user choices', () => {
    const { buildTransitionConfirmCard } = require('../src/cards/transition-confirm.card.ts');
    const card = buildTransitionConfirmCard({
        standupId: 's1', proposalId: 'p1', sprintName: 'Sprint 1', autoAppliedCount: 0,
        transitions: [{ issueKey: 'SCRUM-1', transitionId: '31', statusTo: 'Done' }],
    });
    assert.deepEqual(card.content.actions[0].data, { action: 'reconcile.apply', standupId: 's1', proposalId: 'p1' });
    assert.deepEqual(card.content.actions[1].data, { action: 'reconcile.skipAll', standupId: 's1', proposalId: 'p1' });
});

test('reconciliation authorizes the SM and consumes a server-side proposal once', async () => {
    const applied = [];
    let proposalId;
    const members = [{ Role: 'SM', AadObjectId: 'sm-aad', conversationReference: {} }];
    const jira = {
        getIssue: async () => ({ status: 'To Do' }),
        getTransitions: async () => [{ id: '31', toStatus: 'Done' }],
        transitionIssue: async (...args) => { applied.push(args); },
    };
    const reconcile = loadWithMocks('../src/handlers/reconcile.ts', {
        '../services/jira': { getJiraClient: () => jira },
        '../services/team-roster': { listTeamMembers: async () => members },
        '../services/proactive': {
            sendProactive: async (_ref, callback) => {
                await callback({ sendActivity: async activity => {
                    if (activity.attachments) proposalId = activity.attachments[0].content.actions[0].data.proposalId;
                } });
                return { ok: true };
            },
        },
    });
    await reconcile.reconcileAfterStandup({
        standupId: 'approval-test', sprintName: 'Sprint 1',
        responses: new Map([['dev', { userAadId: 'dev', items: [{ issueKey: 'SCRUM-1', update: 'done', hasBlocker: false }] }]]),
        itemsByAssignee: new Map([['dev', [{ key: 'SCRUM-1', status: 'To Do', summary: 'Work', url: 'https://jira.invalid/1' }]]]),
    });
    function context(caller, value) {
        const messages = [];
        return {
            messages, activity: {
                from: { aadObjectId: caller }, value,
                getConversationReference: () => ({}),
            },
            sendActivity: async message => { messages.push(message); },
        };
    }
    const payload = {
        action: 'reconcile.apply', standupId: 'approval-test', proposalId, 'approve_SCRUM-1': 'true',
        transitions: JSON.stringify([{ issueKey: 'OTHER-9', transitionId: 'malicious' }]),
    };
    const nonSm = context('dev', payload);
    await reconcile.handleReconcileSubmit(nonSm);
    assert.match(nonSm.messages[0], /not its configured Scrum Master/);
    assert.equal(applied.length, 0);
    const unknown = context('sm-aad', { ...payload, 'approve_OTHER-9': 'true' });
    await reconcile.handleReconcileSubmit(unknown);
    assert.match(unknown.messages[0], /unknown issue/);
    const approved = context('sm-aad', payload);
    await Promise.all([reconcile.handleReconcileSubmit(approved), reconcile.handleReconcileSubmit(approved)]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(applied.length, 1);
    assert.equal(applied[0][0], 'SCRUM-1');
    assert.equal(applied[0][1], '31');
    assert.ok(approved.messages.some(message => /unavailable/.test(message)));
});

test('mock Jira stores comment bodies without logging user-authored text', async () => {
    const { mockJira } = require('../src/mock/jira-mock.ts');
    const jira = mockJira();
    const body = 'Standup update — Monday — Priya Sharma\nWaiting on Contoso to send the prod DB credentials';
    const logs = [];
    const original = console.log;
    console.log = (...args) => { logs.push(args.join(' ')); };
    try { await jira.addComment('SCRUM-12', body); }
    finally { console.log = original; }
    const logged = logs.join('\n');
    assert.match(logged, /SCRUM-12/);
    assert.match(logged, new RegExp(`${body.length} chars`));
    assert.doesNotMatch(logged, /Contoso|credentials|Priya/);
    assert.equal((await jira.getComments('SCRUM-12', 1))[0].body, body);
});

test('reconciliation never moves negative prose and uses fresh Jira state instead of the standup snapshot', async () => {
    let status = 'In Review', reads = 0, transitions = 0;
    const jira = {
        getIssue: async () => { reads++; return { status }; },
        getTransitions: async () => [{ id: '31', toStatus: 'Done' }],
        transitionIssue: async () => { transitions++; },
    };
    const { runReconciliation } = loadWithMocks('../src/handlers/reconcile.ts', {
        '../services/jira': { getJiraClient: () => jira },
        '../services/team-roster': {}, '../services/proactive': {},
    });
    const run = update => runReconciliation({
        standupId: 'fresh-state',
        responses: new Map([['dev', { userAadId: 'dev', items: [{ issueKey: 'TEAM-1', update, hasBlocker: false }] }]]),
        itemsByAssignee: new Map([['dev', [{ key: 'TEAM-1', status: 'In Review' }]]]),
    });
    for (const text of ['Unable to get this done', 'Almost done', 'Can this be closed?', 'Finished except for testing']) {
        const outcome = await run(text);
        assert.deepEqual(outcome, { autoApplied: [], needsConfirm: [], manualFollowUps: [], errors: [] });
    }
    assert.equal(reads, 4);
    assert.equal(transitions, 0);
    status = 'To Do';
    const skippedStep = await run('Done');
    assert.equal(skippedStep.autoApplied.length, 0);
    assert.equal(skippedStep.needsConfirm[0].statusFrom, 'To Do');
    status = 'Done';
    assert.equal((await run('Done')).autoApplied.length, 0);
    status = 'In Review';
    assert.equal((await run('Done')).autoApplied.length, 1);
    assert.equal(transitions, 1);
});

test('Graph client defaults to the documented public client', () => {
    const previous = process.env.GRAPH_CLIENT_ID;
    delete process.env.GRAPH_CLIENT_ID;
    try {
        assert.equal(require('../src/config.ts').getGraphAuthConfig().clientId,
            '14d82eec-204b-4c2f-b7e8-296a70dab67e');
    } finally {
        if (previous === undefined) delete process.env.GRAPH_CLIENT_ID;
        else process.env.GRAPH_CLIENT_ID = previous;
    }
});

test('HTTP tracing attaches once to a dedicated Jira-style axios instance', () => {
    const previous = process.env.LOG_HTTP;
    process.env.LOG_HTTP = 'true';
    try {
        const axios = require('axios');
        const instance = axios.create();
        const { attachHttpLogging } = require('../src/util/httpLogger.ts');
        attachHttpLogging(instance);
        attachHttpLogging(instance);
        assert.equal(instance.interceptors.request.handlers.filter(Boolean).length, 1);
        assert.equal(instance.interceptors.response.handlers.filter(Boolean).length, 1);
    } finally {
        if (previous === undefined) delete process.env.LOG_HTTP;
        else process.env.LOG_HTTP = previous;
    }
});

test('internal endpoints fail closed outside explicit development mode', async () => {
    const ts = require('typescript');
    const fs = require('node:fs');
    const vm = require('node:vm');
    const source = fs.readFileSync(path.resolve(__dirname, '../src/index.ts'), 'utf8');
    const compiled = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    }).outputText;
    function boot(nodeEnv, token, failWarn = false, failStandup = false, ceremonies = {}) {
        const routes = new Map();
        const calls = [];
        const server = {
            use() { return this; }, get() { return this; },
            post(route, handler) { routes.set(route, handler); return this; },
            listen() { return this; }, on() { return this; },
        };
        const express = Object.assign(() => server, { json: () => () => {} });
        const mocks = {
            dotenv: { configDotenv() {} },
            './otel': { setObservabilityConnection() {} },
            '@microsoft/opentelemetry': { configureA365Hosting() {}, async shutdownMicrosoftOpenTelemetry() {} },
            './util/logger': { installConsoleLogging() {} },
            './util/httpLogger': { installHttpLogging() {} },
            './startup-check': { printStartupBanner() {}, validateStartupConfiguration() {} },
            '@microsoft/agents-hosting': { loadAuthConfigFromEnv: () => ({ clientId: 'offline-client' }), authorizeJWT: () => () => {} },
            express, './agent': { agentApplication: {} },
            './handlers/standup': { triggerStandup: async () => {
                if (failStandup) throw new Error('Standup fan-out incomplete');
                return { sentTo: 1 };
            } },
            './handlers/warn': { runWarnCheck: async () => {
                calls.push('warn');
                if (failWarn) throw new Error('test warn failure');
                return {};
            } },
            './handlers/report': { runSprintCloseReport: async options => {
                calls.push('close'); return ceremonies.report ? ceremonies.report(options) : {};
            } },
            './handlers/sprint-summary': { runSprintSummary: async options => {
                calls.push('summary'); return ceremonies.summary ? ceremonies.summary(options) : {};
            } },
            './cron/local-scheduler': { startLocalScheduler() {} }, './config': { getInternalTriggerToken: () => token },
        };
        let exit;
        try {
            vm.runInNewContext(compiled, {
                exports: {}, require: name => {
                    if (!(name in mocks)) throw new Error(`Unexpected dependency ${name}`);
                    return mocks[name];
                },
                process: { env: { NODE_ENV: nodeEnv }, on() {}, exit(code) { exit = code; throw new Error('test-exit'); } },
                console: { log() {}, warn() {}, error() {} },
            });
        } catch (error) {
            if (error.message !== 'test-exit') throw error;
        }
        return { exit, routes, calls };
    }
    for (const mode of [undefined, 'staging', 'production', 'test']) {
        assert.equal(boot(mode, '').exit, 1, String(mode));
    }
    const development = boot('development', '');
    assert.equal(development.exit, undefined);
    async function status(booted, provided) {
        let statusCode;
        const response = { status(code) { statusCode = code; return this; }, json() {} };
        await booted.routes.get('/api/internal/standup-trigger')({ get: () => provided }, response);
        return statusCode;
    }
    assert.equal(await status(development, undefined), 200);
    const staging = boot('staging', 'configured-secret');
    assert.equal(await status(staging, undefined), 401);
    assert.equal(await status(staging, 'wrong'), 401);
    assert.equal(await status(staging, 'configured-secret'), 200);
    const failedStandup = boot('staging', 'configured-secret', false, true);
    assert.equal(await status(failedStandup, 'configured-secret'), 500);
    for (const route of ['/api/internal/nightly-check', '/api/internal/sprint-summary']) {
        for (const sprintId of [
            'Sprint-14', '14x', '', ' ', ' 14', '14 ', '0', '-1', '+14', '1.5', '1e2',
            '9007199254740992', ['14', '15'], ['14'], { id: '14' },
        ]) {
            const endpoint = boot('staging', 'configured-secret');
            let code, body;
            await endpoint.routes.get(route)({
                get: () => 'configured-secret', query: { force: route.endsWith('nightly-check') ? 'report' : 'true', sprintId },
            }, {
                status(value) { code = value; return this; },
                json(value) { body = value; },
            });
            assert.equal(code, 400, `${route}: ${JSON.stringify(sprintId)}`);
            assert.match(body.error, /sprintId.*positive safe integer/);
            assert.deepEqual(endpoint.calls, [], 'Reject before warn, reporting or delivery claims');
        }
        for (const [sprintId, expected] of [[undefined, undefined], ['14', 14], ['00014', 14], ['9007199254740991', Number.MAX_SAFE_INTEGER]]) {
            const seen = [];
            const endpoint = boot('staging', 'configured-secret', false, false, {
                report: async options => { seen.push(options.sprintId); return {}; },
                summary: async options => { seen.push(options.sprintId); return {}; },
            });
            let code;
            await endpoint.routes.get(route)({
                get: () => 'configured-secret', query: { force: 'true', ...(sprintId === undefined ? {} : { sprintId }) },
            }, {
                status(value) { code = value; return this; }, json() {},
            });
            assert.equal(code, 200);
            assert.deepEqual(seen, route.endsWith('nightly-check') ? [expected, expected] : [expected]);
        }
    }
    for (const failWarn of [false, true]) {
        const nightly = boot('staging', 'configured-secret', failWarn);
        let responseCode, body;
        const response = {
            status(code) { responseCode = code; return this; },
            json(value) { body = value; },
        };
        await nightly.routes.get('/api/internal/nightly-check')({
            get: () => 'configured-secret', query: {},
        }, response);
        assert.deepEqual(nightly.calls, ['warn', 'close', 'summary']);
        assert.equal(responseCode, failWarn ? 500 : 200);
        assert.equal(body.ok, !failWarn);
    }
    for (const operation of ['report', 'summary']) {
        for (const outcome of [
            { uploaded: false, error: 'Connector rejected delivery' },
            { uploaded: false, error: 'Delivery uncertain; claim retained' },
            { uploaded: false, note: 'Not eligible today' },
            { uploaded: false, note: 'Already delivered or claimed; no duplicate sent' },
            { uploaded: true },
        ]) {
            const nightly = boot('staging', 'configured-secret', false, false, {
                [operation]: async () => outcome,
            });
            let code, body;
            await nightly.routes.get('/api/internal/nightly-check')({
                get: () => 'configured-secret', query: {},
            }, {
                status(value) { code = value; return this; },
                json(value) { body = value; },
            });
            assert.equal(code, outcome.error ? 500 : 200);
            assert.equal(body.ok, !outcome.error);
            assert.equal(body[operation], outcome);
            if (outcome.error) assert.equal(body[`${operation}Error`], outcome.error);
            assert.deepEqual(nightly.calls, ['warn', 'close', 'summary']);
            if (operation === 'summary') {
                await nightly.routes.get('/api/internal/sprint-summary')({
                    get: () => 'configured-secret', query: {},
                }, {
                    status(value) { code = value; return this; },
                    json(value) { body = value; },
                });
                assert.equal(code, outcome.error ? 500 : 200);
                assert.equal(body, outcome);
            }
        }
    }

    const sp = loadWithMocks('../src/services/sharepoint.ts', {
        '../config': { getJiraMode: () => 'mock' },
        './graph': { getGraphClient: () => { assert.fail('No live Graph calls expected'); } },
    });
    let deliveries = 0;
    const loadSummary = () => loadWithMocks('../src/handlers/sprint-summary.ts', {
        '../services/sharepoint': {
            ...sp, findByField: async (list, ...args) => list === 'teamsConfig'
                ? [{ fields: { ConversationRef: '{}' } }] : sp.findByField(list, ...args),
        },
        '../config': { getScheduleConfig: () => ({ timezone: 'UTC' }) },
        '../services/jira': { getJiraClient: () => ({
            getActiveSprint: async () => ({ id: 501, name: 'Retry sprint', endDate: new Date(Date.now() + 2 * 86400000).toISOString() }),
            searchSprintIssues: async () => [], getSprintSubtasks: async () => [],
        }) },
        '../services/proactive': { sendProactive: async (_reference, logic) => {
            await logic({ sendActivity: async () => { deliveries++; } });
            return { ok: true };
        } },
    }).runSprintSummary;
    for (let attempt = 0; attempt < 4; attempt++) {
        const nightly = boot('staging', 'configured-secret', true, false, { summary: loadSummary() });
        let code, body;
        await nightly.routes.get('/api/internal/nightly-check')({
            get: () => 'configured-secret', query: {},
        }, {
            status(value) { code = value; return this; }, json(value) { body = value; },
        });
        assert.equal(code, 500, 'Warn failure must keep the overall request retryable');
        assert.equal(body.summary.uploaded, attempt === 0);
        assert.equal(deliveries, 1, 'Nightly retries must not replay the confirmed T-2 delivery');
    }
});

test('LOG_LEVEL filters existing console logging after startup installation', () => {
    const methods = ['error', 'warn', 'log', 'info', 'debug', 'trace'];
    const originals = Object.fromEntries(methods.map(method => [method, console[method]]));
    const previous = process.env.LOG_LEVEL;
    const emitted = [];
    try {
        for (const method of methods) console[method] = (...args) => emitted.push([method, ...args]);
        const { installConsoleLogging } = loadWithMocks('../src/util/logger.ts', {});
        process.env.LOG_LEVEL = 'warn';
        installConsoleLogging();
        console.log('hidden');
        console.debug('hidden');
        console.warn('visible');
        console.error('visible');
        assert.deepEqual(emitted.map(item => item[0]), ['warn', 'error']);
    } finally {
        for (const method of methods) console[method] = originals[method];
        if (previous === undefined) delete process.env.LOG_LEVEL;
        else process.env.LOG_LEVEL = previous;
    }
});

test('T-2 report falls back after failed channel delivery and never reports failed sends as success', async () => {
    let succeeds = true;
    const destinations = [];
    const { runSprintSummary } = loadWithMocks('../src/handlers/sprint-summary.ts', {
        '../services/jira': { getJiraClient: () => ({
            getActiveSprint: async () => ({
                id: 1, name: 'Sprint 1', endDate: new Date(Date.now() + 86400000 * 2).toISOString(),
            }),
            searchSprintIssues: async () => [],
            getSprintSubtasks: async () => [],
        }) },
        '../services/sharepoint': { claimSprintReport: async () => 'summary-claim', updateItem: async () => {}, findByField: async () => [
            { fields: { ConversationRef: JSON.stringify({ target: 'channel' }) } },
        ] },
        '../services/team-roster': { listTeamMembers: async () => [
            { Role: 'SM', conversationReference: { target: 'sm' } },
        ] },
        '../services/proactive': { sendProactive: async reference => {
            destinations.push(reference.target);
            return { ok: reference.target === 'sm' && succeeds, error: 'test send failure' };
        } },
    });
    assert.equal((await runSprintSummary({ force: true })).uploaded, true);
    assert.deepEqual(destinations, ['channel', 'sm']);
    destinations.length = 0;
    succeeds = false;
    assert.equal((await runSprintSummary({ force: true })).uploaded, false);
    assert.deepEqual(destinations, ['channel', 'sm']);
});
