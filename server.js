const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { hashPassword, verifyPassword } = require('./utils/password');
const { buildHealthReport, APP_VERSION, SCHEMA_VERSION } = require('./utils/health');
const { applyBankruptcyLiquidation, clearExpiredLiquidatedTreasures } = require('./utils/liquidation');
const {
    generateToken,
    generateMaintenanceToken,
    verifyToken,
    verifyMaintenanceToken,
    createAuthMiddleware,
    ACCESS_TOKEN_COOKIE_NAME,
    ACCESS_TOKEN_TTL_MS,
    adminMiddleware,
    userMiddleware,
    MAINTENANCE_TOKEN_TTL_MS
} = require('./middleware/auth');
const { dbPath, ensureSchema, countAdmins } = require('./database/schema');
const { stripLegacyAdminPasswordFromConfig } = require('./utils/config-security');
const { createEventBus } = require('./kernel/event-bus');
const { createSseHub } = require('./kernel/sse-hub');
const { ensureOfficialPluginCatalog } = require('./kernel/plugins');
const { ensureDeploymentSettings, createAuthAdapter } = require('./kernel/auth-adapter');
const { ensureClassForUser, createV2CompatStore, stringifyComparable } = require('./kernel/v2-store');
const { createTestSandboxManager } = require('./kernel/sandbox-manager');
const { findUnmigratedLegacyUsers } = require('./kernel/migrate-v1-to-v2');
const { registerStage1HtmlRoutes, registerStage1Routes } = require('./kernel/stage1-routes');
const { registerStage2Routes } = require('./kernel/stage2-routes');
const { attachRulesEngineToEventBus } = require('./kernel/stage3-rules-engine');
const { checkAllClassesPluginsCompatibility, KERNEL_VERSION } = require('./kernel/stage3-plugin-engine');
const { createAgentOrTeacherMiddleware } = require('./kernel/stage3-agent-tokens');
const { registerStage3Routes } = require('./kernel/stage3-routes');
const { registerStage4Routes } = require('./kernel/stage4-routes');
const {
    OWNER_FULL_PERMISSIONS,
    getRequestedClassIdFromRequest,
    resolveTeacherClassContext,
    requireClassPermission,
    validateCollaboratorDataMutation
} = require('./kernel/stage2-collab');
const {
    deviceFirewallForStudentPrivacy,
    parseCookies,
    STUDENT_TOKEN_COOKIE_NAME,
    STUDENT_SHARED_IDLE_MS,
    hashToken
} = require('./kernel/terminal-auth');
const {
    getConfiguredBasePath,
    getRequestBasePath,
    withBasePath,
    getCookiePath,
    renderHtmlWithBasePath
} = require('./utils/base-path');
const { registerCampusSsoRoutes } = require('./kernel/campus-sso-routes');

const app = express();
const PORT = process.env.PORT || 3002;
const HOST = process.env.CLASSMANAGER_HOST || '0.0.0.0';
const startedAtMs = Date.now();
const SHUTDOWN_TIMEOUT_MS = 10 * 1000;
const REQUEST_BODY_LIMIT = process.env.CLASSMANAGER_REQUEST_BODY_LIMIT || '10mb';

const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
ensureSchema(db);
ensureDeploymentSettings(db);
ensureOfficialPluginCatalog(db);

const unmigratedLegacyUsers = findUnmigratedLegacyUsers(db);
if (unmigratedLegacyUsers.length > 0) {
    console.error('❌ 检测到尚未迁移的 1.x 班级数据，V2 内核服务拒绝启动');
    console.error(`ℹ️  共 ${unmigratedLegacyUsers.length} 个班级账号仍停留在旧版 class_data 表中，请先执行无损迁移:`);
    console.error('   npm run migrate:v2 -- --mode=school    # 校园部署（校内服务器推荐）');
    console.error('   npm run migrate:v2 -- --mode=personal  # 个人部署');
    db.close();
    process.exit(1);
}

const eventBus = createEventBus();
const sseHub = createSseHub({ eventBus });
const testSandboxManager = createTestSandboxManager({ mainDb: db, mainDbPath: dbPath });

checkAllClassesPluginsCompatibility(db, KERNEL_VERSION);
attachRulesEngineToEventBus({
    eventBus,
    getDbForScope: (scope) => {
        const sid = scope && typeof scope === 'object' ? scope.testSessionId : scope;
        return sid ? testSandboxManager.getSessionDb(sid) : db;
    },
    sseHub
});
const authAdapter = createAuthAdapter({
    db,
    hashPassword,
    verifyPassword,
    generateToken,
    onUserCreated: (user) => {
        if (user && user.role === 'user') {
            ensureClassForUser(db, user.id, {
                title: `${user.username}的班级`
            });
        }
    }
});

const MAINTENANCE_TOKEN_HEADER = 'x-maintenance-token';
const TEST_SESSION_HEADER = 'x-test-session';
const TEST_NOW_HEADER = 'x-test-now';
const DIRECT_MAINTENANCE_KEYS = ['studentProfiles', 'examArchives'];
const PUBLIC_TREASURE_LOG_ACTIONS = new Set(['兑换', '使用', '祈愿', '清算']);
const TEST_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const TEST_SESSION_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const KB = 1024;
const MB = 1024 * KB;
const CSP_REPORT_URI = '/api/security/csp-report';
const AUTH_COOKIE_SECURE_MODE = String(process.env.AUTH_COOKIE_SECURE || 'auto').toLowerCase();
const LEGACY_DATA_KEY_ALIASES = Object.freeze({
    attendance_records: 'attendanceRecords'
});
const MAX_DATA_PAYLOAD_BYTES = 8 * MB;
const DATA_DOMAIN_RULES = Object.freeze({
    students: { kind: 'array', maxBytes: 1 * MB },
    studentProfiles: { kind: 'object', maxBytes: 1 * MB },
    history: { kind: 'array', maxBytes: 2 * MB },
    config: { kind: 'object', maxBytes: 512 * KB },
    attendanceRecords: { kind: 'object', maxBytes: 2 * MB },
    pets: { kind: 'object', maxBytes: 1 * MB },
    treasures: { kind: 'array', maxBytes: 512 * KB },
    storage: { kind: 'object', maxBytes: 512 * KB },
    logs: { kind: 'array', maxBytes: 1 * MB },
    quotes: { kind: 'array', maxBytes: 128 * KB },
    messages: { kind: 'array', maxBytes: 512 * KB },
    teacherMessages: { kind: 'array', maxBytes: 512 * KB },
    redemptionHistory: { kind: 'object', maxBytes: 256 * KB },
    dailyRedemptionCounts: { kind: 'object', maxBytes: 256 * KB },
    dailyUsageCounts: { kind: 'object', maxBytes: 256 * KB },
    liquidatedTreasures: { kind: 'array', maxBytes: 512 * KB },
    tasks: { kind: 'array', maxBytes: 512 * KB },
    battle: { kind: 'object', maxBytes: 1 * MB },
    examArchives: { kind: 'object', maxBytes: 2 * MB },
    __meta: { kind: 'object', maxBytes: 32 * KB }
});
const ALLOWED_DATA_KEYS = new Set(Object.keys(DATA_DOMAIN_RULES));
const CONFIGURED_BASE_PATH = getConfiguredBasePath();
// Dev-only allowance so Impeccable live mode can load.
const __impeccableLiveDev =
    process.env.NODE_ENV === 'development' ? ' http://localhost:8400' : '';
const CSP_POLICY = [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'self'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "style-src 'self' 'unsafe-inline'",
    `script-src 'self' 'report-sample'${__impeccableLiveDev}`,
    `connect-src 'self'${__impeccableLiveDev}`,
    "form-action 'self'",
    "manifest-src 'self'",
    "worker-src 'self' blob:",
    `report-uri ${CONFIGURED_BASE_PATH}${CSP_REPORT_URI}`
].join('; ');

const selectAccessAuthUserById = db.prepare('SELECT id, username, email, role, created_at FROM users WHERE id = ?');
const selectTestSessionById = db.prepare(`
    SELECT id, user_id, status, sim_time_ms, time_speed, created_at, updated_at, expires_at
    FROM test_sessions
    WHERE id = ?
`);
const selectOwnedTestSessionById = db.prepare(`
    SELECT id, user_id, status, sim_time_ms, time_speed, created_at, updated_at, expires_at
    FROM test_sessions
    WHERE id = ? AND user_id = ?
`);
const insertTestSession = db.prepare(`
    INSERT INTO test_sessions (id, user_id, status, sim_time_ms, time_speed, expires_at, updated_at)
    VALUES (?, ?, 'active', ?, ?, ?, CURRENT_TIMESTAMP)
`);
const updateTestSessionState = db.prepare(`
    UPDATE test_sessions
    SET sim_time_ms = ?, time_speed = ?, updated_at = CURRENT_TIMESTAMP, expires_at = ?
    WHERE id = ? AND user_id = ?
`);
const touchTestSession = db.prepare(`
    UPDATE test_sessions
    SET updated_at = CURRENT_TIMESTAMP, expires_at = ?
    WHERE id = ?
`);
const deleteTestSessionByIdAndUser = db.prepare('DELETE FROM test_sessions WHERE id = ? AND user_id = ?');

const DEFAULT_ATTENDANCE_SCHEDULE = [
    { id: 'morning', name: '早读', start: '06:00', end: '07:20', lateTime: '07:00' },
    { id: 'noon', name: '午练', start: '14:00', end: '14:40', lateTime: '14:20' },
    { id: 'evening', name: '晚自习', start: '18:00', end: '19:00', lateTime: '18:30' }
];
const DEFAULT_WEEKEND_RULES = {
    monday: [0, 1, 2],
    tuesday: [0, 1, 2],
    wednesday: [0, 1, 2],
    thursday: [0, 1, 2],
    friday: [0, 1],
    saturday: [],
    sunday: [2]
};
const DEFAULT_SUNDAY_SPECIAL_LATE_TIME = { evening: '19:00' };
const ATTENDANCE_LOOKBACK_DAYS = 60;
const ABSENT_GRACE_MS = 2 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_PENALTY_DECAY_DAYS = 7;
const DEFAULT_PENALTY_DECAY_AMOUNT = 10;
const AGENT_POINT_SCENES = new Set(['宿舍', '班级', '校级', '其他']);
const AGENT_POINT_CATEGORIES = new Set(['待定', '学业', '纪律', '卫生', '兑奖', '出勤', '班务']);
const DEFAULT_AGENT_POINT_SCENE = '班级';
const DEFAULT_AGENT_POINT_CATEGORY = '纪律';
const MAX_AGENT_POINT_DELTA = 100;
const MAX_AGENT_REASON_LENGTH = 200;
const MAX_AGENT_IDEMPOTENCY_KEY_LENGTH = 128;
const MAX_AGENT_STUDENT_QUERY_LIMIT = 200;

const isPlainObject = (value) => value && typeof value === 'object' && !Array.isArray(value);
const parseStoredValue = (value) => {
    if (typeof value !== 'string') return null;
    try {
        return JSON.parse(value);
    } catch (_) {
        return null;
    }
};
const parseStoredRow = (row) => parseStoredValue(row?.data_value);
const parseStoredRows = (rows) => {
    const data = {};
    rows.forEach((row) => {
        if (!row?.data_key) return;
        try {
            data[row.data_key] = JSON.parse(row.data_value);
        } catch (_) {
            data[row.data_key] = row.data_value;
        }
    });
    return data;
};
const getSingleHeaderValue = (value) => Array.isArray(value) ? value[0] : value;
const shouldUseSecureAuthCookie = (req) => {
    if (AUTH_COOKIE_SECURE_MODE === 'true') return true;
    if (AUTH_COOKIE_SECURE_MODE === 'false') return false;

    const forwardedProto = getSingleHeaderValue(req.headers['x-forwarded-proto']);
    return Boolean(req.secure || forwardedProto === 'https');
};
const buildAuthCookieOptions = (req) => ({
    httpOnly: true,
    sameSite: 'lax',
    secure: shouldUseSecureAuthCookie(req),
    path: getCookiePath(req),
    maxAge: ACCESS_TOKEN_TTL_MS
});
const setAccessAuthCookie = (req, res, token) => {
    res.cookie(ACCESS_TOKEN_COOKIE_NAME, token, buildAuthCookieOptions(req));
};
const clearAccessAuthCookie = (req, res) => {
    res.clearCookie(ACCESS_TOKEN_COOKIE_NAME, {
        httpOnly: true,
        sameSite: 'lax',
        secure: shouldUseSecureAuthCookie(req),
        path: getCookiePath(req)
    });
};
const serializeAuthUser = (user) => ({
    id: user.id,
    username: user.username,
    role: user.role
});
const sendAuthSuccess = (req, res, user, token) => {
    setAccessAuthCookie(req, res, token);
    res.set('Cache-Control', 'no-store');
    res.json({
        success: true,
        user: serializeAuthUser(user)
    });
};
const toSqlDateTime = (value) => {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return null;
    return date.toISOString().slice(0, 19).replace('T', ' ');
};
const parseSqlDateTimeMs = (value) => {
    if (typeof value !== 'string' || !value) return null;
    const normalized = value.includes('T') ? value : value.replace(' ', 'T');
    const parsed = Date.parse(normalized.endsWith('Z') ? normalized : `${normalized}Z`);
    return Number.isFinite(parsed) ? parsed : null;
};
const createTestSessionId = () => `test_${crypto.randomBytes(12).toString('hex')}`;
const normalizeTestSession = (row) => {
    if (!row) return null;
    return {
        id: String(row.id),
        userId: Number(row.user_id),
        status: String(row.status || ''),
        simTimeMs: Number.isFinite(Number(row.sim_time_ms)) ? Number(row.sim_time_ms) : null,
        timeSpeed: Number(row.time_speed) > 0 ? Number(row.time_speed) : 1,
        createdAt: parseSqlDateTimeMs(row.created_at),
        updatedAt: parseSqlDateTimeMs(row.updated_at),
        expiresAt: parseSqlDateTimeMs(row.expires_at)
    };
};
const getOwnedTestSession = (sessionId, userId) => normalizeTestSession(
    selectOwnedTestSessionById.get(String(sessionId), Number(userId))
);
let onSandboxDestroyed = null;
let onSandboxDeletedCookies = null;
const cleanupExpiredTestSessions = () => {
    try {
        const expiredIds = db.prepare(`
            SELECT id FROM test_sessions
            WHERE expires_at IS NOT NULL AND expires_at <= CURRENT_TIMESTAMP
        `).pluck().all();
        expiredIds.forEach((id) => {
            const sid = String(id);
            sseHub.disconnectTestSession(sid);
            onSandboxDestroyed?.(sid);
        });
    } catch (_) {}
    return testSandboxManager.cleanupExpiredSandboxes();
};
const disconnectUserTestSessionsSse = (userId) => {
    try {
        const ids = db.prepare('SELECT id FROM test_sessions WHERE user_id = ?').pluck().all(Number(userId));
        ids.forEach((id) => {
            const sid = String(id);
            sseHub.disconnectTestSession(sid);
            onSandboxDestroyed?.(sid);
        });
    } catch (_) {}
};

const createDataStore = (req, userId = req?.user?.id) => {
    const normalizedUserId = Number(userId);
    if (!Number.isFinite(normalizedUserId)) {
        throw new Error('无效用户上下文');
    }

    const isTest = Boolean(req?.testSession?.id);
    const sessionId = isTest ? String(req.testSession.id) : null;
    const targetDb = isTest ? testSandboxManager.getSessionDb(sessionId) : db;
    if (isTest && !targetDb) {
        throw new Error('测试沙盒数据库不存在或已失效');
    }

    const requestedClassId = req?._ignoreRequestedClassId ? null : getRequestedClassIdFromRequest(req);
    const resolvedContext = resolveTeacherClassContext(targetDb, normalizedUserId, requestedClassId);
    const baseUsername = req?.user?.username || '班主任';
    const classContext = resolvedContext
        ? {
            classId: resolvedContext.classId,
            role: resolvedContext.role,
            permissions: resolvedContext.permissions,
            operatorLabel: resolvedContext.role === 'collaborator' ? `${baseUsername}（协管）` : baseUsername
        }
        : {
            classId: null,
            role: 'owner',
            permissions: { ...OWNER_FULL_PERMISSIONS },
            operatorLabel: baseUsername
        };

    if (req && typeof req === 'object') {
        req.classContext = classContext;
    }

    const operatorContext = {
        operatorType: 'teacher',
        operatorId: String(normalizedUserId),
        operatorLabel: classContext.operatorLabel
    };

    return createV2CompatStore({
        db: targetDb,
        userId: normalizedUserId,
        classId: classContext.classId,
        mode: isTest ? 'test' : 'formal',
        testSessionId: sessionId,
        eventBus,
        operatorContext
    });
};
const getRequestDataStore = (req) => req.dataStore || createDataStore(req);
const getRequestNow = (req) => {
    if (Number.isFinite(req?.effectiveNow)) return new Date(req.effectiveNow);
    return new Date();
};

