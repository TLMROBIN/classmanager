const crypto = require('crypto');
const { verifyPassword } = require('../utils/password');
const { stripLegacyAdminPasswordFromConfig } = require('../utils/config-security');
const { getDeploymentSettings } = require('./auth-adapter');
const {
    readPluginStorageRow,
    upsertPluginStorageValue,
    updateDomainFlag,
    stringifyComparable
} = require('./v2-store');
const { revokeSessionsForEnrollment } = require('./terminal-auth');
const { bumpClassMetaUpdatedAt } = require('./ledger-service');

const DEFAULT_COLLABORATOR_PERMISSIONS = Object.freeze({
    pointsWrite: true,
    attendanceWrite: true,
    examsRead: false,
    examsWrite: false,
    treasureRedeem: false,
    messagesModerate: false,
    growthRead: true,
    rosterManage: false
});

const OWNER_FULL_PERMISSIONS = Object.freeze({
    pointsWrite: true,
    attendanceWrite: true,
    examsRead: true,
    examsWrite: true,
    treasureRedeem: true,
    messagesModerate: true,
    growthRead: true,
    rosterManage: true
});

const COLLABORATOR_PERMISSION_KEYS = Object.freeze(Object.keys(DEFAULT_COLLABORATOR_PERMISSIONS));

const TREASURE_DATA_KEYS = Object.freeze([
    'treasures',
    'storage',
    'logs',
    'redemptionHistory',
    'dailyRedemptionCounts',
    'dailyUsageCounts',
    'liquidatedTreasures'
]);

const STUDENT_MUTABLE_POINT_FIELDS = new Set([
    'zizai',
    'penalty',
    'balance',
    'lastPenaltyAt',
    'lastSanRecoveryDate'
]);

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

const createHttpError = (status, code, message) => {
    const err = new Error(message);
    err.status = status;
    err.code = code;
    return err;
};

const normalizeCollaboratorPermissions = (raw) => {
    let source = raw;
    if (typeof source === 'string') {
        source = parseJsonSafe(source, {});
    }
    const obj = isPlainObject(source) ? source : {};
    const normalized = {};
    for (const key of COLLABORATOR_PERMISSION_KEYS) {
        normalized[key] = obj[key] === undefined
            ? DEFAULT_COLLABORATOR_PERMISSIONS[key]
            : Boolean(obj[key]);
    }
    return normalized;
};

const getRequestedClassIdFromRequest = (req) => {
    if (!req || typeof req !== 'object') return null;
    const headerVal = getSingleHeaderValue(req.headers?.['x-class-id']);
    if (typeof headerVal === 'string' && headerVal.trim()) {
        return headerVal.trim();
    }
    const queryVal = typeof req.query?.classId === 'string' ? req.query.classId.trim() : '';
    return queryVal || null;
};

const resolveTeacherClassContext = (db, userId, requestedClassId = null, _options = {}) => {
    const normalizedUserId = Number(userId);
    if (!Number.isFinite(normalizedUserId)) {
        throw createHttpError(401, 'INVALID_USER_CONTEXT', '无效用户上下文');
    }

    const requested = typeof requestedClassId === 'string'
        ? requestedClassId.trim()
        : (requestedClassId != null ? String(requestedClassId).trim() : '');

    if (requested) {
        const memberRow = db.prepare(`
            SELECT
                ct.class_id,
                ct.role,
                ct.permissions_json,
                c.id,
                c.catalog_code,
                c.title,
                c.grade_label,
                c.owner_teacher_id
            FROM class_teachers ct
            INNER JOIN classes c ON c.id = ct.class_id
            WHERE ct.class_id = ? AND ct.teacher_id = ?
            LIMIT 1
        `).get(requested, normalizedUserId);

        if (memberRow) {
            const isOwner = memberRow.role === 'owner' || Number(memberRow.owner_teacher_id) === normalizedUserId;
            return {
                classId: memberRow.id,
                role: isOwner ? 'owner' : 'collaborator',
                permissions: isOwner
                    ? { ...OWNER_FULL_PERMISSIONS }
                    : normalizeCollaboratorPermissions(memberRow.permissions_json),
                classRow: memberRow
            };
        }

        const ownedRow = db.prepare(`
            SELECT id, catalog_code, title, grade_label, owner_teacher_id
            FROM classes
            WHERE id = ? AND owner_teacher_id = ?
            LIMIT 1
        `).get(requested, normalizedUserId);

        if (ownedRow) {
            return {
                classId: ownedRow.id,
                role: 'owner',
                permissions: { ...OWNER_FULL_PERMISSIONS },
                classRow: ownedRow
            };
        }

        throw createHttpError(403, 'CLASS_ACCESS_DENIED', '无权访问目标班级');
    }

    const primaryOwned = db.prepare(`
        SELECT id, catalog_code, title, grade_label, owner_teacher_id
        FROM classes
        WHERE owner_teacher_id = ?
        ORDER BY created_at ASC, id ASC
        LIMIT 1
    `).get(normalizedUserId);

    if (primaryOwned) {
        return {
            classId: primaryOwned.id,
            role: 'owner',
            permissions: { ...OWNER_FULL_PERMISSIONS },
            classRow: primaryOwned
        };
    }

    const firstMembership = db.prepare(`
        SELECT
            ct.class_id,
            ct.role,
            ct.permissions_json,
            c.id,
            c.catalog_code,
            c.title,
            c.grade_label,
            c.owner_teacher_id
        FROM class_teachers ct
        INNER JOIN classes c ON c.id = ct.class_id
        WHERE ct.teacher_id = ?
        ORDER BY CASE WHEN ct.role = 'owner' THEN 0 ELSE 1 END, c.created_at ASC, ct.class_id ASC
        LIMIT 1
    `).get(normalizedUserId);

    if (firstMembership) {
        const isOwner = firstMembership.role === 'owner' || Number(firstMembership.owner_teacher_id) === normalizedUserId;
        return {
            classId: firstMembership.id,
            role: isOwner ? 'owner' : 'collaborator',
            permissions: isOwner
                ? { ...OWNER_FULL_PERMISSIONS }
                : normalizeCollaboratorPermissions(firstMembership.permissions_json),
            classRow: firstMembership
        };
    }

    return null;
};

