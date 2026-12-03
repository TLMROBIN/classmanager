const crypto = require('crypto');

const STD_EVENTS = Object.freeze({
    POINTS_CHANGED: 'std.points.changed@1',
    ATTENDANCE_RECORDED: 'std.attendance.recorded@1',
    GROUP_UPDATED: 'std.group.updated@1',
    TASK_COMPLETED: 'std.task.completed@1'
});

const stripEventVersion = (eventName) => String(eventName || '').replace(/@\d+$/, '');

const matchesEventPattern = (pattern, eventName) => {
    if (pattern === '*') return true;
    if (pattern === eventName) return true;
    if (!pattern.includes('@') && stripEventVersion(eventName) === pattern) {
        return true;
    }
    return false;
};

/**
 * Create a class-isolated dual-layer event bus supporting std.*@version and custom.* events.
 */
const createEventBus = ({ maxHistoryPerClass = 200 } = {}) => {
    const subscriptions = new Set();
    const historyByScope = new Map();
    const limit = Math.max(1, Number(maxHistoryPerClass) || 200);

    const buildScopeKey = (classId, testSessionId = null) => (
        `${String(classId || '')}::${testSessionId ? String(testSessionId) : 'formal'}`
    );

    const subscribe = (eventName, handler, options = {}) => {
        if (typeof handler !== 'function') {
            throw new TypeError('eventBus.subscribe requires a handler function');
        }
        const entry = {
            pattern: String(eventName || '*'),
            classId: options.classId ? String(options.classId) : null,
            hasTestSessionFilter: Object.prototype.hasOwnProperty.call(options, 'testSessionId'),
            testSessionId: options.testSessionId ? String(options.testSessionId) : null,
            handler
        };
        subscriptions.add(entry);
        return () => {
            subscriptions.delete(entry);
        };
    };

    const emit = ({ classId, eventName, payload = {}, sourcePluginId = 'core', timestamp = Date.now(), testSessionId = null }) => {
        const normalizedClassId = String(classId || '');
        const normalizedEventName = String(eventName || '');
        const normalizedSessionId = testSessionId ? String(testSessionId) : null;
        if (!normalizedClassId || !normalizedEventName) {
            return null;
        }

        const envelope = {
            id: `evt_${crypto.randomBytes(8).toString('hex')}`,
            classId: normalizedClassId,
            eventName: normalizedEventName,
            payload,
            sourcePluginId: String(sourcePluginId || 'core'),
            testSessionId: normalizedSessionId,
            timestamp: Number.isFinite(Number(timestamp)) ? Number(timestamp) : Date.now()
        };

        const scopeKey = buildScopeKey(normalizedClassId, normalizedSessionId);
        const list = historyByScope.get(scopeKey) || [];
        list.unshift(envelope);
        if (list.length > limit) {
            list.length = limit;
        }
        historyByScope.set(scopeKey, list);

        for (const sub of subscriptions) {
            if (sub.classId && sub.classId !== normalizedClassId) continue;
            if (sub.hasTestSessionFilter && sub.testSessionId !== normalizedSessionId) continue;
            if (!matchesEventPattern(sub.pattern, normalizedEventName)) continue;
            try {
                sub.handler(envelope);
            } catch (err) {
                console.error(`[EventBus] subscriber error for ${normalizedEventName}:`, err);
            }
        }

        return envelope;
    };

    const getRecentEvents = (classId, maxCount = 50, options = {}) => {
        const normalizedClassId = String(classId || '');
        const normalizedSessionId = options?.testSessionId ? String(options.testSessionId) : null;
        const scopeKey = buildScopeKey(normalizedClassId, normalizedSessionId);
        const list = historyByScope.get(scopeKey) || [];
        const count = Math.max(0, Math.min(limit, Number(maxCount) || 50));
        return list.slice(0, count);
    };

    return {
        subscribe,
        emit,
        getRecentEvents
    };
};

module.exports = {
    STD_EVENTS,
    createEventBus
};
