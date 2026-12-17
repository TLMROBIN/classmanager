const { getDeploymentSettings } = require('./auth-adapter');
const { readPluginStorageRow, readConfig, readStudents } = require('./v2-store');
const { buildAttendanceRecordsForResponse, getDateKey } = require('../utils/attendance-records');
const {
    STANDARD_POINT_CATEGORIES,
    STANDARD_COMP_EVAL_DIMENSIONS,
    normalizeStandardCategory,
    normalizeCompEvalMapping,
    resolveLedgerCompEvalDimension
} = require('./taxonomy');

const VALID_SCHOOL_STAFF_ROLES = new Set(['school_viewer', 'school_admin']);
const DAY_MS = 24 * 60 * 60 * 1000;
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

const formatLocalDate = (ms) => getDateKey(new Date(Number(ms)));

const parseLocalDateStartMs = (dateStr) => {
    const [y, m, d] = dateStr.split('-').map(Number);
    return new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
};

const parseLocalDateEndMs = (dateStr) => {
    const [y, m, d] = dateStr.split('-').map(Number);
    return new Date(y, m - 1, d, 23, 59, 59, 999).getTime();
};

const resolveDashboardDateRange = ({ startDate = null, endDate = null, nowMs, defaultDays = 30 }) => {
    const safeNowMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const defaultEnd = formatLocalDate(safeNowMs);
    const defaultStart = formatLocalDate(safeNowMs - Math.max(1, defaultDays - 1) * DAY_MS);

    const rawStart = typeof startDate === 'string' ? startDate.trim() : '';
    const rawEnd = typeof endDate === 'string' ? endDate.trim() : '';

    const finalEnd = DATE_KEY_RE.test(rawEnd) ? rawEnd : defaultEnd;
    const finalStart = DATE_KEY_RE.test(rawStart) ? rawStart : defaultStart;

    if (finalStart > finalEnd) {
        return {
            ok: false,
            status: 400,
            code: 'INVALID_DATE_RANGE',
            error: '开始日期不能晚于结束日期'
        };
    }

    return {
        ok: true,
        startDate: finalStart,
        endDate: finalEnd,
        startMs: parseLocalDateStartMs(finalStart),
        endMs: parseLocalDateEndMs(finalEnd)
    };
};

const normalizeStaffScope = (raw) => {
    let source = raw;
    if (typeof source === 'string') {
        source = parseJsonSafe(source, {});
    }
    const obj = isPlainObject(source) ? source : {};
    const toCleanList = (list) => [...new Set(
        (Array.isArray(list) ? list : [])
            .map((item) => String(item || '').trim())
            .filter(Boolean)
    )];
    return {
        all: obj.all === true,
        gradeNames: toCleanList(obj.gradeNames),
        classIds: toCleanList(obj.classIds),
        catalogCodes: toCleanList(obj.catalogCodes)
    };
};

const listSchoolStaffRoles = (db) => {
    const rows = db.prepare(`
        SELECT ssr.teacher_id, ssr.role, ssr.scope_json, u.username
        FROM school_staff_roles ssr
        INNER JOIN users u ON u.id = ssr.teacher_id
        WHERE ssr.role IN ('school_viewer', 'school_admin')
        ORDER BY ssr.teacher_id ASC, ssr.role ASC
    `).all();

    return rows.map((row) => ({
        teacherId: Number(row.teacher_id),
        username: row.username,
        role: row.role,
        scope: normalizeStaffScope(row.scope_json)
    }));
};