const createResolveTeacherClassMiddleware = ({ getTargetDb }) => (req, res, next) => {
    try {
        const targetDb = typeof getTargetDb === 'function' ? getTargetDb(req) : null;
        if (!targetDb || !req?.user?.id) {
            return next();
        }
        const requestedClassId = getRequestedClassIdFromRequest(req);
        const resolved = resolveTeacherClassContext(targetDb, req.user.id, requestedClassId);
        const baseUsername = req.user.username || '班主任';
        if (resolved) {
            req.classContext = {
                classId: resolved.classId,
                role: resolved.role,
                permissions: resolved.permissions,
                operatorLabel: resolved.role === 'collaborator' ? `${baseUsername}（协管）` : baseUsername
            };
        } else {
            req.classContext = {
                classId: null,
                role: 'owner',
                permissions: { ...OWNER_FULL_PERMISSIONS },
                operatorLabel: baseUsername
            };
        }
        return next();
    } catch (err) {
        if (err && Number.isInteger(err.status) && err.status >= 400 && err.status < 500) {
            return res.status(err.status).json({
                error: err.message,
                ...(err.code ? { code: err.code } : {})
            });
        }
        return next(err);
    }
};

const requireClassPermission = (req, res, permissionKey) => {
    const ctx = req?.classContext;
    if (!ctx) {
        res.status(403).json({
            error: '无权访问目标班级',
            code: 'CLASS_ACCESS_DENIED'
        });
        return false;
    }

    if (ctx.role === 'owner') {
        return true;
    }

    if (permissionKey === 'owner') {
        res.status(403).json({
            error: '仅主班主任可执行此操作',
            code: 'COLLABORATOR_PERMISSION_DENIED',
            requiredPermission: 'owner'
        });
        return false;
    }

    if (permissionKey && !ctx.permissions?.[permissionKey]) {
        res.status(403).json({
            error: `协管教师缺少所需权限: ${permissionKey}`,
            code: 'COLLABORATOR_PERMISSION_DENIED',
            requiredPermission: permissionKey
        });
        return false;
    }

    return true;
};

const stripStudentMutablePointFields = (students) => {
    const list = Array.isArray(students) ? students : [];
    return list.map((student) => {
        if (!isPlainObject(student)) return student;
        const copy = {};
        for (const [key, value] of Object.entries(student)) {
            if (!STUDENT_MUTABLE_POINT_FIELDS.has(key)) {
                copy[key] = value;
            }
        }
        return copy;
    });
};

const validateCollaboratorDataMutation = ({ store, data, permissions }) => {
    const perms = normalizeCollaboratorPermissions(permissions);
    const payload = isPlainObject(data) ? data : {};

    if (Object.prototype.hasOwnProperty.call(payload, 'config')) {
        const existingConfig = stripLegacyAdminPasswordFromConfig(store.readDataKey('config') || {});
        const incomingConfig = stripLegacyAdminPasswordFromConfig(payload.config || {});
        if (stringifyComparable(incomingConfig) !== stringifyComparable(existingConfig)) {
            return {
                ok: false,
                status: 403,
                code: 'COLLABORATOR_PERMISSION_DENIED',
                error: '协管教师无权修改系统配置'
            };
        }
    }

    if (Object.prototype.hasOwnProperty.call(payload, 'students')) {
        const existingStudents = Array.isArray(store.readDataKey('students')) ? store.readDataKey('students') : [];
        const incomingStudents = Array.isArray(payload.students) ? payload.students : [];
        if (stringifyComparable(incomingStudents) !== stringifyComparable(existingStudents)) {
            const existingIdentity = stripStudentMutablePointFields(existingStudents);
            const incomingIdentity = stripStudentMutablePointFields(incomingStudents);
            if (stringifyComparable(incomingIdentity) !== stringifyComparable(existingIdentity)) {
                return {
                    ok: false,
                    status: 403,
                    code: 'COLLABORATOR_PERMISSION_DENIED',
                    error: '协管教师无权增删或修改学生基础名册'
                };
            }
            if (!perms.pointsWrite) {
                return {
                    ok: false,
                    status: 403,
                    code: 'COLLABORATOR_PERMISSION_DENIED',
                    error: '协管教师缺少积分操作权限'
                };
            }
        }
    }

    if (Object.prototype.hasOwnProperty.call(payload, 'studentProfiles')) {
        const existingProfiles = store.readDataKey('studentProfiles') || {};
        if (stringifyComparable(payload.studentProfiles || {}) !== stringifyComparable(existingProfiles)) {
            if (!perms.rosterManage) {
                return {
                    ok: false,
                    status: 403,
                    code: 'COLLABORATOR_PERMISSION_DENIED',
                    error: '协管教师无权修改学生详细档案'
                };
            }
        }
    }

    if (Object.prototype.hasOwnProperty.call(payload, 'history')) {
        const existingHistory = Array.isArray(store.readDataKey('history')) ? store.readDataKey('history') : [];
        const incomingHistory = Array.isArray(payload.history) ? payload.history : [];
        if (stringifyComparable(incomingHistory) !== stringifyComparable(existingHistory)) {
            if (!perms.pointsWrite) {
                return {
                    ok: false,
                    status: 403,
                    code: 'COLLABORATOR_PERMISSION_DENIED',
                    error: '协管教师缺少积分操作权限'
                };
            }
        }
    }

    if (Object.prototype.hasOwnProperty.call(payload, 'examArchives')) {
        const existingExams = store.readDataKey('examArchives');
        const normalizedExisting = existingExams == null ? {} : existingExams;
        const normalizedIncoming = payload.examArchives == null ? {} : payload.examArchives;
        if (stringifyComparable(normalizedIncoming) !== stringifyComparable(normalizedExisting)) {
            if (!perms.examsWrite) {
                return {
                    ok: false,
                    status: 403,
                    code: 'COLLABORATOR_PERMISSION_DENIED',
                    error: '协管教师缺少成绩编辑权限'
                };
            }
        }
    }

    for (const key of TREASURE_DATA_KEYS) {
        if (!Object.prototype.hasOwnProperty.call(payload, key)) continue;
        const existingVal = store.readDataKey(key);
        const fallback = key === 'treasures' || key === 'logs' || key === 'liquidatedTreasures' ? [] : {};
        if (stringifyComparable(payload[key] ?? fallback) !== stringifyComparable(existingVal ?? fallback)) {
            if (!perms.treasureRedeem) {
                return {
                    ok: false,
                    status: 403,
                    code: 'COLLABORATOR_PERMISSION_DENIED',
                    error: '协管教师缺少藏宝阁核销与管理权限'
                };
            }
        }
    }

    if (Object.prototype.hasOwnProperty.call(payload, 'tasks')) {
        const existingTasks = Array.isArray(store.readDataKey('tasks')) ? store.readDataKey('tasks') : [];
        const incomingTasks = Array.isArray(payload.tasks) ? payload.tasks : [];
        if (stringifyComparable(incomingTasks) !== stringifyComparable(existingTasks) && !perms.pointsWrite) {
            return {
                ok: false,
                status: 403,
                code: 'COLLABORATOR_PERMISSION_DENIED',
                error: '协管教师缺少任务与积分结算权限'
            };
        }
    }

    for (const msgKey of ['messages', 'teacherMessages']) {
        if (!Object.prototype.hasOwnProperty.call(payload, msgKey)) continue;
        const existingMsgs = Array.isArray(store.readDataKey(msgKey)) ? store.readDataKey(msgKey) : [];
        const incomingMsgs = Array.isArray(payload[msgKey]) ? payload[msgKey] : [];
        if (stringifyComparable(incomingMsgs) !== stringifyComparable(existingMsgs) && !perms.messagesModerate) {
            return {
                ok: false,
                status: 403,
                code: 'COLLABORATOR_PERMISSION_DENIED',
                error: '协管教师缺少留言审核权限'
            };
        }
    }

    for (const gamificationKey of ['battle', 'pets']) {
        if (!Object.prototype.hasOwnProperty.call(payload, gamificationKey)) continue;
        const existingVal = store.readDataKey(gamificationKey) || {};
        const incomingVal = payload[gamificationKey] || {};
        if (stringifyComparable(incomingVal) !== stringifyComparable(existingVal) && !perms.pointsWrite) {
            return {
                ok: false,
                status: 403,
                code: 'COLLABORATOR_PERMISSION_DENIED',
                error: '协管教师缺少积分与玩法模块写入权限'
            };
        }
    }

    if (Object.prototype.hasOwnProperty.call(payload, 'quotes')) {
        const existingQuotes = Array.isArray(store.readDataKey('quotes')) ? store.readDataKey('quotes') : [];
        const incomingQuotes = Array.isArray(payload.quotes) ? payload.quotes : [];
        if (stringifyComparable(incomingQuotes) !== stringifyComparable(existingQuotes) && !perms.messagesModerate) {
            return {
                ok: false,
                status: 403,
                code: 'COLLABORATOR_PERMISSION_DENIED',
                error: '协管教师无权修改每日格言'
            };
        }
    }

    return { ok: true };
};

