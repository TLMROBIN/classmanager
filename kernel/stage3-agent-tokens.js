const crypto = require('crypto');
const { hashToken } = require('./terminal-auth');

const OPERATOR_TOKEN_SCOPES = Object.freeze([
    'students:read',
    'points:adjust',
    'points:set',
    'custom-register:write',
    'growth:read'
]);

const PLUGIN_DEV_SCOPES = Object.freeze(['plugin:dev']);
const MAX_AGENT_TOKEN_DELTA = 50;
const DEFAULT_PLUGIN_DEV_TTL_HOURS = 2;
const MAX_PLUGIN_DEV_TTL_HOURS = 24;

const OPERATOR_SCOPE_SET = new Set(OPERATOR_TOKEN_SCOPES);
const AGENT_TOKEN_PREFIX = 'cm_agt_';
const DEV_TOKEN_PREFIX = 'cm_dev_';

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

const resolveNowMs = (getRequestNow, req) => {
    if (typeof getRequestNow === 'function') {
        const res = getRequestNow(req);
        if (res instanceof Date) return res.getTime();
        if (Number.isFinite(Number(res))) return Number(res);
    }
    if (Number.isFinite(req?.effectiveNow)) {
        return Number(req.effectiveNow);
    }
    return Date.now();
};

const getRequestedClassId = (req) => {
    const headerVal = getSingleHeaderValue(req?.headers?.['x-class-id']);
    if (typeof headerVal === 'string' && headerVal.trim()) {
        return headerVal.trim();
    }
    const queryVal = typeof req?.query?.classId === 'string' ? req.query.classId.trim() : '';
    return queryVal || null;
};

const formatTokenRow = (row, nowMs = Date.now()) => {
    const scopes = parseJsonSafe(row.scopes_json, []);
    const revokedAtMs = row.revoked_at_ms != null ? Number(row.revoked_at_ms) : null;
    const expiresAtMs = row.expires_at_ms != null ? Number(row.expires_at_ms) : null;
    let status = 'active';
    if (revokedAtMs != null) {
        status = 'revoked';
    } else if (expiresAtMs != null && expiresAtMs <= nowMs) {
        status = 'expired';
    }

    return {
        id: row.id,
        classId: row.class_id,
        ownerTeacherId: Number(row.owner_teacher_id),
        name: row.name,
        tokenType: row.token_type,
        tokenPrefix: row.token_prefix,
        scopes: Array.isArray(scopes) ? scopes : [],
        maxDelta: Number(row.max_delta) || 0,
        expiresAtMs,
        lastUsedAtMs: row.last_used_at_ms != null ? Number(row.last_used_at_ms) : null,
        revokedAtMs,
        createdAtMs: Number(row.created_at_ms) || 0,
        status
    };
};

/**
 * List masked agent tokens for a class (never returns token_hash).
 */
const listAgentTokens = (db, classId, nowMs = Date.now()) => {
    const rows = db.prepare(`
        SELECT
            id, class_id, owner_teacher_id, name, token_type, token_prefix,
            scopes_json, max_delta, expires_at_ms, last_used_at_ms, revoked_at_ms, created_at_ms
        FROM agent_tokens
        WHERE class_id = ?
        ORDER BY created_at_ms DESC, rowid DESC
    `).all(classId);

    return rows.map((row) => formatTokenRow(row, nowMs));
};

/**
 * Create a scoped operator or time-limited plugin_dev token.
 * Plaintext token is returned only once upon creation.
 */