const upsertSchoolStaffRole = (db, { teacherId, role, scope = {} }) => {
    const cleanRole = String(role || '').trim();
    if (!VALID_SCHOOL_STAFF_ROLES.has(cleanRole)) {
        return {
            ok: false,
            status: 400,
            code: 'INVALID_STAFF_ROLE',
            error: '校级角色仅支持 school_viewer 或 school_admin'
        };
    }

    const cleanTeacherId = Number(teacherId);
    if (!Number.isInteger(cleanTeacherId) || cleanTeacherId <= 0) {
        return { ok: false, status: 400, code: 'INVALID_TEACHER_ID', error: '无效教师 ID' };
    }

    const user = db.prepare('SELECT id, username, role FROM users WHERE id = ? LIMIT 1').get(cleanTeacherId);
    if (!user) {
        return { ok: false, status: 404, code: 'TEACHER_NOT_FOUND', error: '未找到指定教师账号' };
    }
    if (user.role !== 'user') {
        return {
            ok: false,
            status: 403,
            code: 'ADMIN_STAFF_ROLE_FORBIDDEN',
            error: '系统管理员账号不可被授予校级教师角色'
        };
    }

    const normalizedScope = normalizeStaffScope(scope);
    if (cleanRole === 'school_admin') {
        normalizedScope.all = true;
    }

    db.prepare(`
        INSERT INTO school_staff_roles (teacher_id, role, scope_json)
        VALUES (?, ?, ?)
        ON CONFLICT(teacher_id, role) DO UPDATE SET scope_json = excluded.scope_json
    `).run(cleanTeacherId, cleanRole, JSON.stringify(normalizedScope));

    return {
        ok: true,
        staffRole: {
            teacherId: cleanTeacherId,
            username: user.username,
            role: cleanRole,
            scope: normalizedScope
        }
    };
};

const deleteSchoolStaffRole = (db, { teacherId, role }) => {
    const cleanRole = String(role || '').trim();
    if (!VALID_SCHOOL_STAFF_ROLES.has(cleanRole)) {
        return {
            ok: false,
            status: 400,
            code: 'INVALID_STAFF_ROLE',
            error: '校级角色仅支持 school_viewer 或 school_admin'
        };
    }
    const cleanTeacherId = Number(teacherId);
    if (!Number.isInteger(cleanTeacherId) || cleanTeacherId <= 0) {
        return { ok: false, status: 400, code: 'INVALID_TEACHER_ID', error: '无效教师 ID' };
    }

    const result = db.prepare(`
        DELETE FROM school_staff_roles
        WHERE teacher_id = ? AND role = ?
    `).run(cleanTeacherId, cleanRole);

    return { ok: true, deleted: result.changes > 0 };
};

const getTeacherSchoolViewerAccess = (db, teacherId) => {
    const deployment = getDeploymentSettings(db);
    if (deployment.mode !== 'school') {
        return {
            ok: false,
            status: 403,
            code: 'SCHOOL_MODE_REQUIRED',
            error: '校级只读看板仅在校园部署模式下可用',
            deployment
        };
    }

    const cleanId = Number(teacherId);
    const staffRows = db.prepare(`
        SELECT role, scope_json
        FROM school_staff_roles
        WHERE teacher_id = ? AND role IN ('school_viewer', 'school_admin')
    `).all(cleanId);

    if (staffRows.length === 0) {
        return {
            ok: false,
            status: 403,
            code: 'SCHOOL_VIEWER_REQUIRED',
            error: '当前账号尚未获得校级只读看板授权',
            deployment
        };
    }

    const gradeNames = new Set();
    const classIds = new Set();
    const catalogCodes = new Set();
    let all = false;
    for (const row of staffRows) {
        if (row.role === 'school_admin') all = true;
        const parsed = normalizeStaffScope(row.scope_json);
        if (parsed.all) all = true;
        parsed.gradeNames.forEach((g) => gradeNames.add(g));
        parsed.classIds.forEach((id) => classIds.add(id));
        parsed.catalogCodes.forEach((c) => catalogCodes.add(c));
    }

    return {
        ok: true,
        deployment,
        roles: staffRows.map((r) => r.role),
        scope: {
            all,
            gradeNames: [...gradeNames],
            classIds: [...classIds],
            catalogCodes: [...catalogCodes]
        }
    };
};