const appendClassAuditLog = (db, classId, entry) => {
    const row = readPluginStorageRow(db, classId, 'core', 'classAuditLogs');
    const existing = parseJsonSafe(row?.storage_value, []);
    const list = Array.isArray(existing) ? [...existing] : [];
    list.unshift({
        id: `audit_${crypto.randomBytes(8).toString('hex')}`,
        ...entry
    });
    upsertPluginStorageValue(db, classId, 'core', 'classAuditLogs', list.slice(0, 200));
};

const isTeacherAuthorizedForCatalog = (db, userId, catalogRow) => {
    if (!catalogRow) return false;
    const cleanUserId = Number(userId);
    if (catalogRow.assigned_teacher_id != null && Number(catalogRow.assigned_teacher_id) === cleanUserId) {
        return true;
    }
    const teacher = db.prepare("SELECT id, sso_uid FROM users WHERE id = ? AND role = 'user' LIMIT 1").get(cleanUserId);
    if (catalogRow.assigned_sso_uid && teacher?.sso_uid && catalogRow.assigned_sso_uid === teacher.sso_uid) {
        return true;
    }
    const staffRoles = db.prepare('SELECT role, scope_json FROM school_staff_roles WHERE teacher_id = ?').all(cleanUserId);
    for (const staffRole of staffRoles) {
        if (staffRole.role === 'school_admin') {
            return true;
        }
        if (staffRole.role === 'homeroom_catalog') {
            const scope = parseJsonSafe(staffRole.scope_json, {}) || {};
            const codes = Array.isArray(scope.catalogCodes) ? scope.catalogCodes.map(String) : [];
            if (codes.includes(catalogRow.catalog_code)) {
                return true;
            }
        }
    }
    return false;
};

const listAccessibleClassesForTeacher = (db, userId, currentClassId = null) => {
    const cleanUserId = Number(userId);
    const rows = db.prepare(`
        SELECT
            c.id AS class_id,
            c.title,
            c.grade_label,
            c.catalog_code,
            c.owner_teacher_id,
            c.created_at,
            u.username AS owner_username,
            ct.role AS member_role,
            ct.permissions_json,
            (SELECT COUNT(*) FROM class_enrollments ce WHERE ce.class_id = c.id AND ce.status = 'active') AS active_student_count
        FROM classes c
        INNER JOIN users u ON u.id = c.owner_teacher_id
        LEFT JOIN class_teachers ct ON ct.class_id = c.id AND ct.teacher_id = ?
        WHERE c.owner_teacher_id = ? OR ct.teacher_id = ?
        ORDER BY
            CASE WHEN c.owner_teacher_id = ? THEN 0 ELSE 1 END,
            c.created_at ASC,
            c.id ASC
    `).all(cleanUserId, cleanUserId, cleanUserId, cleanUserId);

    const primaryOwnedRow = rows.find((row) => Number(row.owner_teacher_id) === cleanUserId) || null;

    const classes = rows.map((row) => {
        const isOwner = Number(row.owner_teacher_id) === cleanUserId || row.member_role === 'owner';
        const role = isOwner ? 'owner' : 'collaborator';
        return {
            classId: row.class_id,
            title: row.title,
            gradeLabel: row.grade_label || '',
            catalogCode: row.catalog_code || null,
            role,
            permissions: isOwner
                ? { ...OWNER_FULL_PERMISSIONS }
                : normalizeCollaboratorPermissions(row.permissions_json),
            ownerTeacherId: Number(row.owner_teacher_id),
            ownerUsername: row.owner_username || '',
            activeStudentCount: Number(row.active_student_count) || 0,
            isPrimary: Boolean(primaryOwnedRow && row.class_id === primaryOwnedRow.class_id),
            isCurrent: Boolean(currentClassId && row.class_id === currentClassId)
        };
    });

    const deployment = getDeploymentSettings(db);
    const staffRows = db.prepare(`
        SELECT role, scope_json
        FROM school_staff_roles
        WHERE teacher_id = ? AND role IN ('school_viewer', 'school_admin')
    `).all(cleanUserId);

    let mergedScope = null;
    if (staffRows.length > 0) {
        const gradeNames = new Set();
        const classIds = new Set();
        const catalogCodes = new Set();
        let all = false;
        staffRows.forEach((sr) => {
            if (sr.role === 'school_admin') {
                all = true;
            }
            const parsed = parseJsonSafe(sr.scope_json, {}) || {};
            if (parsed.all === true) all = true;
            if (Array.isArray(parsed.gradeNames)) parsed.gradeNames.forEach((g) => g && gradeNames.add(String(g)));
            if (Array.isArray(parsed.classIds)) parsed.classIds.forEach((id) => id && classIds.add(String(id)));
            if (Array.isArray(parsed.catalogCodes)) parsed.catalogCodes.forEach((c) => c && catalogCodes.add(String(c)));
        });
        mergedScope = {
            all,
            gradeNames: [...gradeNames],
            classIds: [...classIds],
            catalogCodes: [...catalogCodes]
        };
    }

    return {
        classes,
        schoolViewer: {
            enabled: deployment.mode === 'school' && staffRows.length > 0,
            deploymentMode: deployment.mode,
            roles: staffRows.map((sr) => sr.role),
            scope: mergedScope
        }
    };
};