const createAgentToken = (db, {
    classId,
    ownerTeacherId,
    name,
    tokenType = 'operator',
    scopes = [],
    maxDelta = MAX_AGENT_TOKEN_DELTA,
    ttlHours = null,
    nowMs = Date.now()
}) => {
    const cleanClassId = String(classId || '').trim();
    const numericOwnerId = Number(ownerTeacherId);
    if (!cleanClassId || !Number.isFinite(numericOwnerId)) {
        return { ok: false, status: 400, code: 'INVALID_CONTEXT', error: '缺少有效的班级或教师上下文' };
    }

    const clsRow = db.prepare('SELECT id FROM classes WHERE id = ? LIMIT 1').get(cleanClassId);
    if (!clsRow) {
        return { ok: false, status: 404, code: 'CLASS_NOT_FOUND', error: '目标班级不存在' };
    }

    const cleanName = typeof name === 'string' ? name.trim().slice(0, 64) : '';
    if (!cleanName) {
        return { ok: false, status: 400, code: 'INVALID_TOKEN_NAME', error: '令牌名称不能为空' };
    }

    const cleanType = String(tokenType || 'operator').trim();
    if (cleanType !== 'operator' && cleanType !== 'plugin_dev') {
        return { ok: false, status: 400, code: 'INVALID_TOKEN_TYPE', error: 'tokenType 仅支持 operator 或 plugin_dev' };
    }

    const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    let effectiveScopes = [];
    let effectiveMaxDelta = 0;
    let expiresAtMs = null;
    let rawToken = '';

    if (cleanType === 'plugin_dev') {
        if (Array.isArray(scopes) && scopes.some((s) => s !== 'plugin:dev')) {
            return {
                ok: false,
                status: 400,
                code: 'INVALID_TOKEN_SCOPES',
                error: 'Plugin Dev Token 仅允许 plugin:dev 权限，严禁混授正式账本写权限'
            };
        }
        effectiveScopes = [...PLUGIN_DEV_SCOPES];

        const rawTtl = ttlHours === null || ttlHours === undefined || ttlHours === ''
            ? DEFAULT_PLUGIN_DEV_TTL_HOURS
            : Number(ttlHours);
        if (!Number.isFinite(rawTtl) || rawTtl <= 0 || rawTtl > MAX_PLUGIN_DEV_TTL_HOURS) {
            return {
                ok: false,
                status: 400,
                code: 'INVALID_TOKEN_TTL',
                error: `Plugin Dev Token 有效期必须在 (0, ${MAX_PLUGIN_DEV_TTL_HOURS}] 小时之间`
            };
        }
        expiresAtMs = Math.round(ts + rawTtl * 3600 * 1000);
        effectiveMaxDelta = 0;
        rawToken = `${DEV_TOKEN_PREFIX}${crypto.randomBytes(24).toString('hex')}`;
    } else {
        if (!Array.isArray(scopes) || scopes.length === 0) {
            return {
                ok: false,
                status: 400,
                code: 'INVALID_TOKEN_SCOPES',
                error: 'operator 令牌必须至少声明一项权限 scope'
            };
        }
        const normalizedScopes = [];
        for (const s of scopes) {
            const cleanScope = String(s || '').trim();
            if (!OPERATOR_SCOPE_SET.has(cleanScope)) {
                return {
                    ok: false,
                    status: 400,
                    code: 'INVALID_TOKEN_SCOPES',
                    error: `不支持的权限 scope: ${cleanScope || '(空)'}`,
                    allowedScopes: [...OPERATOR_TOKEN_SCOPES]
                };
            }
            if (!normalizedScopes.includes(cleanScope)) {
                normalizedScopes.push(cleanScope);
            }
        }
        effectiveScopes = normalizedScopes;

        const parsedMaxDelta = maxDelta === null || maxDelta === undefined || maxDelta === ''
            ? MAX_AGENT_TOKEN_DELTA
            : Number(maxDelta);
        if (!Number.isFinite(parsedMaxDelta) || parsedMaxDelta < 1 || parsedMaxDelta > MAX_AGENT_TOKEN_DELTA) {
            return {
                ok: false,
                status: 400,
                code: 'INVALID_MAX_DELTA',
                error: `单次分值上限必须在 1-${MAX_AGENT_TOKEN_DELTA} 之间`
            };
        }
        effectiveMaxDelta = parsedMaxDelta;

        if (ttlHours !== null && ttlHours !== undefined && ttlHours !== '') {
            const parsedTtl = Number(ttlHours);
            if (!Number.isFinite(parsedTtl) || parsedTtl <= 0) {
                return {
                    ok: false,
                    status: 400,
                    code: 'INVALID_TOKEN_TTL',
                    error: '令牌有效期必须大于 0 小时'
                };
            }
            expiresAtMs = Math.round(ts + parsedTtl * 3600 * 1000);
        }

        rawToken = `${AGENT_TOKEN_PREFIX}${crypto.randomBytes(24).toString('hex')}`;
    }

    const tokenId = `agt_${crypto.randomBytes(8).toString('hex')}`;
    const tokenPrefix = `${rawToken.slice(0, 14)}...`;
    const tokenHash = hashToken(rawToken);

    db.prepare(`
        INSERT INTO agent_tokens (
            id, class_id, owner_teacher_id, name, token_type, token_prefix,
            token_hash, scopes_json, max_delta, expires_at_ms,
            last_used_at_ms, revoked_at_ms, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)
    `).run(
        tokenId,
        cleanClassId,
        numericOwnerId,
        cleanName,
        cleanType,
        tokenPrefix,
        tokenHash,
        JSON.stringify(effectiveScopes),
        effectiveMaxDelta,
        expiresAtMs,
        ts
    );

    const inserted = db.prepare(`
        SELECT
            id, class_id, owner_teacher_id, name, token_type, token_prefix,
            scopes_json, max_delta, expires_at_ms, last_used_at_ms, revoked_at_ms, created_at_ms
        FROM agent_tokens
        WHERE id = ?
    `).get(tokenId);

    return {
        ok: true,
        token: rawToken,
        tokenInfo: formatTokenRow(inserted, ts)
    };
};