const getDateKey = (dateObj) => {
    const year = dateObj.getFullYear();
    const month = String(dateObj.getMonth() + 1).padStart(2, '0');
    const day = String(dateObj.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
};

const stripDerivedAttendanceRecords = (records) => {
    if (!isPlainObject(records)) return {};
    const cleaned = {};
    Object.entries(records).forEach(([dateKey, studentMap]) => {
        if (!isPlainObject(studentMap)) return;
        const nextStudentMap = {};
        Object.entries(studentMap).forEach(([studentName, sessionMap]) => {
            if (!isPlainObject(sessionMap)) return;
            const nextSessionMap = {};
            Object.entries(sessionMap).forEach(([sessionId, record]) => {
                if (!isPlainObject(record)) return;
                if (record.isDerived === true) return;
                nextSessionMap[sessionId] = { ...record };
            });
            if (Object.keys(nextSessionMap).length > 0) {
                nextStudentMap[studentName] = nextSessionMap;
            }
        });
        if (Object.keys(nextStudentMap).length > 0) {
            cleaned[dateKey] = nextStudentMap;
        }
    });
    return cleaned;
};

const getAttendanceConfig = (config) => {
    const attendance = isPlainObject(config?.systemConfig?.attendance) ? config.systemConfig.attendance : {};
    const schedule = Array.isArray(attendance.schedule) && attendance.schedule.length > 0
        ? attendance.schedule
            .filter(item => isPlainObject(item) && item.id)
            .map(item => ({ ...item }))
        : DEFAULT_ATTENDANCE_SCHEDULE.map(item => ({ ...item }));
    const weekendRules = {
        ...DEFAULT_WEEKEND_RULES,
        ...(isPlainObject(attendance.weekendRules) ? attendance.weekendRules : {})
    };
    const sundaySpecialLateTime = {
        ...DEFAULT_SUNDAY_SPECIAL_LATE_TIME,
        ...(isPlainObject(attendance.sundaySpecialLateTime) ? attendance.sundaySpecialLateTime : {})
    };
    return { schedule, weekendRules, sundaySpecialLateTime };
};

const getPenaltyDecayConfig = (config) => {
    const points = isPlainObject(config?.systemConfig?.points) ? config.systemConfig.points : {};
    const cycleDays = Number(points.penaltyDecayDays);
    const decayAmount = Number(points.penaltyDecayAmount);
    return {
        cycleDays: Number.isFinite(cycleDays) ? Math.max(0, Math.floor(cycleDays)) : DEFAULT_PENALTY_DECAY_DAYS,
        decayAmount: Number.isFinite(decayAmount) ? Math.max(0, decayAmount) : DEFAULT_PENALTY_DECAY_AMOUNT
    };
};

const getSanRecoveryConfig = (config) => {
    const systemConfig = isPlainObject(config?.systemConfig) ? config.systemConfig : {};
    const points = isPlainObject(systemConfig.points) ? systemConfig.points : {};
    const rawAmount = Number(points.sanRecoveryAmount);
    return {
        enabled: systemConfig.dashboardBoards?.san === true,
        amount: Number.isFinite(rawAmount) ? Math.max(0, Math.min(100, Math.floor(rawAmount))) : 1
    };
};

const getDateKeyOrdinal = (dateKey) => {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey || ''));
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const utcMs = Date.UTC(year, month - 1, day);
    const normalized = new Date(utcMs);
    if (normalized.getUTCFullYear() !== year || normalized.getUTCMonth() !== month - 1 || normalized.getUTCDate() !== day) return null;
    return Math.floor(utcMs / DAY_MS);
};

const applySanRecoveryLifecycle = ({ students, config, now, previousConfig }) => {
    if (!Array.isArray(students) || students.length === 0 || config?.frozen) {
        return { students: Array.isArray(students) ? students : [], changed: false };
    }

    const nowDate = now instanceof Date ? now : new Date(now);
    if (!Number.isFinite(nowDate.getTime())) return { students, changed: false };

    const todayKey = getDateKey(nowDate);
    const todayOrdinal = getDateKeyOrdinal(todayKey);
    const recoveryConfig = getSanRecoveryConfig(config);
    const previousRecoveryConfig = previousConfig ? getSanRecoveryConfig(previousConfig) : null;
    const recoveryJustEnabled = Boolean(previousRecoveryConfig
        && recoveryConfig.enabled
        && recoveryConfig.amount > 0
        && (!previousRecoveryConfig.enabled || previousRecoveryConfig.amount <= 0));
    const recoveryResumed = previousConfig?.frozen === true && config?.frozen === false;
    const shouldRecover = recoveryConfig.enabled
        && recoveryConfig.amount > 0
        && !recoveryJustEnabled
        && !recoveryResumed;
    const nextStudents = students.map(student => {
        if (!student || typeof student !== 'object') return student;

        const previousDate = typeof student.lastSanRecoveryDate === 'string'
            ? student.lastSanRecoveryDate
            : '';
        const previousOrdinal = getDateKeyOrdinal(previousDate);
        if (previousOrdinal !== null && previousOrdinal > todayOrdinal) return student;

        const daysSinceRecovery = previousOrdinal === null ? 0 : Math.max(0, todayOrdinal - previousOrdinal);
        const shouldAdvanceClock = previousOrdinal === null
            || recoveryJustEnabled
            || recoveryResumed
            || !recoveryConfig.enabled
            || recoveryConfig.amount <= 0
            || daysSinceRecovery > 0;
        if (!shouldAdvanceClock) return student;

        const penalty = Math.max(0, Number(student.penalty) || 0);
        const recoveredPenalty = shouldRecover && daysSinceRecovery > 0
            ? Math.max(0, penalty - (recoveryConfig.amount * daysSinceRecovery))
            : penalty;
        return {
            ...student,
            penalty: recoveredPenalty,
            lastSanRecoveryDate: todayKey
        };
    });
    const changed = nextStudents.some((student, index) => student !== students[index]);
    return { students: nextStudents, changed };
};

const buildPenaltyLastMap = (history) => {
    const lastMap = new Map();
    (Array.isArray(history) ? history : []).forEach(item => {
        if (!item || item.studentId == null) return;
        if (item.isUndoLog) return;
        if (item.type !== 'penalty') return;
        if (!(Number(item.val) < 0)) return;
        const studentKey = String(item.studentId);
        const currentTs = Number(item.ts) || 0;
        const prevTs = lastMap.get(studentKey) || 0;
        if (currentTs > prevTs) lastMap.set(studentKey, currentTs);
    });
    return lastMap;
};

const resetPenaltyDecayClock = (students, nowTs) => {
    if (!Array.isArray(students)) return { students: [], changed: false };
    let changed = false;
    const nextStudents = students.map(student => {
        const nextLastPenaltyAt = Number(nowTs) || 0;
        if (Number(student?.lastPenaltyAt) === nextLastPenaltyAt) return student;
        changed = true;
        return {
            ...student,
            lastPenaltyAt: nextLastPenaltyAt
        };
    });
    return { students: nextStudents, changed };
};

const applyPenaltyDecayToStudents = (students, history, config, now) => {
    if (!Array.isArray(students) || students.length === 0) {
        return { students: Array.isArray(students) ? students : [], changed: false };
    }
    if (config?.frozen) {
        return { students, changed: false };
    }

    const { cycleDays, decayAmount } = getPenaltyDecayConfig(config);
    if (cycleDays <= 0 || decayAmount <= 0) {
        return { students, changed: false };
    }

    const cycleMs = cycleDays * DAY_MS;
    const nowTs = now instanceof Date ? now.getTime() : Number(now);
    if (!Number.isFinite(nowTs)) {
        return { students, changed: false };
    }

    const lastPenaltyMap = buildPenaltyLastMap(history);
    let changed = false;
    const nextStudents = students.map(student => {
        const studentKey = String(student?.id ?? '');
        const lastFromHistory = lastPenaltyMap.get(studentKey) || 0;
        const storedLastPenaltyAt = Number(student?.lastPenaltyAt) || 0;
        const lastPenaltyAt = Math.max(storedLastPenaltyAt, lastFromHistory);
        const penaltyVal = Number(student?.penalty) || 0;

        if (!lastPenaltyAt || penaltyVal <= 0) return student;

        const cycles = Math.floor((nowTs - lastPenaltyAt) / cycleMs);
        if (cycles <= 0) return student;

        const nextPenalty = Math.max(0, penaltyVal - (decayAmount * cycles));
        const nextLastPenaltyAt = lastPenaltyAt + (cycles * cycleMs);
        if (nextPenalty === penaltyVal && nextLastPenaltyAt === storedLastPenaltyAt) return student;

        changed = true;
        return {
            ...student,
            penalty: nextPenalty,
            lastPenaltyAt: nextLastPenaltyAt
        };
    });

    return { students: nextStudents, changed };
};

const applyPenaltyDecayLifecycle = ({
    students,
    history,
    config,
    now,
    previousConfig
}) => {
    const safeStudents = Array.isArray(students) ? students : [];
    let nextStudents = safeStudents;
    let changed = false;

    if (previousConfig?.frozen === true && config?.frozen === false) {
        const resetResult = resetPenaltyDecayClock(nextStudents, now instanceof Date ? now.getTime() : now);
        nextStudents = resetResult.students;
        changed = resetResult.changed || changed;
    }

    const decayResult = applyPenaltyDecayToStudents(nextStudents, history, config, now);
    nextStudents = decayResult.students;
    changed = decayResult.changed || changed;

    const sanRecoveryResult = applySanRecoveryLifecycle({
        students: nextStudents,
        config,
        now,
        previousConfig
    });
    nextStudents = sanRecoveryResult.students;
    changed = sanRecoveryResult.changed || changed;

    return {
        students: nextStudents,
        changed
    };
};

const buildNextStoredMeta = (existingMeta, now) => {
    const nowTs = now instanceof Date ? now.getTime() : Number(now);
    const existingUpdatedAt = Number(existingMeta?.updatedAt) || 0;
    const nextUpdatedAt = Number.isFinite(nowTs)
        ? Math.max(nowTs, existingUpdatedAt + 1)
        : Math.max(Date.now(), existingUpdatedAt + 1);
    return {
        ...(isPlainObject(existingMeta) ? existingMeta : {}),
        updatedAt: nextUpdatedAt
    };
};

const persistDataObject = (store, dataObject) => {
    const entries = Object.entries(dataObject || {});
    store.runInTransaction(() => {
        entries.forEach(([key, value]) => {
            store.upsertDataKey(key, JSON.stringify(value));
        });
    });
};

const getRulesForDate = (config, dateObj) => {
    const { schedule, weekendRules, sundaySpecialLateTime } = getAttendanceConfig(config);
    const day = dateObj.getDay();
    let periodIndices = [];
    if (day === 1) periodIndices = weekendRules.monday || [];
    else if (day === 2) periodIndices = weekendRules.tuesday || [];
    else if (day === 3) periodIndices = weekendRules.wednesday || [];
    else if (day === 4) periodIndices = weekendRules.thursday || [];
    else if (day === 5) periodIndices = weekendRules.friday || [];
    else if (day === 6) periodIndices = weekendRules.saturday || [];
    else if (day === 0) periodIndices = weekendRules.sunday || [];

    return periodIndices.map(idx => {
        if (idx < 0 || idx >= schedule.length) return null;
        const period = { ...schedule[idx] };
        if (day === 0 && sundaySpecialLateTime[period.id]) {
            period.lateTime = sundaySpecialLateTime[period.id];
        }
        return period;
    }).filter(Boolean);
};

const isPeriodEnded = (dateObj, rule, now) => {
    const parts = String(rule?.end || '').split(':');
    const hour = parseInt(parts[0], 10);
    const minute = parseInt(parts[1], 10) || 0;
    if (!Number.isFinite(hour)) return false;
    const periodEnd = new Date(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate(), hour, minute, 0, 0);
    return now > new Date(periodEnd.getTime() + ABSENT_GRACE_MS);
};

const buildAttendanceRecordsForResponse = (data, now = new Date()) => {
    const rawRecords = stripDerivedAttendanceRecords(data?.attendanceRecords || data?.attendance_records || {});
    const students = Array.isArray(data?.students) ? data.students : [];
    if (students.length === 0 || data?.config?.frozen) return rawRecords;

    const hasPresentAttendanceActivity = (dateKey, sessionId) => Object.values(rawRecords?.[dateKey] || {}).some((sessionMap) => {
        const record = sessionMap?.[sessionId];
        return isPlainObject(record) && (record.status === 'ok' || record.status === 'late');
    });

    const derived = {};
    Object.entries(rawRecords).forEach(([dateKey, studentMap]) => {
        derived[dateKey] = {};
        Object.entries(studentMap || {}).forEach(([studentName, sessionMap]) => {
            derived[dateKey][studentName] = {};
            Object.entries(sessionMap || {}).forEach(([sessionId, record]) => {
                derived[dateKey][studentName][sessionId] = { ...record };
            });
        });
    });

    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    for (let i = 0; i < ATTENDANCE_LOOKBACK_DAYS; i += 1) {
        const targetDate = new Date(today);
        targetDate.setDate(today.getDate() - i);
        const rules = getRulesForDate(data?.config, targetDate);
        if (rules.length === 0) continue;
        const dateKey = getDateKey(targetDate);
        rules.forEach(rule => {
            if (!isPeriodEnded(targetDate, rule, now)) return;
            if (!hasPresentAttendanceActivity(dateKey, rule.id)) return;
            students.forEach(student => {
                const studentName = typeof student?.name === 'string' ? student.name : '';
                if (!studentName) return;
                const existingRecord = derived[dateKey]?.[studentName]?.[rule.id];
                if (existingRecord) return;
                if (!derived[dateKey]) derived[dateKey] = {};
                if (!derived[dateKey][studentName]) derived[dateKey][studentName] = {};
                derived[dateKey][studentName][rule.id] = {
                    status: 'absent',
                    checkTime: '缺勤',
                    timestamp: 0,
                    isDerived: true,
                    source: 'server'
                };
            });
        });
    }

    return derived;
};

const cloneAttendanceRecords = (records) => {
    const next = {};
    Object.entries(stripDerivedAttendanceRecords(records || {})).forEach(([dateKey, studentMap]) => {
        next[dateKey] = {};
        Object.entries(studentMap || {}).forEach(([studentName, sessionMap]) => {
            next[dateKey][studentName] = {};
            Object.entries(sessionMap || {}).forEach(([sessionId, record]) => {
                next[dateKey][studentName][sessionId] = isPlainObject(record) ? { ...record } : record;
            });
        });
    });
    return next;
};

const getStoredAttendanceRecords = (store) => stripDerivedAttendanceRecords(
    readStoredJson(store, 'attendanceRecords') || readStoredJson(store, 'attendance_records') || {}
);

const getStoredStudents = (store) => {
    const value = readStoredJson(store, 'students');
    return Array.isArray(value) ? value.map(student => ({ ...student })) : [];
};

const getStoredHistory = (store) => {
    const value = readStoredJson(store, 'history');
    return Array.isArray(value) ? value.map(item => ({ ...item })) : [];
};

const getStoredLogs = (store) => {
    const value = readStoredJson(store, 'logs');
    return Array.isArray(value) ? value : [];
};

const getStoredConfig = (store) => readStoredJson(store, 'config') || {};

const parseDateKey = (dateKey) => {
    const [year, month, day] = String(dateKey || '').split('-').map(num => parseInt(num, 10));
    if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return null;
    return new Date(year, month - 1, day, 0, 0, 0, 0);
};

const formatAttendanceTime = (dateObj) => {
    const hours = String(dateObj.getHours()).padStart(2, '0');
    const minutes = String(dateObj.getMinutes()).padStart(2, '0');
    return `${hours}:${minutes}`;
};

const timeToMinutes = (value) => {
    const parts = String(value || '').split(':');
    const hour = parseInt(parts[0], 10);
    const minute = parseInt(parts[1], 10) || 0;
    if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;
    return hour * 60 + minute;
};

const getCurrentAttendanceSession = (config, now) => {
    const rules = getRulesForDate(config, now);
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    for (const session of rules) {
        const start = timeToMinutes(session.start);
        const end = timeToMinutes(session.end);
        const lateTime = timeToMinutes(session.lateTime);
        if (start == null || end == null || lateTime == null) continue;
        if (nowMinutes >= start && nowMinutes <= end) {
            return {
                ...session,
                isLateNow: nowMinutes > lateTime
            };
        }
    }
    return null;
};

const getAttendancePenaltyRules = (config) => {
    const penaltyRules = isPlainObject(config?.systemConfig?.attendance?.penaltyRules)
        ? config.systemConfig.attendance.penaltyRules
        : {};
    const punctual = Number(penaltyRules.punctual);
    const late = Number(penaltyRules.late);
    const absent = Number(penaltyRules.absent);
    const perfectAttendance = Number(penaltyRules.perfectAttendance);
    return {
        punctual: Number.isFinite(punctual) ? punctual : 0,
        late: Number.isFinite(late) ? late : -1,
        absent: Number.isFinite(absent) ? absent : -5,
        perfectAttendance: Number.isFinite(perfectAttendance) ? perfectAttendance : 10
    };
};

const findStudentByName = (students, studentName) => (
    (Array.isArray(students) ? students : []).find(student => String(student?.name || '').trim() === String(studentName || '').trim()) || null
);

const getAttendanceSessionName = (config, dateKey, sessionId) => {
    const dateObj = parseDateKey(dateKey);
    const targetId = String(sessionId || '');
    if (dateObj) {
        const rule = getRulesForDate(config, dateObj).find(item => String(item?.id || '') === targetId);
        if (rule?.name) return String(rule.name);
    }
    const fallback = getAttendanceConfig(config).schedule.find(item => String(item?.id || '') === targetId);
    return String(fallback?.name || targetId);
};

const usedMorningLateCardYesterday = ({ logs, studentName, now }) => {
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    const yesterdayKey = getDateKey(yesterday);
    return (Array.isArray(logs) ? logs : []).some(log => {
        if (log?.action !== '使用') return false;
        if (String(log?.studentName || '').trim() !== String(studentName || '').trim()) return false;
        if (String(log?.itemName || '').trim() !== '早读迟到卡') return false;
        const logDate = new Date(log?.ts);
        if (Number.isNaN(logDate.getTime())) return false;
        return getDateKey(logDate) === yesterdayKey;
    });
};

const setAttendanceRecord = (records, dateKey, studentName, sessionId, record) => {
    if (!records[dateKey]) records[dateKey] = {};
    if (!records[dateKey][studentName]) records[dateKey][studentName] = {};
    records[dateKey][studentName][sessionId] = { ...record };
};

const applyPointChange = ({
    students,
    history,
    studentId,
    val,
    reason,
    type = 'bonus',
    scene = '班级',
    category = '出勤',
    nowTs
}) => {
    const nextStudents = Array.isArray(students) ? students.map(student => ({ ...student })) : [];
    const nextHistory = Array.isArray(history) ? history.map(item => ({ ...item })) : [];
    const idx = nextStudents.findIndex(student => String(student?.id) === String(studentId));
    if (idx === -1) {
        return { students: nextStudents, history: nextHistory, changed: false };
    }

    const student = nextStudents[idx];
    student.zizai = Number.isFinite(Number(student.zizai)) ? Number(student.zizai) : 0;
    student.balance = Number.isFinite(Number(student.balance)) ? Number(student.balance) : 0;
    student.penalty = Number.isFinite(Number(student.penalty)) ? Number(student.penalty) : 0;

    const numericVal = Number(val);
    if (!Number.isFinite(numericVal) || numericVal === 0) {
        return { students: nextStudents, history: nextHistory, changed: false };
    }

    const snapshot = {
        zizai: student.zizai,
        balance: student.balance,
        penalty: student.penalty
    };

    if (numericVal > 0) student.zizai += numericVal;
    student.balance += numericVal;
    if (numericVal < 0 && type === 'penalty') {
        student.penalty += Math.abs(numericVal);
        student.lastPenaltyAt = nowTs;
    }

    nextHistory.unshift({
        id: nowTs + Math.random(),
        ts: nowTs,
        studentId: student.id,
        studentName: student.name,
        val: numericVal,
        reason,
        snapshot,
        type,
        scene,
        category
    });

    return {
        students: nextStudents,
        history: nextHistory,
        changed: true
    };
};