const listClassCollaborators = (db, classId) => {
    const cls = db.prepare(`
        SELECT c.id, c.title, c.owner_teacher_id, u.username AS owner_username
        FROM classes c
        INNER JOIN users u ON u.id = c.owner_teacher_id
        WHERE c.id = ?
        LIMIT 1
    `).get(classId);

    if (!cls) return null;

    const rows = db.prepare(`
        SELECT ct.teacher_id, ct.role, ct.permissions_json, u.username
        FROM class_teachers ct
        INNER JOIN users u ON u.id = ct.teacher_id
        WHERE ct.class_id = ?
        ORDER BY CASE WHEN ct.role = 'owner' THEN 0 ELSE 1 END, ct.teacher_id ASC
    `).all(classId);

    const collaborators = rows
        .filter((row) => row.role !== 'owner' && Number(row.teacher_id) !== Number(cls.owner_teacher_id))
        .map((row) => ({
            teacherId: Number(row.teacher_id),
            username: row.username,
            role: 'collaborator',
            permissions: normalizeCollaboratorPermissions(row.permissions_json)
        }));

    return {
        classId: cls.id,
        title: cls.title,
        owner: {
            teacherId: Number(cls.owner_teacher_id),
            username: cls.owner_username,
            role: 'owner',
            permissions: { ...OWNER_FULL_PERMISSIONS }
        },
        collaborators
    };
};

const searchCollaboratorCandidates = (db, classId, query = '') => {
    const q = String(query || '').trim();
    const escaped = q.replace(/[\\%_]/g, '\\$&');
    const likePattern = `%${escaped}%`;

    const rows = q
        ? db.prepare(`
            SELECT u.id, u.username
            FROM users u
            WHERE u.role = 'user'
              AND u.id != (SELECT owner_teacher_id FROM classes WHERE id = ?)
              AND u.id NOT IN (SELECT teacher_id FROM class_teachers WHERE class_id = ?)
              AND lower(u.username) LIKE lower(?) ESCAPE '\\'
            ORDER BY u.username ASC
            LIMIT 20
        `).all(classId, classId, likePattern)
        : db.prepare(`
            SELECT u.id, u.username
            FROM users u
            WHERE u.role = 'user'
              AND u.id != (SELECT owner_teacher_id FROM classes WHERE id = ?)
              AND u.id NOT IN (SELECT teacher_id FROM class_teachers WHERE class_id = ?)
            ORDER BY u.username ASC
            LIMIT 20
        `).all(classId, classId);

    return rows.map((row) => ({
        id: Number(row.id),
        username: row.username
    }));
};

const inviteOrUpdateCollaborator = ({
    db,
    classId,
    operatorUser,
    teacherId = null,
    username = '',
    permissions = {},
    nowMs = Date.now()
}) => {
    const cleanTeacherId = teacherId != null && teacherId !== '' ? Number(teacherId) : null;
    const cleanUsername = typeof username === 'string' ? username.trim() : '';

    let targetUser = null;
    if (Number.isInteger(cleanTeacherId) && cleanTeacherId > 0) {
        targetUser = db.prepare('SELECT id, username, role FROM users WHERE id = ? LIMIT 1').get(cleanTeacherId);
    } else if (cleanUsername) {
        targetUser = db.prepare('SELECT id, username, role FROM users WHERE lower(trim(username)) = lower(?) LIMIT 1').get(cleanUsername);
    } else {
        return { ok: false, status: 400, code: 'TEACHER_SELECTOR_REQUIRED', error: '请提供目标教师 ID 或用户名' };
    }

    if (!targetUser) {
        return { ok: false, status: 404, code: 'TEACHER_NOT_FOUND', error: '未找到指定教师账号' };
    }
    if (targetUser.role !== 'user') {
        return { ok: false, status: 403, code: 'ADMIN_COLLABORATOR_FORBIDDEN', error: '管理员账号不可被添加为班级协管' };
    }

    const cls = db.prepare('SELECT id, owner_teacher_id FROM classes WHERE id = ? LIMIT 1').get(classId);
    if (!cls) {
        return { ok: false, status: 404, code: 'CLASS_NOT_FOUND', error: '班级不存在' };
    }

    const existingMember = db.prepare(`
        SELECT role FROM class_teachers WHERE class_id = ? AND teacher_id = ? LIMIT 1
    `).get(classId, targetUser.id);

    if (Number(targetUser.id) === Number(cls.owner_teacher_id) || existingMember?.role === 'owner') {
        return { ok: false, status: 409, code: 'OWNER_CANNOT_BE_COLLABORATOR', error: '不可将主班主任重复添加为协管' };
    }

    const normalizedPerms = normalizeCollaboratorPermissions(permissions);

    db.transaction(() => {
        db.prepare(`
            INSERT INTO class_teachers (class_id, teacher_id, role, permissions_json)
            VALUES (?, ?, 'collaborator', ?)
            ON CONFLICT(class_id, teacher_id) DO UPDATE SET
                role = 'collaborator',
                permissions_json = excluded.permissions_json
        `).run(classId, targetUser.id, JSON.stringify(normalizedPerms));

        appendClassAuditLog(db, classId, {
            action: existingMember ? 'collaborator_updated' : 'collaborator_invited',
            targetTeacherId: Number(targetUser.id),
            targetUsername: targetUser.username,
            permissions: normalizedPerms,
            operatorId: Number(operatorUser?.id),
            operatorUsername: operatorUser?.username || '',
            ts: nowMs
        });
    })();

    return {
        ok: true,
        created: !existingMember,
        collaborator: {
            teacherId: Number(targetUser.id),
            username: targetUser.username,
            role: 'collaborator',
            permissions: normalizedPerms
        }
    };
};

