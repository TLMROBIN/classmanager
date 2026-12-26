const crypto = require('crypto');
const { stripLegacyAdminPasswordFromConfig } = require('../utils/config-security');
const { getDeploymentSettings } = require('./auth-adapter');
const { isTeacherAuthorizedForCatalog } = require('./stage2-collab');
const {
    OFFICIAL_PLUGINS,
    ensureOfficialPluginCatalog,
    ensureClassDefaultPlugins
} = require('./plugins');
const {
    ensureClassForUser,
    readDomainFlags,
    updateDomainFlag,
    readPluginStorageRow,
    upsertPluginStorageValue
} = require('./v2-store');
const { bumpClassMetaUpdatedAt } = require('./ledger-service');
const { KERNEL_VERSION, validatePluginPackage } = require('./stage3-plugin-engine');

const policy = require('./plugin-policy');
const MAX_MIGRATION_BUNDLE_BYTES = 10 * 1024 * 1024;
const MAX_INITIAL_STUDENTS = 200;
const VALID_TERMINAL_MODES = new Set(['kiosk_only', 'tablet_first', 'hybrid']);
const OFFICIAL_PLUGIN_ID_SET = new Set(OFFICIAL_PLUGINS.map((p) => p.pluginId));
const SENSITIVE_CREDENTIAL_KEY_RE = /^(?:pin_hash|pinHash|token_hash|tokenHash|password_hash|passwordHash|jwtSecret|signingSecret)$/i;

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const parseJsonSafe = (raw, fallback = null) => {
    if (typeof raw !== 'string' || !raw) return fallback;
    try {
        return JSON.parse(raw);
    } catch (_) {
        return fallback;
    }
};

const stripSensitiveKeysDeep = (value, visited = new Set()) => {
    if (value == null || typeof value !== 'object') return value;
    if (visited.has(value)) return value;
    visited.add(value);

    if (Array.isArray(value)) {
        return value.map((item) => stripSensitiveKeysDeep(item, visited));
    }

    const out = {};
    for (const [key, val] of Object.entries(value)) {
        if (SENSITIVE_CREDENTIAL_KEY_RE.test(key)) continue;
        out[key] = stripSensitiveKeysDeep(val, visited);
    }
    return out;
};

const normalizeInitialStudentItem = (raw) => {
    if (typeof raw === 'string') {
        const name = raw.trim();
        return name ? { name, studentNo: null, group: null, dorm: null, gender: null, seatNo: null } : null;
    }
    if (!isPlainObject(raw)) return null;
    const name = String(raw.name || '').trim();
    if (!name) return null;
    const studentNo = raw.studentNo != null && String(raw.studentNo).trim()
        ? String(raw.studentNo).trim()
        : null;
    const group = raw.group != null && String(raw.group).trim() ? String(raw.group).trim() : null;
    const dorm = raw.dorm != null && String(raw.dorm).trim() ? String(raw.dorm).trim() : null;
    const gender = raw.gender != null && String(raw.gender).trim() ? String(raw.gender).trim() : null;
    const seatNo = raw.seatNo != null && String(raw.seatNo).trim()
        ? String(raw.seatNo).trim()
        : (raw.seat_or_no != null && String(raw.seat_or_no).trim() ? String(raw.seat_or_no).trim() : null);
    return { name, studentNo, group, dorm, gender, seatNo };
};

/**
 * One-step personal mode setup wizard: configure class, toggle official plugins, and seed initial students.
 */
