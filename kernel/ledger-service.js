const crypto = require('crypto');
const {
    STANDARD_POINT_CATEGORIES,
    STANDARD_POINT_SCENES,
    normalizeStandardCategory,
    normalizeStandardScene
} = require('./taxonomy');
const { STD_EVENTS } = require('./event-bus');
const {
    readDomainFlags,
    updateDomainFlag,
    readPluginStorageRow,
    upsertPluginStorageValue
} = require('./v2-store');

const STANDARD_CATEGORY_SET = new Set(STANDARD_POINT_CATEGORIES);
const STANDARD_SCENE_SET = new Set(STANDARD_POINT_SCENES);

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const parseJsonSafe = (raw, fallback = null) => {
    if (typeof raw !== 'string' || !raw) return fallback;
    try {
        return JSON.parse(raw);
    } catch (_) {
        return fallback;
    }
};

const syncCustomRegisterEntriesByLedgerIds = (db, classId, ledgerIds, nextStatus, nowMs) => {
    const idSet = new Set((Array.isArray(ledgerIds) ? ledgerIds : []).map((id) => String(id || '').trim()).filter(Boolean));
    if (idSet.size === 0) return [];

    const row = readPluginStorageRow(db, classId, 'official.custom-register', 'entries');
    const entries = parseJsonSafe(row?.storage_value, null);
    if (!Array.isArray(entries) || entries.length === 0) return [];

    const defsRow = readPluginStorageRow(db, classId, 'official.custom-register', 'definitions');
    const defs = parseJsonSafe(defsRow?.storage_value, []);
    const emitsByKey = new Map(
        (Array.isArray(defs) ? defs : [])
            .filter((d) => d && d.key && typeof d.emits === 'string' && d.emits.trim())
            .map((d) => [d.key, d.emits.trim()])
    );

    let changed = false;
    const newlyAppliedEntries = [];
    const nextEntries = entries.map((entry) => {
        if (!entry || !entry.ledgerId || !idSet.has(String(entry.ledgerId))) {
            return entry;
        }
        changed = true;
        const updated = { ...entry, status: nextStatus };
        if (nextStatus === 'applied') updated.approvedAtMs = nowMs;
        if (nextStatus === 'rejected') updated.rejectedAtMs = nowMs;
        if (nextStatus === 'reverted') updated.revertedAtMs = nowMs;
        if (nextStatus === 'applied' && entry.status !== 'applied') {
            newlyAppliedEntries.push({
                entry: updated,
                emits: (typeof entry.emits === 'string' && entry.emits.trim()) ? entry.emits.trim() : (emitsByKey.get(entry.key) || '')
            });
        }
        return updated;
    });

    if (changed) {
        upsertPluginStorageValue(db, classId, 'official.custom-register', 'entries', nextEntries);
    }
    return newlyAppliedEntries;
};

const restoreTypedValue = (rawStr, typeHint) => {
    if (typeHint === 'undefined') return undefined;
    if (typeHint === 'null' || rawStr == null) return null;
    if (typeHint === 'number') {
        const parsed = Number(rawStr);
        return Number.isFinite(parsed) ? parsed : rawStr;
    }
    return String(rawStr);
};

const getStudentLegacyRef = (enrollmentRow) => {
    const profile = parseJsonSafe(enrollmentRow?.profile_json, {}) || {};
    if (profile.legacyId !== undefined && profile.legacyId !== null) {
        const typed = restoreTypedValue(profile.legacyId, profile.legacyIdType);
        return {
            historyStudentId: typed,
            storageKey: String(typed)
        };
    }
    return {
        historyStudentId: enrollmentRow?.student_account_id || enrollmentRow?.id,
        storageKey: String(enrollmentRow?.student_account_id || enrollmentRow?.id || '')
    };
};

const bumpClassMetaUpdatedAt = (db, classId, nowMs) => {
    const metaRow = readPluginStorageRow(db, classId, 'core', '__meta');
    const existing = parseJsonSafe(metaRow?.storage_value, {}) || {};
    const existingUpdatedAt = Number(existing.updatedAt) || 0;
    const nextUpdatedAt = Math.max(Number(nowMs) || Date.now(), existingUpdatedAt + 1);
    const nextMeta = { ...existing, updatedAt: nextUpdatedAt };
    upsertPluginStorageValue(db, classId, 'core', '__meta', nextMeta);
    return nextMeta;
};

const readClassConfigSafe = (db, classId) => {
    const row = db.prepare('SELECT config_json FROM classes WHERE id = ?').get(classId);
    const parsed = parseJsonSafe(row?.config_json, {});
    return isPlainObject(parsed) ? parsed : {};
};

const getLocalDayRangeMs = (nowMs) => {
    const d = new Date(nowMs);
    const start = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
    return { startMs: start, endMs: start + 24 * 60 * 60 * 1000 };
};

const sanitizeRoleCapabilities = (input = {}) => {
    const source = isPlainObject(input) ? input : {};
    const rawCategories = Array.isArray(source.allowedCategories) ? source.allowedCategories : ['纪律', '卫生'];
    const allowedCategories = [...new Set(
        rawCategories
            .map((cat) => String(cat || '').trim())
            .filter((cat) => STANDARD_CATEGORY_SET.has(cat))
    )];
    if (allowedCategories.length === 0) {
        allowedCategories.push('纪律');
    }

    const rawScenes = Array.isArray(source.allowedScenes) ? source.allowedScenes : ['班级', '宿舍'];
    const allowedScenes = [...new Set(
        rawScenes
            .map((sc) => String(sc || '').trim())
            .filter((sc) => STANDARD_SCENE_SET.has(sc))
    )];
    if (allowedScenes.length === 0) {
        allowedScenes.push('班级');
    }

    let minDelta = Number.isFinite(Number(source.minDelta)) ? Number(source.minDelta) : -5;
    let maxDelta = Number.isFinite(Number(source.maxDelta)) ? Number(source.maxDelta) : 5;
    minDelta = Math.max(-50, Math.min(50, minDelta));
    maxDelta = Math.max(-50, Math.min(50, maxDelta));
    if (minDelta > maxDelta) {
        const tmp = minDelta;
        minDelta = maxDelta;
        maxDelta = tmp;
    }

    const dailyLimit = Math.max(1, Math.min(200, Math.floor(Number(source.dailyLimit) || 30)));

    return {
        canAdjustPoints: source.canAdjustPoints !== false,
        canRecordAttendance: Boolean(source.canRecordAttendance),
        canModerateMessages: Boolean(source.canModerateMessages),
        allowSelfAdjust: source.allowSelfAdjust === true,
        allowedCategories,
        allowedScenes,
        minDelta,
        maxDelta,
        dailyLimit
    };
};

