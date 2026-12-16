const { getDeploymentSettings } = require('./auth-adapter');
const {
    kioskPrivacyBlockHandler,
    deviceFirewallForStudentPrivacy
} = require('./terminal-auth');
const {
    getRequestedClassIdFromRequest,
    requireClassPermission,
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
} = require('./stage2-collab');
const {
    listSchoolStaffRoles,
    upsertSchoolStaffRole,
    deleteSchoolStaffRole,
    buildSchoolDashboard,
    buildSchoolClassDetail
} = require('./stage2-school');
const {
    getSchoolTaxonomyConfig,
    saveSchoolTaxonomyConfig,
    getClassTaxonomyConfig,
    saveClassTaxonomyConfig,
    buildStudentGrowthArchive,
    buildClassGrowthSummary,
    renderGrowthArchiveHtmlReport
} = require('./stage2-growth');

const registerStage2Routes = ({
    app,
    db,
    sseHub,
    authMiddleware,
    adminMiddleware,
    userMiddleware,
    resolveTestSessionMiddleware,
    getRequestDataStore,
    getRequestNow,
    studentTerminalAuth = {}
}) => {
    // 物理终端数据防火墙预挂载（覆盖阶段 2 成长档案与校级看板全路径及所有子路径/HTTP 方法）
    app.use(['/api/kiosk/growth-archive', '/api/kiosk/school'], kioskPrivacyBlockHandler);
    app.use(['/api/teacher/growth-archive', '/api/student/growth-archive', '/api/school/dashboard'], deviceFirewallForStudentPrivacy);

    const {
        resolveOptionalSandboxForTerminal,
        studentAuthMiddleware,
        requirePinChangedMiddleware,
        getTargetDb,
        getRequestNowMs
    } = studentTerminalAuth || {};

    // ==================== 模块一：多师协作、多班切换、主权移交与升班/转班 ====================

    const ignoreRequestedClassIdMiddleware = (req, _res, next) => {
        req._ignoreRequestedClassId = true;
        return next();
    };

    app.get('/api/teacher/classes', authMiddleware, userMiddleware, ignoreRequestedClassIdMiddleware, resolveTestSessionMiddleware, (req, res) => {
        const store = getRequestDataStore(req);
        const targetDb = store.db;
        const requestedClassId = getRequestedClassIdFromRequest(req);
        const fallbackClassId = store.classId || null;
        const result = listAccessibleClassesForTeacher(targetDb, req.user.id, fallbackClassId);
        const requestedMatched = Boolean(requestedClassId && result.classes.some((c) => c.classId === requestedClassId));
        const currentClassId = requestedMatched
            ? requestedClassId
            : (fallbackClassId || result.classes[0]?.classId || null);
        if (requestedMatched && requestedClassId !== fallbackClassId) {
            for (const cls of result.classes) {
                cls.isCurrent = cls.classId === currentClassId;
            }
        }
        res.json({
            success: true,
            currentClassId,
            requestedClassRevoked: Boolean(requestedClassId && !requestedMatched),
            classes: result.classes,
            schoolViewer: result.schoolViewer
        });
    });

    app.get('/api/teacher/collaborators', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        const store = getRequestDataStore(req);
        const targetDb = store.db;
        const classId = store.ensureClassId();
        const detail = listClassCollaborators(targetDb, classId);
        if (!detail) {
            return res.status(404).json({ error: '班级不存在', code: 'CLASS_NOT_FOUND' });
        }
        return res.json({
            success: true,
            ...detail,
            myTeacherId: Number(req.user.id),
            myRole: req.classContext?.role || 'owner',
            myPermissions: req.classContext?.permissions || {}
        });
    });

    app.get('/api/teacher/collaborators/candidates', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const q = typeof req.query?.q === 'string' ? req.query.q : '';
        const candidates = searchCollaboratorCandidates(store.db, classId, q);
        res.json({
            success: true,
            candidates
        });
    });

    app.post('/api/teacher/collaborators', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const nowMs = getRequestNow(req).getTime();
        const result = inviteOrUpdateCollaborator({
            db: store.db,
            classId,
            operatorUser: req.user,
            teacherId: req.body?.teacherId,
            username: req.body?.username,
            permissions: req.body?.permissions,
            nowMs
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }
        return res.status(result.created ? 201 : 200).json({
            success: true,
            created: result.created,
            collaborator: result.collaborator
        });
    });

    app.put('/api/teacher/collaborators/:teacherId', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const nowMs = getRequestNow(req).getTime();
        const result = updateCollaboratorPermissions({
            db: store.db,
            classId,
            operatorUser: req.user,
            targetTeacherId: req.params.teacherId,
            permissions: req.body?.permissions,
            nowMs
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }
        return res.json({
            success: true,
            collaborator: result.collaborator
        });
    });

    app.delete('/api/teacher/collaborators/:teacherId', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const nowMs = getRequestNow(req).getTime();
        const result = removeCollaborator({
            db: store.db,
            classId,
            operatorUser: req.user,
            classRole: req.classContext?.role || 'owner',
            targetTeacherId: req.params.teacherId,
            nowMs
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }
        return res.json({
            success: true,
            removedTeacherId: result.removedTeacherId,
            selfRemoved: result.selfRemoved
        });
    });

    app.post('/api/teacher/class/transfer-owner', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const nowMs = getRequestNow(req).getTime();
        const result = transferClassOwner({
            db: store.db,
            classId,
            operatorUser: req.user,
            targetTeacherId: req.body?.targetTeacherId,
            targetUsername: req.body?.targetUsername,
            currentPassword: req.body?.currentPassword,
            keepAsCollaborator: req.body?.keepAsCollaborator === true,
            collaboratorPermissions: req.body?.collaboratorPermissions,
            nowMs,
            sseHub,
            testSessionId: req.testSession?.id || null
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }
        return res.json({
            success: true,
            classId: result.classId,
            title: result.title,
            catalogCode: result.catalogCode,
            newOwner: result.newOwner,
            previousOwner: result.previousOwner,
            updatedAt: result.updatedAt
        });
    });

    app.post('/api/teacher/class/promote', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const nowMs = getRequestNow(req).getTime();
        const result = promoteClassGrade({
            db: store.db,
            classId,
            operatorUser: req.user,
            nextGradeLabel: req.body?.nextGradeLabel,
            nextTitle: req.body?.nextTitle,
            nextCatalogCode: req.body?.nextCatalogCode,
            termLabel: req.body?.termLabel,
            nowMs,
            sseHub,
            testSessionId: req.testSession?.id || null
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }
        return res.json({
            success: true,
            classId: result.classId,
            title: result.title,
            gradeLabel: result.gradeLabel,
            catalogCode: result.catalogCode,
            gradeHistory: result.gradeHistory,
            updatedAt: result.updatedAt
        });
    });

    app.post('/api/teacher/students/:enrollmentId/transfer', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const nowMs = getRequestNow(req).getTime();
        const result = transferOrArchiveStudent({
            db: store.db,
            classId,
            enrollmentId: req.params.enrollmentId,
            operatorUser: req.user,
            mode: req.body?.mode,
            targetClassId: req.body?.targetClassId,
            reason: req.body?.reason,
            nowMs,
            sseHub,
            testSessionId: req.testSession?.id || null
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }
        return res.json({
            success: true,
            mode: result.mode,
            sourceClassId: result.sourceClassId,
            sourceEnrollmentId: result.sourceEnrollmentId,
            studentAccountId: result.studentAccountId,
            studentName: result.studentName,
            ...(result.targetClassId ? { targetClassId: result.targetClassId, targetEnrollmentId: result.targetEnrollmentId } : {}),
            updatedAt: result.updatedAt
        });
    });

    app.get('/api/teacher/students/archived', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'growthRead')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const students = listArchivedStudents(store.db, classId);
        res.json({
            success: true,
            classId,
            students
        });
    });

    // ==================== 模块二：管理员校级角色与校级只读看板 ====================

    app.get('/api/admin/staff-roles', authMiddleware, adminMiddleware, (req, res) => {
        const staffRoles = listSchoolStaffRoles(db);
        res.json({
            success: true,
            staffRoles
        });
    });

    app.put('/api/admin/staff-roles/:teacherId', authMiddleware, adminMiddleware, (req, res) => {
        const result = upsertSchoolStaffRole(db, {
            teacherId: req.params.teacherId,
            role: req.body?.role,
            scope: req.body?.scope
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }
        return res.json({
            success: true,
            staffRole: result.staffRole
        });
    });

    app.delete('/api/admin/staff-roles/:teacherId/:role', authMiddleware, adminMiddleware, (req, res) => {
        const result = deleteSchoolStaffRole(db, {
            teacherId: req.params.teacherId,
            role: req.params.role
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }
        return res.json({
            success: true,
            deleted: result.deleted
        });
    });

    app.get('/api/school/dashboard', deviceFirewallForStudentPrivacy, authMiddleware, userMiddleware, ignoreRequestedClassIdMiddleware, resolveTestSessionMiddleware, (req, res) => {
        const store = getRequestDataStore(req);
        const nowMs = getRequestNow(req).getTime();
        const result = buildSchoolDashboard(store.db, {
            teacherId: req.user.id,
            startDate: req.query?.startDate,
            endDate: req.query?.endDate,
            grade: req.query?.grade,
            nowMs
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }
        return res.json({
            success: true,
            ...result
        });
    });

    app.get('/api/school/dashboard/classes/:classId', deviceFirewallForStudentPrivacy, authMiddleware, userMiddleware, ignoreRequestedClassIdMiddleware, resolveTestSessionMiddleware, (req, res) => {
        const store = getRequestDataStore(req);
        const nowMs = getRequestNow(req).getTime();
        const result = buildSchoolClassDetail(store.db, {
            teacherId: req.user.id,
            classId: req.params.classId,
            startDate: req.query?.startDate,
            endDate: req.query?.endDate,
            nowMs
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }
        return res.json({
            success: true,
            ...result
        });
    });

    // ==================== 模块三：综评五维口径与学生成长档案 ====================

    app.get('/api/admin/taxonomy', authMiddleware, adminMiddleware, (req, res) => {
        const config = getSchoolTaxonomyConfig(db);
        res.json({
            success: true,
            ...config
        });
    });

    app.put('/api/admin/taxonomy', authMiddleware, adminMiddleware, (req, res) => {
        const result = saveSchoolTaxonomyConfig(db, req.body);
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }
        return res.json({
            success: true,
            ...result
        });
    });

    app.get('/api/teacher/taxonomy', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const config = getClassTaxonomyConfig(store.db, classId);
        res.json({
            success: true,
            ...config
        });
    });

    app.put('/api/teacher/taxonomy', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const nowMs = getRequestNow(req).getTime();
        const result = saveClassTaxonomyConfig(store.db, classId, req.body, nowMs);
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }
        sseHub?.broadcastStateUpdate?.(classId, 'config', { reason: 'taxonomy_updated' }, req.testSession?.id || null);
        return res.json({
            success: true,
            ...result
        });
    });

    app.get('/api/teacher/growth-archive/summary', deviceFirewallForStudentPrivacy, authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'growthRead')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const nowMs = getRequestNow(req).getTime();
        const includeArchived = req.query?.includeArchived === '1' || req.query?.includeArchived === 'true';
        const includeCrossClass = req.query?.includeCrossClass === '1' || req.query?.includeCrossClass === 'true';
        const result = buildClassGrowthSummary(store.db, {
            classId,
            startDate: req.query?.startDate,
            endDate: req.query?.endDate,
            includeArchived,
            includeCrossClass,
            nowMs
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }
        return res.json({
            success: true,
            ...result
        });
    });

    app.get('/api/teacher/growth-archive/students/:enrollmentId', deviceFirewallForStudentPrivacy, authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'growthRead')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const nowMs = getRequestNow(req).getTime();
        const includeCrossClass = !(req.query?.includeCrossClass === '0' || req.query?.includeCrossClass === 'false');
        const result = buildStudentGrowthArchive(store.db, {
            currentClassId: classId,
            enrollmentId: req.params.enrollmentId,
            startDate: req.query?.startDate,
            endDate: req.query?.endDate,
            includeCrossClass,
            nowMs
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }
        return res.json({
            success: true,
            archive: result
        });
    });

    app.get('/api/teacher/growth-archive/students/:enrollmentId/export', deviceFirewallForStudentPrivacy, authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'growthRead')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const nowMs = getRequestNow(req).getTime();
        const includeCrossClass = !(req.query?.includeCrossClass === '0' || req.query?.includeCrossClass === 'false');
        const format = String(req.query?.format || 'html').trim().toLowerCase();
        const result = buildStudentGrowthArchive(store.db, {
            currentClassId: classId,
            enrollmentId: req.params.enrollmentId,
            startDate: req.query?.startDate,
            endDate: req.query?.endDate,
            includeCrossClass,
            nowMs
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }

        if (format === 'json') {
            return res.json({
                success: true,
                archive: result
            });
        }

        const deployment = getDeploymentSettings(store.db);
        const html = renderGrowthArchiveHtmlReport(result, {
            schoolName: deployment.schoolName || ''
        });
        const encodedName = encodeURIComponent(`${result.student?.name || 'student'}-growth-archive.html`);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="growth-archive.html"; filename*=UTF-8''${encodedName}`);
        return res.send(html);
    });

    if (resolveOptionalSandboxForTerminal && studentAuthMiddleware && requirePinChangedMiddleware) {
        app.get(
            '/api/student/growth-archive',
            deviceFirewallForStudentPrivacy,
            resolveOptionalSandboxForTerminal,
            studentAuthMiddleware,
            requirePinChangedMiddleware,
            (req, res) => {
                const targetDb = getTargetDb(req);
                const nowMs = getRequestNowMs(req);
                const includeCrossClass = !(req.query?.includeCrossClass === '0' || req.query?.includeCrossClass === 'false');
                const result = buildStudentGrowthArchive(targetDb, {
                    studentAccountId: req.student.accountId,
                    currentClassId: req.studentClass.id,
                    enrollmentId: req.student.enrollmentId,
                    startDate: req.query?.startDate,
                    endDate: req.query?.endDate,
                    includeCrossClass,
                    nowMs
                });
                if (!result.ok) {
                    return res.status(result.status || 400).json({
                        error: result.error,
                        ...(result.code ? { code: result.code } : {})
                    });
                }
                return res.json({
                    success: true,
                    archive: result
                });
            }
        );
    }
};

module.exports = {
    registerStage2Routes
};
