const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { hashPassword, verifyPassword } = require('../utils/password');
const { getDeploymentSettings } = require('./auth-adapter');
const { getCookiePath } = require('../utils/base-path');

const KIOSK_TOKEN_COOKIE_NAME = 'cm_kiosk_token';
const STUDENT_TOKEN_COOKIE_NAME = 'cm_student_token';
const SSO_STATE_COOKIE_NAME = 'cm_sso_state';
const KIOSK_TOKEN_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const STUDENT_PERSONAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const STUDENT_SHARED_IDLE_MS = 5 * 60 * 1000;
const STUDENT_SHARED_HARD_TTL_MS = 12 * 60 * 60 * 1000;
const KIOSK_OFFICER_IDLE_MS = 90 * 1000;
const KIOSK_OFFICER_HARD_TTL_MS = 10 * 60 * 1000;
const KIOSK_SELF_SERVICE_WINDOW_MS = 30 * 1000;
const PIN_REGEX = /^\d{4,6}$/;
const DEFAULT_MAX_PIN_ATTEMPTS = 5;
const DEFAULT_PIN_LOCK_MS = 5 * 60 * 1000;

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const parseJsonSafe = (raw, fallback = null) => {
    if (typeof raw !== 'string' || !raw) return fallback;
    try {
        return JSON.parse(raw);
    } catch (_) {
        return fallback;
    }
};

const getSingleHeaderValue = (value) => (Array.isArray(value) ? value[0] : value);

const hashToken = (rawToken) => crypto.createHash('sha256').update(String(rawToken || '')).digest('hex');

const isValidPinFormat = (pin) => PIN_REGEX.test(String(pin || '').trim());

const resolveTerminalCapabilities = ({
    terminalMode = 'hybrid',
    allowKioskSelfService = false,
    allowKioskCheckin = true
} = {}) => {
    const mode = ['kiosk_only', 'tablet_first', 'hybrid'].includes(terminalMode) ? terminalMode : 'hybrid';
    return {
        terminalMode: mode,
        kioskOfficerEnabled: mode !== 'tablet_first',
        kioskSelfServiceEnabled: mode !== 'tablet_first' && Boolean(allowKioskSelfService),
        kioskCheckinEnabled: allowKioskCheckin !== false,
        tabletOfficerEnabled: mode !== 'kiosk_only'
    };
};

const computePinFingerprint = (pinHash) => {
    if (!pinHash) return 'none';
    return crypto.createHash('sha256').update(String(pinHash)).digest('hex').slice(0, 16);
};

const parseCookies = (cookieHeader) => {
    if (typeof cookieHeader !== 'string' || !cookieHeader.trim()) {
        return {};
    }
    return cookieHeader
        .split(';')
        .map((segment) => segment.trim())
        .filter(Boolean)
        .reduce((cookies, segment) => {
            const separatorIndex = segment.indexOf('=');
            if (separatorIndex <= 0) return cookies;
            const key = segment.slice(0, separatorIndex).trim();
            const rawValue = segment.slice(separatorIndex + 1).trim();
            if (!key) return cookies;
            try {
                cookies[key] = decodeURIComponent(rawValue);
            } catch (_) {
                cookies[key] = rawValue;
            }
            return cookies;
        }, {});
};

const getRawTestSessionIdFromRequest = (req) => {
    const resolved = req?.testSession?.id;
    if (resolved) return String(resolved);
    const headerVal = getSingleHeaderValue(req?.headers?.['x-test-session']);
    if (typeof headerVal === 'string' && headerVal.trim()) return headerVal.trim();
    if (typeof req?.query?.testSession === 'string' && req.query.testSession.trim()) {
        return req.query.testSession.trim();
    }
    return '';
};

const getSandboxCookieSuffix = (sessionId) => (
    crypto.createHash('sha256').update(String(sessionId || '')).digest('hex').slice(0, 12)
);

const getKioskCookieNameForSession = (testSessionId = null) => (
    testSessionId ? `cm_sb_kiosk_${getSandboxCookieSuffix(testSessionId)}` : KIOSK_TOKEN_COOKIE_NAME
);

const getStudentCookieNameForSession = (testSessionId = null) => (
    testSessionId ? `cm_sb_student_${getSandboxCookieSuffix(testSessionId)}` : STUDENT_TOKEN_COOKIE_NAME
);

const getKioskTokenFromRequest = (req) => {
    const headerToken = getSingleHeaderValue(req.headers['x-kiosk-token']);
    if (typeof headerToken === 'string' && headerToken.trim()) {
        return headerToken.trim();
    }
    const cookies = parseCookies(req.headers.cookie);
    const cookieName = getKioskCookieNameForSession(getRawTestSessionIdFromRequest(req) || null);
    const cookieToken = cookies[cookieName];
    return typeof cookieToken === 'string' && cookieToken.trim() ? cookieToken.trim() : null;
};

const getKioskActorTokenFromRequest = (req) => {
    const headerToken = getSingleHeaderValue(req.headers['x-kiosk-actor-token']);
    return typeof headerToken === 'string' && headerToken.trim() ? headerToken.trim() : null;
};

const getStudentTokenFromRequest = (req) => {
    const headerToken = getSingleHeaderValue(req.headers['x-student-token']);
    if (typeof headerToken === 'string' && headerToken.trim()) {
        return headerToken.trim();
    }
    const cookies = parseCookies(req.headers.cookie);
    const cookieName = getStudentCookieNameForSession(getRawTestSessionIdFromRequest(req) || null);
    const cookieToken = cookies[cookieName];
    return typeof cookieToken === 'string' && cookieToken.trim() ? cookieToken.trim() : null;
};

const hasKioskCredential = (req) => Boolean(
    getKioskTokenFromRequest(req) || getKioskActorTokenFromRequest(req)
);

const rejectKioskPrivacy = (res) => res.status(403).json({
    error: '物理终端数据防火墙已拦截：教室一体机严禁访问成绩、私密档案与悄悄话',
    code: 'KIOSK_PRIVACY_BLOCKED'
});

const kioskPrivacyBlockHandler = (req, res) => rejectKioskPrivacy(res);

const deviceFirewallForStudentPrivacy = (req, res, next) => {
    if (hasKioskCredential(req) || req.terminalContext?.terminalType === 'kiosk') {
        return rejectKioskPrivacy(res);
    }
    return next();
};