const listClassRoles = (db, classId) => {
    const roles = db.prepare(`
        SELECT id, class_id, name, approval_required, capabilities_json
        FROM class_roles
        WHERE class_id = ?
        ORDER BY rowid ASC
    `).all(classId);

    const assignments = db.prepare(`
        SELECT er.role_id, ce.id AS enrollment_id, sa.name AS student_name
        FROM enrollment_roles er
        INNER JOIN class_enrollments ce ON ce.id = er.enrollment_id
        INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
        WHERE ce.class_id = ? AND ce.status = 'active'
        ORDER BY ce.rowid ASC
    `).all(classId);

    const membersByRole = new Map();
    assignments.forEach((row) => {
        if (!membersByRole.has(row.role_id)) {
            membersByRole.set(row.role_id, []);
        }
        membersByRole.get(row.role_id).push({
            enrollmentId: row.enrollment_id,
            name: row.student_name
        });
    });

    return roles.map((role) => ({
        id: role.id,
        classId: role.class_id,
        name: role.name,
        approvalRequired: Boolean(role.approval_required),
        capabilities: sanitizeRoleCapabilities(parseJsonSafe(role.capabilities_json, {})),
        members: membersByRole.get(role.id) || [],
        memberEnrollmentIds: (membersByRole.get(role.id) || []).map((m) => m.enrollmentId)
    }));
};

const upsertClassRole = (db, classId, payload = {}) => {
    const name = String(payload.name || '').trim().slice(0, 30);
    if (!name) {
        return { ok: false, status: 400, error: '班委岗位名称不能为空' };
    }

    const approvalRequired = payload.approvalRequired ? 1 : 0;
    const capabilities = sanitizeRoleCapabilities(payload.capabilities);
    const requestedId = typeof payload.id === 'string' && payload.id.trim() ? payload.id.trim() : null;

    if (requestedId) {
        const existing = db.prepare('SELECT id FROM class_roles WHERE id = ? AND class_id = ?').get(requestedId, classId);
        if (!existing) {
            return { ok: false, status: 404, error: '未找到对应的班委岗位' };
        }
        db.prepare(`
            UPDATE class_roles
            SET name = ?, approval_required = ?, capabilities_json = ?
            WHERE id = ? AND class_id = ?
        `).run(name, approvalRequired, JSON.stringify(capabilities), requestedId, classId);

        if (Array.isArray(payload.memberEnrollmentIds)) {
            setRoleMembers(db, classId, requestedId, payload.memberEnrollmentIds);
        }
        return {
            ok: true,
            role: listClassRoles(db, classId).find((r) => r.id === requestedId)
        };
    }

    const roleId = `role_${crypto.randomBytes(6).toString('hex')}`;
    db.prepare(`
        INSERT INTO class_roles (id, class_id, name, approval_required, capabilities_json)
        VALUES (?, ?, ?, ?, ?)
    `).run(roleId, classId, name, approvalRequired, JSON.stringify(capabilities));

    if (Array.isArray(payload.memberEnrollmentIds)) {
        setRoleMembers(db, classId, roleId, payload.memberEnrollmentIds);
    }

    return {
        ok: true,
        role: listClassRoles(db, classId).find((r) => r.id === roleId)
    };
};

const deleteClassRole = (db, classId, roleId) => {
    const result = db.prepare('DELETE FROM class_roles WHERE id = ? AND class_id = ?').run(String(roleId), classId);
    return { deleted: result.changes > 0 };
};

const setRoleMembers = (db, classId, roleId, enrollmentIds = []) => {
    const role = db.prepare('SELECT id FROM class_roles WHERE id = ? AND class_id = ?').get(String(roleId), classId);
    if (!role) {
        return { ok: false, status: 404, error: '未找到班委岗位' };
    }

    const activeEnrollments = new Set(
        db.prepare("SELECT id FROM class_enrollments WHERE class_id = ? AND status = 'active'").pluck().all(classId)
    );
    const validIds = [...new Set(
        (Array.isArray(enrollmentIds) ? enrollmentIds : [])
            .map((id) => String(id || '').trim())
            .filter((id) => activeEnrollments.has(id))
    )];

    db.transaction(() => {
        db.prepare('DELETE FROM enrollment_roles WHERE role_id = ?').run(role.id);
        const insertStmt = db.prepare('INSERT INTO enrollment_roles (enrollment_id, role_id) VALUES (?, ?)');
        validIds.forEach((eid) => insertStmt.run(eid, role.id));
    })();

    return { ok: true, memberEnrollmentIds: validIds };
};

const countOfficerActionsToday = (db, classId, operatorEnrollmentId, nowMs) => {
    const { startMs, endMs } = getLocalDayRangeMs(nowMs);
    const row = db.prepare(`
        SELECT COUNT(*) AS count
        FROM point_ledger
        WHERE class_id = ?
          AND operator_type = 'student_officer'
          AND operator_id = ?
          AND status IN ('applied', 'pending_approval')
          AND event_ts_ms >= ?
          AND event_ts_ms < ?
    `).get(classId, String(operatorEnrollmentId), startMs, endMs);
    return Number(row?.count) || 0;
};

const getOfficerRolesWithQuota = (db, classId, enrollmentId, nowMs) => {
    const usedToday = countOfficerActionsToday(db, classId, enrollmentId, nowMs);
    const rows = db.prepare(`
        SELECT cr.id, cr.name, cr.approval_required, cr.capabilities_json
        FROM enrollment_roles er
        INNER JOIN class_roles cr ON cr.id = er.role_id
        WHERE er.enrollment_id = ? AND cr.class_id = ?
        ORDER BY cr.rowid ASC
    `).all(enrollmentId, classId);

    return rows.map((row) => {
        const capabilities = sanitizeRoleCapabilities(parseJsonSafe(row.capabilities_json, {}));
        return {
            id: row.id,
            name: row.name,
            approvalRequired: Boolean(row.approval_required),
            capabilities,
            usedToday,
            remainingToday: Math.max(0, capabilities.dailyLimit - usedToday)
        };
    });
};

const buildV1CompatibleMeta = ({
    historyId,
    studentId,
    studentName,
    val,
    snapshot,
    type,
    scene,
    category,
    extra = {}
}) => {
    const hasId = historyId != null;
    const hasStudentId = studentId != null;
    return JSON.stringify({
        hasId,
        legacyId: hasId ? String(historyId) : undefined,
        legacyIdType: !hasId ? 'undefined' : typeof historyId,
        hasTs: true,
        hasStudentId,
        studentId: hasStudentId ? String(studentId) : undefined,
        studentIdType: !hasStudentId ? 'undefined' : typeof studentId,
        hasStudentName: true,
        studentName: String(studentName || ''),
        hasVal: true,
        val,
        hasReason: true,
        hasSnapshot: true,
        snapshot,
        hasType: true,
        type,
        hasScene: true,
        rawScene: scene,
        hasCategory: true,
        rawCategory: category,
        hasIsUndoLog: extra.isUndoLog === true,
        isUndoLog: extra.isUndoLog === true ? true : undefined,
        hasSource: true,
        source: extra.source || 'officer-terminal',
        extraFields: isPlainObject(extra.extraFields) ? extra.extraFields : {}
    });
};

