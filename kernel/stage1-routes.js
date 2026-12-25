const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const qiwu = require('./qiwu');
const { getRequestBasePath, withBasePath, renderHtmlWithBasePath } = require('../utils/base-path');
const { hashPassword, verifyPassword } = require('../utils/password');
const { getDeploymentSettings } = require('./auth-adapter');
const { createV2CompatStore, readPluginStorageRow, upsertPluginStorageValue, updateDomainFlag } = require('./v2-store');
const {
    STANDARD_POINT_CATEGORIES,
    STANDARD_POINT_SCENES,
    STANDARD_ATTENDANCE_STATUSES
} = require('./taxonomy');
const {
    SSO_STATE_COOKIE_NAME,
    hashToken,
    isValidPinFormat,
    resolveTerminalCapabilities,
    computePinFingerprint,
    parseCookies,
    getStudentTokenFromRequest,
    getKioskActorTokenFromRequest,
    kioskPrivacyBlockHandler,
    deviceFirewallForStudentPrivacy,
    revokeSessionsForEnrollment,
    createTerminalAuthHelpers
} = require('./terminal-auth');
const {
    bumpClassMetaUpdatedAt,
    readClassConfigSafe,
    listClassRoles,
    upsertClassRole,
    deleteClassRole,
    setRoleMembers,
    getOfficerRolesWithQuota,
    submitOfficerPointAdjustment,
    listPendingLedger,
    approvePendingLedgerEntries,
    rejectPendingLedgerEntries,
    listRecentOfficerLedger,
    revertLedgerEntries,
    listPublicLedger
} = require('./ledger-service');
const {
    buildTreasureSnapshotForStudent,
    readStudentPetState,
    performPetAction
} = require('./student-actions');
const { requireClassPermission } = require('./stage2-collab');
const { buildKioskCustomRegisterCards } = require('./stage3-custom-register');