const createPinRateLimiter = ({
    maxAttempts = DEFAULT_MAX_PIN_ATTEMPTS,
    lockDurationMs = DEFAULT_PIN_LOCK_MS
} = {}) => {
    const attempts = new Map();

    const pruneExpired = (nowMs) => {
        for (const [key, entry] of attempts.entries()) {
            if (entry.lockedUntilMs && entry.lockedUntilMs <= nowMs && nowMs - entry.lastAttemptMs > lockDurationMs) {
                attempts.delete(key);
            }
        }
    };

    const checkLocked = (key, _ignoredNowMs = null) => {
        const realNow = Date.now();
        pruneExpired(realNow);
        const entry = attempts.get(key);
        if (!entry || !entry.lockedUntilMs) return { locked: false, retryAfterSec: 0 };
        if (entry.lockedUntilMs <= realNow) {
            attempts.delete(key);
            return { locked: false, retryAfterSec: 0 };
        }
        return {
            locked: true,
            retryAfterSec: Math.max(1, Math.ceil((entry.lockedUntilMs - realNow) / 1000))
        };
    };

    const recordFailure = (key, _ignoredNowMs = null) => {
        const realNow = Date.now();
        const current = attempts.get(key);
        const nextCount = (current && (!current.lockedUntilMs || current.lockedUntilMs <= realNow) ? current.count : 0) + 1;
        const lockedUntilMs = nextCount >= maxAttempts ? realNow + lockDurationMs : 0;
        attempts.set(key, {
            count: nextCount,
            lastAttemptMs: realNow,
            lockedUntilMs
        });
        return {
            count: nextCount,
            locked: lockedUntilMs > 0,
            retryAfterSec: lockedUntilMs > 0 ? Math.ceil(lockDurationMs / 1000) : 0
        };
    };

    const clear = (key) => {
        attempts.delete(key);
    };

    const clearByEnrollment = (enrollmentId, testSessionId = null) => {
        const cleanId = String(enrollmentId || '').trim();
        if (!cleanId) return;
        const scope = testSessionId ? `sb:${String(testSessionId)}` : 'formal';
        attempts.delete(`${scope}:enr:${cleanId}`);
    };

    const clearByAccount = (studentAccountId, testSessionId = null) => {
        const cleanId = String(studentAccountId || '').trim();
        if (!cleanId) return;
        const scope = testSessionId ? `sb:${String(testSessionId)}` : 'formal';
        attempts.delete(`${scope}:acct:${cleanId}`);
    };

    const clearEnv = (testSessionId) => {
        const cleanId = String(testSessionId || '').trim();
        if (!cleanId) return;
        const prefix = `sb:${cleanId}:`;
        for (const key of [...attempts.keys()]) {
            if (key.startsWith(prefix)) {
                attempts.delete(key);
            }
        }
    };

    return {
        checkLocked,
        recordFailure,
        clear,
        clearByEnrollment,
        clearByAccount,
        clearEnv
    };
};

const revokeSessionsForEnrollment = (db, enrollmentId, nowMs = Date.now()) => {
    const cleanId = String(enrollmentId || '').trim();
    if (!cleanId) return;
    db.prepare(`
        UPDATE student_sessions
        SET revoked_at_ms = ?
        WHERE enrollment_id = ? AND revoked_at_ms IS NULL
    `).run(nowMs, cleanId);
    db.prepare(`
        UPDATE kiosk_actor_sessions
        SET revoked_at_ms = ?
        WHERE enrollment_id = ? AND revoked_at_ms IS NULL
    `).run(nowMs, cleanId);
};

const revokeSessionsForStudentAccount = (db, studentAccountId, nowMs = Date.now()) => {
    const accountId = String(studentAccountId || '');
    if (!accountId) return;
    db.prepare(`
        UPDATE student_sessions
        SET revoked_at_ms = ?
        WHERE student_account_id = ? AND revoked_at_ms IS NULL
    `).run(nowMs, accountId);
    db.prepare(`
        UPDATE kiosk_actor_sessions
        SET revoked_at_ms = ?
        WHERE revoked_at_ms IS NULL
          AND enrollment_id IN (
              SELECT id FROM class_enrollments WHERE student_account_id = ?
          )
    `).run(nowMs, accountId);
};

const parseSqlDateTimeMs = (value) => {
    if (typeof value !== 'string' || !value) return null;
    const normalized = value.includes('T') ? value : value.replace(' ', 'T');
    const parsed = Date.parse(normalized.endsWith('Z') ? normalized : `${normalized}Z`);
    return Number.isFinite(parsed) ? parsed : null;
};