const formatLedgerRowSummary = (row) => {
    const meta = parseJsonSafe(row.meta_json, {}) || {};
    const extra = isPlainObject(meta.extraFields) ? meta.extraFields : {};
    const val = Number(meta.val ?? row.delta_balance ?? 0);
    return {
        id: row.id,
        classId: row.class_id,
        enrollmentId: row.enrollment_id,
        studentName: row.student_name || meta.studentName || '',
        deltaZizai: Number(row.delta_zizai) || 0,
        deltaPenalty: Number(row.delta_penalty) || 0,
        deltaBalance: Number(row.delta_balance) || 0,
        val,
        type: meta.type || (val >= 0 ? 'bonus' : 'penalty'),
        isUndoLog: meta.isUndoLog === true,
        scene: row.scene,
        category: row.category,
        subCategory: row.sub_category || null,
        reason: row.reason,
        status: row.status,
        operatorType: row.operator_type,
        operatorId: row.operator_id,
        operatorLabel: row.operator_label,
        sourcePluginId: row.source_plugin_id,
        revertedById: row.reverted_by_id || null,
        batchId: extra.batchId || null,
        roleId: extra.roleId || null,
        roleName: extra.roleName || null,
        terminalType: extra.terminalType || null,
        rejectReason: extra.rejectReason || null,
        eventTsMs: Number(row.event_ts_ms) || 0,
        seq: Number(row.seq) || 0
    };
};