const revokeAgentToken = (db, { classId, tokenId, nowMs = Date.now() }) => {
    const row = db.prepare(`
        SELECT id, revoked_at_ms
        FROM agent_tokens
        WHERE id = ? AND class_id = ?
        LIMIT 1
    `).get(String(tokenId || ''), String(classId || ''));

    if (!row) {
        return { ok: false, status: 404, code: 'TOKEN_NOT_FOUND', error: '未找到指定 Agent 令牌' };
    }

    if (row.revoked_at_ms != null) {
        return {
            ok: true,
            alreadyRevoked: true,
            tokenId: row.id,
            revokedAtMs: Number(row.revoked_at_ms)
        };
    }

    const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    db.prepare(`
        UPDATE agent_tokens
        SET revoked_at_ms = ?
        WHERE id = ? AND class_id = ?
    `).run(ts, row.id, classId);

    return {
        ok: true,
        tokenId: row.id,
        revokedAtMs: ts
    };
};

const authenticateAgentBearerToken = (db, rawToken, nowMs = Date.now()) => {
    let cleanToken = typeof rawToken === 'string' ? rawToken.trim() : '';
    const bearerMatch = cleanToken.match(/^Bearer\s+(.+)$/i);
    if (bearerMatch) {
        cleanToken = bearerMatch[1].trim();
    }

    if (!cleanToken || (!cleanToken.startsWith(AGENT_TOKEN_PREFIX) && !cleanToken.startsWith(DEV_TOKEN_PREFIX))) {
        return { ok: false, status: 401, code: 'AGENT_TOKEN_INVALID', error: '无效的 Agent 令牌格式' };
    }

    const tokenHash = hashToken(cleanToken);
    const row = db.prepare(`
        SELECT *
        FROM agent_tokens
        WHERE token_hash = ?
        LIMIT 1
    `).get(tokenHash);

    if (!row) {
        return { ok: false, status: 401, code: 'AGENT_TOKEN_INVALID', error: 'Agent 令牌不存在或已失效' };
    }

    if (row.revoked_at_ms != null) {
        return { ok: false, status: 401, code: 'AGENT_TOKEN_REVOKED', error: 'Agent 令牌已被吊销' };
    }

    const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    if (row.expires_at_ms != null && Number(row.expires_at_ms) <= ts) {
        return { ok: false, status: 401, code: 'AGENT_TOKEN_EXPIRED', error: 'Agent 令牌已过期' };
    }

    const clsExists = db.prepare('SELECT id FROM classes WHERE id = ? LIMIT 1').get(row.class_id);
    if (!clsExists) {
        return { ok: false, status: 401, code: 'CLASS_NOT_FOUND', error: '令牌绑定的班级不存在' };
    }

    try {
        db.prepare('UPDATE agent_tokens SET last_used_at_ms = ? WHERE id = ?').run(ts, row.id);
    } catch (_) {
        // Non-fatal usage timestamp update
    }

    const scopes = parseJsonSafe(row.scopes_json, []);
    return {
        ok: true,
        tokenRow: row,
        scopes: Array.isArray(scopes) ? scopes : []
    };
};