const updateCollaboratorPermissions = ({
    db,
    classId,
    operatorUser,
    targetTeacherId,
    permissions = {},
    nowMs = Date.now()
}) => {
    const cleanId = Number(targetTeacherId);
    if (!Number.isInteger(cleanId) || cleanId <= 0) {
        return { ok: false, status: 400, code: 'INVALID_TEACHER_ID', error: '无效的教师 ID' };
    }

    const cls = db.prepare('SELECT id, owner_teacher_id FROM classes WHERE id = ? LIMIT 1').get(classId);
    if (!cls) {
        return { ok: false, status: 404, code: 'CLASS_NOT_FOUND', error: '班级不存在' };
    }
    if (cleanId === Number(cls.owner_teacher_id)) {
        return { ok: false, status: 400, code: 'CANNOT_MODIFY_OWNER', error: '不可修改主班主任权限' };
    }

    const member = db.prepare(`
        SELECT ct.role, u.username
        FROM class_teachers ct
        INNER JOIN users u ON u.id = ct.teacher_id
        WHERE ct.class_id = ? AND ct.teacher_id = ?
        LIMIT 1
    `).get(classId, cleanId);

    if (!member) {
        return { ok: false, status: 404, code: 'COLLABORATOR_NOT_FOUND', error: '该教师不是本班协管成员' };
    }
    if (member.role === 'owner') {
        return { ok: false, status: 400, code: 'CANNOT_MODIFY_OWNER', error: '不可修改主班主任权限' };
    }

    const normalizedPerms = normalizeCollaboratorPermissions(permissions);

    db.transaction(() => {
        db.prepare(`
            UPDATE class_teachers
            SET permissions_json = ?
            WHERE class_id = ? AND teacher_id = ? AND role = 'collaborator'
        `).run(JSON.stringify(normalizedPerms), classId, cleanId);

        appendClassAuditLog(db, classId, {
            action: 'collaborator_permissions_updated',
            targetTeacherId: cleanId,
            targetUsername: member.username,
            permissions: normalizedPerms,
            operatorId: Number(operatorUser?.id),
            operatorUsername: operatorUser?.username || '',
            ts: nowMs
        });
    })();

    return {
        ok: true,
        collaborator: {
            teacherId: cleanId,
            username: member.username,
            role: 'collaborator',
            permissions: normalizedPerms
        }
    };
};

const removeCollaborator = ({
    db,
    classId,
    operatorUser,
    classRole,
    targetTeacherId,
    nowMs = Date.now()
}) => {
    const cleanId = Number(targetTeacherId);
    const currentUserId = Number(operatorUser?.id);
    if (!Number.isInteger(cleanId) || cleanId <= 0) {
        return { ok: false, status: 400, code: 'INVALID_TEACHER_ID', error: '无效的教师 ID' };
    }

    if (classRole !== 'owner' && cleanId !== currentUserId) {
        return {
            ok: false,
            status: 403,
            code: 'COLLABORATOR_PERMISSION_DENIED',
            error: '协管教师只能主动退出自己的协作身份'
        };
    }

    const cls = db.prepare('SELECT id, owner_teacher_id FROM classes WHERE id = ? LIMIT 1').get(classId);
    if (!cls) {
        return { ok: false, status: 404, code: 'CLASS_NOT_FOUND', error: '班级不存在' };
    }
    if (cleanId === Number(cls.owner_teacher_id)) {
        return {
            ok: false,
            status: 400,
            code: 'CANNOT_REMOVE_OWNER',
            error: '不可直接移除主班主任，请走班级主权移交流程'
        };
    }

    const member = db.prepare(`
        SELECT ct.role, u.username
        FROM class_teachers ct
        INNER JOIN users u ON u.id = ct.teacher_id
        WHERE ct.class_id = ? AND ct.teacher_id = ?
        LIMIT 1
    `).get(classId, cleanId);

    if (!member) {
        return { ok: false, status: 404, code: 'COLLABORATOR_NOT_FOUND', error: '未找到该协管成员' };
    }
    if (member.role === 'owner') {
        return {
            ok: false,
            status: 400,
            code: 'CANNOT_REMOVE_OWNER',
            error: '不可直接移除主班主任，请走班级主权移交流程'
        };
    }

    db.transaction(() => {
        db.prepare("DELETE FROM class_teachers WHERE class_id = ? AND teacher_id = ? AND role = 'collaborator'").run(classId, cleanId);
        appendClassAuditLog(db, classId, {
            action: cleanId === currentUserId ? 'collaborator_self_removed' : 'collaborator_removed',
            targetTeacherId: cleanId,
            targetUsername: member.username,
            operatorId: currentUserId,
            operatorUsername: operatorUser?.username || '',
            ts: nowMs
        });
    })();

    return {
        ok: true,
        removedTeacherId: cleanId,
        selfRemoved: cleanId === currentUserId
    };
};