const submitOfficerPointAdjustment = ({
    db,
    eventBus,
    classId,
    actorEnrollment,
    roleId,
    targetEnrollmentIds,
    delta,
    category,
    subCategory = null,
    scene = '班级',
    reason,
    terminalType,
    idempotencyKey = null,
    nowMs = Date.now(),
    testSessionId = null
}) => {
    const config = readClassConfigSafe(db, classId);
    if (config?.frozen === true) {
        return { ok: false, status: 400, code: 'CLASS_FROZEN', error: '当前班级处于冻结期，无法进行积分变动' };
    }

    const roleRow = db.prepare(`
        SELECT cr.id, cr.name, cr.approval_required, cr.capabilities_json
        FROM enrollment_roles er
        INNER JOIN class_roles cr ON cr.id = er.role_id
        WHERE er.enrollment_id = ? AND cr.class_id = ? AND cr.id = ?
        LIMIT 1
    `).get(actorEnrollment.enrollmentId, classId, String(roleId || ''));

    if (!roleRow) {
        return { ok: false, status: 403, code: 'OFFICER_ROLE_REQUIRED', error: '未获授权使用该班委岗位' };
    }

    const capabilities = sanitizeRoleCapabilities(parseJsonSafe(roleRow.capabilities_json, {}));
    if (!capabilities.canAdjustPoints) {
        return { ok: false, status: 403, code: 'OFFICER_POINTS_FORBIDDEN', error: '该班委岗位未开启加减分权限' };
    }

    const targets = [...new Set(
        (Array.isArray(targetEnrollmentIds) ? targetEnrollmentIds : [])
            .map((id) => String(id || '').trim())
            .filter(Boolean)
    )];
    if (targets.length === 0) {
        return { ok: false, status: 400, code: 'TARGETS_REQUIRED', error: '请至少选择一名学生' };
    }
    if (targets.length > 60) {
        return { ok: false, status: 400, code: 'TOO_MANY_TARGETS', error: '单次最多选择 60 名学生' };
    }

    if (!capabilities.allowSelfAdjust && targets.includes(String(actorEnrollment.enrollmentId))) {
        return {
            ok: false,
            status: 403,
            code: 'SELF_ADJUSTMENT_FORBIDDEN',
            error: '班委不得给自己加分或改分'
        };
    }

    const numericDelta = Number(delta);
    if (!Number.isFinite(numericDelta) || numericDelta === 0) {
        return { ok: false, status: 400, code: 'INVALID_DELTA', error: '分值必须为非零有效数字' };
    }
    if (numericDelta < capabilities.minDelta || numericDelta > capabilities.maxDelta) {
        return {
            ok: false,
            status: 400,
            code: 'DELTA_OUT_OF_RANGE',
            error: `超出本岗位单次分值范围（${capabilities.minDelta} ~ ${capabilities.maxDelta}）`
        };
    }

    const rawCat = String(category || '').trim();
    if (!STANDARD_CATEGORY_SET.has(rawCat) || !capabilities.allowedCategories.includes(rawCat)) {
        return {
            ok: false,
            status: 403,
            code: 'CATEGORY_NOT_ALLOWED',
            error: `岗位无权操作分类“${rawCat || '空'}”`
        };
    }

    const rawScene = normalizeStandardScene(scene);
    if (!capabilities.allowedScenes.includes(rawScene)) {
        return {
            ok: false,
            status: 403,
            code: 'SCENE_NOT_ALLOWED',
            error: `岗位无权操作场景“${rawScene}”`
        };
    }

    const cleanReason = String(reason || '').trim();
    if (!cleanReason || cleanReason.length > 120) {
        return { ok: false, status: 400, code: 'INVALID_REASON', error: '请填写 1~120 字的原因说明' };
    }

    const cleanSubCategory = typeof subCategory === 'string' && subCategory.trim()
        ? subCategory.trim().slice(0, 40)
        : null;
    const cleanIdempotency = typeof idempotencyKey === 'string' && idempotencyKey.trim()
        ? idempotencyKey.trim().slice(0, 96)
        : null;
    const idempotencyPayloadHash = crypto.createHash('sha256').update(JSON.stringify({
        roleId: roleRow.id,
        targets: [...targets].sort(),
        delta: numericDelta,
        category: rawCat,
        subCategory: cleanSubCategory,
        scene: rawScene,
        reason: cleanReason
    })).digest('hex');

    if (cleanIdempotency) {
        const keyPrefix = `${classId}:officer:${actorEnrollment.enrollmentId}:${cleanIdempotency}:`;
        const existingRows = db.prepare(`
            SELECT pl.*, sa.name AS student_name
            FROM point_ledger pl
            LEFT JOIN class_enrollments ce ON ce.id = pl.enrollment_id
            LEFT JOIN student_accounts sa ON sa.id = ce.student_account_id
            WHERE pl.class_id = ?
              AND pl.operator_id = ?
              AND pl.idempotency_key IS NOT NULL
              AND substr(pl.idempotency_key, 1, ?) = ?
            ORDER BY pl.rowid ASC
        `).all(classId, String(actorEnrollment.enrollmentId), keyPrefix.length, keyPrefix);
        if (existingRows.length > 0) {
            const firstMeta = parseJsonSafe(existingRows[0].meta_json, {}) || {};
            const recordedHash = firstMeta.extraFields?.idempotencyPayloadHash || null;
            if (recordedHash && recordedHash !== idempotencyPayloadHash) {
                return {
                    ok: false,
                    status: 409,
                    code: 'IDEMPOTENCY_KEY_CONFLICT',
                    error: '幂等键已被不同参数的请求占用'
                };
            }
            return {
                ok: true,
                replayed: true,
                queuedForApproval: existingRows[0]?.status === 'pending_approval',
                batchId: firstMeta.extraFields?.batchId || null,
                operatorLabel: existingRows[0]?.operator_label || null,
                entries: existingRows.map(formatLedgerRowSummary)
            };
        }
    }

    const usedToday = countOfficerActionsToday(db, classId, actorEnrollment.enrollmentId, nowMs);
    if (usedToday + targets.length > capabilities.dailyLimit) {
        return {
            ok: false,
            status: 429,
            code: 'OFFICER_DAILY_LIMIT_EXCEEDED',
            error: `已超出今日登记限额（已用 ${usedToday} / 上限 ${capabilities.dailyLimit}）`
        };
    }

    const placeholders = targets.map(() => '?').join(', ');
    const targetRows = db.prepare(`
        SELECT ce.id, ce.student_account_id, ce.zizai, ce.penalty, ce.balance, ce.profile_json, sa.name
        FROM class_enrollments ce
        INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
        WHERE ce.class_id = ? AND ce.status = 'active' AND ce.id IN (${placeholders})
    `).all(classId, ...targets);

    const rowMap = new Map(targetRows.map((row) => [row.id, row]));
    if (rowMap.size !== targets.length) {
        return { ok: false, status: 404, code: 'TARGET_STUDENT_NOT_FOUND', error: '部分目标学生不在本班在籍名单中' };
    }

    const terminalSuffix = terminalType === 'kiosk' ? '一体机登记' : '平板登记';
    const operatorLabel = `${roleRow.name}-${actorEnrollment.studentName}（${terminalSuffix}）`;
    const batchId = `batch_${crypto.randomBytes(6).toString('hex')}`;
    const approvalRequired = Boolean(roleRow.approval_required);
    const entryType = numericDelta > 0 ? 'bonus' : 'penalty';
    const deltaZizai = numericDelta > 0 ? numericDelta : 0;
    const deltaPenalty = numericDelta < 0 ? Math.abs(numericDelta) : 0;
    const deltaBalance = numericDelta;

    const insertedEntries = [];
    const eventsToEmit = [];

    db.transaction(() => {
        let nextSeq = approvalRequired
            ? 0
            : (Number(db.prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM point_ledger WHERE class_id = ? AND status = 'applied'").get(classId)?.max_seq) || 0);

        const updateEnrollmentStmt = db.prepare(`
            UPDATE class_enrollments
            SET zizai = ?, penalty = ?, balance = ?, profile_json = ?
            WHERE id = ?
        `);
        const insertLedgerStmt = db.prepare(`
            INSERT INTO point_ledger (
                id, class_id, enrollment_id,
                delta_zizai, delta_penalty, delta_balance,
                scene, category, sub_category, reason,
                status, operator_type, operator_id, operator_label,
                source_plugin_id, idempotency_key, reverted_by_id,
                event_ts_ms, seq, meta_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'student_officer', ?, ?, 'core', ?, NULL, ?, ?, ?)
        `);

        targets.forEach((targetId, idx) => {
            const row = rowMap.get(targetId);
            const { historyStudentId } = getStudentLegacyRef(row);
            const beforeZizai = Number(row.zizai) || 0;
            const beforePenalty = Number(row.penalty) || 0;
            const beforeBalance = Number(row.balance) || 0;
            const snapshot = {
                zizai: beforeZizai,
                balance: beforeBalance,
                penalty: beforePenalty
            };

            const ledgerId = `pl_${crypto.randomBytes(10).toString('hex')}`;
            const historyId = ledgerId;
            const entryKey = cleanIdempotency
                ? `${classId}:officer:${actorEnrollment.enrollmentId}:${cleanIdempotency}:${idx}`
                : null;
            const status = approvalRequired ? 'pending_approval' : 'applied';
            const seqVal = approvalRequired ? 0 : (nextSeq += 1);

            if (!approvalRequired) {
                const nextZizai = beforeZizai + deltaZizai;
                const nextPenalty = beforePenalty + deltaPenalty;
                const nextBalance = beforeBalance + deltaBalance;
                const profile = parseJsonSafe(row.profile_json, {}) || {};
                if (deltaPenalty > 0) {
                    profile.hasLastPenaltyAt = true;
                    profile.lastPenaltyAt = nowMs;
                }
                updateEnrollmentStmt.run(nextZizai, nextPenalty, nextBalance, JSON.stringify(profile), row.id);
            }

            const metaJson = buildV1CompatibleMeta({
                historyId,
                studentId: historyStudentId,
                studentName: row.name,
                val: numericDelta,
                snapshot,
                type: entryType,
                scene: rawScene,
                category: rawCat,
                extra: {
                    source: terminalType === 'kiosk' ? 'kiosk-officer' : 'tablet-officer',
                    extraFields: {
                        batchId,
                        roleId: roleRow.id,
                        roleName: roleRow.name,
                        terminalType,
                        operatorLabel,
                        ...(cleanIdempotency ? { idempotencyPayloadHash } : {})
                    }
                }
            });

            insertLedgerStmt.run(
                ledgerId,
                classId,
                row.id,
                deltaZizai,
                deltaPenalty,
                deltaBalance,
                rawScene,
                rawCat,
                cleanSubCategory,
                cleanReason,
                status,
                String(actorEnrollment.enrollmentId),
                operatorLabel,
                entryKey,
                nowMs,
                seqVal,
                metaJson
            );

            insertedEntries.push({
                id: ledgerId,
                classId,
                enrollmentId: row.id,
                studentName: row.name,
                deltaZizai,
                deltaPenalty,
                deltaBalance,
                val: numericDelta,
                type: entryType,
                isUndoLog: false,
                scene: rawScene,
                category: rawCat,
                subCategory: cleanSubCategory,
                reason: cleanReason,
                status,
                operatorType: 'student_officer',
                operatorId: String(actorEnrollment.enrollmentId),
                operatorLabel,
                sourcePluginId: 'core',
                revertedById: null,
                batchId,
                roleId: roleRow.id,
                roleName: roleRow.name,
                terminalType,
                eventTsMs: nowMs,
                seq: seqVal
            });

            if (!approvalRequired) {
                eventsToEmit.push({
                    enrollmentId: row.id,
                    studentName: row.name,
                    operatorLabel,
                    deltaBalance,
                    deltaZizai,
                    deltaPenalty,
                    scene: rawScene,
                    category: rawCat,
                    subCategory: cleanSubCategory,
                    reason: cleanReason
                });
            }
        });

        if (!approvalRequired) {
            updateDomainFlag(db, classId, 'hasHistory', true);
            updateDomainFlag(db, classId, 'hasStudents', true);
            bumpClassMetaUpdatedAt(db, classId, nowMs);
        }
    })();

    if (eventBus && eventsToEmit.length > 0) {
        eventsToEmit.forEach((ev) => {
            eventBus.emit({
                classId,
                eventName: STD_EVENTS.POINTS_CHANGED,
                sourcePluginId: 'core',
                testSessionId,
                timestamp: nowMs,
                payload: {
                    enrollmentId: ev.enrollmentId,
                    studentName: ev.studentName,
                    operatorLabel: ev.operatorLabel,
                    isUndoLog: false,
                    entryType,
                    delta: ev.deltaBalance,
                    deltaZizai: ev.deltaZizai,
                    deltaPenalty: ev.deltaPenalty,
                    deltaBalance: ev.deltaBalance,
                    scene: ev.scene,
                    category: ev.category,
                    subCategory: ev.subCategory,
                    reason: ev.reason,
                    sourcePluginId: 'core'
                }
            });
        });
    }

    return {
        ok: true,
        replayed: false,
        queuedForApproval: approvalRequired,
        batchId,
        operatorLabel,
        entries: insertedEntries,
        remainingToday: Math.max(0, capabilities.dailyLimit - (usedToday + targets.length))
    };
};

const listPendingLedger = (db, classId) => {
    const rows = db.prepare(`
        SELECT pl.*, sa.name AS student_name
        FROM point_ledger pl
        LEFT JOIN class_enrollments ce ON ce.id = pl.enrollment_id
        LEFT JOIN student_accounts sa ON sa.id = ce.student_account_id
        WHERE pl.class_id = ? AND pl.status = 'pending_approval'
        ORDER BY pl.event_ts_ms DESC, pl.rowid DESC
    `).all(classId);
    return rows.map(formatLedgerRowSummary);
};

const approvePendingLedgerEntries = ({
    db,
    eventBus,
    classId,
    ledgerIds,
    teacherUser,
    nowMs = Date.now(),
    testSessionId = null
}) => {
    const ids = [...new Set((Array.isArray(ledgerIds) ? ledgerIds : []).map((id) => String(id || '').trim()).filter(Boolean))];
    if (ids.length === 0) {
        return { ok: false, status: 400, error: '请选择要审批的记录' };
    }

    const approved = [];
    const eventsToEmit = [];
    let approvedCustomRegisterEvents = [];

    const txResult = db.transaction(() => {
        const placeholders = ids.map(() => '?').join(', ');
        const rows = db.prepare(`
            SELECT pl.*, ce.zizai, ce.penalty, ce.balance, ce.profile_json, sa.name AS student_name
            FROM point_ledger pl
            INNER JOIN class_enrollments ce ON ce.id = pl.enrollment_id
            INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
            WHERE pl.class_id = ? AND pl.status = 'pending_approval' AND pl.id IN (${placeholders})
            ORDER BY pl.event_ts_ms ASC, pl.rowid ASC
        `).all(classId, ...ids);

        if (rows.length === 0) {
            return { ok: false, status: 404, error: '未找到待审记录（可能已被处理）' };
        }

        let nextSeq = Number(
            db.prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM point_ledger WHERE class_id = ? AND status = 'applied'").get(classId)?.max_seq
        ) || 0;

        const enrollmentState = new Map();
        rows.forEach((row) => {
            if (!enrollmentState.has(row.enrollment_id)) {
                enrollmentState.set(row.enrollment_id, {
                    zizai: Number(row.zizai) || 0,
                    penalty: Number(row.penalty) || 0,
                    balance: Number(row.balance) || 0,
                    profile: parseJsonSafe(row.profile_json, {}) || {}
                });
            }
            const state = enrollmentState.get(row.enrollment_id);
            const snapshot = {
                zizai: state.zizai,
                balance: state.balance,
                penalty: state.penalty
            };

            const dZizai = Number(row.delta_zizai) || 0;
            const dPenalty = Number(row.delta_penalty) || 0;
            const dBalance = Number(row.delta_balance) || 0;
            state.zizai += dZizai;
            state.penalty += dPenalty;
            state.balance += dBalance;
            if (dPenalty > 0) {
                state.profile.hasLastPenaltyAt = true;
                state.profile.lastPenaltyAt = nowMs;
            }

            const meta = parseJsonSafe(row.meta_json, {}) || {};
            meta.hasSnapshot = true;
            meta.snapshot = snapshot;
            meta.extraFields = {
                ...(isPlainObject(meta.extraFields) ? meta.extraFields : {}),
                approvedBy: teacherUser?.username || '班主任',
                approvedAtMs: nowMs
            };

            nextSeq += 1;
            const updateResult = db.prepare(`
                UPDATE point_ledger
                SET status = 'applied', seq = ?, meta_json = ?
                WHERE id = ? AND class_id = ? AND status = 'pending_approval'
            `).run(nextSeq, JSON.stringify(meta), row.id, classId);

            if (updateResult.changes > 0) {
                const updatedRow = { ...row, status: 'applied', seq: nextSeq, meta_json: JSON.stringify(meta) };
                approved.push(formatLedgerRowSummary(updatedRow));
                eventsToEmit.push({
                    enrollmentId: row.enrollment_id,
                    studentName: row.student_name,
                    operatorLabel: row.operator_label,
                    entryType: meta.type || (dBalance >= 0 ? 'bonus' : 'penalty'),
                    deltaBalance: dBalance,
                    deltaZizai: dZizai,
                    deltaPenalty: dPenalty,
                    scene: row.scene,
                    category: row.category,
                    subCategory: row.sub_category,
                    reason: row.reason
                });
            }
        });

        const updateEnrollmentStmt = db.prepare(`
            UPDATE class_enrollments
            SET zizai = ?, penalty = ?, balance = ?, profile_json = ?
            WHERE id = ?
        `);
        for (const [eid, state] of enrollmentState.entries()) {
            updateEnrollmentStmt.run(state.zizai, state.penalty, state.balance, JSON.stringify(state.profile), eid);
        }

        approvedCustomRegisterEvents = syncCustomRegisterEntriesByLedgerIds(
            db,
            classId,
            approved.map((a) => a.id),
            'applied',
            nowMs
        );

        updateDomainFlag(db, classId, 'hasHistory', true);
        updateDomainFlag(db, classId, 'hasStudents', true);
        bumpClassMetaUpdatedAt(db, classId, nowMs);
        return { ok: true };
    })();

    if (!txResult.ok) return txResult;

    if (eventBus && eventsToEmit.length > 0) {
        eventsToEmit.forEach((ev) => {
            eventBus.emit({
                classId,
                eventName: STD_EVENTS.POINTS_CHANGED,
                sourcePluginId: 'core',
                testSessionId,
                timestamp: nowMs,
                payload: {
                    enrollmentId: ev.enrollmentId,
                    studentName: ev.studentName,
                    operatorLabel: ev.operatorLabel,
                    isUndoLog: false,
                    entryType: ev.entryType,
                    delta: ev.deltaBalance,
                    deltaZizai: ev.deltaZizai,
                    deltaPenalty: ev.deltaPenalty,
                    deltaBalance: ev.deltaBalance,
                    scene: ev.scene,
                    category: ev.category,
                    subCategory: ev.subCategory,
                    reason: ev.reason,
                    sourcePluginId: 'core'
                }
            });
        });
    }

    if (eventBus && approvedCustomRegisterEvents.length > 0) {
        approvedCustomRegisterEvents.forEach(({ entry, emits }) => {
            if (!emits) return;
            eventBus.emit({
                classId,
                eventName: emits,
                sourcePluginId: 'official.custom-register',
                testSessionId,
                timestamp: nowMs,
                payload: {
                    enrollmentId: entry.enrollmentId,
                    studentName: entry.studentName,
                    registerKey: entry.key,
                    option: entry.option,
                    note: entry.note || '',
                    timestamp: nowMs,
                    period: entry.period || 'long_term'
                }
            });
        });
    }

    return { ok: true, approved };
};

const rejectPendingLedgerEntries = ({
    db,
    classId,
    ledgerIds,
    teacherUser,
    rejectReason = '',
    nowMs = Date.now()
}) => {
    const ids = [...new Set((Array.isArray(ledgerIds) ? ledgerIds : []).map((id) => String(id || '').trim()).filter(Boolean))];
    if (ids.length === 0) {
        return { ok: false, status: 400, error: '请选择要驳回的记录' };
    }

    const rejectedIds = [];
    db.transaction(() => {
        const placeholders = ids.map(() => '?').join(', ');
        const rows = db.prepare(`
            SELECT id, meta_json
            FROM point_ledger
            WHERE class_id = ? AND status = 'pending_approval' AND id IN (${placeholders})
        `).all(classId, ...ids);

        const updateStmt = db.prepare(`
            UPDATE point_ledger
            SET status = 'rejected', meta_json = ?
            WHERE id = ? AND class_id = ? AND status = 'pending_approval'
        `);
        rows.forEach((row) => {
            const meta = parseJsonSafe(row.meta_json, {}) || {};
            meta.extraFields = {
                ...(isPlainObject(meta.extraFields) ? meta.extraFields : {}),
                rejectedBy: teacherUser?.username || '班主任',
                rejectedAtMs: nowMs,
                rejectReason: String(rejectReason || '').trim().slice(0, 120) || null
            };
            const res = updateStmt.run(JSON.stringify(meta), row.id, classId);
            if (res.changes > 0) rejectedIds.push(row.id);
        });
        if (rejectedIds.length > 0) {
            syncCustomRegisterEntriesByLedgerIds(db, classId, rejectedIds, 'rejected', nowMs);
        }
    })();

    return { ok: true, rejectedIds };
};

const isRevertibleCoreRow = (row, meta) => (
    row.source_plugin_id === 'core'
    && meta.isUndoLog !== true
    && meta.type !== 'points-set'
    && meta.type !== 'spending'
    && row.category !== '兑奖'
    && ['student_officer', 'teacher', 'agent'].includes(row.operator_type)
);

const listRecentOfficerLedger = (db, classId, { sinceMs = null, operatorId = null, limit = 100 } = {}) => {
    const conditions = ["pl.class_id = ?", "pl.operator_type = 'student_officer'", "pl.status IN ('applied', 'reverted')"];
    const params = [classId];
    if (Number.isFinite(Number(sinceMs))) {
        conditions.push('pl.event_ts_ms >= ?');
        params.push(Number(sinceMs));
    }
    if (operatorId) {
        conditions.push('pl.operator_id = ?');
        params.push(String(operatorId));
    }
    params.push(Math.max(1, Math.min(300, Number(limit) || 100)));

    const rows = db.prepare(`
        SELECT pl.*, sa.name AS student_name
        FROM point_ledger pl
        LEFT JOIN class_enrollments ce ON ce.id = pl.enrollment_id
        LEFT JOIN student_accounts sa ON sa.id = ce.student_account_id
        WHERE ${conditions.join(' AND ')}
        ORDER BY pl.event_ts_ms DESC, pl.seq DESC, pl.rowid DESC
        LIMIT ?
    `).all(...params);

    const summaries = rows.map(formatLedgerRowSummary);
    const batchIds = [...new Set(summaries.map((item) => item.batchId).filter(Boolean))];
    if (batchIds.length > 0) {
        const batchIdSet = new Set(batchIds);
        const batchStats = new Map();
        db.prepare(`
            SELECT id, status, operator_type, source_plugin_id, category, reverted_by_id, meta_json
            FROM point_ledger
            WHERE class_id = ?
        `).all(classId).forEach((row) => {
            const meta = parseJsonSafe(row.meta_json, {}) || {};
            if (meta.isUndoLog === true) return;
            const rowBatchId = typeof meta.extraFields?.batchId === 'string' && meta.extraFields.batchId.trim()
                ? meta.extraFields.batchId.trim()
                : null;
            if (!rowBatchId || !batchIdSet.has(rowBatchId)) return;
            const entry = batchStats.get(rowBatchId) || { totalCount: 0, revertibleAppliedCount: 0 };
            entry.totalCount += 1;
            if (row.status === 'applied' && row.reverted_by_id == null && isRevertibleCoreRow(row, meta)) {
                entry.revertibleAppliedCount += 1;
            }
            batchStats.set(rowBatchId, entry);
        });
        summaries.forEach((item) => {
            if (!item.batchId) return;
            const stats = batchStats.get(item.batchId);
            if (!stats) return;
            item.batchTotalCount = stats.totalCount;
            item.batchAppliedCount = stats.revertibleAppliedCount;
            item.batchCanRevertAll = stats.totalCount > 1 && stats.revertibleAppliedCount === stats.totalCount;
        });
    }

    return summaries;
};

const revertLedgerEntries = ({
    db,
    eventBus,
    classId,
    ledgerIds = [],
    batchId = null,
    teacherUser,
    nowMs = Date.now(),
    testSessionId = null
}) => {
    const requestedIds = [...new Set((Array.isArray(ledgerIds) ? ledgerIds : []).map((id) => String(id || '').trim()).filter(Boolean))];
    const cleanBatchId = typeof batchId === 'string' && batchId.trim() ? batchId.trim() : null;
    if (requestedIds.length === 0 && !cleanBatchId) {
        return { ok: false, status: 400, error: '请提供要撤回的记录 ID 或批次号' };
    }

    const revertedEntries = [];
    const eventsToEmit = [];

    const txResult = db.transaction(() => {
        const candidateById = new Map();
        if (requestedIds.length > 0) {
            const reqPlaceholders = requestedIds.map(() => '?').join(', ');
            const explicitRows = db.prepare(`
                SELECT * FROM point_ledger
                WHERE class_id = ? AND id IN (${reqPlaceholders})
            `).all(classId, ...requestedIds);
            explicitRows.forEach((row) => candidateById.set(row.id, row));
            if (explicitRows.length !== requestedIds.length) {
                return {
                    ok: false,
                    status: 404,
                    code: 'LEDGER_NOT_FOUND',
                    error: '所选记录包含不存在的流水，整批操作已取消'
                };
            }
        }

        if (cleanBatchId) {
            const batchCandidates = db.prepare(`
                SELECT * FROM point_ledger
                WHERE class_id = ?
                ORDER BY seq DESC, rowid DESC
            `).all(classId).filter((row) => {
                const meta = parseJsonSafe(row.meta_json, {}) || {};
                return meta.isUndoLog !== true && meta.extraFields?.batchId === cleanBatchId;
            });
            if (batchCandidates.length === 0) {
                return {
                    ok: false,
                    status: 404,
                    code: 'LEDGER_NOT_FOUND',
                    error: '未找到该批次对应的流水记录'
                };
            }
            batchCandidates.forEach((row) => candidateById.set(row.id, row));
        }

        const resolvedRows = [...candidateById.values()].sort((a, b) => Number(b.seq) - Number(a.seq));
        if (resolvedRows.length === 0) {
            return {
                ok: false,
                status: 404,
                code: 'LEDGER_NOT_FOUND',
                error: '未找到可撤回的生效记录'
            };
        }

        for (const row of resolvedRows) {
            const meta = parseJsonSafe(row.meta_json, {}) || {};
            if (!isRevertibleCoreRow(row, meta)) {
                return {
                    ok: false,
                    status: 400,
                    code: 'LEDGER_NOT_REVERTIBLE',
                    error: '所选记录包含不可单独撤回的消费或系统流水，整批操作已取消'
                };
            }
        }

        if (resolvedRows.every((row) => row.status === 'reverted' && row.reverted_by_id)) {
            return {
                ok: true,
                alreadyReverted: true,
                idempotent: true,
                reverted: resolvedRows.map((row) => ({
                    revertedId: row.id,
                    undoId: row.reverted_by_id
                }))
            };
        }

        if (resolvedRows.some((row) => row.status !== 'applied' || row.reverted_by_id != null)) {
            return {
                ok: false,
                status: 409,
                code: 'LEDGER_INVALID_STATUS',
                error: '所选记录包含待审核、已驳回或部分已撤回的流水，整批操作已取消'
            };
        }

        const resolvedIds = resolvedRows.map((row) => row.id);
        const resolvedPlaceholders = resolvedIds.map(() => '?').join(', ');
        const targetRows = db.prepare(`
            SELECT pl.*, ce.student_account_id, ce.zizai, ce.penalty, ce.balance, ce.profile_json, sa.name AS student_name
            FROM point_ledger pl
            INNER JOIN class_enrollments ce ON ce.id = pl.enrollment_id
            INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
            WHERE pl.class_id = ? AND pl.id IN (${resolvedPlaceholders})
            ORDER BY pl.seq DESC, pl.rowid DESC
        `).all(classId, ...resolvedIds);

        if (targetRows.length !== resolvedRows.length) {
            return {
                ok: false,
                status: 404,
                code: 'LEDGER_NOT_FOUND',
                error: '部分待撤回流水所属学生档案不存在，整批操作已取消'
            };
        }

        let nextSeq = Number(
            db.prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM point_ledger WHERE class_id = ? AND status = 'applied'").get(classId)?.max_seq
        ) || 0;

        const enrollmentState = new Map();
        const insertUndoStmt = db.prepare(`
            INSERT INTO point_ledger (
                id, class_id, enrollment_id,
                delta_zizai, delta_penalty, delta_balance,
                scene, category, sub_category, reason,
                status, operator_type, operator_id, operator_label,
                source_plugin_id, idempotency_key, reverted_by_id,
                event_ts_ms, seq, meta_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'applied', 'teacher', ?, ?, 'core', NULL, NULL, ?, ?, ?)
        `);
        const markRevertedStmt = db.prepare(`
            UPDATE point_ledger
            SET status = 'reverted', reverted_by_id = ?
            WHERE id = ? AND class_id = ? AND status = 'applied'
        `);

        targetRows.forEach((row) => {
            if (!enrollmentState.has(row.enrollment_id)) {
                enrollmentState.set(row.enrollment_id, {
                    zizai: Number(row.zizai) || 0,
                    penalty: Number(row.penalty) || 0,
                    balance: Number(row.balance) || 0,
                    profile: parseJsonSafe(row.profile_json, {}) || {},
                    studentAccountId: row.student_account_id
                });
            }
            const state = enrollmentState.get(row.enrollment_id);
            const snapshot = {
                zizai: state.zizai,
                balance: state.balance,
                penalty: state.penalty
            };

            const origZizai = Number(row.delta_zizai) || 0;
            const origPenalty = Number(row.delta_penalty) || 0;
            const origBalance = Number(row.delta_balance) || 0;
            const origWasPenalty = origPenalty > 0 || isPenaltyEntry(row);

            state.zizai -= origZizai;
            state.penalty = Math.max(0, state.penalty - origPenalty);
            state.balance -= origBalance;

            const undoId = `pl_${crypto.randomBytes(10).toString('hex')}`;
            const { historyStudentId } = getStudentLegacyRef({
                profile_json: JSON.stringify(state.profile),
                student_account_id: state.studentAccountId,
                id: row.enrollment_id
            });
            const undoVal = -origBalance;
            const undoReason = origWasPenalty ? `撤销扣分: ${row.reason}` : `撤销操作: ${row.reason}`;
            nextSeq += 1;

            const undoMeta = buildV1CompatibleMeta({
                historyId: undoId,
                studentId: historyStudentId,
                studentName: row.student_name,
                val: undoVal,
                snapshot,
                type: 'bonus',
                scene: row.scene || '班级',
                category: row.category || '班务',
                extra: {
                    isUndoLog: true,
                    source: 'teacher-revert',
                    extraFields: {
                        revertedLedgerId: row.id,
                        revertedBatchId: cleanBatchId,
                        revertedWasPenalty: origWasPenalty
                    }
                }
            });

            insertUndoStmt.run(
                undoId,
                classId,
                row.enrollment_id,
                -origZizai,
                -origPenalty,
                -origBalance,
                row.scene || '班级',
                row.category || '班务',
                row.sub_category || null,
                undoReason,
                String(teacherUser?.id ?? 'teacher'),
                teacherUser?.username || '班主任',
                nowMs,
                nextSeq,
                undoMeta
            );

            markRevertedStmt.run(undoId, row.id, classId);
            revertedEntries.push({
                revertedId: row.id,
                undoId,
                studentName: row.student_name,
                deltaBalance: -origBalance
            });

            eventsToEmit.push({
                enrollmentId: row.enrollment_id,
                studentName: row.student_name,
                operatorLabel: teacherUser?.username || '班主任',
                deltaBalance: -origBalance,
                deltaZizai: -origZizai,
                deltaPenalty: -origPenalty,
                scene: row.scene || '班级',
                category: row.category || '班务',
                subCategory: row.sub_category || null,
                reason: undoReason
            });
        });

        const updateEnrollmentStmt = db.prepare(`
            UPDATE class_enrollments
            SET zizai = ?, penalty = ?, balance = ?, profile_json = ?
            WHERE id = ?
        `);
        for (const [eid, state] of enrollmentState.entries()) {
            const latestPenalty = db.prepare(`
                SELECT event_ts_ms
                FROM point_ledger
                WHERE class_id = ? AND enrollment_id = ? AND status = 'applied' AND delta_penalty > 0
                ORDER BY event_ts_ms DESC, seq DESC
                LIMIT 1
            `).get(classId, eid);
            state.profile.hasLastPenaltyAt = true;
            state.profile.lastPenaltyAt = latestPenalty ? Number(latestPenalty.event_ts_ms) || 0 : 0;
            updateEnrollmentStmt.run(state.zizai, state.penalty, state.balance, JSON.stringify(state.profile), eid);
        }

        if (revertedEntries.length > 0) {
            syncCustomRegisterEntriesByLedgerIds(
                db,
                classId,
                revertedEntries.map((item) => item.revertedId),
                'reverted',
                nowMs
            );
        }

        updateDomainFlag(db, classId, 'hasHistory', true);
        updateDomainFlag(db, classId, 'hasStudents', true);
        bumpClassMetaUpdatedAt(db, classId, nowMs);
        return { ok: true };
    })();

    if (!txResult.ok || txResult.alreadyReverted) return txResult;

    if (eventBus && eventsToEmit.length > 0) {
        eventsToEmit.forEach((ev) => {
            eventBus.emit({
                classId,
                eventName: STD_EVENTS.POINTS_CHANGED,
                sourcePluginId: 'core',
                testSessionId,
                timestamp: nowMs,
                payload: {
                    enrollmentId: ev.enrollmentId,
                    studentName: ev.studentName,
                    operatorLabel: ev.operatorLabel,
                    isUndoLog: true,
                    entryType: 'bonus',
                    delta: ev.deltaBalance,
                    deltaZizai: ev.deltaZizai,
                    deltaPenalty: ev.deltaPenalty,
                    deltaBalance: ev.deltaBalance,
                    scene: ev.scene,
                    category: ev.category,
                    subCategory: ev.subCategory,
                    reason: ev.reason,
                    sourcePluginId: 'core'
                }
            });
        });
    }

    return { ok: true, reverted: revertedEntries };
};

const isPenaltyEntry = (row) => {
    if (Number(row.delta_penalty) > 0 || Number(row.delta_penalty) < 0) return true;
    const meta = parseJsonSafe(row.meta_json, {}) || {};
    if (meta.type === 'penalty' || meta.extraFields?.revertedWasPenalty === true) return true;
    if (meta.isUndoLog === true && String(row.reason || '').startsWith('撤销扣分:')) return true;
    if (meta.type === 'spending' || row.category === '兑奖') return false;
    return Number(row.delta_balance) < 0 && meta.isUndoLog !== true;
};

const listPublicLedger = ({ db, classId, viewer = {}, limit = 30 }) => {
    const config = readClassConfigSafe(db, classId);
    const publicPenaltyFeed = config?.systemConfig?.publicPenaltyFeed !== false;
    const rows = db.prepare(`
        SELECT pl.*, sa.name AS student_name
        FROM point_ledger pl
        LEFT JOIN class_enrollments ce ON ce.id = pl.enrollment_id
        LEFT JOIN student_accounts sa ON sa.id = ce.student_account_id
        WHERE pl.class_id = ? AND pl.status = 'applied'
        ORDER BY pl.seq DESC, pl.event_ts_ms DESC, pl.rowid DESC
        LIMIT ?
    `).all(classId, Math.max(1, Math.min(200, Number(limit) * 3 || 90)));

    const filtered = [];
    for (const row of rows) {
        const meta = parseJsonSafe(row.meta_json, {}) || {};
        if (meta.type === 'points-set') continue;

        if (!publicPenaltyFeed && isPenaltyEntry(row)) {
            if (viewer.terminalType === 'kiosk') {
                continue;
            }
            if (viewer.terminalType === 'student_tablet') {
                const isOwnRecord = String(row.enrollment_id) === String(viewer.enrollmentId || '');
                const isOperatorSelf = row.operator_type === 'student_officer'
                    && String(row.operator_id) === String(viewer.enrollmentId || '');
                if (!isOwnRecord && !isOperatorSelf) {
                    continue;
                }
            }
        }

        filtered.push(formatLedgerRowSummary(row));
        if (filtered.length >= (Number(limit) || 30)) break;
    }

    return {
        publicPenaltyFeed,
        entries: filtered
    };
};

module.exports = {
    restoreTypedValue,
    getStudentLegacyRef,
    bumpClassMetaUpdatedAt,
    readClassConfigSafe,
    sanitizeRoleCapabilities,
    listClassRoles,
    upsertClassRole,
    deleteClassRole,
    setRoleMembers,
    countOfficerActionsToday,
    getOfficerRolesWithQuota,
    buildV1CompatibleMeta,
    formatLedgerRowSummary,
    submitOfficerPointAdjustment,
    listPendingLedger,
    approvePendingLedgerEntries,
    rejectPendingLedgerEntries,
    listRecentOfficerLedger,
    revertLedgerEntries,
    listPublicLedger
};