const runPersonalQuickSetup = (db, {
    userId = null,
    classId = null,
    title,
    gradeLabel = '',
    terminalMode = 'hybrid',
    allowKioskSelfService = false,
    enabledPlugins = null,
    initialStudents = [],
    nowMs = Date.now()
} = {}) => {
    const cleanTitle = typeof title === 'string' ? title.trim().slice(0, 80) : '';
    if (!cleanTitle) {
        return { ok: false, status: 400, code: 'TITLE_REQUIRED', error: '请填写班级名称' };
    }

    const cleanTerminalMode = String(terminalMode || 'hybrid').trim();
    if (!VALID_TERMINAL_MODES.has(cleanTerminalMode)) {
        return {
            ok: false,
            status: 400,
            code: 'INVALID_TERMINAL_MODE',
            error: 'terminalMode 仅支持 kiosk_only、tablet_first 或 hybrid'
        };
    }

    const studentInputs = Array.isArray(initialStudents) ? initialStudents : [];
    if (studentInputs.length > MAX_INITIAL_STUDENTS) {
        return {
            ok: false,
            status: 400,
            code: 'TOO_MANY_INITIAL_STUDENTS',
            error: `单次向导最多初始化 ${MAX_INITIAL_STUDENTS} 名学生`
        };
    }

    const cleanGradeLabel = typeof gradeLabel === 'string' ? gradeLabel.trim().slice(0, 40) : '';
    const cleanAllowKiosk = allowKioskSelfService ? 1 : 0;
    const ts = Number(nowMs) || Date.now();

    let targetClassRow = null;
    if (classId) {
        targetClassRow = db.prepare('SELECT * FROM classes WHERE id = ? LIMIT 1').get(String(classId).trim());
        if (!targetClassRow) {
            return { ok: false, status: 404, code: 'CLASS_NOT_FOUND', error: '目标班级不存在' };
        }
        if (userId != null && Number(targetClassRow.owner_teacher_id) !== Number(userId)) {
            return { ok: false, status: 403, code: 'CLASS_ACCESS_DENIED', error: '仅主班主任可执行快速建班向导' };
        }
    } else if (userId != null) {
        targetClassRow = ensureClassForUser(db, userId, {
            title: cleanTitle,
            gradeLabel: cleanGradeLabel
        });
    } else {
        return { ok: false, status: 400, code: 'CLASS_ID_REQUIRED', error: '缺少 classId 或 userId' };
    }

    const targetClassId = targetClassRow.id;
    for (const {pluginId} of OFFICIAL_PLUGINS) {
        const enable = Array.isArray(enabledPlugins) ? enabledPlugins.includes(pluginId) : enabledPlugins?.[pluginId];
        if (enable && pluginId.startsWith('official.qiwu-')) {
            const conflict = policy.activationConflict(db,targetClassId,pluginId);
            if (conflict) return conflict;
        }
    }

    const txSummary = db.transaction(() => {
        ensureOfficialPluginCatalog(db);

        const freshClass = db.prepare('SELECT * FROM classes WHERE id = ? LIMIT 1').get(targetClassId);
        const existingConfig = parseJsonSafe(freshClass?.config_json, {}) || {};
        const existingSys = isPlainObject(existingConfig.systemConfig) ? existingConfig.systemConfig : {};
        const existingFeatures = isPlainObject(existingSys.enabledFeatures) ? existingSys.enabledFeatures : {};

        ensureClassDefaultPlugins(db, targetClassId, existingConfig);

        const updatePluginStmt = db.prepare(`
            UPDATE class_plugins
            SET enabled = ?, disabled_reason = NULL
            WHERE class_id = ? AND plugin_id = ?
        `);

        if (Array.isArray(enabledPlugins)) {
            const desiredSet = new Set(
                enabledPlugins
                    .map((id) => String(id || '').trim())
                    .filter((id) => OFFICIAL_PLUGIN_ID_SET.has(id))
            );
            for (const plugin of OFFICIAL_PLUGINS) {
                updatePluginStmt.run(desiredSet.has(plugin.pluginId) ? 1 : 0, targetClassId, plugin.pluginId);
            }
        } else if (isPlainObject(enabledPlugins)) {
            for (const plugin of OFFICIAL_PLUGINS) {
                if (Object.prototype.hasOwnProperty.call(enabledPlugins, plugin.pluginId)) {
                    updatePluginStmt.run(enabledPlugins[plugin.pluginId] ? 1 : 0, targetClassId, plugin.pluginId);
                }
            }
        }

        const pluginStates = db.prepare(`
            SELECT plugin_id, enabled
            FROM class_plugins
            WHERE class_id = ?
        `).all(targetClassId);
        const stateById = new Map(pluginStates.map((r) => [r.plugin_id, Boolean(r.enabled)]));

        const nextConfig = {
            ...existingConfig,
            systemConfig: {
                ...existingSys,
                className: cleanTitle,
                ...(cleanGradeLabel ? { gradeLabel: cleanGradeLabel } : {}),
                enabledFeatures: {
                    ...existingFeatures,
                    battle: stateById.has('official.battle')
                        ? stateById.get('official.battle')
                        : existingFeatures.battle !== false,
                    pet: stateById.has('official.pet')
                        ? stateById.get('official.pet')
                        : existingFeatures.pet === true
                }
            }
        };

        db.prepare(`
            UPDATE classes
            SET title = ?,
                grade_label = ?,
                terminal_mode = ?,
                allow_kiosk_self_service = ?,
                config_json = ?
            WHERE id = ?
        `).run(
            cleanTitle,
            cleanGradeLabel || freshClass.grade_label || null,
            cleanTerminalMode,
            cleanAllowKiosk,
            JSON.stringify(nextConfig),
            targetClassId
        );

        const existingClassStudents = db.prepare(`
            SELECT ce.id, sa.name, sa.student_no
            FROM class_enrollments ce
            INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
            WHERE ce.class_id = ?
        `).all(targetClassId);

        const seenNamesInClass = new Set(
            existingClassStudents.map((r) => String(r.name || '').trim()).filter(Boolean)
        );
        const seenStudentNosGlobal = new Set(
            db.prepare('SELECT student_no FROM student_accounts WHERE student_no IS NOT NULL').pluck().all()
                .map((n) => String(n || '').trim())
                .filter(Boolean)
        );

        let nextSortOrder = existingClassStudents.length;
        let createdStudentsCount = 0;
        let skippedStudentsCount = 0;

        const insertAccountStmt = db.prepare(`
            INSERT INTO student_accounts (id, student_no, name, must_change_pin)
            VALUES (?, ?, ?, 1)
        `);
        const insertEnrollmentStmt = db.prepare(`
            INSERT INTO class_enrollments (
                id, class_id, student_account_id, status,
                seat_or_no, group_id, dorm_id,
                zizai, penalty, balance,
                profile_json, avatar_json, archived_at
            ) VALUES (?, ?, ?, 'active', ?, ?, ?, 0, 0, 0, ?, '{}', NULL)
        `);

        for (const rawItem of studentInputs) {
            const parsed = normalizeInitialStudentItem(rawItem);
            if (!parsed) {
                skippedStudentsCount += 1;
                continue;
            }
            if (seenNamesInClass.has(parsed.name)) {
                skippedStudentsCount += 1;
                continue;
            }
            if (parsed.studentNo && seenStudentNosGlobal.has(parsed.studentNo)) {
                skippedStudentsCount += 1;
                continue;
            }

            const suffix = crypto.randomBytes(6).toString('hex');
            const accountId = `acc_${targetClassId}_${suffix}`;
            const enrollmentId = `enr_${targetClassId}_${suffix}`;
            const profileJson = JSON.stringify({
                legacyId: accountId,
                legacyIdType: 'string',
                hasId: true,
                hasName: true,
                hasZizai: true,
                hasPenalty: true,
                hasBalance: true,
                hasGroup: Boolean(parsed.group),
                groupValueType: parsed.group ? 'string' : 'absent',
                hasDorm: Boolean(parsed.dorm),
                dormValueType: parsed.dorm ? 'string' : 'absent',
                hasGender: Boolean(parsed.gender),
                ...(parsed.gender ? { gender: parsed.gender } : {}),
                hasSeatNo: Boolean(parsed.seatNo),
                hasStudentNo: Boolean(parsed.studentNo),
                ...(parsed.studentNo ? { rawStudentNo: parsed.studentNo } : {}),
                sortOrder: nextSortOrder
            });
            nextSortOrder += 1;

            insertAccountStmt.run(accountId, parsed.studentNo, parsed.name);
            insertEnrollmentStmt.run(
                enrollmentId,
                targetClassId,
                accountId,
                parsed.seatNo,
                parsed.group,
                parsed.dorm,
                profileJson
            );

            seenNamesInClass.add(parsed.name);
            if (parsed.studentNo) {
                seenStudentNosGlobal.add(parsed.studentNo);
            }
            createdStudentsCount += 1;
        }

        updateDomainFlag(db, targetClassId, 'hasConfig', true);
        if (createdStudentsCount > 0 || existingClassStudents.length > 0) {
            updateDomainFlag(db, targetClassId, 'hasStudents', true);
        }
        const meta = bumpClassMetaUpdatedAt(db, targetClassId, ts);

        return {
            createdStudentsCount,
            skippedStudentsCount,
            enabledPluginIds: pluginStates.filter((r) => Boolean(r.enabled)).map((r) => r.plugin_id),
            updatedAt: meta.updatedAt
        };
    })();

    return {
        ok: true,
        classId: targetClassId,
        title: cleanTitle,
        gradeLabel: cleanGradeLabel,
        terminalMode: cleanTerminalMode,
        allowKioskSelfService: Boolean(cleanAllowKiosk),
        createdStudentsCount: txSummary.createdStudentsCount,
        skippedStudentsCount: txSummary.skippedStudentsCount,
        enabledPluginIds: txSummary.enabledPluginIds,
        updatedAt: txSummary.updatedAt
    };
};

