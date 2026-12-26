const {
    kioskPrivacyBlockHandler,
    deviceFirewallForStudentPrivacy,
    getKioskActorTokenFromRequest,
    hashToken
} = require('./terminal-auth');
const { requireClassPermission } = require('./stage2-collab');
const { KERNEL_VERSION } = require('./stage3-plugin-engine');
const { extractBearerToken } = require('./stage3-agent-tokens');
const {
    listMarketPlugins,
    installMarketPlugin,
    upgradeInstalledPlugin,
    publishPluginToSchoolMarket,
    importOfflinePluginPackage,
    exportPluginOfflinePackage,
    updateMarketPluginGovernance,
    updateOfficialMarketUrl,
    submitPluginToMarket,
    listMarketSubmissions,
    reviewMarketSubmission
} = require('./stage4-market');
const {
    loadInstalledL3Plugin,
    listRunnableL3PluginsForTerminal,
    getClassPluginConfig,
    updateClassPluginConfig,
    executePluginViewData,
    executePluginAction
} = require('./stage4-plugin-runtime');
const {
    runPersonalQuickSetup,
    exportClassMigrationBundle,
    importClassMigrationBundle
} = require('./stage4-personal-migration');

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * Reject Agent or Plugin-Dev Bearer tokens on Stage 4 teacher web endpoints.
 */
const rejectAgentBearerMiddleware = (req, res, next) => {
    const parsed = extractBearerToken(req);
    if (parsed) {
        return res.status(403).json({
            error: 'Agent 令牌无权调用此教师端接口，关键操作必须由班主任在网页端亲自执行',
            code: 'AGENT_TOKEN_FORBIDDEN'
        });
    }
    return next();
};

const extractOfficerPermissionsFromRoles = (roles) => {
    const permSet = new Set();
    for (const role of Array.isArray(roles) ? roles : []) {
        const caps = isPlainObject(role?.capabilities) ? role.capabilities : {};
        if (Array.isArray(caps.officerPermissions)) {
            for (const item of caps.officerPermissions) {
                if (typeof item === 'string' && item.trim()) permSet.add(item.trim());
            }
        }
        if (Array.isArray(caps.pluginPermissions)) {
            for (const item of caps.pluginPermissions) {
                if (typeof item === 'string' && item.trim()) permSet.add(item.trim());
            }
        }
        if (caps.canRecordAttendance === true) {
            permSet.add('attendance');
            permSet.add('checkin');
        }
        if (caps.canAdjustPoints === true) {
            permSet.add('points');
        }
        if (caps.canModerateMessages === true) {
            permSet.add('messages');
        }
    }
    return [...permSet];
};

const sanitizeViewerForClient = (viewer) => ({
    terminalType: viewer.terminalType,
    actorType: viewer.actorType,
    clientType: viewer.clientType,
    isPublicView: Boolean(viewer.isPublicView),
    enrollmentId: viewer.enrollmentId || null,
    roleNames: Array.isArray(viewer.roleNames) ? viewer.roleNames : [],
    officerPermissions: Array.isArray(viewer.officerPermissions) ? viewer.officerPermissions : []
});

const serializePluginViewMeta = (plugin, configOverride) => ({
    pluginId: plugin.pluginId,
    version: plugin.version,
    name: plugin.name,
    description: plugin.description,
    category: plugin.category,
    permissions: plugin.permissions,
    emits: plugin.emits,
    subscribes: plugin.subscribes,
    slots: plugin.slots,
    configSchema: plugin.configSchema,
    config: configOverride !== undefined ? configOverride : plugin.config,
    manifest: plugin.manifest,
    uiCode: plugin.uiCode
});

