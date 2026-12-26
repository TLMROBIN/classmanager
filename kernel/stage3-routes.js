const {
    kioskPrivacyBlockHandler,
    deviceFirewallForStudentPrivacy
} = require('./terminal-auth');
const { requireClassPermission } = require('./stage2-collab');
const { buildClassGrowthSummary } = require('./stage2-growth');
const {
    listCustomRegisters,
    saveCustomRegisters,
    listOfficerCustomRegisters,
    recordCustomRegisterEntries,
    getCustomRegisterStats
} = require('./stage3-custom-register');
const {
    listClassRules,
    saveClassRules,
    listRuleExecutionLogs,
    exportClassCmRulePackage,
    importClassCmRulePackage,
    runScheduledRules
} = require('./stage3-rules-engine');
const {
    KERNEL_VERSION,
    validateAnyCustomizationPackage,
    checkClassPluginsCompatibility,
    listClassPlugins,
    toggleClassPlugin,
    buildClassDevContext,
    buildDynamicAiGuideMarkdown,
    listPluginSandboxDrafts,
    savePluginSandboxDraft,
    discardPluginSandboxDraft,
    promotePluginSandboxDraft
} = require('./stage3-plugin-engine');
const {
    listAgentTokens,
    createAgentToken,
    revokeAgentToken,
    listAgentAuditLogs,
    extractBearerToken,
    createAgentOrTeacherMiddleware,
    createPluginDevAuthMiddleware
} = require('./stage3-agent-tokens');

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * Reject any Agent or Plugin-Dev Bearer token on teacher-only routes (e.g. draft promotion, token management).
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

const extractEnrollmentIdsFromBody = (db, classId, body) => {
    if (Array.isArray(body?.enrollmentIds)) {
        return { ok: true, enrollmentIds: body.enrollmentIds };
    }
    if (Array.isArray(body?.targetEnrollmentIds)) {
        return { ok: true, enrollmentIds: body.targetEnrollmentIds };
    }
    if (typeof body?.enrollmentId === 'string' && body.enrollmentId.trim()) {
        return { ok: true, enrollmentIds: [body.enrollmentId.trim()] };
    }

    const studentName = typeof body?.studentName === 'string' ? body.studentName.trim() : '';
    const studentId = body?.studentId != null ? String(body.studentId).trim() : '';
    if (!studentName && !studentId) {
        return { ok: true, enrollmentIds: [] };
    }

    const rows = db.prepare(`
        SELECT ce.id, ce.student_account_id, ce.profile_json, sa.name
        FROM class_enrollments ce
        INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
        WHERE ce.class_id = ? AND ce.status = 'active'
    `).all(classId);

    const matches = rows.filter((row) => {
        if (studentId) {
            let legacyId = '';
            try {
                const profile = row.profile_json ? JSON.parse(row.profile_json) : null;
                const resolvedLegacyId = profile?.legacyId ?? profile?.legacyStudentId;
                if (resolvedLegacyId != null) {
                    legacyId = String(resolvedLegacyId);
                }
            } catch (_) {}
            if (row.id !== studentId && row.student_account_id !== studentId && legacyId !== studentId) {
                return false;
            }
        }
        if (studentName && String(row.name || '').trim() !== studentName) {
            return false;
        }
        return true;
    });

    if (matches.length === 0) {
        return { ok: false, status: 404, code: 'STUDENT_NOT_FOUND', error: '未找到匹配的在籍学生' };
    }
    if (matches.length > 1) {
        return { ok: false, status: 409, code: 'AMBIGUOUS_STUDENT', error: '学生姓名不唯一，请改用 enrollmentIds' };
    }
    return { ok: true, enrollmentIds: [matches[0].id] };
};