const buildAgentStudentView = (student) => {
    if (!student) return null;
    return {
        id: student.id,
        name: student.name,
        gender: student.gender,
        group: student.group,
        role: student.role,
        dorm: student.dorm,
        zizai: Number(student.zizai) || 0,
        balance: Number(student.balance) || 0,
        penalty: Number(student.penalty) || 0,
        lastPenaltyAt: Number(student.lastPenaltyAt) || 0
    };
};

const normalizeAgentText = (value, maxLength) => {
    if (typeof value !== 'string') return '';
    const normalized = value.trim();
    if (!normalized || normalized.length > maxLength) return '';
    if (/[\u0000-\u001f\u007f]/.test(normalized)) return '';
    return normalized;
};

const getAgentStudentSelectors = (payload) => {
    const hasStudentId = Object.prototype.hasOwnProperty.call(payload || {}, 'studentId');
    const hasStudentName = Object.prototype.hasOwnProperty.call(payload || {}, 'studentName');
    const rawId = typeof payload?.studentId === 'number' && Number.isSafeInteger(payload.studentId)
        ? String(payload.studentId) : payload?.studentId;
    const requestedId = normalizeAgentText(rawId, 128);
    const requestedName = normalizeAgentText(payload?.studentName, 128);
    if ((hasStudentId && !requestedId) || (hasStudentName && !requestedName)) {
        return {
            error: {
                status: 400,
                code: 'INVALID_STUDENT_SELECTOR',
                message: 'studentId 和 studentName 必须是有效的非空文本'
            }
        };
    }
    if (!requestedId && !requestedName) {
        return {
            error: {
                status: 400,
                code: 'STUDENT_SELECTOR_REQUIRED',
                message: 'studentId 或 studentName 至少提供一个'
            }
        };
    }
    return { requestedId, requestedName };
};

const resolveAgentStudent = (students, payload) => {
    const selectors = getAgentStudentSelectors(payload);
    if (selectors.error) return selectors;
    const { requestedId, requestedName } = selectors;

    let matches = Array.isArray(students) ? students : [];
    if (requestedId) {
        matches = matches.filter(student => String(student?.id ?? '') === requestedId);
    }
    if (requestedName) {
        matches = matches.filter(student => String(student?.name || '').trim() === requestedName);
    }

    if (matches.length === 0) {
        return {
            error: {
                status: 404,
                code: 'STUDENT_NOT_FOUND',
                message: '未找到匹配的学生'
            }
        };
    }
    if (matches.length > 1) {
        return {
            error: {
                status: 409,
                code: 'AMBIGUOUS_STUDENT',
                message: '学生姓名不唯一，请改用 studentId',
                matches: matches.map(buildAgentStudentView)
            }
        };
    }

    return { student: matches[0] };
};

const getAgentIdempotencyKey = (req, payload) => {
    const headerValue = getSingleHeaderValue(req.headers['idempotency-key']);
    const headerKey = normalizeAgentText(headerValue, MAX_AGENT_IDEMPOTENCY_KEY_LENGTH);
    const bodyKey = normalizeAgentText(payload?.idempotencyKey, MAX_AGENT_IDEMPOTENCY_KEY_LENGTH);
    if (headerKey && bodyKey && headerKey !== bodyKey) {
        return {
            error: {
                status: 400,
                code: 'IDEMPOTENCY_KEY_MISMATCH',
                message: 'Idempotency-Key 请求头与请求体不一致'
            }
        };
    }
    const key = headerKey || bodyKey;
    if (!key) {
        return {
            error: {
                status: 400,
                code: 'IDEMPOTENCY_KEY_REQUIRED',
                message: '积分变更必须提供 Idempotency-Key'
            }
        };
    }
    return { key };
};

const getAgentExpectedUpdatedAt = (payload) => {
    const hasExpected = Object.prototype.hasOwnProperty.call(payload || {}, 'expectedUpdatedAt');
    const hasBase = Object.prototype.hasOwnProperty.call(payload || {}, 'baseUpdatedAt');
    if (!hasExpected && !hasBase) return { value: null };
    const rawValue = hasExpected ? payload.expectedUpdatedAt : payload.baseUpdatedAt;
    if (rawValue === null || rawValue === '' || typeof rawValue === 'boolean') {
        return {
            error: {
                status: 400,
                code: 'INVALID_EXPECTED_UPDATED_AT',
                message: 'expectedUpdatedAt 必须是非负数字'
            }
        };
    }
    const value = Number(rawValue);
    if (!Number.isFinite(value) || value < 0) {
        return {
            error: {
                status: 400,
                code: 'INVALID_EXPECTED_UPDATED_AT',
                message: 'expectedUpdatedAt 必须是非负数字'
            }
        };
    }
    if (hasExpected && hasBase) {
        const baseValue = Number(payload.baseUpdatedAt);
        if (!Number.isFinite(baseValue) || baseValue < 0 || Math.abs(baseValue - value) >= 1e-9) {
            return {
                error: {
                    status: 400,
                    code: 'EXPECTED_UPDATED_AT_MISMATCH',
                    message: 'expectedUpdatedAt 与 baseUpdatedAt 不一致'
                }
            };
        }
    }
    return { value };
};

const buildAgentOperationResponse = ({
    record,
    student,
    updatedAt,
    replayed = false
}) => ({
    success: true,
    replayed,
    operation: {
        id: record?.agentOperationId || null,
        historyId: record?.id || null,
        studentId: record?.studentId || null,
        studentName: record?.studentName || null,
        delta: Number(record?.val) || 0,
        type: record?.type || null,
        reason: record?.reason || '',
        scene: record?.scene || DEFAULT_AGENT_POINT_SCENE,
        category: record?.category || DEFAULT_AGENT_POINT_CATEGORY,
        ts: Number(record?.ts) || null
    },
    ...(record?.type === 'points-set' ? {
        values: record.pointValues,
        before: record.pointsBefore,
        after: record.pointsAfter
    } : {}),
    student: buildAgentStudentView(student),
    updatedAt: Number(updatedAt) || null
});

const isProtectedAttendancePenaltyRecord = (record) => {
    if (!record || record.isUndoLog) return false;
    if (record.type !== 'penalty') return false;
    const numericVal = Number(record.val);
    if (!Number.isFinite(numericVal) || numericVal >= 0) return false;
    const reason = String(record.reason || '');
    return reason.startsWith('缺勤扣分: ') || reason.startsWith('考勤迟到: ');
};

const numbersMatch = (left, right) => {
    const leftNum = Number(left);
    const rightNum = Number(right);
    if (!Number.isFinite(leftNum) || !Number.isFinite(rightNum)) return false;
    return Math.abs(leftNum - rightNum) < 1e-9;
};

const replayMissingAttendancePenaltyChanges = (students, history) => {
    const nextStudents = Array.isArray(students) ? students.map(student => ({ ...student })) : [];
    const latestPointSets = new Map();
    (Array.isArray(history) ? history : []).forEach(item => {
        if (item?.type !== 'points-set'
            || !(Object.hasOwn(item.pointValues || {}, 'balance') || Object.hasOwn(item.pointValues || {}, 'penalty'))) return;
        const key = String(item.studentId);
        latestPointSets.set(key, Math.max(latestPointSets.get(key) || 0, Number(item.ts) || 0));
    });
    const protectedRecords = (Array.isArray(history) ? history : [])
        .filter(isProtectedAttendancePenaltyRecord)
        .sort((a, b) => (Number(a?.ts) || 0) - (Number(b?.ts) || 0));
    if (nextStudents.length === 0 || protectedRecords.length === 0) {
        return { students: nextStudents, changed: false };
    }

    let changed = false;
    protectedRecords.forEach((record) => {
        // 后续的人工分值校正覆盖旧考勤结果，不能按旧快照再次扣分。
        if ((latestPointSets.get(String(record.studentId)) || 0) >= Number(record.ts)) return;
        const studentIndex = nextStudents.findIndex(student => String(student?.id) === String(record?.studentId));
        if (studentIndex === -1) return;
        const student = nextStudents[studentIndex];
        const snapshot = record?.snapshot || {};
        const numericVal = Number(record.val);
        if (
            !numbersMatch(student.balance, snapshot.balance) ||
            !numbersMatch(student.penalty, snapshot.penalty)
        ) {
            return;
        }

        student.balance = Number(student.balance) + numericVal;
        student.penalty = Math.max(0, Number(student.penalty) + Math.abs(numericVal));
        student.lastPenaltyAt = Number(record.ts) || student.lastPenaltyAt || 0;
        changed = true;
    });

    return { students: nextStudents, changed };
};

const undoPointChangeByReasons = ({
    students,
    history,
    studentId,
    reasons,
    nowTs
}) => {
    const nextStudents = Array.isArray(students) ? students.map(student => ({ ...student })) : [];
    const sourceHistory = Array.isArray(history) ? history.map(item => ({ ...item })) : [];
    const reasonList = Array.isArray(reasons) ? reasons.filter(Boolean) : [reasons].filter(Boolean);
    if (reasonList.length === 0) {
        return { students: nextStudents, history: sourceHistory, changed: false };
    }

    const recordIndex = sourceHistory.findIndex(item => (
        String(item?.studentId) === String(studentId)
        && !item?.isUndoLog
        && reasonList.includes(item?.reason)
    ));
    if (recordIndex === -1) {
        return { students: nextStudents, history: sourceHistory, changed: false };
    }

    const record = sourceHistory[recordIndex];
    const studentIndex = nextStudents.findIndex(student => String(student?.id) === String(studentId));
    let undoSnapshot = null;

    if (studentIndex !== -1) {
        const student = nextStudents[studentIndex];
        student.zizai = Number.isFinite(Number(student.zizai)) ? Number(student.zizai) : 0;
        student.balance = Number.isFinite(Number(student.balance)) ? Number(student.balance) : 0;
        student.penalty = Number.isFinite(Number(student.penalty)) ? Number(student.penalty) : 0;

        const numericVal = Number(record?.val) || 0;
        undoSnapshot = {
            zizai: student.zizai,
            balance: student.balance,
            penalty: student.penalty
        };

        if (numericVal > 0) {
            student.zizai -= numericVal;
        }
        student.balance -= numericVal;
        if (numericVal < 0 && record?.type === 'penalty') {
            student.penalty = Math.max(0, student.penalty + numericVal);
        }

        if (record?.type === 'penalty') {
            const remainingPenalties = sourceHistory.filter((item, idx) => (
                idx !== recordIndex
                && String(item?.studentId) === String(studentId)
                && item?.type === 'penalty'
                && !item?.isUndoLog
            ));
            if (remainingPenalties.length > 0) {
                const latest = remainingPenalties.reduce((acc, item) => {
                    const itemTs = Number(item?.ts) || 0;
                    const accTs = Number(acc?.ts) || 0;
                    return itemTs > accTs ? item : acc;
                }, remainingPenalties[0]);
                student.lastPenaltyAt = Number(latest?.ts) || 0;
            } else {
                student.lastPenaltyAt = 0;
            }
        }
    }

    const filteredHistory = sourceHistory.filter((_, idx) => idx !== recordIndex);
    filteredHistory.unshift({
        id: nowTs + Math.random(),
        ts: nowTs,
        studentId: record?.studentId,
        studentName: record?.studentName,
        val: -(Number(record?.val) || 0),
        reason: `撤销扣分: ${record?.reason || ''}`,
        snapshot: undoSnapshot || { zizai: 0, balance: 0, penalty: 0 },
        type: 'bonus',
        isUndoLog: true,
        scene: record?.scene || '班级',
        category: record?.category || '出勤'
    });

    return {
        students: nextStudents,
        history: filteredHistory,
        changed: true
    };
};

const persistAttendanceMutation = ({
    store,
    attendanceRecords,
    students,
    history,
    now,
    operatorContext = null
}) => {
    const existingMeta = readStoredJson(store, '__meta') || {};
    const nextMeta = buildNextStoredMeta(existingMeta, now);
    store.runInTransaction(() => {
        store.upsertDataKey('attendanceRecords', JSON.stringify(stripDerivedAttendanceRecords(attendanceRecords)));
        if (Array.isArray(students)) {
            store.upsertDataKey('students', JSON.stringify(students));
        }
        if (Array.isArray(history)) {
            store.upsertDataKey('history', JSON.stringify(history), operatorContext ? { operatorContext } : {});
        }
        store.upsertDataKey('__meta', JSON.stringify(nextMeta));
    });
    return nextMeta;
};

const buildAttendanceApiPayload = ({
    config,
    sourceStudents,
    attendanceRecords,
    students,
    history,
    updatedAt,
    now,
    extra
}) => {
    const payload = {
        success: true,
        attendanceRecords: buildAttendanceRecordsForResponse({
            config,
            students: Array.isArray(sourceStudents) ? sourceStudents : [],
            attendanceRecords
        }, now),
        updatedAt: Number(updatedAt) || null
    };
    if (Array.isArray(students)) payload.students = students;
    if (Array.isArray(history)) payload.history = history;
    if (isPlainObject(extra)) {
        Object.assign(payload, extra);
    }
    return payload;
};

const normalizeAttendanceMaintenanceItems = (items) => (
    Array.isArray(items) ? items : []
).map(item => ({
    date: String(item?.date || '').trim(),
    studentName: String(item?.studentName || item?.name || '').trim(),
    sessionId: String(item?.sessionId || '').trim()
})).filter(item => item.date && item.studentName && item.sessionId);

const resolveTestSessionMiddleware = (req, res, next) => {
    cleanupExpiredTestSessions();
    req.testSession = null;
    req.effectiveNow = null;

    const attachDataStore = () => {
        try {
            req.dataStore = createDataStore(req);
            return next();
        } catch (err) {
            if (err && Number.isInteger(err.status) && err.status >= 400 && err.status < 500) {
                return res.status(err.status).json({
                    error: err.message || '无权访问目标班级',
                    ...(err.code ? { code: err.code } : {})
                });
            }
            return next(err);
        }
    };

    const rawSessionId = getSingleHeaderValue(req.headers[TEST_SESSION_HEADER]);
    if (!rawSessionId) {
        return attachDataStore();
    }

    const session = normalizeTestSession(selectTestSessionById.get(String(rawSessionId)));
    if (!session || session.userId !== Number(req.user?.id) || session.status !== 'active') {
        return res.status(404).json({
            error: '测试会话不存在或已失效',
            code: 'TEST_SESSION_INVALID'
        });
    }

    if (session.expiresAt && session.expiresAt <= Date.now()) {
        sseHub.disconnectTestSession(session.id);
        onSandboxDestroyed?.(session.id);
        testSandboxManager.destroySessionSandbox(session.id);
        deleteTestSessionByIdAndUser.run(session.id, session.userId);
        return res.status(410).json({
            error: '测试会话已过期，请重新进入测试模式',
            code: 'TEST_SESSION_EXPIRED'
        });
    }

    if (!testSandboxManager.getSessionDb(session.id)) {
        deleteTestSessionByIdAndUser.run(session.id, session.userId);
        return res.status(404).json({
            error: '测试会话不存在或已失效',
            code: 'TEST_SESSION_INVALID'
        });
    }

    const rawNow = getSingleHeaderValue(req.headers[TEST_NOW_HEADER]);
    if (rawNow !== undefined && rawNow !== null && rawNow !== '') {
        const parsedNow = Number(rawNow);
        if (!Number.isFinite(parsedNow)) {
            return res.status(400).json({
                error: '测试时间参数无效',
                code: 'TEST_NOW_INVALID'
            });
        }
        req.effectiveNow = parsedNow;
    } else if (Number.isFinite(session.simTimeMs)) {
        req.effectiveNow = session.simTimeMs;
    }

    touchTestSession.run(toSqlDateTime(Date.now() + TEST_SESSION_TTL_MS), session.id);
    req.testSession = session;
    return attachDataStore();
};

const normalizeTreasureDomain = (domain) => {
    const safe = domain || {};
    const storage = safe.storage && typeof safe.storage === 'object' && !Array.isArray(safe.storage)
        ? safe.storage
        : {};
    return {
        treasures: Array.isArray(safe.treasures) ? safe.treasures : [],
        storage,
        logs: Array.isArray(safe.logs) ? safe.logs : []
    };
};

const hasTreasureDomainData = (domain) => {
    const normalized = normalizeTreasureDomain(domain);
    return normalized.treasures.length > 0
        || normalized.logs.length > 0
        || Object.keys(normalized.storage).length > 0;
};

const readStoredJson = (store, dataKey) => store.readDataKey(dataKey);

const getStoredTreasureDomain = (store) => normalizeTreasureDomain({
    treasures: readStoredJson(store, 'treasures'),
    storage: readStoredJson(store, 'storage'),
    logs: readStoredJson(store, 'logs')
});

const getProtectedTreasureDomain = (store, data, incomingMeta) => {
    if (incomingMeta?.allowTreasureEmptyOverwrite === true) return null;
    const hasTreasureKeys = ['treasures', 'storage', 'logs'].every(key => Object.prototype.hasOwnProperty.call(data || {}, key));
    if (!hasTreasureKeys) return null;
    const incomingDomain = normalizeTreasureDomain(data);
    if (hasTreasureDomainData(incomingDomain)) return null;
    const existingDomain = getStoredTreasureDomain(store);
    if (!hasTreasureDomainData(existingDomain)) return null;
    console.warn(`[藏宝阁] 阻止${store.mode === 'test' ? `测试会话 ${store.testSessionId}` : `用户 ${store.userId}`}的整域空覆盖保存`);
    return existingDomain;
};

const getMaintenanceCredential = (store) => store.readMaintenanceCredential();

