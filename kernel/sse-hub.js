const crypto = require('crypto');
const { STD_EVENTS } = require('./event-bus');

/**
 * Class-isolated SSE hub for real-time kiosk & tablet updates and honor popups.
 */
const createSseHub = ({ eventBus, heartbeatIntervalMs = 25000 } = {}) => {
    const clients = new Set();

    const formatSseMessage = (eventName, payload) => {
        const data = JSON.stringify(payload ?? {});
        return `event: ${eventName}\ndata: ${data}\n\n`;
    };

    const writeSafe = (client, chunk) => {
        try {
            if (!client.res.writableEnded && !client.res.destroyed) {
                client.res.write(chunk);
            }
        } catch (_) {
            clients.delete(client);
        }
    };

    const sendToClass = (classId, eventName, payload, filterFn = null) => {
        const targetClassId = String(classId || '');
        if (!targetClassId) return 0;
        const message = formatSseMessage(eventName, payload);
        let delivered = 0;
        for (const client of clients) {
            if (client.classId !== targetClassId) continue;
            if (typeof filterFn === 'function' && !filterFn(client)) continue;
            writeSafe(client, message);
            delivered += 1;
        }
        return delivered;
    };

    const broadcastStateUpdate = (classId, kind = 'state', extra = {}, testSessionId = null) => {
        const normalizedSessionId = testSessionId ? String(testSessionId) : null;
        return sendToClass(
            classId,
            'state_update',
            { kind, ts: Date.now(), ...extra },
            (client) => (client.testSessionId || null) === normalizedSessionId
        );
    };

    const broadcastHonorPopup = (classId, popup = {}, testSessionId = null) => {
        const normalizedSessionId = testSessionId ? String(testSessionId) : null;
        const safePopup = {
            id: popup.id || `pop_${crypto.randomBytes(6).toString('hex')}`,
            title: String(popup.title || '班级荣誉时刻'),
            subtitle: String(popup.subtitle || ''),
            studentName: popup.studentName ? String(popup.studentName) : '',
            delta: Number.isFinite(Number(popup.delta)) ? Number(popup.delta) : null,
            category: popup.category ? String(popup.category) : '',
            operatorLabel: popup.operatorLabel ? String(popup.operatorLabel) : '',
            tone: popup.tone === 'info' ? 'info' : 'honor',
            durationMs: Math.max(2000, Math.min(10000, Number(popup.durationMs) || 5000)),
            ts: Date.now()
        };
        return sendToClass(
            classId,
            'honor_popup',
            safePopup,
            (client) => client.terminalType === 'kiosk' && (client.testSessionId || null) === normalizedSessionId
        );
    };

    const attachClient = ({
        req,
        res,
        classId,
        terminalType = 'kiosk',
        deviceId = null,
        enrollmentId = null,
        testSessionId = null
    }) => {
        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        if (typeof res.flushHeaders === 'function') {
            res.flushHeaders();
        }

        const client = {
            id: `sse_${crypto.randomBytes(6).toString('hex')}`,
            res,
            classId: String(classId),
            terminalType: String(terminalType),
            deviceId: deviceId ? String(deviceId) : null,
            enrollmentId: enrollmentId ? String(enrollmentId) : null,
            testSessionId: testSessionId ? String(testSessionId) : null
        };
        clients.add(client);

        writeSafe(client, formatSseMessage('connected', {
            clientId: client.id,
            classId: client.classId,
            terminalType: client.terminalType,
            ts: Date.now()
        }));

        const cleanup = () => {
            clients.delete(client);
        };
        req.on('close', cleanup);
        req.on('error', cleanup);
        res.on('close', cleanup);
        return client;
    };

    const disconnectKioskDevice = (classId, deviceId, testSessionId = null) => {
        const targetClassId = String(classId || '');
        const targetDeviceId = String(deviceId || '');
        const targetSessionId = testSessionId ? String(testSessionId) : null;
        for (const client of [...clients]) {
            if (
                client.classId === targetClassId
                && client.deviceId === targetDeviceId
                && (client.testSessionId || null) === targetSessionId
            ) {
                clients.delete(client);
                try {
                    if (!client.res.writableEnded) {
                        client.res.end();
                    }
                } catch (_) {
                    // ignore closed socket
                }
            }
        }
    };

    const disconnectTestSession = (testSessionId) => {
        const targetSessionId = testSessionId ? String(testSessionId) : '';
        if (!targetSessionId) return 0;
        let closedCount = 0;
        for (const client of [...clients]) {
            if (client.testSessionId === targetSessionId) {
                clients.delete(client);
                closedCount += 1;
                try {
                    if (!client.res.writableEnded) {
                        client.res.end();
                    }
                } catch (_) {
                    // ignore closed socket
                }
            }
        }
        return closedCount;
    };

    const heartbeatTimer = setInterval(() => {
        for (const client of [...clients]) {
            writeSafe(client, ': ping\n\n');
        }
    }, Math.max(5000, Number(heartbeatIntervalMs) || 25000));
    if (typeof heartbeatTimer.unref === 'function') {
        heartbeatTimer.unref();
    }

    let unsubscribe = null;
    if (eventBus && typeof eventBus.subscribe === 'function') {
        unsubscribe = eventBus.subscribe('*', (envelope) => {
            if (!envelope || !envelope.classId) return;
            const { classId, eventName, payload = {}, testSessionId = null } = envelope;

            if (eventName === STD_EVENTS.POINTS_CHANGED || String(eventName).startsWith('std.points.changed')) {
                broadcastStateUpdate(classId, 'points', {
                    category: payload.category || null
                }, testSessionId);

                const deltaBalance = Number(payload.deltaBalance ?? payload.delta ?? 0);
                const deltaZizai = Number(payload.deltaZizai ?? 0);
                const isUndo = payload.isUndoLog === true;
                const isPointSet = payload.entryType === 'points-set';
                const isSpending = payload.category === '兑奖' || payload.entryType === 'spending';
                if (!isUndo && !isPointSet && !isSpending && payload.suppressPopup !== true && (deltaBalance > 0 || deltaZizai > 0)) {
                    const displayDelta = deltaZizai > 0 ? deltaZizai : deltaBalance;
                    const studentLabel = payload.studentName ? String(payload.studentName) : '同学';
                    broadcastHonorPopup(classId, {
                        title: `${studentLabel} +${displayDelta} 分`,
                        subtitle: `${payload.reason || '正向加分'}${payload.operatorLabel ? ` · ${payload.operatorLabel}` : ''}`,
                        studentName: payload.studentName || '',
                        delta: displayDelta,
                        category: payload.category || '',
                        operatorLabel: payload.operatorLabel || '',
                        tone: 'honor'
                    }, testSessionId);
                }
                return;
            }

            if (eventName === STD_EVENTS.ATTENDANCE_RECORDED || String(eventName).startsWith('std.attendance.recorded')) {
                broadcastStateUpdate(classId, 'attendance', {
                    status: payload.status || null,
                    slot: payload.slot || null
                }, testSessionId);
                return;
            }

            if (eventName === STD_EVENTS.GROUP_UPDATED || eventName === STD_EVENTS.TASK_COMPLETED) {
                broadcastStateUpdate(classId, 'state', {}, testSessionId);
            }
        });
    }

    const closeAll = () => {
        clearInterval(heartbeatTimer);
        if (typeof unsubscribe === 'function') {
            unsubscribe();
            unsubscribe = null;
        }
        for (const client of [...clients]) {
            clients.delete(client);
            try {
                if (!client.res.writableEnded) {
                    client.res.end();
                }
            } catch (_) {
                // ignore
            }
        }
    };

    return {
        attachClient,
        broadcastStateUpdate,
        broadcastHonorPopup,
        disconnectKioskDevice,
        disconnectTestSession,
        closeAll,
        getClientCount: () => clients.size
    };
};

module.exports = {
    createSseHub
};