const transferClassOwner = ({
    db,
    classId,
    operatorUser,
    targetTeacherId = null,
    targetUsername = '',
    currentPassword = '',
    keepAsCollaborator = false,
    collaboratorPermissions = {},
    nowMs = Date.now(),
    sseHub = null,
    testSessionId = null
}) => {
    const ownerUserId = Number(operatorUser?.id);
    const ownerRow = db.prepare("SELECT id, username, password_hash, sso_uid, role FROM users WHERE id = ? AND role = 'user' LIMIT 1").get(ownerUserId);
    if (!ownerRow || typeof currentPassword !== 'string' || !currentPassword || !verifyPassword(currentPassword, ownerRow.password_hash)) {
        return { ok: false, status: 403, code: 'INVALID_PASSWORD', error: '当前账号密码验证失败，无法移交班级主权' };
    }

    const cleanTargetId = targetTeacherId != null && targetTeacherId !== '' ? Number(targetTeacherId) : null;
    const cleanTargetName = typeof targetUsername === 'string' ? targetUsername.trim() : '';
    let targetUser = null;
    if (Number.isInteger(cleanTargetId) && cleanTargetId > 0) {
        targetUser = db.prepare('SELECT id, username, sso_uid, role FROM users WHERE id = ? LIMIT 1').get(cleanTargetId);
    } else if (cleanTargetName) {
        targetUser = db.prepare('SELECT id, username, sso_uid, role FROM users WHERE lower(trim(username)) = lower(?) LIMIT 1').get(cleanTargetName);
    } else {
        return { ok: false, status: 400, code: 'TARGET_TEACHER_REQUIRED', error: '请选择接任主班主任的教师账号' };
    }

    if (!targetUser) {
        return { ok: false, status: 404, code: 'TEACHER_NOT_FOUND', error: '未找到目标接任教师账号' };
    }
    if (targetUser.role !== 'user') {
        return { ok: false, status: 403, code: 'ADMIN_TRANSFER_FORBIDDEN', error: '不可将班级主权移交给管理员账号' };
    }
    if (Number(targetUser.id) === ownerUserId) {
        return { ok: false, status: 400, code: 'INVALID_TRANSFER_TARGET', error: '目标教师已经是当前主班主任' };
    }

    const keep = Boolean(keepAsCollaborator);
    const demotedPerms = keep ? normalizeCollaboratorPermissions(collaboratorPermissions) : null;

    const txResult = db.transaction(() => {
        const cls = db.prepare('SELECT id, catalog_code, owner_teacher_id, title FROM classes WHERE id = ? LIMIT 1').get(classId);
        if (!cls) {
            return { ok: false, status: 404, code: 'CLASS_NOT_FOUND', error: '班级不存在' };
        }
        if (Number(cls.owner_teacher_id) !== ownerUserId) {
            return { ok: false, status: 403, code: 'COLLABORATOR_PERMISSION_DENIED', error: '仅主班主任可执行班级主权移交' };
        }

        db.prepare('UPDATE classes SET owner_teacher_id = ? WHERE id = ?').run(targetUser.id, classId);

        db.prepare(`
            INSERT INTO class_teachers (class_id, teacher_id, role, permissions_json)
            VALUES (?, ?, 'owner', '{}')
            ON CONFLICT(class_id, teacher_id) DO UPDATE SET
                role = 'owner',
                permissions_json = '{}'
        `).run(classId, targetUser.id);

        if (keep) {
            db.prepare(`
                INSERT INTO class_teachers (class_id, teacher_id, role, permissions_json)
                VALUES (?, ?, 'collaborator', ?)
                ON CONFLICT(class_id, teacher_id) DO UPDATE SET
                    role = 'collaborator',
                    permissions_json = excluded.permissions_json
            `).run(classId, ownerUserId, JSON.stringify(demotedPerms));
        } else {
            db.prepare('DELETE FROM class_teachers WHERE class_id = ? AND teacher_id = ?').run(classId, ownerUserId);
        }

        if (cls.catalog_code) {
            const catRow = db.prepare('SELECT catalog_code, assigned_teacher_id, assigned_sso_uid FROM school_class_catalog WHERE catalog_code = ?').get(cls.catalog_code);
            if (catRow) {
                const pointsToOldOwner = (
                    catRow.assigned_teacher_id == null
                    || Number(catRow.assigned_teacher_id) === ownerUserId
                    || (ownerRow.sso_uid && catRow.assigned_sso_uid === ownerRow.sso_uid)
                );
                db.prepare(`
                    UPDATE school_class_catalog
                    SET assigned_teacher_id = ?,
                        assigned_sso_uid = ?
                    WHERE catalog_code = ?
                `).run(
                    targetUser.id,
                    pointsToOldOwner ? (targetUser.sso_uid || null) : catRow.assigned_sso_uid,
                    cls.catalog_code
                );
            }
        }

        const nextMeta = bumpClassMetaUpdatedAt(db, classId, nowMs);
        appendClassAuditLog(db, classId, {
            action: 'class_owner_transferred',
            fromTeacherId: ownerUserId,
            fromUsername: ownerRow.username,
            toTeacherId: Number(targetUser.id),
            toUsername: targetUser.username,
            keepAsCollaborator: keep,
            collaboratorPermissions: demotedPerms,
            catalogCode: cls.catalog_code || null,
            ts: nowMs
        });

        return {
            ok: true,
            classId,
            title: cls.title,
            catalogCode: cls.catalog_code || null,
            newOwner: {
                teacherId: Number(targetUser.id),
                username: targetUser.username
            },
            previousOwner: {
                teacherId: ownerUserId,
                username: ownerRow.username,
                keptAsCollaborator: keep,
                ...(keep ? { permissions: demotedPerms } : {})
            },
            updatedAt: nextMeta.updatedAt
        };
    })();

    if (txResult.ok) {
        sseHub?.broadcastStateUpdate?.(classId, 'state', { reason: 'owner_transferred' }, testSessionId);
    }

    return txResult;
};

const promoteClassGrade = ({
    db,
    classId,
    operatorUser,
    nextGradeLabel = '',
    nextTitle = '',
    nextCatalogCode = '',
    termLabel = '',
    nowMs = Date.now(),
    sseHub = null,
    testSessionId = null
}) => {
    const cleanGrade = typeof nextGradeLabel === 'string' ? nextGradeLabel.trim().slice(0, 32) : '';
    const cleanTitle = typeof nextTitle === 'string' ? nextTitle.trim().slice(0, 80) : '';
    const cleanCatalogCode = typeof nextCatalogCode === 'string' ? nextCatalogCode.trim().slice(0, 64) : '';
    const cleanTermLabel = typeof termLabel === 'string' ? termLabel.trim().slice(0, 40) : '';

    if (!cleanGrade) {
        return { ok: false, status: 400, code: 'GRADE_LABEL_REQUIRED', error: '请填写升班后的目标年级名称' };
    }

    let catalogEntry = null;
    if (cleanCatalogCode) {
        const deployment = getDeploymentSettings(db);
        if (deployment.mode !== 'school') {
            return { ok: false, status: 400, code: 'SCHOOL_MODE_REQUIRED', error: '仅校园模式下可绑定全校班级目录' };
        }
        catalogEntry = db.prepare(`
            SELECT catalog_code, grade_name, class_name, display_name, assigned_teacher_id, assigned_sso_uid
            FROM school_class_catalog
            WHERE catalog_code = ? AND active = 1
            LIMIT 1
        `).get(cleanCatalogCode);
        if (!catalogEntry) {
            return { ok: false, status: 404, code: 'CATALOG_NOT_FOUND', error: '未在全校班级目录中找到目标班级' };
        }
        const conflict = db.prepare('SELECT id FROM classes WHERE catalog_code = ? AND id != ? LIMIT 1').get(cleanCatalogCode, classId);
        if (conflict) {
            return { ok: false, status: 409, code: 'CATALOG_ALREADY_CLAIMED', error: '目标班级目录已被其他班级占用' };
        }
        if (!isTeacherAuthorizedForCatalog(db, operatorUser?.id, catalogEntry)) {
            return { ok: false, status: 403, code: 'CATALOG_FORBIDDEN', error: '您尚未获得目标班级目录的认领授权' };
        }
    }

    const txResult = db.transaction(() => {
        const cls = db.prepare('SELECT id, catalog_code, title, grade_label, config_json FROM classes WHERE id = ? LIMIT 1').get(classId);
        if (!cls) {
            return { ok: false, status: 404, code: 'CLASS_NOT_FOUND', error: '班级不存在' };
        }

        const currentConfig = parseJsonSafe(cls.config_json, {}) || {};
        const currentSys = isPlainObject(currentConfig.systemConfig) ? currentConfig.systemConfig : {};
        const finalTitle = cleanTitle || catalogEntry?.display_name || cls.title;
        const finalCatalogCode = cleanCatalogCode || cls.catalog_code || null;

        const gradeHistory = Array.isArray(currentSys.gradeHistory) ? [...currentSys.gradeHistory] : [];
        const record = {
            fromGrade: cls.grade_label || '',
            toGrade: cleanGrade,
            fromTitle: cls.title || '',
            toTitle: finalTitle,
            fromCatalogCode: cls.catalog_code || null,
            toCatalogCode: finalCatalogCode,
            termLabel: cleanTermLabel || null,
            promotedAt: nowMs,
            operatorId: Number(operatorUser?.id),
            operatorUsername: operatorUser?.username || ''
        };
        gradeHistory.push(record);

        const nextConfig = {
            ...currentConfig,
            systemConfig: {
                ...currentSys,
                className: finalTitle,
                gradeHistory
            }
        };

        db.prepare(`
            UPDATE classes
            SET grade_label = ?,
                title = ?,
                catalog_code = ?,
                config_json = ?
            WHERE id = ?
        `).run(cleanGrade, finalTitle, finalCatalogCode, JSON.stringify(nextConfig), classId);

        updateDomainFlag(db, classId, 'hasConfig', true);
        const nextMeta = bumpClassMetaUpdatedAt(db, classId, nowMs);
        appendClassAuditLog(db, classId, {
            action: 'class_grade_promoted',
            ...record,
            ts: nowMs
        });

        return {
            ok: true,
            classId,
            title: finalTitle,
            gradeLabel: cleanGrade,
            catalogCode: finalCatalogCode,
            gradeHistory,
            updatedAt: nextMeta.updatedAt
        };
    })();

    if (txResult.ok) {
        sseHub?.broadcastStateUpdate?.(classId, 'config', { reason: 'class_promoted' }, testSessionId);
    }

    return txResult;
};