const listVisibleClassesForScope = (db, scope) => {
    const rows = db.prepare(`
        SELECT
            c.id,
            c.title,
            c.grade_label,
            c.catalog_code,
            c.owner_teacher_id,
            u.username AS owner_username,
            scc.grade_name AS catalog_grade_name,
            (SELECT COUNT(*) FROM class_enrollments ce WHERE ce.class_id = c.id AND ce.status = 'active') AS active_student_count
        FROM classes c
        INNER JOIN users u ON u.id = c.owner_teacher_id
        LEFT JOIN school_class_catalog scc ON scc.catalog_code = c.catalog_code
        ORDER BY COALESCE(NULLIF(c.grade_label, ''), scc.grade_name, '') ASC, c.title ASC, c.id ASC
    `).all();

    const gradeSet = new Set(scope.gradeNames || []);
    const classIdSet = new Set(scope.classIds || []);
    const catalogSet = new Set(scope.catalogCodes || []);

    return rows
        .filter((row) => {
            if (scope.all) return true;
            if (classIdSet.has(row.id)) return true;
            if (row.catalog_code && catalogSet.has(row.catalog_code)) return true;
            const effectiveGrade = (row.grade_label || row.catalog_grade_name || '').trim();
            if (effectiveGrade && gradeSet.has(effectiveGrade)) return true;
            return false;
        })
        .map((row) => ({
            classId: row.id,
            title: row.title,
            gradeLabel: (row.grade_label || row.catalog_grade_name || '').trim(),
            catalogCode: row.catalog_code || null,
            ownerTeacherId: Number(row.owner_teacher_id),
            ownerName: row.owner_username || '',
            activeStudentCount: Number(row.active_student_count) || 0
        }));
};

const createEmptyCategoryBuckets = () => {
    const map = new Map();
    for (const cat of STANDARD_POINT_CATEGORIES) {
        map.set(cat, {
            category: cat,
            count: 0,
            positiveCount: 0,
            negativeCount: 0,
            positivePoints: 0,
            negativePoints: 0,
            netPoints: 0
        });
    }
    return map;
};

const createEmptyDimensionBuckets = () => {
    const map = new Map();
    for (const dim of STANDARD_COMP_EVAL_DIMENSIONS) {
        map.set(dim, {
            dimension: dim,
            count: 0,
            positiveCount: 0,
            negativeCount: 0,
            positivePoints: 0,
            negativePoints: 0,
            netPoints: 0,
            ratio: 0
        });
    }
    return map;
};

