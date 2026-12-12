const { getDeploymentSettings } = require('./auth-adapter');
const { readPluginStorageRow, updateDomainFlag } = require('./v2-store');
const { bumpClassMetaUpdatedAt } = require('./ledger-service');
const {
    STANDARD_POINT_CATEGORIES,
    STANDARD_POINT_SCENES,
    STANDARD_COMP_EVAL_DIMENSIONS,
    DEFAULT_COMP_EVAL_MAPPING,
    normalizeStandardCategory,
    isValidStandardCategory,
    isValidCompEvalDimension,
    normalizeCompEvalMapping,
    normalizeCustomSubCategories,
    resolveEffectiveCompEvalMapping,
    resolveLedgerCompEvalDimension
} = require('./taxonomy');

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const parseJsonSafe = (raw, fallback = null) => {
    if (typeof raw !== 'string' || !raw) return fallback;
    try {
        return JSON.parse(raw);
    } catch (_) {
        return fallback;
    }
};

const parseLocalDateStartMs = (dateStr) => {
    const [y, m, d] = dateStr.split('-').map(Number);
    return new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
};

const parseLocalDateEndMs = (dateStr) => {
    const [y, m, d] = dateStr.split('-').map(Number);
    return new Date(y, m - 1, d, 23, 59, 59, 999).getTime();
};

const resolveOptionalDateFilter = ({ startDate = null, endDate = null }) => {
    const rawStart = typeof startDate === 'string' ? startDate.trim() : '';
    const rawEnd = typeof endDate === 'string' ? endDate.trim() : '';
    const hasStart = DATE_KEY_RE.test(rawStart);
    const hasEnd = DATE_KEY_RE.test(rawEnd);

    if (hasStart && hasEnd && rawStart > rawEnd) {
        return {
            ok: false,
            status: 400,
            code: 'INVALID_DATE_RANGE',
            error: '开始日期不能晚于结束日期'
        };
    }

    return {
        ok: true,
        startDate: hasStart ? rawStart : null,
        endDate: hasEnd ? rawEnd : null,
        startMs: hasStart ? parseLocalDateStartMs(rawStart) : null,
        endMs: hasEnd ? parseLocalDateEndMs(rawEnd) : null
    };
};

const validateMappingInput = (rawMapping) => {
    if (!isPlainObject(rawMapping)) {
        return { ok: false, status: 400, code: 'INVALID_MAPPING', error: '综评维度映射格式无效' };
    }
    for (const [cat, dim] of Object.entries(rawMapping)) {
        if (!isValidStandardCategory(cat)) continue;
        if (!isValidCompEvalDimension(dim)) {
            return {
                ok: false,
                status: 400,
                code: 'INVALID_COMP_EVAL_DIMENSION',
                error: `无效的综评维度「${dim}」，仅支持：${STANDARD_COMP_EVAL_DIMENSIONS.join('、')}`
            };
        }
    }
    return { ok: true };
};

const getSchoolTaxonomyConfig = (db) => {
    const deployment = getDeploymentSettings(db);
    const compEvalMapping = normalizeCompEvalMapping(
        deployment.settings?.compEvalMapping,
        DEFAULT_COMP_EVAL_MAPPING
    );
    return {
        standardCategories: STANDARD_POINT_CATEGORIES,
        standardScenes: STANDARD_POINT_SCENES,
        standardDimensions: STANDARD_COMP_EVAL_DIMENSIONS,
        defaultCompEvalMapping: DEFAULT_COMP_EVAL_MAPPING,
        compEvalMapping
    };
};

const saveSchoolTaxonomyConfig = (db, payload = {}) => {
    const incoming = payload?.compEvalMapping;
    if (incoming !== undefined && incoming !== null) {
        const validation = validateMappingInput(incoming);
        if (!validation.ok) return validation;
    }

    const nextMapping = incoming === null
        ? { ...DEFAULT_COMP_EVAL_MAPPING }
        : normalizeCompEvalMapping(incoming, DEFAULT_COMP_EVAL_MAPPING);

    const deployment = getDeploymentSettings(db);
    const nextSettings = {
        ...(isPlainObject(deployment.settings) ? deployment.settings : {}),
        compEvalMapping: nextMapping
    };

    db.prepare(`
        UPDATE deployment_settings
        SET settings_json = ?
        WHERE id = 1
    `).run(JSON.stringify(nextSettings));

    return {
        ok: true,
        ...getSchoolTaxonomyConfig(db)
    };
};