const createTerminalAuthHelpers = ({
    mainDb,
    testSandboxManager,
    shouldUseSecureAuthCookie,
    generateAccessToken,
    ensureClassForUser,
    sseHub = null,
    ssoStateSecret = null
}) => {
    const pinRateLimiter = createPinRateLimiter();
    const pairingRateLimiter = createPinRateLimiter({
        maxAttempts: 8,
        lockDurationMs: 5 * 60 * 1000
    });

    const baseStateSecret = String(ssoStateSecret || process.env.JWT_SECRET || '').trim()
        || crypto.randomBytes(32).toString('hex');
    const ssoStateSigningKey = crypto.createHmac('sha256', baseStateSecret)
        .update('classmanager:sso-state-cookie:v1')
        .digest();

    const createSignedSsoStateToken = ({ role, state, nonce, ttlSec = 600 }) => (
        jwt.sign(
            {
                typ: 'sso_flow',
                role,
                state,
                nonce
            },
            ssoStateSigningKey,
            {
                algorithm: 'HS256',
                expiresIn: ttlSec
            }
        )
    );

    const verifySignedSsoStateToken = (rawToken) => {
        const token = typeof rawToken === 'string' ? rawToken.trim() : '';
        if (!token) return null;
        try {
            const decoded = jwt.verify(token, ssoStateSigningKey, {
                algorithms: ['HS256'],
                clockTimestamp: Math.floor(Date.now() / 1000)
            });
            if (
                !decoded
                || decoded.typ !== 'sso_flow'
                || (decoded.role !== 'teacher' && decoded.role !== 'student')
                || typeof decoded.state !== 'string' || !decoded.state
                || typeof decoded.nonce !== 'string' || !decoded.nonce
                || typeof decoded.iat !== 'number'
                || typeof decoded.exp !== 'number'
                || decoded.exp - decoded.iat <= 0
                || decoded.exp - decoded.iat > 600
            ) {
                return null;
            }
            return {
                role: decoded.role,
                state: decoded.state,
                nonce: decoded.nonce
            };
        } catch (_) {
            return null;
        }
    };

    // 统一认证教师首次登录且未绑定本系统账号时，签发短时「绑定票据」，
    // 教师需用原系统账号密码证明身份后才能完成 sso_uid 绑定（合并为同一教师身份）。
    const ssoBindTicketKey = crypto.createHmac('sha256', baseStateSecret)
        .update('classmanager:sso-teacher-bind-ticket:v1')
        .digest();

    const createSsoBindTicket = ({ ssoUid, name = '', catalogCodes = [], ttlSec = 600 }) => (
        jwt.sign(
            {
                typ: 'sso_teacher_bind',
                uid: String(ssoUid),
                name: String(name || '').slice(0, 64),
                codes: Array.isArray(catalogCodes) ? catalogCodes.map(String).slice(0, 50) : [],
                jti: crypto.randomBytes(12).toString('hex')
            },
            ssoBindTicketKey,
            { algorithm: 'HS256', expiresIn: ttlSec }
        )
    );

    const verifySsoBindTicket = (rawTicket) => {
        const ticket = typeof rawTicket === 'string' ? rawTicket.trim() : '';
        if (!ticket) return null;
        try {
            const decoded = jwt.verify(ticket, ssoBindTicketKey, {
                algorithms: ['HS256'],
                clockTimestamp: Math.floor(Date.now() / 1000)
            });
            if (!decoded || decoded.typ !== 'sso_teacher_bind' || !decoded.uid || !decoded.jti) return null;
            return {
                ssoUid: String(decoded.uid),
                name: String(decoded.name || ''),
                catalogCodes: Array.isArray(decoded.codes) ? decoded.codes.map(String) : [],
                jti: String(decoded.jti),
                exp: Number(decoded.exp) || 0
            };
        } catch (_) {
            return null;
        }
    };

    const getEnvLimiterScope = (req) => (
        req?.testSession?.id ? `sb:${String(req.testSession.id)}` : 'formal'
    );

    const clearSandboxRateLimits = (testSessionId) => {
        pinRateLimiter.clearEnv(testSessionId);
        pairingRateLimiter.clearEnv(testSessionId);
    };

    const getRequestNowMs = (req) => (
        Number.isFinite(req?.effectiveNow) ? Number(req.effectiveNow) : Date.now()
    );

    const getTargetDb = (req) => req?.dataStore?.db || req?.stage1Db || mainDb;

    const getClientIp = (req) => String(req.ip || req.socket?.remoteAddress || 'unknown');

    const setKioskAuthCookie = (req, res, rawToken) => {
        const testSessionId = req?.testSession?.id || null;
        const cookieName = getKioskCookieNameForSession(testSessionId);
        res.cookie(cookieName, rawToken, {
            httpOnly: true,
            sameSite: 'lax',
            secure: shouldUseSecureAuthCookie(req),
            path: getCookiePath(req),
            maxAge: testSessionId ? 12 * 60 * 60 * 1000 : KIOSK_TOKEN_TTL_MS
        });
    };

    const clearKioskAuthCookie = (req, res, explicitTestSessionId = null) => {
        const testSessionId = explicitTestSessionId != null
            ? explicitTestSessionId
            : (req?.testSession?.id || null);
        const cookieName = getKioskCookieNameForSession(testSessionId || null);
        res.clearCookie(cookieName, {
            httpOnly: true,
            sameSite: 'lax',
            secure: shouldUseSecureAuthCookie(req),
            path: getCookiePath(req)
        });
    };

    const setStudentAuthCookie = (req, res, rawToken, sessionMode = 'personal') => {
        const testSessionId = req?.testSession?.id || null;
        const cookieName = getStudentCookieNameForSession(testSessionId);
        const options = {
            httpOnly: true,
            sameSite: 'lax',
            secure: shouldUseSecureAuthCookie(req),
            path: getCookiePath(req)
        };
        if (sessionMode !== 'shared_5m') {
            options.maxAge = testSessionId ? 12 * 60 * 60 * 1000 : STUDENT_PERSONAL_TTL_MS;
        }
        res.cookie(cookieName, rawToken, options);
    };

    const clearStudentAuthCookie = (req, res, explicitTestSessionId = null) => {
        const testSessionId = explicitTestSessionId != null
            ? explicitTestSessionId
            : (req?.testSession?.id || null);
        const cookieName = getStudentCookieNameForSession(testSessionId || null);
        res.clearCookie(cookieName, {
            httpOnly: true,
            sameSite: 'lax',
            secure: shouldUseSecureAuthCookie(req),
            path: getCookiePath(req)
        });
    };

    const clearSandboxTerminalCookies = (req, res, testSessionId) => {
        const cleanId = String(testSessionId || '').trim();
        if (!cleanId) return;
        clearKioskAuthCookie(req, res, cleanId);
        clearStudentAuthCookie(req, res, cleanId);
    };

    const setSsoStateCookie = (req, res, state) => {
        res.cookie(SSO_STATE_COOKIE_NAME, state, {
            httpOnly: true,
            sameSite: 'lax',
            secure: shouldUseSecureAuthCookie(req),
            path: getCookiePath(req),
            maxAge: 10 * 60 * 1000
        });
    };

    const clearSsoStateCookie = (req, res) => {
        res.clearCookie(SSO_STATE_COOKIE_NAME, {
            httpOnly: true,
            sameSite: 'lax',
            secure: shouldUseSecureAuthCookie(req),
            path: getCookiePath(req)
        });
    };

    const resolveOptionalSandboxForTerminal = (req, res, next) => {
        const rawSessionId = getSingleHeaderValue(req.headers['x-test-session'])
            || (typeof req.query?.testSession === 'string' ? req.query.testSession.trim() : '');
        if (!rawSessionId) {
            req.stage1Db = mainDb;
            req.testSession = null;
            req.effectiveNow = null;
            return next();
        }

        const sessionRow = mainDb.prepare(`
            SELECT id, user_id, status, sim_time_ms, time_speed, expires_at
            FROM test_sessions
            WHERE id = ?
        `).get(String(rawSessionId));

        if (!sessionRow || sessionRow.status !== 'active') {
            return res.status(404).json({
                error: '测试会话不存在或已失效',
                code: 'TEST_SESSION_INVALID'
            });
        }

        const expiresAtMs = parseSqlDateTimeMs(sessionRow.expires_at);
        if (expiresAtMs && expiresAtMs <= Date.now()) {
            sseHub?.disconnectTestSession?.(sessionRow.id);
            clearSandboxRateLimits(sessionRow.id);
            testSandboxManager.destroySessionSandbox(sessionRow.id);
            mainDb.prepare('DELETE FROM test_sessions WHERE id = ?').run(sessionRow.id);
            return res.status(410).json({
                error: '测试会话已过期',
                code: 'TEST_SESSION_EXPIRED'
            });
        }

        const sandboxDb = testSandboxManager.getSessionDb(sessionRow.id);
        if (!sandboxDb) {
            return res.status(404).json({
                error: '测试会话沙盒不存在',
                code: 'TEST_SESSION_INVALID'
            });
        }

        const rawNow = getSingleHeaderValue(req.headers['x-test-now']);
        if (rawNow !== undefined && rawNow !== null && rawNow !== '') {
            const parsedNow = Number(rawNow);
            if (!Number.isFinite(parsedNow)) {
                return res.status(400).json({
                    error: '测试时间参数无效',
                    code: 'TEST_NOW_INVALID'
                });
            }
            req.effectiveNow = parsedNow;
        } else if (Number.isFinite(Number(sessionRow.sim_time_ms))) {
            req.effectiveNow = Number(sessionRow.sim_time_ms);
        }

        req.testSession = {
            id: String(sessionRow.id),
            userId: Number(sessionRow.user_id)
        };
        req.stage1Db = sandboxDb;
        return next();
    };

    const loadRolesForEnrollment = (db, classId, enrollmentId) => {
        const rows = db.prepare(`
            SELECT cr.id, cr.name, cr.approval_required, cr.capabilities_json
            FROM enrollment_roles er
            INNER JOIN class_roles cr ON cr.id = er.role_id
            WHERE er.enrollment_id = ? AND cr.class_id = ?
            ORDER BY cr.name ASC
        `).all(enrollmentId, classId);

        return rows.map((row) => ({
            id: row.id,
            name: row.name,
            approvalRequired: Boolean(row.approval_required),
            capabilities: parseJsonSafe(row.capabilities_json, {}) || {}
        }));
    };

    const kioskDeviceMiddleware = (req, res, next) => {
        const rawToken = getKioskTokenFromRequest(req);
        if (!rawToken) {
            return res.status(401).json({
                error: '一体机尚未绑定班级，请先使用 6 位配对码配对',
                code: 'KIOSK_UNPAIRED'
            });
        }

        const targetDb = getTargetDb(req);
        const tokenHash = hashToken(rawToken);
        const row = targetDb.prepare(`
            SELECT
                kd.id AS device_id,
                kd.class_id AS device_class_id,
                kd.device_name,
                kd.revoked_at,
                c.id AS class_id,
                c.catalog_code,
                c.title AS class_title,
                c.grade_label,
                c.owner_teacher_id,
                c.terminal_mode,
                c.allow_kiosk_self_service,
                c.tablet_session_mode,
                c.kiosk_playlist_json,
                c.config_json
            FROM kiosk_devices kd
            INNER JOIN classes c ON c.id = kd.class_id
            WHERE kd.token_hash = ? AND kd.revoked_at IS NULL
            LIMIT 1
        `).get(tokenHash);

        if (!row) {
            return res.status(401).json({
                error: '一体机设备凭据已失效或被吊销，请重新配对',
                code: 'KIOSK_UNPAIRED'
            });
        }

        try {
            targetDb.prepare('UPDATE kiosk_devices SET last_seen_at = CURRENT_TIMESTAMP WHERE id = ?').run(row.device_id);
        } catch (_) {
            // ignore non-fatal heartbeat update errors
        }

        req.kioskDevice = {
            id: row.device_id,
            classId: row.class_id,
            deviceName: row.device_name
        };
        req.kioskClass = {
            id: row.class_id,
            catalogCode: row.catalog_code || null,
            title: row.class_title,
            gradeLabel: row.grade_label || null,
            ownerTeacherId: Number(row.owner_teacher_id),
            terminalMode: row.terminal_mode || 'hybrid',
            allowKioskSelfService: Boolean(row.allow_kiosk_self_service),
            tabletSessionMode: row.tablet_session_mode || 'personal',
            kioskPlaylist: parseJsonSafe(row.kiosk_playlist_json, []),
            config: parseJsonSafe(row.config_json, {}) || {}
        };
        req.terminalContext = {
            terminalType: 'kiosk',
            actorType: 'kiosk_anonymous',
            isPublicView: true,
            kioskDeviceId: row.device_id,
            classId: row.class_id,
            enrollmentId: null,
            roles: []
        };
        return next();
    };

    const createKioskActorSession = ({
        db,
        kioskDeviceId,
        classId,
        enrollmentId,
        actorScope,
        nowMs = Date.now()
    }) => {
        const isOfficer = actorScope === 'officer';
        const idleTimeoutMs = isOfficer ? KIOSK_OFFICER_IDLE_MS : KIOSK_SELF_SERVICE_WINDOW_MS;
        const expiresAtMs = nowMs + (isOfficer ? KIOSK_OFFICER_HARD_TTL_MS : KIOSK_SELF_SERVICE_WINDOW_MS);
        const sessionId = `kas_${crypto.randomBytes(12).toString('hex')}`;
        const rawActorToken = `kat_${crypto.randomBytes(24).toString('hex')}`;

        db.prepare(`
            INSERT INTO kiosk_actor_sessions (
                id, kiosk_device_id, class_id, enrollment_id, actor_scope,
                token_hash, idle_timeout_ms, last_seen_at_ms, expires_at_ms, revoked_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
        `).run(
            sessionId,
            kioskDeviceId,
            classId,
            enrollmentId,
            actorScope,
            hashToken(rawActorToken),
            idleTimeoutMs,
            nowMs,
            expiresAtMs
        );

        return {
            sessionId,
            actorToken: rawActorToken,
            idleTimeoutMs,
            expiresAtMs
        };
    };

    const requireKioskActorMiddleware = (expectedScope) => (req, res, next) => {
        const rawActorToken = getKioskActorTokenFromRequest(req);
        if (!rawActorToken) {
            return res.status(401).json({
                error: '请先输入个人 PIN 码解锁登记台',
                code: 'KIOSK_ACTOR_REQUIRED'
            });
        }

        const targetDb = getTargetDb(req);
        const nowMs = getRequestNowMs(req);
        const row = targetDb.prepare(`
            SELECT
                kas.id,
                kas.kiosk_device_id,
                kas.class_id,
                kas.enrollment_id,
                kas.actor_scope,
                kas.idle_timeout_ms,
                kas.last_seen_at_ms,
                kas.expires_at_ms,
                kas.revoked_at_ms,
                ce.status AS enrollment_status,
                ce.student_account_id,
                ce.profile_json,
                sa.name AS student_name,
                sa.student_no,
                ce.pin_hash
            FROM kiosk_actor_sessions kas
            INNER JOIN class_enrollments ce ON ce.id = kas.enrollment_id
            INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
            WHERE kas.token_hash = ?
            LIMIT 1
        `).get(hashToken(rawActorToken));

        if (!row || row.revoked_at_ms != null) {
            return res.status(401).json({
                error: '临时操作票据已失效，请重新刷 PIN 解锁',
                code: 'KIOSK_ACTOR_INVALID'
            });
        }

        if (row.kiosk_device_id !== req.kioskDevice?.id || row.class_id !== req.kioskClass?.id) {
            return res.status(403).json({
                error: '操作票据与当前一体机设备不匹配',
                code: 'KIOSK_ACTOR_MISMATCH'
            });
        }

        if (row.actor_scope !== expectedScope) {
            return res.status(403).json({
                error: '当前解锁身份不支持该操作',
                code: 'KIOSK_ACTOR_SCOPE_MISMATCH'
            });
        }

        if (row.enrollment_status !== 'active') {
            targetDb.prepare('UPDATE kiosk_actor_sessions SET revoked_at_ms = ? WHERE id = ?').run(nowMs, row.id);
            return res.status(401).json({
                error: '学生不在本班在籍名单中',
                code: 'ENROLLMENT_INACTIVE'
            });
        }

        const idleElapsed = nowMs - Number(row.last_seen_at_ms || 0);
        if (nowMs > Number(row.expires_at_ms || 0) || idleElapsed > Number(row.idle_timeout_ms || 0)) {
            targetDb.prepare('UPDATE kiosk_actor_sessions SET revoked_at_ms = ? WHERE id = ?').run(nowMs, row.id);
            return res.status(401).json({
                error: '超时已自动锁屏，请重新输入个人 PIN 解锁',
                code: 'KIOSK_ACTOR_EXPIRED'
            });
        }

        let roles = [];
        const terminalCaps = resolveTerminalCapabilities({
            terminalMode: req.kioskClass?.terminalMode,
            allowKioskSelfService: req.kioskClass?.allowKioskSelfService
        });
        if (expectedScope === 'officer') {
            if (!terminalCaps.kioskOfficerEnabled) {
                return res.status(403).json({
                    error: '本班当前为纯平板协同模式，已关闭一体机班委抽屉',
                    code: 'KIOSK_OFFICER_DISABLED'
                });
            }
            roles = loadRolesForEnrollment(targetDb, row.class_id, row.enrollment_id);
            if (roles.length === 0) {
                return res.status(403).json({
                    error: '当前学生未持有班委授权岗位',
                    code: 'OFFICER_ROLE_REQUIRED'
                });
            }
            targetDb.prepare('UPDATE kiosk_actor_sessions SET last_seen_at_ms = ? WHERE id = ?').run(nowMs, row.id);
        } else if (expectedScope === 'self_service') {
            if (!terminalCaps.kioskSelfServiceEnabled) {
                return res.status(403).json({
                    error: req.kioskClass?.terminalMode === 'tablet_first'
                        ? '本班当前为纯平板协同模式，已关闭一体机自助窗口'
                        : '班主任未开启一体机学生自助窗口',
                    code: 'KIOSK_SELF_SERVICE_DISABLED'
                });
            }
        }

        const profile = parseJsonSafe(row.profile_json, {}) || {};
        req.kioskActor = {
            sessionId: row.id,
            actorScope: row.actor_scope,
            enrollmentId: row.enrollment_id,
            studentAccountId: row.student_account_id,
            studentName: row.student_name,
            studentNo: row.student_no || null,
            legacyId: profile.legacyId !== undefined ? profile.legacyId : row.student_account_id,
            legacyIdType: profile.legacyIdType || 'string',
            roles,
            idleTimeoutMs: Number(row.idle_timeout_ms),
            expiresAtMs: Number(row.expires_at_ms)
        };
        req.terminalContext = {
            ...req.terminalContext,
            terminalType: 'kiosk',
            isPublicView: true,
            actorType: expectedScope === 'officer' ? 'student_officer' : 'student',
            enrollmentId: row.enrollment_id,
            roles
        };
        return next();
    };

    const createStudentSession = ({
        db,
        studentAccountId,
        enrollmentId,
        classId,
        sessionMode = 'personal',
        authMethod = 'pin',
        pinHash,
        nowMs = Date.now()
    }) => {
        const normalizedMode = sessionMode === 'shared_5m' ? 'shared_5m' : 'personal';
        const normalizedAuthMethod = authMethod === 'campus_sso'
            ? 'campus_sso'
            : (authMethod === 'sso' ? 'sso' : 'pin');
        const ttlMs = normalizedMode === 'shared_5m' ? STUDENT_SHARED_HARD_TTL_MS : STUDENT_PERSONAL_TTL_MS;
        const expiresAtMs = nowMs + ttlMs;
        const sessionId = `sts_${crypto.randomBytes(12).toString('hex')}`;
        const rawToken = `st_${crypto.randomBytes(24).toString('hex')}`;
        const pinFingerprint = computePinFingerprint(pinHash);

        db.prepare(`
            INSERT INTO student_sessions (
                id, student_account_id, enrollment_id, class_id, session_mode, auth_method,
                token_hash, pin_fingerprint, last_seen_at_ms, expires_at_ms, revoked_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
        `).run(
            sessionId,
            studentAccountId,
            enrollmentId,
            classId,
            normalizedMode,
            normalizedAuthMethod,
            hashToken(rawToken),
            pinFingerprint,
            nowMs,
            expiresAtMs
        );

        return {
            sessionId,
            token: rawToken,
            expiresAtMs,
            sessionMode: normalizedMode,
            authMethod: normalizedAuthMethod
        };
    };

    const studentAuthMiddleware = (req, res, next) => {
        const rawToken = getStudentTokenFromRequest(req);
        if (!rawToken) {
            return res.status(401).json({
                error: '未登录学生端，请先选择班级与姓名登录',
                code: 'STUDENT_AUTH_REQUIRED'
            });
        }

        const targetDb = getTargetDb(req);
        const nowMs = getRequestNowMs(req);
        const row = targetDb.prepare(`
            SELECT
                ss.id AS session_id,
                ss.student_account_id,
                ss.enrollment_id,
                ss.class_id,
                ss.session_mode,
                ss.auth_method,
                ss.pin_fingerprint,
                ss.last_seen_at_ms,
                ss.expires_at_ms,
                ss.revoked_at_ms,
                ce.status AS enrollment_status,
                ce.group_id,
                ce.dorm_id,
                ce.seat_or_no,
                ce.zizai,
                ce.penalty,
                ce.balance,
                ce.profile_json,
                ce.avatar_json,
                sa.name AS student_name,
                sa.student_no,
                sa.sso_uid,
                ce.pin_hash,
                ce.must_change_pin,
                c.title AS class_title,
                c.grade_label,
                c.catalog_code,
                c.terminal_mode,
                c.tablet_session_mode,
                c.allow_kiosk_self_service,
                c.config_json
            FROM student_sessions ss
            INNER JOIN class_enrollments ce ON ce.id = ss.enrollment_id
            INNER JOIN student_accounts sa ON sa.id = ss.student_account_id
            INNER JOIN classes c ON c.id = ss.class_id
            WHERE ss.token_hash = ?
            LIMIT 1
        `).get(hashToken(rawToken));

        if (!row || row.revoked_at_ms != null) {
            clearStudentAuthCookie(req, res);
            return res.status(401).json({
                error: '学生登录会话已失效，请重新登录',
                code: 'STUDENT_SESSION_EXPIRED'
            });
        }

        const currentFingerprint = computePinFingerprint(row.pin_hash);
        if (row.enrollment_status !== 'active' || row.pin_fingerprint !== currentFingerprint) {
            targetDb.prepare('UPDATE student_sessions SET revoked_at_ms = ? WHERE id = ?').run(nowMs, row.session_id);
            clearStudentAuthCookie(req, res);
            return res.status(401).json({
                error: '登录凭据已变更或已失效，请重新登录',
                code: 'STUDENT_SESSION_EXPIRED'
            });
        }

        const effectiveMode = row.tablet_session_mode === 'shared_5m' || row.session_mode === 'shared_5m'
            ? 'shared_5m'
            : 'personal';
        const idleLimitMs = effectiveMode === 'shared_5m' ? STUDENT_SHARED_IDLE_MS : STUDENT_PERSONAL_TTL_MS;
        const idleElapsed = nowMs - Number(row.last_seen_at_ms || 0);

        if (nowMs > Number(row.expires_at_ms || 0) || (effectiveMode === 'shared_5m' && idleElapsed > idleLimitMs)) {
            targetDb.prepare('UPDATE student_sessions SET revoked_at_ms = ? WHERE id = ?').run(nowMs, row.session_id);
            clearStudentAuthCookie(req, res);
            return res.status(401).json({
                error: effectiveMode === 'shared_5m'
                    ? '公用平板超过 5 分钟未操作，已自动退出登录'
                    : '学生登录已过期，请重新登录',
                code: 'STUDENT_SESSION_EXPIRED'
            });
        }

        targetDb.prepare('UPDATE student_sessions SET last_seen_at_ms = ? WHERE id = ?').run(nowMs, row.session_id);

        const roles = loadRolesForEnrollment(targetDb, row.class_id, row.enrollment_id);
        const profile = parseJsonSafe(row.profile_json, {}) || {};

        req.studentSession = {
            id: row.session_id,
            sessionMode: effectiveMode,
            authMethod: row.auth_method === 'campus_sso' ? 'campus_sso' : (row.auth_method === 'sso' ? 'sso' : 'pin'),
            lastSeenAtMs: nowMs,
            expiresAtMs: Number(row.expires_at_ms),
            idleTimeoutMs: effectiveMode === 'shared_5m' ? STUDENT_SHARED_IDLE_MS : null
        };
        req.student = {
            accountId: row.student_account_id,
            enrollmentId: row.enrollment_id,
            classId: row.class_id,
            name: row.student_name,
            studentNo: row.student_no || null,
            ssoUid: row.sso_uid || null,
            mustChangePin: Boolean(row.must_change_pin),
            hasPin: Boolean(row.pin_hash),
            groupId: row.group_id || null,
            dormId: row.dorm_id || null,
            seatOrNo: row.seat_or_no || null,
            zizai: Number(row.zizai) || 0,
            penalty: Number(row.penalty) || 0,
            balance: Number(row.balance) || 0,
            legacyId: profile.legacyId !== undefined ? profile.legacyId : row.student_account_id,
            legacyIdType: profile.legacyIdType || 'string',
            avatar: parseJsonSafe(row.avatar_json, {}) || {},
            roles
        };
        req.studentClass = {
            id: row.class_id,
            title: row.class_title,
            gradeLabel: row.grade_label || null,
            catalogCode: row.catalog_code || null,
            terminalMode: row.terminal_mode || 'hybrid',
            tabletSessionMode: row.tablet_session_mode || 'personal',
            allowKioskSelfService: Boolean(row.allow_kiosk_self_service),
            config: parseJsonSafe(row.config_json, {}) || {}
        };
        req.terminalContext = {
            terminalType: 'student_tablet',
            actorType: roles.length > 0 ? 'student_officer' : 'student',
            isPublicView: false,
            classId: row.class_id,
            enrollmentId: row.enrollment_id,
            roles
        };
        return next();
    };

    const requirePinChangedMiddleware = (req, res, next) => {
        if (req.studentSession?.authMethod === 'pin' && req.student?.mustChangePin === true) {
            return res.status(403).json({
                error: '当前仍为初始 PIN 码，请先修改个人 PIN 后再继续操作',
                code: 'PIN_CHANGE_REQUIRED'
            });
        }
        return next();
    };

    const verifyPinWithRateLimit = ({ db, scope, classId, enrollmentId, pin, req, nowMs }) => {
        void nowMs;
        const ip = getClientIp(req);
        const envScope = getEnvLimiterScope(req);
        const row = db.prepare(`
            SELECT
                ce.id AS enrollment_id,
                ce.class_id,
                ce.status AS enrollment_status,
                ce.student_account_id,
                sa.name AS student_name,
                ce.pin_hash,
                ce.must_change_pin
            FROM class_enrollments ce
            INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
            WHERE ce.id = ? AND ce.class_id = ?
            LIMIT 1
        `).get(enrollmentId, classId);

        if (!row || row.enrollment_status !== 'active') {
            const unknownKey = `${envScope}:unknown:${ip}`;
            const lockUnknown = pinRateLimiter.checkLocked(unknownKey);
            if (lockUnknown.locked) {
                return {
                    ok: false,
                    status: 429,
                    code: 'PIN_LOCKED',
                    retryAfterSec: lockUnknown.retryAfterSec,
                    error: `PIN 连续输错次数过多，请 ${lockUnknown.retryAfterSec} 秒后再试`
                };
            }
            pinRateLimiter.recordFailure(unknownKey);
            return {
                ok: false,
                status: 404,
                code: 'STUDENT_NOT_FOUND',
                error: '未找到本班在籍学生'
            };
        }

        // Per-enrollment & environment-scoped key shared across student_login, kiosk_officer, and kiosk_self_service
        const key = `${envScope}:enr:${row.enrollment_id}`;
        const lockState = pinRateLimiter.checkLocked(key);
        if (lockState.locked) {
            return {
                ok: false,
                status: 429,
                code: 'PIN_LOCKED',
                retryAfterSec: lockState.retryAfterSec,
                error: `PIN 连续输错次数过多，请 ${lockState.retryAfterSec} 秒后再试`
            };
        }

        if (!row.pin_hash) {
            return {
                ok: false,
                status: 403,
                code: 'PIN_NOT_CONFIGURED',
                error: '尚未设置个人 PIN 码，请联系班主任在教师端初始化'
            };
        }

        const rawPin = String(pin || '').trim();
        if (!isValidPinFormat(rawPin) || !verifyPassword(rawPin, row.pin_hash)) {
            const failure = pinRateLimiter.recordFailure(key);
            if (failure.locked) {
                return {
                    ok: false,
                    status: 429,
                    code: 'PIN_LOCKED',
                    retryAfterSec: failure.retryAfterSec,
                    error: `PIN 错误次数过多，已锁定 ${failure.retryAfterSec} 秒`
                };
            }
            return {
                ok: false,
                status: 401,
                code: 'INVALID_PIN',
                error: '个人 PIN 码错误'
            };
        }

        pinRateLimiter.clear(key);
        void scope;
        return {
            ok: true,
            enrollment: row
        };
    };

    const consumeSsoReplayJti = ({ replayKey, expiresAtMs, nowMs }) => {
        const result = mainDb.transaction(() => {
            mainDb.prepare('DELETE FROM sso_consumed_tokens WHERE expires_at_ms <= ?').run(nowMs);
            return mainDb.prepare(`
                INSERT OR IGNORE INTO sso_consumed_tokens (replay_key, expires_at_ms, consumed_at_ms)
                VALUES (?, ?, ?)
            `).run(replayKey, expiresAtMs, nowMs);
        })();
        return result.changes > 0;
    };

    const verifyCampusSsoToken = ({ db, token, expectedRole = null, expectedNonce = null }) => {
        const realNowMs = Date.now();
        const realNowSec = Math.floor(realNowMs / 1000);
        const deployment = getDeploymentSettings(mainDb);
        const ssoConfig = isPlainObject(deployment.settings?.sso) ? deployment.settings.sso : {};
        if (deployment.mode !== 'school' || ssoConfig.enabled !== true) {
            return {
                ok: false,
                status: 403,
                code: 'SSO_NOT_ENABLED',
                error: '当前部署未启用校园统一认证'
            };
        }

        const secret = String(ssoConfig.sharedSecret || process.env.CLASSMANAGER_SSO_SECRET || '').trim();
        if (secret.length < 16) {
            return {
                ok: false,
                status: 403,
                code: 'SSO_NOT_ENABLED',
                error: '校园统一认证共享密钥未正确配置'
            };
        }

        const rawToken = String(token || '').trim();
        if (!rawToken) {
            return {
                ok: false,
                status: 400,
                code: 'SSO_TOKEN_REQUIRED',
                error: '缺少统一认证凭据'
            };
        }

        const verifyOpts = {
            algorithms: ['HS256'],
            clockTimestamp: realNowSec
        };
        if (typeof ssoConfig.issuer === 'string' && ssoConfig.issuer.trim()) {
            verifyOpts.issuer = ssoConfig.issuer.trim();
        }
        if (typeof ssoConfig.audience === 'string' && ssoConfig.audience.trim()) {
            verifyOpts.audience = ssoConfig.audience.trim();
        }

        let decoded;
        try {
            decoded = jwt.verify(rawToken, secret, verifyOpts);
        } catch (err) {
            return {
                ok: false,
                status: 401,
                code: 'SSO_TOKEN_INVALID',
                error: '统一认证凭据无效或已过期'
            };
        }

        if (
            !isPlainObject(decoded)
            || typeof decoded.iat !== 'number' || !Number.isFinite(decoded.iat)
            || typeof decoded.exp !== 'number' || !Number.isFinite(decoded.exp)
        ) {
            return {
                ok: false,
                status: 401,
                code: 'SSO_TOKEN_INVALID',
                error: '统一认证凭据缺少合法的时间戳声明 (iat/exp)'
            };
        }

        if (decoded.iat > realNowSec + 60) {
            return {
                ok: false,
                status: 401,
                code: 'SSO_TOKEN_INVALID',
                error: '统一认证凭据签发时间无效'
            };
        }

        const lifetimeSec = decoded.exp - decoded.iat;
        if (lifetimeSec <= 0 || lifetimeSec > 600) {
            return {
                ok: false,
                status: 401,
                code: 'SSO_TOKEN_INVALID',
                error: '统一认证凭据有效期不合法（须为 1~600 秒）'
            };
        }

        const rawJti = typeof decoded.jti === 'string' ? decoded.jti.trim() : '';
        if (!rawJti) {
            return {
                ok: false,
                status: 401,
                code: 'SSO_TOKEN_INVALID',
                error: '统一认证凭据缺少一次性防重放标识 (jti)'
            };
        }

        const claimRole = String(decoded.role || 'student').trim().toLowerCase();
        if (expectedRole && claimRole !== expectedRole) {
            return {
                ok: false,
                status: 403,
                code: 'SSO_ROLE_MISMATCH',
                error: '当前认证身份与目标终端角色不匹配'
            };
        }

        const ssoUid = String(decoded.sub || decoded.ssoUid || decoded.uid || '').trim();
        const name = String(decoded.name || decoded.displayName || '').trim();
        if (!ssoUid) {
            return {
                ok: false,
                status: 400,
                code: 'SSO_TOKEN_INVALID',
                error: '统一认证凭据缺少用户标识'
            };
        }

        if (db !== mainDb) {
            return {
                ok: false,
                status: 403,
                code: 'SSO_SANDBOX_FORBIDDEN',
                error: '校园统一认证仅支持在正式环境执行'
            };
        }

        if (expectedNonce) {
            const incomingNonce = typeof decoded.nonce === 'string' ? decoded.nonce : '';
            const nonceValid = Boolean(
                incomingNonce.length === expectedNonce.length
                && crypto.timingSafeEqual(Buffer.from(incomingNonce, 'utf8'), Buffer.from(expectedNonce, 'utf8'))
            );
            if (!nonceValid) {
                return {
                    ok: false,
                    status: 401,
                    code: 'SSO_NONCE_MISMATCH',
                    error: '统一认证凭据 nonce 校验失败'
                };
            }
        }

        const issuerScope = String(decoded.iss || ssoConfig.issuer || 'default').trim();
        const replayKey = `${issuerScope}:${rawJti}`;
        const expiresAtMs = Math.floor(decoded.exp * 1000) + 5000;
        const consumed = consumeSsoReplayJti({ replayKey, expiresAtMs, nowMs: realNowMs });
        if (!consumed) {
            return {
                ok: false,
                status: 401,
                code: 'SSO_TOKEN_REPLAYED',
                error: '统一认证凭据已被使用，请重新登录'
            };
        }

        if (claimRole === 'teacher') {
            let user = mainDb.prepare("SELECT id, username, email, role, created_at, sso_uid FROM users WHERE sso_uid = ? AND role = 'user' LIMIT 1").get(ssoUid);

            if (!user && ssoConfig.autoProvisionTeachers === true) {
                const baseUsername = String(decoded.username || ssoUid).replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 16) || 'teacher';
                let finalUsername = baseUsername;
                let suffix = 1;
                while (mainDb.prepare('SELECT id FROM users WHERE lower(trim(username)) = lower(?)').get(finalUsername)) {
                    finalUsername = `${baseUsername.slice(0, 12)}_${suffix}`;
                    suffix += 1;
                }
                const placeholderHash = hashPassword(crypto.randomBytes(16).toString('hex'));
                const created = mainDb.transaction(() => {
                    const res = mainDb.prepare(`
                        INSERT INTO users (username, password_hash, email, role, sso_uid)
                        VALUES (?, ?, ?, 'user', ?)
                    `).run(finalUsername, placeholderHash, decoded.email || null, ssoUid);
                    const newUser = mainDb.prepare('SELECT id, username, email, role, created_at, sso_uid FROM users WHERE id = ?').get(res.lastInsertRowid);
                    if (typeof ensureClassForUser === 'function') {
                        ensureClassForUser(mainDb, newUser.id, {
                            title: name ? `${name}的班级` : `${newUser.username}的班级`
                        });
                    }
                    return newUser;
                })();
                user = created;
            }

            if (!user) {
                const unboundCatalogCodes = Array.from(new Set([
                    ...(typeof decoded.catalogCode === 'string' && decoded.catalogCode.trim() ? [decoded.catalogCode.trim()] : []),
                    ...(Array.isArray(decoded.catalogCodes)
                        ? decoded.catalogCodes.map((c) => String(c || '').trim()).filter(Boolean)
                        : [])
                ]));
                return {
                    ok: false,
                    status: 404,
                    code: 'SSO_TEACHER_NOT_BOUND',
                    error: '该校园账号尚未绑定本系统教师账号，请输入您原有系统账号的用户名和密码完成绑定，或联系管理员协助绑定',
                    bindTicket: createSsoBindTicket({ ssoUid, name, catalogCodes: unboundCatalogCodes })
                };
            }

            const latestCatalogCodes = Array.from(new Set([
                ...(typeof decoded.catalogCode === 'string' && decoded.catalogCode.trim() ? [decoded.catalogCode.trim()] : []),
                ...(Array.isArray(decoded.catalogCodes)
                    ? decoded.catalogCodes.map((c) => String(c || '').trim()).filter(Boolean)
                    : [])
            ]));
            if (latestCatalogCodes.length > 0) {
                mainDb.prepare(`
                    INSERT INTO school_staff_roles (teacher_id, role, scope_json)
                    VALUES (?, 'homeroom_catalog', ?)
                    ON CONFLICT(teacher_id, role) DO UPDATE SET scope_json = excluded.scope_json
                `).run(user.id, JSON.stringify({ catalogCodes: latestCatalogCodes }));
            } else {
                mainDb.prepare(
                    "DELETE FROM school_staff_roles WHERE teacher_id = ? AND role = 'homeroom_catalog'"
                ).run(user.id);
            }

            mainDb.prepare('UPDATE users SET last_login = CURRENT_TIMESTAMP WHERE id = ?').run(user.id);
            const accessToken = generateAccessToken(user);
            return {
                ok: true,
                role: 'teacher',
                user,
                accessToken
            };
        }

        // Student SSO flow (Scenario A & B)
        const catalogCode = String(decoded.catalogCode || decoded.classCode || '').trim();
        const studentNo = decoded.studentNo != null ? String(decoded.studentNo).trim() : '';
        if (!catalogCode) {
            return {
                ok: false,
                status: 400,
                code: 'SSO_CATALOG_REQUIRED',
                error: '统一认证凭据缺少班级目录编号 (catalogCode)'
            };
        }

        const cls = db.prepare(`
            SELECT id, catalog_code, title, grade_label, tablet_session_mode
            FROM classes
            WHERE catalog_code = ?
            LIMIT 1
        `).get(catalogCode);

        if (!cls) {
            const catalogEntry = db.prepare('SELECT display_name, grade_name, class_name FROM school_class_catalog WHERE catalog_code = ? LIMIT 1').get(catalogCode);
            const label = catalogEntry?.display_name || catalogCode;
            return {
                ok: false,
                status: 404,
                code: 'CLASS_NOT_CLAIMED',
                catalogCode,
                classDisplayName: label,
                error: `你所在的班级（${label}）暂未开通班级管理系统，请联系班主任开通`
            };
        }

        // Scenario A: look up existing enrollment strictly by sso_uid, or verified unbound student_no
        let matched = db.prepare(`
            SELECT ce.id AS enrollment_id, ce.status, ce.student_account_id, ce.pin_hash, sa.sso_uid, sa.student_no, sa.name
            FROM class_enrollments ce
            INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
            WHERE ce.class_id = ? AND sa.sso_uid = ?
            LIMIT 1
        `).get(cls.id, ssoUid);

        if (!matched && studentNo) {
            matched = db.prepare(`
                SELECT ce.id AS enrollment_id, ce.status, ce.student_account_id, ce.pin_hash, sa.sso_uid, sa.student_no, sa.name
                FROM class_enrollments ce
                INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
                WHERE ce.class_id = ? AND sa.student_no = ?
                LIMIT 1
            `).get(cls.id, studentNo);
        }

        if (matched) {
            if (matched.sso_uid && matched.sso_uid !== ssoUid) {
                return {
                    ok: false,
                    status: 409,
                    code: 'SSO_IDENTITY_CONFLICT',
                    error: '该学号已绑定其他校园统一认证身份，请联系班主任核对名单'
                };
            }
            const uidConflict = db.prepare('SELECT id FROM student_accounts WHERE sso_uid = ? AND id != ?').get(ssoUid, matched.student_account_id);
            if (uidConflict) {
                return {
                    ok: false,
                    status: 409,
                    code: 'SSO_IDENTITY_CONFLICT',
                    error: '该校园统一认证身份已关联其他学生档案，请联系班主任核对'
                };
            }
        }

        if (matched && matched.status === 'active') {
            db.transaction(() => {
                if (!matched.sso_uid) {
                    db.prepare('UPDATE student_accounts SET sso_uid = ?, last_sso_catalog_code = ? WHERE id = ?')
                        .run(ssoUid, catalogCode, matched.student_account_id);
                } else {
                    db.prepare('UPDATE student_accounts SET last_sso_catalog_code = ? WHERE id = ?')
                        .run(catalogCode, matched.student_account_id);
                }
                if (studentNo && !matched.student_no) {
                    const noConflict = db.prepare('SELECT id FROM student_accounts WHERE student_no = ? AND id != ?').get(studentNo, matched.student_account_id);
                    if (!noConflict) {
                        db.prepare('UPDATE student_accounts SET student_no = ? WHERE id = ?').run(studentNo, matched.student_account_id);
                    }
                }
            })();

            return {
                ok: true,
                role: 'student',
                status: 'authenticated',
                classId: cls.id,
                className: cls.title,
                tabletSessionMode: cls.tablet_session_mode || 'personal',
                enrollmentId: matched.enrollment_id,
                studentAccountId: matched.student_account_id,
                pinHash: matched.pin_hash || null
            };
        }

        if (matched && matched.status === 'pending') {
            return {
                ok: true,
                role: 'student',
                status: 'pending_approval',
                code: 'ENROLLMENT_PENDING',
                classId: cls.id,
                className: cls.title,
                enrollmentId: matched.enrollment_id,
                message: `你的入班申请（${cls.title}）正在等待班主任确认`
            };
        }

        // Scenario B: create or reuse student_account without crossing conflicting sso_uid
        const existingByNo = studentNo
            ? db.prepare('SELECT id, name, student_no, sso_uid FROM student_accounts WHERE student_no = ? LIMIT 1').get(studentNo)
            : null;
        if (existingByNo && existingByNo.sso_uid && existingByNo.sso_uid !== ssoUid) {
            return {
                ok: false,
                status: 409,
                code: 'SSO_IDENTITY_CONFLICT',
                error: '该学号已绑定其他校园统一认证身份，请联系班主任核对'
            };
        }

        const pendingResult = db.transaction(() => {
            let account = db.prepare('SELECT id, name, student_no, sso_uid FROM student_accounts WHERE sso_uid = ? LIMIT 1').get(ssoUid);
            if (!account && existingByNo) {
                account = existingByNo;
                if (!account.sso_uid) {
                    db.prepare('UPDATE student_accounts SET sso_uid = ? WHERE id = ?').run(ssoUid, account.id);
                }
            }

            if (!account) {
                const accountId = `acc_sso_${crypto.randomBytes(8).toString('hex')}`;
                const safeStudentNo = studentNo && !db.prepare('SELECT id FROM student_accounts WHERE student_no = ?').get(studentNo)
                    ? studentNo
                    : null;
                db.prepare(`
                    INSERT INTO student_accounts (id, student_no, sso_uid, name, pin_hash, must_change_pin, last_sso_catalog_code)
                    VALUES (?, ?, ?, ?, NULL, 1, ?)
                `).run(accountId, safeStudentNo, ssoUid, name || studentNo || ssoUid, catalogCode);
                account = { id: accountId, name: name || studentNo || ssoUid };
            } else {
                db.prepare('UPDATE student_accounts SET last_sso_catalog_code = ? WHERE id = ?').run(catalogCode, account.id);
            }

            const existingEnroll = db.prepare('SELECT id, status FROM class_enrollments WHERE class_id = ? AND student_account_id = ?')
                .get(cls.id, account.id);
            if (existingEnroll) {
                if (existingEnroll.status === 'archived') {
                    db.prepare("UPDATE class_enrollments SET status = 'pending', archived_at = NULL WHERE id = ?").run(existingEnroll.id);
                }
                return { enrollmentId: existingEnroll.id };
            }

            const enrollmentId = `enr_${cls.id}_sso_${crypto.randomBytes(6).toString('hex')}`;
            const profileJson = JSON.stringify({
                legacyId: enrollmentId,
                legacyIdType: 'string',
                hasId: true,
                hasName: true,
                hasZizai: true,
                hasBalance: true,
                hasPenalty: true,
                hasStudentNo: Boolean(studentNo),
                rawStudentNo: studentNo || undefined,
                sortOrder: 999999,
                extraFields: {}
            });
            db.prepare(`
                INSERT INTO class_enrollments (
                    id, class_id, student_account_id, status,
                    zizai, penalty, balance, profile_json, avatar_json
                ) VALUES (?, ?, ?, 'pending', 0, 0, 0, ?, '{}')
            `).run(enrollmentId, cls.id, account.id, profileJson);
            return { enrollmentId };
        })();

        return {
            ok: true,
            role: 'student',
            status: 'pending_approval',
            code: 'ENROLLMENT_PENDING',
            classId: cls.id,
            className: cls.title,
            enrollmentId: pendingResult.enrollmentId,
            message: `已向 ${cls.title} 提交入班申请，请联系班主任在教师端确认入班`
        };
    };

    return {
        pinRateLimiter,
        pairingRateLimiter,
        getEnvLimiterScope,
        clearSandboxRateLimits,
        clearSandboxTerminalCookies,
        createSignedSsoStateToken,
        verifySignedSsoStateToken,
        getClientIp,
        getRequestNowMs,
        getTargetDb,
        setKioskAuthCookie,
        clearKioskAuthCookie,
        setStudentAuthCookie,
        clearStudentAuthCookie,
        setSsoStateCookie,
        clearSsoStateCookie,
        resolveOptionalSandboxForTerminal,
        loadRolesForEnrollment,
        kioskDeviceMiddleware,
        createKioskActorSession,
        requireKioskActorMiddleware,
        createStudentSession,
        studentAuthMiddleware,
        requirePinChangedMiddleware,
        verifyPinWithRateLimit,
        verifyCampusSsoToken,
        verifySsoBindTicket,
        consumeSsoReplayJti
    };
};

module.exports = {
    KIOSK_TOKEN_COOKIE_NAME,
    STUDENT_TOKEN_COOKIE_NAME,
    SSO_STATE_COOKIE_NAME,
    KIOSK_OFFICER_IDLE_MS,
    KIOSK_SELF_SERVICE_WINDOW_MS,
    STUDENT_SHARED_IDLE_MS,
    hashToken,
    isValidPinFormat,
    resolveTerminalCapabilities,
    computePinFingerprint,
    parseCookies,
    getKioskCookieNameForSession,
    getStudentCookieNameForSession,
    getKioskTokenFromRequest,
    getKioskActorTokenFromRequest,
    getStudentTokenFromRequest,
    hasKioskCredential,
    rejectKioskPrivacy,
    kioskPrivacyBlockHandler,
    deviceFirewallForStudentPrivacy,
    revokeSessionsForEnrollment,
    revokeSessionsForStudentAccount,
    createTerminalAuthHelpers
};