const listAgentAuditLogs = (db, classId, limit = 50) => {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
    const rows = db.prepare(`
        SELECT
            pl.id,
            pl.enrollment_id,
            sa.name AS student_name,
            pl.delta_zizai,
            pl.delta_penalty,
            pl.delta_balance,
            pl.category,
            pl.sub_category,
            pl.scene,
            pl.reason,
            pl.operator_id,
            pl.operator_label,
            pl.source_plugin_id,
            pl.status,
            pl.reverted_by_id,
            pl.event_ts_ms,
            pl.seq,
            pl.meta_json
        FROM point_ledger pl
        LEFT JOIN class_enrollments ce ON ce.id = pl.enrollment_id
        LEFT JOIN student_accounts sa ON sa.id = ce.student_account_id
        WHERE pl.class_id = ? AND pl.operator_type = 'agent'
        ORDER BY pl.event_ts_ms DESC, pl.rowid DESC
        LIMIT ?
    `).all(classId, safeLimit);

    return rows.map((row) => {
        const meta = parseJsonSafe(row.meta_json, {}) || {};
        const sourcePluginId = row.source_plugin_id || 'core';
        const entryType = meta.type || null;
        const canRevert = row.status === 'applied'
            && !row.reverted_by_id
            && sourcePluginId === 'core'
            && meta.isUndoLog !== true
            && entryType !== 'points-set'
            && entryType !== 'spending'
            && row.category !== '兑奖';
        return {
            id: row.id,
            enrollmentId: row.enrollment_id,
            studentName: row.student_name || meta.studentName || '',
            deltaZizai: Number(row.delta_zizai) || 0,
            deltaPenalty: Number(row.delta_penalty) || 0,
            deltaBalance: Number(row.delta_balance) || 0,
            category: row.category,
            subCategory: row.sub_category || null,
            scene: row.scene,
            reason: row.reason,
            operatorId: row.operator_id,
            operatorLabel: row.operator_label,
            sourcePluginId,
            entryType,
            canRevert,
            status: row.status,
            revertedById: row.reverted_by_id || null,
            eventTsMs: Number(row.event_ts_ms) || 0,
            seq: Number(row.seq) || 0
        };
    });
};

/**
 * Extract only Agent/Dev Bearer tokens (cm_agt_* or cm_dev_*).
 * Regular JWT Bearer tokens are left untouched so authMiddleware handles them normally.
 */
const extractBearerToken = (req) => {
    const rawHeader = getSingleHeaderValue(req?.headers?.authorization);
    if (typeof rawHeader !== 'string' || !rawHeader.trim()) {
        return null;
    }
    const match = rawHeader.trim().match(/^Bearer\s+(.+)$/i);
    if (!match) return null;
    const token = match[1].trim();
    if (token.startsWith(AGENT_TOKEN_PREFIX)) {
        return { token, tokenType: 'operator' };
    }
    if (token.startsWith(DEV_TOKEN_PREFIX)) {
        return { token, tokenType: 'plugin_dev' };
    }
    return null;
};

const runChain = (middlewares, req, res, finalNext) => {
    let idx = 0;
    const step = (err) => {
        if (err) return finalNext(err);
        if (idx >= middlewares.length) return finalNext();
        const mw = middlewares[idx++];
        if (typeof mw !== 'function') return step();
        return mw(req, res, step);
    };
    return step();
};

const createAgentOrTeacherMiddleware = ({
    db,
    testSandboxManager: _testSandboxManager = null,
    authMiddleware,
    userMiddleware,
    resolveTestSessionMiddleware,
    getRequestNow,
    requiredScope = null,
    createV2CompatStore,
    eventBus = null
}) => (req, res, next) => {
    const parsed = extractBearerToken(req);
    if (!parsed) {
        return runChain([authMiddleware, userMiddleware, resolveTestSessionMiddleware], req, res, next);
    }

    if (parsed.tokenType === 'plugin_dev') {
        return res.status(403).json({
            error: 'Plugin Dev Token 仅限访问插件开发沙盒接口，严禁操作正式账本或学生接口',
            code: 'PLUGIN_DEV_TOKEN_SCOPE_DENIED'
        });
    }

    const nowMs = resolveNowMs(getRequestNow, req);
    const auth = authenticateAgentBearerToken(db, parsed.token, nowMs);
    if (!auth.ok) {
        return res.status(auth.status).json({ error: auth.error, code: auth.code });
    }

    if (auth.tokenRow.token_type !== 'operator') {
        return res.status(403).json({
            error: '当前令牌类型无权访问业务接口',
            code: 'AGENT_SCOPE_DENIED'
        });
    }

    const requestedClassId = getRequestedClassId(req);
    if (requestedClassId && requestedClassId !== auth.tokenRow.class_id) {
        return res.status(403).json({
            error: 'Agent 令牌已锁定所属班级，禁止跨班访问',
            code: 'CLASS_ACCESS_DENIED'
        });
    }

    const requiredList = Array.isArray(requiredScope)
        ? requiredScope
        : (requiredScope ? [requiredScope] : []);
    if (requiredList.length > 0 && !requiredList.every((s) => auth.scopes.includes(s))) {
        return res.status(403).json({
            error: `Agent 令牌缺少所需权限: ${requiredList.join(', ')}`,
            code: 'AGENT_SCOPE_DENIED',
            requiredScope: requiredList
        });
    }

    const agentLabel = `AI助手-${auth.tokenRow.name}`;
    const ownerTeacherId = Number(auth.tokenRow.owner_teacher_id);
    const maxDelta = Math.min(MAX_AGENT_TOKEN_DELTA, Math.max(1, Number(auth.tokenRow.max_delta) || MAX_AGENT_TOKEN_DELTA));

    req.agentToken = {
        id: auth.tokenRow.id,
        classId: auth.tokenRow.class_id,
        ownerTeacherId,
        name: auth.tokenRow.name,
        tokenType: auth.tokenRow.token_type,
        scopes: auth.scopes,
        maxDelta,
        operatorLabel: agentLabel
    };

    req.user = {
        id: ownerTeacherId,
        username: agentLabel,
        role: 'user'
    };

    req.classContext = {
        classId: auth.tokenRow.class_id,
        role: 'owner',
        permissions: {
            pointsWrite: auth.scopes.includes('points:adjust') || auth.scopes.includes('points:set'),
            attendanceWrite: false,
            examsRead: false,
            examsWrite: false,
            treasureRedeem: false,
            messagesModerate: false,
            growthRead: auth.scopes.includes('growth:read'),
            rosterManage: false
        },
        operatorLabel: agentLabel
    };

    const operatorContext = {
        operatorType: 'agent',
        operatorId: String(auth.tokenRow.id),
        operatorLabel: agentLabel
    };

    req.dataStore = createV2CompatStore({
        db,
        userId: ownerTeacherId,
        classId: auth.tokenRow.class_id,
        mode: 'formal',
        testSessionId: null,
        eventBus,
        operatorContext
    });

    return next();
};