const getClassTaxonomyConfig = (db, classId) => {
    const deployment = getDeploymentSettings(db);
    const schoolDefaultMapping = normalizeCompEvalMapping(
        deployment.settings?.compEvalMapping,
        DEFAULT_COMP_EVAL_MAPPING
    );
    const cls = db.prepare('SELECT id, config_json FROM classes WHERE id = ? LIMIT 1').get(classId);
    const config = parseJsonSafe(cls?.config_json, {}) || {};
    const sys = isPlainObject(config.systemConfig) ? config.systemConfig : {};
    const hasClassOverride = isPlainObject(sys.compEvalMapping) && Object.keys(sys.compEvalMapping).length > 0;
    const compEvalMapping = resolveEffectiveCompEvalMapping({
        classConfig: config,
        schoolSettings: deployment.settings
    });
    const customSubCategories = normalizeCustomSubCategories(sys.customSubCategories);

    return {
        classId,
        standardCategories: STANDARD_POINT_CATEGORIES,
        standardScenes: STANDARD_POINT_SCENES,
        standardDimensions: STANDARD_COMP_EVAL_DIMENSIONS,
        schoolDefaultMapping,
        hasClassOverride,
        compEvalMapping,
        classOverrideMapping: hasClassOverride ? compEvalMapping : null,
        customSubCategories
    };
};

const saveClassTaxonomyConfig = (db, classId, payload = {}, nowMs = Date.now()) => {
    const cls = db.prepare('SELECT id, config_json FROM classes WHERE id = ? LIMIT 1').get(classId);
    if (!cls) {
        return { ok: false, status: 404, code: 'CLASS_NOT_FOUND', error: '班级不存在' };
    }

    const deployment = getDeploymentSettings(db);
    const schoolDefaultMapping = normalizeCompEvalMapping(
        deployment.settings?.compEvalMapping,
        DEFAULT_COMP_EVAL_MAPPING
    );

    const currentConfig = parseJsonSafe(cls.config_json, {}) || {};
    const currentSys = isPlainObject(currentConfig.systemConfig) ? { ...currentConfig.systemConfig } : {};

    if (payload?.resetToSchoolDefault === true || payload?.compEvalMapping === null) {
        delete currentSys.compEvalMapping;
    } else if (payload?.compEvalMapping !== undefined) {
        const validation = validateMappingInput(payload.compEvalMapping);
        if (!validation.ok) return validation;
        currentSys.compEvalMapping = normalizeCompEvalMapping(payload.compEvalMapping, schoolDefaultMapping);
    }

    if (payload?.customSubCategories !== undefined) {
        if (Array.isArray(payload.customSubCategories)) {
            for (const item of payload.customSubCategories) {
                if (item?.compEvalDimension && !isValidCompEvalDimension(item.compEvalDimension)) {
                    return {
                        ok: false,
                        status: 400,
                        code: 'INVALID_COMP_EVAL_DIMENSION',
                        error: `自定义子分类综评维度无效: ${item.compEvalDimension}`
                    };
                }
            }
        } else if (isPlainObject(payload.customSubCategories)) {
            for (const cfg of Object.values(payload.customSubCategories)) {
                const dim = isPlainObject(cfg) ? (cfg.compEvalDimension ?? cfg.dimension) : null;
                if (dim && !isValidCompEvalDimension(dim)) {
                    return {
                        ok: false,
                        status: 400,
                        code: 'INVALID_COMP_EVAL_DIMENSION',
                        error: `自定义子分类综评维度无效: ${dim}`
                    };
                }
            }
        }
        currentSys.customSubCategories = normalizeCustomSubCategories(payload.customSubCategories);
    }

    const nextConfig = {
        ...currentConfig,
        systemConfig: currentSys
    };

    db.transaction(() => {
        db.prepare('UPDATE classes SET config_json = ? WHERE id = ?').run(JSON.stringify(nextConfig), classId);
        updateDomainFlag(db, classId, 'hasConfig', true);
        bumpClassMetaUpdatedAt(db, classId, nowMs);
    })();

    return {
        ok: true,
        ...getClassTaxonomyConfig(db, classId)
    };
};

const computeDimensionScore = ({ positiveCount, negativeCount, positivePoints, negativePoints }) => {
    if (positiveCount === 0 && negativeCount === 0) return 0;
    const raw = 60 + positivePoints * 2 - negativePoints * 3;
    return Math.max(0, Math.min(100, Math.round(raw)));
};