const transferOrArchiveStudent = ({
    db,
    classId,
    enrollmentId,
    operatorUser,
    mode = 'archive',
    targetClassId = null,
    reason = '',
    nowMs = Date.now(),
    sseHub = null,
    testSessionId = null
}) => {
    const cleanMode = String(mode || '').trim();
    if (!['archive', 'transfer'].includes(cleanMode)) {
        return { ok: false, status: 400, code: 'INVALID_TRANSFER_MODE', error: 'mode 必须为 archive 或 transfer' };
    }

    const cleanEnrollmentId = String(enrollmentId || '').trim();
    const cleanReason = typeof reason === 'string' ? reason.trim().slice(0, 200) : '';
    const cleanTargetClassId = typeof targetClassId === 'string' ? targetClassId.trim() : '';

    const source = db.prepare(`
        SELECT ce.*, sa.name AS student_name, sa.student_no
        FROM class_enrollments ce
        INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
        WHERE ce.id = ? AND ce.class_id = ?
        LIMIT 1
    `).get(cleanEnrollmentId, classId);

    if (!source) {
        return { ok: false, status: 404, code: 'ENROLLMENT_NOT_FOUND', error: '未找到本班学生记录' };
    }
    if (source.status !== 'active') {
        return { ok: false, status: 409, code: 'ENROLLMENT_NOT_ACTIVE', error: '该学生当前不在籍，不可重复归档或转班' };
    }

    let targetClass = null;
    if (cleanMode === 'transfer') {
        if (!cleanTargetClassId || cleanTargetClassId === classId) {
            return { ok: false, status: 400, code: 'INVALID_TARGET_CLASS', error: '请选择有效的目标班级（不能与当前班级相同）' };
        }
        targetClass = db.prepare('SELECT id, title, owner_teacher_id FROM classes WHERE id = ? LIMIT 1').get(cleanTargetClassId);
        if (!targetClass) {
            return { ok: false, status: 404, code: 'TARGET_CLASS_NOT_FOUND', error: '目标班级不存在' };
        }

        const operatorId = Number(operatorUser?.id);
        let hasTargetAccess = Number(targetClass.owner_teacher_id) === operatorId;
        if (!hasTargetAccess) {
            const targetMembership = db.prepare(`
                SELECT role, permissions_json
                FROM class_teachers
                WHERE class_id = ? AND teacher_id = ?
                LIMIT 1
            `).get(cleanTargetClassId, operatorId);
            if (targetMembership) {
                if (targetMembership.role === 'owner') {
                    hasTargetAccess = true;
                } else {
                    const targetPerms = normalizeCollaboratorPermissions(targetMembership.permissions_json);
                    hasTargetAccess = targetPerms.rosterManage === true;
                }
            }
        }
        if (!hasTargetAccess) {
            return {
                ok: false,
                status: 403,
                code: 'TARGET_CLASS_FORBIDDEN',
                error: '您不具备目标班级的名册管理权限，无法转入学生'
            };
        }
    }

    const txResult = db.transaction(() => {
        const freshSource = db.prepare('SELECT * FROM class_enrollments WHERE id = ? AND class_id = ?').get(cleanEnrollmentId, classId);
        if (!freshSource || freshSource.status !== 'active') {
            return { ok: false, status: 409, code: 'ENROLLMENT_NOT_ACTIVE', error: '该学生当前不在籍，不可重复归档或转班' };
        }

        let targetEnrollmentId = null;
        if (cleanMode === 'transfer') {
            const existingTarget = db.prepare(`
                SELECT * FROM class_enrollments
                WHERE class_id = ? AND student_account_id = ?
                LIMIT 1
            `).get(cleanTargetClassId, freshSource.student_account_id);

            if (existingTarget && existingTarget.status === 'active') {
                return {
                    ok: false,
                    status: 409,
                    code: 'ALREADY_ENROLLED_IN_TARGET',
                    error: '该学生已在目标班级在籍名单中'
                };
            }

            const sourceProfile = parseJsonSafe(freshSource.profile_json, {}) || {};
            const targetActiveCount = Number(
                db.prepare("SELECT COUNT(*) AS count FROM class_enrollments WHERE class_id = ? AND status = 'active'").get(cleanTargetClassId)?.count
            ) || 0;

            targetEnrollmentId = existingTarget
                ? existingTarget.id
                : `enr_${cleanTargetClassId}_${crypto.randomBytes(6).toString('hex')}`;

            const targetProfile = {
                legacyId: targetEnrollmentId,
                legacyIdType: 'string',
                hasId: true,
                hasName: true,
                hasZizai: true,
                hasPenalty: true,
                hasBalance: true,
                hasGroup: false,
                groupValueType: 'absent',
                hasDorm: false,
                dormValueType: 'absent',
                hasGender: Boolean(sourceProfile.hasGender),
                ...(sourceProfile.hasGender ? { gender: sourceProfile.gender } : {}),
                hasRole: false,
                hasStudentNo: Boolean(source.student_no || sourceProfile.hasStudentNo),
                ...(source.student_no ? { rawStudentNo: source.student_no } : {}),
                sortOrder: targetActiveCount,
                transferredFrom: {
                    classId,
                    enrollmentId: freshSource.id,
                    reason: cleanReason || null,
                    atMs: nowMs
                }
            };

            if (existingTarget) {
                db.prepare(`
                    UPDATE class_enrollments
                    SET status = 'active',
                        seat_or_no = NULL,
                        group_id = NULL,
                        dorm_id = NULL,
                        zizai = 0,
                        penalty = 0,
                        balance = 0,
                        profile_json = ?,
                        avatar_json = '{}',
                        archived_at = NULL
                    WHERE id = ?
                `).run(JSON.stringify(targetProfile), targetEnrollmentId);
            } else {
                db.prepare(`
                    INSERT INTO class_enrollments (
                        id, class_id, student_account_id, status,
                        zizai, penalty, balance,
                        pin_hash, must_change_pin,
                        profile_json, avatar_json, archived_at
                    ) VALUES (?, ?, ?, 'active', 0, 0, 0, ?, ?, ?, '{}', NULL)
                `).run(
                    targetEnrollmentId,
                    cleanTargetClassId,
                    freshSource.student_account_id,
                    freshSource.pin_hash || null,
                    freshSource.must_change_pin ?? 1,
                    JSON.stringify(targetProfile)
                );
            }

            updateDomainFlag(db, cleanTargetClassId, 'hasStudents', true);
            bumpClassMetaUpdatedAt(db, cleanTargetClassId, nowMs);
            appendClassAuditLog(db, cleanTargetClassId, {
                action: 'student_transferred_in',
                studentAccountId: freshSource.student_account_id,
                studentName: source.student_name,
                fromClassId: classId,
                fromEnrollmentId: freshSource.id,
                targetEnrollmentId,
                reason: cleanReason || null,
                operatorId: Number(operatorUser?.id),
                operatorUsername: operatorUser?.username || '',
                ts: nowMs
            });
        }

        const sourceProfile = parseJsonSafe(freshSource.profile_json, {}) || {};
        sourceProfile.transferOut = {
            mode: cleanMode,
            targetClassId: cleanMode === 'transfer' ? cleanTargetClassId : null,
            targetEnrollmentId,
            reason: cleanReason || null,
            atMs: nowMs,
            operatorId: Number(operatorUser?.id)
        };

        db.prepare(`
            UPDATE class_enrollments
            SET status = 'archived',
                archived_at = CURRENT_TIMESTAMP,
                profile_json = ?
            WHERE id = ? AND class_id = ?
        `).run(JSON.stringify(sourceProfile), freshSource.id, classId);

        db.prepare('DELETE FROM enrollment_roles WHERE enrollment_id = ?').run(freshSource.id);
        revokeSessionsForEnrollment(db, freshSource.id, nowMs);

        updateDomainFlag(db, classId, 'hasStudents', true);
        const sourceMeta = bumpClassMetaUpdatedAt(db, classId, nowMs);
        appendClassAuditLog(db, classId, {
            action: cleanMode === 'transfer' ? 'student_transferred_out' : 'student_archived',
            studentAccountId: freshSource.student_account_id,
            studentName: source.student_name,
            enrollmentId: freshSource.id,
            targetClassId: cleanMode === 'transfer' ? cleanTargetClassId : null,
            targetEnrollmentId,
            reason: cleanReason || null,
            operatorId: Number(operatorUser?.id),
            operatorUsername: operatorUser?.username || '',
            ts: nowMs
        });

        return {
            ok: true,
            mode: cleanMode,
            sourceClassId: classId,
            sourceEnrollmentId: freshSource.id,
            studentAccountId: freshSource.student_account_id,
            studentName: source.student_name,
            ...(cleanMode === 'transfer' ? { targetClassId: cleanTargetClassId, targetEnrollmentId } : {}),
            updatedAt: sourceMeta.updatedAt
        };
    })();

    if (txResult.ok) {
        sseHub?.broadcastStateUpdate?.(classId, 'roster', { reason: cleanMode }, testSessionId);
        if (cleanMode === 'transfer' && cleanTargetClassId) {
            sseHub?.broadcastStateUpdate?.(cleanTargetClassId, 'roster', { reason: 'transfer_in' }, testSessionId);
        }
    }

    return txResult;
};