const createPluginDevAuthMiddleware = ({
    db,
    authMiddleware,
    userMiddleware,
    resolveTestSessionMiddleware,
    getRequestNow
}) => (req, res, next) => {
    const parsed = extractBearerToken(req);
    if (!parsed) {
        return runChain([authMiddleware, userMiddleware, resolveTestSessionMiddleware], req, res, (err) => {
            if (err) return next(err);
            if (req.classContext?.role && req.classContext.role !== 'owner') {
                return res.status(403).json({
                    error: '仅主班主任可执行插件开发与引导导出操作',
                    code: 'OWNER_ROLE_REQUIRED'
                });
            }
            const classId = req.dataStore ? req.dataStore.ensureClassId() : req.classContext?.classId;
            req.pluginDevAuth = {
                mode: 'teacher',
                classId,
                label: req.classContext?.operatorLabel || req.user?.username || '班主任'
            };
            return next();
        });
    }

    if (parsed.tokenType !== 'plugin_dev') {
        return res.status(403).json({
            error: '日常操作员令牌无权访问插件开发接口，请使用 Plugin Dev Token',
            code: 'AGENT_SCOPE_DENIED'
        });
    }

    const nowMs = resolveNowMs(getRequestNow, req);
    const auth = authenticateAgentBearerToken(db, parsed.token, nowMs);
    if (!auth.ok) {
        return res.status(auth.status).json({ error: auth.error, code: auth.code });
    }

    if (auth.tokenRow.token_type !== 'plugin_dev' || !auth.scopes.includes('plugin:dev')) {
        return res.status(403).json({
            error: '令牌缺少 plugin:dev 开发权限',
            code: 'AGENT_SCOPE_DENIED'
        });
    }

    const requestedClassId = getRequestedClassId(req);
    if (requestedClassId && requestedClassId !== auth.tokenRow.class_id) {
        return res.status(403).json({
            error: 'Plugin Dev Token 已锁定所属班级，禁止跨班访问',
            code: 'CLASS_ACCESS_DENIED'
        });
    }

    const label = `AI开发令牌-${auth.tokenRow.name}`;
    req.pluginDevAuth = {
        mode: 'dev_token',
        classId: auth.tokenRow.class_id,
        tokenId: auth.tokenRow.id,
        label
    };
    req.agentToken = {
        id: auth.tokenRow.id,
        classId: auth.tokenRow.class_id,
        ownerTeacherId: Number(auth.tokenRow.owner_teacher_id),
        name: auth.tokenRow.name,
        tokenType: 'plugin_dev',
        scopes: auth.scopes,
        operatorLabel: label
    };

    return next();
};

module.exports = {
    OPERATOR_TOKEN_SCOPES,
    PLUGIN_DEV_SCOPES,
    MAX_AGENT_TOKEN_DELTA,
    DEFAULT_PLUGIN_DEV_TTL_HOURS,
    MAX_PLUGIN_DEV_TTL_HOURS,
    listAgentTokens,
    createAgentToken,
    revokeAgentToken,
    authenticateAgentBearerToken,
    listAgentAuditLogs,
    extractBearerToken,
    createAgentOrTeacherMiddleware,
    createPluginDevAuthMiddleware
};