const buildStudentGrowthArchive = (db, {
    studentAccountId = null,
    currentClassId = null,
    enrollmentId = null,
    startDate = null,
    endDate = null,
    includeCrossClass = true,
    nowMs = Date.now()
}) => {
    const dateFilter = resolveOptionalDateFilter({ startDate, endDate });
    if (!dateFilter.ok) return dateFilter;

    let targetEnrollment = null;
    let resolvedAccountId = studentAccountId ? String(studentAccountId).trim() : '';

    if (enrollmentId) {
        targetEnrollment = db.prepare(`
            SELECT id, class_id, student_account_id, status
            FROM class_enrollments
            WHERE id = ?
            LIMIT 1
        `).get(String(enrollmentId).trim());

        if (!targetEnrollment) {
            return { ok: false, status: 404, code: 'ENROLLMENT_NOT_FOUND', error: '未找到指定学生档案' };
        }
        if (currentClassId && targetEnrollment.class_id !== currentClassId) {
            return { ok: false, status: 403, code: 'ENROLLMENT_CLASS_MISMATCH', error: '该学生档案不属于当前班级' };
        }
        if (!resolvedAccountId) {
            resolvedAccountId = targetEnrollment.student_account_id;
        }
    }

    if (!resolvedAccountId) {
        return { ok: false, status: 400, code: 'STUDENT_ACCOUNT_REQUIRED', error: '缺少学生账号标识' };
    }

    const account = db.prepare(`
        SELECT id, student_no, name, created_at
        FROM student_accounts
        WHERE id = ?
        LIMIT 1
    `).get(resolvedAccountId);

    if (!account) {
        return { ok: false, status: 404, code: 'STUDENT_NOT_FOUND', error: '未找到指定学生档案' };
    }

    let enrollments = db.prepare(`
        SELECT
            ce.id AS enrollment_id,
            ce.class_id,
            ce.student_account_id,
            ce.status,
            ce.zizai,
            ce.penalty,
            ce.balance,
            ce.profile_json,
            ce.joined_at,
            ce.archived_at,
            c.title AS class_title,
            c.grade_label,
            c.catalog_code,
            c.config_json
        FROM class_enrollments ce
        INNER JOIN classes c ON c.id = ce.class_id
        WHERE ce.student_account_id = ?
        ORDER BY ce.joined_at ASC, ce.rowid ASC
    `).all(resolvedAccountId);

    if (!includeCrossClass) {
        if (targetEnrollment) {
            enrollments = enrollments.filter((row) => row.enrollment_id === targetEnrollment.id);
        } else if (currentClassId) {
            enrollments = enrollments.filter((row) => row.class_id === currentClassId);
        }
    }

    if (enrollments.length === 0) {
        return { ok: false, status: 404, code: 'ENROLLMENT_NOT_FOUND', error: '未找到有效的班级在籍记录' };
    }

    const deployment = getDeploymentSettings(db);
    const schoolSettings = deployment.settings || {};

    const classRuleByClassId = new Map();
    const enrollmentById = new Map();
    const journeyStatsByEnrollmentId = new Map();

    for (const enr of enrollments) {
        enrollmentById.set(enr.enrollment_id, enr);
        journeyStatsByEnrollmentId.set(enr.enrollment_id, {
            ledgerCount: 0,
            positivePoints: 0,
            negativePoints: 0
        });
        if (!classRuleByClassId.has(enr.class_id)) {
            const classConfig = parseJsonSafe(enr.config_json, {}) || {};
            const mapping = resolveEffectiveCompEvalMapping({ classConfig, schoolSettings });
            const customSubCategories = normalizeCustomSubCategories(classConfig?.systemConfig?.customSubCategories);
            classRuleByClassId.set(enr.class_id, {
                classTitle: enr.class_title,
                mapping,
                customSubCategories
            });
        }
    }

    const dimensionMap = new Map();
    for (const dim of STANDARD_COMP_EVAL_DIMENSIONS) {
        dimensionMap.set(dim, {
            dimension: dim,
            positiveCount: 0,
            positivePoints: 0,
            negativeCount: 0,
            negativePoints: 0,
            netPoints: 0,
            score: 0,
            highlights: []
        });
    }

    const categoryMap = new Map();
    for (const cat of STANDARD_POINT_CATEGORIES) {
        categoryMap.set(cat, {
            category: cat,
            positiveCount: 0,
            positivePoints: 0,
            negativeCount: 0,
            negativePoints: 0,
            netPoints: 0
        });
    }

    const enrollmentIds = enrollments.map((e) => e.enrollment_id);
    const placeholders = enrollmentIds.map(() => '?').join(', ');
    const ledgerParams = [...enrollmentIds];
    let timeClause = '';
    if (dateFilter.startMs != null) {
        timeClause += ' AND pl.event_ts_ms >= ?';
        ledgerParams.push(dateFilter.startMs);
    }
    if (dateFilter.endMs != null) {
        timeClause += ' AND pl.event_ts_ms <= ?';
        ledgerParams.push(dateFilter.endMs);
    }

    const ledgerRows = db.prepare(`
        SELECT
            pl.id,
            pl.class_id,
            pl.enrollment_id,
            pl.delta_zizai,
            pl.delta_penalty,
            pl.delta_balance,
            pl.scene,
            pl.category,
            pl.sub_category,
            pl.reason,
            pl.operator_label,
            pl.event_ts_ms,
            pl.meta_json
        FROM point_ledger pl
        WHERE pl.enrollment_id IN (${placeholders})
          AND pl.status = 'applied'
          ${timeClause}
        ORDER BY pl.event_ts_ms DESC, pl.seq DESC, pl.rowid DESC
    `).all(...ledgerParams);

    const honors = [];
    let totalLedgerEntries = 0;
    let positiveEntries = 0;
    let negativeEntries = 0;
    let totalPositivePoints = 0;
    let totalNegativePoints = 0;
    let classServiceCount = 0;
    let classServicePoints = 0;

    for (const row of ledgerRows) {
        const meta = parseJsonSafe(row.meta_json, {}) || {};
        if (meta.isUndoLog === true) continue;

        const classRule = classRuleByClassId.get(row.class_id);
        const subCategory = typeof row.sub_category === 'string' && row.sub_category.trim()
            ? row.sub_category.trim()
            : null;
        const customSubRule = subCategory && classRule?.customSubCategories?.[subCategory]
            ? classRule.customSubCategories[subCategory]
            : null;
        const baseCategory = customSubRule?.category || normalizeStandardCategory(row.category, {
            type: meta.type,
            reason: row.reason
        }).category;
        const dimension = resolveLedgerCompEvalDimension({
            category: baseCategory,
            subCategory,
            mapping: classRule?.mapping,
            customSubCategories: classRule?.customSubCategories
        });

        const deltaBalance = Number(row.delta_balance) || 0;
        const deltaZizai = Number(row.delta_zizai) || 0;
        const deltaPenalty = Number(row.delta_penalty) || 0;
        const isSpending = baseCategory === '兑奖' || meta.type === 'spending';

        const dimBucket = dimensionMap.get(dimension) || dimensionMap.get('思想品德');
        const catBucket = categoryMap.get(baseCategory) || categoryMap.get('待定');
        const journeyBucket = journeyStatsByEnrollmentId.get(row.enrollment_id);

        totalLedgerEntries += 1;
        if (journeyBucket) journeyBucket.ledgerCount += 1;

        if (!isSpending && (deltaZizai > 0 || (deltaBalance > 0 && deltaPenalty === 0))) {
            const posVal = deltaZizai > 0 ? deltaZizai : deltaBalance;
            positiveEntries += 1;
            totalPositivePoints += posVal;
            if (journeyBucket) journeyBucket.positivePoints += posVal;

            dimBucket.positiveCount += 1;
            dimBucket.positivePoints += posVal;
            dimBucket.netPoints += posVal;
            if (dimBucket.highlights.length < 3) {
                dimBucket.highlights.push({
                    id: row.id,
                    reason: row.reason,
                    points: Math.round(posVal * 100) / 100,
                    category: baseCategory,
                    subCategory,
                    classId: row.class_id,
                    className: classRule?.classTitle || '',
                    ts: Number(row.event_ts_ms) || 0
                });
            }

            catBucket.positiveCount += 1;
            catBucket.positivePoints += posVal;
            catBucket.netPoints += posVal;

            if (baseCategory === '班务') {
                classServiceCount += 1;
                classServicePoints += posVal;
            }

            if (honors.length < 50) {
                honors.push({
                    id: row.id,
                    classId: row.class_id,
                    classTitle: classRule?.classTitle || '',
                    dimension,
                    category: baseCategory,
                    subCategory,
                    scene: row.scene || '班级',
                    reason: row.reason,
                    points: Math.round(posVal * 100) / 100,
                    operatorLabel: row.operator_label || '',
                    ts: Number(row.event_ts_ms) || 0
                });
            }
        } else if (!isSpending && (deltaPenalty > 0 || deltaBalance < 0)) {
            const negVal = deltaPenalty > 0 ? deltaPenalty : Math.abs(deltaBalance);
            negativeEntries += 1;
            totalNegativePoints += negVal;
            if (journeyBucket) journeyBucket.negativePoints += negVal;

            dimBucket.negativeCount += 1;
            dimBucket.negativePoints += negVal;
            dimBucket.netPoints -= negVal;

            catBucket.negativeCount += 1;
            catBucket.negativePoints += negVal;
            catBucket.netPoints -= negVal;
        }
    }

    const dimensions = [...dimensionMap.values()].map((item) => ({
        ...item,
        positivePoints: Math.round(item.positivePoints * 100) / 100,
        negativePoints: Math.round(item.negativePoints * 100) / 100,
        netPoints: Math.round(item.netPoints * 100) / 100,
        score: computeDimensionScore(item)
    }));

    const categories = [...categoryMap.values()].map((item) => ({
        ...item,
        positivePoints: Math.round(item.positivePoints * 100) / 100,
        negativePoints: Math.round(item.negativePoints * 100) / 100,
        netPoints: Math.round(item.netPoints * 100) / 100
    }));

    // Attendance aggregation across enrolled classes
    let attOk = 0;
    let attLate = 0;
    let attLeave = 0;
    let attAbsent = 0;
    const processedClassAttendance = new Set();

    for (const enr of enrollments) {
        if (processedClassAttendance.has(enr.class_id)) continue;
        processedClassAttendance.add(enr.class_id);

        const attRow = readPluginStorageRow(db, enr.class_id, 'official.attendance', 'records');
        const attRecords = parseJsonSafe(attRow?.storage_value, {});
        if (!isPlainObject(attRecords)) continue;

        for (const [dateKey, studentMap] of Object.entries(attRecords)) {
            if (dateFilter.startDate && dateKey < dateFilter.startDate) continue;
            if (dateFilter.endDate && dateKey > dateFilter.endDate) continue;
            if (!isPlainObject(studentMap)) continue;
            const sessionMap = studentMap[account.name];
            if (!isPlainObject(sessionMap)) continue;
            for (const rec of Object.values(sessionMap)) {
                if (!isPlainObject(rec) || rec.isDerived === true) continue;
                const status = String(rec.status || '').trim();
                if (status === 'ok') attOk += 1;
                else if (status === 'late') attLate += 1;
                else if (status === 'leave') attLeave += 1;
                else if (status === 'absent') attAbsent += 1;
            }
        }
    }

    const attTotal = attOk + attLate + attLeave + attAbsent;
    const attDenom = attOk + attLate + attAbsent;
    const attendance = {
        ok: attOk,
        late: attLate,
        leave: attLeave,
        absent: attAbsent,
        totalRecords: attTotal,
        attendanceRate: attDenom > 0 ? Math.round(((attOk + attLate) / attDenom) * 1000) / 10 : (attTotal > 0 ? 100 : 0),
        punctualRate: attDenom > 0 ? Math.round((attOk / attDenom) * 1000) / 10 : 0
    };

    // Duties & completed tasks
    const dutyRows = db.prepare(`
        SELECT er.enrollment_id, cr.id AS role_id, cr.name AS role_name, cr.class_id, c.title AS class_title
        FROM enrollment_roles er
        INNER JOIN class_roles cr ON cr.id = er.role_id
        INNER JOIN classes c ON c.id = cr.class_id
        WHERE er.enrollment_id IN (${placeholders})
        ORDER BY c.created_at ASC, cr.rowid ASC
    `).all(...enrollmentIds);

    const duties = dutyRows.map((row) => ({
        enrollmentId: row.enrollment_id,
        classId: row.class_id,
        classTitle: row.class_title,
        roleId: row.role_id,
        roleName: row.role_name
    }));

    const completedTasks = [];
    for (const enr of enrollments) {
        const tasksRow = readPluginStorageRow(db, enr.class_id, 'official.tasks', 'tasks');
        const tasksList = parseJsonSafe(tasksRow?.storage_value, []);
        if (!Array.isArray(tasksList)) continue;

        const profile = parseJsonSafe(enr.profile_json, {}) || {};
        const matchKeys = new Set([
            String(enr.enrollment_id),
            String(enr.student_account_id)
        ]);
        if (profile.legacyId != null) {
            matchKeys.add(String(profile.legacyId));
        }

        for (const task of tasksList) {
            if (!task || !Array.isArray(task.claimedBy)) continue;
            const claimed = task.claimedBy.some((id) => matchKeys.has(String(id)));
            if (!claimed) continue;
            completedTasks.push({
                classId: enr.class_id,
                classTitle: enr.class_title,
                taskId: task.id,
                title: String(task.title || '班级任务'),
                reward: Number(task.points) || 0
            });
        }
    }

    const classJourney = enrollments.map((enr) => {
        const stats = journeyStatsByEnrollmentId.get(enr.enrollment_id) || {
            ledgerCount: 0,
            positivePoints: 0,
            negativePoints: 0
        };
        return {
            enrollmentId: enr.enrollment_id,
            classId: enr.class_id,
            classTitle: enr.class_title,
            gradeLabel: enr.grade_label || '',
            catalogCode: enr.catalog_code || null,
            status: enr.status,
            joinedAt: enr.joined_at || null,
            archivedAt: enr.archived_at || null,
            currentZizai: Number(enr.zizai) || 0,
            currentPenalty: Number(enr.penalty) || 0,
            currentBalance: Number(enr.balance) || 0,
            ledgerCount: stats.ledgerCount,
            positivePoints: Math.round(stats.positivePoints * 100) / 100,
            negativePoints: Math.round(stats.negativePoints * 100) / 100
        };
    });

    const primaryEnr = targetEnrollment
        ? enrollmentById.get(targetEnrollment.id)
        : (enrollments.find((e) => e.class_id === currentClassId) || enrollments[enrollments.length - 1]);

    return {
        ok: true,
        generatedAtMs: Number(nowMs) || Date.now(),
        includeCrossClass: Boolean(includeCrossClass),
        dateRange: {
            startDate: dateFilter.startDate,
            endDate: dateFilter.endDate
        },
        student: {
            studentAccountId: account.id,
            enrollmentId: primaryEnr?.enrollment_id || null,
            name: account.name,
            studentNo: account.student_no || '',
            currentClassId: primaryEnr?.class_id || null,
            currentClassTitle: primaryEnr?.class_title || '',
            gradeLabel: primaryEnr?.grade_label || '',
            status: primaryEnr?.status || 'active'
        },
        overview: {
            totalLedgerEntries,
            positiveEntries,
            negativeEntries,
            totalPositivePoints: Math.round(totalPositivePoints * 100) / 100,
            totalNegativePoints: Math.round(totalNegativePoints * 100) / 100,
            netPoints: Math.round((totalPositivePoints - totalNegativePoints) * 100) / 100,
            dutyCount: duties.length,
            completedTaskCount: completedTasks.length,
            classCount: enrollments.length
        },
        dimensions,
        categories,
        attendance,
        tasksAndDuties: {
            duties,
            completedTasks,
            classServiceCount,
            classServicePoints: Math.round(classServicePoints * 100) / 100
        },
        honors,
        classJourney
    };
};