const aggregateClassesMetrics = (db, { classes, startDate, endDate, startMs, endMs, schoolCompEvalMapping, nowMs }) => {
    const categoryTotals = createEmptyCategoryBuckets();
    const dimensionTotals = createEmptyDimensionBuckets();
    const dailyMap = new Map();

    const ensureDay = (dateKey) => {
        if (!dailyMap.has(dateKey)) {
            dailyMap.set(dateKey, {
                date: dateKey,
                positiveEntries: 0,
                negativeEntries: 0,
                positivePoints: 0,
                negativePoints: 0,
                attendanceCount: 0,
                okCount: 0,
                lateCount: 0,
                absentCount: 0,
                leaveCount: 0
            });
        }
        return dailyMap.get(dateKey);
    };

    const classReports = [];
    let totalActiveStudents = 0;
    let totalLedgerEntries = 0;
    let totalPositiveEntries = 0;
    let totalNegativeEntries = 0;
    let totalPositivePoints = 0;
    let totalNegativePoints = 0;
    let totalAttendanceOk = 0;
    let totalAttendanceLate = 0;
    let totalAttendanceLeave = 0;
    let totalAttendanceAbsent = 0;
    let activeClassCount = 0;
    const now = new Date(nowMs);
    const today = formatLocalDate(nowMs);

    const ledgerStmt = db.prepare(`
        SELECT
            id, delta_zizai, delta_penalty, delta_balance,
            category, sub_category, reason, event_ts_ms, meta_json
        FROM point_ledger
        WHERE class_id = ?
          AND status = 'applied'
          AND event_ts_ms >= ?
          AND event_ts_ms <= ?
        ORDER BY seq DESC, rowid ASC
    `);

    for (const cls of classes) {
        totalActiveStudents += cls.activeStudentCount;
        const classCatBuckets = createEmptyCategoryBuckets();
        const classDimBuckets = createEmptyDimensionBuckets();
        const activeDates = new Set();

        let clsPositiveEntries = 0;
        let clsNegativeEntries = 0;
        let clsPositivePoints = 0;
        let clsNegativePoints = 0;
        let clsTotalEntries = 0;

        const ledgerRows = ledgerStmt.all(cls.classId, startMs, endMs);
        for (const row of ledgerRows) {
            const meta = parseJsonSafe(row.meta_json, {}) || {};
            if (meta.isUndoLog === true) continue;

            const deltaBalance = Number(row.delta_balance) || 0;
            const deltaZizai = Number(row.delta_zizai) || 0;
            const deltaPenalty = Number(row.delta_penalty) || 0;

            const normalizedCat = normalizeStandardCategory(row.category, {
                type: meta.type,
                reason: row.reason
            }).category;
            const isSpending = normalizedCat === '兑奖' || meta.type === 'spending';
            const dimension = resolveLedgerCompEvalDimension({
                category: normalizedCat,
                subCategory: row.sub_category,
                mapping: schoolCompEvalMapping
            });

            const dateKey = formatLocalDate(row.event_ts_ms);
            activeDates.add(dateKey);
            const dayBucket = ensureDay(dateKey);

            clsTotalEntries += 1;
            totalLedgerEntries += 1;

            const catBucket = classCatBuckets.get(normalizedCat) || classCatBuckets.get('待定');
            const totalCatBucket = categoryTotals.get(normalizedCat) || categoryTotals.get('待定');
            const dimBucket = classDimBuckets.get(dimension) || classDimBuckets.get('思想品德');
            const totalDimBucket = dimensionTotals.get(dimension) || dimensionTotals.get('思想品德');

            catBucket.count += 1;
            totalCatBucket.count += 1;
            dimBucket.count += 1;
            totalDimBucket.count += 1;

            if (!isSpending && (deltaZizai > 0 || (deltaBalance > 0 && deltaPenalty === 0))) {
                const posVal = deltaZizai > 0 ? deltaZizai : deltaBalance;
                clsPositiveEntries += 1;
                clsPositivePoints += posVal;
                totalPositiveEntries += 1;
                totalPositivePoints += posVal;

                catBucket.positiveCount += 1;
                catBucket.positivePoints += posVal;
                catBucket.netPoints += posVal;
                totalCatBucket.positiveCount += 1;
                totalCatBucket.positivePoints += posVal;
                totalCatBucket.netPoints += posVal;

                dimBucket.positiveCount += 1;
                dimBucket.positivePoints += posVal;
                dimBucket.netPoints += posVal;
                totalDimBucket.positiveCount += 1;
                totalDimBucket.positivePoints += posVal;
                totalDimBucket.netPoints += posVal;

                dayBucket.positiveEntries += 1;
                dayBucket.positivePoints += posVal;
            } else if (!isSpending && (deltaPenalty > 0 || deltaBalance < 0)) {
                const negVal = deltaPenalty > 0 ? deltaPenalty : Math.abs(deltaBalance);
                clsNegativeEntries += 1;
                clsNegativePoints += negVal;
                totalNegativeEntries += 1;
                totalNegativePoints += negVal;

                catBucket.negativeCount += 1;
                catBucket.negativePoints += negVal;
                catBucket.netPoints -= negVal;
                totalCatBucket.negativeCount += 1;
                totalCatBucket.negativePoints += negVal;
                totalCatBucket.netPoints -= negVal;

                dimBucket.negativeCount += 1;
                dimBucket.negativePoints += negVal;
                dimBucket.netPoints -= negVal;
                totalDimBucket.negativeCount += 1;
                totalDimBucket.negativePoints += negVal;
                totalDimBucket.netPoints -= negVal;

                dayBucket.negativeEntries += 1;
                dayBucket.negativePoints += negVal;
            }
        }

        const attRow = readPluginStorageRow(db, cls.classId, 'official.attendance', 'records');
        const attRecords = parseJsonSafe(attRow?.storage_value, {});
        let clsOk = 0;
        let clsLate = 0;
        let clsLeave = 0;
        let clsAbsent = 0;

        if (isPlainObject(attRecords)) {
            for (const [dateKey, storedStudentMap] of Object.entries(attRecords)) {
                if (dateKey < startDate || dateKey > endDate) continue;
                if (!isPlainObject(storedStudentMap)) continue;
                // Only today can use the current roster and schedule to infer missing records.
                const studentMap = dateKey === today
                    ? buildAttendanceRecordsForResponse({
                        attendanceRecords: { [dateKey]: storedStudentMap },
                        config: readConfig(db, cls.classId),
                        students: readStudents(db, cls.classId)
                    }, now, 1)[dateKey] || {}
                    : storedStudentMap;
                let dateHasRecord = false;
                for (const sessionMap of Object.values(studentMap)) {
                    if (!isPlainObject(sessionMap)) continue;
                    for (const rec of Object.values(sessionMap)) {
                        if (!isPlainObject(rec) || (dateKey !== today && rec.isDerived === true)) continue;
                        const status = String(rec.status || '').trim();
                        if (!['ok', 'late', 'leave', 'absent'].includes(status)) continue;
                        dateHasRecord = true;
                        const dayBucket = ensureDay(dateKey);
                        dayBucket.attendanceCount += 1;
                        if (status === 'ok') {
                            clsOk += 1;
                            totalAttendanceOk += 1;
                            dayBucket.okCount += 1;
                        } else if (status === 'late') {
                            clsLate += 1;
                            totalAttendanceLate += 1;
                            dayBucket.lateCount += 1;
                        } else if (status === 'leave') {
                            clsLeave += 1;
                            totalAttendanceLeave += 1;
                            dayBucket.leaveCount += 1;
                        } else if (status === 'absent') {
                            clsAbsent += 1;
                            totalAttendanceAbsent += 1;
                            dayBucket.absentCount += 1;
                        }
                    }
                }
                if (dateHasRecord) activeDates.add(dateKey);
            }
        }

        const clsAttendanceTotal = clsOk + clsLate + clsLeave + clsAbsent;
        const clsAttendanceDenominator = clsOk + clsLate + clsAbsent;
        const clsAttendanceRate = clsAttendanceDenominator > 0
            ? Math.round(((clsOk + clsLate) / clsAttendanceDenominator) * 1000) / 10
            : (clsAttendanceTotal > 0 ? 100 : 0);
        const clsPunctualRate = clsAttendanceDenominator > 0
            ? Math.round((clsOk / clsAttendanceDenominator) * 1000) / 10
            : 0;

        const clsEvalCount = clsPositiveEntries + clsNegativeEntries;
        const clsPositiveRatio = clsEvalCount > 0
            ? Math.round((clsPositiveEntries / clsEvalCount) * 1000) / 10
            : 0;

        if (clsTotalEntries > 0 || clsAttendanceTotal > 0) {
            activeClassCount += 1;
        }

        const clsDimTotalCount = [...classDimBuckets.values()].reduce((sum, item) => sum + item.count, 0);
        const clsDimBreakdown = [...classDimBuckets.values()].map((item) => ({
            ...item,
            ratio: clsDimTotalCount > 0 ? Math.round((item.count / clsDimTotalCount) * 1000) / 10 : 0
        }));

        classReports.push({
            classId: cls.classId,
            title: cls.title,
            gradeLabel: cls.gradeLabel,
            catalogCode: cls.catalogCode,
            ownerName: cls.ownerName,
            activeStudentCount: cls.activeStudentCount,
            totalLedgerEntries: clsTotalEntries,
            positiveEntries: clsPositiveEntries,
            negativeEntries: clsNegativeEntries,
            positivePoints: Math.round(clsPositivePoints * 100) / 100,
            negativePoints: Math.round(clsNegativePoints * 100) / 100,
            positiveRatio: clsPositiveRatio,
            attendanceRate: clsAttendanceRate,
            punctualRate: clsPunctualRate,
            attendance: {
                ok: clsOk,
                late: clsLate,
                leave: clsLeave,
                absent: clsAbsent,
                totalRecords: clsAttendanceTotal,
                attendanceRate: clsAttendanceRate,
                punctualRate: clsPunctualRate
            },
            activeDays: activeDates.size,
            categoryBreakdown: [...classCatBuckets.values()],
            compEvalBreakdown: clsDimBreakdown
        });
    }

    const totalAttendanceRecords = totalAttendanceOk + totalAttendanceLate + totalAttendanceLeave + totalAttendanceAbsent;
    const totalAttendanceDenom = totalAttendanceOk + totalAttendanceLate + totalAttendanceAbsent;
    const overallAttendanceRate = totalAttendanceDenom > 0
        ? Math.round(((totalAttendanceOk + totalAttendanceLate) / totalAttendanceDenom) * 1000) / 10
        : (totalAttendanceRecords > 0 ? 100 : 0);
    const overallPunctualRate = totalAttendanceDenom > 0
        ? Math.round((totalAttendanceOk / totalAttendanceDenom) * 1000) / 10
        : 0;
    const totalEvaluated = totalPositiveEntries + totalNegativeEntries;
    const overallPositiveRatio = totalEvaluated > 0
        ? Math.round((totalPositiveEntries / totalEvaluated) * 1000) / 10
        : 0;

    const totalDimCount = [...dimensionTotals.values()].reduce((sum, item) => sum + item.count, 0);
    const compEvalBreakdown = [...dimensionTotals.values()].map((item) => ({
        ...item,
        positivePoints: Math.round(item.positivePoints * 100) / 100,
        negativePoints: Math.round(item.negativePoints * 100) / 100,
        netPoints: Math.round(item.netPoints * 100) / 100,
        ratio: totalDimCount > 0 ? Math.round((item.count / totalDimCount) * 1000) / 10 : 0
    }));

    const categoryBreakdown = [...categoryTotals.values()].map((item) => ({
        ...item,
        positivePoints: Math.round(item.positivePoints * 100) / 100,
        negativePoints: Math.round(item.negativePoints * 100) / 100,
        netPoints: Math.round(item.netPoints * 100) / 100
    }));

    const dailyTrend = [...dailyMap.values()].sort((a, b) => a.date.localeCompare(b.date));

    return {
        overview: {
            classCount: classes.length,
            activeClassCount,
            activeStudentCount: totalActiveStudents,
            totalLedgerEntries,
            positiveEntries: totalPositiveEntries,
            negativeEntries: totalNegativeEntries,
            positivePoints: Math.round(totalPositivePoints * 100) / 100,
            negativePoints: Math.round(totalNegativePoints * 100) / 100,
            positiveRatio: overallPositiveRatio,
            attendanceRate: overallAttendanceRate,
            punctualRate: overallPunctualRate,
            attendanceTotalRecords: totalAttendanceRecords,
            attendanceOk: totalAttendanceOk,
            attendanceLate: totalAttendanceLate,
            attendanceLeave: totalAttendanceLeave,
            attendanceAbsent: totalAttendanceAbsent
        },
        categoryBreakdown,
        compEvalBreakdown,
        dailyTrend,
        classes: classReports
    };
};