const listArchivedStudents = (db, classId) => {
    const rows = db.prepare(`
        SELECT
            ce.id AS enrollment_id,
            ce.student_account_id,
            ce.zizai,
            ce.penalty,
            ce.balance,
            ce.joined_at,
            ce.archived_at,
            ce.profile_json,
            sa.name,
            sa.student_no
        FROM class_enrollments ce
        INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
        WHERE ce.class_id = ? AND ce.status = 'archived'
        ORDER BY ce.archived_at DESC, ce.rowid DESC
    `).all(classId);

    return rows.map((row) => {
        const profile = parseJsonSafe(row.profile_json, {}) || {};
        return {
            enrollmentId: row.enrollment_id,
            studentAccountId: row.student_account_id,
            name: row.name,
            studentNo: row.student_no || '',
            zizai: Number(row.zizai) || 0,
            penalty: Number(row.penalty) || 0,
            balance: Number(row.balance) || 0,
            joinedAt: row.joined_at || null,
            archivedAt: row.archived_at || null,
            transferOut: isPlainObject(profile.transferOut) ? profile.transferOut : null
        };
    });
};

module.exports = {
    DEFAULT_COLLABORATOR_PERMISSIONS,
    OWNER_FULL_PERMISSIONS,
    COLLABORATOR_PERMISSION_KEYS,
    normalizeCollaboratorPermissions,
    getRequestedClassIdFromRequest,
    resolveTeacherClassContext,
    createResolveTeacherClassMiddleware,
    requireClassPermission,
    validateCollaboratorDataMutation,
    isTeacherAuthorizedForCatalog,
    listAccessibleClassesForTeacher,
    listClassCollaborators,
    searchCollaboratorCandidates,
    inviteOrUpdateCollaborator,
    updateCollaboratorPermissions,
    removeCollaborator,
    transferClassOwner,
    promoteClassGrade,
    transferOrArchiveStudent,
    listArchivedStudents
};
