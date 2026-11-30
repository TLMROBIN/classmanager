const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const deferred = () => {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
};
const response = (data, status = 200) => ({ data, status, ok: status < 400 });

function createSyncHarness(fetch, requestAttendanceJson = async () => ({})) {
    const alerts = [];
    const applied = [];
    const refs = [];
    const effects = [];
    const timers = new Map();
    let hookIndex = 0;
    let timerId = 0;
    const noop = () => {};
    const identity = value => value || {};
    const context = {
        window: { __getAuthHeaders__: () => ({}), __handleAuthError__: () => false },
        fetch,
        alert: message => alerts.push(message),
        console: { log: noop, warn: noop, error: noop },
        setTimeout: callback => { timers.set(++timerId, callback); return timerId; },
        clearTimeout: id => timers.delete(id)
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/core/sync.js'), 'utf8'), context);
    const useSync = context.window.createClassManagerSync({
        useRef: initial => {
            const index = hookIndex++;
            refs[index] ||= { current: initial };
            return refs[index];
        },
        useState: initial => [typeof initial === 'function' ? initial() : initial, noop],
        useEffect: (callback, dependencies) => effects.push({ callback, dependencies }),
        useCallback: callback => callback,
        getApiUrl: () => '/api/data',
        getNow: () => new Date(1000),
        getStorageItem: () => 'test-device',
        setStorageItem: noop,
        getTestRequestHeaders: () => ({}),
        handleTestSessionApiError: () => false,
        parseApiResponse: async res => ({ data: res.data }),
        getAdminAuthHeaders: () => ({}),
        clearAdminAuth: noop,
        clearScopedTestArtifacts: noop,
        clearStoredTestSessionState: noop,
        applyTestRuntimeContext: noop,
        requestAttendanceJson,
        buildNormalizedStudentProfiles: identity,
        hasStudentProfilesInData: data => Object.hasOwn(data, 'studentProfiles'),
        restoreStudentProfilesFromData: data => data.studentProfiles || {},
        sanitizeStoredConfig: identity,
        normalizeExamArchives: value => value || { exams: [] },
        resolveTreasuresData: value => value || [],
        getLegacyTreasureList: () => null,
        mergeAttendanceRecords: (old, next) => next,
        battleNormalize: identity,
        protectTreasureDomain: identity,
        DEFAULT_QUOTES: [],
        TEST_SESSION_INVALID_EVENT: 'invalid'
    });
    const params = {
        students: [], studentProfiles: {}, history: [], config: {}, pets: {},
        treasures: [], effectiveTreasures: [], storage: {}, logs: [], quotes: [],
        messages: [], teacherMessages: [], redemptionHistory: {}, dailyRedemptionCounts: {},
        dailyUsageCounts: {}, liquidatedTreasures: [], tasks: [], battle: {}, examArchives: { exams: [] },
        localHydrationDone: true, setSyncStatus: noop
    };
    for (const key of Object.keys(params)) {
        if (key === 'localHydrationDone' || key.startsWith('set')) continue;
        params[`set${key[0].toUpperCase()}${key.slice(1)}`] = value => applied.push({ key, value });
    }
    const render = () => {
        hookIndex = 0;
        effects.length = 0;
        return useSync(params);
    };
    return { sync: render(), render, params, alerts, applied, effects, timers };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test('overlapping saves use successive server versions and stay busy until the queue drains', async () => {
    const first = deferred();
    const second = deferred();
    const sent = [];
    const harness = createSyncHarness(async (url, options) => {
        if (!options.method) return response({ __meta: { updatedAt: 10 } });
        sent.push(JSON.parse(options.body));
        return sent.length === 1 ? first.promise : second.promise;
    });
    await harness.sync.fetchFromServer({ isAuto: true });
    const save1 = harness.sync.persistDataPatch({ messages: ['first'] });
    const save2 = harness.sync.persistDataPatch({ pets: { version: 1 } });
    await flush();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].__meta.baseUpdatedAt, 10);
    first.resolve(response({ updatedAt: 11 }));
    await save1;
    await flush();
    assert.equal(sent.length, 2);
    assert.equal(sent[1].__meta.baseUpdatedAt, 11);
    assert.equal((await harness.sync.fetchFromServer({ isAuto: true })).reason, 'dirty');
    second.resolve(response({ updatedAt: 12 }));
    await save2;
    assert.equal(harness.alerts.length, 0);
});