const buildClassGrowthSummary = (db, {
    classId,
    startDate = null,
    endDate = null,
    includeArchived = false,
    includeCrossClass = false,
    nowMs = Date.now()
}) => {
    const dateFilter = resolveOptionalDateFilter({ startDate, endDate });
    if (!dateFilter.ok) return dateFilter;

    const statusFilter = includeArchived ? "('active', 'archived')" : "('active')";
    const rows = db.prepare(`
        SELECT
            ce.id AS enrollment_id,
            ce.student_account_id,
            ce.status,
            ce.zizai,
            ce.penalty,
            ce.balance,
            sa.name,
            sa.student_no
        FROM class_enrollments ce
        INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
        WHERE ce.class_id = ? AND ce.status IN ${statusFilter}
        ORDER BY CASE WHEN ce.status = 'active' THEN 0 ELSE 1 END, ce.rowid ASC
    `).all(classId);

    const students = [];
    for (const row of rows) {
        const archive = buildStudentGrowthArchive(db, {
            studentAccountId: row.student_account_id,
            currentClassId: classId,
            enrollmentId: row.enrollment_id,
            startDate: dateFilter.startDate,
            endDate: dateFilter.endDate,
            includeCrossClass,
            nowMs
        });
        if (!archive.ok) continue;

        students.push({
            enrollmentId: row.enrollment_id,
            studentAccountId: row.student_account_id,
            name: row.name,
            studentNo: row.student_no || '',
            status: row.status,
            zizai: Number(row.zizai) || 0,
            penalty: Number(row.penalty) || 0,
            balance: Number(row.balance) || 0,
            positiveEntries: archive.overview.positiveEntries,
            negativeEntries: archive.overview.negativeEntries,
            positivePoints: archive.overview.totalPositivePoints,
            netPoints: archive.overview.netPoints,
            attendanceRate: archive.attendance.attendanceRate,
            punctualRate: archive.attendance.punctualRate,
            dutyCount: archive.tasksAndDuties.duties.length,
            completedTaskCount: archive.tasksAndDuties.completedTasks.length,
            dimensions: archive.dimensions.map((d) => ({
                dimension: d.dimension,
                score: d.score,
                netPoints: d.netPoints,
                positivePoints: d.positivePoints
            }))
        });
    }

    return {
        ok: true,
        classId,
        includeArchived: Boolean(includeArchived),
        dateRange: {
            startDate: dateFilter.startDate,
            endDate: dateFilter.endDate
        },
        students
    };
};