const getMaintenanceSession = (req) => {
    const token = req.headers[MAINTENANCE_TOKEN_HEADER];
    const normalizedToken = getSingleHeaderValue(token);
    if (!normalizedToken || !req.user) return null;
    const decoded = verifyMaintenanceToken(normalizedToken);
    if (!decoded || Number(decoded.userId) !== Number(req.user.id)) return null;
    const requestTestSessionId = req.testSession?.id ? String(req.testSession.id) : null;
    const tokenTestSessionId = decoded.testSessionId ? String(decoded.testSessionId) : null;
    if (tokenTestSessionId !== requestTestSessionId) return null;
    return decoded;
};

const hasMaintenanceAccess = (req) => Boolean(getMaintenanceSession(req));
const getMaintenanceTokenScope = (req) => (
    req.testSession?.id ? { testSessionId: req.testSession.id } : {}
);

const formatByteLimit = (bytes) => {
    if (bytes >= MB) {
        const value = bytes / MB;
        return `${Number.isInteger(value) ? value : value.toFixed(1)}MB`;
    }
    if (bytes >= KB) {
        const value = bytes / KB;
        return `${Number.isInteger(value) ? value : value.toFixed(1)}KB`;
    }
    return `${bytes}B`;
};

const measureSerializedSize = (value) => {
    try {
        return Buffer.byteLength(JSON.stringify(value ?? null), 'utf8');
    } catch (_) {
        return Infinity;
    }
};

const matchesDomainKind = (value, kind) => {
    if (kind === 'array') return Array.isArray(value);
    if (kind === 'object') return isPlainObject(value);
    return false;
};

const normalizeStoredDataDomains = (store, payload) => {
    const safe = isPlainObject(payload) ? { ...payload } : {};
    const removableKeys = new Set();

    if (Object.prototype.hasOwnProperty.call(safe, 'attendance_records')) {
        if (!Object.prototype.hasOwnProperty.call(safe, 'attendanceRecords')) {
            safe.attendanceRecords = stripDerivedAttendanceRecords(safe.attendance_records);
            store.upsertDataKey('attendanceRecords', JSON.stringify(safe.attendanceRecords));
        }
        delete safe.attendance_records;
        removableKeys.add('attendance_records');
    }

    Object.keys(safe).forEach((key) => {
        if (ALLOWED_DATA_KEYS.has(key)) return;
        delete safe[key];
        removableKeys.add(key);
    });

    if (removableKeys.size > 0) {
        store.deleteDataKeys([...removableKeys]);
    }

    return safe;
};

const normalizeIncomingDataPayload = (payload) => {
    if (!isPlainObject(payload)) {
        return { data: payload, error: null };
    }

    const normalized = {};
    const unsupportedKeys = [];
    const conflictingAliases = [];

    Object.entries(payload).forEach(([rawKey, rawValue]) => {
        const key = LEGACY_DATA_KEY_ALIASES[rawKey] || rawKey;
        if (!ALLOWED_DATA_KEYS.has(key)) {
            unsupportedKeys.push(rawKey);
            return;
        }
        if (Object.prototype.hasOwnProperty.call(normalized, key)) {
            if (stringifyComparable(normalized[key]) !== stringifyComparable(rawValue)) {
                conflictingAliases.push(key);
            }
            return;
        }
        normalized[key] = rawValue;
    });

    if (unsupportedKeys.length > 0) {
        return {
            data: null,
            error: {
                status: 400,
                code: 'UNSUPPORTED_DATA_DOMAIN',
                message: `包含不支持的数据域: ${unsupportedKeys.join(', ')}`
            }
        };
    }

    if (conflictingAliases.length > 0) {
        return {
            data: null,
            error: {
                status: 400,
                code: 'CONFLICTING_DATA_DOMAIN',
                message: `检测到重复且冲突的数据域别名: ${conflictingAliases.join(', ')}`
            }
        };
    }

    return { data: normalized, error: null };
};

const validateDataPayload = (payload) => {
    if (!isPlainObject(payload)) {
        return {
            data: payload,
            error: { status: 400, code: 'INVALID_DATA_PAYLOAD', message: '保存数据格式无效' }
        };
    }

    const normalized = {};
    let totalBytes = 0;

    for (const [key, rawValue] of Object.entries(payload)) {
        const rule = DATA_DOMAIN_RULES[key];
        if (!rule) {
            return {
                data: null,
                error: { status: 400, code: 'UNSUPPORTED_DATA_DOMAIN', message: `不支持的数据域: ${key}` }
            };
        }

        let value = rawValue;
        if (key === 'config') {
            value = stripLegacyAdminPasswordFromConfig(value);
        }
        if (key === 'attendanceRecords') {
            value = stripDerivedAttendanceRecords(value);
        }

        if (!matchesDomainKind(value, rule.kind)) {
            return {
                data: null,
                error: { status: 400, code: 'INVALID_DATA_DOMAIN', message: `${key} 数据格式无效` }
            };
        }

        const sizeBytes = measureSerializedSize(value);
        if (!Number.isFinite(sizeBytes)) {
            return {
                data: null,
                error: { status: 400, code: 'INVALID_DATA_DOMAIN', message: `${key} 数据无法序列化` }
            };
        }
        if (sizeBytes > rule.maxBytes) {
            return {
                data: null,
                error: {
                    status: 413,
                    code: 'DATA_DOMAIN_TOO_LARGE',
                    message: `${key} 数据过大，超过 ${formatByteLimit(rule.maxBytes)}`
                }
            };
        }

        normalized[key] = value;
        totalBytes += sizeBytes;
    }

    if (totalBytes > MAX_DATA_PAYLOAD_BYTES) {
        return {
            data: null,
            error: {
                status: 413,
                code: 'DATA_PAYLOAD_TOO_LARGE',
                message: `保存数据总量过大，超过 ${formatByteLimit(MAX_DATA_PAYLOAD_BYTES)}`
            }
        };
    }

    return { data: normalized, error: null };
};

const sanitizePayloadConfig = (payload) => {
    if (!isPlainObject(payload)) return payload;
    if (!Object.prototype.hasOwnProperty.call(payload, 'config')) return payload;
    return {
        ...payload,
        config: stripLegacyAdminPasswordFromConfig(payload.config)
    };
};

// stringifyComparable imported from ./kernel/v2-store (canonical key-order-insensitive comparison)

const getComparableConfigForMaintenance = (config) => {
    const safe = stripLegacyAdminPasswordFromConfig(isPlainObject(config) ? config : {});
    const comparable = { ...safe };
    delete comparable.lastWageDate;
    delete comparable.scheduleNotes;
    return comparable;
};

const getComparableStudentRoster = (students) => {
    return (Array.isArray(students) ? students : []).map(student => ({
        id: String(student?.id ?? ''),
        name: String(student?.name ?? ''),
        gender: String(student?.gender ?? ''),
        group: String(student?.group ?? ''),
        role: String(student?.role ?? ''),
        dorm: String(student?.dorm ?? '')
    }));
};

const getComparableTaskMeta = (task) => ({
    id: String(task?.id ?? ''),
    title: String(task?.title ?? ''),
    desc: String(task?.desc ?? ''),
    points: Number(task?.points) || 0,
    startTime: String(task?.startTime ?? ''),
    endTime: String(task?.endTime ?? '')
});

const getComparableTaskClaims = (task) => {
    return (Array.isArray(task?.claimedBy) ? task.claimedBy : []).map(claimedId => String(claimedId));
};

const getComparableTreasureMeta = (item) => ({
    id: String(item?.id ?? ''),
    name: String(item?.name ?? ''),
    rarity: String(item?.rarity ?? ''),
    price: Number(item?.price) || 0,
    desc: String(item?.desc ?? ''),
    ladderPrices: (Array.isArray(item?.ladderPrices) ? item.ladderPrices : []).map(price => Number(price) || 0),
    dailyLimit: Number(item?.dailyLimit) || 0
});

const getTreasureStock = (item) => Number(item?.stock) || 0;

const hasNonDecreasingNestedCounts = (existingValue, incomingValue) => {
    const existing = isPlainObject(existingValue) ? existingValue : {};
    const incoming = isPlainObject(incomingValue) ? incomingValue : {};

    return Object.entries(existing).every(([outerKey, existingInner]) => {
        if (!isPlainObject(existingInner)) return true;
        const incomingInner = isPlainObject(incoming[outerKey]) ? incoming[outerKey] : null;
        if (!incomingInner) return false;
        return Object.entries(existingInner).every(([innerKey, existingCount]) => {
            const incomingCount = Number(incomingInner[innerKey]);
            return Number.isFinite(incomingCount) && incomingCount >= Number(existingCount || 0);
        });
    });
};

const getTreasureLogAppendAction = (existingLogs, incomingLogs) => {
    const existing = Array.isArray(existingLogs) ? existingLogs : [];
    const incoming = Array.isArray(incomingLogs) ? incomingLogs : [];
    if (incoming.length < existing.length) return null;
    const added = incoming.length - existing.length;
    if (added > 1) return null;
    if (stringifyComparable(incoming.slice(added)) !== stringifyComparable(existing)) return null;
    if (added === 0) return '';
    const nextAction = String(incoming[0]?.action ?? '');
    return PUBLIC_TREASURE_LOG_ACTIONS.has(nextAction) ? nextAction : null;
};

const hasConfigMaintenanceMutation = (store, payload) => {
    if (!Object.prototype.hasOwnProperty.call(payload, 'config')) return false;
    const incomingValue = getComparableConfigForMaintenance(payload.config);
    const existingValue = getComparableConfigForMaintenance(readStoredJson(store, 'config'));
    return stringifyComparable(existingValue) !== stringifyComparable(incomingValue);
};

const hasStudentRosterMaintenanceMutation = (store, payload) => {
    if (!Object.prototype.hasOwnProperty.call(payload, 'students')) return false;
    const incomingValue = getComparableStudentRoster(payload.students);
    const existingValue = getComparableStudentRoster(readStoredJson(store, 'students'));
    return stringifyComparable(existingValue) !== stringifyComparable(incomingValue);
};

const hasDirectMaintenanceKeyMutation = (store, payload) => {
    return DIRECT_MAINTENANCE_KEYS.some((key) => {
        if (!Object.prototype.hasOwnProperty.call(payload, key)) return false;
        return stringifyComparable(readStoredJson(store, key)) !== stringifyComparable(payload[key]);
    });
};

const hasHistoryMaintenanceMutation = (store, payload) => {
    if (!Object.prototype.hasOwnProperty.call(payload, 'history')) return false;
    const existingHistory = Array.isArray(readStoredJson(store, 'history')) ? readStoredJson(store, 'history') : [];
    const incomingHistory = Array.isArray(payload.history) ? payload.history : [];
    if (incomingHistory.length < existingHistory.length) return true;
    const prependedCount = incomingHistory.length - existingHistory.length;
    // 分值校正记录参与旧考勤快照的覆盖判断，追加它也必须有维护权限。
    if (incomingHistory.slice(0, prependedCount).some(item => item?.type === 'points-set')) return true;
    return stringifyComparable(incomingHistory.slice(prependedCount)) !== stringifyComparable(existingHistory);
};

const hasTaskMaintenanceMutation = (store, payload) => {
    if (!Object.prototype.hasOwnProperty.call(payload, 'tasks')) return false;
    const existingTasks = Array.isArray(readStoredJson(store, 'tasks')) ? readStoredJson(store, 'tasks') : [];
    const incomingTasks = Array.isArray(payload.tasks) ? payload.tasks : [];
    if (existingTasks.length !== incomingTasks.length) return true;

    for (let i = 0; i < existingTasks.length; i += 1) {
        const existingTask = existingTasks[i];
        const incomingTask = incomingTasks[i];
        if (stringifyComparable(getComparableTaskMeta(existingTask)) !== stringifyComparable(getComparableTaskMeta(incomingTask))) {
            return true;
        }

        const existingClaims = getComparableTaskClaims(existingTask);
        const incomingClaims = getComparableTaskClaims(incomingTask);
        if (stringifyComparable(existingClaims) === stringifyComparable(incomingClaims)) continue;
        if (existingClaims.length === 0 && incomingClaims.length === 1) continue;
        return true;
    }

    return false;
};

const hasTreasureMaintenanceMutation = (store, payload) => {
    const relevantKeys = ['treasures', 'storage', 'logs', 'redemptionHistory', 'dailyRedemptionCounts', 'dailyUsageCounts'];
    if (!relevantKeys.some((key) => Object.prototype.hasOwnProperty.call(payload, key))) return false;

    const existingTreasures = Array.isArray(readStoredJson(store, 'treasures')) ? readStoredJson(store, 'treasures') : [];
    const incomingTreasures = Array.isArray(payload.treasures) ? payload.treasures : existingTreasures;
    const existingStorage = isPlainObject(readStoredJson(store, 'storage')) ? readStoredJson(store, 'storage') : {};
    const incomingStorage = isPlainObject(payload.storage) ? payload.storage : existingStorage;
    const existingLogs = Array.isArray(readStoredJson(store, 'logs')) ? readStoredJson(store, 'logs') : [];
    const incomingLogs = Array.isArray(payload.logs) ? payload.logs : existingLogs;
    const existingRedemptionHistory = isPlainObject(readStoredJson(store, 'redemptionHistory')) ? readStoredJson(store, 'redemptionHistory') : {};
    const incomingRedemptionHistory = isPlainObject(payload.redemptionHistory) ? payload.redemptionHistory : existingRedemptionHistory;
    const existingDailyRedemptionCounts = isPlainObject(readStoredJson(store, 'dailyRedemptionCounts')) ? readStoredJson(store, 'dailyRedemptionCounts') : {};
    const incomingDailyRedemptionCounts = isPlainObject(payload.dailyRedemptionCounts) ? payload.dailyRedemptionCounts : existingDailyRedemptionCounts;
    const existingDailyUsageCounts = isPlainObject(readStoredJson(store, 'dailyUsageCounts')) ? readStoredJson(store, 'dailyUsageCounts') : {};
    const incomingDailyUsageCounts = isPlainObject(payload.dailyUsageCounts) ? payload.dailyUsageCounts : existingDailyUsageCounts;

    const treasuresChanged = stringifyComparable(existingTreasures) !== stringifyComparable(incomingTreasures);
    const storageChanged = stringifyComparable(existingStorage) !== stringifyComparable(incomingStorage);
    const logsChanged = stringifyComparable(existingLogs) !== stringifyComparable(incomingLogs);
    const redemptionChanged = stringifyComparable(existingRedemptionHistory) !== stringifyComparable(incomingRedemptionHistory);
    const dailyRedemptionChanged = stringifyComparable(existingDailyRedemptionCounts) !== stringifyComparable(incomingDailyRedemptionCounts);
    const dailyUsageChanged = stringifyComparable(existingDailyUsageCounts) !== stringifyComparable(incomingDailyUsageCounts);

    if (!treasuresChanged && !storageChanged && !logsChanged && !redemptionChanged && !dailyRedemptionChanged && !dailyUsageChanged) {
        return false;
    }

    if (existingTreasures.length !== incomingTreasures.length) return true;

    let hasStockDecrease = false;
    for (let i = 0; i < existingTreasures.length; i += 1) {
        const existingItem = existingTreasures[i];
        const incomingItem = incomingTreasures[i];
        if (stringifyComparable(getComparableTreasureMeta(existingItem)) !== stringifyComparable(getComparableTreasureMeta(incomingItem))) {
            return true;
        }
        const existingStock = getTreasureStock(existingItem);
        const incomingStock = getTreasureStock(incomingItem);
        if (incomingStock > existingStock) return true;
        if (incomingStock < existingStock) hasStockDecrease = true;
    }

    if (!hasNonDecreasingNestedCounts(existingRedemptionHistory, incomingRedemptionHistory)) return true;
    if (!hasNonDecreasingNestedCounts(existingDailyRedemptionCounts, incomingDailyRedemptionCounts)) return true;
    if (!hasNonDecreasingNestedCounts(existingDailyUsageCounts, incomingDailyUsageCounts)) return true;

    const logAppendAction = getTreasureLogAppendAction(existingLogs, incomingLogs);
    if (logAppendAction === null) return true;

    if (!storageChanged) {
        return hasStockDecrease || redemptionChanged || dailyRedemptionChanged || dailyUsageChanged || Boolean(logAppendAction);
    }

    if (!logAppendAction) return true;

    if (logAppendAction === '使用') {
        return hasStockDecrease || redemptionChanged || dailyRedemptionChanged || !dailyUsageChanged;
    }
    if (logAppendAction === '兑换') {
        return !hasStockDecrease || !redemptionChanged || dailyUsageChanged;
    }
    if (logAppendAction === '祈愿') {
        return !hasStockDecrease || redemptionChanged || dailyUsageChanged;
    }
    if (logAppendAction === '清算') {
        return false;
    }

    return true;
};

const hasMaintenanceProtectedMutation = (store, payload) => {
    return hasConfigMaintenanceMutation(store, payload)
        || hasStudentRosterMaintenanceMutation(store, payload)
        || hasDirectMaintenanceKeyMutation(store, payload)
        || hasHistoryMaintenanceMutation(store, payload)
        || hasTaskMaintenanceMutation(store, payload)
        || hasTreasureMaintenanceMutation(store, payload);
};

const buildMaintenanceResponse = (store) => ({
    success: true,
    configured: Boolean(getMaintenanceCredential(store))
});
const authMiddleware = createAuthMiddleware({
    findUserById(userId) {
        return selectAccessAuthUserById.get(Number(userId));
    }
});

cleanupExpiredTestSessions();
const testSessionCleanupTimer = setInterval(cleanupExpiredTestSessions, TEST_SESSION_CLEANUP_INTERVAL_MS);
if (typeof testSessionCleanupTimer.unref === 'function') {
    testSessionCleanupTimer.unref();
}

app.use(cors());
app.use(helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false
}));
app.use((req, res, next) => {
    res.setHeader('Content-Security-Policy', CSP_POLICY);
    next();
});
if (CONFIGURED_BASE_PATH) {
    app.use((req, res, next) => {
        const rawUrl = req.url || '/';
        const qIdx = rawUrl.indexOf('?');
        const pathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
        const search = qIdx >= 0 ? rawUrl.slice(qIdx) : '';
        if (pathname === CONFIGURED_BASE_PATH) {
            return res.redirect(302, `${CONFIGURED_BASE_PATH}/${search}`);
        }
        if (pathname.startsWith(`${CONFIGURED_BASE_PATH}/`)) {
            req.url = `${pathname.slice(CONFIGURED_BASE_PATH.length) || '/'}${search}`;
        }
        return next();
    });
}
app.use(express.json({ limit: REQUEST_BODY_LIMIT }));
app.use(express.urlencoded({ extended: true, limit: REQUEST_BODY_LIMIT }));