test('a genuine server conflict refreshes once and cancels queued stale writes', async () => {
    let reads = 0;
    let writes = 0;
    const harness = createSyncHarness(async (url, options) => {
        if (!options.method) return response({ __meta: { updatedAt: ++reads === 1 ? 10 : 20 } });
        writes += 1;
        return response({ code: 'DATA_CONFLICT', serverUpdatedAt: 20 }, 409);
    });
    await harness.sync.fetchFromServer({ isAuto: true });
    const saves = await Promise.allSettled([
        harness.sync.persistDataPatch({ messages: ['first'] }),
        harness.sync.persistDataPatch({ pets: {} })
    ]);
    assert.equal(saves[0].reason.message, 'DATA_CONFLICT');
    assert.equal(saves[1].reason.message, 'SAVE_QUEUE_INVALIDATED');
    assert.equal(writes, 1);
    assert.equal(harness.alerts.length, 1);
});

test('late attendance and full-data reads cannot revert a completed save', async () => {
    const attendance = deferred();
    const oldRead = deferred();
    const sent = [];
    let reads = 0;
    const harness = createSyncHarness(async (url, options) => {
        if (!options.method) return ++reads === 1 ? response({ __meta: { updatedAt: 10 } }) : oldRead.promise;
        sent.push(JSON.parse(options.body));
        return response({ updatedAt: 20 });
    }, () => attendance.promise);
    await harness.sync.fetchFromServer({ isAuto: true });
    const reading = harness.sync.fetchFromServer({ isAuto: true });
    const polling = harness.sync.fetchAttendanceData();
    await harness.sync.persistDataPatch({ messages: ['new'] });
    const appliedCount = harness.applied.length;
    attendance.resolve({ updatedAt: 10, students: [{ name: 'old' }] });
    await polling;
    oldRead.resolve(response({ __meta: { updatedAt: 10 }, messages: ['old'] }));
    assert.equal((await reading).reason, 'stale-response');
    assert.equal(harness.applied.length, appliedCount);
    await harness.sync.persistDataPatch({ messages: ['newer'] });
    assert.equal(sent[1].__meta.baseUpdatedAt, 20);
});

test('unrelated renders do not save battle data and pending main domains survive debounce', async () => {
    const sent = [];
    const harness = createSyncHarness(async (url, options) => {
        if (!options.method) return response({ __meta: { updatedAt: 10 } });
        sent.push(JSON.parse(options.body));
        return response({ updatedAt: 11 + sent.length });
    });
    // Only run the two autosave effects, leaving browser event subscriptions unused.
    const runAutosaves = () => harness.effects.slice(-2).map(effect => effect.callback());
    runAutosaves();
    await harness.sync.fetchFromServer({ isAuto: true });
    harness.render();
    runAutosaves();
    harness.params.messages = ['message'];
    harness.render();
    let cleanups = runAutosaves();
    assert.equal(harness.timers.size, 1);
    cleanups.forEach(cleanup => cleanup?.());
    harness.params.quotes = ['quote'];
    harness.render();
    cleanups = runAutosaves();
    assert.equal(harness.timers.size, 1);
    const callback = [...harness.timers.values()][0];
    cleanups.forEach(cleanup => cleanup?.());
    callback();
    await flush();
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].messages, ['message']);
    assert.deepEqual(sent[0].quotes, ['quote']);
    assert.equal(Object.hasOwn(sent[0], 'battle'), false);
});