const escapeHtml = (value) => String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const formatReportDate = (ms) => {
    const d = new Date(Number(ms) || 0);
    if (Number.isNaN(d.getTime())) return '';
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
};

const renderGrowthArchiveHtmlReport = (archive, { schoolName = '' } = {}) => {
    const student = archive?.student || {};
    const overview = archive?.overview || {};
    const attendance = archive?.attendance || {};
    const dimensions = Array.isArray(archive?.dimensions) ? archive.dimensions : [];
    const categories = Array.isArray(archive?.categories) ? archive.categories : [];
    const duties = Array.isArray(archive?.tasksAndDuties?.duties) ? archive.tasksAndDuties.duties : [];
    const tasks = Array.isArray(archive?.tasksAndDuties?.completedTasks) ? archive.tasksAndDuties.completedTasks : [];
    const honors = Array.isArray(archive?.honors) ? archive.honors : [];
    const journey = Array.isArray(archive?.classJourney) ? archive.classJourney : [];

    const rangeLabel = archive?.dateRange?.startDate || archive?.dateRange?.endDate
        ? `${archive?.dateRange?.startDate || '起始'} 至 ${archive?.dateRange?.endDate || '当前'}`
        : '全成长周期';

    const dimensionRowsHtml = dimensions.map((d) => `
        <tr>
            <td><strong>${escapeHtml(d.dimension)}</strong></td>
            <td>${escapeHtml(d.score)} / 100</td>
            <td>+${escapeHtml(d.positivePoints)} (${escapeHtml(d.positiveCount)}次)</td>
            <td>-${escapeHtml(d.negativePoints)} (${escapeHtml(d.negativeCount)}次)</td>
            <td>${escapeHtml(d.netPoints)}</td>
            <td>${(d.highlights || []).length > 0
                ? d.highlights.map((h) => escapeHtml(`${h.reason}(+${h.points})`)).join('；')
                : '暂无代表记录'}</td>
        </tr>
    `).join('');

    const categoryRowsHtml = categories.map((c) => `
        <tr>
            <td>${escapeHtml(c.category)}</td>
            <td>+${escapeHtml(c.positivePoints)} (${escapeHtml(c.positiveCount)})</td>
            <td>-${escapeHtml(c.negativePoints)} (${escapeHtml(c.negativeCount)})</td>
            <td>${escapeHtml(c.netPoints)}</td>
        </tr>
    `).join('');

    const journeyRowsHtml = journey.map((j) => `
        <tr>
            <td>${escapeHtml(j.classTitle)}</td>
            <td>${escapeHtml(j.gradeLabel || '未标注')}</td>
            <td>${j.status === 'active' ? '当前在籍' : '已归档'}</td>
            <td>${escapeHtml(j.ledgerCount)}</td>
            <td>+${escapeHtml(j.positivePoints)}</td>
        </tr>
    `).join('');

    const honorsListHtml = honors.length > 0
        ? honors.slice(0, 30).map((h) => `
            <li>
                <span class="badge">${escapeHtml(h.dimension)}</span>
                <span class="meta">${escapeHtml(formatReportDate(h.ts))} · ${escapeHtml(h.classTitle)}</span>
                <strong>${escapeHtml(h.reason)}</strong> (+${escapeHtml(h.points)})
            </li>
        `).join('')
        : '<li>暂未记录正向激励事迹</li>';

    const dutiesText = duties.length > 0
        ? duties.map((d) => `${escapeHtml(d.classTitle)}：${escapeHtml(d.roleName)}`).join('；')
        : '暂无班委任职记录';

    const tasksText = tasks.length > 0
        ? tasks.map((t) => `${escapeHtml(t.title)}(+${escapeHtml(t.reward)})`).join('；')
        : '暂无已完成悬赏任务';

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escapeHtml(student.name || '学生')} - 学生综合素质成长报告</title>
<style>
    @page { size: A4; margin: 16mm; }
    * { box-sizing: border-box; }
    body {
        font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
        color: #1f2937;
        margin: 0;
        padding: 24px;
        background: #f9fafb;
        line-height: 1.55;
        font-size: 13px;
    }
    .sheet {
        max-width: 820px;
        margin: 0 auto;
        background: #ffffff;
        border: 1px solid #e5e7eb;
        border-radius: 8px;
        padding: 28px 32px;
    }
    .header {
        border-bottom: 2px solid #1d4ed8;
        padding-bottom: 14px;
        margin-bottom: 18px;
    }
    .header h1 {
        margin: 0 0 6px;
        font-size: 20px;
        color: #111827;
    }
    .subtitle {
        color: #4b5563;
        font-size: 12px;
    }
    .notice {
        display: inline-block;
        margin-top: 6px;
        padding: 2px 8px;
        border-radius: 4px;
        background: #eff6ff;
        color: #1d4ed8;
        font-size: 12px;
        font-weight: 600;
    }
    .grid {
        display: grid;
        grid-template-columns: repeat(4, 1fr);
        gap: 10px;
        margin-bottom: 18px;
    }
    .card {
        border: 1px solid #e5e7eb;
        border-radius: 6px;
        padding: 10px 12px;
        background: #f8fafc;
    }
    .card .label { font-size: 11px; color: #6b7280; }
    .card .val { font-size: 16px; font-weight: 700; color: #111827; margin-top: 2px; }
    h2 {
        font-size: 15px;
        margin: 18px 0 8px;
        padding-left: 8px;
        border-left: 3px solid #2563eb;
        color: #111827;
    }
    table {
        width: 100%;
        border-collapse: collapse;
        margin-bottom: 14px;
        font-size: 12px;
    }
    th, td {
        border: 1px solid #e5e7eb;
        padding: 7px 8px;
        text-align: left;
        vertical-align: top;
    }
    th { background: #f3f4f6; font-weight: 600; color: #374151; }
    ul.honors { margin: 6px 0 0; padding-left: 18px; }
    ul.honors li { margin-bottom: 5px; }
    .badge {
        display: inline-block;
        padding: 1px 6px;
        border-radius: 4px;
        background: #dbeafe;
        color: #1e40af;
        font-size: 11px;
        margin-right: 4px;
    }
    .meta { color: #6b7280; font-size: 11px; margin-right: 6px; }
    .footer {
        margin-top: 22px;
        padding-top: 10px;
        border-top: 1px solid #e5e7eb;
        font-size: 11px;
        color: #6b7280;
        display: flex;
        justify-content: space-between;
    }
    @media print {
        body { background: #ffffff; padding: 0; }
        .sheet { border: none; padding: 0; }
    }
</style>
</head>
<body>
<div class="sheet">
    <div class="header">
        <h1>${escapeHtml(student.name || '学生')} · 学生综合素质成长报告（不含考试成绩明细）</h1>
        <div class="subtitle">
            ${schoolName ? `学校：${escapeHtml(schoolName)} · ` : ''}当前班级：${escapeHtml(student.currentClassTitle || '未标注')}
            ${student.gradeLabel ? `（${escapeHtml(student.gradeLabel)}）` : ''}
            ${student.studentNo ? ` · 学号：${escapeHtml(student.studentNo)}` : ''}
            · 统计范围：${escapeHtml(rangeLabel)}
        </div>
        <div class="notice">学生综合素质成长报告（不含考试成绩明细） · 仅收录公开激励、出勤与班务履历</div>
    </div>

    <div class="grid">
        <div class="card"><div class="label">正向激励累计</div><div class="val">+${escapeHtml(overview.totalPositivePoints ?? 0)} 分</div></div>
        <div class="card"><div class="label">净成长分</div><div class="val">${escapeHtml(overview.netPoints ?? 0)} 分</div></div>
        <div class="card"><div class="label">出勤率 / 准点率</div><div class="val">${escapeHtml(attendance.attendanceRate ?? 0)}% / ${escapeHtml(attendance.punctualRate ?? 0)}%</div></div>
        <div class="card"><div class="label">班委任职 / 任务完成</div><div class="val">${escapeHtml(overview.dutyCount ?? 0)} / ${escapeHtml(overview.completedTaskCount ?? 0)}</div></div>
    </div>

    <h2>一、综合素质五维评价分布</h2>
    <table>
        <thead>
            <tr><th>综评维度</th><th>表现指数</th><th>正向激励</th><th>扣分规范</th><th>净分</th><th>代表性正面事迹</th></tr>
        </thead>
        <tbody>${dimensionRowsHtml}</tbody>
    </table>

    <h2>二、七类日常行为规范统计</h2>
    <table>
        <thead>
            <tr><th>行为分类</th><th>正向次数与分值</th><th>负向次数与分值</th><th>净分</th></tr>
        </thead>
        <tbody>${categoryRowsHtml}</tbody>
    </table>

    <h2>三、出勤与班务贡献</h2>
    <p><strong>出勤详情：</strong>准点 ${escapeHtml(attendance.ok ?? 0)} 次，迟到 ${escapeHtml(attendance.late ?? 0)} 次，请假 ${escapeHtml(attendance.leave ?? 0)} 次，缺勤 ${escapeHtml(attendance.absent ?? 0)} 次。</p>
    <p><strong>班委岗位：</strong>${dutiesText}</p>
    <p><strong>悬赏任务：</strong>${tasksText}</p>

    <h2>四、跨学期 / 跨班成长历程</h2>
    <table>
        <thead>
            <tr><th>班级名称</th><th>年级</th><th>状态</th><th>记录条数</th><th>正向分</th></tr>
        </thead>
        <tbody>${journeyRowsHtml}</tbody>
    </table>

    <h2>五、正向荣誉与高光事迹时间线</h2>
    <ul class="honors">${honorsListHtml}</ul>

    <div class="footer">
        <span>生成日期：${escapeHtml(formatReportDate(archive?.generatedAtMs))}</span>
        <span>ClassManager 2.0 · 官方成长档案插件 (official.growth-archive)</span>
    </div>
</div>
</body>
</html>`;
};

module.exports = {
    getSchoolTaxonomyConfig,
    saveSchoolTaxonomyConfig,
    getClassTaxonomyConfig,
    saveClassTaxonomyConfig,
    buildStudentGrowthArchive,
    buildClassGrowthSummary,
    renderGrowthArchiveHtmlReport
};