const VALID_TERMINAL_MODES = new Set(['kiosk_only', 'tablet_first', 'hybrid']);
const VALID_TABLET_SESSION_MODES = new Set(['personal', 'shared_5m']);
const DEFAULT_KIOSK_PLAYLIST = Object.freeze([
    { id: 'honor', title: '荣誉与成长榜', enabled: true, durationSec: 12 },
    { id: 'attendance', title: '今日出勤', enabled: true, durationSec: 10 },
    { id: 'feed', title: '班级动态', enabled: true, durationSec: 12 },
    { id: 'board', title: '公告与留言', enabled: true, durationSec: 12 }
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

const normalizePlaylist = (raw) => {
    const allowedIds = new Set(['honor', 'attendance', 'feed', 'board']);
    const list = Array.isArray(raw) ? raw : [];
    const seen = new Set();
    const cleaned = [];
    for (const item of list) {
        if (!item || !allowedIds.has(item.id) || seen.has(item.id)) continue;
        seen.add(item.id);
        const fallback = DEFAULT_KIOSK_PLAYLIST.find((d) => d.id === item.id);
        cleaned.push({
            id: item.id,
            title: String(item.title || fallback?.title || item.id).trim().slice(0, 24),
            enabled: item.enabled !== false,
            durationSec: Math.max(5, Math.min(60, Math.floor(Number(item.durationSec) || fallback?.durationSec || 12)))
        });
    }
    for (const fallback of DEFAULT_KIOSK_PLAYLIST) {
        if (!seen.has(fallback.id)) cleaned.push({ ...fallback });
    }
    return cleaned;
};

const readPluginValue = (db, classId, pluginId, storageKey, fallback) => {
    const row = readPluginStorageRow(db, classId, pluginId, storageKey);
    if (!row) return fallback;
    const parsed = parseJsonSafe(row.storage_value, fallback);
    return parsed == null ? fallback : parsed;
};

const getTodayQuote = (quotesList, nowDate) => {
    const safeQuotes = Array.isArray(quotesList) ? quotesList.filter(Boolean) : [];
    if (safeQuotes.length === 0) return '认真记录每一次成长。';
    const start = new Date(nowDate.getFullYear(), 0, 0);
    const dayOfYear = Math.floor((nowDate - start) / (24 * 60 * 60 * 1000));
    return String(safeQuotes[Math.abs(dayOfYear) % safeQuotes.length]);
};

const isMessageVisibleOnBoard = (msg) => {
    if (!msg || typeof msg !== 'object') return false;
    return msg.status !== 'pending' && msg.status !== 'rejected';
};

const getLocalDateStr = (nowMs) => {
    const d = new Date(nowMs);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

const getLocalTimeStr = (nowMs) => {
    const d = new Date(nowMs);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const resolveAttendanceItemsWithNames = (db, classId, rawItems) => {
    const list = Array.isArray(rawItems) ? rawItems : [];
    const lookupStmt = db.prepare(`
        SELECT sa.name
        FROM class_enrollments ce
        INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
        WHERE ce.id = ? AND ce.class_id = ? AND ce.status = 'active'
        LIMIT 1
    `);
    return list.map((item) => {
        if (!item || typeof item !== 'object') return null;
        let studentName = typeof item.studentName === 'string' ? item.studentName.trim() : '';
        if (!studentName && item.enrollmentId) {
            studentName = lookupStmt.get(String(item.enrollmentId), classId)?.name || '';
        }
        return {
            studentName,
            status: String(item.status || '').trim()
        };
    }).filter((entry) => entry && entry.studentName && ['ok', 'late', 'leave'].includes(entry.status));
};

const getClassExamListForStudent = (db, classId, enrollmentRow) => {
    const archives = db.prepare(`
        SELECT id, exam_key, title, exam_date, metadata_json, sort_order
        FROM exam_archives
        WHERE class_id = ?
        ORDER BY sort_order ASC, created_at DESC
    `).all(classId);

    const scoreStmt = db.prepare(`
        SELECT scores_json, legacy_rank_json
        FROM exam_scores
        WHERE exam_archive_id = ? AND class_id = ? AND enrollment_id = ?
        LIMIT 1
    `);

    const exams = [];
    for (const arch of archives) {
        const scoreRow = scoreStmt.get(arch.id, classId, enrollmentRow.id);
        if (!scoreRow) continue;
        const parsedScores = parseJsonSafe(scoreRow.scores_json, {});
        const parsedRank = parseJsonSafe(scoreRow.legacy_rank_json, null);
        const itemMeta = parseJsonSafe(arch.metadata_json, {}) || {};
        exams.push({
            id: itemMeta.legacyId ?? arch.exam_key,
            name: arch.title || itemMeta.rawTitle || arch.exam_key,
            examDate: arch.exam_date || itemMeta.rawExamDate || null,
            ts: Number(itemMeta.ts) || null,
            record: parsedScores && parsedScores.__absentRecord ? {} : (parsedScores || {}),
            rank: parsedRank || null
        });
    }
    return exams;
};

const registerStage1HtmlRoutes = ({ app, publicDir }) => {
    const sendNoStore = (fileName) => (req, res) => {
        const html = fs.readFileSync(path.join(publicDir, fileName), 'utf8');
        const rendered = renderHtmlWithBasePath(html, getRequestBasePath(req));
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.send(rendered);
    };
    app.get(['/kiosk', '/kiosk/'], sendNoStore('kiosk.html'));
    app.get(['/student', '/student/'], sendNoStore('student.html'));
    app.get(['/teacher', '/teacher/'], sendNoStore('index.html'));
};

const registerStage1Routes = ({
    app,
    db,
    eventBus,
    sseHub,
    testSandboxManager,
    authAdapter,
    authMiddleware,
    adminMiddleware,
    userMiddleware,
    resolveTestSessionMiddleware,
    getRequestDataStore,
    getRequestNow,
    shouldUseSecureAuthCookie,
    setAccessAuthCookie,
    clearAccessAuthCookie,
    sendAuthSuccess,
    generateToken,
    ensureClassForUser,
    getServerRuntimeInfo,
    attendanceHelpers
}) => {
    const authHelpers = createTerminalAuthHelpers({
        mainDb: db,
        testSandboxManager,
        shouldUseSecureAuthCookie,
        generateAccessToken: generateToken,
        ensureClassForUser,
        sseHub,
        ssoStateSecret: process.env.JWT_SECRET
    });

    const {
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
    } = authHelpers;

    // 物理终端数据防火墙：路由前缀级硬拦截（比通配符更早生效，覆盖子路径与全部 HTTP 方法）
    app.use(['/api/kiosk/exams', '/api/kiosk/whispers', '/api/kiosk/private-profile'], kioskPrivacyBlockHandler);
    app.use(['/api/student/exams', '/api/student/whispers', '/api/teacher/whispers'], deviceFirewallForStudentPrivacy);

    // ==================== A. 管理员部署/SSO/班级目录 & 校园统一认证 ====================

    app.get('/api/admin/deployment', authMiddleware, adminMiddleware, (req, res) => {
        const deployment = getDeploymentSettings(db);
        const sso = isPlainObject(deployment.settings?.sso) ? deployment.settings.sso : {};
        res.json({
            success: true,
            mode: deployment.mode,
            schoolName: deployment.schoolName || '',
            officialMarketUrl: deployment.officialMarketUrl || '',
            allowPublicRegistration: deployment.mode !== 'school' || deployment.settings?.allowPublicRegistration === true,
            sso: {
                enabled: sso.enabled === true,
                protocol: sso.protocol || 'signed_token',
                label: sso.label || '校园统一认证',
                authorizeUrl: sso.authorizeUrl || '',
                callbackUrl: sso.callbackUrl || '',
                issuer: sso.issuer || '',
                audience: sso.audience || '',
                autoProvisionTeachers: sso.autoProvisionTeachers === true,
                hasSharedSecret: Boolean(
                    (typeof sso.sharedSecret === 'string' && sso.sharedSecret.length >= 16)
                    || (typeof process.env.CLASSMANAGER_SSO_SECRET === 'string' && process.env.CLASSMANAGER_SSO_SECRET.length >= 16)
                )
            }
        });
    });

    app.put('/api/admin/deployment', authMiddleware, adminMiddleware, (req, res) => {
        const current = getDeploymentSettings(db);
        const nextMode = ['personal', 'school'].includes(String(req.body?.mode || '').trim())
            ? String(req.body.mode).trim()
            : current.mode;
        const schoolName = req.body?.schoolName !== undefined
            ? String(req.body.schoolName || '').trim().slice(0, 80) || null
            : current.schoolName;
        const incomingSso = isPlainObject(req.body?.sso) ? req.body.sso : {};
        const currentSso = isPlainObject(current.settings?.sso) ? current.settings.sso : {};

        let sharedSecret = currentSso.sharedSecret || '';
        if (incomingSso.clearSharedSecret === true) {
            sharedSecret = '';
        } else if (typeof incomingSso.sharedSecret === 'string' && incomingSso.sharedSecret.trim()) {
            const trimmed = incomingSso.sharedSecret.trim();
            if (trimmed.length < 16) {
                return res.status(400).json({ error: '统一认证共享密钥长度至少 16 位' });
            }
            sharedSecret = trimmed;
        }

        const validateHttpUrlField = (value, label) => {
            const raw = String(value || '').trim();
            if (!raw) return { ok: true, value: '' };
            if (raw.length > 500) {
                return { ok: false, error: `${label} 必须为合法的 http/https URL（500 字符以内）` };
            }
            try {
                const parsed = new URL(raw);
                if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
                    return { ok: false, error: `${label} 必须为合法的 http/https URL` };
                }
                return { ok: true, value: raw };
            } catch (_) {
                return { ok: false, error: `${label} 必须为合法的 http/https URL` };
            }
        };

        let authorizeUrl = String(currentSso.authorizeUrl || '').trim();
        if (incomingSso.authorizeUrl !== undefined) {
            const checkAuth = validateHttpUrlField(incomingSso.authorizeUrl, '统一认证跳转地址 (authorizeUrl)');
            if (!checkAuth.ok) {
                return res.status(400).json({ error: checkAuth.error });
            }
            authorizeUrl = checkAuth.value;
        }

        let callbackUrl = String(currentSso.callbackUrl || '').trim();
        if (incomingSso.callbackUrl !== undefined) {
            const checkCb = validateHttpUrlField(incomingSso.callbackUrl, '统一认证回调地址 (callbackUrl)');
            if (!checkCb.ok) {
                return res.status(400).json({ error: checkCb.error });
            }
            callbackUrl = checkCb.value;
        }

        const allowPublicRegistration = req.body?.allowPublicRegistration !== undefined
            ? Boolean(req.body.allowPublicRegistration)
            : Boolean(current.settings?.allowPublicRegistration);

        const nextSettings = {
            ...(isPlainObject(current.settings) ? current.settings : {}),
            allowPublicRegistration,
            sso: {
                enabled: nextMode === 'school' && incomingSso.enabled === true,
                protocol: ['signed_token', 'oauth2', 'cas'].includes(incomingSso.protocol)
                    ? incomingSso.protocol
                    : (currentSso.protocol || 'signed_token'),
                label: String(incomingSso.label ?? currentSso.label ?? '校园统一认证').trim().slice(0, 40) || '校园统一认证',
                authorizeUrl,
                callbackUrl,
                issuer: String(incomingSso.issuer ?? currentSso.issuer ?? '').trim().slice(0, 120),
                audience: String(incomingSso.audience ?? currentSso.audience ?? '').trim().slice(0, 120),
                autoProvisionTeachers: incomingSso.autoProvisionTeachers !== undefined
                    ? Boolean(incomingSso.autoProvisionTeachers)
                    : Boolean(currentSso.autoProvisionTeachers),
                sharedSecret
            }
        };

        db.prepare(`
            UPDATE deployment_settings
            SET mode = ?, school_name = ?, settings_json = ?
            WHERE id = 1
        `).run(nextMode, schoolName, JSON.stringify(nextSettings));

        res.json({
            success: true,
            mode: nextMode,
            schoolName: schoolName || '',
            allowPublicRegistration: nextMode !== 'school' || nextSettings.allowPublicRegistration === true,
            sso: {
                enabled: nextSettings.sso.enabled,
                protocol: nextSettings.sso.protocol,
                label: nextSettings.sso.label,
                authorizeUrl: nextSettings.sso.authorizeUrl,
                callbackUrl: nextSettings.sso.callbackUrl,
                issuer: nextSettings.sso.issuer,
                audience: nextSettings.sso.audience,
                autoProvisionTeachers: nextSettings.sso.autoProvisionTeachers,
                hasSharedSecret: Boolean(nextSettings.sso.sharedSecret || process.env.CLASSMANAGER_SSO_SECRET)
            }
        });
    });

    app.post('/api/admin/users', authMiddleware, adminMiddleware, (req, res) => {
        try {
            const rawSsoUid = typeof req.body?.ssoUid === 'string'
                ? req.body.ssoUid.trim().slice(0, 128)
                : '';
            if (rawSsoUid) {
                const conflict = db.prepare('SELECT id FROM users WHERE sso_uid = ? LIMIT 1').get(rawSsoUid);
                if (conflict) {
                    return res.status(409).json({
                        error: '该统一认证标识已绑定其他账号',
                        code: 'SSO_UID_CONFLICT'
                    });
                }
            }
            const result = authAdapter.registerPasswordUser({
                username: req.body?.username,
                password: req.body?.password,
                email: req.body?.email,
                allowInSchoolMode: true
            });
            if (!result.ok) {
                return res.status(result.status).json({ error: result.error, ...(result.code ? { code: result.code } : {}) });
            }
            if (rawSsoUid) {
                db.prepare('UPDATE users SET sso_uid = ? WHERE id = ?').run(rawSsoUid, result.user.id);
            }
            return res.status(201).json({
                success: true,
                user: {
                    ...result.user,
                    ssoUid: rawSsoUid || null
                }
            });
        } catch (err) {
            console.error('管理员创建教师账号失败:', err);
            return res.status(500).json({ error: '创建教师账号失败' });
        }
    });

    app.put('/api/admin/users/:id/sso-binding', authMiddleware, adminMiddleware, (req, res) => {
        const userId = Number(req.params.id);
        if (!Number.isInteger(userId) || userId <= 0) {
            return res.status(400).json({ error: '无效用户 ID' });
        }
        const targetUser = db.prepare('SELECT id, username, role FROM users WHERE id = ? LIMIT 1').get(userId);
        if (!targetUser) {
            return res.status(404).json({ error: '未找到指定用户' });
        }
        if (targetUser.role === 'admin') {
            return res.status(403).json({
                error: '管理员账号不允许通过校园教师统一认证绑定',
                code: 'ADMIN_SSO_BIND_FORBIDDEN'
            });
        }
        const rawSsoUid = typeof req.body?.ssoUid === 'string' ? req.body.ssoUid.trim().slice(0, 128) : '';
        if (rawSsoUid) {
            const conflict = db.prepare('SELECT id FROM users WHERE sso_uid = ? AND id != ? LIMIT 1').get(rawSsoUid, userId);
            if (conflict) {
                return res.status(409).json({
                    error: '该统一认证标识已绑定其他账号',
                    code: 'SSO_UID_CONFLICT'
                });
            }
        }
        db.prepare('UPDATE users SET sso_uid = ? WHERE id = ?').run(rawSsoUid || null, userId);
        return res.json({
            success: true,
            userId,
            username: targetUser.username,
            ssoUid: rawSsoUid || null
        });
    });

    app.get('/api/admin/catalog', authMiddleware, adminMiddleware, (req, res) => {
        const rows = db.prepare(`
            SELECT
                scc.catalog_code,
                scc.grade_name,
                scc.class_name,
                scc.display_name,
                scc.active,
                scc.assigned_teacher_id,
                scc.assigned_sso_uid,
                au.username AS assigned_username,
                c.id AS claimed_class_id,
                c.title AS claimed_title,
                u.username AS owner_username
            FROM school_class_catalog scc
            LEFT JOIN users au ON au.id = scc.assigned_teacher_id
            LEFT JOIN classes c ON c.catalog_code = scc.catalog_code
            LEFT JOIN users u ON u.id = c.owner_teacher_id
            ORDER BY scc.grade_name ASC, scc.class_name ASC, scc.catalog_code ASC
        `).all();
        res.json({
            success: true,
            catalog: rows.map((row) => ({
                catalogCode: row.catalog_code,
                gradeName: row.grade_name,
                className: row.class_name,
                displayName: row.display_name,
                active: Boolean(row.active),
                assignedTeacherId: row.assigned_teacher_id ?? null,
                assignedUsername: row.assigned_username || null,
                assignedSsoUid: row.assigned_sso_uid || null,
                claimedClassId: row.claimed_class_id || null,
                claimedTitle: row.claimed_title || null,
                ownerUsername: row.owner_username || null
            }))
        });
    });

    app.post('/api/admin/catalog', authMiddleware, adminMiddleware, (req, res) => {
        const items = Array.isArray(req.body?.items) ? req.body.items : [req.body];
        const findUserByNameStmt = db.prepare("SELECT id, username FROM users WHERE lower(trim(username)) = lower(?) AND role = 'user' LIMIT 1");
        const findUserByIdStmt = db.prepare("SELECT id, username FROM users WHERE id = ? AND role = 'user' LIMIT 1");
        const existingStmt = db.prepare('SELECT assigned_teacher_id, assigned_sso_uid FROM school_class_catalog WHERE catalog_code = ? LIMIT 1');
        const upsertStmt = db.prepare(`
            INSERT INTO school_class_catalog (catalog_code, grade_name, class_name, display_name, active, assigned_teacher_id, assigned_sso_uid)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(catalog_code) DO UPDATE SET
                grade_name = excluded.grade_name,
                class_name = excluded.class_name,
                display_name = excluded.display_name,
                active = excluded.active,
                assigned_teacher_id = excluded.assigned_teacher_id,
                assigned_sso_uid = excluded.assigned_sso_uid
        `);

        const saved = [];
        try {
            db.transaction(() => {
                for (const item of items) {
                    const code = String(item?.catalogCode || '').trim().slice(0, 64);
                    const gradeName = String(item?.gradeName || '').trim().slice(0, 32);
                    const className = String(item?.className || '').trim().slice(0, 32);
                    const displayName = String(item?.displayName || `${gradeName}${className}`).trim().slice(0, 64);
                    if (!code || !gradeName || !className) {
                        throw new Error('目录编号、年级名称、班级名称均不能为空');
                    }
                    const existing = existingStmt.get(code);
                    const hasTeacherId = Boolean(item && Object.prototype.hasOwnProperty.call(item, 'assignedTeacherId'));
                    const hasUsername = Boolean(item && Object.prototype.hasOwnProperty.call(item, 'assignedUsername'));
                    const hasSsoUid = Boolean(item && Object.prototype.hasOwnProperty.call(item, 'assignedSsoUid'));

                    let assignedTeacherId = existing?.assigned_teacher_id ?? null;
                    if (hasTeacherId || hasUsername) {
                        const rawUsername = typeof item.assignedUsername === 'string' ? item.assignedUsername.trim() : '';
                        const rawTeacherId = item.assignedTeacherId;
                        if (rawUsername) {
                            const matchedTeacher = findUserByNameStmt.get(rawUsername);
                            if (!matchedTeacher) {
                                throw new Error(`未找到指定的教师账号: ${rawUsername}`);
                            }
                            assignedTeacherId = Number(matchedTeacher.id);
                        } else if (rawTeacherId != null && rawTeacherId !== '') {
                            const matchedTeacher = findUserByIdStmt.get(Number(rawTeacherId));
                            if (!matchedTeacher) {
                                throw new Error('指定的班主任账号不存在');
                            }
                            assignedTeacherId = Number(matchedTeacher.id);
                        } else {
                            assignedTeacherId = null;
                        }
                    }

                    let assignedSsoUid = existing?.assigned_sso_uid ?? null;
                    if (hasSsoUid) {
                        const cleanSsoUid = typeof item.assignedSsoUid === 'string' ? item.assignedSsoUid.trim().slice(0, 128) : '';
                        assignedSsoUid = cleanSsoUid || null;
                    }

                    const active = item?.active === false ? 0 : 1;
                    upsertStmt.run(code, gradeName, className, displayName, active, assignedTeacherId, assignedSsoUid);
                    saved.push({
                        catalogCode: code,
                        gradeName,
                        className,
                        displayName,
                        active: Boolean(active),
                        assignedTeacherId,
                        assignedSsoUid
                    });
                }
            })();
            res.json({ success: true, saved });
        } catch (err) {
            res.status(400).json({ error: err.message || '保存班级目录失败' });
        }
    });

    app.put('/api/admin/catalog/:code/assign', authMiddleware, adminMiddleware, (req, res) => {
        const code = String(req.params.code || '').trim();
        const entry = db.prepare('SELECT catalog_code FROM school_class_catalog WHERE catalog_code = ? LIMIT 1').get(code);
        if (!entry) {
            return res.status(404).json({ error: '未在全校班级目录中找到该班级' });
        }

        const rawUsername = typeof (req.body?.assignedUsername ?? req.body?.username) === 'string'
            ? String(req.body.assignedUsername ?? req.body.username).trim()
            : '';
        const rawTeacherId = req.body?.assignedTeacherId ?? req.body?.teacherId;
        const rawSsoUid = typeof (req.body?.assignedSsoUid ?? req.body?.ssoUid) === 'string'
            ? String(req.body.assignedSsoUid ?? req.body.ssoUid).trim().slice(0, 128)
            : '';

        let assignedTeacherId = null;
        let assignedUsername = null;
        if (rawUsername) {
            const teacher = db.prepare("SELECT id, username FROM users WHERE lower(trim(username)) = lower(?) AND role = 'user' LIMIT 1").get(rawUsername);
            if (!teacher) {
                return res.status(404).json({ error: `未找到教师账号: ${rawUsername}` });
            }
            assignedTeacherId = Number(teacher.id);
            assignedUsername = teacher.username;
        } else if (rawTeacherId != null && rawTeacherId !== '') {
            const teacher = db.prepare("SELECT id, username FROM users WHERE id = ? AND role = 'user' LIMIT 1").get(Number(rawTeacherId));
            if (!teacher) {
                return res.status(404).json({ error: '指定的班主任账号不存在' });
            }
            assignedTeacherId = Number(teacher.id);
            assignedUsername = teacher.username;
        }

        const assignedSsoUid = rawSsoUid || null;
        db.prepare(`
            UPDATE school_class_catalog
            SET assigned_teacher_id = ?, assigned_sso_uid = ?
            WHERE catalog_code = ?
        `).run(assignedTeacherId, assignedSsoUid, code);

        return res.json({
            success: true,
            catalogCode: code,
            assignedTeacherId,
            assignedUsername,
            assignedSsoUid
        });
    });

    app.delete('/api/admin/catalog/:code', authMiddleware, adminMiddleware, (req, res) => {
        const code = String(req.params.code || '').trim();
        const claimed = db.prepare('SELECT id FROM classes WHERE catalog_code = ?').get(code);
        if (claimed) {
            return res.status(409).json({ error: '该班级目录已被教师认领建班，不可直接删除' });
        }
        const result = db.prepare('DELETE FROM school_class_catalog WHERE catalog_code = ?').run(code);
        res.json({ success: true, deleted: result.changes > 0 });
    });

    app.get('/api/auth/sso/start', (req, res) => {
        if (req.headers['x-test-session'] || req.query?.testSession) {
            return res.status(400).json({ error: '校园统一认证不支持测试沙盒', code: 'SSO_SANDBOX_FORBIDDEN' });
        }
        const deployment = getDeploymentSettings(db);
        const sso = isPlainObject(deployment.settings?.sso) ? deployment.settings.sso : {};
        if (deployment.mode !== 'school' || sso.enabled !== true || !sso.authorizeUrl) {
            return res.status(400).json({ error: '校园统一认证跳转地址尚未配置', code: 'SSO_NOT_CONFIGURED' });
        }

        const envPublicBase = typeof process.env.CLASSMANAGER_PUBLIC_BASE_URL === 'string'
            ? process.env.CLASSMANAGER_PUBLIC_BASE_URL.trim().replace(/\/+$/, '')
            : '';
        const rawCallback = (typeof sso.callbackUrl === 'string' && sso.callbackUrl.trim())
            ? sso.callbackUrl.trim()
            : (envPublicBase ? `${envPublicBase}/api/auth/sso/callback` : '');
        let callbackUrl = '';
        if (rawCallback) {
            try {
                const parsedCb = new URL(rawCallback);
                if (parsedCb.protocol === 'http:' || parsedCb.protocol === 'https:') {
                    callbackUrl = rawCallback;
                }
            } catch (_) {
                callbackUrl = '';
            }
        }
        if (!callbackUrl) {
            return res.status(400).json({
                error: '校园统一认证公开回调地址尚未配置，请联系管理员设置 sso.callbackUrl 或 CLASSMANAGER_PUBLIC_BASE_URL',
                code: 'SSO_CALLBACK_NOT_CONFIGURED'
            });
        }

        const state = crypto.randomBytes(16).toString('hex');
        const nonce = crypto.randomBytes(16).toString('hex');
        const role = req.query?.role === 'student' ? 'student' : 'teacher';
        const signedState = createSignedSsoStateToken({ role, state, nonce });
        setSsoStateCookie(req, res, signedState);

        const targetUrl = new URL(sso.authorizeUrl);
        targetUrl.searchParams.set('state', state);
        targetUrl.searchParams.set('nonce', nonce);
        targetUrl.searchParams.set('role', role);
        targetUrl.searchParams.set('callback', callbackUrl);
        return res.redirect(targetUrl.toString());
    });

    app.post('/api/auth/sso/teacher', (req, res) => {
        if (req.headers['x-test-session'] || req.query?.testSession) {
            return res.status(400).json({ error: '教师统一认证登录不支持测试沙盒', code: 'SSO_SANDBOX_FORBIDDEN' });
        }
        const result = verifyCampusSsoToken({
            db,
            token: req.body?.token,
            expectedRole: 'teacher'
        });
        if (!result.ok) {
            return res.status(result.status).json({
                error: result.error,
                code: result.code,
                ...(result.bindTicket ? { bindTicket: result.bindTicket } : {})
            });
        }
        return sendAuthSuccess(req, res, result.user, result.accessToken);
    });

    // 统一认证教师首次登录：用原系统账号密码证明身份后，将校园账号绑定到该教师账号（身份合并）
    app.post('/api/auth/sso/teacher/bind', (req, res) => {
        if (req.headers['x-test-session'] || req.query?.testSession) {
            return res.status(400).json({ error: '教师统一认证绑定不支持测试沙盒', code: 'SSO_SANDBOX_FORBIDDEN' });
        }
        const ticket = verifySsoBindTicket(req.body?.ticket);
        if (!ticket) {
            return res.status(401).json({ error: '绑定凭据无效或已过期，请重新使用统一认证登录', code: 'SSO_BIND_TICKET_INVALID' });
        }
        const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
        const password = typeof req.body?.password === 'string' ? req.body.password : '';
        if (!username || !password) {
            return res.status(400).json({ error: '请输入原系统账号的用户名和密码', code: 'SSO_BIND_CREDENTIALS_REQUIRED' });
        }

        const ipKey = `formal:ssobind:ip:${getClientIp(req)}`;
        const userKey = `formal:ssobind:user:${username.toLowerCase()}`;
        const ticketKey = `formal:ssobind:ticket:${ticket.jti}`;
        for (const key of [ipKey, userKey, ticketKey]) {
            const lock = pinRateLimiter.checkLocked(key);
            if (lock.locked) {
                return res.status(429).json({
                    error: `验证尝试过于频繁，请 ${lock.retryAfterSec} 秒后再试`,
                    code: 'SSO_BIND_LOCKED',
                    retryAfterSec: lock.retryAfterSec
                });
            }
        }

        const user = db.prepare(`
            SELECT id, username, email, role, created_at, sso_uid, password_hash
            FROM users
            WHERE lower(trim(username)) = lower(?)
            LIMIT 1
        `).get(username);
        if (!user || user.role !== 'user' || !verifyPassword(password, user.password_hash)) {
            [ipKey, userKey, ticketKey].forEach((key) => pinRateLimiter.recordFailure(key));
            return res.status(401).json({ error: '用户名或密码错误', code: 'SSO_BIND_CREDENTIALS_INVALID' });
        }
        if (user.sso_uid && user.sso_uid !== ticket.ssoUid) {
            return res.status(409).json({ error: '该系统账号已绑定其他校园账号，请联系管理员处理', code: 'SSO_ACCOUNT_ALREADY_BOUND' });
        }
        const uidOwner = db.prepare('SELECT id FROM users WHERE sso_uid = ? AND id != ?').get(ticket.ssoUid, user.id);
        if (uidOwner) {
            return res.status(409).json({ error: '该校园账号已绑定其他系统账号，请联系管理员处理', code: 'SSO_UID_ALREADY_BOUND' });
        }

        const nowMs = Date.now();
        const consumed = consumeSsoReplayJti({
            replayKey: `bind:${ticket.jti}`,
            expiresAtMs: ticket.exp * 1000 + 5000,
            nowMs
        });
        if (!consumed) {
            return res.status(401).json({ error: '绑定凭据已被使用，请重新使用统一认证登录', code: 'SSO_BIND_TICKET_INVALID' });
        }

        db.transaction(() => {
            db.prepare('UPDATE users SET sso_uid = ?, last_login = CURRENT_TIMESTAMP WHERE id = ?').run(ticket.ssoUid, user.id);
            if (ticket.catalogCodes.length > 0) {
                db.prepare(`
                    INSERT INTO school_staff_roles (teacher_id, role, scope_json)
                    VALUES (?, 'homeroom_catalog', ?)
                    ON CONFLICT(teacher_id, role) DO UPDATE SET scope_json = excluded.scope_json
                `).run(user.id, JSON.stringify({ catalogCodes: ticket.catalogCodes }));
            }
        })();
        [ipKey, userKey, ticketKey].forEach((key) => pinRateLimiter.clear(key));

        const sessionUser = { id: user.id, username: user.username, role: user.role };
        return sendAuthSuccess(req, res, sessionUser, generateToken(sessionUser));
    });

    app.get('/api/auth/sso/callback', (req, res) => {
        if (req.headers['x-test-session'] || req.query?.testSession) {
            clearSsoStateCookie(req, res);
            return res.status(400).json({ error: '校园统一认证回调不支持测试沙盒', code: 'SSO_SANDBOX_FORBIDDEN' });
        }
        const cookies = parseCookies(req.headers.cookie);
        const rawExpectedState = typeof cookies[SSO_STATE_COOKIE_NAME] === 'string' ? cookies[SSO_STATE_COOKIE_NAME] : '';
        clearSsoStateCookie(req, res);

        const parsedFlow = verifySignedSsoStateToken(rawExpectedState);
        const incomingState = typeof req.query?.state === 'string' ? req.query.state : '';
        const stateValid = Boolean(
            parsedFlow
            && (parsedFlow.role === 'teacher' || parsedFlow.role === 'student')
            && parsedFlow.state
            && parsedFlow.nonce
            && incomingState.length === parsedFlow.state.length
            && crypto.timingSafeEqual(Buffer.from(incomingState, 'utf8'), Buffer.from(parsedFlow.state, 'utf8'))
        );
        if (!stateValid) {
            return res.status(400).json({ error: '统一认证 state 校验失败或缺少登录发起凭据', code: 'SSO_STATE_MISMATCH' });
        }

        const token = typeof req.query?.token === 'string' ? req.query.token : '';
        const result = verifyCampusSsoToken({
            db,
            token,
            expectedRole: parsedFlow.role,
            expectedNonce: parsedFlow.nonce
        });
        if (!result.ok) {
            if (result.code === 'SSO_TEACHER_NOT_BOUND' && result.bindTicket && req.accepts(['html', 'json']) === 'html') {
                return res.redirect(withBasePath(req, `/login.html#ssoBind=${encodeURIComponent(result.bindTicket)}`));
            }
            return res.status(result.status).json({
                error: result.error,
                code: result.code,
                ...(result.bindTicket ? { bindTicket: result.bindTicket } : {}),
                ...(result.catalogCode ? { catalogCode: result.catalogCode, classDisplayName: result.classDisplayName } : {})
            });
        }

        if (result.role === 'teacher') {
            if (req.accepts(['html', 'json']) === 'html') {
                setAccessAuthCookie(req, res, result.accessToken);
                return res.redirect(withBasePath(req, '/'));
            }
            return sendAuthSuccess(req, res, result.user, result.accessToken);
        }

        if (result.status === 'pending_approval') {
            if (req.accepts(['html', 'json']) === 'html') {
                return res.redirect(withBasePath(req, `/student?sso_status=pending&classId=${encodeURIComponent(result.classId || '')}`));
            }
            return res.status(202).json({
                success: false,
                status: 'pending_approval',
                code: result.code,
                classId: result.classId,
                className: result.className,
                enrollmentId: result.enrollmentId,
                message: result.message
            });
        }

        const session = createStudentSession({
            db,
            studentAccountId: result.studentAccountId,
            enrollmentId: result.enrollmentId,
            classId: result.classId,
            sessionMode: result.tabletSessionMode,
            authMethod: 'sso',
            pinHash: result.pinHash,
            nowMs: Date.now()
        });
        setStudentAuthCookie(req, res, session.token, session.sessionMode);
        if (req.accepts(['html', 'json']) === 'html') {
            return res.redirect(withBasePath(req, `/student?classId=${encodeURIComponent(result.classId)}`));
        }
        return res.json({
            success: true,
            status: 'authenticated',
            classId: result.classId,
            className: result.className,
            enrollmentId: result.enrollmentId,
            sessionMode: session.sessionMode
        });
    });

    app.post('/api/student/auth/sso', (req, res) => {
        if (req.headers['x-test-session'] || req.query?.testSession) {
            return res.status(400).json({ error: '校园统一认证不支持测试沙盒', code: 'SSO_SANDBOX_FORBIDDEN' });
        }
        const nowMs = Date.now();
        const result = verifyCampusSsoToken({
            db,
            token: req.body?.token,
            expectedRole: 'student'
        });
        if (!result.ok) {
            return res.status(result.status).json({
                error: result.error,
                code: result.code,
                ...(result.catalogCode ? { catalogCode: result.catalogCode, classDisplayName: result.classDisplayName } : {})
            });
        }
        if (result.status === 'pending_approval') {
            return res.status(202).json({
                success: false,
                status: 'pending_approval',
                code: result.code,
                classId: result.classId,
                className: result.className,
                enrollmentId: result.enrollmentId,
                message: result.message
            });
        }

        const session = createStudentSession({
            db,
            studentAccountId: result.studentAccountId,
            enrollmentId: result.enrollmentId,
            classId: result.classId,
            sessionMode: result.tabletSessionMode,
            authMethod: 'sso',
            pinHash: result.pinHash,
            nowMs
        });
        setStudentAuthCookie(req, res, session.token, session.sessionMode);
        return res.json({
            success: true,
            status: 'authenticated',
            classId: result.classId,
            className: result.className,
            enrollmentId: result.enrollmentId,
            sessionMode: session.sessionMode
        });
    });

    // ==================== B. 教师端三端控制台 API ====================

    app.get('/api/teacher/terminal-settings', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        const store = getRequestDataStore(req);
        const targetDb = store.db;
        const classId = store.ensureClassId();
        const cls = targetDb.prepare(`
            SELECT id, catalog_code, title, grade_label, terminal_mode, allow_kiosk_self_service, tablet_session_mode, kiosk_playlist_json, config_json
            FROM classes
            WHERE id = ?
        `).get(classId);
        const deployment = getDeploymentSettings(targetDb);
        const config = parseJsonSafe(cls?.config_json, {}) || {};
        const sys = isPlainObject(config.systemConfig) ? config.systemConfig : {};

        res.json({
            success: true,
            deploymentMode: deployment.mode,
            schoolName: deployment.schoolName || '',
            classId: cls.id,
            title: cls.title,
            catalogCode: cls.catalog_code || null,
            gradeLabel: cls.grade_label || '',
            terminalMode: VALID_TERMINAL_MODES.has(cls.terminal_mode) ? cls.terminal_mode : 'hybrid',
            allowKioskSelfService: Boolean(cls.allow_kiosk_self_service),
            tabletSessionMode: VALID_TABLET_SESSION_MODES.has(cls.tablet_session_mode) ? cls.tablet_session_mode : 'personal',
            kioskPlaylist: normalizePlaylist(parseJsonSafe(cls.kiosk_playlist_json, [])),
            publicPenaltyFeed: sys.publicPenaltyFeed !== false,
            allowKioskCheckin: sys.allowKioskCheckin !== false,
            requireMessageApproval: sys.requireMessageApproval !== false,
            standardCategories: STANDARD_POINT_CATEGORIES,
            standardScenes: STANDARD_POINT_SCENES
        });
    });

    app.put('/api/teacher/terminal-settings', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const targetDb = store.db;
        const classId = store.ensureClassId();
        const nowMs = getRequestNow(req).getTime();
        const cls = targetDb.prepare(`
            SELECT id, title, grade_label, terminal_mode, allow_kiosk_self_service, tablet_session_mode, kiosk_playlist_json, config_json
            FROM classes
            WHERE id = ?
        `).get(classId);

        const body = isPlainObject(req.body) ? req.body : {};
        const terminalMode = VALID_TERMINAL_MODES.has(body.terminalMode) ? body.terminalMode : (cls.terminal_mode || 'hybrid');
        const allowKioskSelfService = body.allowKioskSelfService !== undefined
            ? (body.allowKioskSelfService ? 1 : 0)
            : Number(cls.allow_kiosk_self_service || 0);
        const tabletSessionMode = VALID_TABLET_SESSION_MODES.has(body.tabletSessionMode)
            ? body.tabletSessionMode
            : (cls.tablet_session_mode || 'personal');
        const playlist = body.kioskPlaylist !== undefined
            ? normalizePlaylist(body.kioskPlaylist)
            : normalizePlaylist(parseJsonSafe(cls.kiosk_playlist_json, []));

        const currentConfig = parseJsonSafe(cls.config_json, {}) || {};
        const currentSys = isPlainObject(currentConfig.systemConfig) ? currentConfig.systemConfig : {};
        const nextSys = {
            ...currentSys,
            ...(typeof body.publicPenaltyFeed === 'boolean' ? { publicPenaltyFeed: body.publicPenaltyFeed } : {}),
            ...(typeof body.allowKioskCheckin === 'boolean' ? { allowKioskCheckin: body.allowKioskCheckin } : {}),
            ...(typeof body.requireMessageApproval === 'boolean' ? { requireMessageApproval: body.requireMessageApproval } : {})
        };
        const nextConfig = { ...currentConfig, systemConfig: nextSys };
        const nextGradeLabel = typeof body.gradeLabel === 'string'
            ? body.gradeLabel.trim().slice(0, 32) || null
            : cls.grade_label;

        targetDb.transaction(() => {
            targetDb.prepare(`
                UPDATE classes
                SET terminal_mode = ?,
                    allow_kiosk_self_service = ?,
                    tablet_session_mode = ?,
                    kiosk_playlist_json = ?,
                    config_json = ?,
                    grade_label = ?
                WHERE id = ?
            `).run(
                terminalMode,
                allowKioskSelfService,
                tabletSessionMode,
                JSON.stringify(playlist),
                JSON.stringify(nextConfig),
                nextGradeLabel,
                classId
            );
            updateDomainFlag(targetDb, classId, 'hasConfig', true);
            bumpClassMetaUpdatedAt(targetDb, classId, nowMs);
        })();

        sseHub.broadcastStateUpdate(classId, 'config', {}, req.testSession?.id || null);

        res.json({
            success: true,
            terminalMode,
            allowKioskSelfService: Boolean(allowKioskSelfService),
            tabletSessionMode,
            kioskPlaylist: playlist,
            publicPenaltyFeed: nextSys.publicPenaltyFeed !== false,
            allowKioskCheckin: nextSys.allowKioskCheckin !== false,
            requireMessageApproval: nextSys.requireMessageApproval !== false,
            gradeLabel: nextGradeLabel || ''
        });
    });

    const isTeacherAuthorizedForCatalog = (targetDb, userId, catalogRow) => {
        if (!catalogRow) return false;
        const cleanUserId = Number(userId);
        if (catalogRow.assigned_teacher_id != null && Number(catalogRow.assigned_teacher_id) === cleanUserId) {
            return true;
        }
        const teacher = targetDb.prepare("SELECT id, sso_uid FROM users WHERE id = ? AND role = 'user' LIMIT 1").get(cleanUserId);
        if (catalogRow.assigned_sso_uid && teacher?.sso_uid && catalogRow.assigned_sso_uid === teacher.sso_uid) {
            return true;
        }
        const staffRoles = targetDb.prepare('SELECT role, scope_json FROM school_staff_roles WHERE teacher_id = ?').all(cleanUserId);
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

    const applyCatalogClaim = (targetDb, classId, entry, nowMs) => {
        const cls = targetDb.prepare('SELECT config_json FROM classes WHERE id = ?').get(classId);
        const cfg = parseJsonSafe(cls?.config_json, {}) || {};
        const sys = isPlainObject(cfg.systemConfig) ? cfg.systemConfig : {};
        const nextCfg = {
            ...cfg,
            systemConfig: {
                ...sys,
                className: entry.display_name
            }
        };
        targetDb.transaction(() => {
            targetDb.prepare(`
                UPDATE classes
                SET catalog_code = ?, grade_label = ?, title = ?, config_json = ?
                WHERE id = ?
            `).run(entry.catalog_code, entry.grade_name, entry.display_name, JSON.stringify(nextCfg), classId);
            updateDomainFlag(targetDb, classId, 'hasConfig', true);
            bumpClassMetaUpdatedAt(targetDb, classId, nowMs);
        })();
    };

    app.get('/api/teacher/class/claim-request', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const row = db.prepare(`
            SELECT r.id, r.catalog_code, r.status, r.note, r.review_note, r.created_at_ms, r.reviewed_at_ms, scc.display_name
            FROM class_claim_requests r
            LEFT JOIN school_class_catalog scc ON scc.catalog_code = r.catalog_code
            WHERE r.class_id = ?
            ORDER BY r.created_at_ms DESC
            LIMIT 1
        `).get(classId);
        res.json({
            success: true,
            request: row ? {
                id: row.id,
                catalogCode: row.catalog_code,
                displayName: row.display_name || row.catalog_code,
                status: row.status,
                note: row.note || '',
                reviewNote: row.review_note || '',
                createdAtMs: row.created_at_ms,
                reviewedAtMs: row.reviewed_at_ms || null
            } : null
        });
    });

    app.delete('/api/teacher/class/claim-request', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const classId = store.ensureClassId();
        const result = db.prepare("UPDATE class_claim_requests SET status = 'cancelled', reviewed_at_ms = ? WHERE class_id = ? AND status = 'pending'")
            .run(Date.now(), classId);
        res.json({ success: true, cancelled: result.changes });
    });

    app.get('/api/admin/claim-requests', authMiddleware, adminMiddleware, (req, res) => {
        const status = typeof req.query?.status === 'string' ? req.query.status.trim() : 'pending';
        const rows = db.prepare(`
            SELECT r.id, r.class_id, r.teacher_id, r.catalog_code, r.status, r.note, r.review_note,
                   r.created_at_ms, r.reviewed_at_ms,
                   u.username, u.email, c.title AS class_title,
                   scc.display_name AS catalog_display_name
            FROM class_claim_requests r
            INNER JOIN users u ON u.id = r.teacher_id
            INNER JOIN classes c ON c.id = r.class_id
            LEFT JOIN school_class_catalog scc ON scc.catalog_code = r.catalog_code
            WHERE (? = 'all' OR r.status = ?)
            ORDER BY r.created_at_ms DESC
            LIMIT 200
        `).all(status, status);
        res.json({
            success: true,
            requests: rows.map((row) => ({
                id: row.id,
                classId: row.class_id,
                teacherId: row.teacher_id,
                username: row.username,
                email: row.email || '',
                classTitle: row.class_title,
                catalogCode: row.catalog_code,
                catalogDisplayName: row.catalog_display_name || row.catalog_code,
                status: row.status,
                note: row.note || '',
                reviewNote: row.review_note || '',
                createdAtMs: row.created_at_ms,
                reviewedAtMs: row.reviewed_at_ms || null
            }))
        });
    });

    app.post('/api/admin/claim-requests/:id/approve', authMiddleware, adminMiddleware, (req, res) => {
        const requestId = String(req.params.id || '').trim();
        const nowMs = Date.now();
        const outcome = db.transaction(() => {
            const row = db.prepare('SELECT * FROM class_claim_requests WHERE id = ?').get(requestId);
            if (!row) return { status: 404, error: '认领申请不存在' };
            if (row.status !== 'pending') return { status: 409, error: '该申请已处理', code: 'CLAIM_REQUEST_NOT_PENDING' };
            const entry = db.prepare(`
                SELECT catalog_code, grade_name, display_name FROM school_class_catalog
                WHERE catalog_code = ? AND active = 1
            `).get(row.catalog_code);
            if (!entry) return { status: 404, error: '对应的班级目录已不存在或已停用' };
            const owner = db.prepare('SELECT id FROM classes WHERE catalog_code = ? AND id != ?').get(row.catalog_code, row.class_id);
            if (owner) return { status: 409, error: '该班级目录已被其他老师认领', code: 'CATALOG_ALREADY_CLAIMED' };
            const cls = db.prepare('SELECT catalog_code FROM classes WHERE id = ?').get(row.class_id);
            if (!cls) return { status: 404, error: '申请对应的班级不存在' };
            if (cls.catalog_code && cls.catalog_code !== row.catalog_code) {
                return { status: 409, error: '该教师班级已绑定其他班级目录', code: 'CLASS_ALREADY_BOUND' };
            }
            applyCatalogClaim(db, row.class_id, entry, nowMs);
            // 审批通过同时将该目录授权给申请教师，保持授权口径一致
            db.prepare('UPDATE school_class_catalog SET assigned_teacher_id = ? WHERE catalog_code = ?')
                .run(row.teacher_id, row.catalog_code);
            db.prepare(`
                UPDATE class_claim_requests
                SET status = 'approved', reviewed_by = ?, reviewed_at_ms = ?, review_note = ?
                WHERE id = ?
            `).run(Number(req.user.id), nowMs, String(req.body?.note || '').trim().slice(0, 200) || null, requestId);
            return { status: 200, catalogCode: row.catalog_code, classId: row.class_id };
        })();
        if (outcome.status !== 200) {
            return res.status(outcome.status).json({ error: outcome.error, ...(outcome.code ? { code: outcome.code } : {}) });
        }
        return res.json({ success: true, catalogCode: outcome.catalogCode, classId: outcome.classId });
    });

    app.post('/api/admin/claim-requests/:id/reject', authMiddleware, adminMiddleware, (req, res) => {
        const requestId = String(req.params.id || '').trim();
        const result = db.prepare(`
            UPDATE class_claim_requests
            SET status = 'rejected', reviewed_by = ?, reviewed_at_ms = ?, review_note = ?
            WHERE id = ? AND status = 'pending'
        `).run(
            Number(req.user.id),
            Date.now(),
            String(req.body?.note || req.body?.reason || '').trim().slice(0, 200) || null,
            requestId
        );
        if (result.changes === 0) {
            return res.status(409).json({ error: '申请不存在或已处理', code: 'CLAIM_REQUEST_NOT_PENDING' });
        }
        return res.json({ success: true });
    });

    app.get('/api/teacher/catalog', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        const store = getRequestDataStore(req);
        const targetDb = store.db;
        const classId = store.ensureClassId();
        const deployment = getDeploymentSettings(targetDb);
        const rows = targetDb.prepare(`
            SELECT
                scc.catalog_code,
                scc.grade_name,
                scc.class_name,
                scc.display_name,
                scc.assigned_teacher_id,
                scc.assigned_sso_uid,
                c.id AS claimed_class_id
            FROM school_class_catalog scc
            LEFT JOIN classes c ON c.catalog_code = scc.catalog_code
            WHERE scc.active = 1
            ORDER BY scc.grade_name ASC, scc.class_name ASC
        `).all();
        res.json({
            success: true,
            mode: deployment.mode,
            catalog: rows.map((row) => {
                const claimedByOther = Boolean(row.claimed_class_id && row.claimed_class_id !== classId);
                const claimedByMe = row.claimed_class_id === classId;
                const authorized = isTeacherAuthorizedForCatalog(targetDb, req.user.id, row);
                return {
                    catalogCode: row.catalog_code,
                    gradeName: row.grade_name,
                    className: row.class_name,
                    displayName: row.display_name,
                    claimedByOther,
                    claimedByMe,
                    authorized,
                    canClaim: !claimedByOther && (claimedByMe || authorized),
                    canRequest: !claimedByOther && !claimedByMe && !authorized
                };
            })
        });
    });

    app.post('/api/teacher/class/claim', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const targetDb = store.db;
        const classId = store.ensureClassId();
        const nowMs = getRequestNow(req).getTime();
        const deployment = getDeploymentSettings(targetDb);
        if (deployment.mode !== 'school') {
            return res.status(400).json({ error: '仅校园模式下支持认领全校班级目录' });
        }

        const catalogCode = String(req.body?.catalogCode || '').trim();
        const entry = targetDb.prepare(`
            SELECT catalog_code, grade_name, display_name, assigned_teacher_id, assigned_sso_uid
            FROM school_class_catalog
            WHERE catalog_code = ? AND active = 1
        `).get(catalogCode);
        if (!entry) {
            return res.status(404).json({ error: '未在全校班级目录中找到该班级' });
        }
        const existingOwner = targetDb.prepare('SELECT id FROM classes WHERE catalog_code = ? AND id != ?').get(catalogCode, classId);
        if (existingOwner) {
            return res.status(409).json({ error: '该班级目录已被其他老师认领' });
        }

        // 认领前必须验证原班级账号（当前登录教师账号）的密码
        const claimPassword = typeof req.body?.password === 'string' ? req.body.password : '';
        if (!claimPassword) {
            return res.status(400).json({
                error: '认领班级前请输入当前账号的登录密码进行身份验证',
                code: 'CLAIM_PASSWORD_REQUIRED'
            });
        }
        const claimLimiterKey = `formal:claimpw:${Number(req.user.id)}`;
        const claimLock = pinRateLimiter.checkLocked(claimLimiterKey);
        if (claimLock.locked) {
            return res.status(429).json({
                error: `密码验证尝试过于频繁，请 ${claimLock.retryAfterSec} 秒后再试`,
                code: 'CLAIM_PASSWORD_LOCKED',
                retryAfterSec: claimLock.retryAfterSec
            });
        }
        const claimUserRow = db.prepare("SELECT password_hash FROM users WHERE id = ? AND role = 'user'").get(Number(req.user.id));
        if (!claimUserRow || !verifyPassword(claimPassword, claimUserRow.password_hash)) {
            pinRateLimiter.recordFailure(claimLimiterKey);
            return res.status(403).json({
                error: '账号密码验证失败，无法认领班级',
                code: 'CLAIM_PASSWORD_INVALID'
            });
        }
        pinRateLimiter.clear(claimLimiterKey);

        if (!isTeacherAuthorizedForCatalog(targetDb, req.user.id, entry)) {
            // 未被预先授权：提交认领申请，交由管理员审核（防止教师随意建班）
            if (req.testSession) {
                return res.status(400).json({ error: '测试模式下不能提交班级认领申请，请退出测试模式后重试', code: 'CLAIM_REQUEST_SANDBOX_FORBIDDEN' });
            }
            const boundRow = targetDb.prepare('SELECT catalog_code FROM classes WHERE id = ?').get(classId);
            if (boundRow?.catalog_code && boundRow.catalog_code !== entry.catalog_code) {
                return res.status(409).json({ error: '您的班级已绑定其他班级目录，如需变更请联系管理员', code: 'CLASS_ALREADY_BOUND' });
            }
            const dupOther = db.prepare(`
                SELECT id FROM class_claim_requests
                WHERE catalog_code = ? AND status = 'pending' AND class_id != ?
                LIMIT 1
            `).get(entry.catalog_code, classId);
            if (dupOther) {
                return res.status(409).json({ error: '该班级目录已有其他老师提交了认领申请，请联系管理员', code: 'CLAIM_REQUEST_CONFLICT' });
            }
            const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 200) : '';
            const requestId = `claim_${crypto.randomBytes(8).toString('hex')}`;
            db.transaction(() => {
                db.prepare("UPDATE class_claim_requests SET status = 'cancelled', reviewed_at_ms = ? WHERE class_id = ? AND status = 'pending'")
                    .run(nowMs, classId);
                db.prepare(`
                    INSERT INTO class_claim_requests (id, class_id, teacher_id, catalog_code, status, note, created_at_ms)
                    VALUES (?, ?, ?, ?, 'pending', ?, ?)
                `).run(requestId, classId, Number(req.user.id), entry.catalog_code, note || null, nowMs);
            })();
            return res.status(202).json({
                success: false,
                status: 'pending_approval',
                code: 'CLAIM_PENDING_APPROVAL',
                requestId,
                catalogCode: entry.catalog_code,
                displayName: entry.display_name,
                message: '认领申请已提交，等待管理员审核通过后生效'
            });
        }

        applyCatalogClaim(targetDb, classId, entry, nowMs);
        if (!req.testSession) {
            db.prepare("UPDATE class_claim_requests SET status = 'superseded', reviewed_at_ms = ? WHERE class_id = ? AND status = 'pending'")
                .run(nowMs, classId);
        }

        res.json({
            success: true,
            catalogCode: entry.catalog_code,
            gradeLabel: entry.grade_name,
            title: entry.display_name
        });
    });

    app.post('/api/teacher/kiosk/pairing-code', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const targetDb = store.db;
        const classId = store.ensureClassId();
        const nowMs = getRequestNow(req).getTime();
        const deviceName = String(req.body?.deviceName || '教室一体机').trim().slice(0, 40) || '教室一体机';
        const expiresAtMs = nowMs + 10 * 60 * 1000;

        let code = '';
        for (let attempt = 0; attempt < 8; attempt += 1) {
            const candidate = String(crypto.randomInt(100000, 1000000));
            const conflict = targetDb.prepare('SELECT code FROM kiosk_pairing_codes WHERE code = ?').get(candidate);
            if (!conflict) {
                code = candidate;
                break;
            }
        }
        if (!code) {
            return res.status(500).json({ error: '生成配对码失败，请重试' });
        }

        targetDb.prepare(`
            DELETE FROM kiosk_pairing_codes
            WHERE expires_at_ms <= ? OR consumed_at_ms IS NOT NULL
        `).run(nowMs - 60 * 60 * 1000);

        targetDb.prepare(`
            INSERT INTO kiosk_pairing_codes (code, class_id, device_name, created_by_teacher_id, expires_at_ms)
            VALUES (?, ?, ?, ?, ?)
        `).run(code, classId, deviceName, req.user.id, expiresAtMs);

        res.json({
            success: true,
            code,
            deviceName,
            expiresAtMs
        });
    });

    app.get('/api/teacher/kiosk/devices', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const targetDb = store.db;
        const classId = store.ensureClassId();
        const rows = targetDb.prepare(`
            SELECT id, device_name, last_seen_at, revoked_at, created_at
            FROM kiosk_devices
            WHERE class_id = ?
            ORDER BY created_at DESC
        `).all(classId);

        res.json({
            success: true,
            devices: rows.map((row) => ({
                id: row.id,
                deviceName: row.device_name,
                lastSeenAt: row.last_seen_at || null,
                revokedAt: row.revoked_at || null,
                active: !row.revoked_at,
                createdAt: row.created_at
            }))
        });
    });

    app.delete('/api/teacher/kiosk/devices/:id', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'owner')) return;
        const store = getRequestDataStore(req);
        const targetDb = store.db;
        const classId = store.ensureClassId();
        const deviceId = String(req.params.id || '');
        const nowMs = getRequestNow(req).getTime();

        const result = targetDb.transaction(() => {
            const upd = targetDb.prepare(`
                UPDATE kiosk_devices
                SET revoked_at = CURRENT_TIMESTAMP
                WHERE id = ? AND class_id = ? AND revoked_at IS NULL
            `).run(deviceId, classId);
            targetDb.prepare(`
                UPDATE kiosk_actor_sessions
                SET revoked_at_ms = ?
                WHERE kiosk_device_id = ? AND class_id = ? AND revoked_at_ms IS NULL
            `).run(nowMs, deviceId, classId);
            return upd;
        })();

        sseHub.disconnectKioskDevice(classId, deviceId, req.testSession?.id || null);
        res.json({ success: true, revoked: result.changes > 0 });
    });

    app.get('/api/teacher/roles', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'rosterManage')) return;
        const store = getRequestDataStore(req);
        const targetDb = store.db;
        const classId = store.ensureClassId();
        res.json({
            success: true,
            roles: listClassRoles(targetDb, classId),
            standardCategories: STANDARD_POINT_CATEGORIES,
            standardScenes: STANDARD_POINT_SCENES
        });
    });

    app.post('/api/teacher/roles', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'rosterManage')) return;
        const store = getRequestDataStore(req);
        const result = upsertClassRole(store.db, store.ensureClassId(), req.body);
        if (!result.ok) {
            return res.status(result.status || 400).json({ error: result.error });
        }
        return res.json({ success: true, role: result.role });
    });

    app.put('/api/teacher/roles/:id', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'rosterManage')) return;
        const store = getRequestDataStore(req);
        const result = upsertClassRole(store.db, store.ensureClassId(), {
            ...(isPlainObject(req.body) ? req.body : {}),
            id: req.params.id
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({ error: result.error });
        }
        return res.json({ success: true, role: result.role });
    });

    app.delete('/api/teacher/roles/:id', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'rosterManage')) return;
        const store = getRequestDataStore(req);
        const result = deleteClassRole(store.db, store.ensureClassId(), req.params.id);
        return res.json({ success: true, deleted: result.deleted });
    });

    app.put('/api/teacher/roles/:id/members', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'rosterManage')) return;
        const store = getRequestDataStore(req);
        const result = setRoleMembers(store.db, store.ensureClassId(), req.params.id, req.body?.enrollmentIds || []);
        if (!result.ok) {
            return res.status(result.status || 400).json({ error: result.error });
        }
        return res.json({ success: true, memberEnrollmentIds: result.memberEnrollmentIds });
    });

    app.get('/api/teacher/ledger/pending', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'pointsWrite')) return;
        const store = getRequestDataStore(req);
        const entries = listPendingLedger(store.db, store.ensureClassId());
        res.json({ success: true, entries });
    });

    app.post('/api/teacher/ledger/approve', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'pointsWrite')) return;
        const store = getRequestDataStore(req);
        const nowMs = getRequestNow(req).getTime();
        const ids = Array.isArray(req.body?.ledgerIds)
            ? req.body.ledgerIds
            : (req.body?.ledgerId ? [req.body.ledgerId] : []);
        const result = approvePendingLedgerEntries({
            db: store.db,
            eventBus,
            classId: store.ensureClassId(),
            ledgerIds: ids,
            teacherUser: {
                ...req.user,
                username: req.classContext?.operatorLabel || req.user?.username
            },
            nowMs,
            testSessionId: req.testSession?.id || null
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({ error: result.error });
        }
        return res.json({ success: true, approved: result.approved });
    });

    app.post('/api/teacher/ledger/reject', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'pointsWrite')) return;
        const store = getRequestDataStore(req);
        const nowMs = getRequestNow(req).getTime();
        const ids = Array.isArray(req.body?.ledgerIds)
            ? req.body.ledgerIds
            : (req.body?.ledgerId ? [req.body.ledgerId] : []);
        const result = rejectPendingLedgerEntries({
            db: store.db,
            classId: store.ensureClassId(),
            ledgerIds: ids,
            teacherUser: {
                ...req.user,
                username: req.classContext?.operatorLabel || req.user?.username
            },
            rejectReason: req.body?.reason || '',
            nowMs
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({ error: result.error, ...(result.code ? { code: result.code } : {}) });
        }
        return res.json({ success: true, rejectedIds: result.rejectedIds });
    });

    app.get('/api/teacher/ledger/officer-recent', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'pointsWrite')) return;
        const store = getRequestDataStore(req);
        const sinceMs = req.query?.sinceMs != null ? Number(req.query.sinceMs) : null;
        const operatorId = typeof req.query?.operatorId === 'string' ? req.query.operatorId.trim() : null;
        const entries = listRecentOfficerLedger(store.db, store.ensureClassId(), {
            sinceMs,
            operatorId,
            limit: Number(req.query?.limit) || 100
        });
        res.json({ success: true, entries });
    });

    app.post('/api/teacher/ledger/revert', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'pointsWrite')) return;
        const store = getRequestDataStore(req);
        const nowMs = getRequestNow(req).getTime();
        const ledgerIds = Array.isArray(req.body?.ledgerIds)
            ? req.body.ledgerIds
            : (req.body?.ledgerId ? [req.body.ledgerId] : []);
        const result = revertLedgerEntries({
            db: store.db,
            eventBus,
            classId: store.ensureClassId(),
            ledgerIds,
            batchId: req.body?.batchId || null,
            teacherUser: {
                ...req.user,
                username: req.classContext?.operatorLabel || req.user?.username
            },
            nowMs,
            testSessionId: req.testSession?.id || null
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({ error: result.error, ...(result.code ? { code: result.code } : {}) });
        }
        return res.json({
            success: true,
            reverted: result.reverted,
            ...(result.alreadyReverted ? { alreadyReverted: true, idempotent: true } : {})
        });
    });

    app.get('/api/teacher/students/pins', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'rosterManage')) return;
        const store = getRequestDataStore(req);
        const targetDb = store.db;
        const classId = store.ensureClassId();
        const rows = targetDb.prepare(`
            SELECT
                ce.id AS enrollment_id,
                ce.student_account_id,
                ce.group_id,
                sa.name,
                sa.student_no,
                ce.pin_hash,
                ce.must_change_pin
            FROM class_enrollments ce
            INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
            WHERE ce.class_id = ? AND ce.status = 'active'
            ORDER BY ce.rowid ASC
        `).all(classId);

        const roleStmt = targetDb.prepare(`
            SELECT cr.id, cr.name
            FROM enrollment_roles er
            INNER JOIN class_roles cr ON cr.id = er.role_id
            WHERE er.enrollment_id = ?
        `);

        res.json({
            success: true,
            students: rows.map((row) => ({
                enrollmentId: row.enrollment_id,
                studentAccountId: row.student_account_id,
                name: row.name,
                studentNo: row.student_no || '',
                groupId: row.group_id || '',
                hasPin: Boolean(row.pin_hash),
                mustChangePin: Boolean(row.must_change_pin),
                roles: roleStmt.all(row.enrollment_id)
            }))
        });
    });

    app.post('/api/teacher/students/:enrollmentId/pin', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'rosterManage')) return;
        const store = getRequestDataStore(req);
        const targetDb = store.db;
        const classId = store.ensureClassId();
        const enrollmentId = String(req.params.enrollmentId || '');
        const isRandom = req.body?.random === true;
        const pin = isRandom
            ? String(crypto.randomInt(100000, 1000000))
            : String(req.body?.pin || '').trim();
        const nowMs = getRequestNow(req).getTime();

        if (!isValidPinFormat(pin)) {
            return res.status(400).json({ error: 'PIN 必须为 4~6 位数字' });
        }

        const row = targetDb.prepare(`
            SELECT ce.id, ce.student_account_id, sa.name
            FROM class_enrollments ce
            INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
            WHERE ce.id = ? AND ce.class_id = ? AND ce.status = 'active'
            LIMIT 1
        `).get(enrollmentId, classId);

        if (!row) {
            return res.status(404).json({ error: '未找到本班在籍学生' });
        }

        const pinHash = hashPassword(pin);
        const mustChangePin = req.body?.mustChangePin === false ? 0 : 1;
        targetDb.transaction(() => {
            targetDb.prepare('UPDATE class_enrollments SET pin_hash = ?, must_change_pin = ? WHERE id = ? AND class_id = ?')
                .run(pinHash, mustChangePin, row.id, classId);
            revokeSessionsForEnrollment(targetDb, row.id, nowMs);
        })();
        pinRateLimiter.clearByEnrollment(row.id, req.testSession?.id || null);

        res.json({
            success: true,
            enrollmentId: row.id,
            name: row.name,
            mustChangePin: Boolean(mustChangePin),
            ...(isRandom ? { pin } : {})
        });
    });

    app.post('/api/teacher/students/pins/batch', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'rosterManage')) return;
        const store = getRequestDataStore(req);
        const targetDb = store.db;
        const classId = store.ensureClassId();
        const nowMs = getRequestNow(req).getTime();
        if (req.body?.mode === 'fixed' || (typeof req.body?.pin === 'string' && req.body.pin.trim() !== '')) {
            return res.status(400).json({
                error: '出于账号安全考虑，已停用全班统一初始 PIN，请使用逐人随机生成 6 位独立激活 PIN',
                code: 'SHARED_INITIAL_PIN_FORBIDDEN'
            });
        }
        const onlyUnset = req.body?.onlyUnset === true;
        const targetIds = Array.isArray(req.body?.enrollmentIds)
            ? new Set(req.body.enrollmentIds.map(String))
            : null;

        const rows = targetDb.prepare(`
            SELECT ce.id AS enrollment_id, ce.student_account_id, sa.name, ce.pin_hash
            FROM class_enrollments ce
            INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
            WHERE ce.class_id = ? AND ce.status = 'active'
            ORDER BY ce.rowid ASC
        `).all(classId);

        const targets = rows.filter((row) => {
            if (targetIds && !targetIds.has(row.enrollment_id)) return false;
            if (onlyUnset && row.pin_hash) return false;
            return true;
        });

        const credentials = [];

        targetDb.transaction(() => {
            const updateStmt = targetDb.prepare('UPDATE class_enrollments SET pin_hash = ?, must_change_pin = 1 WHERE id = ? AND class_id = ?');
            for (const row of targets) {
                const plainPin = String(crypto.randomInt(100000, 1000000));
                const nextHash = hashPassword(plainPin);
                updateStmt.run(nextHash, row.enrollment_id, classId);
                revokeSessionsForEnrollment(targetDb, row.enrollment_id, nowMs);
                pinRateLimiter.clearByEnrollment(row.enrollment_id, req.testSession?.id || null);
                credentials.push({
                    enrollmentId: row.enrollment_id,
                    name: row.name,
                    pin: plainPin
                });
            }
        })();

        res.json({
            success: true,
            updatedCount: credentials.length,
            credentials
        });
    });

    app.get('/api/teacher/enrollments/pending', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'rosterManage')) return;
        const store = getRequestDataStore(req);
        const targetDb = store.db;
        const classId = store.ensureClassId();
        const rows = targetDb.prepare(`
            SELECT ce.id AS enrollment_id, ce.joined_at, sa.name, sa.student_no, sa.sso_uid, sa.last_sso_catalog_code
            FROM class_enrollments ce
            INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
            WHERE ce.class_id = ? AND ce.status = 'pending'
            ORDER BY ce.joined_at ASC
        `).all(classId);

        res.json({
            success: true,
            pending: rows.map((row) => ({
                enrollmentId: row.enrollment_id,
                name: row.name,
                studentNo: row.student_no || '',
                ssoUid: row.sso_uid || '',
                catalogCode: row.last_sso_catalog_code || '',
                joinedAt: row.joined_at
            }))
        });
    });

    app.post('/api/teacher/enrollments/:id/approve', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'rosterManage')) return;
        const store = getRequestDataStore(req);
        const targetDb = store.db;
        const classId = store.ensureClassId();
        const enrollmentId = String(req.params.id || '');
        const nowMs = getRequestNow(req).getTime();

        const row = targetDb.prepare(`
            SELECT ce.id, ce.profile_json, sa.name, sa.student_no
            FROM class_enrollments ce
            INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
            WHERE ce.id = ? AND ce.class_id = ? AND ce.status = 'pending'
            LIMIT 1
        `).get(enrollmentId, classId);

        if (!row) {
            return res.status(404).json({ error: '未找到待确认的入班申请' });
        }

        const activeCount = Number(
            targetDb.prepare("SELECT COUNT(*) AS count FROM class_enrollments WHERE class_id = ? AND status = 'active'").get(classId)?.count
        ) || 0;
        const profile = parseJsonSafe(row.profile_json, {}) || {};
        if (profile.legacyId === undefined) {
            profile.legacyId = row.id;
            profile.legacyIdType = 'string';
            profile.hasId = true;
        }
        profile.hasName = true;
        profile.hasZizai = true;
        profile.hasBalance = true;
        profile.hasPenalty = true;
        profile.sortOrder = activeCount;
        if (req.body?.groupId) {
            profile.hasGroup = true;
            profile.groupValueType = 'string';
        }

        targetDb.transaction(() => {
            targetDb.prepare(`
                UPDATE class_enrollments
                SET status = 'active',
                    group_id = COALESCE(?, group_id),
                    dorm_id = COALESCE(?, dorm_id),
                    profile_json = ?,
                    archived_at = NULL
                WHERE id = ?
            `).run(
                req.body?.groupId ? String(req.body.groupId) : null,
                req.body?.dormId ? String(req.body.dormId) : null,
                JSON.stringify(profile),
                row.id
            );
            updateDomainFlag(targetDb, classId, 'hasStudents', true);
            bumpClassMetaUpdatedAt(targetDb, classId, nowMs);
        })();

        sseHub.broadcastStateUpdate(classId, 'roster', {}, req.testSession?.id || null);
        res.json({ success: true, enrollmentId: row.id, name: row.name });
    });

    app.post('/api/teacher/enrollments/:id/reject', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'rosterManage')) return;
        const store = getRequestDataStore(req);
        const targetDb = store.db;
        const classId = store.ensureClassId();
        const result = targetDb.prepare(`
            DELETE FROM class_enrollments
            WHERE id = ? AND class_id = ? AND status = 'pending'
        `).run(String(req.params.id || ''), classId);
        res.json({ success: true, deleted: result.changes > 0 });
    });

    app.get('/api/teacher/messages', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'messagesModerate')) return;
        const store = getRequestDataStore(req);
        const targetDb = store.db;
        const classId = store.ensureClassId();
        const messages = readPluginValue(targetDb, classId, 'official.message-board', 'messages', []);
        const list = (Array.isArray(messages) ? messages : []).map((msg) => ({
            ...msg,
            status: msg?.status || 'approved'
        }));
        res.json({ success: true, messages: list });
    });

    app.post('/api/teacher/messages/:id/moderate', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'messagesModerate')) return;
        const store = getRequestDataStore(req);
        const targetDb = store.db;
        const classId = store.ensureClassId();
        const nowMs = getRequestNow(req).getTime();
        const action = String(req.body?.action || '').trim();
        if (!['approve', 'reject', 'delete'].includes(action)) {
            return res.status(400).json({ error: '无效的审核操作' });
        }

        const targetId = String(req.params.id || '');
        const messages = readPluginValue(targetDb, classId, 'official.message-board', 'messages', []);
        const list = Array.isArray(messages) ? [...messages] : [];
        const idx = list.findIndex((item) => String(item?.id) === targetId);
        if (idx === -1) {
            return res.status(404).json({ error: '未找到对应留言' });
        }

        const targetMsg = list[idx];
        let nextList;
        if (action === 'delete') {
            nextList = list.filter((_, i) => i !== idx);
        } else {
            const nextStatus = action === 'approve' ? 'approved' : 'rejected';
            nextList = list.map((item, i) => (
                i === idx
                    ? { ...item, status: nextStatus, moderatedAtMs: nowMs, moderatedBy: req.classContext?.operatorLabel || req.user.username }
                    : item
            ));
        }

        targetDb.transaction(() => {
            upsertPluginStorageValue(targetDb, classId, 'official.message-board', 'messages', nextList);
            bumpClassMetaUpdatedAt(targetDb, classId, nowMs);
        })();

        sseHub.broadcastStateUpdate(classId, 'messages', {}, req.testSession?.id || null);
        if (action === 'approve') {
            sseHub.broadcastHonorPopup(classId, {
                title: `${targetMsg.studentName || '同学'} 留言上墙`,
                subtitle: String(targetMsg.content || '').slice(0, 60),
                studentName: targetMsg.studentName || '',
                tone: 'info'
            }, req.testSession?.id || null);
        }

        res.json({ success: true, action });
    });

    app.get('/api/teacher/whispers', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'messagesModerate')) return;
        const store = getRequestDataStore(req);
        const targetDb = store.db;
        const classId = store.ensureClassId();
        const rows = targetDb.prepare(`
            SELECT id, enrollment_id, student_name, content, teacher_reply, replied_at_ms, read_at_ms, created_at_ms
            FROM class_whispers
            WHERE class_id = ?
            ORDER BY created_at_ms DESC
            LIMIT 200
        `).all(classId);

        res.json({
            success: true,
            whispers: rows.map((row) => ({
                id: row.id,
                enrollmentId: row.enrollment_id,
                studentName: row.student_name,
                content: row.content,
                teacherReply: row.teacher_reply || null,
                repliedAtMs: row.replied_at_ms || null,
                readAtMs: row.read_at_ms || null,
                createdAtMs: Number(row.created_at_ms) || 0
            }))
        });
    });

    app.post('/api/teacher/whispers/:id/reply', authMiddleware, userMiddleware, resolveTestSessionMiddleware, (req, res) => {
        if (!requireClassPermission(req, res, 'messagesModerate')) return;
        const store = getRequestDataStore(req);
        const targetDb = store.db;
        const classId = store.ensureClassId();
        const nowMs = getRequestNow(req).getTime();
        const reply = String(req.body?.reply || '').trim().slice(0, 500);
        if (!reply) {
            return res.status(400).json({ error: '回复内容不能为空' });
        }

        const result = targetDb.prepare(`
            UPDATE class_whispers
            SET teacher_reply = ?, replied_at_ms = ?, read_at_ms = COALESCE(read_at_ms, ?)
            WHERE id = ? AND class_id = ?
        `).run(reply, nowMs, nowMs, String(req.params.id || ''), classId);

        if (result.changes === 0) {
            return res.status(404).json({ error: '未找到悄悄话记录' });
        }
        res.json({ success: true, repliedAtMs: nowMs });
    });

    // ==================== C. 教室一体机端 API (/api/kiosk/*) ====================

    app.post('/api/kiosk/pair', resolveOptionalSandboxForTerminal, (req, res) => {
        const targetDb = getTargetDb(req);
        const nowMs = getRequestNowMs(req);
        const envScope = getEnvLimiterScope(req);
        const pairingKey = `${envScope}:pair:${getClientIp(req)}`;
        const pairLock = pairingRateLimiter.checkLocked(pairingKey);
        if (pairLock.locked) {
            return res.status(429).json({
                error: `配对码尝试过于频繁，请 ${pairLock.retryAfterSec} 秒后再试`,
                code: 'PAIRING_RATE_LIMITED',
                retryAfterSec: pairLock.retryAfterSec
            });
        }

        const code = String(req.body?.code || '').trim();
        if (!/^\d{6}$/.test(code)) {
            const fail = pairingRateLimiter.recordFailure(pairingKey);
            return res.status(400).json({
                error: '请输入 6 位数字配对码',
                code: 'INVALID_PAIRING_CODE',
                ...(fail.locked ? { retryAfterSec: fail.retryAfterSec } : {})
            });
        }

        const customDeviceName = typeof req.body?.deviceName === 'string' && req.body.deviceName.trim()
            ? req.body.deviceName.trim().slice(0, 40)
            : '';

        let paired = null;
        let pairError = null;

        targetDb.transaction(() => {
            const row = targetDb.prepare(`
                SELECT kpc.code, kpc.class_id, kpc.device_name, kpc.expires_at_ms, kpc.consumed_at_ms, c.title AS class_title
                FROM kiosk_pairing_codes kpc
                INNER JOIN classes c ON c.id = kpc.class_id
                WHERE kpc.code = ?
                LIMIT 1
            `).get(code);

            if (!row || row.consumed_at_ms != null || Number(row.expires_at_ms) <= nowMs) {
                pairError = { status: 400, code: 'PAIRING_CODE_INVALID', error: '配对码无效或已过期，请在教师端重新生成' };
                return;
            }

            const consumeRes = targetDb.prepare(`
                UPDATE kiosk_pairing_codes
                SET consumed_at_ms = ?
                WHERE code = ? AND consumed_at_ms IS NULL
            `).run(nowMs, code);
            if (consumeRes.changes === 0) {
                pairError = { status: 409, code: 'PAIRING_CODE_USED', error: '配对码已被使用' };
                return;
            }

            const deviceId = `kiosk_${crypto.randomBytes(10).toString('hex')}`;
            const rawToken = `kd_${crypto.randomBytes(24).toString('hex')}`;
            const finalDeviceName = customDeviceName || row.device_name || '教室一体机';

            targetDb.prepare(`
                INSERT INTO kiosk_devices (id, class_id, device_name, token_hash, last_seen_at)
                VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
            `).run(deviceId, row.class_id, finalDeviceName, hashToken(rawToken));

            paired = {
                deviceId,
                deviceName: finalDeviceName,
                classId: row.class_id,
                classTitle: row.class_title,
                rawToken
            };
        })();

        if (pairError) {
            pairingRateLimiter.recordFailure(pairingKey);
            return res.status(pairError.status).json({ error: pairError.error, code: pairError.code });
        }

        pairingRateLimiter.clear(pairingKey);
        setKioskAuthCookie(req, res, paired.rawToken);
        if (!req.testSession) {
            clearAccessAuthCookie(req, res);
        }
        clearStudentAuthCookie(req, res);
        res.set('Cache-Control', 'no-store');
        return res.json({
            success: true,
            deviceId: paired.deviceId,
            deviceName: paired.deviceName,
            classId: paired.classId,
            classTitle: paired.classTitle
        });
    });

    app.post('/api/kiosk/unpair', resolveOptionalSandboxForTerminal, kioskDeviceMiddleware, (req, res) => {
        const targetDb = getTargetDb(req);
        const nowMs = getRequestNowMs(req);
        targetDb.transaction(() => {
            targetDb.prepare('UPDATE kiosk_devices SET revoked_at = CURRENT_TIMESTAMP WHERE id = ?').run(req.kioskDevice.id);
            targetDb.prepare('UPDATE kiosk_actor_sessions SET revoked_at_ms = ? WHERE kiosk_device_id = ? AND revoked_at_ms IS NULL')
                .run(nowMs, req.kioskDevice.id);
        })();
        clearKioskAuthCookie(req, res);
        sseHub.disconnectKioskDevice(req.kioskClass.id, req.kioskDevice.id, req.testSession?.id || null);
        res.json({ success: true });
    });

    app.get('/api/kiosk/state', resolveOptionalSandboxForTerminal, kioskDeviceMiddleware, (req, res) => {
        const targetDb = getTargetDb(req);
        const classId = req.kioskClass.id;
        const nowDate = new Date(getRequestNowMs(req));
        const config = req.kioskClass.config || {};
        const sys = isPlainObject(config.systemConfig) ? config.systemConfig : {};

        const enrollments = targetDb.prepare(`
            SELECT ce.id AS enrollment_id, ce.group_id, ce.zizai, ce.balance, sa.name, ce.pin_hash
            FROM class_enrollments ce
            INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
            WHERE ce.class_id = ? AND ce.status = 'active'
            ORDER BY ce.rowid ASC
        `).all(classId);

        const roleMembers = targetDb.prepare(`
            SELECT er.enrollment_id, cr.id AS role_id, cr.name AS role_name
            FROM enrollment_roles er
            INNER JOIN class_roles cr ON cr.id = er.role_id
            WHERE cr.class_id = ?
        `).all(classId);
        const rolesByEnrollment = new Map();
        roleMembers.forEach((rm) => {
            if (!rolesByEnrollment.has(rm.enrollment_id)) rolesByEnrollment.set(rm.enrollment_id, []);
            rolesByEnrollment.get(rm.enrollment_id).push({ id: rm.role_id, name: rm.role_name });
        });

        // Honor board: strictly positive recognition only, no penalty rankings or bottom lists
        const honorBoard = [...enrollments]
            .sort((a, b) => (Number(b.zizai) || 0) - (Number(a.zizai) || 0))
            .slice(0, 10)
            .map((row, idx) => ({
                rank: idx + 1,
                enrollmentId: row.enrollment_id,
                name: row.name,
                groupId: row.group_id || '',
                zizai: Number(row.zizai) || 0
            }));

        const roster = enrollments.map((row) => {
            const roles = rolesByEnrollment.get(row.enrollment_id) || [];
            return {
                enrollmentId: row.enrollment_id,
                name: row.name,
                groupId: row.group_id || '',
                hasPin: Boolean(row.pin_hash),
                isOfficer: roles.length > 0,
                roles
            };
        });

        const attendanceRecords = readPluginValue(targetDb, classId, 'official.attendance', 'records', {});
        const dateKey = getLocalDateStr(nowDate.getTime());
        const currentSession = attendanceHelpers.getCurrentAttendanceSession(config, nowDate);
        const todayDayRecords = isPlainObject(attendanceRecords?.[dateKey]) ? attendanceRecords[dateKey] : {};
        let checkedInCount = 0;
        let okCount = 0;
        let lateCount = 0;
        const checkedInByName = {};

        if (currentSession) {
            enrollments.forEach((row) => {
                const rec = todayDayRecords?.[row.name]?.[currentSession.id];
                if (rec && (rec.status === 'ok' || rec.status === 'late')) {
                    checkedInCount += 1;
                    if (rec.status === 'late') lateCount += 1;
                    else okCount += 1;
                    checkedInByName[row.name] = {
                        status: rec.status,
                        checkTime: rec.checkTime || ''
                    };
                }
            });
        }

        const { publicPenaltyFeed, entries: publicFeed } = listPublicLedger({
            db: targetDb,
            classId,
            viewer: { terminalType: 'kiosk' },
            limit: 25
        });

        const rawMessages = readPluginValue(targetDb, classId, 'official.message-board', 'messages', []);
        const publicMessages = (Array.isArray(rawMessages) ? rawMessages : [])
            .filter(isMessageVisibleOnBoard)
            .slice(0, 15)
            .map((m) => ({
                id: m.id,
                studentName: m.studentName || '匿名同学',
                content: m.content || '',
                date: m.date || '',
                time: m.time || ''
            }));
        const teacherMessages = readPluginValue(targetDb, classId, 'official.message-board', 'teacherMessages', []);
        const quotes = readPluginValue(targetDb, classId, 'core', 'quotes', []);

        const countdownEvents = (Array.isArray(config.countdownEvents) ? config.countdownEvents : [])
            .filter((item) => item && item.name && item.date)
            .slice(0, 6);
        const terminalCaps = resolveTerminalCapabilities({
            terminalMode: req.kioskClass.terminalMode,
            allowKioskSelfService: req.kioskClass.allowKioskSelfService,
            allowKioskCheckin: sys.allowKioskCheckin !== false
        });
        const customRegisterCards = buildKioskCustomRegisterCards(targetDb, classId, nowDate.getTime());

        res.json({
            success: true,
            device: {
                id: req.kioskDevice.id,
                deviceName: req.kioskDevice.deviceName
            },
            class: {
                id: req.kioskClass.id,
                title: req.kioskClass.title,
                gradeLabel: req.kioskClass.gradeLabel || '',
                terminalMode: terminalCaps.terminalMode,
                kioskOfficerEnabled: terminalCaps.kioskOfficerEnabled,
                allowKioskSelfService: terminalCaps.kioskSelfServiceEnabled,
                allowKioskCheckin: terminalCaps.kioskCheckinEnabled,
                publicPenaltyFeed,
                petEnabled: sys.enabledFeatures?.pet === true,
                playlist: normalizePlaylist(req.kioskClass.kioskPlaylist),
                scoreNames: {
                    bonus: sys.scoreNames?.bonus || '自在值',
                    penalty: sys.scoreNames?.penalty || '不自在值'
                },
                groups: Array.isArray(sys.organization?.groups) ? sys.organization.groups : [],
                dorms: Array.isArray(sys.organization?.dorms) ? sys.organization.dorms : []
            },
            honorBoard,
            roster,
            attendance: {
                dateKey,
                currentSession: currentSession
                    ? {
                        id: currentSession.id,
                        name: currentSession.name,
                        start: currentSession.start,
                        end: currentSession.end,
                        lateTime: currentSession.lateTime,
                        isLateNow: currentSession.isLateNow
                    }
                    : null,
                totalCount: enrollments.length,
                checkedInCount,
                okCount,
                lateCount,
                checkedInByName
            },
            feed: publicFeed,
            board: {
                qiwu: qiwu.board(targetDb, classId),
                countdownEvents,
                scheduleNotes: isPlainObject(config.scheduleNotes) ? config.scheduleNotes : {},
                teacherMessages: Array.isArray(teacherMessages) ? teacherMessages.slice(0, 5) : [],
                publicMessages,
                quoteOfToday: getTodayQuote(quotes.length ? quotes : sys.quotes, nowDate)
            },
            runtime: getServerRuntimeInfo(),
            customRegisterCards,
            nowMs: nowDate.getTime()
        });
    });

    app.get('/api/kiosk/events', resolveOptionalSandboxForTerminal, kioskDeviceMiddleware, (req, res) => {
        sseHub.attachClient({
            req,
            res,
            classId: req.kioskClass.id,
            terminalType: 'kiosk',
            deviceId: req.kioskDevice.id,
            testSessionId: req.testSession?.id || null
        });
    });

    app.post('/api/kiosk/attendance/check-in', resolveOptionalSandboxForTerminal, kioskDeviceMiddleware, (req, res) => {
        const targetDb = getTargetDb(req);
        const now = new Date(getRequestNowMs(req));
        const sys = isPlainObject(req.kioskClass.config?.systemConfig) ? req.kioskClass.config.systemConfig : {};
        if (sys.allowKioskCheckin === false) {
            return res.status(403).json({
                error: '班主任已关闭一体机免密考勤打卡',
                code: 'KIOSK_CHECKIN_DISABLED'
            });
        }

        let studentName = typeof req.body?.studentName === 'string' ? req.body.studentName.trim() : '';
        if (!studentName && req.body?.enrollmentId) {
            const row = targetDb.prepare(`
                SELECT sa.name
                FROM class_enrollments ce
                INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
                WHERE ce.id = ? AND ce.class_id = ? AND ce.status = 'active'
            `).get(String(req.body.enrollmentId), req.kioskClass.id);
            studentName = row?.name || '';
        }
        if (!studentName) {
            return res.status(400).json({ error: '请选择打卡学生' });
        }

        const compatStore = createV2CompatStore({
            db: targetDb,
            userId: req.kioskClass.ownerTeacherId,
            classId: req.kioskClass.id,
            mode: req.testSession ? 'test' : 'formal',
            testSessionId: req.testSession?.id || null,
            eventBus,
            operatorContext: {
                operatorType: 'kiosk_plugin',
                operatorId: req.kioskDevice.id,
                operatorLabel: `${req.kioskDevice.deviceName}（免密打卡）`
            }
        });

        const result = attendanceHelpers.performStudentCheckIn({
            store: compatStore,
            studentName,
            now,
            operatorContext: {
                operatorType: 'kiosk_plugin',
                operatorId: req.kioskDevice.id,
                operatorLabel: `${req.kioskDevice.deviceName}（免密打卡）`
            }
        });

        if (!result.ok) {
            return res.status(result.status || 400).json({ error: result.error, code: result.code });
        }

        return res.json({
            success: true,
            checkIn: result.checkIn
        });
    });

    app.post('/api/kiosk/actor/unlock', resolveOptionalSandboxForTerminal, kioskDeviceMiddleware, (req, res) => {
        const targetDb = getTargetDb(req);
        const nowMs = getRequestNowMs(req);
        const classId = req.kioskClass.id;
        const scope = req.body?.scope === 'self_service' ? 'self_service' : 'officer';
        const enrollmentId = String(req.body?.enrollmentId || '').trim();
        const pin = String(req.body?.pin || '').trim();

        if (!enrollmentId) {
            return res.status(400).json({ error: '请选择操作人姓名' });
        }

        const terminalCaps = resolveTerminalCapabilities({
            terminalMode: req.kioskClass.terminalMode,
            allowKioskSelfService: req.kioskClass.allowKioskSelfService
        });
        if (scope === 'officer' && !terminalCaps.kioskOfficerEnabled) {
            return res.status(403).json({
                error: '本班当前为纯平板协同模式，已关闭一体机班委抽屉',
                code: 'KIOSK_OFFICER_DISABLED'
            });
        }
        if (scope === 'self_service' && !terminalCaps.kioskSelfServiceEnabled) {
            return res.status(403).json({
                error: terminalCaps.terminalMode === 'tablet_first'
                    ? '本班当前为纯平板协同模式，已关闭一体机学生自助窗口'
                    : '班主任未开启一体机学生自助窗口',
                code: 'KIOSK_SELF_SERVICE_DISABLED'
            });
        }

        const pinCheck = verifyPinWithRateLimit({
            db: targetDb,
            scope: `kiosk_${scope}`,
            classId,
            enrollmentId,
            pin,
            req,
            nowMs
        });
        if (!pinCheck.ok) {
            return res.status(pinCheck.status).json({
                error: pinCheck.error,
                code: pinCheck.code,
                ...(pinCheck.retryAfterSec ? { retryAfterSec: pinCheck.retryAfterSec } : {})
            });
        }

        if (pinCheck.enrollment.must_change_pin) {
            return res.status(403).json({
                error: '当前仍为初始 PIN 码，请先修改个人 PIN 后再解锁',
                code: 'PIN_CHANGE_REQUIRED'
            });
        }

        let roles = [];
        if (scope === 'officer') {
            roles = getOfficerRolesWithQuota(targetDb, classId, enrollmentId, nowMs);
            if (roles.length === 0) {
                return res.status(403).json({
                    error: '该同学未被授予班委或课代表登记岗位',
                    code: 'OFFICER_ROLE_REQUIRED'
                });
            }
        }

        const actorSession = createKioskActorSession({
            db: targetDb,
            kioskDeviceId: req.kioskDevice.id,
            classId,
            enrollmentId,
            actorScope: scope,
            nowMs
        });

        res.set('Cache-Control', 'no-store');
        return res.json({
            success: true,
            scope,
            actorToken: actorSession.actorToken,
            idleTimeoutMs: actorSession.idleTimeoutMs,
            expiresAtMs: actorSession.expiresAtMs,
            student: {
                enrollmentId,
                name: pinCheck.enrollment.student_name
            },
            roles
        });
    });

    app.post('/api/kiosk/actor/change-pin', resolveOptionalSandboxForTerminal, kioskDeviceMiddleware, (req, res) => {
        const targetDb = getTargetDb(req);
        const nowMs = getRequestNowMs(req);
        const classId = req.kioskClass.id;
        const enrollmentId = String(req.body?.enrollmentId || '').trim();
        const currentPin = String(req.body?.currentPin || '').trim();
        const newPin = String(req.body?.newPin || '').trim();

        if (!enrollmentId) {
            return res.status(400).json({ error: '请选择学生姓名' });
        }
        if (!isValidPinFormat(newPin)) {
            return res.status(400).json({ error: '新 PIN 码必须为 4~6 位数字', code: 'INVALID_PIN_FORMAT' });
        }

        const pinCheck = verifyPinWithRateLimit({
            db: targetDb,
            scope: 'kiosk_change_pin',
            classId,
            enrollmentId,
            pin: currentPin,
            req,
            nowMs
        });
        if (!pinCheck.ok) {
            return res.status(pinCheck.status).json({
                error: pinCheck.error,
                code: pinCheck.code,
                ...(pinCheck.retryAfterSec ? { retryAfterSec: pinCheck.retryAfterSec } : {})
            });
        }

        if (newPin === currentPin) {
            return res.status(400).json({ error: '新 PIN 码不能与当前初始 PIN 码相同', code: 'PIN_SAME_AS_CURRENT' });
        }

        const nextHash = hashPassword(newPin);
        targetDb.transaction(() => {
            targetDb.prepare('UPDATE class_enrollments SET pin_hash = ?, must_change_pin = 0 WHERE id = ? AND class_id = ?')
                .run(nextHash, enrollmentId, classId);
            revokeSessionsForEnrollment(targetDb, enrollmentId, nowMs);
        })();
        pinRateLimiter.clearByEnrollment(enrollmentId, req.testSession?.id || null);

        return res.json({
            success: true,
            mustChangePin: false,
            enrollmentId
        });
    });

    app.post('/api/kiosk/actor/lock', resolveOptionalSandboxForTerminal, kioskDeviceMiddleware, (req, res) => {
        const targetDb = getTargetDb(req);
        const nowMs = getRequestNowMs(req);
        const rawActorToken = getKioskActorTokenFromRequest(req) || (typeof req.body?.actorToken === 'string' ? req.body.actorToken.trim() : '');
        if (rawActorToken) {
            targetDb.prepare(`
                UPDATE kiosk_actor_sessions
                SET revoked_at_ms = ?
                WHERE token_hash = ? AND kiosk_device_id = ? AND revoked_at_ms IS NULL
            `).run(nowMs, hashToken(rawActorToken), req.kioskDevice.id);
        }
        res.json({ success: true });
    });

    app.post('/api/kiosk/officer/points/adjust', resolveOptionalSandboxForTerminal, kioskDeviceMiddleware, requireKioskActorMiddleware('officer'), (req, res) => {
        const targetDb = getTargetDb(req);
        const nowMs = getRequestNowMs(req);
        const result = submitOfficerPointAdjustment({
            db: targetDb,
            eventBus,
            classId: req.kioskClass.id,
            actorEnrollment: req.kioskActor,
            roleId: req.body?.roleId || req.kioskActor.roles[0]?.id,
            targetEnrollmentIds: req.body?.targetEnrollmentIds,
            delta: req.body?.delta,
            category: req.body?.category,
            subCategory: req.body?.subCategory,
            scene: req.body?.scene || '班级',
            reason: req.body?.reason,
            terminalType: 'kiosk',
            idempotencyKey: req.headers['idempotency-key'] || req.body?.idempotencyKey || null,
            nowMs,
            testSessionId: req.testSession?.id || null
        });

        if (!result.ok) {
            return res.status(result.status || 400).json({ error: result.error, code: result.code });
        }
        return res.json({ success: true, ...result });
    });

    app.get('/api/kiosk/officer/my-logs', resolveOptionalSandboxForTerminal, kioskDeviceMiddleware, requireKioskActorMiddleware('officer'), (req, res) => {
        const targetDb = getTargetDb(req);
        const nowMs = getRequestNowMs(req);
        const d = new Date(nowMs);
        const dayStartMs = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
        const entries = listRecentOfficerLedger(targetDb, req.kioskClass.id, {
            sinceMs: dayStartMs,
            operatorId: req.kioskActor.enrollmentId,
            limit: 60
        });
        const roles = getOfficerRolesWithQuota(targetDb, req.kioskClass.id, req.kioskActor.enrollmentId, nowMs);
        res.json({ success: true, entries, roles });
    });

    app.post('/api/kiosk/officer/attendance/record', resolveOptionalSandboxForTerminal, kioskDeviceMiddleware, requireKioskActorMiddleware('officer'), (req, res) => {
        const targetDb = getTargetDb(req);
        const now = new Date(getRequestNowMs(req));
        const hasAttPerm = req.kioskActor.roles.some((role) => role.capabilities?.canRecordAttendance === true);
        if (!hasAttPerm) {
            return res.status(403).json({ error: '当前班委岗位未开启考勤点名权', code: 'OFFICER_ATTENDANCE_FORBIDDEN' });
        }

        const role = req.kioskActor.roles.find((r) => r.capabilities?.canRecordAttendance) || req.kioskActor.roles[0];
        const compatStore = createV2CompatStore({
            db: targetDb,
            userId: req.kioskClass.ownerTeacherId,
            classId: req.kioskClass.id,
            mode: req.testSession ? 'test' : 'formal',
            testSessionId: req.testSession?.id || null,
            eventBus,
            operatorContext: {
                operatorType: 'student_officer',
                operatorId: req.kioskActor.enrollmentId,
                operatorLabel: `${role.name}-${req.kioskActor.studentName}（一体机登记）`
            }
        });

        const result = attendanceHelpers.recordOfficerAttendance({
            store: compatStore,
            sessionId: req.body?.sessionId || null,
            items: resolveAttendanceItemsWithNames(targetDb, req.kioskClass.id, req.body?.items),
            now,
            operatorContext: {
                operatorType: 'student_officer',
                operatorId: req.kioskActor.enrollmentId,
                operatorLabel: `${role.name}-${req.kioskActor.studentName}（一体机登记）`
            }
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({ error: result.error, code: result.code });
        }
        return res.json({ success: true, ...result });
    });

    app.get('/api/kiosk/self-service/me', resolveOptionalSandboxForTerminal, kioskDeviceMiddleware, requireKioskActorMiddleware('self_service'), (req, res) => {
        const targetDb = getTargetDb(req);
        const nowMs = getRequestNowMs(req);
        const classId = req.kioskClass.id;
        const enrollmentRow = targetDb.prepare(`
            SELECT ce.id, ce.student_account_id, ce.zizai, ce.penalty, ce.balance, ce.profile_json, sa.name
            FROM class_enrollments ce
            INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
            WHERE ce.id = ? AND ce.class_id = ?
        `).get(req.kioskActor.enrollmentId, classId);

        const sys = isPlainObject(req.kioskClass.config?.systemConfig) ? req.kioskClass.config.systemConfig : {};
        const petEnabled = sys.enabledFeatures?.pet === true;
        const treasureData = buildTreasureSnapshotForStudent(targetDb, classId, enrollmentRow);
        const pet = petEnabled ? readStudentPetState(targetDb, classId, enrollmentRow, nowMs) : null;

        res.json({
            success: true,
            student: {
                enrollmentId: enrollmentRow.id,
                name: enrollmentRow.name,
                zizai: Number(enrollmentRow.zizai) || 0,
                penalty: Number(enrollmentRow.penalty) || 0,
                balance: Number(enrollmentRow.balance) || 0
            },
            petEnabled,
            pet,
            approvalRequired: qiwu.enabled(targetDb, classId).includes('orders'),
            ...treasureData
        });
    });

    app.post('/api/kiosk/self-service/treasures/redeem', resolveOptionalSandboxForTerminal, kioskDeviceMiddleware, requireKioskActorMiddleware('self_service'), (req, res) => {
        const targetDb = getTargetDb(req);
        const nowMs = getRequestNowMs(req);
        const result = qiwu.redeemOrQueue({
            db: targetDb,
            eventBus,
            classId: req.kioskClass.id,
            enrollmentId: req.kioskActor.enrollmentId,
            itemId: req.body?.itemId,
            terminalType: 'kiosk',
            idempotencyKey: req.headers['idempotency-key'] || req.body?.idempotencyKey || null,
            nowMs,
            testSessionId: req.testSession?.id || null
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({ error: result.error, code: result.code });
        }
        return res.json({ success: true, ...result });
    });

    app.post('/api/kiosk/self-service/pet/care', resolveOptionalSandboxForTerminal, kioskDeviceMiddleware, requireKioskActorMiddleware('self_service'), (req, res) => {
        const targetDb = getTargetDb(req);
        const nowMs = getRequestNowMs(req);
        const sys = isPlainObject(req.kioskClass.config?.systemConfig) ? req.kioskClass.config.systemConfig : {};
        if (sys.enabledFeatures?.pet !== true) {
            return res.status(403).json({ error: '本班未开启班级宠物系统', code: 'PET_DISABLED' });
        }
        const result = performPetAction({
            db: targetDb,
            eventBus,
            classId: req.kioskClass.id,
            enrollmentId: req.kioskActor.enrollmentId,
            action: req.body?.action || 'buy',
            itemId: req.body?.itemId,
            nickname: req.body?.nickname,
            terminalType: 'kiosk',
            idempotencyKey: req.headers['idempotency-key'] || req.body?.idempotencyKey || null,
            nowMs,
            testSessionId: req.testSession?.id || null
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({ error: result.error, code: result.code });
        }
        return res.json({ success: true, ...result });
    });

    // ==================== D. 学生平板端 API (/api/student/*) ====================

    app.get('/api/student/classes', resolveOptionalSandboxForTerminal, (req, res) => {
        const targetDb = getTargetDb(req);
        const caps = authAdapter.getCapabilities();
        const rows = targetDb.prepare(`
            SELECT c.id, c.title, c.grade_label, c.catalog_code, c.terminal_mode, c.tablet_session_mode,
                   (SELECT COUNT(*) FROM class_enrollments ce WHERE ce.class_id = c.id AND ce.status = 'active') AS student_count
            FROM classes c
            ORDER BY c.created_at ASC, c.id ASC
        `).all();

        res.json({
            success: true,
            mode: caps.mode,
            schoolName: caps.schoolName,
            ssoEnabled: caps.ssoEnabled,
            ssoLabel: caps.ssoLabel || '校园统一认证',
            runtime: getServerRuntimeInfo(),
            classes: rows.map((row) => ({
                id: row.id,
                title: row.title,
                gradeLabel: row.grade_label || '',
                catalogCode: row.catalog_code || null,
                terminalMode: row.terminal_mode || 'hybrid',
                tabletSessionMode: row.tablet_session_mode || 'personal',
                studentCount: Number(row.student_count) || 0
            }))
        });
    });

    app.get('/api/student/classes/:classId/roster', resolveOptionalSandboxForTerminal, (req, res) => {
        const targetDb = getTargetDb(req);
        const classId = String(req.params.classId || '');
        const cls = targetDb.prepare(`
            SELECT id, title, grade_label, terminal_mode, tablet_session_mode
            FROM classes
            WHERE id = ?
            LIMIT 1
        `).get(classId);

        if (!cls) {
            return res.status(404).json({ error: '未找到对应班级' });
        }

        const rows = targetDb.prepare(`
            SELECT ce.id AS enrollment_id, ce.group_id, sa.name, ce.pin_hash
            FROM class_enrollments ce
            INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
            WHERE ce.class_id = ? AND ce.status = 'active'
            ORDER BY ce.rowid ASC
        `).all(classId);

        const roleMembers = targetDb.prepare(`
            SELECT DISTINCT er.enrollment_id
            FROM enrollment_roles er
            INNER JOIN class_roles cr ON cr.id = er.role_id
            WHERE cr.class_id = ?
        `).pluck().all(classId);
        const officerSet = new Set(roleMembers);

        res.json({
            success: true,
            class: {
                id: cls.id,
                title: cls.title,
                gradeLabel: cls.grade_label || '',
                terminalMode: cls.terminal_mode || 'hybrid',
                tabletSessionMode: cls.tablet_session_mode || 'personal'
            },
            students: rows.map((row) => ({
                enrollmentId: row.enrollment_id,
                name: row.name,
                groupId: row.group_id || '',
                hasPin: Boolean(row.pin_hash),
                isOfficer: officerSet.has(row.enrollment_id)
            }))
        });
    });

    app.post('/api/student/auth/login', resolveOptionalSandboxForTerminal, (req, res) => {
        const targetDb = getTargetDb(req);
        const nowMs = getRequestNowMs(req);
        const classId = String(req.body?.classId || '').trim();
        const enrollmentId = String(req.body?.enrollmentId || '').trim();
        const pin = String(req.body?.pin || '').trim();

        if (!classId || !enrollmentId) {
            return res.status(400).json({ error: '请选择班级与学生姓名' });
        }

        const cls = targetDb.prepare('SELECT id, title, tablet_session_mode FROM classes WHERE id = ?').get(classId);
        if (!cls) {
            return res.status(404).json({ error: '班级不存在' });
        }

        const pinCheck = verifyPinWithRateLimit({
            db: targetDb,
            scope: 'student_login',
            classId,
            enrollmentId,
            pin,
            req,
            nowMs
        });
        if (!pinCheck.ok) {
            return res.status(pinCheck.status).json({
                error: pinCheck.error,
                code: pinCheck.code,
                ...(pinCheck.retryAfterSec ? { retryAfterSec: pinCheck.retryAfterSec } : {})
            });
        }

        const session = createStudentSession({
            db: targetDb,
            studentAccountId: pinCheck.enrollment.student_account_id,
            enrollmentId: pinCheck.enrollment.enrollment_id,
            classId: cls.id,
            sessionMode: cls.tablet_session_mode || 'personal',
            authMethod: 'pin',
            pinHash: pinCheck.enrollment.pin_hash,
            nowMs
        });

        setStudentAuthCookie(req, res, session.token, session.sessionMode);
        res.set('Cache-Control', 'no-store');
        return res.json({
            success: true,
            classId: cls.id,
            className: cls.title,
            enrollmentId: pinCheck.enrollment.enrollment_id,
            studentName: pinCheck.enrollment.student_name,
            mustChangePin: Boolean(pinCheck.enrollment.must_change_pin),
            sessionMode: session.sessionMode
        });
    });

    app.post('/api/student/auth/logout', resolveOptionalSandboxForTerminal, (req, res) => {
        const targetDb = getTargetDb(req);
        const nowMs = getRequestNowMs(req);
        const rawToken = getStudentTokenFromRequest(req);
        if (rawToken) {
            targetDb.prepare('UPDATE student_sessions SET revoked_at_ms = ? WHERE token_hash = ? AND revoked_at_ms IS NULL')
                .run(nowMs, hashToken(rawToken));
        }
        clearStudentAuthCookie(req, res);
        res.set('Cache-Control', 'no-store');
        res.json({ success: true });
    });

    app.post('/api/student/auth/change-pin', resolveOptionalSandboxForTerminal, studentAuthMiddleware, (req, res) => {
        const targetDb = getTargetDb(req);
        const nowMs = getRequestNowMs(req);
        const currentPin = String(req.body?.currentPin || '').trim();
        const newPin = String(req.body?.newPin || '').trim();

        if (!isValidPinFormat(newPin)) {
            return res.status(400).json({ error: '新 PIN 码必须为 4~6 位数字', code: 'INVALID_PIN_FORMAT' });
        }

        const enrollment = targetDb.prepare(`
            SELECT id, pin_hash, must_change_pin
            FROM class_enrollments
            WHERE id = ? AND class_id = ?
            LIMIT 1
        `).get(req.student.enrollmentId, req.studentClass.id);

        if (enrollment?.pin_hash) {
            const pinCheck = verifyPinWithRateLimit({
                db: targetDb,
                scope: 'student_change_pin',
                classId: req.studentClass.id,
                enrollmentId: req.student.enrollmentId,
                pin: currentPin,
                req,
                nowMs
            });
            if (!pinCheck.ok) {
                return res.status(pinCheck.status).json({
                    error: pinCheck.error,
                    code: pinCheck.code,
                    ...(pinCheck.retryAfterSec ? { retryAfterSec: pinCheck.retryAfterSec } : {})
                });
            }
            if (newPin === currentPin) {
                return res.status(400).json({ error: '新 PIN 码不能与当前初始 PIN 码相同', code: 'PIN_SAME_AS_CURRENT' });
            }
        }

        const nextHash = hashPassword(newPin);
        const rotatedSession = targetDb.transaction(() => {
            targetDb.prepare('UPDATE class_enrollments SET pin_hash = ?, must_change_pin = 0 WHERE id = ? AND class_id = ?')
                .run(nextHash, req.student.enrollmentId, req.studentClass.id);
            revokeSessionsForEnrollment(targetDb, req.student.enrollmentId, nowMs);
            return createStudentSession({
                db: targetDb,
                studentAccountId: req.student.accountId,
                enrollmentId: req.student.enrollmentId,
                classId: req.studentClass.id,
                sessionMode: req.studentSession.sessionMode,
                authMethod: req.studentSession.authMethod,
                pinHash: nextHash,
                nowMs
            });
        })();
        pinRateLimiter.clearByEnrollment(req.student.enrollmentId, req.testSession?.id || null);
        setStudentAuthCookie(req, res, rotatedSession.token, rotatedSession.sessionMode);
        res.set('Cache-Control', 'no-store');

        return res.json({ success: true, mustChangePin: false, sessionRotated: true });
    });

    app.get('/api/student/me', resolveOptionalSandboxForTerminal, studentAuthMiddleware, (req, res) => {
        const targetDb = getTargetDb(req);
        const nowMs = getRequestNowMs(req);
        const classId = req.studentClass.id;
        const sys = isPlainObject(req.studentClass.config?.systemConfig) ? req.studentClass.config.systemConfig : {};
        const roles = getOfficerRolesWithQuota(targetDb, classId, req.student.enrollmentId, nowMs);

        const roster = targetDb.prepare(`
            SELECT ce.id AS enrollment_id, ce.group_id, sa.name
            FROM class_enrollments ce
            INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
            WHERE ce.class_id = ? AND ce.status = 'active'
            ORDER BY ce.rowid ASC
        `).all(classId);

        res.json({
            success: true,
            student: {
                enrollmentId: req.student.enrollmentId,
                name: req.student.name,
                studentNo: req.student.studentNo,
                groupId: req.student.groupId,
                dormId: req.student.dormId,
                zizai: req.student.zizai,
                penalty: req.student.penalty,
                balance: req.student.balance,
                mustChangePin: req.student.mustChangePin,
                hasPin: req.student.hasPin
            },
            roles,
            class: {
                id: classId,
                title: req.studentClass.title,
                gradeLabel: req.studentClass.gradeLabel || '',
                terminalMode: req.studentClass.terminalMode,
                qiwu: qiwu.enabled(targetDb, classId),
                tabletOfficerEnabled: resolveTerminalCapabilities({ terminalMode: req.studentClass.terminalMode }).tabletOfficerEnabled,
                tabletSessionMode: req.studentClass.tabletSessionMode,
                publicPenaltyFeed: sys.publicPenaltyFeed !== false,
                requireMessageApproval: sys.requireMessageApproval !== false,
                petEnabled: sys.enabledFeatures?.pet === true,
                scoreNames: {
                    bonus: sys.scoreNames?.bonus || '自在值',
                    penalty: sys.scoreNames?.penalty || '不自在值'
                },
                groups: Array.isArray(sys.organization?.groups) ? sys.organization.groups : []
            },
            roster: roles.length > 0 ? roster.map((r) => ({ enrollmentId: r.enrollment_id, name: r.name, groupId: r.group_id || '' })) : [],
            session: req.studentSession,
            runtime: getServerRuntimeInfo(),
            standardCategories: STANDARD_POINT_CATEGORIES,
            standardScenes: STANDARD_POINT_SCENES
        });
    });

    app.get('/api/student/feed', resolveOptionalSandboxForTerminal, studentAuthMiddleware, (req, res) => {
        const targetDb = getTargetDb(req);
        const nowDate = new Date(getRequestNowMs(req));
        const classId = req.studentClass.id;
        const sys = isPlainObject(req.studentClass.config?.systemConfig) ? req.studentClass.config.systemConfig : {};

        const { publicPenaltyFeed, entries } = listPublicLedger({
            db: targetDb,
            classId,
            viewer: {
                terminalType: 'student_tablet',
                enrollmentId: req.student.enrollmentId
            },
            limit: 40
        });

        const rawMessages = readPluginValue(targetDb, classId, 'official.message-board', 'messages', []);
        const publicMessages = (Array.isArray(rawMessages) ? rawMessages : [])
            .filter(isMessageVisibleOnBoard)
            .slice(0, 20);
        const teacherMessages = readPluginValue(targetDb, classId, 'official.message-board', 'teacherMessages', []);
        const quotes = readPluginValue(targetDb, classId, 'core', 'quotes', []);
        const countdownEvents = (Array.isArray(req.studentClass.config?.countdownEvents) ? req.studentClass.config.countdownEvents : [])
            .filter((item) => item && item.name && item.date)
            .slice(0, 6);

        res.json({
            success: true,
            publicPenaltyFeed,
            entries,
            teacherMessages: Array.isArray(teacherMessages) ? teacherMessages.slice(0, 5) : [],
            publicMessages,
            countdownEvents,
            quoteOfToday: getTodayQuote(quotes.length ? quotes : sys.quotes, nowDate)
        });
    });

    app.get('/api/student/me/ledger', resolveOptionalSandboxForTerminal, studentAuthMiddleware, (req, res) => {
        const targetDb = getTargetDb(req);
        const rows = targetDb.prepare(`
            SELECT pl.*, sa.name AS student_name
            FROM point_ledger pl
            LEFT JOIN class_enrollments ce ON ce.id = pl.enrollment_id
            LEFT JOIN student_accounts sa ON sa.id = ce.student_account_id
            WHERE pl.class_id = ? AND pl.enrollment_id = ?
            ORDER BY pl.event_ts_ms DESC, pl.seq DESC, pl.rowid DESC
            LIMIT 120
        `).all(req.studentClass.id, req.student.enrollmentId);

        const { formatLedgerRowSummary } = require('./ledger-service');
        res.json({
            success: true,
            entries: rows.map(formatLedgerRowSummary)
        });
    });

    // 物理终端数据防火墙保护：仅允许学生个人平板访问本人成绩与悄悄话
    app.get('/api/student/exams', resolveOptionalSandboxForTerminal, deviceFirewallForStudentPrivacy, studentAuthMiddleware, requirePinChangedMiddleware, (req, res) => {
        const targetDb = getTargetDb(req);
        const enrollmentRow = targetDb.prepare(`
            SELECT id, student_account_id, profile_json
            FROM class_enrollments
            WHERE id = ? AND class_id = ?
        `).get(req.student.enrollmentId, req.studentClass.id);

        const exams = getClassExamListForStudent(targetDb, req.studentClass.id, enrollmentRow);
        res.json({
            success: true,
            studentName: req.student.name,
            exams
        });
    });

    app.get('/api/student/whispers', resolveOptionalSandboxForTerminal, deviceFirewallForStudentPrivacy, studentAuthMiddleware, requirePinChangedMiddleware, (req, res) => {
        const targetDb = getTargetDb(req);
        const rows = targetDb.prepare(`
            SELECT id, content, teacher_reply, replied_at_ms, read_at_ms, created_at_ms
            FROM class_whispers
            WHERE class_id = ? AND enrollment_id = ?
            ORDER BY created_at_ms DESC
            LIMIT 50
        `).all(req.studentClass.id, req.student.enrollmentId);

        res.json({
            success: true,
            whispers: rows.map((row) => ({
                id: row.id,
                content: row.content,
                teacherReply: row.teacher_reply || null,
                repliedAtMs: row.replied_at_ms || null,
                readAtMs: row.read_at_ms || null,
                createdAtMs: Number(row.created_at_ms) || 0
            }))
        });
    });

    app.post('/api/student/whispers', resolveOptionalSandboxForTerminal, deviceFirewallForStudentPrivacy, studentAuthMiddleware, requirePinChangedMiddleware, (req, res) => {
        const targetDb = getTargetDb(req);
        const nowMs = getRequestNowMs(req);
        const content = String(req.body?.content || '').trim();
        if (!content || content.length > 500) {
            return res.status(400).json({ error: '悄悄话内容需在 1~500 字之间' });
        }

        const whisperId = `wsp_${crypto.randomBytes(8).toString('hex')}`;
        targetDb.prepare(`
            INSERT INTO class_whispers (id, class_id, enrollment_id, student_name, content, created_at_ms)
            VALUES (?, ?, ?, ?, ?, ?)
        `).run(whisperId, req.studentClass.id, req.student.enrollmentId, req.student.name, content, nowMs);

        res.json({
            success: true,
            whisper: {
                id: whisperId,
                content,
                teacherReply: null,
                repliedAtMs: null,
                createdAtMs: nowMs
            }
        });
    });

    app.get('/api/student/messages', resolveOptionalSandboxForTerminal, studentAuthMiddleware, (req, res) => {
        const targetDb = getTargetDb(req);
        const raw = readPluginValue(targetDb, req.studentClass.id, 'official.message-board', 'messages', []);
        const list = (Array.isArray(raw) ? raw : []).filter((msg) => (
            isMessageVisibleOnBoard(msg) || String(msg?.enrollmentId || '') === String(req.student.enrollmentId)
        ));
        res.json({
            success: true,
            messages: list.slice(0, 30).map((m) => ({
                ...m,
                status: m.status || 'approved',
                isMine: String(m.enrollmentId || '') === String(req.student.enrollmentId)
            }))
        });
    });

    app.post('/api/student/messages', resolveOptionalSandboxForTerminal, studentAuthMiddleware, requirePinChangedMiddleware, (req, res) => {
        const targetDb = getTargetDb(req);
        const nowMs = getRequestNowMs(req);
        const classId = req.studentClass.id;
        const content = String(req.body?.content || '').trim();
        if (!content || content.length > 200) {
            return res.status(400).json({ error: '留言内容需在 1~200 字之间' });
        }

        const dateKey = getLocalDateStr(nowMs);
        const timeStr = getLocalTimeStr(nowMs);
        const raw = readPluginValue(targetDb, classId, 'official.message-board', 'messages', []);
        const list = Array.isArray(raw) ? [...raw] : [];

        const todayMineCount = list.filter((m) => (
            m?.date === dateKey
            && (String(m?.enrollmentId || '') === String(req.student.enrollmentId)
                || String(m?.studentName || '') === String(req.student.name))
        )).length;
        if (todayMineCount >= 3) {
            return res.status(429).json({ error: '每天最多发送 3 条公开留言', code: 'DAILY_MESSAGE_LIMIT' });
        }

        const sys = isPlainObject(req.studentClass.config?.systemConfig) ? req.studentClass.config.systemConfig : {};
        const requireApproval = sys.requireMessageApproval !== false;
        const nextMsg = {
            id: `msg_${crypto.randomBytes(6).toString('hex')}`,
            enrollmentId: req.student.enrollmentId,
            studentName: req.student.name,
            content,
            date: dateKey,
            time: timeStr,
            createdAtMs: nowMs,
            status: requireApproval ? 'pending' : 'approved'
        };

        const nextList = [nextMsg, ...list].slice(0, 60);
        targetDb.transaction(() => {
            upsertPluginStorageValue(targetDb, classId, 'official.message-board', 'messages', nextList);
            bumpClassMetaUpdatedAt(targetDb, classId, nowMs);
        })();

        sseHub.broadcastStateUpdate(classId, 'messages', {}, req.testSession?.id || null);
        if (!requireApproval) {
            sseHub.broadcastHonorPopup(classId, {
                title: `${req.student.name} 留言上墙`,
                subtitle: content.slice(0, 60),
                studentName: req.student.name,
                tone: 'info'
            }, req.testSession?.id || null);
        }

        res.json({
            success: true,
            message: nextMsg,
            requiresApproval: requireApproval
        });
    });

    app.get('/api/student/treasures', resolveOptionalSandboxForTerminal, studentAuthMiddleware, (req, res) => {
        const targetDb = getTargetDb(req);
        const enrollmentRow = targetDb.prepare(`
            SELECT id, student_account_id, profile_json
            FROM class_enrollments
            WHERE id = ? AND class_id = ?
        `).get(req.student.enrollmentId, req.studentClass.id);

        const data = buildTreasureSnapshotForStudent(targetDb, req.studentClass.id, enrollmentRow);
        res.json({
            success: true,
            balance: req.student.balance,
            ...data
        });
    });

    app.post('/api/student/treasures/redeem', resolveOptionalSandboxForTerminal, studentAuthMiddleware, requirePinChangedMiddleware, (req, res) => {
        const targetDb = getTargetDb(req);
        const nowMs = getRequestNowMs(req);
        const result = qiwu.redeemOrQueue({
            db: targetDb,
            eventBus,
            classId: req.studentClass.id,
            enrollmentId: req.student.enrollmentId,
            itemId: req.body?.itemId,
            terminalType: 'student_tablet',
            idempotencyKey: req.headers['idempotency-key'] || req.body?.idempotencyKey || null,
            nowMs,
            testSessionId: req.testSession?.id || null
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({ error: result.error, code: result.code });
        }
        return res.json({ success: true, ...result });
    });

    app.get('/api/student/pet', resolveOptionalSandboxForTerminal, studentAuthMiddleware, (req, res) => {
        const targetDb = getTargetDb(req);
        const nowMs = getRequestNowMs(req);
        const sys = isPlainObject(req.studentClass.config?.systemConfig) ? req.studentClass.config.systemConfig : {};
        if (sys.enabledFeatures?.pet !== true) {
            return res.json({ success: true, enabled: false, pet: null });
        }
        const enrollmentRow = targetDb.prepare(`
            SELECT id, student_account_id, profile_json
            FROM class_enrollments
            WHERE id = ? AND class_id = ?
        `).get(req.student.enrollmentId, req.studentClass.id);

        const pet = readStudentPetState(targetDb, req.studentClass.id, enrollmentRow, nowMs);
        res.json({ success: true, enabled: true, pet });
    });

    app.post('/api/student/pet/care', resolveOptionalSandboxForTerminal, studentAuthMiddleware, requirePinChangedMiddleware, (req, res) => {
        const targetDb = getTargetDb(req);
        const nowMs = getRequestNowMs(req);
        const sys = isPlainObject(req.studentClass.config?.systemConfig) ? req.studentClass.config.systemConfig : {};
        if (sys.enabledFeatures?.pet !== true) {
            return res.status(403).json({ error: '本班未开启班级宠物系统', code: 'PET_DISABLED' });
        }
        const result = performPetAction({
            db: targetDb,
            eventBus,
            classId: req.studentClass.id,
            enrollmentId: req.student.enrollmentId,
            action: req.body?.action || 'buy',
            itemId: req.body?.itemId,
            nickname: req.body?.nickname,
            terminalType: 'student_tablet',
            idempotencyKey: req.headers['idempotency-key'] || req.body?.idempotencyKey || null,
            nowMs,
            testSessionId: req.testSession?.id || null
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({ error: result.error, code: result.code });
        }
        return res.json({ success: true, ...result });
    });

    app.post('/api/student/officer/points/adjust', resolveOptionalSandboxForTerminal, studentAuthMiddleware, requirePinChangedMiddleware, (req, res) => {
        if (!resolveTerminalCapabilities({ terminalMode: req.studentClass.terminalMode }).tabletOfficerEnabled) {
            return res.status(403).json({ error: '本班当前为仅一体机模式，已关闭学生平板班委工作台', code: 'TABLET_OFFICER_DISABLED' });
        }
        if (!req.student.roles || req.student.roles.length === 0) {
            return res.status(403).json({ error: '当前账号未持有班委岗位', code: 'OFFICER_ROLE_REQUIRED' });
        }
        const targetDb = getTargetDb(req);
        const nowMs = getRequestNowMs(req);
        const result = submitOfficerPointAdjustment({
            db: targetDb,
            eventBus,
            classId: req.studentClass.id,
            actorEnrollment: {
                enrollmentId: req.student.enrollmentId,
                studentName: req.student.name
            },
            roleId: req.body?.roleId || req.student.roles[0]?.id,
            targetEnrollmentIds: req.body?.targetEnrollmentIds,
            delta: req.body?.delta,
            category: req.body?.category,
            subCategory: req.body?.subCategory,
            scene: req.body?.scene || '班级',
            reason: req.body?.reason,
            terminalType: 'student_tablet',
            idempotencyKey: req.headers['idempotency-key'] || req.body?.idempotencyKey || null,
            nowMs,
            testSessionId: req.testSession?.id || null
        });

        if (!result.ok) {
            return res.status(result.status || 400).json({ error: result.error, code: result.code });
        }
        return res.json({ success: true, ...result });
    });

    app.get('/api/student/officer/my-logs', resolveOptionalSandboxForTerminal, studentAuthMiddleware, requirePinChangedMiddleware, (req, res) => {
        if (!resolveTerminalCapabilities({ terminalMode: req.studentClass.terminalMode }).tabletOfficerEnabled) {
            return res.status(403).json({ error: '本班当前为仅一体机模式，已关闭学生平板班委工作台', code: 'TABLET_OFFICER_DISABLED' });
        }
        if (!req.student.roles || req.student.roles.length === 0) {
            return res.status(403).json({ error: '当前账号未持有班委岗位', code: 'OFFICER_ROLE_REQUIRED' });
        }
        const targetDb = getTargetDb(req);
        const nowMs = getRequestNowMs(req);
        const rows = targetDb.prepare(`
            SELECT pl.*, sa.name AS student_name
            FROM point_ledger pl
            LEFT JOIN class_enrollments ce ON ce.id = pl.enrollment_id
            LEFT JOIN student_accounts sa ON sa.id = ce.student_account_id
            WHERE pl.class_id = ? AND pl.operator_type = 'student_officer' AND pl.operator_id = ?
            ORDER BY pl.event_ts_ms DESC, pl.rowid DESC
            LIMIT 80
        `).all(req.studentClass.id, req.student.enrollmentId);
        const { formatLedgerRowSummary } = require('./ledger-service');
        const roles = getOfficerRolesWithQuota(targetDb, req.studentClass.id, req.student.enrollmentId, nowMs);
        res.json({
            success: true,
            entries: rows.map(formatLedgerRowSummary),
            roles
        });
    });

    app.post('/api/student/officer/attendance/record', resolveOptionalSandboxForTerminal, studentAuthMiddleware, requirePinChangedMiddleware, (req, res) => {
        if (!resolveTerminalCapabilities({ terminalMode: req.studentClass.terminalMode }).tabletOfficerEnabled) {
            return res.status(403).json({ error: '本班当前为仅一体机模式，已关闭学生平板班委工作台', code: 'TABLET_OFFICER_DISABLED' });
        }
        const role = (req.student.roles || []).find((r) => r.capabilities?.canRecordAttendance);
        if (!role) {
            return res.status(403).json({ error: '当前班委岗位未开启考勤点名权', code: 'OFFICER_ATTENDANCE_FORBIDDEN' });
        }
        const targetDb = getTargetDb(req);
        const now = new Date(getRequestNowMs(req));
        const compatStore = createV2CompatStore({
            db: targetDb,
            userId: Number(targetDb.prepare('SELECT owner_teacher_id FROM classes WHERE id = ?').get(req.studentClass.id)?.owner_teacher_id),
            classId: req.studentClass.id,
            mode: req.testSession ? 'test' : 'formal',
            testSessionId: req.testSession?.id || null,
            eventBus,
            operatorContext: {
                operatorType: 'student_officer',
                operatorId: req.student.enrollmentId,
                operatorLabel: `${role.name}-${req.student.name}（平板登记）`
            }
        });

        const result = attendanceHelpers.recordOfficerAttendance({
            store: compatStore,
            sessionId: req.body?.sessionId || null,
            items: resolveAttendanceItemsWithNames(targetDb, req.studentClass.id, req.body?.items),
            now,
            operatorContext: {
                operatorType: 'student_officer',
                operatorId: req.student.enrollmentId,
                operatorLabel: `${role.name}-${req.student.name}（平板登记）`
            }
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({ error: result.error, code: result.code });
        }
        return res.json({ success: true, ...result });
    });

    // Expose standard attendance statuses reference for consistency
    void STANDARD_ATTENDANCE_STATUSES;
    return {
        clearSandboxRateLimits,
        clearSandboxTerminalCookies,
        resolveOptionalSandboxForTerminal,
        deviceFirewallForStudentPrivacy,
        setStudentAuthCookie,
        clearStudentAuthCookie,
        createStudentSession,
        studentAuthMiddleware,
        requirePinChangedMiddleware,
        kioskDeviceMiddleware,
        requireKioskActorMiddleware,
        loadRolesForEnrollment,
        getTargetDb,
        getRequestNowMs
    };
};

module.exports = {
    registerStage1HtmlRoutes,
    registerStage1Routes,
    DEFAULT_KIOSK_PLAYLIST
};