const buildSchoolDashboard = (db, {
    teacherId,
    startDate = null,
    endDate = null,
    grade = '',
    nowMs = Date.now()
}) => {
    const access = getTeacherSchoolViewerAccess(db, teacherId);
    if (!access.ok) return access;

    const dateRange = resolveDashboardDateRange({ startDate, endDate, nowMs, defaultDays: 30 });
    if (!dateRange.ok) return dateRange;

    const allVisible = listVisibleClassesForScope(db, access.scope);
    const availableGrades = [...new Set(
        allVisible.map((c) => c.gradeLabel).filter(Boolean)
    )].sort();

    const cleanGrade = typeof grade === 'string' ? grade.trim() : '';
    const filteredClasses = cleanGrade
        ? allVisible.filter((c) => c.gradeLabel === cleanGrade)
        : allVisible;

    const schoolCompEvalMapping = normalizeCompEvalMapping(access.deployment.settings?.compEvalMapping);
    const aggregated = aggregateClassesMetrics(db, {
        classes: filteredClasses,
        startDate: dateRange.startDate,
        endDate: dateRange.endDate,
        startMs: dateRange.startMs,
        endMs: dateRange.endMs,
        schoolCompEvalMapping,
        nowMs
    });

    return {
        ok: true,
        schoolName: access.deployment.schoolName || '校园管理看板',
        dateRange: {
            startDate: dateRange.startDate,
            endDate: dateRange.endDate
        },
        selectedGrade: cleanGrade,
        availableGrades,
        compEvalMapping: schoolCompEvalMapping,
        ...aggregated
    };
};