app.get('/api/health', (req, res) => {
    const report = buildHealthReport({
        db,
        dbPath,
        startedAtMs
    });
    res.status(report.statusCode).json(report.body);
});

app.post(
    CSP_REPORT_URI,
    express.json({ type: ['application/csp-report', 'application/reports+json', 'application/json'] }),
    (req, res) => {
        const rawReports = Array.isArray(req.body) ? req.body : [req.body];
        rawReports
            .filter(Boolean)
            .slice(0, 5)
            .forEach((entry) => {
                const report = entry['csp-report'] || entry.body || entry;
                console.warn('[CSP-REPORT]', JSON.stringify({
                    documentUri: report['document-uri'] || report.documentURL || report.documentUri || '',
                    violatedDirective: report['violated-directive'] || report.violatedDirective || '',
                    effectiveDirective: report['effective-directive'] || report.effectiveDirective || '',
                    blockedUri: report['blocked-uri'] || report.blockedURL || report.blockedUri || '',
                    sourceFile: report['source-file'] || report.sourceFile || '',
                    lineNumber: report['line-number'] || report.lineNumber || ''
                }));
            });
        res.status(204).end();
    }
);

const sendNoStoreHtml = (fileName) => (req, res) => {
    const html = fs.readFileSync(path.join(__dirname, 'public', fileName), 'utf8');
    const rendered = renderHtmlWithBasePath(html, getRequestBasePath(req));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(rendered);
};

const hasValidAccessSession = (req, cookies) => {
    const bearer = typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')
        ? req.headers.authorization.slice(7).trim()
        : '';
    const token = bearer || cookies[ACCESS_TOKEN_COOKIE_NAME];
    if (!token) return false;
    const decoded = verifyToken(token);
    if (!decoded) return false;
    return Boolean(selectAccessAuthUserById.get(Number(decoded.id)));
};

const hasValidActiveStudentSession = (cookies) => {
    const rawStudentToken = typeof cookies[STUDENT_TOKEN_COOKIE_NAME] === 'string'
        ? cookies[STUDENT_TOKEN_COOKIE_NAME].trim()
        : '';
    if (!rawStudentToken) return false;
    const row = db.prepare(`
        SELECT ss.session_mode, ss.last_seen_at_ms, ss.expires_at_ms, ss.revoked_at_ms, ce.status AS enrollment_status, c.tablet_session_mode
        FROM student_sessions ss
        INNER JOIN class_enrollments ce ON ce.id = ss.enrollment_id
        INNER JOIN classes c ON c.id = ss.class_id
        WHERE ss.token_hash = ?
        LIMIT 1
    `).get(hashToken(rawStudentToken));
    if (!row || row.revoked_at_ms != null || row.enrollment_status !== 'active') return false;
    const nowMs = Date.now();
    if (nowMs > Number(row.expires_at_ms || 0)) return false;
    const effectiveMode = row.tablet_session_mode === 'shared_5m' || row.session_mode === 'shared_5m'
        ? 'shared_5m'
        : 'personal';
    if (effectiveMode === 'shared_5m' && (nowMs - Number(row.last_seen_at_ms || 0)) > STUDENT_SHARED_IDLE_MS) {
        return false;
    }
    return true;
};

app.get('/', (req, res) => {
    if (!req.headers['x-test-session'] && !req.query?.testSession) {
        const cookies = parseCookies(req.headers.cookie);
        if (!hasValidAccessSession(req, cookies) && hasValidActiveStudentSession(cookies)) {
            return res.redirect(302, withBasePath(req, '/student'));
        }
    }
    return sendNoStoreHtml('index.html')(req, res);
});
app.get('/index.html', sendNoStoreHtml('index.html'));
app.get('/login.html', sendNoStoreHtml('login.html'));
app.get('/admin.html', sendNoStoreHtml('admin.html'));

registerStage1HtmlRoutes({ app, publicDir: path.join(__dirname, 'public') });

app.use(express.static(path.join(__dirname, 'public'), {
    setHeaders: (res, filePath) => {
        if (/\.(?:html|js|css)$/i.test(filePath)) {
            res.setHeader('Cache-Control', 'no-store');
        }
    }
}));

// ==================== 认证 API ====================

const getServerRuntimeInfo = () => {
    const capabilities = authAdapter.getCapabilities();
    const mode = capabilities.mode === 'school' ? 'school' : 'personal';
    return {
        version: APP_VERSION,
        schemaVersion: SCHEMA_VERSION,
        deploymentMode: mode,
        deploymentLabel: mode === 'school' ? '校园模式' : '个人模式'
    };
};

app.get('/api/auth/providers', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({
        success: true,
        ...authAdapter.getCapabilities(),
        runtime: getServerRuntimeInfo()
    });
});

// 注册
app.post('/api/auth/register', (req, res) => {
    try {
        const result = authAdapter.registerPasswordUser({
            username: req.body?.username,
            password: req.body?.password,
            email: req.body?.email
        });
        if (!result.ok) {
            return res.status(result.status).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }
        sendAuthSuccess(req, res, result.user, result.token);
    } catch (err) {
        console.error('注册失败:', err);
        res.status(500).json({ error: '注册失败，请重试' });
    }
});

// 登录
app.post('/api/auth/login', (req, res) => {
    const result = authAdapter.authenticatePassword({
        username: req.body?.username,
        password: req.body?.password
    });
    if (!result.ok) {
        return res.status(result.status).json({ error: result.error });
    }
    sendAuthSuccess(req, res, result.user, result.token);
});

// 修改密码
app.post('/api/auth/change-password', (req, res) => {
    try {
        const result = authAdapter.changePassword({
            username: req.body?.username,
            currentPassword: req.body?.currentPassword,
            newPassword: req.body?.newPassword
        });
        if (!result.ok) {
            return res.status(result.status).json({ error: result.error });
        }
        res.json({ success: true, message: result.message });
    } catch (err) {
        console.error('修改密码失败:', err);
        res.status(500).json({ error: '修改密码失败，请重试' });
    }
});

// 验证token
app.get('/api/auth/verify', authMiddleware, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ 
        success: true,
        user: { id: req.user.id, username: req.user.username, email: req.user.email, role: req.user.role },
        authSource: req.authSource || 'local',
        runtime: getServerRuntimeInfo()
    });
});

// 登出
app.post('/api/auth/logout', (req, res) => {
    clearAccessAuthCookie(req, res);
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, message: '登出成功' });
});

// ==================== 测试模式 API ====================

app.post('/api/test-sessions', authMiddleware, userMiddleware, (req, res) => {
    const requestedSimTimeMs = Number(req.body?.simTimeMs);
    const requestedTimeSpeed = Number(req.body?.timeSpeed);
    const simTimeMs = Number.isFinite(requestedSimTimeMs) ? requestedSimTimeMs : Date.now();
    const timeSpeed = requestedTimeSpeed > 0 ? requestedTimeSpeed : 1;
    const sessionId = createTestSessionId();
    const expiresAtMs = Date.now() + TEST_SESSION_TTL_MS;

    try {
        cleanupExpiredTestSessions();
        db.transaction(() => {
            disconnectUserTestSessionsSse(req.user.id);
            testSandboxManager.destroyUserSandboxes(req.user.id);
            insertTestSession.run(
                sessionId,
                req.user.id,
                simTimeMs,
                timeSpeed,
                toSqlDateTime(expiresAtMs)
            );
            testSandboxManager.createSessionSandbox({
                sessionId,
                userId: req.user.id
            });
        })();

        res.json({
            success: true,
            sessionId,
            simTimeMs,
            timeSpeed,
            expiresAt: expiresAtMs
        });
    } catch (err) {
        console.error('创建测试会话失败:', err);
        res.status(500).json({ error: '创建测试会话失败' });
    }
});

app.get('/api/test-sessions/:id', authMiddleware, userMiddleware, (req, res) => {
    cleanupExpiredTestSessions();
    const session = getOwnedTestSession(req.params.id, req.user.id);
    if (!session || session.status !== 'active') {
        return res.status(404).json({
            error: '测试会话不存在或已失效',
            code: 'TEST_SESSION_INVALID'
        });
    }

    res.json({
        success: true,
        sessionId: session.id,
        simTimeMs: session.simTimeMs,
        timeSpeed: session.timeSpeed,
        expiresAt: session.expiresAt
    });
});

app.patch('/api/test-sessions/:id', authMiddleware, userMiddleware, (req, res) => {
    cleanupExpiredTestSessions();
    const session = getOwnedTestSession(req.params.id, req.user.id);
    if (!session || session.status !== 'active') {
        return res.status(404).json({
            error: '测试会话不存在或已失效',
            code: 'TEST_SESSION_INVALID'
        });
    }

    const hasSimTime = Object.prototype.hasOwnProperty.call(req.body || {}, 'simTimeMs');
    const hasTimeSpeed = Object.prototype.hasOwnProperty.call(req.body || {}, 'timeSpeed');
    const nextSimTimeMs = hasSimTime ? Number(req.body?.simTimeMs) : session.simTimeMs;
    const nextTimeSpeed = hasTimeSpeed ? Number(req.body?.timeSpeed) : session.timeSpeed;

    if (hasSimTime && !Number.isFinite(nextSimTimeMs)) {
        return res.status(400).json({ error: '模拟时间无效' });
    }
    if (hasTimeSpeed && !(nextTimeSpeed > 0)) {
        return res.status(400).json({ error: '时间流速无效' });
    }

    const expiresAtMs = Date.now() + TEST_SESSION_TTL_MS;

    try {
        updateTestSessionState.run(
            nextSimTimeMs,
            nextTimeSpeed,
            toSqlDateTime(expiresAtMs),
            session.id,
            req.user.id
        );
        res.json({
            success: true,
            sessionId: session.id,
            simTimeMs: nextSimTimeMs,
            timeSpeed: nextTimeSpeed,
            expiresAt: expiresAtMs
        });
    } catch (err) {
        console.error('更新测试会话失败:', err);
        res.status(500).json({ error: '更新测试会话失败' });
    }
});

app.delete('/api/test-sessions/:id', authMiddleware, userMiddleware, (req, res) => {
    try {
        const targetSessionId = String(req.params.id);
        const ownedSession = getOwnedTestSession(targetSessionId, req.user.id);
        const result = deleteTestSessionByIdAndUser.run(targetSessionId, Number(req.user.id));
        if (ownedSession || result.changes > 0) {
            sseHub.disconnectTestSession(targetSessionId);
            onSandboxDestroyed?.(targetSessionId);
            onSandboxDeletedCookies?.(req, res, targetSessionId);
            testSandboxManager.destroySessionSandbox(targetSessionId);
        }
        res.json({
            success: true,
            deleted: result.changes > 0
        });
    } catch (err) {
        console.error('删除测试会话失败:', err);
        res.status(500).json({ error: '删除测试会话失败' });
    }
});

// ==================== 维护权限 API ====================

const validateMaintenancePassword = (password) => {
    if (!password) return '维护密码不能为空';
    if (password.length < 6) return '维护密码长度至少 6 个字符';
    return null;
};

app.get('/api/maintenance/status', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
    const store = getRequestDataStore(req);
    const session = getMaintenanceSession(req);
    res.json({
        ...buildMaintenanceResponse(store),
        unlocked: Boolean(session),
        expiresAt: session?.exp ? Number(session.exp) * 1000 : null
    });
});

app.post('/api/maintenance/setup', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
    const store = getRequestDataStore(req);
    const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
    const validationError = validateMaintenancePassword(password);
    if (validationError) {
        return res.status(400).json({ error: validationError });
    }

    if (getMaintenanceCredential(store)) {
        return res.status(400).json({ error: '维护密码已存在，请使用修改功能' });
    }

    try {
        store.insertMaintenanceCredential(hashPassword(password), 0);
        const token = generateMaintenanceToken(req.user.id, getMaintenanceTokenScope(req));
        res.json({
            success: true,
            token,
            expiresAt: Date.now() + MAINTENANCE_TOKEN_TTL_MS
        });
    } catch (err) {
        console.error('初始化维护密码失败:', err);
        res.status(500).json({ error: '初始化维护密码失败' });
    }
});

app.post('/api/maintenance/unlock', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
    const store = getRequestDataStore(req);
    const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
    const credential = getMaintenanceCredential(store);

    if (!credential) {
        return res.status(400).json({ error: '维护密码尚未初始化', code: 'MAINTENANCE_NOT_CONFIGURED' });
    }
    if (!password) {
        return res.status(400).json({ error: '请输入维护密码' });
    }
    if (!verifyPassword(password, credential.password_hash)) {
        return res.status(401).json({ error: '维护密码错误' });
    }

    const token = generateMaintenanceToken(req.user.id, getMaintenanceTokenScope(req));
    res.json({
        success: true,
        token,
        expiresAt: Date.now() + MAINTENANCE_TOKEN_TTL_MS
    });
});

app.post('/api/maintenance/change', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
    const store = getRequestDataStore(req);
    const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword.trim() : '';
    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword.trim() : '';
    const credential = getMaintenanceCredential(store);

    if (!credential) {
        return res.status(400).json({ error: '维护密码尚未初始化', code: 'MAINTENANCE_NOT_CONFIGURED' });
    }

    const validationError = validateMaintenancePassword(newPassword);
    if (validationError) {
        return res.status(400).json({ error: validationError });
    }
    if (!verifyPassword(currentPassword, credential.password_hash)) {
        return res.status(401).json({ error: '当前维护密码错误' });
    }

    try {
        store.updateMaintenanceCredential(hashPassword(newPassword));
        const token = generateMaintenanceToken(req.user.id, getMaintenanceTokenScope(req));
        res.json({
            success: true,
            token,
            expiresAt: Date.now() + MAINTENANCE_TOKEN_TTL_MS
        });
    } catch (err) {
        console.error('修改维护密码失败:', err);
        res.status(500).json({ error: '修改维护密码失败' });
    }
});

app.get('/api/attendance', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
    const store = getRequestDataStore(req);
    try {
        const now = getRequestNow(req);
        const students = getStoredStudents(store);
        const config = getStoredConfig(store);
        const attendanceRecords = getStoredAttendanceRecords(store);
        const meta = readStoredJson(store, '__meta') || {};
        res.json(buildAttendanceApiPayload({
            config,
            sourceStudents: students,
            attendanceRecords,
            updatedAt: Number(meta?.updatedAt) || null,
            now
        }));
    } catch (err) {
        console.error('读取考勤数据失败:', err);
        res.status(500).json({ error: '读取考勤数据失败' });
    }
});

const performStudentCheckIn = ({ store, studentName, now, operatorContext = null }) => {
    const cleanName = typeof studentName === 'string' ? studentName.trim() : '';
    if (!cleanName) {
        return { ok: false, status: 400, code: 'STUDENT_NAME_REQUIRED', error: '学生姓名不能为空' };
    }

    const nowTs = now.getTime();
    const students = getStoredStudents(store);
    const history = getStoredHistory(store);
    const logs = getStoredLogs(store);
    const config = getStoredConfig(store);
    const student = findStudentByName(students, cleanName);
    if (!student) {
        return { ok: false, status: 404, code: 'STUDENT_NOT_FOUND', error: '未找到该学生' };
    }

    const currentSession = getCurrentAttendanceSession(config, now);
    if (!currentSession) {
        return { ok: false, status: 400, code: 'ATTENDANCE_SESSION_CLOSED', error: '当前不在打卡时段' };
    }

    const attendanceRecords = getStoredAttendanceRecords(store);
    const dateKey = getDateKey(now);
    if (attendanceRecords?.[dateKey]?.[cleanName]?.[currentSession.id]) {
        return { ok: false, status: 409, code: 'ATTENDANCE_EXISTS', error: '已打卡' };
    }

    const nextAttendanceRecords = cloneAttendanceRecords(attendanceRecords);
    const record = {
        status: currentSession.isLateNow ? 'late' : 'ok',
        checkTime: formatAttendanceTime(now),
        timestamp: nowTs
    };
    setAttendanceRecord(nextAttendanceRecords, dateKey, cleanName, currentSession.id, record);

    let nextStudents = students;
    let nextHistory = history;
    let pointsChanged = false;
    let pointsDelta = 0;
    const penaltyRules = getAttendancePenaltyRules(config);
    const usedMorningLateCard = currentSession.id === 'morning'
        ? usedMorningLateCardYesterday({ logs, studentName: cleanName, now })
        : false;

    if (!config?.frozen) {
        if (record.status === 'late' && !usedMorningLateCard) {
            const penaltyResult = applyPointChange({
                students: nextStudents,
                history: nextHistory,
                studentId: student.id,
                val: penaltyRules.late,
                reason: `考勤迟到: ${currentSession.name}`,
                type: 'penalty',
                scene: '班级',
                category: '出勤',
                nowTs
            });
            nextStudents = penaltyResult.students;
            nextHistory = penaltyResult.history;
            pointsChanged = penaltyResult.changed === true;
            pointsDelta = Number(penaltyRules.late) || 0;
        } else if (record.status === 'ok' && Number(penaltyRules.punctual) !== 0) {
            const bonusResult = applyPointChange({
                students: nextStudents,
                history: nextHistory,
                studentId: student.id,
                val: penaltyRules.punctual,
                reason: `考勤准点: ${currentSession.name}`,
                type: Number(penaltyRules.punctual) > 0 ? 'bonus' : 'penalty',
                scene: '班级',
                category: '出勤',
                nowTs
            });
            nextStudents = bonusResult.students;
            nextHistory = bonusResult.history;
            pointsChanged = bonusResult.changed === true;
            pointsDelta = Number(penaltyRules.punctual) || 0;
        }
    }

    const nextMeta = persistAttendanceMutation({
        store,
        attendanceRecords: nextAttendanceRecords,
        students: pointsChanged ? nextStudents : undefined,
        history: pointsChanged ? nextHistory : undefined,
        now,
        operatorContext
    });

    store.emitAttendanceRecorded({
        studentId: student.id,
        studentName: cleanName,
        status: record.status,
        slot: currentSession.id,
        timestamp: nowTs,
        sourcePluginId: 'official.attendance'
    });

    return {
        ok: true,
        config,
        nextStudents,
        nextHistory,
        pointsChanged,
        nextAttendanceRecords,
        nextMeta,
        checkIn: {
            studentName: cleanName,
            sessionId: currentSession.id,
            sessionName: currentSession.name,
            status: record.status,
            record,
            usedMorningLateCard,
            pointsDelta,
            newBalance: Number(nextStudents.find(item => String(item.id) === String(student.id))?.balance) || 0,
            recordedAt: nowTs
        }
    };
};