/**
 * Export a lossless class migration bundle without any credentials, hashes, device tokens, or whispers.
 */
const exportClassMigrationBundle = (db, {
    classId,
    includeExams = false,
    nowMs = Date.now()
} = {}) => {
    const cleanClassId = String(classId || '').trim();
    const cls = db.prepare('SELECT * FROM classes WHERE id = ? LIMIT 1').get(cleanClassId);
    if (!cls) {
        return { ok: false, status: 404, code: 'CLASS_NOT_FOUND', error: '目标班级不存在' };
    }

    const deployment = getDeploymentSettings(db);
    const ts = Number(nowMs) || Date.now();
    const parsedConfig = stripSensitiveKeysDeep(
        stripLegacyAdminPasswordFromConfig(parseJsonSafe(cls.config_json, {}) || {})
    );

    const domainFlags = readDomainFlags(db, cleanClassId);

    const enrollmentRows = db.prepare(`
        SELECT
            ce.id,
            ce.student_account_id,
            ce.status,
            ce.seat_or_no,
            ce.group_id,
            ce.dorm_id,
            ce.zizai,
            ce.penalty,
            ce.balance,
            ce.profile_json,
            ce.avatar_json,
            ce.joined_at,
            ce.archived_at,
            sa.student_no,
            sa.name
        FROM class_enrollments ce
        INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
        WHERE ce.class_id = ?
        ORDER BY ce.rowid ASC
    `).all(cleanClassId);

    const students = enrollmentRows.map((row) => ({
        oldEnrollmentId: row.id,
        oldStudentAccountId: row.student_account_id,
        studentNo: row.student_no || null,
        name: row.name,
        status: row.status || 'active',
        seatOrNo: row.seat_or_no || null,
        groupId: row.group_id || null,
        dormId: row.dorm_id || null,
        zizai: Number(row.zizai) || 0,
        penalty: Number(row.penalty) || 0,
        balance: Number(row.balance) || 0,
        profile: stripSensitiveKeysDeep(parseJsonSafe(row.profile_json, {}) || {}),
        avatar: stripSensitiveKeysDeep(parseJsonSafe(row.avatar_json, {}) || {}),
        joinedAt: row.joined_at || null,
        archivedAt: row.archived_at || null
    }));

    const classRoleRows = db.prepare(`
        SELECT id, name, approval_required, capabilities_json
        FROM class_roles
        WHERE class_id = ?
        ORDER BY rowid ASC
    `).all(cleanClassId);

    const assignmentRows = db.prepare(`
        SELECT er.enrollment_id, er.role_id
        FROM enrollment_roles er
        INNER JOIN class_roles cr ON cr.id = er.role_id
        WHERE cr.class_id = ?
        ORDER BY er.rowid ASC
    `).all(cleanClassId);

    const roles = {
        classRoles: classRoleRows.map((r) => ({
            oldRoleId: r.id,
            name: r.name,
            approvalRequired: Boolean(r.approval_required),
            capabilities: parseJsonSafe(r.capabilities_json, {}) || {}
        })),
        assignments: assignmentRows.map((a) => ({
            oldEnrollmentId: a.enrollment_id,
            oldRoleId: a.role_id
        }))
    };

    const ledgerRows = db.prepare(`
        SELECT *
        FROM point_ledger
        WHERE class_id = ?
        ORDER BY seq ASC, event_ts_ms ASC, rowid ASC
    `).all(cleanClassId);

    const ledger = ledgerRows.map((row) => ({
        oldId: row.id,
        oldEnrollmentId: row.enrollment_id,
        deltaZizai: Number(row.delta_zizai) || 0,
        deltaPenalty: Number(row.delta_penalty) || 0,
        deltaBalance: Number(row.delta_balance) || 0,
        scene: row.scene,
        category: row.category,
        subCategory: row.sub_category || null,
        reason: row.reason,
        status: row.status,
        operatorType: row.operator_type,
        operatorId: row.operator_id,
        operatorLabel: row.operator_label,
        sourcePluginId: row.source_plugin_id,
        idempotencyKey: row.idempotency_key || null,
        revertedById: row.reverted_by_id || null,
        eventTsMs: Number(row.event_ts_ms) || 0,
        seq: Number(row.seq) || 0,
        meta: stripSensitiveKeysDeep(parseJsonSafe(row.meta_json, {}) || {})
    }));

    const pluginRows = db.prepare(`
        SELECT
            cp.plugin_id,
            cp.version,
            cp.enabled,
            cp.disabled_reason,
            cp.config_json,
            pp.source,
            pp.visibility,
            pp.featured,
            pp.author_name,
            pp.maintainer_name,
            pp.maintenance_status,
            pp.kernel_compat,
            pp.signature,
            pp.manifest_json,
            pp.server_code,
            pp.ui_code
        FROM class_plugins cp
        LEFT JOIN plugin_packages pp
            ON pp.plugin_id = cp.plugin_id AND pp.version = cp.version
        WHERE cp.class_id = ?
        ORDER BY cp.rowid ASC
    `).all(cleanClassId);

    const plugins = pluginRows.map((row) => {
        const entry = {
            pluginId: row.plugin_id,
            version: row.version,
            enabled: Boolean(row.enabled),
            disabledReason: row.disabled_reason || null,
            config: stripSensitiveKeysDeep(parseJsonSafe(row.config_json, {}) || {})
        };
        if (!row.plugin_id.startsWith('official.') && !row.plugin_id.startsWith('qiwu.') && row.manifest_json) {
            entry.packageSnapshot = {
                pluginId: row.plugin_id,
                version: row.version,
                source: row.source || 'local',
                visibility: row.visibility || 'private',
                featured: Boolean(row.featured),
                authorName: row.author_name || '',
                maintainerName: row.maintainer_name || '',
                maintenanceStatus: row.maintenance_status || 'active',
                kernelCompat: row.kernel_compat || 'cm-plugin/v1',
                signature: row.signature || null,
                manifest: parseJsonSafe(row.manifest_json, {}) || {},
                serverCode: row.server_code || '',
                uiCode: row.ui_code || ''
            };
        }
        return entry;
    });

    const storageRows = db.prepare(`
        SELECT plugin_id, storage_key, storage_value
        FROM plugin_storage
        WHERE class_id = ?
        ORDER BY plugin_id ASC, storage_key ASC
    `).all(cleanClassId);

    const pluginStorage = [];
    for (const row of storageRows) {
        // Reports contain frozen scores and teacher remarks even after withdrawal.
        if (!includeExams && row.plugin_id === 'official.qiwu-reports') continue;
        if (!includeExams && row.plugin_id === 'core' && row.storage_key === 'examArchivesMeta') {
            continue;
        }
        let parsed;
        let isJson = true;
        try {
            parsed = JSON.parse(row.storage_value);
        } catch (_) {
            parsed = row.storage_value;
            isJson = false;
        }
        pluginStorage.push({
            pluginId: row.plugin_id,
            storageKey: row.storage_key,
            value: isJson ? stripSensitiveKeysDeep(parsed) : row.storage_value,
            ...(isJson ? {} : { rawString: true })
        });
    }

    const bundle = {
        apiVersion: 'cm-class-export/v1',
        exportedAtMs: ts,
        sourceDeploymentMode: deployment.mode,
        classMeta: {
            sourceClassId: cls.id,
            title: cls.title,
            gradeLabel: cls.grade_label || '',
            terminalMode: cls.terminal_mode || 'hybrid',
            allowKioskSelfService: Boolean(cls.allow_kiosk_self_service),
            tabletSessionMode: cls.tablet_session_mode || 'personal',
            kioskPlaylist: parseJsonSafe(cls.kiosk_playlist_json, []) || [],
            config: parsedConfig,
            domainFlags
        },
        students,
        roles,
        ledger,
        plugins,
        pluginStorage
    };

    if (includeExams) {
        const archiveRows = db.prepare(`
            SELECT id, exam_key, title, exam_date, metadata_json, sort_order
            FROM exam_archives
            WHERE class_id = ?
            ORDER BY sort_order ASC
        `).all(cleanClassId);
        const scoreRows = db.prepare(`
            SELECT exam_archive_id, enrollment_id, student_key, scores_json, legacy_rank_json
            FROM exam_scores
            WHERE class_id = ?
            ORDER BY rowid ASC
        `).all(cleanClassId);
        const examMetaRow = readPluginStorageRow(db, cleanClassId, 'core', 'examArchivesMeta');

        bundle.examArchives = {
            archives: archiveRows.map((a) => ({
                oldArchiveId: a.id,
                examKey: a.exam_key,
                title: a.title,
                examDate: a.exam_date || null,
                metadata: parseJsonSafe(a.metadata_json, {}) || {},
                sortOrder: Number(a.sort_order) || 0
            })),
            scores: scoreRows.map((s) => ({
                oldArchiveId: s.exam_archive_id,
                oldEnrollmentId: s.enrollment_id,
                studentKey: s.student_key,
                scores: parseJsonSafe(s.scores_json, {}) || {},
                legacyRank: s.legacy_rank_json != null ? parseJsonSafe(s.legacy_rank_json, null) : null
            })),
            meta: examMetaRow ? parseJsonSafe(examMetaRow.storage_value, null) : null
        };
    }

    return {
        ok: true,
        bundle
    };
};