const buildSchoolClassDetail = (db, {
    teacherId,
    classId,
    startDate = null,
    endDate = null,
    nowMs = Date.now()
}) => {
    const access = getTeacherSchoolViewerAccess(db, teacherId);
    if (!access.ok) return access;

    const cleanClassId = String(classId || '').trim();
    const visible = listVisibleClassesForScope(db, access.scope);
    const targetClass = visible.find((c) => c.classId === cleanClassId);
    if (!targetClass) {
        return {
            ok: false,
            status: 403,
            code: 'CLASS_OUT_OF_SCOPE',
            error: '该班级不在您的校级查看授权范围内'
        };
    }

    const dateRange = resolveDashboardDateRange({ startDate, endDate, nowMs, defaultDays: 30 });
    if (!dateRange.ok) return dateRange;

    const schoolCompEvalMapping = normalizeCompEvalMapping(access.deployment.settings?.compEvalMapping);
    const aggregated = aggregateClassesMetrics(db, {
        classes: [targetClass],
        startDate: dateRange.startDate,
        endDate: dateRange.endDate,
        startMs: dateRange.startMs,
        endMs: dateRange.endMs,
        schoolCompEvalMapping,
        nowMs
    });

    const classDetail = aggregated.classes[0] || {};

    return {
        ok: true,
        schoolName: access.deployment.schoolName || '校园管理看板',
        dateRange: {
            startDate: dateRange.startDate,
            endDate: dateRange.endDate
        },
        classInfo: targetClass,
        overview: {
            activeStudentCount: targetClass.activeStudentCount,
            totalLedgerEntries: classDetail.totalLedgerEntries || 0,
            positiveEntries: classDetail.positiveEntries || 0,
            negativeEntries: classDetail.negativeEntries || 0,
            positivePoints: classDetail.positivePoints || 0,
            negativePoints: classDetail.negativePoints || 0,
            positiveRatio: classDetail.positiveRatio || 0,
            attendanceRate: classDetail.attendanceRate || 0,
            punctualRate: classDetail.punctualRate || 0,
            activeDays: classDetail.activeDays || 0
        },
        attendance: classDetail.attendance || {
            ok: 0,
            late: 0,
            leave: 0,
            absent: 0,
            totalRecords: 0,
            attendanceRate: 0,
            punctualRate: 0
        },
        categoryBreakdown: classDetail.categoryBreakdown || aggregated.categoryBreakdown,
        compEvalBreakdown: classDetail.compEvalBreakdown || aggregated.compEvalBreakdown,
        dailyTrend: aggregated.dailyTrend
    };
};

module.exports = {
    VALID_SCHOOL_STAFF_ROLES,
    normalizeStaffScope,
    listSchoolStaffRoles,
    upsertSchoolStaffRole,
    deleteSchoolStaffRole,
    getTeacherSchoolViewerAccess,
    resolveDashboardDateRange,
    buildSchoolDashboard,
    buildSchoolClassDetail
};