const registerStage3Routes = ({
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
    studentTerminalAuth = {}
}) => {
    // 物理终端数据防火墙前缀硬拦截
    app.use(['/api/kiosk/agent-tokens', '/api/kiosk/plugin-drafts', '/api/kiosk/ai-guide-pack'], kioskPrivacyBlockHandler);
    app.use(['/api/teacher/agent-tokens', '/api/teacher/plugin-drafts', '/api/teacher/ai-guide-pack', '/api/agent'], deviceFirewallForStudentPrivacy);

    const {
        resolveOptionalSandboxForTerminal,
        studentAuthMiddleware,
        requirePinChangedMiddleware,
        kioskDeviceMiddleware,
        requireKioskActorMiddleware,
        getTargetDb,
        getRequestNowMs
    } = studentTerminalAuth || {};

    const agentCustomRegisterAuth = createAgentOrTeacherMiddleware({
        db,
        testSandboxManager,
        authMiddleware,
        userMiddleware,
        resolveTestSessionMiddleware,
        getRequestNow,
        requiredScope: 'custom-register:write',
        createV2CompatStore,
        eventBus
    });

    const agentGrowthSummaryAuth = createAgentOrTeacherMiddleware({
        db,
        testSandboxManager,
        authMiddleware,
        userMiddleware,
        resolveTestSessionMiddleware,
        getRequestNow,
        requiredScope: 'growth:read',
        createV2CompatStore,
        eventBus
    });

    const pluginDevAuthMiddleware = createPluginDevAuthMiddleware({
        db,
        authMiddleware,
        userMiddleware,
        resolveTestSessionMiddleware,
        getRequestNow
    });

    const teacherAuthChain = [
        rejectAgentBearerMiddleware,
        authMiddleware,
        userMiddleware,
        resolveTestSessionMiddleware
    ];

    const qiwu = require('./qiwu');
    const packages = require('./qiwu-packages');
    const handleQiwu = student => (req, res) => {
        if (!student && !requireClassPermission(req, res, 'owner')) return;
        if (student && !req.student?.enrollmentId) return res.status(403).json({ error: '仅在籍学生可访问' });
        const store = student ? null : getRequestDataStore(req);
        const ctx = student
            ? { db: getTargetDb(req), classId: req.studentClass.id, me: req.student.enrollmentId, now: getRequestNowMs(req) }
            : { db: store.db, classId: store.ensureClassId(), teacher: String(req.user.id),
                now: getRequestNow(req).getTime(), maintenance: hasMaintenanceAccess(req) };
        const key = req.params.key;
        const save = req.method === 'POST';
        res.setHeader('Cache-Control', 'no-store');
        try {
            const run = ctx.db.transaction(() => {
                const active = packages.active(ctx.db,ctx.classId);
                if (!Object.hasOwn(active,key)) return null;
                ctx.pkg = active[key];
                const {pluginId,version,settings,name} = ctx.pkg;
                if (save && req.body?.release && req.body.release !== pluginId+'@'+version) {
                    throw Object.assign(new Error('插件版本已切换，请刷新后再操作'),{qiwuStatus:409});
                }
                if (save) qiwu.mutate(ctx, key, req.body || {});
                return { ...qiwu.snapshot(ctx, key), release:pluginId+'@'+version, settings, name };
            });
            const view = save ? run.immediate() : run();
            if (!view) return res.status(403).json({ error: '本班未启用此插件' });
            // Do not publish a point change until both the review and the ledger commit.
            if (ctx.pendingEvent) eventBus?.emit({ ...ctx.pendingEvent, classId: ctx.classId,
                timestamp: ctx.now, testSessionId: req.testSession?.id || null });
            if (save) sseHub?.broadcastStateUpdate?.(ctx.classId, 'plugin', { pluginId: 'official.qiwu-' + key }, req.testSession?.id || null);
            return res.json({ success: true, ...view });
        } catch (e) {
            if (!e.qiwuStatus) throw e;
            return res.status(e.qiwuStatus).json({ error: e.message });
        }
    };
    for (const method of ['get', 'post']) {
        app[method]('/api/teacher/qiwu/:key', deviceFirewallForStudentPrivacy, ...teacherAuthChain, handleQiwu(false));
        if (studentAuthMiddleware) app[method]('/api/student/qiwu/:key', resolveOptionalSandboxForTerminal,
            deviceFirewallForStudentPrivacy, studentAuthMiddleware, requirePinChangedMiddleware, handleQiwu(true));
    }

    // ==================== 1. 自定义登记 (official.custom-register) ====================

    app.get('/api/teacher/custom-registers', ...teacherAuthChain, (req, res) => {
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const registers = listCustomRegisters(store.db, classId);
        return res.json({
            success: true,
            registers,
            definitions: registers
        });
    });

    app.put('/api/teacher/custom-registers', ...teacherAuthChain, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const rawList = Array.isArray(req.body)
            ? req.body
            : (req.body?.registers ?? req.body?.definitions);
        const result = saveCustomRegisters(store.db, classId, rawList, getRequestNow(req).getTime());
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                code: result.code,
                errors: result.errors || []
            });
        }
        sseHub?.broadcastStateUpdate?.(classId, 'custom_register', { action: 'definitions_updated' }, req.testSession?.id || null);
        return res.json({
            success: true,
            registers: result.definitions,
            definitions: result.definitions,
            warnings: result.warnings || []
        });
    });

    app.post('/api/teacher/custom-registers/:key/record', ...teacherAuthChain, (req, res) => {
        if (!requireClassPermission(req, res, 'pointsWrite')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const targetRes = extractEnrollmentIdsFromBody(store.db, classId, req.body);
        if (!targetRes.ok) {
            return res.status(targetRes.status || 400).json({ error: targetRes.error, code: targetRes.code });
        }

        const result = recordCustomRegisterEntries({
            db: store.db,
            eventBus,
            sseHub,
            classId,
            key: req.params.key,
            enrollmentIds: targetRes.enrollmentIds,
            option: req.body?.option,
            note: req.body?.note,
            actor: {
                actorType: 'teacher',
                operatorId: String(req.user.id),
                operatorLabel: req.classContext?.operatorLabel || req.user.username || '班主任',
                terminalType: 'teacher',
                idempotencyKey: req.headers['idempotency-key'] || req.body?.idempotencyKey || null
            },
            nowMs: getRequestNow(req).getTime(),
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
            recordedCount: result.entries.length,
            count: result.entries.length,
            ...result
        });
    });

    app.get('/api/teacher/custom-registers/:key/stats', ...teacherAuthChain, (req, res) => {
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const result = getCustomRegisterStats(store.db, classId, req.params.key, getRequestNow(req).getTime());
        if (!result.ok) {
            return res.status(result.status || 404).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }
        return res.json({
            success: true,
            ...result
        });
    });

    // ==================== 2. 班委跨端自动投射 & Agent 自定义登记 ====================

    if (resolveOptionalSandboxForTerminal && studentAuthMiddleware && requirePinChangedMiddleware) {
        app.get('/api/student/officer/custom-registers', resolveOptionalSandboxForTerminal, studentAuthMiddleware, requirePinChangedMiddleware, (req, res) => {
            if (req.studentClass?.terminalMode === 'kiosk_only') {
                return res.status(403).json({
                    error: '本班当前为仅一体机模式，已关闭学生平板班委自定义登记',
                    code: 'TERMINAL_MODE_DISABLED'
                });
            }
            const roles = Array.isArray(req.student?.roles) ? req.student.roles : [];
            if (roles.length === 0) {
                return res.status(403).json({
                    error: '当前账号未持有班委岗位',
                    code: 'OFFICER_ROLE_REQUIRED'
                });
            }
            const targetDb = getTargetDb(req);
            const registers = listOfficerCustomRegisters(
                targetDb,
                req.studentClass.id,
                roles.map((r) => r.name)
            );
            return res.json({
                success: true,
                registers,
                definitions: registers,
                roles
            });
        });

        app.post('/api/student/officer/custom-registers/:key/record', resolveOptionalSandboxForTerminal, studentAuthMiddleware, requirePinChangedMiddleware, (req, res) => {
            if (req.studentClass?.terminalMode === 'kiosk_only') {
                return res.status(403).json({
                    error: '本班当前为仅一体机模式，已关闭学生平板班委自定义登记',
                    code: 'TERMINAL_MODE_DISABLED'
                });
            }
            const roles = Array.isArray(req.student?.roles) ? req.student.roles : [];
            if (roles.length === 0) {
                return res.status(403).json({
                    error: '当前账号未持有班委岗位',
                    code: 'OFFICER_ROLE_REQUIRED'
                });
            }
            const targetDb = getTargetDb(req);
            const targetRes = extractEnrollmentIdsFromBody(targetDb, req.studentClass.id, req.body);
            if (!targetRes.ok) {
                return res.status(targetRes.status || 400).json({ error: targetRes.error, code: targetRes.code });
            }

            const result = recordCustomRegisterEntries({
                db: targetDb,
                eventBus,
                sseHub,
                classId: req.studentClass.id,
                key: req.params.key,
                enrollmentIds: targetRes.enrollmentIds,
                option: req.body?.option,
                note: req.body?.note,
                actor: {
                    actorType: 'student_officer',
                    officerEnrollmentId: req.student.enrollmentId,
                    officerRoleId: req.body?.roleId || null,
                    terminalType: 'student_tablet',
                    idempotencyKey: req.headers['idempotency-key'] || req.body?.idempotencyKey || null
                },
                nowMs: getRequestNowMs(req),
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
                recordedCount: result.entries.length,
                count: result.entries.length,
                ...result
            });
        });
    }

    if (resolveOptionalSandboxForTerminal && kioskDeviceMiddleware && requireKioskActorMiddleware) {
        const rejectTabletFirstKioskOfficer = (req, res, next) => {
            if (req.kioskClass?.terminalMode === 'tablet_first') {
                return res.status(403).json({
                    error: '本班当前为平板优先模式，已关闭一体机班委自定义登记',
                    code: 'TERMINAL_MODE_DISABLED'
                });
            }
            return next();
        };

        app.get('/api/kiosk/officer/custom-registers', resolveOptionalSandboxForTerminal, kioskDeviceMiddleware, rejectTabletFirstKioskOfficer, requireKioskActorMiddleware('officer'), (req, res) => {
            if (req.kioskClass?.terminalMode === 'tablet_first') {
                return res.status(403).json({
                    error: '本班当前为平板优先模式，已关闭一体机班委自定义登记',
                    code: 'TERMINAL_MODE_DISABLED'
                });
            }
            const targetDb = getTargetDb(req);
            const roles = Array.isArray(req.kioskActor?.roles) ? req.kioskActor.roles : [];
            const registers = listOfficerCustomRegisters(
                targetDb,
                req.kioskClass.id,
                roles.map((r) => r.name)
            );
            return res.json({
                success: true,
                registers,
                definitions: registers,
                roles
            });
        });

        app.post('/api/kiosk/officer/custom-registers/:key/record', resolveOptionalSandboxForTerminal, kioskDeviceMiddleware, rejectTabletFirstKioskOfficer, requireKioskActorMiddleware('officer'), (req, res) => {
            if (req.kioskClass?.terminalMode === 'tablet_first') {
                return res.status(403).json({
                    error: '本班当前为平板优先模式，已关闭一体机班委自定义登记',
                    code: 'TERMINAL_MODE_DISABLED'
                });
            }
            const targetDb = getTargetDb(req);
            const targetRes = extractEnrollmentIdsFromBody(targetDb, req.kioskClass.id, req.body);
            if (!targetRes.ok) {
                return res.status(targetRes.status || 400).json({ error: targetRes.error, code: targetRes.code });
            }

            const result = recordCustomRegisterEntries({
                db: targetDb,
                eventBus,
                sseHub,
                classId: req.kioskClass.id,
                key: req.params.key,
                enrollmentIds: targetRes.enrollmentIds,
                option: req.body?.option,
                note: req.body?.note,
                actor: {
                    actorType: 'student_officer',
                    officerEnrollmentId: req.kioskActor.enrollmentId,
                    officerRoleId: req.body?.roleId || null,
                    terminalType: 'kiosk',
                    idempotencyKey: req.headers['idempotency-key'] || req.body?.idempotencyKey || null
                },
                nowMs: getRequestNowMs(req),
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
                recordedCount: result.entries.length,
                count: result.entries.length,
                ...result
            });
        });
    }

    app.post('/api/agent/custom-registers/:key/record', deviceFirewallForStudentPrivacy, agentCustomRegisterAuth, (req, res) => {
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();

        const rawHeaderIdem = Array.isArray(req.headers['idempotency-key'])
            ? req.headers['idempotency-key'][0]
            : req.headers['idempotency-key'];
        const headerIdem = typeof rawHeaderIdem === 'string' ? rawHeaderIdem.trim() : '';
        const bodyIdem = typeof req.body?.idempotencyKey === 'string' ? req.body.idempotencyKey.trim() : '';
        if (headerIdem && bodyIdem && headerIdem !== bodyIdem) {
            return res.status(400).json({
                error: 'Idempotency-Key 请求头与请求体不一致',
                code: 'IDEMPOTENCY_KEY_MISMATCH'
            });
        }
        const idempotencyKey = (headerIdem || bodyIdem || '').slice(0, 128) || null;

        if (!req.agentToken) {
            if (!requireClassPermission(req, res, 'pointsWrite')) return;
            if (typeof hasMaintenanceAccess === 'function' && !hasMaintenanceAccess(req)) {
                return res.status(403).json({
                    error: '当前操作需要维护密码验证',
                    code: 'MAINTENANCE_AUTH_REQUIRED'
                });
            }
        } else {
            const cleanKey = String(req.params.key || '').trim();
            const defs = listCustomRegisters(store.db, classId);
            const def = defs.find((item) => item && item.key === cleanKey && item.enabled !== false);
            if (!def) {
                return res.status(404).json({
                    error: '未找到启用的自定义登记项',
                    code: 'CUSTOM_REGISTER_NOT_FOUND'
                });
            }
            const cleanOption = typeof req.body?.option === 'string' ? req.body.option.trim() : '';
            const ptCfg = isPlainObject(def.points?.[cleanOption]) ? def.points[cleanOption] : null;
            if (ptCfg) {
                const maxFieldAbs = Math.max(
                    Math.abs(Number(ptCfg.zizai) || 0),
                    Math.abs(Number(ptCfg.penalty) || 0),
                    Math.abs(Number(ptCfg.balance) || 0),
                    Math.abs(Number(ptCfg.delta) || 0)
                );
                if (maxFieldAbs > req.agentToken.maxDelta) {
                    return res.status(403).json({
                        error: `自定义登记项分值（${maxFieldAbs}）超出当前 Agent 令牌单次上限（±${req.agentToken.maxDelta}）`,
                        code: 'AGENT_MAX_DELTA_EXCEEDED',
                        maxDelta: req.agentToken.maxDelta
                    });
                }
            }
        }

        const targetRes = extractEnrollmentIdsFromBody(store.db, classId, req.body);
        if (!targetRes.ok) {
            return res.status(targetRes.status || 400).json({ error: targetRes.error, code: targetRes.code });
        }

        const actor = req.agentToken
            ? {
                actorType: 'agent',
                operatorId: String(req.agentToken.id),
                operatorLabel: req.agentToken.operatorLabel || `AI助手-${req.agentToken.name}`,
                terminalType: 'agent',
                idempotencyKey
            }
            : {
                actorType: 'agent',
                operatorId: `agent:${req.user.id}`,
                operatorLabel: 'Agent API',
                terminalType: 'agent',
                idempotencyKey
            };

        const result = recordCustomRegisterEntries({
            db: store.db,
            eventBus,
            sseHub,
            classId,
            key: req.params.key,
            enrollmentIds: targetRes.enrollmentIds,
            option: req.body?.option,
            note: req.body?.note,
            actor,
            nowMs: getRequestNow(req).getTime(),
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
            recordedCount: result.entries.length,
            count: result.entries.length,
            ...result
        });
    });

    // ==================== 3. 积分规则引擎 (official.rules) ====================

    app.get('/api/teacher/rules', ...teacherAuthChain, (req, res) => {
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        return res.json({
            success: true,
            rules: listClassRules(store.db, classId)
        });
    });

    app.put('/api/teacher/rules', ...teacherAuthChain, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const rawRules = Array.isArray(req.body) ? req.body : req.body?.rules;
        const result = saveClassRules(store.db, classId, rawRules, getRequestNow(req).getTime());
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                code: result.code,
                errors: result.errors || []
            });
        }
        return res.json({
            success: true,
            rules: result.rules,
            warnings: result.warnings || []
        });
    });

    app.post('/api/teacher/rules/import-cmrule', ...teacherAuthChain, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const pkg = isPlainObject(req.body?.cmrule)
            ? req.body.cmrule
            : (isPlainObject(req.body?.package) ? req.body.package : req.body);
        const result = importClassCmRulePackage(store.db, classId, pkg, getRequestNow(req).getTime(), {
            allowMarketDraft: Boolean(req.testSession)
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                code: result.code,
                errors: result.errors || []
            });
        }
        sseHub?.broadcastStateUpdate?.(classId, 'custom_register', { action: 'cmrule_imported' }, req.testSession?.id || null);
        return res.json({
            success: true,
            ...result
        });
    });

    app.get('/api/teacher/rules/export-cmrule', ...teacherAuthChain, (req, res) => {
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const pkg = exportClassCmRulePackage(store.db, classId);
        return res.json({
            success: true,
            cmrule: pkg,
            ...pkg
        });
    });

    app.post('/api/teacher/rules/run-scheduled', ...teacherAuthChain, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const result = runScheduledRules({
            db: store.db,
            eventBus,
            sseHub,
            classId,
            nowMs: getRequestNow(req).getTime(),
            dryRun: Boolean(req.body?.dryRun),
            testSessionId: req.testSession?.id || null
        });
        return res.json({
            success: true,
            ...result
        });
    });

    app.get('/api/teacher/rules/logs', ...teacherAuthChain, (req, res) => {
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const rawLogs = listRuleExecutionLogs(store.db, classId, req.query?.limit);
        const logs = rawLogs.map((log) => ({
            ...log,
            event: log.event || log.eventName || '',
            ts: log.ts || log.timestamp || 0
        }));
        return res.json({
            success: true,
            logs
        });
    });

    // ==================== 4. 插件引擎、兼容检查、动态 AI 引导包与沙盒草稿箱 ====================

    app.get('/api/teacher/plugins', ...teacherAuthChain, (req, res) => {
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const plugins = listClassPlugins(store.db, classId, KERNEL_VERSION);
        const active = packages.active(store.db,classId);
        for (const [key,pkg] of Object.entries(active)) {
            const item = plugins.find(p=>p.pluginId===pkg.pluginId);
            if (item) item.qiwuKey = key;
        }
        return res.json({
            success: true,
            kernelVersion: KERNEL_VERSION,
            plugins
        });
    });

    app.put('/api/teacher/plugins/:pluginId/toggle', ...teacherAuthChain, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const result = toggleClassPlugin(
            store.db,
            classId,
            req.params.pluginId,
            req.body?.enabled,
            getRequestNow(req).getTime(),
            KERNEL_VERSION
        );
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }
        sseHub?.broadcastStateUpdate?.(classId, 'plugin', { pluginId: req.params.pluginId }, req.testSession?.id || null);
        return res.json({
            success: true,
            plugin: result.plugin
        });
    });

    app.post('/api/teacher/plugins/check-compat', ...teacherAuthChain, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const summary = checkClassPluginsCompatibility(store.db, classId, KERNEL_VERSION);
        const plugins = listClassPlugins(store.db, classId, KERNEL_VERSION);
        return res.json({
            success: true,
            ...summary,
            plugins
        });
    });

    app.get('/api/teacher/ai-guide-pack', deviceFirewallForStudentPrivacy, ...teacherAuthChain, (req, res) => {
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const context = buildClassDevContext(store.db, classId, KERNEL_VERSION);
        const markdown = buildDynamicAiGuideMarkdown(store.db, classId, KERNEL_VERSION);
        return res.json({
            success: true,
            markdown,
            context: {
                ...context,
                events: context.availableEvents
            }
        });
    });

    app.get('/api/teacher/plugin-drafts', deviceFirewallForStudentPrivacy, ...teacherAuthChain, (req, res) => {
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const drafts = listPluginSandboxDrafts(store.db, classId);
        return res.json({
            success: true,
            drafts
        });
    });

    app.post('/api/teacher/plugin-drafts/:id/promote', deviceFirewallForStudentPrivacy, ...teacherAuthChain, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const result = promotePluginSandboxDraft(store.db, {
            classId,
            draftId: req.params.id,
            nowMs: getRequestNow(req).getTime(),
            importCmRuleFn: (db, id, pkg, now) => importClassCmRulePackage(db, id, pkg, now, {
                allowMarketDraft: Boolean(req.testSession)
            }),
            ownerTeacherId: req.user.id,
            ownerUsername: req.user.username,
            kernelVersion: KERNEL_VERSION
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {}),
                ...(result.errors ? { errors: result.errors } : {})
            });
        }
        sseHub?.broadcastStateUpdate?.(classId, 'plugin', { draftId: req.params.id, kind: result.kind }, req.testSession?.id || null);
        return res.json({
            success: true,
            ...result
        });
    });

    app.delete('/api/teacher/plugin-drafts/:id', deviceFirewallForStudentPrivacy, ...teacherAuthChain, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const result = discardPluginSandboxDraft(store.db, classId, req.params.id);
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

    app.get('/api/agent/plugins/dev-context', pluginDevAuthMiddleware, (req, res) => {
        const targetDb = req.dataStore?.db || db;
        const classId = req.pluginDevAuth.classId;
        const context = buildClassDevContext(targetDb, classId, KERNEL_VERSION);
        return res.json({
            success: true,
            context,
            ...context
        });
    });

    app.post('/api/agent/plugins/validate', pluginDevAuthMiddleware, (req, res) => {
        const pkg = isPlainObject(req.body?.package)
            ? req.body.package
            : (isPlainObject(req.body?.pkg) ? req.body.pkg : req.body);
        const result = validateAnyCustomizationPackage(pkg, { kernelVersion: KERNEL_VERSION });
        return res.json({
            success: true,
            ...result
        });
    });

    app.post('/api/agent/plugins/push-sandbox', pluginDevAuthMiddleware, (req, res) => {
        const targetDb = req.dataStore?.db || db;
        const classId = req.pluginDevAuth.classId;
        const pkg = isPlainObject(req.body?.package)
            ? req.body.package
            : (isPlainObject(req.body?.pkg) ? req.body.pkg : req.body);
        const validation = validateAnyCustomizationPackage(pkg, { kernelVersion: KERNEL_VERSION });
        const source = req.pluginDevAuth.mode === 'dev_token' ? 'agent_push' : 'manual_paste';
        const saved = savePluginSandboxDraft(targetDb, {
            classId,
            pkg,
            validation,
            source,
            createdByLabel: req.pluginDevAuth.label,
            nowMs: getRequestNow(req).getTime()
        });
        if (!saved.ok) {
            return res.status(saved.status || 400).json({
                error: saved.error,
                code: saved.code,
                errors: saved.errors || []
            });
        }
        return res.status(201).json({
            success: true,
            draft: saved.draft,
            validation
        });
    });

    // ==================== 5. Agent 受限令牌管理、审计与成长摘要 ====================

    app.get('/api/teacher/agent-tokens', deviceFirewallForStudentPrivacy, ...teacherAuthChain, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const tokens = listAgentTokens(store.db, classId, getRequestNow(req).getTime());
        return res.json({
            success: true,
            tokens
        });
    });

    app.post('/api/teacher/agent-tokens', deviceFirewallForStudentPrivacy, ...teacherAuthChain, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const result = createAgentToken(store.db, {
            classId,
            ownerTeacherId: req.user.id,
            name: req.body?.name,
            tokenType: req.body?.tokenType || 'operator',
            scopes: req.body?.scopes,
            maxDelta: req.body?.maxDelta,
            ttlHours: req.body?.ttlHours ?? req.body?.expiresInHours ?? null,
            nowMs: getRequestNow(req).getTime()
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {}),
                ...(result.allowedScopes ? { allowedScopes: result.allowedScopes } : {})
            });
        }
        return res.status(201).json({
            success: true,
            token: result.token,
            tokenInfo: result.tokenInfo,
            tokenRecord: result.tokenInfo,
            expiresAtMs: result.tokenInfo.expiresAtMs
        });
    });

    app.delete('/api/teacher/agent-tokens/:id', deviceFirewallForStudentPrivacy, ...teacherAuthChain, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const result = revokeAgentToken(store.db, {
            classId,
            tokenId: req.params.id,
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
            ...result
        });
    });

    app.get('/api/teacher/agent-tokens/audit', deviceFirewallForStudentPrivacy, ...teacherAuthChain, (req, res) => {
        if (!requireClassPermission(req, res, 'pointsWrite')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const entries = listAgentAuditLogs(store.db, classId, req.query?.limit);
        return res.json({
            success: true,
            entries,
            logs: entries
        });
    });

    app.get('/api/agent/growth-archive/summary', deviceFirewallForStudentPrivacy, agentGrowthSummaryAuth, (req, res) => {
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        if (!req.agentToken && !requireClassPermission(req, res, 'growthRead')) return;
        const result = buildClassGrowthSummary(store.db, {
            classId,
            startDate: req.query?.startDate,
            endDate: req.query?.endDate,
            includeArchived: req.query?.includeArchived === '1' || req.query?.includeArchived === 'true',
            includeCrossClass: req.query?.includeCrossClass === '1' || req.query?.includeCrossClass === 'true',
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
            ...result
        });
    });
};

module.exports = {
    registerStage3Routes
};