/**
 * Import a cm-class-export/v1 bundle losslessly, optionally binding a school catalog code.
 */
const importClassMigrationBundle = (db, {
    operatorUser,
    bundle,
    targetCatalogCode = '',
    mode = 'create_new',
    targetClassId = null,
    nowMs = Date.now()
} = {}) => {
    const operatorId = Number(operatorUser?.id);
    if (!Number.isInteger(operatorId) || operatorId <= 0) {
        return { ok: false, status: 401, code: 'INVALID_USER_CONTEXT', error: '缺少有效教师身份信息' };
    }

    if (!isPlainObject(bundle)) {
        return { ok: false, status: 400, code: 'INVALID_MIGRATION_BUNDLE', error: '迁移包必须是合法 JSON 对象' };
    }

    let serializedBytes = 0;
    try {
        serializedBytes = Buffer.byteLength(JSON.stringify(bundle), 'utf8');
    } catch (_) {
        return { ok: false, status: 400, code: 'INVALID_MIGRATION_BUNDLE', error: '迁移包无法序列化为 JSON' };
    }
    if (serializedBytes > MAX_MIGRATION_BUNDLE_BYTES) {
        return {
            ok: false,
            status: 413,
            code: 'BUNDLE_TOO_LARGE',
            error: `迁移包体积超过 10MB 上限 (${serializedBytes} > ${MAX_MIGRATION_BUNDLE_BYTES} 字节)`
        };
    }

    if (bundle.apiVersion !== 'cm-class-export/v1') {
        return {
            ok: false,
            status: 400,
            code: 'UNSUPPORTED_BUNDLE_VERSION',
            error: `不支持的迁移包协议版本: ${bundle.apiVersion || '(空)'}，仅支持 cm-class-export/v1`
        };
    }

    if (!isPlainObject(bundle.classMeta) || !Array.isArray(bundle.students)) {
        return {
            ok: false,
            status: 400,
            code: 'INVALID_MIGRATION_BUNDLE',
            error: '迁移包缺少 classMeta 或 students 字段'
        };
    }

    let effectiveMode = String(mode || 'create_new').trim();
    if (effectiveMode === 'create_or_replace') {
        effectiveMode = targetClassId ? 'replace_current' : 'create_new';
    }
    if (!['create_new', 'replace_current'].includes(effectiveMode)) {
        return {
            ok: false,
            status: 400,
            code: 'INVALID_IMPORT_MODE',
            error: 'mode 仅支持 create_new 或 replace_current'
        };
    }

    const cleanTargetClassId = typeof targetClassId === 'string' && targetClassId.trim()
        ? targetClassId.trim()
        : null;
    if (effectiveMode === 'replace_current') {
        if (!cleanTargetClassId) {
            return { ok: false, status: 400, code: 'TARGET_CLASS_REQUIRED', error: 'replace_current 模式必须提供 targetClassId' };
        }
        const existingTarget = db.prepare('SELECT id, owner_teacher_id FROM classes WHERE id = ? LIMIT 1').get(cleanTargetClassId);
        if (!existingTarget) {
            return { ok: false, status: 404, code: 'CLASS_NOT_FOUND', error: '目标覆写班级不存在' };
        }
        if (Number(existingTarget.owner_teacher_id) !== operatorId) {
            return { ok: false, status: 403, code: 'CLASS_ACCESS_DENIED', error: '仅主班主任可覆写目标班级' };
        }
    }

    const cleanCatalogCode = typeof targetCatalogCode === 'string' ? targetCatalogCode.trim() : '';
    let catalogRow = null;
    if (cleanCatalogCode) {
        const deployment = getDeploymentSettings(db);
        if (deployment.mode !== 'school') {
            return {
                ok: false,
                status: 403,
                code: 'SCHOOL_MODE_REQUIRED',
                error: '仅校园部署模式下可绑定全校班级目录'
            };
        }

        catalogRow = db.prepare(`
            SELECT catalog_code, grade_name, class_name, display_name, assigned_teacher_id, assigned_sso_uid
            FROM school_class_catalog
            WHERE catalog_code = ? AND active = 1
            LIMIT 1
        `).get(cleanCatalogCode);

        if (!catalogRow) {
            return { ok: false, status: 404, code: 'CATALOG_NOT_FOUND', error: '未在全校班级目录中找到目标班级' };
        }

        const occupied = effectiveMode === 'replace_current'
            ? db.prepare('SELECT id FROM classes WHERE catalog_code = ? AND id != ? LIMIT 1').get(cleanCatalogCode, cleanTargetClassId)
            : db.prepare('SELECT id FROM classes WHERE catalog_code = ? LIMIT 1').get(cleanCatalogCode);
        if (occupied) {
            return { ok: false, status: 409, code: 'CATALOG_ALREADY_CLAIMED', error: '目标班级目录已被其他班级占用' };
        }

        if (!isTeacherAuthorizedForCatalog(db, operatorId, catalogRow)) {
            return { ok: false, status: 403, code: 'CATALOG_FORBIDDEN', error: '您尚未获得目标班级目录的认领授权' };
        }
    }

    const ts = Number(nowMs) || Date.now();
    const classMeta = bundle.classMeta;
    const rawTitle = typeof classMeta.title === 'string' ? classMeta.title.trim() : '';
    const finalTitle = rawTitle || catalogRow?.display_name || '迁移导入班级';
    const finalGradeLabel = (typeof classMeta.gradeLabel === 'string' ? classMeta.gradeLabel.trim() : '')
        || catalogRow?.grade_name
        || null;
    const finalTerminalMode = VALID_TERMINAL_MODES.has(classMeta.terminalMode)
        ? classMeta.terminalMode
        : 'hybrid';
    const finalAllowKiosk = classMeta.allowKioskSelfService ? 1 : 0;
    const finalTabletMode = classMeta.tabletSessionMode === 'shared_5m' ? 'shared_5m' : 'personal';
    const finalKioskPlaylist = Array.isArray(classMeta.kioskPlaylist) ? classMeta.kioskPlaylist : [];
    const importedConfig = stripSensitiveKeysDeep(
        stripLegacyAdminPasswordFromConfig(isPlainObject(classMeta.config) ? classMeta.config : {})
    );

    const validatedCustomPackages = new Map();
    const rawPluginsList = Array.isArray(bundle.plugins) ? bundle.plugins : [];
    for (const p of rawPluginsList) {
        if (!isPlainObject(p) || !p.pluginId || !p.version) continue;
        const cleanPid = String(p.pluginId).trim();
        const cleanVer = String(p.version).trim();
        if (cleanPid.startsWith('official.') || cleanPid.startsWith('qiwu.') || !isPlainObject(p.packageSnapshot)) continue;

        const snap = p.packageSnapshot;
        const snapManifest = isPlainObject(snap.manifest) ? { ...snap.manifest } : {};
        delete snapManifest.serverCode;
        delete snapManifest.uiCode;
        delete snapManifest.signature;

        const candidatePkg = {
            ...snapManifest,
            apiVersion: snapManifest.apiVersion || 'cm-plugin/v1',
            pluginId: cleanPid,
            name: snapManifest.name || cleanPid,
            version: cleanVer,
            kernelCompat: snap.kernelCompat || snapManifest.kernelCompat || 'cm-plugin/v1',
            requires: Array.isArray(snapManifest.requires) ? snapManifest.requires : [],
            permissions: Array.isArray(snapManifest.permissions) ? snapManifest.permissions : [],
            emits: Array.isArray(snapManifest.emits) ? snapManifest.emits : [],
            subscribes: Array.isArray(snapManifest.subscribes) ? snapManifest.subscribes : [],
            slots: isPlainObject(snapManifest.slots) ? snapManifest.slots : {},
            serverCode: typeof snap.serverCode === 'string' ? snap.serverCode : '',
            uiCode: typeof snap.uiCode === 'string' ? snap.uiCode : ''
        };

        const pkgValidation = validatePluginPackage(candidatePkg, { kernelVersion: KERNEL_VERSION });
        if (!pkgValidation.valid) {
            return {
                ok: false,
                status: 400,
                code: 'INVALID_PLUGIN_IN_BUNDLE',
                error: `迁移包内自定义插件 ${candidatePkg.pluginId}@${candidatePkg.version} 未通过安全校验: ${pkgValidation.errors.join('；')}`,
                errors: pkgValidation.errors
            };
        }

        const sanitizedManifest = { ...candidatePkg };
        delete sanitizedManifest.serverCode;
        delete sanitizedManifest.uiCode;
        delete sanitizedManifest.signature;

        validatedCustomPackages.set(`${cleanPid}@${cleanVer}`, {
            pluginId: cleanPid,
            version: cleanVer,
            authorName: String(snap.authorName || operatorUser?.username || '迁移导入').trim().slice(0, 80),
            maintainerName: String(snap.maintainerName || snap.authorName || operatorUser?.username || '迁移导入').trim().slice(0, 80),
            kernelCompat: String(candidatePkg.kernelCompat),
            manifestJson: JSON.stringify(sanitizedManifest),
            serverCode: candidatePkg.serverCode,
            uiCode: candidatePkg.uiCode
        });
    }

    const effectiveClassId = effectiveMode === 'replace_current'
        ? cleanTargetClassId
        : `cls_imp_${crypto.randomBytes(6).toString('hex')}`;

    const summary = db.transaction(() => {
        ensureOfficialPluginCatalog(db);

        if (effectiveMode === 'replace_current') {
            db.prepare('DELETE FROM exam_scores WHERE class_id = ?').run(effectiveClassId);
            db.prepare('DELETE FROM exam_archives WHERE class_id = ?').run(effectiveClassId);
            db.prepare('DELETE FROM point_ledger WHERE class_id = ?').run(effectiveClassId);
            db.prepare('DELETE FROM enrollment_roles WHERE enrollment_id IN (SELECT id FROM class_enrollments WHERE class_id = ?)').run(effectiveClassId);
            db.prepare('DELETE FROM class_roles WHERE class_id = ?').run(effectiveClassId);
            db.prepare('DELETE FROM class_enrollments WHERE class_id = ?').run(effectiveClassId);
            db.prepare('DELETE FROM plugin_update_state WHERE class_id = ?').run(effectiveClassId);
            db.prepare('DELETE FROM class_plugins WHERE class_id = ?').run(effectiveClassId);
            db.prepare('DELETE FROM plugin_storage WHERE class_id = ?').run(effectiveClassId);

            db.prepare(`
                UPDATE classes
                SET catalog_code = COALESCE(?, catalog_code),
                    title = ?,
                    grade_label = ?,
                    terminal_mode = ?,
                    allow_kiosk_self_service = ?,
                    tablet_session_mode = ?,
                    kiosk_playlist_json = ?,
                    config_json = ?
                WHERE id = ?
            `).run(
                cleanCatalogCode || null,
                finalTitle,
                finalGradeLabel,
                finalTerminalMode,
                finalAllowKiosk,
                finalTabletMode,
                JSON.stringify(finalKioskPlaylist),
                JSON.stringify(importedConfig),
                effectiveClassId
            );
        } else {
            db.prepare(`
                INSERT INTO classes (
                    id, catalog_code, title, grade_label, owner_teacher_id,
                    terminal_mode, allow_kiosk_self_service, tablet_session_mode,
                    kiosk_playlist_json, config_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                effectiveClassId,
                cleanCatalogCode || null,
                finalTitle,
                finalGradeLabel,
                operatorId,
                finalTerminalMode,
                finalAllowKiosk,
                finalTabletMode,
                JSON.stringify(finalKioskPlaylist),
                JSON.stringify(importedConfig)
            );
        }

        db.prepare(`
            INSERT INTO class_teachers (class_id, teacher_id, role, permissions_json)
            VALUES (?, ?, 'owner', '{}')
            ON CONFLICT(class_id, teacher_id) DO UPDATE SET role = 'owner'
        `).run(effectiveClassId, operatorId);

        const findAccountByNoStmt = db.prepare('SELECT id FROM student_accounts WHERE student_no = ? LIMIT 1');
        const insertAccountStmt = db.prepare(`
            INSERT INTO student_accounts (id, student_no, name, must_change_pin)
            VALUES (?, ?, ?, 1)
        `);
        const insertEnrollmentStmt = db.prepare(`
            INSERT INTO class_enrollments (
                id, class_id, student_account_id, status,
                seat_or_no, group_id, dorm_id,
                zizai, penalty, balance,
                pin_hash, must_change_pin,
                profile_json, avatar_json, joined_at, archived_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?)
        `);

        const oldEnrollmentIdToNew = new Map();
        const enrolledAccountsInClass = new Map();
        let importedStudents = 0;
        let mergedAccounts = 0;

        for (const stu of bundle.students) {
            if (!isPlainObject(stu)) continue;
            const cleanNo = stu.studentNo != null && String(stu.studentNo).trim()
                ? String(stu.studentNo).trim()
                : null;
            const stuName = String(stu.name || '').trim() || '未命名学生';

            let accountId = null;
            if (cleanNo) {
                const existingAcc = findAccountByNoStmt.get(cleanNo);
                if (existingAcc) {
                    accountId = existingAcc.id;
                    mergedAccounts += 1;
                }
            }
            if (!accountId) {
                accountId = `acc_imp_${crypto.randomBytes(6).toString('hex')}`;
                insertAccountStmt.run(accountId, cleanNo, stuName);
            }

            if (enrolledAccountsInClass.has(accountId)) {
                if (stu.oldEnrollmentId) {
                    oldEnrollmentIdToNew.set(stu.oldEnrollmentId, enrolledAccountsInClass.get(accountId));
                }
                continue;
            }

            const newEnrollmentId = `enr_imp_${crypto.randomBytes(6).toString('hex')}`;
            const status = ['active', 'archived', 'pending'].includes(stu.status) ? stu.status : 'active';
            const cleanProfile = stripSensitiveKeysDeep(isPlainObject(stu.profile) ? stu.profile : {});
            const cleanAvatar = stripSensitiveKeysDeep(isPlainObject(stu.avatar) ? stu.avatar : {});

            insertEnrollmentStmt.run(
                newEnrollmentId,
                effectiveClassId,
                accountId,
                status,
                stu.seatOrNo != null ? String(stu.seatOrNo) : null,
                stu.groupId != null ? String(stu.groupId) : null,
                stu.dormId != null ? String(stu.dormId) : null,
                Number(stu.zizai) || 0,
                Number(stu.penalty) || 0,
                Number(stu.balance) || 0,
                JSON.stringify(cleanProfile),
                JSON.stringify(cleanAvatar),
                stu.joinedAt || null,
                status === 'archived' ? (stu.archivedAt || null) : null
            );

            enrolledAccountsInClass.set(accountId, newEnrollmentId);
            if (stu.oldEnrollmentId) {
                oldEnrollmentIdToNew.set(stu.oldEnrollmentId, newEnrollmentId);
            }
            importedStudents += 1;
        }

        // Restore class roles and assignments
        const oldRoleIdToNew = new Map();
        const classRolesList = Array.isArray(bundle.roles?.classRoles) ? bundle.roles.classRoles : [];
        const insertRoleStmt = db.prepare(`
            INSERT INTO class_roles (id, class_id, name, approval_required, capabilities_json)
            VALUES (?, ?, ?, ?, ?)
        `);
        for (const role of classRolesList) {
            if (!isPlainObject(role) || !role.name) continue;
            const newRoleId = `role_imp_${crypto.randomBytes(6).toString('hex')}`;
            insertRoleStmt.run(
                newRoleId,
                effectiveClassId,
                String(role.name).trim(),
                role.approvalRequired ? 1 : 0,
                JSON.stringify(isPlainObject(role.capabilities) ? role.capabilities : {})
            );
            if (role.oldRoleId) {
                oldRoleIdToNew.set(role.oldRoleId, newRoleId);
            }
        }

        const roleAssignments = Array.isArray(bundle.roles?.assignments) ? bundle.roles.assignments : [];
        const insertRoleAssignStmt = db.prepare(`
            INSERT OR IGNORE INTO enrollment_roles (enrollment_id, role_id)
            VALUES (?, ?)
        `);
        for (const assign of roleAssignments) {
            if (!isPlainObject(assign)) continue;
            const newEnrId = oldEnrollmentIdToNew.get(assign.oldEnrollmentId);
            const newRoleId = oldRoleIdToNew.get(assign.oldRoleId);
            if (newEnrId && newRoleId) {
                insertRoleAssignStmt.run(newEnrId, newRoleId);
            }
        }

        // Restore point ledger with remapped enrollment IDs and fresh ledger IDs
        const ledgerList = Array.isArray(bundle.ledger) ? bundle.ledger : [];
        const oldLedgerIdToNew = new Map();
        for (const entry of ledgerList) {
            if (isPlainObject(entry) && entry.oldId) {
                oldLedgerIdToNew.set(entry.oldId, `pl_imp_${crypto.randomBytes(8).toString('hex')}`);
            }
        }

        const insertLedgerStmt = db.prepare(`
            INSERT INTO point_ledger (
                id, class_id, enrollment_id,
                delta_zizai, delta_penalty, delta_balance,
                scene, category, sub_category, reason,
                status, operator_type, operator_id, operator_label,
                source_plugin_id, idempotency_key, reverted_by_id,
                event_ts_ms, seq, meta_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        let importedLedgerCount = 0;
        for (const entry of ledgerList) {
            if (!isPlainObject(entry)) continue;
            let mappedEnrollmentId = oldEnrollmentIdToNew.get(entry.oldEnrollmentId);
            if (!mappedEnrollmentId) {
                // Fallback placeholder enrollment if a ledger entry referenced an unmapped ID
                const fallbackAccId = `acc_imp_orph_${crypto.randomBytes(5).toString('hex')}`;
                const fallbackEnrId = `enr_imp_orph_${crypto.randomBytes(5).toString('hex')}`;
                const metaStudentName = String(entry.meta?.studentName || '历史归档学生').trim() || '历史归档学生';
                insertAccountStmt.run(fallbackAccId, null, metaStudentName);
                insertEnrollmentStmt.run(
                    fallbackEnrId,
                    effectiveClassId,
                    fallbackAccId,
                    'archived',
                    null,
                    null,
                    null,
                    0,
                    0,
                    0,
                    JSON.stringify({ archivedFromMigration: true }),
                    '{}',
                    null,
                    null
                );
                mappedEnrollmentId = fallbackEnrId;
                if (entry.oldEnrollmentId) {
                    oldEnrollmentIdToNew.set(entry.oldEnrollmentId, mappedEnrollmentId);
                }
            }

            const newLedgerId = (entry.oldId && oldLedgerIdToNew.get(entry.oldId))
                || `pl_imp_${crypto.randomBytes(8).toString('hex')}`;
            const mappedRevertedBy = entry.revertedById
                ? (oldLedgerIdToNew.get(entry.revertedById) || null)
                : null;
            const scopedIdempotencyKey = entry.idempotencyKey
                ? `imp:${effectiveClassId}:${String(entry.idempotencyKey)}`
                : null;

            insertLedgerStmt.run(
                newLedgerId,
                effectiveClassId,
                mappedEnrollmentId,
                Number(entry.deltaZizai) || 0,
                Number(entry.deltaPenalty) || 0,
                Number(entry.deltaBalance) || 0,
                String(entry.scene || '班级'),
                String(entry.category || '纪律'),
                entry.subCategory != null ? String(entry.subCategory) : null,
                String(entry.reason ?? ''),
                String(entry.status || 'applied'),
                String(entry.operatorType || 'teacher'),
                String(entry.operatorId || String(operatorId)),
                String(entry.operatorLabel || operatorUser?.username || '班主任'),
                String(entry.sourcePluginId || 'core'),
                scopedIdempotencyKey,
                mappedRevertedBy,
                Number(entry.eventTsMs) || 0,
                Number(entry.seq) || 0,
                JSON.stringify(stripSensitiveKeysDeep(isPlainObject(entry.meta) ? entry.meta : {}))
            );
            importedLedgerCount += 1;
        }

        // Restore class plugins and any custom package snapshots
        ensureClassDefaultPlugins(db, effectiveClassId, importedConfig);
        const pluginsList = Array.isArray(bundle.plugins) ? bundle.plugins : [];
        const insertPackageIgnoreStmt = db.prepare(`
            INSERT OR IGNORE INTO plugin_packages (
                plugin_id, version, source, visibility, featured,
                author_teacher_id, author_name, maintainer_name,
                maintenance_status, kernel_compat, signature,
                manifest_json, server_code, ui_code
            ) VALUES (?, ?, 'imported', 'private', 0, ?, ?, ?, 'active', ?, NULL, ?, ?, ?)
        `);
        const packageExistsStmt = db.prepare(`
            SELECT 1 FROM plugin_packages
            WHERE plugin_id = ? AND version = ?
            LIMIT 1
        `);
        const upsertClassPluginStmt = db.prepare(`
            INSERT INTO class_plugins (class_id, plugin_id, version, enabled, disabled_reason, config_json)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(class_id, plugin_id) DO UPDATE SET
                version = excluded.version,
                enabled = excluded.enabled,
                disabled_reason = excluded.disabled_reason,
                config_json = excluded.config_json
        `);

        let importedPluginsCount = 0;
        for (const p of pluginsList) {
            if (!isPlainObject(p) || !p.pluginId || !p.version) continue;
            const cleanPid = String(p.pluginId).trim();
            const cleanVer = String(p.version).trim();
            const project = cleanPid.startsWith('official.') ? {} : policy.project(db, cleanPid);
            if (cleanPid.startsWith('qiwu.')) {
                // Rule packages are local to the reviewing school. Never trust a bundle to supply executable content or grants.
                const row = db.prepare('SELECT * FROM plugin_packages WHERE plugin_id=? AND version=?').get(cleanPid,cleanVer);
                if (!project.parent_id || !require('./stage4-market').validateMarketInstallableRow({
                    db,row,classId:effectiveClassId,teacherId:operatorId,deploymentMode:getDeploymentSettings(db).mode
                }).ok) continue;
            } else if (project.parent_id) continue;
            if (p.enabled && policy.activationConflict(db, effectiveClassId, cleanPid)) continue;
            const validatedPkg = validatedCustomPackages.get(`${cleanPid}@${cleanVer}`);
            if (validatedPkg && (!project.owner_id || policy.canMaintain(project, operatorId))) {
                insertPackageIgnoreStmt.run(
                    validatedPkg.pluginId,
                    validatedPkg.version,
                    operatorId,
                    validatedPkg.authorName,
                    validatedPkg.maintainerName,
                    validatedPkg.kernelCompat,
                    validatedPkg.manifestJson,
                    validatedPkg.serverCode,
                    validatedPkg.uiCode
                );
            }

            if (!packageExistsStmt.get(cleanPid, cleanVer)) {
                continue;
            }

            upsertClassPluginStmt.run(
                effectiveClassId,
                cleanPid,
                cleanVer,
                p.enabled ? 1 : 0,
                p.disabledReason || null,
                JSON.stringify(isPlainObject(p.config) ? p.config : {})
            );
            importedPluginsCount += 1;
        }

        // Restore plugin_storage
        const storageList = Array.isArray(bundle.pluginStorage) ? bundle.pluginStorage : [];
        const upsertStorageRawStmt = db.prepare(`
            INSERT INTO plugin_storage (class_id, plugin_id, storage_key, storage_value, updated_at)
            VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(class_id, plugin_id, storage_key)
            DO UPDATE SET storage_value = excluded.storage_value, updated_at = CURRENT_TIMESTAMP
        `);
        let importedStorageCount = 0;
        for (const item of storageList) {
            if (!isPlainObject(item) || !item.pluginId || !item.storageKey) continue;
            if (!bundle.examArchives && item.pluginId === 'core' && item.storageKey === 'examArchivesMeta') {
                continue;
            }
            let storageKey = String(item.storageKey);
            let value = item.value;
            if (String(item.pluginId).startsWith('official.qiwu-')) {
                if (!isPlainObject(value) || item.rawString) continue;
                const key = item.pluginId.slice('official.qiwu-'.length);
                value = { ...value };
                if (key === 'timer' || key === 'inbox') {
                    storageKey = oldEnrollmentIdToNew.get(storageKey);
                    if (!storageKey) continue;
                    if (key === 'inbox') value.read = (value.read || []).map(id => oldLedgerIdToNew.get(id)).filter(Boolean);
                } else if (key === 'week') {
                    value.roles = Object.fromEntries(Object.entries(value.roles || {}).filter(([id]) => oldRoleIdToNew.has(id))
                        .map(([id, points]) => [oldRoleIdToNew.get(id), points]));
                    value.history = (value.history || []).map(week => ({ ...week,
                        rows: week.rows.map(r => ({ ...r, id: oldEnrollmentIdToNew.get(r.id) || null })) }));
                } else if (key === 'reports') {
                    if (!bundle.examArchives) continue;
                    value.list = (value.list || []).map(r => ({ ...r, id: oldEnrollmentIdToNew.get(r.id) || null }));
                } else if (key === 'requests' || key === 'orders') {
                    value.list = (value.list || []).map(r => ({ ...r, owner: oldEnrollmentIdToNew.get(r.owner) || null,
                        archived: true, status: r.status === '待审' ? '已归档' : r.status }));
                }
            }
            const rawStr = item.rawString === true && typeof item.value === 'string'
                ? item.value
                : JSON.stringify(value ?? null);
            upsertStorageRawStmt.run(effectiveClassId, String(item.pluginId), storageKey, rawStr);
            importedStorageCount += 1;
        }

        // Optionally restore examArchives
        let importedExamsCount = 0;
        if (isPlainObject(bundle.examArchives)) {
            const oldArchiveIdToNew = new Map();
            const archives = Array.isArray(bundle.examArchives.archives) ? bundle.examArchives.archives : [];
            const insertExamArchiveStmt = db.prepare(`
                INSERT INTO exam_archives (id, class_id, exam_key, title, exam_date, metadata_json, sort_order)
                VALUES (?, ?, ?, ?, ?, ?, ?)
            `);
            for (const arch of archives) {
                if (!isPlainObject(arch)) continue;
                const newArchId = `exa_imp_${crypto.randomBytes(6).toString('hex')}`;
                insertExamArchiveStmt.run(
                    newArchId,
                    effectiveClassId,
                    String(arch.examKey || newArchId),
                    String(arch.title || ''),
                    arch.examDate != null ? String(arch.examDate) : null,
                    JSON.stringify(isPlainObject(arch.metadata) ? arch.metadata : {}),
                    Number(arch.sortOrder) || 0
                );
                if (arch.oldArchiveId) {
                    oldArchiveIdToNew.set(arch.oldArchiveId, newArchId);
                }
                importedExamsCount += 1;
            }

            const scores = Array.isArray(bundle.examArchives.scores) ? bundle.examArchives.scores : [];
            const insertExamScoreStmt = db.prepare(`
                INSERT INTO exam_scores (exam_archive_id, class_id, enrollment_id, student_key, scores_json, legacy_rank_json)
                VALUES (?, ?, ?, ?, ?, ?)
            `);
            for (const sc of scores) {
                if (!isPlainObject(sc)) continue;
                const newArchId = oldArchiveIdToNew.get(sc.oldArchiveId);
                if (!newArchId) continue;
                const rawEnrId = String(sc.oldEnrollmentId || '');
                const mappedEnrId = (rawEnrId.startsWith('review:') || rawEnrId.startsWith('legacy:'))
                    ? rawEnrId
                    : (oldEnrollmentIdToNew.get(rawEnrId) || `review:${String(sc.studentKey || rawEnrId)}`);
                insertExamScoreStmt.run(
                    newArchId,
                    effectiveClassId,
                    mappedEnrId,
                    String(sc.studentKey || ''),
                    JSON.stringify(sc.scores ?? {}),
                    sc.legacyRank !== undefined && sc.legacyRank !== null ? JSON.stringify(sc.legacyRank) : null
                );
            }

            if (bundle.examArchives.meta != null) {
                upsertPluginStorageValue(db, effectiveClassId, 'core', 'examArchivesMeta', bundle.examArchives.meta);
            }
        }

        // Synchronize v1DomainFlags & meta clock
        const sourceFlags = isPlainObject(classMeta.domainFlags) ? classMeta.domainFlags : {};
        updateDomainFlag(db, effectiveClassId, 'hasConfig', sourceFlags.hasConfig !== false);
        updateDomainFlag(db, effectiveClassId, 'hasStudents', importedStudents > 0 || Boolean(sourceFlags.hasStudents));
        updateDomainFlag(db, effectiveClassId, 'hasHistory', importedLedgerCount > 0 || Boolean(sourceFlags.hasHistory));
        updateDomainFlag(db, effectiveClassId, 'hasExamArchives', importedExamsCount > 0 || (Boolean(bundle.examArchives) && Boolean(sourceFlags.hasExamArchives)));
        if (sourceFlags.hasStudentProfiles) {
            updateDomainFlag(db, effectiveClassId, 'hasStudentProfiles', true);
        }

        const nextMeta = bumpClassMetaUpdatedAt(db, effectiveClassId, ts);

        return {
            importedStudents,
            mergedAccounts,
            importedRolesCount: classRolesList.length,
            importedLedgerCount,
            importedPluginsCount,
            importedStorageCount,
            importedExamsCount,
            updatedAt: nextMeta.updatedAt
        };
    })();

    return {
        ok: true,
        mode: effectiveMode,
        classId: effectiveClassId,
        title: finalTitle,
        gradeLabel: finalGradeLabel || '',
        catalogCode: cleanCatalogCode || null,
        ...summary
    };
};

module.exports = {
    MAX_MIGRATION_BUNDLE_BYTES,
    MAX_INITIAL_STUDENTS,
    runPersonalQuickSetup,
    exportClassMigrationBundle,
    importClassMigrationBundle
};