const recordOfficerAttendance = ({ store, sessionId = null, items = [], now, operatorContext = null }) => {
    const rawItems = Array.isArray(items) ? items : [];
    if (rawItems.length === 0) {
        return { ok: false, status: 400, code: 'INVALID_ITEMS', error: '请提供点名记录' };
    }

    const nowTs = now.getTime();
    let students = getStoredStudents(store);
    let history = getStoredHistory(store);
    const logs = getStoredLogs(store);
    const config = getStoredConfig(store);
    const rulesToday = getRulesForDate(config, now);
    let targetSession = sessionId
        ? (rulesToday.find((r) => r.id === String(sessionId)) || getAttendanceConfig(config).schedule.find((r) => r.id === String(sessionId)))
        : getCurrentAttendanceSession(config, now);

    if (!targetSession) {
        return { ok: false, status: 400, code: 'ATTENDANCE_SESSION_CLOSED', error: '当前不在考勤时段，请指定考勤时段' };
    }

    const dateKey = getDateKey(now);
    const attendanceRecords = getStoredAttendanceRecords(store);
    const nextAttendanceRecords = cloneAttendanceRecords(attendanceRecords);
    const penaltyRules = getAttendancePenaltyRules(config);
    let pointsChanged = false;
    const recorded = [];
    const skippedConflicts = [];

    const revertedHistoryIds = new Set(
        (Array.isArray(history) ? history : [])
            .filter((item) => item && (item.type === 'undo' || String(item.id || '').startsWith('undo_')) && item.revertedId != null)
            .map((item) => String(item.revertedId))
    );
    const hasActiveLatePenaltyToday = (studentId, sessionName) => {
        const datedReason = `考勤迟到: ${dateKey} ${sessionName}`;
        const legacyReason = `考勤迟到: ${sessionName}`;
        return (Array.isArray(history) ? history : []).some((item) => {
            if (!item || item.type !== 'penalty') return false;
            if (String(item.studentId) !== String(studentId)) return false;
            if (item.reverted === true || revertedHistoryIds.has(String(item.id))) return false;
            const itemReason = String(item.reason || '');
            if (itemReason === datedReason) return true;
            if (itemReason === legacyReason) {
                const ts = Number(item.ts);
                return Number.isFinite(ts) && getDateKey(new Date(ts)) === dateKey;
            }
            return false;
        });
    };

    for (const item of rawItems) {
        const studentName = typeof item?.studentName === 'string' ? item.studentName.trim() : '';
        const status = String(item?.status || '').trim();
        if (!studentName || !['ok', 'late', 'leave'].includes(status)) {
            continue;
        }
        const student = findStudentByName(students, studentName);
        if (!student) continue;

        const prevRecord = nextAttendanceRecords?.[dateKey]?.[studentName]?.[targetSession.id];
        if (prevRecord) {
            if (prevRecord.status === status) {
                recorded.push({ studentId: student.id, studentName, status, slot: targetSession.id, unchanged: true });
                continue;
            }
            skippedConflicts.push({
                studentId: student.id,
                studentName,
                existingStatus: prevRecord.status,
                requestedStatus: status
            });
            continue;
        }

        const nextRecord = {
            status,
            checkTime: status === 'leave' ? '请假' : formatAttendanceTime(now),
            timestamp: nowTs,
            recordedBy: operatorContext?.operatorLabel || '班委点名'
        };
        setAttendanceRecord(nextAttendanceRecords, dateKey, studentName, targetSession.id, nextRecord);

        if (status === 'late' && !config?.frozen) {
            const usedCard = targetSession.id === 'morning'
                ? usedMorningLateCardYesterday({ logs, studentName, now })
                : false;
            if (!usedCard && !hasActiveLatePenaltyToday(student.id, targetSession.name)) {
                const penaltyResult = applyPointChange({
                    students,
                    history,
                    studentId: student.id,
                    val: penaltyRules.late,
                    reason: `考勤迟到: ${dateKey} ${targetSession.name}`,
                    type: 'penalty',
                    scene: '班级',
                    category: '出勤',
                    nowTs
                });
                students = penaltyResult.students;
                history = penaltyResult.history;
                pointsChanged = pointsChanged || penaltyResult.changed === true;
            }
        }

        recorded.push({ studentId: student.id, studentName, status, slot: targetSession.id, unchanged: false });
    }

    if (recorded.length === 0 && skippedConflicts.length > 0) {
        return {
            ok: false,
            status: 409,
            code: 'ATTENDANCE_ALREADY_RECORDED',
            error: '所选学生本时段已有不同考勤状态，请由班主任在考勤维护中调整',
            skippedConflicts
        };
    }

    if (recorded.length === 0) {
        return { ok: false, status: 400, code: 'NO_VALID_RECORDS', error: '未匹配到有效的学生点名项' };
    }

    const newlyRecorded = recorded.filter((rec) => !rec.unchanged);
    const nextMeta = (newlyRecorded.length > 0 || pointsChanged)
        ? persistAttendanceMutation({
            store,
            attendanceRecords: nextAttendanceRecords,
            students: pointsChanged ? students : undefined,
            history: pointsChanged ? history : undefined,
            now,
            operatorContext
        })
        : (readStoredJson(store, '__meta') || { updatedAt: nowTs });

    newlyRecorded.forEach((rec) => {
        store.emitAttendanceRecorded({
            studentId: rec.studentId,
            studentName: rec.studentName,
            status: rec.status,
            slot: rec.slot,
            timestamp: nowTs,
            sourcePluginId: 'official.attendance'
        });
    });

    return {
        ok: true,
        sessionId: targetSession.id,
        sessionName: targetSession.name,
        recordedCount: newlyRecorded.length,
        unchangedCount: recorded.length - newlyRecorded.length,
        recorded,
        skippedConflicts,
        updatedAt: nextMeta.updatedAt
    };
};

app.post(['/api/attendance/check-in', '/api/attendance/checkin'], authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
    const store = getRequestDataStore(req);
    if (!requireClassPermission(req, res, 'attendanceWrite')) return;
    const studentName = typeof req.body?.studentName === 'string' ? req.body.studentName.trim() : '';
    if (!studentName) {
        return res.status(400).json({ error: '学生姓名不能为空' });
    }

    try {
        const now = getRequestNow(req);
        const result = performStudentCheckIn({
            store,
            studentName,
            now,
            operatorContext: {
                operatorType: 'teacher',
                operatorId: String(req.user.id),
                operatorLabel: req.classContext?.operatorLabel || req.user?.username || '班主任'
            }
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                code: result.code
            });
        }

        res.json(buildAttendanceApiPayload({
            config: result.config,
            sourceStudents: result.nextStudents,
            attendanceRecords: result.nextAttendanceRecords,
            students: result.pointsChanged ? result.nextStudents : undefined,
            history: result.pointsChanged ? result.nextHistory : undefined,
            updatedAt: result.nextMeta.updatedAt,
            now,
            extra: {
                checkIn: result.checkIn
            }
        }));
    } catch (err) {
        console.error('考勤打卡失败:', err);
        res.status(500).json({ error: '考勤打卡失败' });
    }
});

app.post('/api/attendance/maintenance', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
    const store = getRequestDataStore(req);
    if (!requireClassPermission(req, res, 'attendanceWrite')) return;
    if (!hasMaintenanceAccess(req)) {
        return res.status(403).json({
            error: '当前操作需要维护密码验证',
            code: 'MAINTENANCE_AUTH_REQUIRED'
        });
    }

    const action = String(req.body?.action || '').trim();
    const items = normalizeAttendanceMaintenanceItems(req.body?.items);
    if (!action || items.length === 0) {
        return res.status(400).json({ error: '考勤维护参数无效' });
    }

    if (!['correct', 'settleAbsent'].includes(action)) {
        return res.status(400).json({ error: '不支持的考勤维护操作' });
    }

    try {
        const now = getRequestNow(req);
        const nowTs = now.getTime();
        let students = getStoredStudents(store);
        let history = getStoredHistory(store);
        const config = getStoredConfig(store);
        if (action === 'settleAbsent' && config?.frozen) {
            return res.status(400).json({
                error: '假期封存中，无法结算缺勤',
                code: 'ATTENDANCE_FROZEN'
            });
        }
        const penaltyRules = getAttendancePenaltyRules(config);
        const attendanceRecords = getStoredAttendanceRecords(store);
        const nextAttendanceRecords = cloneAttendanceRecords(attendanceRecords);
        let changed = false;
        let pointsChanged = false;
        const attendanceEvents = [];

        items.forEach((item) => {
            const currentRecords = buildAttendanceRecordsForResponse({
                config,
                students,
                attendanceRecords: nextAttendanceRecords
            }, now);
            const currentRecord = currentRecords?.[item.date]?.[item.studentName]?.[item.sessionId];
            if (!currentRecord) return;

            const student = findStudentByName(students, item.studentName);
            const sessionName = getAttendanceSessionName(config, item.date, item.sessionId);
            const lateReasonCandidates = [`考勤迟到: ${item.date} ${sessionName}`, `考勤迟到: ${sessionName}`];
            const absentReasonCandidates = [`缺勤扣分: ${item.date} ${sessionName}`];

            if (action === 'correct') {
                if (currentRecord.status === 'ok') return;
                const nextCheckTime = currentRecord.status === 'late'
                    ? `${currentRecord.checkTime} (已撤销)`
                    : '维护补卡';
                setAttendanceRecord(nextAttendanceRecords, item.date, item.studentName, item.sessionId, {
                    status: 'ok',
                    checkTime: nextCheckTime,
                    timestamp: nowTs
                });
                if (student && currentRecord.status === 'late') {
                    const undoResult = undoPointChangeByReasons({
                        students,
                        history,
                        studentId: student.id,
                        reasons: lateReasonCandidates,
                        nowTs
                    });
                    students = undoResult.students;
                    history = undoResult.history;
                    pointsChanged = undoResult.changed || pointsChanged;
                }
                if (student && currentRecord.status === 'absent') {
                    const undoResult = undoPointChangeByReasons({
                        students,
                        history,
                        studentId: student.id,
                        reasons: absentReasonCandidates,
                        nowTs
                    });
                    students = undoResult.students;
                    history = undoResult.history;
                    pointsChanged = undoResult.changed || pointsChanged;
                }
                changed = true;
                attendanceEvents.push({
                    studentId: student?.id,
                    studentName: item.studentName,
                    status: 'ok',
                    slot: item.sessionId,
                    timestamp: nowTs
                });
                return;
            }

            if (currentRecord.status !== 'absent') return;
            const existingStoredRecord = nextAttendanceRecords?.[item.date]?.[item.studentName]?.[item.sessionId];
            if (existingStoredRecord?.status === 'absent' && String(existingStoredRecord?.checkTime || '').trim() === '已扣分') {
                return;
            }

            setAttendanceRecord(nextAttendanceRecords, item.date, item.studentName, item.sessionId, {
                status: 'absent',
                checkTime: '已扣分',
                timestamp: nowTs
            });

            if (student) {
                const penaltyResult = applyPointChange({
                    students,
                    history,
                    studentId: student.id,
                    val: penaltyRules.absent,
                    reason: `缺勤扣分: ${item.date} ${sessionName}`,
                    type: 'penalty',
                    scene: '班级',
                    category: '出勤',
                    nowTs
                });
                students = penaltyResult.students;
                history = penaltyResult.history;
                pointsChanged = penaltyResult.changed || pointsChanged;
            }
            changed = true;
            attendanceEvents.push({
                studentId: student?.id,
                studentName: item.studentName,
                status: 'absent',
                slot: item.sessionId,
                timestamp: nowTs
            });
        });

        const nextMeta = changed
            ? persistAttendanceMutation({
                store,
                attendanceRecords: nextAttendanceRecords,
                students: pointsChanged ? students : undefined,
                history: pointsChanged ? history : undefined,
                now
            })
            : (readStoredJson(store, '__meta') || {});

        if (changed) {
            attendanceEvents.forEach((ev) => {
                store.emitAttendanceRecorded({
                    ...ev,
                    sourcePluginId: 'official.attendance'
                });
            });
        }

        res.json(buildAttendanceApiPayload({
            config,
            sourceStudents: students,
            attendanceRecords: nextAttendanceRecords,
            students: pointsChanged ? students : undefined,
            history: pointsChanged ? history : undefined,
            updatedAt: nextMeta?.updatedAt,
            now,
            extra: {
                action,
                changed
            }
        }));
    } catch (err) {
        console.error('考勤维护失败:', err);
        res.status(500).json({ error: '考勤维护失败' });
    }
});

// ==================== 数据 API ====================

// 获取数据
app.get('/api/data', deviceFirewallForStudentPrivacy, authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
    const store = getRequestDataStore(req);

    try {
        const data = normalizeStoredDataDomains(store, store.readAllData());
        const now = getRequestNow(req);
        const existingMeta = readStoredJson(store, '__meta') || data.__meta || {};
        const decayResult = applyPenaltyDecayLifecycle({
            students: data.students,
            history: data.history,
            config: data.config,
            now
        });
        if (decayResult.changed) {
            data.students = decayResult.students;
            data.__meta = buildNextStoredMeta(existingMeta, now);
            persistDataObject(store, {
                students: data.students,
                __meta: data.__meta
            });
        }
        const liquidationInput = {
            students: data.students,
            storage: data.storage,
            treasures: data.treasures,
            liquidatedTreasures: data.liquidatedTreasures,
            history: data.history,
            logs: data.logs,
            config: data.config,
            now
        };
        const liquidationResult = applyBankruptcyLiquidation(liquidationInput);
        if (liquidationResult.changed) {
            data.students = liquidationResult.students;
            data.storage = liquidationResult.storage;
            data.liquidatedTreasures = liquidationResult.liquidatedTreasures;
            data.history = liquidationResult.history;
            data.logs = liquidationResult.logs;
            data.__meta = buildNextStoredMeta(existingMeta, now);
            persistDataObject(store, {
                students: data.students,
                storage: data.storage,
                liquidatedTreasures: data.liquidatedTreasures,
                history: data.history,
                logs: data.logs,
                __meta: data.__meta
            });
        }
        const expirationResult = clearExpiredLiquidatedTreasures({
            liquidatedTreasures: data.liquidatedTreasures,
            logs: data.logs,
            now
        });
        if (expirationResult.changed) {
            data.liquidatedTreasures = expirationResult.liquidatedTreasures;
            data.__meta = buildNextStoredMeta(existingMeta, now);
            persistDataObject(store, {
                liquidatedTreasures: data.liquidatedTreasures,
                __meta: data.__meta
            });
        }
        data.config = stripLegacyAdminPasswordFromConfig(data.config);
        delete data.attendanceRecords;
        delete data.attendance_records;
        if (req.classContext?.role === 'collaborator' && !req.classContext?.permissions?.examsRead) {
            delete data.examArchives;
        }

        res.json(data);
    } catch (err) {
        console.error('读取数据出错:', err);
        res.status(500).json({ error: '读取数据失败' });
    }
});