const registerStage4Routes = ({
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
    studentTerminalAuth = {}
}) => {
    // 物理终端数据防火墙前置硬拦截
    app.use(
        ['/api/kiosk/market', '/api/kiosk/personal', '/api/kiosk/class/export-bundle', '/api/kiosk/class/import-bundle'],
        kioskPrivacyBlockHandler
    );
    app.use(
        [
            '/api/teacher/market',
            '/api/teacher/plugins',
            '/api/student/plugins',
            '/api/teacher/personal',
            '/api/teacher/class/export-bundle',
            '/api/teacher/class/import-bundle'
        ],
        deviceFirewallForStudentPrivacy
    );

    const {
        resolveOptionalSandboxForTerminal,
        studentAuthMiddleware,
        requirePinChangedMiddleware,
        kioskDeviceMiddleware,
        loadRolesForEnrollment,
        getTargetDb,
        getRequestNowMs
    } = studentTerminalAuth || {};

    const signingSecret = process.env.PLUGIN_SIGNING_SECRET
        || process.env.CLASSMANAGER_PLUGIN_SIGNING_SECRET
        || process.env.JWT_SECRET;

    const teacherAuthChain = [
        rejectAgentBearerMiddleware,
        authMiddleware,
        userMiddleware,
        resolveTestSessionMiddleware
    ];

    const resolveStudentViewer = (targetDb, req) => {
        const roles = typeof loadRolesForEnrollment === 'function'
            ? loadRolesForEnrollment(targetDb, req.studentClass.id, req.student.enrollmentId)
            : (Array.isArray(req.student?.roles) ? req.student.roles : []);
        const roleNames = roles.map((r) => r.name).filter(Boolean);
        const officerPermissions = extractOfficerPermissionsFromRoles(roles);
        const requestedRoleId = typeof req.body?.roleId === 'string' && req.body.roleId.trim()
            ? req.body.roleId.trim()
            : null;
        const matchedRole = requestedRoleId ? roles.find((r) => r.id === requestedRoleId) : null;
        const effectiveRoleId = matchedRole ? matchedRole.id : (roles[0]?.id || null);
        return {
            terminalType: 'student_tablet',
            actorType: roleNames.length > 0 ? 'student_officer' : 'student',
            clientType: 'student',
            isPublicView: false,
            enrollmentId: req.student.enrollmentId,
            roles,
            roleNames,
            officerPermissions,
            roleId: effectiveRoleId,
            officerRoleId: effectiveRoleId
        };
    };

    const resolveOptionalKioskViewer = (targetDb, req, nowMs) => {
        const baseViewer = {
            terminalType: 'kiosk',
            actorType: 'kiosk_anonymous',
            clientType: 'kiosk',
            isPublicView: true,
            enrollmentId: null,
            roles: [],
            roleNames: [],
            officerPermissions: [],
            roleId: null,
            officerRoleId: null
        };

        const rawActorToken = getKioskActorTokenFromRequest(req);
        if (!rawActorToken) return baseViewer;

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
                ce.status AS enrollment_status
            FROM kiosk_actor_sessions kas
            INNER JOIN class_enrollments ce ON ce.id = kas.enrollment_id
            WHERE kas.token_hash = ?
            LIMIT 1
        `).get(hashToken(rawActorToken));

        if (!row || row.revoked_at_ms != null) {
            return baseViewer;
        }
        if (row.kiosk_device_id !== req.kioskDevice?.id || row.class_id !== req.kioskClass?.id) {
            return baseViewer;
        }
        if (row.enrollment_status !== 'active') {
            targetDb.prepare('UPDATE kiosk_actor_sessions SET revoked_at_ms = ? WHERE id = ?').run(nowMs, row.id);
            return baseViewer;
        }

        const idleElapsed = nowMs - Number(row.last_seen_at_ms || 0);
        if (nowMs > Number(row.expires_at_ms || 0) || idleElapsed > Number(row.idle_timeout_ms || 0)) {
            targetDb.prepare('UPDATE kiosk_actor_sessions SET revoked_at_ms = ? WHERE id = ?').run(nowMs, row.id);
            return baseViewer;
        }

        if (row.actor_scope !== 'officer') {
            return baseViewer;
        }

        const roles = typeof loadRolesForEnrollment === 'function'
            ? loadRolesForEnrollment(targetDb, row.class_id, row.enrollment_id)
            : [];
        if (roles.length === 0) {
            return baseViewer;
        }

        targetDb.prepare('UPDATE kiosk_actor_sessions SET last_seen_at_ms = ? WHERE id = ?').run(nowMs, row.id);
        const roleNames = roles.map((r) => r.name).filter(Boolean);
        const officerPermissions = extractOfficerPermissionsFromRoles(roles);
        const requestedRoleId = typeof req.body?.roleId === 'string' && req.body.roleId.trim()
            ? req.body.roleId.trim()
            : null;
        const matchedRole = requestedRoleId ? roles.find((r) => r.id === requestedRoleId) : null;
        const effectiveRoleId = matchedRole ? matchedRole.id : (roles[0]?.id || null);

        return {
            terminalType: 'kiosk',
            actorType: 'student_officer',
            clientType: 'kiosk',
            isPublicView: true,
            enrollmentId: row.enrollment_id,
            roles,
            roleNames,
            officerPermissions,
            roleId: effectiveRoleId,
            officerRoleId: effectiveRoleId
        };
    };

    // ==================== 1. 三层插件市场（教师端） ====================

    require('./plugin-updates').register({
        app, db, teacherAuthChain, requireClassPermission, getRequestDataStore, getRequestNow, sseHub
    });

    app.get('/api/teacher/market', ...teacherAuthChain, (req, res) => {
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const result = listMarketPlugins(store.db, {
            classId,
            teacherId: req.user.id,
            channel: req.query?.channel || 'all',
            kernelVersion: KERNEL_VERSION,
            signingSecret
        });
        return res.json({
            success: true,
            ...result
        });
    });

    app.post('/api/teacher/market/install', ...teacherAuthChain, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const result = installMarketPlugin(store.db, {
            classId,
            teacherId: req.user.id,
            pluginId: req.body?.pluginId,
            version: req.body?.version ?? null,
            nowMs: getRequestNow(req).getTime(),
            kernelVersion: KERNEL_VERSION
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }
        sseHub?.broadcastStateUpdate?.(classId, 'plugin', { pluginId: result.pluginId, action: 'install' }, req.testSession?.id || null);
        return res.json({
            success: true,
            ...result
        });
    });

    app.post('/api/teacher/market/upgrade', ...teacherAuthChain, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const result = upgradeInstalledPlugin(store.db, {
            classId,
            teacherId: req.user.id,
            pluginId: req.body?.pluginId,
            targetVersion: req.body?.targetVersion ?? req.body?.version ?? null,
            nowMs: getRequestNow(req).getTime(),
            kernelVersion: KERNEL_VERSION
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }
        sseHub?.broadcastStateUpdate?.(classId, 'plugin', { pluginId: result.pluginId, action: 'upgrade' }, req.testSession?.id || null);
        return res.json({
            success: true,
            ...result
        });
    });

    app.post('/api/teacher/market/publish-school', ...teacherAuthChain, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const result = publishPluginToSchoolMarket(store.db, {
            classId,
            pluginId: req.body?.pluginId,
            version: req.body?.version ?? null,
            teacherUser: req.user,
            nowMs: getRequestNow(req).getTime(),
            kernelVersion: KERNEL_VERSION
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {}),
                ...(result.errors ? { errors: result.errors } : {})
            });
        }
        return res.json({
            success: true,
            ...result
        });
    });

    app.post('/api/teacher/market/import-offline', ...teacherAuthChain, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const pkg = isPlainObject(req.body?.pkg)
            ? req.body.pkg
            : (isPlainObject(req.body?.package) ? req.body.package : (isPlainObject(req.body) && req.body.pluginId ? req.body : null));

        const result = importOfflinePluginPackage(store.db, {
            classId,
            pkg,
            autoInstall: Boolean(req.body?.autoInstall),
            nowMs: getRequestNow(req).getTime(),
            kernelVersion: KERNEL_VERSION,
            operatorUser: req.user,
            signingSecret
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {}),
                ...(result.errors ? { errors: result.errors } : {}),
                ...(result.warnings ? { warnings: result.warnings } : {})
            });
        }
        if (result.installed) {
            sseHub?.broadcastStateUpdate?.(classId, 'plugin', { pluginId: result.pluginId, action: 'import_install' }, req.testSession?.id || null);
        }
        return res.json({
            success: true,
            ...result
        });
    });

    app.get('/api/teacher/market/export/:pluginId', ...teacherAuthChain, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const result = exportPluginOfflinePackage(store.db, {
            classId,
            teacherId: req.user.id,
            pluginId: req.params.pluginId,
            version: typeof req.query?.version === 'string' ? req.query.version : null
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }
        return res.json({
            success: true,
            filename: result.filename,
            package: result.package,
            pkg: result.package
        });
    });

    app.get('/api/teacher/market/submissions', ...teacherAuthChain, (req, res) => {
        const store = getRequestDataStore(req);
        const statusFilter = typeof req.query?.status === 'string' && req.query.status.trim()
            ? req.query.status.trim()
            : null;
        const result = listMarketSubmissions(store.db, {
            status: statusFilter,
            submitterTeacherId: req.user.id
        });
        return res.json({
            success: true,
            ...result
        });
    });

    app.post('/api/teacher/market/submissions', ...teacherAuthChain, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const pkg = isPlainObject(req.body?.pkg)
            ? req.body.pkg
            : (isPlainObject(req.body?.package) ? req.body.package : null);

        const result = submitPluginToMarket(store.db, {
            classId,
            pluginId: req.body?.pluginId || null,
            version: req.body?.version || null,
            targetChannel: req.body?.targetChannel || 'official_market',
            pkg,
            submitterUser: req.user,
            privateCopy: req.body?.privateCopy === true,
            note: req.body?.note || '',
            nowMs: getRequestNow(req).getTime(),
            kernelVersion: KERNEL_VERSION
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {}),
                ...(result.errors ? { errors: result.errors } : {})
            });
        }
        return res.status(201).json({
            success: true,
            ...result
        });
    });

    // ==================== 2. 管理员插件市场治理与投稿审核 ====================

    app.get('/api/admin/market', authMiddleware, adminMiddleware, (req, res) => {
        const result = listMarketPlugins(db, {
            channel: req.query?.channel || 'all',
            deploymentMode: req.query?.deploymentMode || null,
            kernelVersion: KERNEL_VERSION,
            signingSecret
        });
        const delegates = new Map(db.prepare(`SELECT p.plugin_id,u.username FROM plugin_projects p
            JOIN users u ON u.id=p.delegate_id WHERE p.plugin_id LIKE 'official.qiwu-%'`).all()
            .map(r=>[r.plugin_id,r.username]));
        for (const item of result.plugins) if (item.pluginId.startsWith('official.qiwu-')) {
            item.authorizedMaintainer = delegates.get(item.pluginId) || '';
        }
        return res.json({
            success: true,
            ...result
        });
    });

    app.put('/api/admin/market/:pluginId/qiwu-maintainer', authMiddleware, adminMiddleware, (req,res) => {
        const id=req.params.pluginId;
        if (!require('./qiwu-packages').root(id) || typeof req.body?.username!=='string') {
            return res.status(400).json({error:'请指定原版班务插件和维护教师'});
        }
        const name = req.body.username.trim();
        const user = name && db.prepare("SELECT id FROM users WHERE username=? AND role='user'").get(name);
        if (name && !user) return res.status(400).json({error:'未找到该教师登录名'});
        db.prepare(`INSERT INTO plugin_projects(plugin_id,root_id,owner_id,delegate_id,fork_policy)
            VALUES(?,?,0,?,'share') ON CONFLICT(plugin_id) DO UPDATE SET delegate_id=excluded.delegate_id`)
            .run(id,id,user?.id || null);
        return res.json({success:true});
    });

    app.put('/api/admin/market/:pluginId/governance', authMiddleware, adminMiddleware, (req, res) => {
        const result = updateMarketPluginGovernance(db, {
            pluginId: req.params.pluginId,
            version: req.body?.version ?? null,
            featured: req.body?.featured,
            maintenanceStatus: req.body?.maintenanceStatus,
            maintainerName: req.body?.maintainerName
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

    app.put('/api/admin/market/url', authMiddleware, adminMiddleware, (req, res) => {
        const result = updateOfficialMarketUrl(db, {
            officialMarketUrl: req.body?.officialMarketUrl ?? req.body?.url ?? ''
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

    app.get('/api/admin/market/submissions', authMiddleware, adminMiddleware, (req, res) => {
        const statusFilter = typeof req.query?.status === 'string' && req.query.status.trim()
            ? req.query.status.trim()
            : null;
        const result = listMarketSubmissions(db, { status: statusFilter });
        return res.json({
            success: true,
            ...result
        });
    });

    app.post('/api/admin/market/submissions/:id/review', authMiddleware, adminMiddleware, (req, res) => {
        const result = reviewMarketSubmission(db, {
            submissionId: req.params.id,
            decision: req.body?.decision,
            reviewNote: req.body?.reviewNote ?? req.body?.note ?? '',
            adminUser: req.user,
            signingSecret,
            nowMs: getRequestNow(req).getTime(),
            kernelVersion: KERNEL_VERSION
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {}),
                ...(result.errors ? { errors: result.errors } : {})
            });
        }
        return res.json({
            success: true,
            ...result
        });
    });

    // ==================== 3. L3 插件受控运行路由（教师 / 学生平板 / 一体机） ====================

    app.get('/api/teacher/plugins/l3/runnable', ...teacherAuthChain, (req, res) => {
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const plugins = listRunnableL3PluginsForTerminal(store.db, {
            classId,
            terminalType: 'teacher',
            actorType: 'teacher',
            kernelVersion: KERNEL_VERSION
        });
        return res.json({
            success: true,
            plugins
        });
    });

    app.get('/api/teacher/plugins/:pluginId/config', ...teacherAuthChain, (req, res) => {
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const result = getClassPluginConfig(store.db, classId, req.params.pluginId);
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

    app.put('/api/teacher/plugins/:pluginId/config', ...teacherAuthChain, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const configPatch = isPlainObject(req.body?.config) ? req.body.config : req.body;
        const result = updateClassPluginConfig(
            store.db,
            classId,
            req.params.pluginId,
            configPatch,
            getRequestNow(req).getTime()
        );
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }
        sseHub?.broadcastStateUpdate?.(classId, 'plugin', { pluginId: req.params.pluginId, action: 'config' }, req.testSession?.id || null);
        return res.json({
            success: true,
            ...result
        });
    });

    app.get('/api/teacher/plugins/:pluginId/view', ...teacherAuthChain, (req, res) => {
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const viewer = {
            terminalType: 'teacher',
            actorType: 'teacher',
            clientType: 'teacher',
            isPublicView: false,
            teacherId: req.user.id,
            operatorLabel: req.classContext?.operatorLabel || req.user.username || '班主任'
        };
        const result = executePluginViewData({
            db: store.db,
            classId,
            pluginId: req.params.pluginId,
            viewer,
            nowMs: getRequestNow(req).getTime(),
            eventBus,
            sseHub,
            testSessionId: req.testSession?.id || null,
            kernelVersion: KERNEL_VERSION
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }
        const loaded = loadInstalledL3Plugin(store.db, classId, req.params.pluginId, KERNEL_VERSION);
        const meta = loaded.ok ? serializePluginViewMeta(loaded.plugin, result.config) : null;
        return res.json({
            success: true,
            ...result,
            viewer: sanitizeViewerForClient(viewer),
            ...(meta ? { plugin: meta, manifest: meta.manifest, uiCode: meta.uiCode } : {})
        });
    });

    app.post('/api/teacher/plugins/:pluginId/actions/:actionName', ...teacherAuthChain, (req, res) => {
        if (!requireClassPermission(req, res, 'pointsWrite')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const payload = req.body && Object.prototype.hasOwnProperty.call(req.body, 'payload')
            ? req.body.payload
            : (req.body ?? {});
        const result = executePluginAction({
            db: store.db,
            eventBus,
            sseHub,
            classId,
            pluginId: req.params.pluginId,
            actionName: req.params.actionName,
            payload,
            viewer: {
                terminalType: 'teacher',
                actorType: 'teacher',
                clientType: 'teacher',
                isPublicView: false,
                teacherId: req.user.id,
                operatorLabel: req.classContext?.operatorLabel || req.user.username || '班主任'
            },
            nowMs: getRequestNow(req).getTime(),
            testSessionId: req.testSession?.id || null,
            kernelVersion: KERNEL_VERSION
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

    if (resolveOptionalSandboxForTerminal && studentAuthMiddleware && requirePinChangedMiddleware) {
        app.get('/api/student/plugins/l3/runnable', resolveOptionalSandboxForTerminal, studentAuthMiddleware, requirePinChangedMiddleware, (req, res) => {
            const targetDb = getTargetDb(req);
            const viewer = resolveStudentViewer(targetDb, req);
            const plugins = listRunnableL3PluginsForTerminal(targetDb, {
                classId: req.studentClass.id,
                terminalType: viewer.terminalType,
                actorType: viewer.actorType,
                roleNames: viewer.roleNames,
                officerPermissions: viewer.officerPermissions,
                enrollmentId: viewer.enrollmentId,
                kernelVersion: KERNEL_VERSION
            });
            return res.json({
                success: true,
                viewer: sanitizeViewerForClient(viewer),
                plugins
            });
        });

        app.get('/api/student/plugins/:pluginId/view', resolveOptionalSandboxForTerminal, studentAuthMiddleware, requirePinChangedMiddleware, (req, res) => {
            const targetDb = getTargetDb(req);
            const viewer = resolveStudentViewer(targetDb, req);
            const result = executePluginViewData({
                db: targetDb,
                classId: req.studentClass.id,
                pluginId: req.params.pluginId,
                viewer,
                nowMs: getRequestNowMs(req),
                eventBus,
                sseHub,
                testSessionId: req.testSession?.id || null,
                kernelVersion: KERNEL_VERSION
            });
            if (!result.ok) {
                return res.status(result.status || 400).json({
                    error: result.error,
                    ...(result.code ? { code: result.code } : {})
                });
            }
            const loaded = loadInstalledL3Plugin(targetDb, req.studentClass.id, req.params.pluginId, KERNEL_VERSION);
            const meta = loaded.ok ? serializePluginViewMeta(loaded.plugin, result.config) : null;
            return res.json({
                success: true,
                ...result,
                viewer: sanitizeViewerForClient(viewer),
                ...(meta ? { plugin: meta, manifest: meta.manifest, uiCode: meta.uiCode } : {})
            });
        });

        app.post('/api/student/plugins/:pluginId/actions/:actionName', resolveOptionalSandboxForTerminal, studentAuthMiddleware, requirePinChangedMiddleware, (req, res) => {
            const targetDb = getTargetDb(req);
            const viewer = resolveStudentViewer(targetDb, req);
            const payload = req.body && Object.prototype.hasOwnProperty.call(req.body, 'payload')
                ? req.body.payload
                : (req.body ?? {});
            const result = executePluginAction({
                db: targetDb,
                eventBus,
                sseHub,
                classId: req.studentClass.id,
                pluginId: req.params.pluginId,
                actionName: req.params.actionName,
                payload,
                viewer,
                nowMs: getRequestNowMs(req),
                testSessionId: req.testSession?.id || null,
                kernelVersion: KERNEL_VERSION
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
    }

    if (resolveOptionalSandboxForTerminal && kioskDeviceMiddleware) {
        app.get('/api/kiosk/plugins/l3/runnable', resolveOptionalSandboxForTerminal, kioskDeviceMiddleware, (req, res) => {
            const targetDb = getTargetDb(req);
            const nowMs = getRequestNowMs(req);
            const viewer = resolveOptionalKioskViewer(targetDb, req, nowMs);
            const plugins = listRunnableL3PluginsForTerminal(targetDb, {
                classId: req.kioskClass.id,
                terminalType: 'kiosk',
                actorType: viewer.actorType,
                roleNames: viewer.roleNames,
                officerPermissions: viewer.officerPermissions,
                enrollmentId: viewer.enrollmentId,
                kernelVersion: KERNEL_VERSION
            });
            return res.json({
                success: true,
                viewer: sanitizeViewerForClient(viewer),
                plugins
            });
        });

        app.get('/api/kiosk/plugins/:pluginId/view', resolveOptionalSandboxForTerminal, kioskDeviceMiddleware, (req, res) => {
            const targetDb = getTargetDb(req);
            const nowMs = getRequestNowMs(req);
            const viewer = resolveOptionalKioskViewer(targetDb, req, nowMs);
            const result = executePluginViewData({
                db: targetDb,
                classId: req.kioskClass.id,
                pluginId: req.params.pluginId,
                viewer,
                nowMs,
                eventBus,
                sseHub,
                testSessionId: req.testSession?.id || null,
                kernelVersion: KERNEL_VERSION
            });
            if (!result.ok) {
                return res.status(result.status || 400).json({
                    error: result.error,
                    ...(result.code ? { code: result.code } : {})
                });
            }
            const loaded = loadInstalledL3Plugin(targetDb, req.kioskClass.id, req.params.pluginId, KERNEL_VERSION);
            const meta = loaded.ok ? serializePluginViewMeta(loaded.plugin, result.config) : null;
            return res.json({
                success: true,
                ...result,
                viewer: sanitizeViewerForClient(viewer),
                ...(meta ? { plugin: meta, manifest: meta.manifest, uiCode: meta.uiCode } : {})
            });
        });

        app.post('/api/kiosk/plugins/:pluginId/actions/:actionName', resolveOptionalSandboxForTerminal, kioskDeviceMiddleware, (req, res) => {
            const targetDb = getTargetDb(req);
            const nowMs = getRequestNowMs(req);
            const viewer = resolveOptionalKioskViewer(targetDb, req, nowMs);
            const payload = req.body && Object.prototype.hasOwnProperty.call(req.body, 'payload')
                ? req.body.payload
                : (req.body ?? {});
            const result = executePluginAction({
                db: targetDb,
                eventBus,
                sseHub,
                classId: req.kioskClass.id,
                pluginId: req.params.pluginId,
                actionName: req.params.actionName,
                payload,
                viewer,
                nowMs,
                testSessionId: req.testSession?.id || null,
                kernelVersion: KERNEL_VERSION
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
    }

    // ==================== 4. 个人模式向导 & 班级无损迁移包 ====================

    app.post('/api/teacher/personal/quick-setup', ...teacherAuthChain, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const activeClassId = (typeof req.body?.classId === 'string' && req.body.classId.trim())
            ? req.body.classId.trim()
            : store.ensureClassId();

        const result = runPersonalQuickSetup(store.db, {
            userId: req.user.id,
            classId: activeClassId,
            title: req.body?.title,
            gradeLabel: req.body?.gradeLabel || '',
            terminalMode: req.body?.terminalMode || 'hybrid',
            allowKioskSelfService: Boolean(req.body?.allowKioskSelfService),
            enabledPlugins: req.body?.enabledPlugins ?? null,
            initialStudents: req.body?.initialStudents ?? [],
            nowMs: getRequestNow(req).getTime()
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }
        sseHub?.broadcastStateUpdate?.(result.classId, 'config', { action: 'personal_quick_setup' }, req.testSession?.id || null);
        return res.json({
            success: true,
            ...result,
            enabledPlugins: result.enabledPluginIds,
            class: {
                id: result.classId,
                title: result.title,
                gradeLabel: result.gradeLabel,
                terminalMode: result.terminalMode
            }
        });
    });

    app.get('/api/teacher/class/export-bundle', ...teacherAuthChain, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const includeExams = req.query?.includeExams === '1' || req.query?.includeExams === 'true';
        const result = exportClassMigrationBundle(store.db, {
            classId,
            includeExams,
            nowMs: getRequestNow(req).getTime()
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }
        return res.json({
            success: true,
            bundle: result.bundle
        });
    });

    app.post('/api/teacher/class/import-bundle', ...teacherAuthChain, (req, res) => {
        const store = getRequestDataStore(req);
        const rawMode = String(req.body?.mode || req.body?.mergeMode || 'create_new').trim();
        const explicitTargetClassId = typeof req.body?.targetClassId === 'string' && req.body.targetClassId.trim()
            ? req.body.targetClassId.trim()
            : null;

        let targetClassId = explicitTargetClassId;
        if (rawMode === 'replace_current') {
            if (!requireClassPermission(req, res, 'owner')) return;
            targetClassId = explicitTargetClassId || store.classId || null;
        } else if (rawMode === 'create_or_replace' && !explicitTargetClassId && store.classId && req.classContext?.role === 'owner') {
            const clsRow = store.db.prepare('SELECT id, catalog_code FROM classes WHERE id = ? LIMIT 1').get(store.classId);
            const enrCount = Number(store.db.prepare('SELECT COUNT(*) AS cnt FROM class_enrollments WHERE class_id = ?').get(store.classId)?.cnt) || 0;
            const ledgerCount = Number(store.db.prepare('SELECT COUNT(*) AS cnt FROM point_ledger WHERE class_id = ?').get(store.classId)?.cnt) || 0;
            if (clsRow && !clsRow.catalog_code && enrCount === 0 && ledgerCount === 0) {
                targetClassId = store.classId;
            }
        }

        let bundle = req.body?.bundle;
        if (isPlainObject(bundle) && !bundle.apiVersion && isPlainObject(bundle.bundle)) {
            bundle = bundle.bundle;
        }
        if (!bundle && isPlainObject(req.body) && req.body.apiVersion) {
            bundle = req.body;
        }

        const result = importClassMigrationBundle(store.db, {
            operatorUser: req.user,
            bundle,
            targetCatalogCode: req.body?.targetCatalogCode || '',
            mode: rawMode,
            targetClassId,
            nowMs: getRequestNow(req).getTime()
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }
        sseHub?.broadcastStateUpdate?.(result.classId, 'config', { action: 'import_bundle' }, req.testSession?.id || null);
        return res.json({
            success: true,
            ...result,
            importedStudentsCount: result.importedStudents,
            studentCount: result.importedStudents
        });
    });
};

module.exports = {
    registerStage4Routes
};