// 保存数据
app.post('/api/data', deviceFirewallForStudentPrivacy, authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
    const store = getRequestDataStore(req);
    const normalizedPayload = normalizeIncomingDataPayload(req.body);
    if (normalizedPayload.error) {
        return res.status(normalizedPayload.error.status).json({
            error: normalizedPayload.error.message,
            code: normalizedPayload.error.code
        });
    }
    const validatedPayload = validateDataPayload(sanitizePayloadConfig(normalizedPayload.data));
    if (validatedPayload.error) {
        return res.status(validatedPayload.error.status).json({
            error: validatedPayload.error.message,
            code: validatedPayload.error.code
        });
    }
    const data = validatedPayload.data;

    if (!isPlainObject(data)) {
        return res.status(400).json({ error: '保存数据格式无效' });
    }
    
    try {
        normalizeStoredDataDomains(store, store.readAllData());
        const now = getRequestNow(req);
        const incomingMeta = data?.__meta && typeof data.__meta === 'object' ? data.__meta : {};
        const existingMeta = readStoredJson(store, '__meta') || {};
        const existingUpdatedAt = Number(existingMeta.updatedAt) || 0;
        const baseUpdatedAt = Number(incomingMeta.baseUpdatedAt) || 0;
        const allowServerOverwrite = incomingMeta.allowServerOverwrite === true;
        const allowEmptyExamArchives = incomingMeta.allowEmptyExamArchives === true;
        if (existingUpdatedAt > 0 && !allowServerOverwrite && baseUpdatedAt !== existingUpdatedAt) {
            return res.status(409).json({
                error: '服务器数据已被其他会话更新，请先刷新后再保存',
                code: 'DATA_CONFLICT',
                serverUpdatedAt: existingUpdatedAt
            });
        }
        if (req.classContext?.role === 'collaborator') {
            const collabCheck = validateCollaboratorDataMutation({
                store,
                data,
                permissions: req.classContext.permissions
            });
            if (!collabCheck.ok) {
                return res.status(collabCheck.status).json({
                    error: collabCheck.error,
                    code: collabCheck.code
                });
            }
        }
        const isPointResetRequest = incomingMeta.skipAttendancePenaltyReplay === true;
        if ((hasMaintenanceProtectedMutation(store, data) || isPointResetRequest) && !hasMaintenanceAccess(req)) {
            return res.status(403).json({
                error: '当前操作需要维护密码验证',
                code: 'MAINTENANCE_AUTH_REQUIRED'
            });
        }
        const existingStudents = Array.isArray(readStoredJson(store, 'students')) ? readStoredJson(store, 'students') : [];
        const existingHistory = Array.isArray(readStoredJson(store, 'history')) ? readStoredJson(store, 'history') : [];
        const existingConfig = readStoredJson(store, 'config') || {};
        const replayResult = Array.isArray(data.students) && !isPointResetRequest
            ? replayMissingAttendancePenaltyChanges(data.students, existingHistory)
            : { students: data.students, changed: false };
        if (replayResult.changed) {
            data.students = replayResult.students;
        }
        const mergedStudents = Array.isArray(data.students) ? data.students : existingStudents;
        const mergedHistory = Array.isArray(data.history) ? data.history : existingHistory;
        const mergedConfig = Object.prototype.hasOwnProperty.call(data, 'config') ? data.config : existingConfig;
        const decayResult = applyPenaltyDecayLifecycle({
            students: mergedStudents,
            history: mergedHistory,
            config: mergedConfig,
            now,
            previousConfig: existingConfig
        });
        const normalizedIncomingMeta = {
            ...incomingMeta,
            updatedAt: Number(incomingMeta.updatedAt) || Date.now()
        };
        if (replayResult.changed || decayResult.changed) {
            data.students = decayResult.students;
            normalizedIncomingMeta.updatedAt = Math.max(
                normalizedIncomingMeta.updatedAt,
                Number(now.getTime()) || 0,
                existingUpdatedAt + 1
            );
        }
        const mergedStorage = isPlainObject(data.storage) ? data.storage : readStoredJson(store, 'storage') || {};
        const mergedTreasures = Array.isArray(data.treasures) ? data.treasures : readStoredJson(store, 'treasures') || [];
        const mergedLiquidatedTreasures = Array.isArray(data.liquidatedTreasures) ? data.liquidatedTreasures : readStoredJson(store, 'liquidatedTreasures') || [];
        const mergedLogs = Array.isArray(data.logs) ? data.logs : readStoredJson(store, 'logs') || [];
        const liquidationResult = applyBankruptcyLiquidation({
            students: data.students || mergedStudents,
            storage: mergedStorage,
            treasures: mergedTreasures,
            liquidatedTreasures: mergedLiquidatedTreasures,
            history: data.history || mergedHistory,
            logs: mergedLogs,
            config: mergedConfig,
            now
        });
        if (liquidationResult.changed) {
            data.students = liquidationResult.students;
            data.storage = liquidationResult.storage;
            data.liquidatedTreasures = liquidationResult.liquidatedTreasures;
            data.history = liquidationResult.history;
            data.logs = liquidationResult.logs;
            normalizedIncomingMeta.updatedAt = Math.max(
                normalizedIncomingMeta.updatedAt,
                Number(now.getTime()) || 0,
                existingUpdatedAt + 1
            );
        }
        const expirationResult = clearExpiredLiquidatedTreasures({
            liquidatedTreasures: liquidationResult.changed
                ? data.liquidatedTreasures
                : mergedLiquidatedTreasures,
            logs: data.logs || mergedLogs,
            now
        });
        if (expirationResult.changed) {
            data.liquidatedTreasures = expirationResult.liquidatedTreasures;
            normalizedIncomingMeta.updatedAt = Math.max(
                normalizedIncomingMeta.updatedAt,
                Number(now.getTime()) || 0,
                existingUpdatedAt + 1
            );
        }
        data.__meta = normalizedIncomingMeta;
        const protectedTreasureDomain = getProtectedTreasureDomain(store, data, incomingMeta);
        const WRITE_KEY_PRIORITY = { config: 0, students: 1, studentProfiles: 2, history: 3, examArchives: 4 };
        const orderedEntries = Object.entries(data).sort(([leftKey], [rightKey]) => (
            (WRITE_KEY_PRIORITY[leftKey] ?? 10) - (WRITE_KEY_PRIORITY[rightKey] ?? 10)
        ));

        store.runInTransaction(() => {
            for (const [key, value] of orderedEntries) {
                let finalValue = protectedTreasureDomain && Object.prototype.hasOwnProperty.call(protectedTreasureDomain, key)
                    ? protectedTreasureDomain[key]
                    : value;
                if (key === 'examArchives') {
                    const incomingExams = Array.isArray(value?.exams) ? value.exams : [];
                    if (incomingExams.length === 0 && !allowEmptyExamArchives) {
                        const existingValue = readStoredJson(store, 'examArchives');
                        const existingExams = Array.isArray(existingValue?.exams) ? existingValue.exams : [];
                        if (existingExams.length > 0) {
                            finalValue = existingValue;
                        }
                    }
                }
                if (key === 'attendanceRecords' || key === 'attendance_records') {
                    continue;
                }
                if (key === 'config') {
                    finalValue = stripLegacyAdminPasswordFromConfig(finalValue);
                }
                store.upsertDataKey(key, JSON.stringify(finalValue));
            }
        });
        
        console.log(`[${new Date().toLocaleTimeString()}] 用户 ${req.user.username}${store.mode === 'test' ? `（测试会话 ${store.testSessionId}）` : ''} 数据已保存`);
        res.json({
            success: true,
            message: '保存成功',
            updatedAt: Number(normalizedIncomingMeta.updatedAt) || Date.now()
        });
    } catch (err) {
        if (err && Number.isInteger(err.status) && err.status >= 400 && err.status < 500) {
            return res.status(err.status).json({
                error: err.message || '保存失败',
                ...(err.code ? { code: err.code } : {})
            });
        }
        console.error('保存数据出错:', err);
        res.status(500).json({ error: '保存失败' });
    }
});

// ==================== Agent API ====================

const createStage3AgentAuth = (requiredScope) => createAgentOrTeacherMiddleware({
    db,
    testSandboxManager,
    authMiddleware,
    userMiddleware,
    resolveTestSessionMiddleware,
    getRequestNow,
    requiredScope,
    createV2CompatStore,
    eventBus
});

const agentStudentsReadAuth = createStage3AgentAuth('students:read');
const agentPointsAdjustAuth = createStage3AgentAuth('points:adjust');
const agentPointsSetAuth = createStage3AgentAuth('points:set');

// 查询学生的受限视图。积分写入仍需单独通过维护令牌或 Agent 受限令牌授权。
app.get('/api/agent/students', deviceFirewallForStudentPrivacy, agentStudentsReadAuth, (req, res) => {
    const store = getRequestDataStore(req);
    const rawQuery = req.query?.q == null ? '' : String(req.query.q);
    const query = normalizeAgentText(rawQuery, 128);
    if (rawQuery.trim() && !query) {
        return res.status(400).json({
            error: '查询条件无效',
            code: 'INVALID_STUDENT_QUERY'
        });
    }

    const rawLimit = req.query?.limit == null ? String(MAX_AGENT_STUDENT_QUERY_LIMIT) : String(req.query.limit);
    const limit = Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_AGENT_STUDENT_QUERY_LIMIT) {
        return res.status(400).json({
            error: `limit 必须是 1-${MAX_AGENT_STUDENT_QUERY_LIMIT} 之间的整数`,
            code: 'INVALID_STUDENT_QUERY_LIMIT'
        });
    }

    try {
        const now = getRequestNow(req);
        let students = getStoredStudents(store);
        const history = getStoredHistory(store);
        const config = getStoredConfig(store);
        let meta = readStoredJson(store, '__meta') || {};
        const decayResult = applyPenaltyDecayLifecycle({
            students,
            history,
            config,
            now
        });
        if (decayResult.changed) {
            students = decayResult.students;
            meta = buildNextStoredMeta(meta, now);
            persistDataObject(store, {
                students,
                __meta: meta
            });
        }

        const normalizedQuery = query.toLocaleLowerCase();
        const matches = students
            .filter(student => {
                if (!normalizedQuery) return true;
                return [student?.id, student?.name, student?.group, student?.dorm]
                    .some(value => String(value || '').toLocaleLowerCase().includes(normalizedQuery));
            })
            .slice(0, limit)
            .map(buildAgentStudentView);

        res.json({
            success: true,
            query,
            count: matches.length,
            limit,
            updatedAt: Number(meta?.updatedAt) || null,
            students: matches
        });
    } catch (err) {
        console.error('Agent 查询学生失败:', err);
        res.status(500).json({ error: '查询学生失败', code: 'AGENT_STUDENT_QUERY_FAILED' });
    }
});

// 以原子方式为单名学生增加或扣除积分。该接口不接受整域数据，避免 Agent 误覆盖其他班级数据。
app.post('/api/agent/points/adjust', deviceFirewallForStudentPrivacy, agentPointsAdjustAuth, (req, res) => {
    const store = getRequestDataStore(req);
    if (!req.agentToken) {
        if (!requireClassPermission(req, res, 'pointsWrite')) return;
        if (!hasMaintenanceAccess(req)) {
            return res.status(403).json({
                error: '当前操作需要维护密码验证',
                code: 'MAINTENANCE_AUTH_REQUIRED'
            });
        }
    }

    const payload = isPlainObject(req.body) ? req.body : {};
    const idempotencyResult = getAgentIdempotencyKey(req, payload);
    if (idempotencyResult.error) {
        return res.status(idempotencyResult.error.status).json(idempotencyResult.error);
    }

    const expectedUpdatedAtResult = getAgentExpectedUpdatedAt(payload);
    if (expectedUpdatedAtResult.error) {
        return res.status(expectedUpdatedAtResult.error.status).json(expectedUpdatedAtResult.error);
    }

    const rawDelta = payload.delta;
    const delta = typeof rawDelta === 'boolean' || rawDelta === '' || rawDelta == null
        ? NaN
        : Number(rawDelta);
    if (!Number.isFinite(delta) || delta === 0) {
        return res.status(400).json({
            error: 'delta 必须是非零数字',
            code: 'INVALID_POINT_DELTA'
        });
    }
    if (req.agentToken && (Math.abs(delta) - req.agentToken.maxDelta > 1e-9)) {
        return res.status(403).json({
            error: `单次积分变更绝对值（${Math.abs(delta)}）超出当前 Agent 令牌上限（±${req.agentToken.maxDelta}）`,
            code: 'AGENT_MAX_DELTA_EXCEEDED',
            maxDelta: req.agentToken.maxDelta
        });
    }
    if (Math.abs(delta) > MAX_AGENT_POINT_DELTA) {
        return res.status(400).json({
            error: `单次积分变更绝对值不能超过 ${MAX_AGENT_POINT_DELTA}`,
            code: 'POINT_DELTA_OUT_OF_RANGE',
            maxAbsDelta: MAX_AGENT_POINT_DELTA
        });
    }

    const reason = normalizeAgentText(payload.reason, MAX_AGENT_REASON_LENGTH);
    if (!reason) {
        return res.status(400).json({
            error: `reason 必须是 1-${MAX_AGENT_REASON_LENGTH} 个不含控制字符的字符`,
            code: 'INVALID_POINT_REASON'
        });
    }

    const scene = payload.scene == null || payload.scene === ''
        ? DEFAULT_AGENT_POINT_SCENE
        : normalizeAgentText(payload.scene, 32);
    const category = payload.category == null || payload.category === ''
        ? DEFAULT_AGENT_POINT_CATEGORY
        : normalizeAgentText(payload.category, 32);
    if (!AGENT_POINT_SCENES.has(scene)) {
        return res.status(400).json({
            error: 'scene 不在允许范围内',
            code: 'INVALID_POINT_SCENE',
            allowed: [...AGENT_POINT_SCENES]
        });
    }
    if (!AGENT_POINT_CATEGORIES.has(category)) {
        return res.status(400).json({
            error: 'category 不在允许范围内',
            code: 'INVALID_POINT_CATEGORY',
            allowed: [...AGENT_POINT_CATEGORIES]
        });
    }

    const now = getRequestNow(req);
    const nowTs = now.getTime();
    const operationId = idempotencyResult.key;
    const expectedUpdatedAt = expectedUpdatedAtResult.value;

    try {
        const operationResult = store.runInTransaction(() => {
            const existingMeta = readStoredJson(store, '__meta') || {};
            const existingUpdatedAt = Number(existingMeta.updatedAt) || 0;
            const existingStudents = getStoredStudents(store);
            const existingHistory = getStoredHistory(store);
            const existingOperation = existingHistory.find(item => item?.agentOperationId === operationId);

            if (existingOperation) {
                const selectors = getAgentStudentSelectors(payload);
                if (selectors.error) return { error: selectors.error };
                const { requestedId, requestedName } = selectors;
                const sameStudent = (!requestedId || String(existingOperation.studentId ?? '') === requestedId)
                    && (!requestedName || String(existingOperation.studentName || '').trim() === requestedName);
                const sameOperation = existingOperation.type !== 'points-set' && sameStudent
                    && Math.abs(Number(existingOperation.val) - delta) < 1e-9
                    && existingOperation.reason === reason
                    && existingOperation.scene === scene
                    && existingOperation.category === category;
                if (!sameOperation) {
                    return {
                        error: {
                            status: 409,
                            code: 'IDEMPOTENCY_KEY_REUSED',
                            message: 'Idempotency-Key 已用于其他积分变更'
                        }
                    };
                }

                const currentStudent = existingStudents.find(student => (
                    String(student?.id ?? '') === String(existingOperation.studentId ?? '')
                ));
                return {
                    replayed: true,
                    record: existingOperation,
                    student: currentStudent || null,
                    updatedAt: existingUpdatedAt
                };
            }

            if (expectedUpdatedAt !== null && expectedUpdatedAt !== existingUpdatedAt) {
                return {
                    error: {
                        status: 409,
                        code: 'DATA_CONFLICT',
                        message: '服务器数据已更新，请先重新查询学生后再变更积分',
                        serverUpdatedAt: existingUpdatedAt
                    }
                };
            }

            const config = getStoredConfig(store);
            const decayResult = applyPenaltyDecayLifecycle({
                students: existingStudents,
                history: existingHistory,
                config,
                now
            });
            const resolved = resolveAgentStudent(decayResult.students, payload);
            if (resolved.error) return { error: resolved.error };

            const type = delta < 0 ? 'penalty' : 'bonus';
            const pointResult = applyPointChange({
                students: decayResult.students,
                history: existingHistory,
                studentId: resolved.student.id,
                val: delta,
                reason,
                type,
                scene,
                category,
                nowTs
            });
            if (!pointResult.changed) {
                return {
                    error: {
                        status: 400,
                        code: 'POINT_CHANGE_NOT_APPLIED',
                        message: '积分变更未生效'
                    }
                };
            }

            const record = {
                ...pointResult.history[0],
                agentOperationId: operationId,
                source: 'agent-api'
            };
            pointResult.history[0] = record;
            const nextMeta = buildNextStoredMeta(existingMeta, now);
            const nextStudent = pointResult.students.find(student => (
                String(student?.id) === String(resolved.student.id)
            ));

            store.upsertDataKey('students', JSON.stringify(pointResult.students));
            store.upsertDataKey('history', JSON.stringify(pointResult.history), {
                operatorContext: req.agentToken
                    ? {
                        operatorType: 'agent',
                        operatorId: String(req.agentToken.id),
                        operatorLabel: req.agentToken.operatorLabel || `AI助手-${req.agentToken.name}`
                    }
                    : {
                        operatorType: 'agent',
                        operatorId: `agent:${req.user.id}`,
                        operatorLabel: 'Agent API'
                    }
            });
            store.upsertDataKey('__meta', JSON.stringify(nextMeta));

            return {
                replayed: false,
                record,
                student: nextStudent,
                updatedAt: nextMeta.updatedAt
            };
        });

        if (operationResult.error) {
            return res.status(operationResult.error.status).json(operationResult.error);
        }

        res.json(buildAgentOperationResponse(operationResult));
    } catch (err) {
        console.error('Agent 积分变更失败:', err);
        res.status(500).json({ error: '积分变更失败', code: 'AGENT_POINT_ADJUST_FAILED' });
    }
});

// 直接校正指定分值，各字段独立设置，不执行加扣分联动。
app.post('/api/agent/points/set', deviceFirewallForStudentPrivacy, agentPointsSetAuth, (req, res) => {
    if (!req.agentToken) {
        if (!requireClassPermission(req, res, 'pointsWrite')) return;
        if (!hasMaintenanceAccess(req)) {
            return res.status(403).json({ error: '当前操作需要维护密码验证', code: 'MAINTENANCE_AUTH_REQUIRED' });
        }
    }
    const payload = isPlainObject(req.body) ? req.body : {};
    const keyResult = getAgentIdempotencyKey(req, payload);
    if (keyResult.error) return res.status(keyResult.error.status).json(keyResult.error);
    const version = getAgentExpectedUpdatedAt(payload);
    if (version.error) return res.status(version.error.status).json(version.error);
    if (version.value === null) {
        return res.status(400).json({ error: '直接修改必须提供查询返回的 expectedUpdatedAt', code: 'EXPECTED_UPDATED_AT_REQUIRED' });
    }
    const selectors = getAgentStudentSelectors(payload);
    if (selectors.error) return res.status(selectors.error.status).json(selectors.error);
    const reason = normalizeAgentText(payload.reason, MAX_AGENT_REASON_LENGTH);
    if (!reason) return res.status(400).json({ error: '必须提供有效的修改理由（最多200字符）', code: 'INVALID_POINT_REASON' });
    const allowedFields = ['zizai', 'penalty', 'balance'];
    const values = payload.values;
    if (!isPlainObject(values) || Object.keys(values).length === 0 || Object.keys(values).some(field => !allowedFields.includes(field))) {
        return res.status(400).json({ error: 'values 只允许 zizai、penalty、balance，且至少提供一项', code: 'INVALID_POINT_VALUES' });
    }
    for (const [field, value] of Object.entries(values)) {
        if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER
            || (field !== 'balance' && value < 0)) {
            return res.status(400).json({ error: `${field} 必须是有效数字；加分值和扣分值不可为负`, code: 'INVALID_POINT_VALUE', field });
        }
    }
    const pointValues = Object.fromEntries(allowedFields.filter(field => Object.hasOwn(values, field)).map(field => [field, values[field]]));
    const store = getRequestDataStore(req);
    const now = getRequestNow(req);
    try {
        const result = store.runInTransaction(() => {
            const meta = readStoredJson(store, '__meta') || {};
            const students = getStoredStudents(store);
            const history = getStoredHistory(store);
            const previous = history.find(item => item?.agentOperationId === keyResult.key);
            if (previous) {
                const sameStudent = (!selectors.requestedId || String(previous.studentId) === selectors.requestedId)
                    && (!selectors.requestedName || String(previous.studentName).trim() === selectors.requestedName);
                const sameValues = allowedFields.every(field => (
                    Object.hasOwn(previous.pointValues || {}, field) === Object.hasOwn(pointValues, field)
                    && previous.pointValues?.[field] === pointValues[field]
                ));
                if (previous.type !== 'points-set' || !sameStudent || !sameValues || previous.reason !== reason) {
                    return { error: { status: 409, code: 'IDEMPOTENCY_KEY_REUSED', message: 'Idempotency-Key 已用于其他操作' } };
                }
                return { record: previous, student: students.find(s => String(s.id) === String(previous.studentId)), updatedAt: meta.updatedAt, replayed: true };
            }
            if (version.value !== (Number(meta.updatedAt) || 0)) {
                return { error: { status: 409, code: 'DATA_CONFLICT', message: '数据已更新，请重新查询后修改', serverUpdatedAt: Number(meta.updatedAt) || 0 } };
            }
            const resolved = resolveAgentStudent(students, payload);
            if (resolved.error) return resolved;
            const before = buildAgentStudentView(resolved.student);
            if (req.agentToken) {
                for (const [field, nextVal] of Object.entries(pointValues)) {
                    const prevVal = Number(before[field]) || 0;
                    const diff = Math.abs(Number(nextVal) - prevVal);
                    if (diff - req.agentToken.maxDelta > 1e-9) {
                        return {
                            error: {
                                status: 403,
                                code: 'AGENT_MAX_DELTA_EXCEEDED',
                                error: `${field} 单项变动幅度（${diff}）超出当前 Agent 令牌上限（±${req.agentToken.maxDelta}）`,
                                message: `${field} 单项变动幅度（${diff}）超出当前 Agent 令牌上限（±${req.agentToken.maxDelta}）`,
                                maxDelta: req.agentToken.maxDelta
                            }
                        };
                    }
                }
            }
            const student = { ...resolved.student, ...pointValues };
            if (Object.hasOwn(pointValues, 'penalty')) {
                student.lastPenaltyAt = pointValues.penalty > 0 ? now.getTime() : 0;
                student.lastSanRecoveryDate = getDateKey(now);
            }
            const record = {
                id: now.getTime() + Math.random(), ts: now.getTime(),
                studentId: student.id, studentName: student.name,
                type: 'points-set', val: 0, reason, scene: '班级', category: '班务',
                snapshot: { zizai: before.zizai, balance: before.balance, penalty: before.penalty },
                pointValues, pointsBefore: before, pointsAfter: buildAgentStudentView(student),
                agentOperationId: keyResult.key, source: 'agent-api'
            };
            const nextMeta = buildNextStoredMeta(meta, now);
            store.upsertDataKey('students', JSON.stringify(students.map(s => s === resolved.student ? student : s)));
            store.upsertDataKey('history', JSON.stringify([record, ...history]), {
                operatorContext: req.agentToken
                    ? {
                        operatorType: 'agent',
                        operatorId: String(req.agentToken.id),
                        operatorLabel: req.agentToken.operatorLabel || `AI助手-${req.agentToken.name}`
                    }
                    : {
                        operatorType: 'agent',
                        operatorId: `agent:${req.user.id}`,
                        operatorLabel: 'Agent API'
                    }
            });
            store.upsertDataKey('__meta', JSON.stringify(nextMeta));
            return { record, student, updatedAt: nextMeta.updatedAt };
        });
        if (result.error) return res.status(result.error.status).json(result.error);
        res.json(buildAgentOperationResponse(result));
    } catch (err) {
        console.error('Agent 分值修改失败:', err);
        res.status(500).json({ error: '分值修改失败', code: 'AGENT_POINT_SET_FAILED' });
    }
});

// 获取加扣分记录
app.get('/api/adjustments', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
    const store = getRequestDataStore(req);

    try {
        const meta = readStoredJson(store, '__meta');
        const history = readStoredJson(store, 'history');
        const historyList = Array.isArray(history) ? history : [];
        
        const adjustments = historyList.filter(item => {
            if (!item) return false;
            const val = Number(item.val);
            if (!Number.isFinite(val) || val === 0) return false;
            if (item.type === 'bonus' || item.type === 'penalty') return true;
            return val > 0 || val < 0;
        });
        
        res.json({ 
            updatedAt: Number(meta?.updatedAt) || null,
            adjustments 
        });
    } catch (err) {
        console.error('读取加扣分数据出错:', err);
        res.status(500).json({ error: '读取加扣分数据失败' });
    }
});

// ==================== 管理员 API ====================

// 获取用户列表
app.get('/api/admin/users', authMiddleware, adminMiddleware, (req, res) => {
    try {
        const users = db.prepare(`
            SELECT u.id, u.username, u.email, u.role, u.sso_uid, u.created_at, u.last_login,
                   COALESCE(
                       NULLIF(
                           (SELECT COUNT(*) FROM plugin_storage ps INNER JOIN classes c ON c.id = ps.class_id WHERE c.owner_teacher_id = u.id)
                           + (SELECT COUNT(*) FROM class_enrollments ce INNER JOIN classes c ON c.id = ce.class_id WHERE c.owner_teacher_id = u.id AND ce.status = 'active')
                           + (SELECT COUNT(*) FROM point_ledger pl INNER JOIN classes c ON c.id = pl.class_id WHERE c.owner_teacher_id = u.id AND pl.status = 'applied'),
                           0
                       ),
                       (SELECT COUNT(*) FROM class_data WHERE user_id = u.id)
                   ) as data_count,
                   (SELECT COUNT(*) FROM class_enrollments ce INNER JOIN classes c ON c.id = ce.class_id WHERE c.owner_teacher_id = u.id AND ce.status = 'active') as student_count,
                   (SELECT COUNT(*) FROM point_ledger pl INNER JOIN classes c ON c.id = pl.class_id WHERE c.owner_teacher_id = u.id AND pl.status = 'applied') as ledger_count
            FROM users u
            ORDER BY u.created_at DESC
        `).all();
        
        res.json({ success: true, users });
    } catch (err) {
        console.error('获取用户列表失败:', err);
        res.status(500).json({ error: '获取用户列表失败' });
    }
});

// 删除用户
app.delete('/api/admin/users/:id', authMiddleware, adminMiddleware, (req, res) => {
    const userId = req.params.id;
    
    if (Number(userId) === req.user.id) {
        return res.status(400).json({ error: '不能删除自己的账户' });
    }
    
    try {
        const targetUser = db.prepare('SELECT id, role FROM users WHERE id = ?').get(userId);
        if (!targetUser) {
            return res.status(404).json({ error: '用户不存在' });
        }
        if (targetUser.role === 'admin' && countAdmins(db) <= 1) {
            return res.status(400).json({ error: '系统至少需要保留一个管理员账户' });
        }

        const result = db.transaction(() => {
            disconnectUserTestSessionsSse(userId);
            testSandboxManager.destroyUserSandboxes(userId);
            db.prepare('DELETE FROM maintenance_credentials WHERE user_id = ?').run(userId);
            db.prepare('DELETE FROM class_data WHERE user_id = ?').run(userId);
            db.prepare('DELETE FROM classes WHERE owner_teacher_id = ?').run(userId);
            return db.prepare('DELETE FROM users WHERE id = ?').run(userId);
        })();
        if (result.changes === 0) return res.status(404).json({ error: '用户不存在' });
        
        res.json({ success: true, message: '用户已删除' });
    } catch (err) {
        console.error('删除用户失败:', err);
        res.status(500).json({ error: '删除用户失败' });
    }
});

// 修改用户角色
app.put('/api/admin/users/:id/role', authMiddleware, adminMiddleware, (req, res) => {
    const userId = req.params.id;
    const { role } = req.body;
    
    if (!['user', 'admin'].includes(role)) {
        return res.status(400).json({ error: '无效的角色' });
    }
    
    try {
        const targetUser = db.prepare('SELECT id, role FROM users WHERE id = ?').get(userId);
        if (!targetUser) {
            return res.status(404).json({ error: '用户不存在' });
        }
        if (targetUser.role === 'admin' && role === 'user' && countAdmins(db) <= 1) {
            return res.status(400).json({ error: '系统至少需要保留一个管理员账户' });
        }

        const result = db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, userId);
        if (result.changes === 0) return res.status(404).json({ error: '用户不存在' });
        
        res.json({ success: true, message: '角色已更新' });
    } catch (err) {
        console.error('更新角色失败:', err);
        res.status(500).json({ error: '更新角色失败' });
    }
});

// 管理员重置用户登录密码
app.put('/api/admin/users/:id/password', authMiddleware, adminMiddleware, (req, res) => {
    const userId = req.params.id;
    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';

    if (Number(userId) === req.user.id) {
        return res.status(400).json({ error: '不能通过管理员接口重置自己的密码，请使用修改密码功能' });
    }

    if (!newPassword) {
        return res.status(400).json({ error: '新密码不能为空' });
    }
    if (newPassword.length < 6) {
        return res.status(400).json({ error: '新密码长度至少6个字符' });
    }

    try {
        const targetUser = db.prepare('SELECT id, role FROM users WHERE id = ?').get(userId);
        if (!targetUser) {
            return res.status(404).json({ error: '用户不存在' });
        }
        if (targetUser.role === 'admin') {
            return res.status(400).json({ error: '不能重置其他管理员的密码' });
        }

        const passwordHash = hashPassword(newPassword);
        const result = db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, userId);
        if (result.changes === 0) return res.status(404).json({ error: '用户不存在' });

        res.json({ success: true, message: '登录密码已重置' });
    } catch (err) {
        console.error('重置用户密码失败:', err);
        res.status(500).json({ error: '重置用户密码失败' });
    }
});

// 管理员重置用户维护密码
app.put('/api/admin/users/:id/maintenance-password', authMiddleware, adminMiddleware, (req, res) => {
    const userId = req.params.id;
    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword.trim() : '';

    if (!newPassword) {
        return res.status(400).json({ error: '新维护密码不能为空' });
    }
    if (newPassword.length < 6) {
        return res.status(400).json({ error: '维护密码长度至少 6 个字符' });
    }

    try {
        const targetUser = db.prepare('SELECT id, role FROM users WHERE id = ?').get(userId);
        if (!targetUser) {
            return res.status(404).json({ error: '用户不存在' });
        }
        if (targetUser.role === 'admin') {
            return res.status(400).json({ error: '管理员账户没有维护密码' });
        }

        const passwordHash = hashPassword(newPassword);
        db.prepare(`
            INSERT INTO maintenance_credentials (user_id, password_hash, updated_at)
            VALUES (?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(user_id) DO UPDATE SET
                password_hash = excluded.password_hash,
                updated_at = CURRENT_TIMESTAMP
        `).run(userId, passwordHash);

        res.json({ success: true, message: '维护密码已重置' });
    } catch (err) {
        console.error('重置维护密码失败:', err);
        res.status(500).json({ error: '重置维护密码失败' });
    }
});

// 系统统计
app.get('/api/admin/stats', authMiddleware, adminMiddleware, (req, res) => {
    try {
        const userCount = db.prepare('SELECT COUNT(*) as count FROM users').get().count;
        const classCount = db.prepare('SELECT COUNT(*) as count FROM classes').get().count;
        const enrollmentCount = db.prepare("SELECT COUNT(*) as count FROM class_enrollments WHERE status = 'active'").get().count;
        const ledgerCount = db.prepare("SELECT COUNT(*) as count FROM point_ledger WHERE status = 'applied'").get().count;
        const pluginStorageCount = db.prepare('SELECT COUNT(*) as count FROM plugin_storage').get().count;
        const legacyDataCount = db.prepare('SELECT COUNT(*) as count FROM class_data').get().count;
        const totalDataRecords = Math.max(pluginStorageCount + enrollmentCount + ledgerCount, legacyDataCount);
        
        res.json({
            success: true,
            stats: {
                totalUsers: userCount,
                totalDataRecords,
                totalClasses: classCount,
                totalEnrollments: enrollmentCount,
                totalLedgerEntries: ledgerCount
            }
        });
    } catch (err) {
        console.error('获取统计失败:', err);
        res.status(500).json({ error: '获取统计失败' });
    }
});

// ==================== V2 Stage 1 三端与校园认证 API ====================
const stage1Api = registerStage1Routes({
    app,
    db,
    eventBus,
    sseHub,
    testSandboxManager,
    authAdapter,
    authMiddleware,
    adminMiddleware,
    userMiddleware,
    resolveTestSessionMiddleware,
    getRequestDataStore,
    getRequestNow,
    shouldUseSecureAuthCookie,
    setAccessAuthCookie,
    clearAccessAuthCookie,
    sendAuthSuccess,
    generateToken,
    ensureClassForUser,
    getServerRuntimeInfo,
    attendanceHelpers: {
        getCurrentAttendanceSession,
        performStudentCheckIn,
        recordOfficerAttendance
    }
});
onSandboxDestroyed = (sid) => stage1Api?.clearSandboxRateLimits?.(sid);
onSandboxDeletedCookies = (req, res, sid) => stage1Api?.clearSandboxTerminalCookies?.(req, res, sid);

// ==================== V2 Stage 2 协作、校级看板与成长档案 API ====================
registerStage2Routes({
    app,
    db,
    eventBus,
    sseHub,
    testSandboxManager,
    authMiddleware,
    adminMiddleware,
    userMiddleware,
    resolveTestSessionMiddleware,
    getRequestDataStore,
    getRequestNow,
    studentTerminalAuth: stage1Api
});

// ==================== V2 Stage 3 定制阶梯与 Agent API 2.0 ====================
registerStage3Routes({
    app,
    db,
    eventBus,
    sseHub,
    testSandboxManager,
    authMiddleware,
    userMiddleware,
    resolveTestSessionMiddleware,
    getRequestDataStore,
    getRequestNow,
    hasMaintenanceAccess,
    createV2CompatStore,
    studentTerminalAuth: stage1Api
});

// ==================== V2 Stage 4 开放生态、三层市场与 L3 运行时 API ====================
registerStage4Routes({
    app,
    db,
    eventBus,
    sseHub,
    authMiddleware,
    adminMiddleware,
    userMiddleware,
    resolveTestSessionMiddleware,
    getRequestDataStore,
    getRequestNow,
    studentTerminalAuth: stage1Api
});

registerCampusSsoRoutes({
    app,
    db,
    generateToken,
    setAccessAuthCookie,
    clearAccessAuthCookie,
    shouldUseSecureAuthCookie,
    studentTerminalAuth: stage1Api,
    ensureClassForUser
});

app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err && Number.isInteger(err.status) && err.status >= 400 && err.status < 500) {
        return res.status(err.status).json({
            error: err.message || '请求被拒绝',
            ...(err.code ? { code: err.code } : {})
        });
    }
    console.error('未处理的请求异常:', err);
    return res.status(500).json({ error: '服务器内部错误' });
});

// ==================== 启动服务器 ====================
const recoverSanForAllUsers = (now = new Date()) => {
    const userRows = db.prepare("SELECT id FROM users WHERE role = 'user'").all();
    let changedUsers = 0;

    userRows.forEach(({ id }) => {
        try {
            const store = createDataStore({}, id);
            const students = readStoredJson(store, 'students');
            const config = readStoredJson(store, 'config') || {};
            const recoveryResult = applySanRecoveryLifecycle({ students, config, now });
            if (!recoveryResult.changed) return;

            const existingMeta = readStoredJson(store, '__meta') || {};
            persistDataObject(store, {
                students: recoveryResult.students,
                __meta: buildNextStoredMeta(existingMeta, now)
            });
            changedUsers += 1;
        } catch (err) {
            console.error(`用户 ${id} 的 SAN 值自动恢复失败:`, err);
        }
    });

    return changedUsers;
};

let sanRecoveryTimer = null;
const scheduleNextSanRecovery = () => {
    if (sanRecoveryTimer) clearTimeout(sanRecoveryTimer);
    const now = new Date();
    const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 0);
    sanRecoveryTimer = setTimeout(() => {
        sanRecoveryTimer = null;
        try {
            recoverSanForAllUsers(new Date());
        } catch (err) {
            console.error('SAN 值午夜自动恢复任务失败:', err);
        } finally {
            scheduleNextSanRecovery();
        }
    }, Math.max(1, nextMidnight.getTime() - now.getTime()));
    if (typeof sanRecoveryTimer.unref === 'function') sanRecoveryTimer.unref();
};

if (countAdmins(db) === 0) {
    console.error('❌ 未检测到管理员账户，服务拒绝启动');
    console.error('ℹ️  请先执行以下命令创建首个管理员:');
    console.error('   npm run bootstrap-admin');
    db.close();
    process.exit(1);
}

const server = app.listen(PORT, HOST, () => {
    const address = server.address();
    const boundPort = address && typeof address === 'object' ? address.port : PORT;
    console.log('=====================================================');
    console.log(`✅ 班级管理系统（多用户版）已启动！`);
    console.log(`📂 本机访问: http://localhost:${boundPort}`);
    console.log(`📡 局域网访问: 请使用本机 IP 地址 + :${boundPort}`);
    console.log(`🔧 管理员后台: http://localhost:${boundPort}/admin.html`);
    console.log('=====================================================');
});

try {
    recoverSanForAllUsers(new Date());
} catch (err) {
    console.error('启动时检查 SAN 值恢复失败:', err);
}
scheduleNextSanRecovery();

let shutdownStarted = false;
let shutdownTimer = null;
const finishShutdown = (exitCode) => {
    if (shutdownTimer) {
        clearTimeout(shutdownTimer);
        shutdownTimer = null;
    }
    try {
        testSandboxManager.closeAll();
        db.close();
    } catch (err) {
        console.error('关闭 SQLite 连接失败:', err);
        process.exit(1);
        return;
    }
    process.exit(exitCode);
};
const shutdown = (signal) => {
    if (shutdownStarted) {
        console.warn(`已收到停机信号，忽略重复的 ${signal}`);
        return;
    }
    shutdownStarted = true;
    console.log(`收到 ${signal}，正在优雅停止服务...`);
    clearInterval(testSessionCleanupTimer);
    sseHub.closeAll();
    if (sanRecoveryTimer) {
        clearTimeout(sanRecoveryTimer);
        sanRecoveryTimer = null;
    }
    shutdownTimer = setTimeout(() => {
        console.error(`优雅停机超时（>${SHUTDOWN_TIMEOUT_MS}ms），强制退出`);
        finishShutdown(1);
    }, SHUTDOWN_TIMEOUT_MS);
    if (typeof shutdownTimer.unref === 'function') {
        shutdownTimer.unref();
    }
    server.close((err) => {
        if (err) {
            console.error('关闭 HTTP 服务失败:', err);
            finishShutdown(1);
            return;
        }
        finishShutdown(0);
    });
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
