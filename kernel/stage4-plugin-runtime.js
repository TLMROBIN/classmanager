const crypto = require('crypto');
const vm = require('vm');
const stage3PluginEngine = require('./stage3-plugin-engine');
const {
    KERNEL_VERSION,
    isKernelCompatSatisfied
} = stage3PluginEngine;
const {
    STANDARD_POINT_CATEGORIES,
    isValidStandardCategory,
    normalizeStandardScene
} = require('./taxonomy');
const {
    bumpClassMetaUpdatedAt,
    listPublicLedger,
    submitOfficerPointAdjustment,
    buildV1CompatibleMeta,
    getStudentLegacyRef,
    readClassConfigSafe,
    formatLedgerRowSummary
} = require('./ledger-service');
const { getDeploymentSettings } = require('./auth-adapter');
const {
    readPluginStorageRow,
    upsertPluginStorageValue,
    updateDomainFlag
} = require('./v2-store');
const { STD_EVENTS } = require('./event-bus');

const VM_EXEC_TIMEOUT_MS = 50;
const MAX_PLUGIN_OUTPUT_BYTES = 256 * 1024;
const MAX_PLUGIN_INTENTS = 50;
const MAX_STORAGE_VALUE_BYTES = 64 * 1024;
const MAX_POINT_ABS_DELTA = 50;

const VALID_TERMINAL_TYPES = new Set(['teacher', 'student_tablet', 'kiosk', 'system']);
const VALID_ACTOR_TYPES = new Set(['teacher', 'student_officer', 'student', 'kiosk_anonymous', 'system']);

const FALLBACK_EXAM_SENSITIVE_TEXT_REGEX = /(?:考试|期中|期末|月考|单科|各科|全科)?成绩|总分|平均分|均分|单科分|考分|成绩单|及格率|优秀率|及格线|分数段|分数线|年级排名|班级排名|成绩排名|排名|排位|名次|排第|第\s*\d+\s*名|末位|倒数/i;
const FALLBACK_EXAM_SENSITIVE_KEY_REGEX = /^(?:exam|exams|examArchives|examScores|scores|score|grades|grade|scoreBand|scoreDistribution|classRank|gradeRank|totalScore|avgScore|averageScore|subjectScores|examRank|rankList|ranking|rankings)$/i;

const containsExamSensitiveText = typeof stage3PluginEngine.containsExamSensitiveText === 'function'
    ? stage3PluginEngine.containsExamSensitiveText
    : (value) => (typeof value === 'string' ? FALLBACK_EXAM_SENSITIVE_TEXT_REGEX.test(value) : false);

const findExamSensitiveDataInValue = typeof stage3PluginEngine.findExamSensitiveDataInValue === 'function'
    ? stage3PluginEngine.findExamSensitiveDataInValue
    : (value, visited = new Set(), pathStr = '') => {
        if (value == null) return null;
        if (typeof value === 'string') {
            if (containsExamSensitiveText(value)) {
                return `包含成绩/排名敏感文本(${pathStr || 'root'}): ${value.slice(0, 40)}`;
            }
            return null;
        }
        if (typeof value !== 'object') return null;
        if (visited.has(value)) return null;
        visited.add(value);

        if (Array.isArray(value)) {
            for (let i = 0; i < value.length; i += 1) {
                const hit = findExamSensitiveDataInValue(value[i], visited, `${pathStr}[${i}]`);
                if (hit) return hit;
            }
            return null;
        }

        for (const [key, val] of Object.entries(value)) {
            if (FALLBACK_EXAM_SENSITIVE_KEY_REGEX.test(key)) {
                return `包含成绩/排名敏感字段: ${pathStr ? `${pathStr}.` : ''}${key}`;
            }
            const hit = findExamSensitiveDataInValue(val, visited, pathStr ? `${pathStr}.${key}` : key);
            if (hit) return hit;
        }
        return null;
    };

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const parseJsonSafe = (raw, fallback = null) => {
    if (typeof raw !== 'string' || !raw) return fallback;
    try {
        return JSON.parse(raw);
    } catch (_) {
        return fallback;
    }
};

const stripEventVersion = (eventName) => String(eventName || '').trim().replace(/@\d+$/, '');

const buildDefaultPluginConfig = (configSchema) => {
    const config = {};
    if (!Array.isArray(configSchema)) return config;
    for (const field of configSchema) {
        if (isPlainObject(field) && typeof field.key === 'string' && field.key.trim() && field.default !== undefined) {
            config[field.key.trim()] = field.default;
        }
    }
    return config;
};

const mergePluginConfig = (configSchema, rawConfigJson) => {
    const defaults = buildDefaultPluginConfig(configSchema);
    const stored = typeof rawConfigJson === 'string'
        ? parseJsonSafe(rawConfigJson, {})
        : (isPlainObject(rawConfigJson) ? rawConfigJson : {});
    return {
        ...defaults,
        ...(isPlainObject(stored) ? stored : {})
    };
};

const getClassRow = (db, classId) => {
    const cleanClassId = String(classId || '').trim();
    if (!cleanClassId) return null;
    return db.prepare(`
        SELECT id, title, terminal_mode, allow_kiosk_self_service, config_json
        FROM classes
        WHERE id = ?
        LIMIT 1
    `).get(cleanClassId) || null;
};

/**
 * Load an installed, enabled, and kernel-compatible L3 plugin for a class.
 */
const loadInstalledL3Plugin = (db, classId, pluginId, kernelVersion = KERNEL_VERSION) => {
    const cleanClassId = String(classId || '').trim();
    const cleanPluginId = String(pluginId || '').trim();

    if (!cleanClassId) {
        return { ok: false, status: 400, code: 'CLASS_ID_REQUIRED', error: '缺少班级标识' };
    }
    if (!cleanPluginId || cleanPluginId.startsWith('official.') || cleanPluginId.startsWith('qiwu.') || cleanPluginId.startsWith('rules.')) {
        return { ok: false, status: 400, code: 'NOT_L3_PLUGIN', error: '仅支持 L3 自定义插件运行时' };
    }

    const row = db.prepare(`
        SELECT
            cp.class_id,
            cp.plugin_id,
            cp.version,
            cp.enabled,
            cp.disabled_reason,
            cp.config_json,
            pp.source,
            pp.visibility,
            pp.maintenance_status,
            pp.kernel_compat,
            pp.manifest_json,
            pp.server_code,
            pp.ui_code
        FROM class_plugins cp
        LEFT JOIN plugin_packages pp
            ON pp.plugin_id = cp.plugin_id AND pp.version = cp.version
        WHERE cp.class_id = ? AND cp.plugin_id = ?
        LIMIT 1
    `).get(cleanClassId, cleanPluginId);

    if (!row || row.manifest_json == null) {
        return { ok: false, status: 404, code: 'PLUGIN_NOT_INSTALLED', error: '当前班级未安装该 L3 插件' };
    }

    if (Number(row.enabled) !== 1) {
        return { ok: false, status: 403, code: 'PLUGIN_DISABLED', error: '该插件当前处于停用状态' };
    }

    const manifest = parseJsonSafe(row.manifest_json, {}) || {};
    const compatRange = row.kernel_compat || manifest.kernelCompat || '';
    if (!compatRange || !isKernelCompatSatisfied(compatRange, kernelVersion)) {
        return {
            ok: false,
            status: 409,
            code: 'INCOMPATIBLE_KERNEL',
            error: `插件版本兼容要求（${compatRange || '未知'}）与当前底座 ${kernelVersion} 不兼容`
        };
    }

    const requires = Array.isArray(manifest.requires) ? manifest.requires : [];
    if (requires.length > 0) {
        const deployment = getDeploymentSettings(db);
        for (const reqItem of requires) {
            const reqStr = String(reqItem || '').trim();
            if (!reqStr) continue;
            if (reqStr === 'school-mode' && deployment.mode !== 'school') {
                return {
                    ok: false,
                    status: 409,
                    code: 'PLUGIN_REQUIREMENT_UNMET',
                    error: '该插件声明需要校园部署模式（school-mode）'
                };
            }
            if (reqStr.startsWith('plugin:')) {
                const depId = reqStr.slice('plugin:'.length).trim();
                const depRow = depId ? db.prepare(`
                    SELECT enabled
                    FROM class_plugins
                    WHERE class_id = ? AND plugin_id = ?
                    LIMIT 1
                `).get(cleanClassId, depId) : null;
                if (!depRow || Number(depRow.enabled) !== 1) {
                    return {
                        ok: false,
                        status: 409,
                        code: 'PLUGIN_REQUIREMENT_UNMET',
                        error: `该插件依赖 ${depId}，请先安装并启用前置插件`
                    };
                }
            }
        }
    }

    const configSchema = Array.isArray(manifest.configSchema) ? manifest.configSchema : [];
    const config = mergePluginConfig(configSchema, row.config_json);
    const permissions = Array.isArray(manifest.permissions) ? manifest.permissions.map((p) => String(p)) : [];
    const emits = Array.isArray(manifest.emits) ? manifest.emits : [];
    const subscribes = Array.isArray(manifest.subscribes) ? manifest.subscribes : [];
    const slots = isPlainObject(manifest.slots) ? manifest.slots : {};
    const officerPermissions = Array.isArray(manifest.officerPermissions) ? manifest.officerPermissions : [];

    return {
        ok: true,
        plugin: {
            classId: cleanClassId,
            pluginId: row.plugin_id,
            version: row.version,
            name: manifest.name || row.plugin_id,
            description: manifest.description || '',
            category: manifest.category || 'custom',
            source: row.source || 'local',
            visibility: row.visibility || 'private',
            maintenanceStatus: row.maintenance_status || 'active',
            kernelCompat: compatRange,
            enabled: true,
            manifest,
            permissions,
            emits,
            subscribes,
            slots,
            officerPermissions,
            configSchema,
            config,
            serverCode: typeof row.server_code === 'string' ? row.server_code : '',
            uiCode: typeof row.ui_code === 'string' ? row.ui_code : ''
        }
    };
};

const resolveOfficerContext = (db, classId, viewer = {}, pluginConfig = {}) => {
    const rawTerminal = String(viewer?.terminalType || 'teacher').trim();
    const terminalType = VALID_TERMINAL_TYPES.has(rawTerminal) ? rawTerminal : 'teacher';

    let defaultActor = 'teacher';
    if (terminalType === 'kiosk') defaultActor = 'kiosk_anonymous';
    else if (terminalType === 'student_tablet') defaultActor = 'student';
    else if (terminalType === 'system') defaultActor = 'system';

    const rawActor = String(viewer?.actorType || defaultActor).trim();
    const actorType = VALID_ACTOR_TYPES.has(rawActor) ? rawActor : defaultActor;
    const clientType = terminalType === 'teacher'
        ? 'teacher'
        : (terminalType === 'kiosk' ? 'kiosk' : (terminalType === 'system' ? 'system' : 'student'));
    const isPublicView = terminalType === 'kiosk' ? true : Boolean(viewer?.isPublicView);
    const enrollmentId = viewer?.enrollmentId ? String(viewer.enrollmentId).trim() : null;

    const roleNameSet = new Set(
        Array.isArray(viewer?.roleNames)
            ? viewer.roleNames.map((n) => String(n || '').trim()).filter(Boolean)
            : []
    );
    const permSet = new Set();

    if (actorType === 'student_officer') {
        if (Array.isArray(viewer?.officerPermissions)) {
            for (const key of viewer.officerPermissions) {
                const clean = String(key || '').trim();
                if (clean) permSet.add(clean);
            }
        } else if (isPlainObject(viewer?.officerPermissions)) {
            for (const [key, enabled] of Object.entries(viewer.officerPermissions)) {
                if (enabled && String(key).trim()) permSet.add(String(key).trim());
            }
        }

        if (Array.isArray(viewer?.roles)) {
            for (const role of viewer.roles) {
                if (role?.name) roleNameSet.add(String(role.name).trim());
                const caps = isPlainObject(role?.capabilities) ? role.capabilities : {};
                if (Array.isArray(caps.officerPermissions)) {
                    caps.officerPermissions.forEach((p) => {
                        if (String(p || '').trim()) permSet.add(String(p).trim());
                    });
                }
                if (Array.isArray(caps.pluginPermissions)) {
                    caps.pluginPermissions.forEach((p) => {
                        if (String(p || '').trim()) permSet.add(String(p).trim());
                    });
                }
            }
        }

        if (enrollmentId) {
            const roleRows = db.prepare(`
                SELECT cr.id, cr.name, cr.capabilities_json
                FROM enrollment_roles er
                INNER JOIN class_roles cr ON cr.id = er.role_id
                WHERE er.enrollment_id = ? AND cr.class_id = ?
                ORDER BY cr.rowid ASC
            `).all(enrollmentId, classId);

            for (const row of roleRows) {
                if (row.name) roleNameSet.add(String(row.name).trim());
                const caps = parseJsonSafe(row.capabilities_json, {}) || {};
                if (Array.isArray(caps.officerPermissions)) {
                    caps.officerPermissions.forEach((p) => {
                        if (String(p || '').trim()) permSet.add(String(p).trim());
                    });
                }
                if (Array.isArray(caps.pluginPermissions)) {
                    caps.pluginPermissions.forEach((p) => {
                        if (String(p || '').trim()) permSet.add(String(p).trim());
                    });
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
        }

        if (isPlainObject(pluginConfig?.officerRoleBindings)) {
            for (const [permKey, boundRoles] of Object.entries(pluginConfig.officerRoleBindings)) {
                const list = Array.isArray(boundRoles) ? boundRoles : [boundRoles];
                if (list.some((rName) => roleNameSet.has(String(rName || '').trim()))) {
                    permSet.add(String(permKey).trim());
                }
            }
        }
    }

    return {
        terminalType,
        actorType,
        clientType,
        isPublicView,
        enrollmentId,
        teacherId: viewer?.teacherId != null ? viewer.teacherId : null,
        operatorLabel: typeof viewer?.operatorLabel === 'string' ? viewer.operatorLabel.trim() : '',
        roleId: viewer?.roleId ? String(viewer.roleId).trim() : null,
        roleNames: [...roleNameSet],
        officerPermissions: [...permSet]
    };
};

const computeRunnableSlotsForTerminal = ({
    slots,
    permissions,
    terminalMode,
    terminalType,
    actorType,
    officerPermissions
}) => {
    const safeSlots = isPlainObject(slots) ? slots : {};
    const permSet = new Set(Array.isArray(permissions) ? permissions : []);
    const officerPermSet = new Set(Array.isArray(officerPermissions) ? officerPermissions : []);
    const runnable = [];

    if (terminalType === 'teacher') {
        if (safeSlots.teacherTab) {
            runnable.push('teacherTab');
        }
        return runnable;
    }

    if (terminalType === 'kiosk') {
        if (safeSlots.kioskSlide) {
            runnable.push('kioskSlide');
        }
        if (safeSlots.kioskActionModal && permSet.has('kiosk:public-action')) {
            runnable.push('kioskActionModal');
        }
        if (
            safeSlots.officerPanel
            && actorType === 'student_officer'
            && terminalMode !== 'tablet_first'
            && permSet.has('student:officer-action')
        ) {
            const reqPerm = typeof safeSlots.officerPanel?.requiredOfficerPermission === 'string'
                ? safeSlots.officerPanel.requiredOfficerPermission.trim()
                : '';
            if (!reqPerm || officerPermSet.has(reqPerm)) {
                runnable.push('officerPanel');
            }
        }
        return runnable;
    }

    if (terminalType === 'student_tablet') {
        if (safeSlots.studentWidget) {
            runnable.push('studentWidget');
        }
        if (
            safeSlots.officerPanel
            && actorType === 'student_officer'
            && terminalMode !== 'kiosk_only'
            && permSet.has('student:officer-action')
        ) {
            const reqPerm = typeof safeSlots.officerPanel?.requiredOfficerPermission === 'string'
                ? safeSlots.officerPanel.requiredOfficerPermission.trim()
                : '';
            if (!reqPerm || officerPermSet.has(reqPerm)) {
                runnable.push('officerPanel');
            }
        }
        return runnable;
    }

    return runnable;
};

/**
 * List runnable L3 plugins for a specific terminal and actor in a class.
 */
const listRunnableL3PluginsForTerminal = (db, {
    classId,
    terminalType = 'teacher',
    actorType,
    roleNames = [],
    officerPermissions = [],
    enrollmentId = null,
    kernelVersion = KERNEL_VERSION
} = {}) => {
    const cleanClassId = String(classId || '').trim();
    if (!cleanClassId) return [];

    const cls = getClassRow(db, cleanClassId);
    const terminalMode = cls?.terminal_mode || 'hybrid';

    const rows = db.prepare(`
        SELECT
            cp.plugin_id,
            cp.version,
            cp.enabled,
            cp.config_json,
            pp.maintenance_status,
            pp.kernel_compat,
            pp.manifest_json,
            pp.ui_code
        FROM class_plugins cp
        INNER JOIN plugin_packages pp
            ON pp.plugin_id = cp.plugin_id AND pp.version = cp.version
        WHERE cp.class_id = ?
          AND cp.enabled = 1
          AND cp.plugin_id NOT LIKE 'official.%'
          AND cp.plugin_id NOT LIKE 'qiwu.%'
        ORDER BY cp.rowid ASC
    `).all(cleanClassId);

    const deployment = getDeploymentSettings(db);
    const results = [];

    for (const row of rows) {
        const manifest = parseJsonSafe(row.manifest_json, {}) || {};
        const compatRange = row.kernel_compat || manifest.kernelCompat || '';
        if (!compatRange || !isKernelCompatSatisfied(compatRange, kernelVersion)) {
            continue;
        }

        const requires = Array.isArray(manifest.requires) ? manifest.requires : [];
        let reqsMet = true;
        for (const reqItem of requires) {
            const reqStr = String(reqItem || '').trim();
            if (reqStr === 'school-mode' && deployment.mode !== 'school') {
                reqsMet = false;
                break;
            }
            if (reqStr.startsWith('plugin:')) {
                const depId = reqStr.slice('plugin:'.length).trim();
                const depRow = depId ? db.prepare(
                    'SELECT enabled FROM class_plugins WHERE class_id = ? AND plugin_id = ? LIMIT 1'
                ).get(cleanClassId, depId) : null;
                if (!depRow || Number(depRow.enabled) !== 1) {
                    reqsMet = false;
                    break;
                }
            }
        }
        if (!reqsMet) continue;

        const configSchema = Array.isArray(manifest.configSchema) ? manifest.configSchema : [];
        const config = mergePluginConfig(configSchema, row.config_json);
        const permissions = Array.isArray(manifest.permissions) ? manifest.permissions.map((p) => String(p)) : [];
        const slots = isPlainObject(manifest.slots) ? manifest.slots : {};

        const resolvedViewer = resolveOfficerContext(
            db,
            cleanClassId,
            { terminalType, actorType, roleNames, officerPermissions, enrollmentId },
            config
        );

        const runnableSlots = computeRunnableSlotsForTerminal({
            slots,
            permissions,
            terminalMode,
            terminalType: resolvedViewer.terminalType,
            actorType: resolvedViewer.actorType,
            officerPermissions: resolvedViewer.officerPermissions
        });

        if (runnableSlots.length === 0) {
            continue;
        }

        results.push({
            pluginId: row.plugin_id,
            name: manifest.name || row.plugin_id,
            description: manifest.description || '',
            version: row.version,
            category: manifest.category || 'custom',
            maintenanceStatus: row.maintenance_status || 'active',
            kernelCompat: compatRange,
            permissions,
            emits: Array.isArray(manifest.emits) ? manifest.emits : [],
            subscribes: Array.isArray(manifest.subscribes) ? manifest.subscribes : [],
            officerPermissions: Array.isArray(manifest.officerPermissions) ? manifest.officerPermissions : [],
            slots,
            runnableSlots,
            uiCode: typeof row.ui_code === 'string' ? row.ui_code : '',
            configSchema,
            config
        });
    }

    return results;
};

/**
 * Read installed L3 plugin configuration merged with configSchema defaults.
 */
const getClassPluginConfig = (db, classId, pluginId) => {
    const cleanClassId = String(classId || '').trim();
    const cleanPluginId = String(pluginId || '').trim();
    if (!cleanClassId || !cleanPluginId || cleanPluginId.startsWith('official.') || cleanPluginId.startsWith('qiwu.')) {
        return { ok: false, status: 400, code: 'NOT_L3_PLUGIN', error: '仅支持读取 L3 插件配置' };
    }

    const row = db.prepare(`
        SELECT cp.plugin_id, cp.version, cp.config_json, pp.manifest_json
        FROM class_plugins cp
        LEFT JOIN plugin_packages pp
            ON pp.plugin_id = cp.plugin_id AND pp.version = cp.version
        WHERE cp.class_id = ? AND cp.plugin_id = ?
        LIMIT 1
    `).get(cleanClassId, cleanPluginId);

    if (!row || row.manifest_json == null) {
        return { ok: false, status: 404, code: 'PLUGIN_NOT_INSTALLED', error: '当前班级未安装该 L3 插件' };
    }

    const manifest = parseJsonSafe(row.manifest_json, {}) || {};
    const configSchema = Array.isArray(manifest.configSchema) ? manifest.configSchema : [];
    const config = mergePluginConfig(configSchema, row.config_json);

    return {
        ok: true,
        pluginId: row.plugin_id,
        version: row.version,
        configSchema,
        config
    };
};

const validatePluginConfig = (configSchema, configPatch) => {
    const schemaMap = new Map();
    for (const field of configSchema) {
        if (isPlainObject(field) && typeof field.key === 'string' && field.key.trim()) {
            schemaMap.set(field.key.trim(), field);
        }
    }

    const validatedPatch = {};
    for (const [rawKey, rawVal] of Object.entries(configPatch)) {
        const key = String(rawKey || '').trim();
        const field = schemaMap.get(key);
        if (!field) {
            return {
                ok: false,
                status: 400,
                code: 'UNKNOWN_CONFIG_KEY',
                error: `未知插件配置项: ${key}`
            };
        }

        const fieldType = String(field.type || 'string').trim().toLowerCase();
        if (fieldType === 'boolean') {
            if (typeof rawVal !== 'boolean') {
                return {
                    ok: false,
                    status: 400,
                    code: 'INVALID_CONFIG_VALUE',
                    error: `配置项 ${field.label || key} 必须为布尔值`
                };
            }
            validatedPatch[key] = rawVal;
            continue;
        }

        if (fieldType === 'number' || fieldType === 'integer') {
            if (typeof rawVal === 'boolean' || rawVal === null || rawVal === '') {
                return {
                    ok: false,
                    status: 400,
                    code: 'INVALID_CONFIG_VALUE',
                    error: `配置项 ${field.label || key} 必须为有效数字`
                };
            }
            const num = Number(rawVal);
            if (!Number.isFinite(num)) {
                return {
                    ok: false,
                    status: 400,
                    code: 'INVALID_CONFIG_VALUE',
                    error: `配置项 ${field.label || key} 必须为有效数字`
                };
            }
            if (fieldType === 'integer' && !Number.isInteger(num)) {
                return {
                    ok: false,
                    status: 400,
                    code: 'INVALID_CONFIG_VALUE',
                    error: `配置项 ${field.label || key} 必须为整数`
                };
            }
            if (field.min !== undefined && num < Number(field.min)) {
                return {
                    ok: false,
                    status: 400,
                    code: 'CONFIG_OUT_OF_RANGE',
                    error: `配置项 ${field.label || key} 不能小于 ${field.min}`
                };
            }
            if (field.max !== undefined && num > Number(field.max)) {
                return {
                    ok: false,
                    status: 400,
                    code: 'CONFIG_OUT_OF_RANGE',
                    error: `配置项 ${field.label || key} 不能大于 ${field.max}`
                };
            }
            validatedPatch[key] = num;
            continue;
        }

        if (typeof rawVal !== 'string') {
            return {
                ok: false,
                status: 400,
                code: 'INVALID_CONFIG_VALUE',
                error: `配置项 ${field.label || key} 必须为字符串`
            };
        }
        if (field.maxLength !== undefined && rawVal.length > Number(field.maxLength)) {
            return {
                ok: false,
                status: 400,
                code: 'CONFIG_OUT_OF_RANGE',
                error: `配置项 ${field.label || key} 长度不能超过 ${field.maxLength}`
            };
        }
        if (Array.isArray(field.options) && field.options.length > 0) {
            const allowedValues = field.options.map((opt) => (isPlainObject(opt) ? String(opt.value) : String(opt)));
            if (!allowedValues.includes(rawVal)) {
                return {
                    ok: false,
                    status: 400,
                    code: 'INVALID_CONFIG_VALUE',
                    error: `配置项 ${field.label || key} 取值不在允许选项内`
                };
            }
        }
        validatedPatch[key] = rawVal;
    }

    return { ok: true, validatedPatch };
};

/**
 * Validate configPatch against manifest.configSchema and persist to class_plugins.config_json.
 */
const updateClassPluginConfig = (db, classId, pluginId, configPatch, nowMs = Date.now()) => {
    if (!isPlainObject(configPatch)) {
        return { ok: false, status: 400, code: 'INVALID_CONFIG_PATCH', error: '配置参数必须是 JSON 对象' };
    }

    const currentRes = getClassPluginConfig(db, classId, pluginId);
    if (!currentRes.ok) return currentRes;

    const check = validatePluginConfig(currentRes.configSchema, configPatch);
    if (!check.ok) return check;
    const { validatedPatch } = check;
    const nextConfig = {
        ...currentRes.config,
        ...validatedPatch
    };
    const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();

    db.transaction(() => {
        db.prepare(`
            UPDATE class_plugins
            SET config_json = ?
            WHERE class_id = ? AND plugin_id = ?
        `).run(JSON.stringify(nextConfig), String(classId).trim(), String(pluginId).trim());
        bumpClassMetaUpdatedAt(db, String(classId).trim(), ts);
    })();

    return {
        ok: true,
        pluginId: currentRes.pluginId,
        version: currentRes.version,
        configSchema: currentRes.configSchema,
        config: nextConfig
    };
};

// ==================== 纯 JSON 预快照构建 ====================

const readExamSnapshot = (db, classId, terminalType, enrollmentId) => {
    // Physical terminal boundary: kiosk NEVER receives exam data.
    if (terminalType === 'kiosk') {
        return null;
    }

    const archives = db.prepare(`
        SELECT id, exam_key, title, exam_date, metadata_json, sort_order
        FROM exam_archives
        WHERE class_id = ?
        ORDER BY sort_order ASC, created_at DESC
    `).all(classId);

    if (terminalType === 'student_tablet') {
        if (!enrollmentId) return [];
        const scoreStmt = db.prepare(`
            SELECT scores_json, legacy_rank_json
            FROM exam_scores
            WHERE exam_archive_id = ? AND class_id = ? AND enrollment_id = ?
            LIMIT 1
        `);
        const ownExams = [];
        for (const arch of archives) {
            const scoreRow = scoreStmt.get(arch.id, classId, enrollmentId);
            if (!scoreRow) continue;
            const parsedScores = parseJsonSafe(scoreRow.scores_json, {});
            const parsedRank = parseJsonSafe(scoreRow.legacy_rank_json, null);
            const itemMeta = parseJsonSafe(arch.metadata_json, {}) || {};
            ownExams.push({
                id: itemMeta.legacyId ?? arch.exam_key,
                name: arch.title || itemMeta.rawTitle || arch.exam_key,
                examDate: arch.exam_date || itemMeta.rawExamDate || null,
                ts: Number(itemMeta.ts) || null,
                record: parsedScores && parsedScores.__absentRecord ? {} : (parsedScores || {}),
                rank: parsedRank || null
            });
        }
        return ownExams;
    }

    if (terminalType === 'teacher' || terminalType === 'system') {
        const scoreRows = db.prepare(`
            SELECT exam_archive_id, enrollment_id, student_key, scores_json, legacy_rank_json
            FROM exam_scores
            WHERE class_id = ?
            ORDER BY rowid ASC
        `).all(classId);

        const scoresByArch = new Map();
        for (const sRow of scoreRows) {
            if (!scoresByArch.has(sRow.exam_archive_id)) {
                scoresByArch.set(sRow.exam_archive_id, []);
            }
            scoresByArch.get(sRow.exam_archive_id).push(sRow);
        }

        return archives.map((arch) => {
            const itemMeta = parseJsonSafe(arch.metadata_json, {}) || {};
            const rows = scoresByArch.get(arch.id) || [];
            const records = {};
            const ranks = {};
            for (const sRow of rows) {
                const key = (sRow.enrollment_id && !sRow.enrollment_id.startsWith('review:') && !sRow.enrollment_id.startsWith('legacy:'))
                    ? sRow.enrollment_id
                    : sRow.student_key;
                const parsedScores = parseJsonSafe(sRow.scores_json, {});
                if (!isPlainObject(parsedScores) || !Object.prototype.hasOwnProperty.call(parsedScores, '__absentRecord')) {
                    records[key] = parsedScores;
                }
                if (sRow.legacy_rank_json != null) {
                    ranks[key] = parseJsonSafe(sRow.legacy_rank_json, null);
                }
            }
            return {
                id: itemMeta.legacyId ?? arch.exam_key,
                name: arch.title || itemMeta.rawTitle || arch.exam_key,
                examDate: arch.exam_date || itemMeta.rawExamDate || null,
                ts: Number(itemMeta.ts) || null,
                records,
                ranks
            };
        });
    }

    return null;
};

const buildRuntimeSnapshot = ({ db, plugin, viewer, nowMs, kernelVersion }) => {
    const classId = plugin.classId;
    const permSet = new Set(plugin.permissions);
    const deployment = getDeploymentSettings(db);
    const cls = getClassRow(db, classId);
    const classConfig = readClassConfigSafe(db, classId);
    const sys = isPlainObject(classConfig.systemConfig) ? classConfig.systemConfig : {};
    const customLabels = isPlainObject(sys.pointLabels) ? sys.pointLabels : {};

    const resolvedViewer = resolveOfficerContext(db, classId, viewer, plugin.config);
    const terminalMode = cls?.terminal_mode || 'hybrid';
    const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();

    let roster = [];
    if (permSet.has('roster:read')) {
        const rows = db.prepare(`
            SELECT
                ce.id,
                ce.seat_or_no,
                ce.group_id,
                ce.dorm_id,
                ce.zizai,
                ce.penalty,
                ce.balance,
                sa.name,
                sa.student_no
            FROM class_enrollments ce
            INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
            WHERE ce.class_id = ? AND ce.status = 'active'
            ORDER BY ce.rowid ASC
        `).all(classId);

        roster = rows.map((row) => ({
            enrollmentId: row.id,
            studentNo: row.student_no || '',
            name: row.name,
            groupId: row.group_id || null,
            dormId: row.dorm_id || null,
            seatOrNo: row.seat_or_no || null,
            zizai: Number(row.zizai) || 0,
            penalty: Number(row.penalty) || 0,
            balance: Number(row.balance) || 0
        }));
    }

    let publicLedger = [];
    if (permSet.has('ledger:read')) {
        publicLedger = listPublicLedger({
            db,
            classId,
            viewer: {
                terminalType: resolvedViewer.terminalType,
                enrollmentId: resolvedViewer.enrollmentId
            },
            limit: 200
        }).entries;
    }

    let fullLedger = [];
    if (resolvedViewer.terminalType === 'teacher' && permSet.has('ledger:read')) {
        const rows = db.prepare(`
            SELECT pl.*, sa.name AS student_name
            FROM point_ledger pl
            LEFT JOIN class_enrollments ce ON ce.id = pl.enrollment_id
            LEFT JOIN student_accounts sa ON sa.id = ce.student_account_id
            WHERE pl.class_id = ? AND pl.status = 'applied'
            ORDER BY pl.seq DESC, pl.event_ts_ms DESC, pl.rowid DESC
            LIMIT 500
        `).all(classId);
        fullLedger = rows.map(formatLedgerRowSummary);
    }

    const storage = {};
    if (permSet.has('storage:readwrite')) {
        const storageRows = db.prepare(`
            SELECT storage_key, storage_value
            FROM plugin_storage
            WHERE class_id = ? AND plugin_id = ?
            ORDER BY storage_key ASC
        `).all(classId, plugin.pluginId);

        for (const row of storageRows) {
            const parsedVal = parseJsonSafe(row.storage_value, null);
            storage[row.storage_key] = parsedVal;
        }
    }

    let exams = null;
    if (resolvedViewer.terminalType !== 'kiosk' && permSet.has('exam:read')) {
        exams = readExamSnapshot(db, classId, resolvedViewer.terminalType, resolvedViewer.enrollmentId);
    }

    const snapshot = {
        nowMs: ts,
        kernelVersion,
        pluginId: plugin.pluginId,
        permissions: plugin.permissions,
        emits: plugin.emits.map((e) => (typeof e === 'string' ? e : e?.event)).filter(Boolean),
        config: plugin.config,
        deployment: {
            mode: deployment.mode,
            kernelVersion
        },
        classSettings: {
            terminalMode,
            publicPenaltyFeed: sys.publicPenaltyFeed !== false,
            pointLabels: {
                zizai: String(customLabels.zizai || '自在分'),
                penalty: String(customLabels.penalty || '扣分'),
                balance: String(customLabels.balance || '余额')
            },
            categories: [...STANDARD_POINT_CATEGORIES]
        },
        viewer: {
            terminalType: resolvedViewer.terminalType,
            actorType: resolvedViewer.actorType,
            clientType: resolvedViewer.clientType,
            isPublicView: resolvedViewer.isPublicView,
            enrollmentId: resolvedViewer.enrollmentId,
            roleNames: resolvedViewer.roleNames,
            officerPermissions: resolvedViewer.officerPermissions
        },
        roster,
        publicLedger,
        fullLedger,
        storage,
        exams
    };

    return { snapshot, resolvedViewer, terminalMode };
};

// ==================== 沙盒内部引导与执行脚本（零宿主机引用） ====================

const VM_RUNTIME_BOOTSTRAP_SCRIPT = `
    var __snap = JSON.parse(__global.__cmSnapshotJson);
    var __mode = String(__global.__cmMode || 'view');
    var __actionName = String(__global.__cmActionName || '');
    var __payload = JSON.parse(__global.__cmPayloadJson || 'null');

    delete __global.__cmSnapshotJson;
    delete __global.__cmMode;
    delete __global.__cmActionName;
    delete __global.__cmPayloadJson;

    var __perms = Object.create(null);
    for (var i = 0; i < __snap.permissions.length; i += 1) {
        __perms[__snap.permissions[i]] = true;
    }

    var __officerPermSet = Object.create(null);
    var __officerPermsArr = (__snap.viewer && Array.isArray(__snap.viewer.officerPermissions))
        ? __snap.viewer.officerPermissions
        : [];
    for (var j = 0; j < __officerPermsArr.length; j += 1) {
        __officerPermSet[String(__officerPermsArr[j])] = true;
    }

    var __intents = [];
    var __nowMs = Number(__snap.nowMs) || 0;
    var __pad2 = function(n) { return n < 10 ? '0' + n : String(n); };

    var __clone = function(val) {
        if (val === undefined || val === null || typeof val !== 'object') return val;
        return JSON.parse(JSON.stringify(val));
    };

    var __rosterList = Array.isArray(__snap.roster) ? __snap.roster : [];
    var __rosterById = Object.create(null);
    for (var rIdx = 0; rIdx < __rosterList.length; rIdx += 1) {
        var stu = __rosterList[rIdx];
        if (stu && stu.enrollmentId) {
            __rosterById[String(stu.enrollmentId)] = stu;
        }
    }

    var __storageMem = Object.create(null);
    if (__snap.storage && typeof __snap.storage === 'object') {
        var sKeys = Object.keys(__snap.storage);
        for (var kIdx = 0; kIdx < sKeys.length; kIdx += 1) {
            __storageMem[sKeys[kIdx]] = __snap.storage[sKeys[kIdx]];
        }
    }

    var __isKiosk = __snap.viewer && __snap.viewer.terminalType === 'kiosk';
    var __isTeacher = __snap.viewer && __snap.viewer.terminalType === 'teacher';
    var __isTablet = __snap.viewer && __snap.viewer.terminalType === 'student_tablet';

    var __filterLedger = function(list, opts) {
        var options = (opts && typeof opts === 'object') ? opts : {};
        var since = Number(options.since);
        var hasSince = Number.isFinite(since);
        var maxLimit = Math.max(1, Math.min(200, Number(options.limit) || 50));
        var out = [];
        for (var idx = 0; idx < list.length; idx += 1) {
            var item = list[idx];
            if (!item) continue;
            if (hasSince && Number(item.eventTsMs || 0) < since) continue;
            out.push(__clone(item));
            if (out.length >= maxLimit) break;
        }
        return out;
    };

    var __ctx = {
        now: function() { return __nowMs; },
        time: {
            formatDate: function(ms) {
                var n = Number(ms);
                var d = new Date(Number.isFinite(n) ? n : __nowMs);
                return d.getFullYear() + '-' + __pad2(d.getMonth() + 1) + '-' + __pad2(d.getDate());
            },
            formatHM: function(ms) {
                var n = Number(ms);
                var d = new Date(Number.isFinite(n) ? n : __nowMs);
                return __pad2(d.getHours()) + ':' + __pad2(d.getMinutes());
            }
        },
        config: __clone(__snap.config || {}),
        deployment: __clone(__snap.deployment || {}),
        classSettings: __clone(__snap.classSettings || {}),
        viewer: {
            terminalType: __snap.viewer.terminalType,
            actorType: __snap.viewer.actorType,
            clientType: __snap.viewer.clientType,
            isPublicView: Boolean(__snap.viewer.isPublicView),
            enrollmentId: __snap.viewer.enrollmentId || null,
            roleNames: Array.isArray(__snap.viewer.roleNames) ? __snap.viewer.roleNames.slice() : [],
            hasOfficerPermission: function(key) {
                if (__snap.viewer.actorType !== 'student_officer') return false;
                return Boolean(__officerPermSet[String(key || '')]);
            }
        },
        kiosk: {
            announce: function(opts) {
                var o = (opts && typeof opts === 'object') ? opts : {};
                __intents.push({
                    type: 'kiosk.announce',
                    payload: {
                        title: o.title != null ? String(o.title) : '',
                        subtitle: o.subtitle != null ? String(o.subtitle) : '',
                        tone: o.tone != null ? String(o.tone) : 'honor'
                    }
                });
                return { ok: true, queued: true };
            }
        }
    };

    if (__perms['roster:read'] || __perms['roster:write-group']) {
        __ctx.roster = {
            list: function() {
                if (!__perms['roster:read']) return [];
                return __clone(__rosterList);
            },
            getById: function(enrollmentId) {
                if (!__perms['roster:read']) return null;
                var found = __rosterById[String(enrollmentId || '')];
                return found ? __clone(found) : null;
            }
        };
        if (__perms['roster:write-group']) {
            __ctx.roster.updateGroups = function(assignments) {
                var cloned = __clone(assignments || {});
                if (cloned && typeof cloned === 'object' && !Array.isArray(cloned)) {
                    var ids = Object.keys(cloned);
                    for (var gIdx = 0; gIdx < ids.length; gIdx += 1) {
                        var eid = ids[gIdx];
                        if (__rosterById[eid]) {
                            __rosterById[eid].groupId = cloned[eid] ? String(cloned[eid]) : null;
                        }
                    }
                }
                __intents.push({
                    type: 'roster.updateGroups',
                    assignments: cloned
                });
                return { ok: true, queued: true };
            };
        }
    }

    if (__perms['ledger:read'] || __perms['ledger:write']) {
        __ctx.ledger = {
            listPublic: function(opts) {
                if (!__perms['ledger:read']) return [];
                return __filterLedger(Array.isArray(__snap.publicLedger) ? __snap.publicLedger : [], opts);
            }
        };
        if (__isTeacher && __perms['ledger:read']) {
            __ctx.ledger.list = function(opts) {
                return __filterLedger(Array.isArray(__snap.fullLedger) ? __snap.fullLedger : [], opts);
            };
        }
        if (__perms['ledger:write']) {
            __ctx.ledger.adjust = function(opts) {
                __intents.push({
                    type: 'ledger.adjust',
                    payload: __clone(opts || {})
                });
                return { ok: true, queued: true };
            };
        }
    }

    if (__perms['storage:readwrite']) {
        __ctx.storage = {
            get: function(key) {
                var sk = String(key);
                if (!Object.prototype.hasOwnProperty.call(__storageMem, sk)) return null;
                return __clone(__storageMem[sk]);
            },
            set: function(key, val) {
                var sk = String(key);
                var clonedVal = val === undefined ? null : __clone(val);
                __storageMem[sk] = clonedVal;
                __intents.push({
                    type: 'storage.set',
                    key: sk,
                    value: clonedVal
                });
                return { ok: true, queued: true };
            },
            delete: function(key) {
                var sk = String(key);
                delete __storageMem[sk];
                __intents.push({
                    type: 'storage.delete',
                    key: sk
                });
                return { ok: true, queued: true };
            },
            listKeys: function(prefix) {
                var p = String(prefix || '');
                var keys = Object.keys(__storageMem);
                var out = [];
                for (var idx = 0; idx < keys.length; idx += 1) {
                    if (keys[idx].indexOf(p) === 0) out.push(keys[idx]);
                }
                return out;
            }
        };
    }

    if (__perms['events:emit']) {
        __ctx.events = {
            emit: function(eventName, eventPayload) {
                __intents.push({
                    type: 'events.emit',
                    eventName: String(eventName || ''),
                    payload: __clone(eventPayload === undefined ? {} : eventPayload)
                });
                return { ok: true, queued: true };
            }
        };
    }

    // Physical terminal boundary: ctx.exam is NEVER mounted in kiosk mode.
    if (!__isKiosk && __perms['exam:read']) {
        var __examsData = Array.isArray(__snap.exams) ? __snap.exams : [];
        __ctx.exam = {
            list: function() {
                if (__isTablet) return [];
                return __clone(__examsData);
            },
            getOwn: function() {
                if (!__isTablet) return null;
                return __clone(__examsData);
            }
        };
    }

    var __exported = (module && module.exports !== exports) ? module.exports : exports;
    var __result = {
        status: 'ok',
        data: null,
        intents: [],
        actionMeta: null,
        error: null
    };

    try {
        if (!__exported || (typeof __exported !== 'object' && typeof __exported !== 'function')) {
            __result.status = 'invalid_exports';
            __result.error = '插件服务端代码未导出有效对象';
        } else if (__mode === 'view') {
            if (typeof __exported.getViewData === 'function') {
                var __viewRes = __exported.getViewData(__ctx);
                if (__viewRes && typeof __viewRes.then === 'function') {
                    __result.status = 'async_error';
                    __result.error = 'getViewData 必须为同步函数，不得返回 Promise';
                } else {
                    __result.data = __viewRes === undefined ? null : __viewRes;
                    __result.intents = __intents;
                }
            } else {
                __result.data = null;
                __result.intents = __intents;
            }
        } else if (__mode === 'action') {
            var __actions = (__exported.actions && typeof __exported.actions === 'object')
                ? __exported.actions
                : null;
            var __def = (__actions && Object.prototype.hasOwnProperty.call(__actions, __actionName))
                ? __actions[__actionName]
                : null;

            if (!__def || (typeof __def !== 'function' && (typeof __def !== 'object' || typeof __def.handler !== 'function'))) {
                __result.status = 'action_not_found';
                __result.error = '插件未定义动作: ' + __actionName;
            } else {
                var __handler = typeof __def === 'function' ? __def : __def.handler;
                var __meta = {
                    allowTeacher: Boolean(__def.allowTeacher),
                    allowStudent: Boolean(__def.allowStudent),
                    allowKiosk: Boolean(__def.allowKiosk),
                    allowOfficer: Boolean(__def.allowOfficer),
                    requiredOfficerPermission: typeof __def.requiredOfficerPermission === 'string'
                        ? __def.requiredOfficerPermission.trim()
                        : ''
                };
                __result.actionMeta = __meta;

                var __tt = __snap.viewer.terminalType;
                var __at = __snap.viewer.actorType;
                var __tm = __snap.classSettings.terminalMode || 'hybrid';
                var __allowed = false;
                var __denyReason = '当前终端或身份无权触发此插件动作';

                if (__tt === 'teacher') {
                    if (__at === 'teacher' && __meta.allowTeacher) {
                        __allowed = true;
                    } else {
                        __denyReason = '该插件动作未授权教师端调用（需 allowTeacher: true）';
                    }
                } else if (__tt === 'student_tablet') {
                    if (__at === 'student_officer' && (__meta.requiredOfficerPermission || __meta.allowOfficer)) {
                        if (__tm === 'kiosk_only') {
                            __denyReason = '当前班级为纯一体机模式，班委操作请在教室一体机 PIN 抽屉进行';
                        } else if (!__perms['student:officer-action']) {
                            __denyReason = '插件未声明 student:officer-action 权限';
                        } else if (__meta.requiredOfficerPermission && !__ctx.viewer.hasOfficerPermission(__meta.requiredOfficerPermission)) {
                            __denyReason = '缺少所需班委权限: ' + __meta.requiredOfficerPermission;
                        } else {
                            __allowed = true;
                        }
                    } else if ((__at === 'student' || __at === 'student_officer') && __meta.allowStudent) {
                        if (!__perms['student:action']) {
                            __denyReason = '插件未声明 student:action 权限';
                        } else {
                            __allowed = true;
                        }
                    } else {
                        __denyReason = '该插件动作未授权学生平板端调用';
                    }
                } else if (__tt === 'kiosk') {
                    if (__at === 'student_officer' && (__meta.requiredOfficerPermission || __meta.allowOfficer)) {
                        if (__tm === 'tablet_first') {
                            __denyReason = '当前班级为平板协同模式，班委操作请在学生平板进行';
                        } else if (!__perms['student:officer-action']) {
                            __denyReason = '插件未声明 student:officer-action 权限';
                        } else if (__meta.requiredOfficerPermission && !__ctx.viewer.hasOfficerPermission(__meta.requiredOfficerPermission)) {
                            __denyReason = '缺少所需班委权限: ' + __meta.requiredOfficerPermission;
                        } else {
                            __allowed = true;
                        }
                    } else if (__at === 'student' && __meta.allowStudent) {
                        if (!__perms['student:action']) {
                            __denyReason = '插件未声明 student:action 权限';
                        } else {
                            __allowed = true;
                        }
                    } else if (__meta.allowKiosk) {
                        if (!__perms['kiosk:public-action']) {
                            __denyReason = '插件未声明 kiosk:public-action 权限';
                        } else {
                            __allowed = true;
                        }
                    } else {
                        __denyReason = '该插件动作未授权一体机端调用';
                    }
                } else if (__tt === 'system') {
                    __allowed = true;
                }

                if (!__allowed) {
                    __result.status = 'action_forbidden';
                    __result.error = __denyReason;
                } else {
                    var __actRes = __handler(__ctx, __payload);
                    if (__actRes && typeof __actRes.then === 'function') {
                        __result.status = 'async_error';
                        __result.error = '动作处理器必须为同步函数，不得返回 Promise';
                    } else {
                        __result.data = __actRes === undefined ? null : __actRes;
                        __result.intents = __intents;
                    }
                }
            }
        }
    } catch (err) {
        __result.status = 'threw';
        try {
            __result.error = err && typeof err.message === 'string' ? err.message : String(err);
        } catch (_) {
            __result.error = '插件沙盒执行异常';
        }
    }

    __global.__cmRuntimeResultJson = JSON.stringify(__result);
`;

const verifyActionAuthorizationOnHost = ({ actionMeta, plugin, resolvedViewer, terminalMode }) => {
    if (!isPlainObject(actionMeta)) {
        return { ok: false, status: 403, code: 'PLUGIN_ACTION_FORBIDDEN', error: '缺少有效的动作权限元信息' };
    }

    const permSet = new Set(plugin.permissions);
    const officerPermSet = new Set(resolvedViewer.officerPermissions);
    const tt = resolvedViewer.terminalType;
    const at = resolvedViewer.actorType;
    const reqPerm = typeof actionMeta.requiredOfficerPermission === 'string'
        ? actionMeta.requiredOfficerPermission.trim()
        : '';

    if (tt === 'teacher') {
        if (at === 'teacher' && actionMeta.allowTeacher === true) {
            return { ok: true };
        }
        return { ok: false, status: 403, code: 'PLUGIN_ACTION_FORBIDDEN', error: '该动作未授权教师端调用' };
    }

    if (tt === 'student_tablet') {
        if (at === 'student_officer' && (reqPerm || actionMeta.allowOfficer === true)) {
            if (terminalMode === 'kiosk_only') {
                return { ok: false, status: 403, code: 'TERMINAL_MODE_FORBIDDEN', error: '当前班级为纯一体机模式，班委操作请在教室一体机操作' };
            }
            if (!permSet.has('student:officer-action')) {
                return { ok: false, status: 403, code: 'PLUGIN_PERMISSION_DENIED', error: '插件未声明 student:officer-action 权限' };
            }
            if (reqPerm && !officerPermSet.has(reqPerm)) {
                return { ok: false, status: 403, code: 'OFFICER_PERMISSION_DENIED', error: `缺少班委权限: ${reqPerm}` };
            }
            return { ok: true };
        }
        if ((at === 'student' || at === 'student_officer') && actionMeta.allowStudent === true) {
            if (!permSet.has('student:action')) {
                return { ok: false, status: 403, code: 'PLUGIN_PERMISSION_DENIED', error: '插件未声明 student:action 权限' };
            }
            return { ok: true };
        }
        return { ok: false, status: 403, code: 'PLUGIN_ACTION_FORBIDDEN', error: '该动作未授权学生平板端调用' };
    }

    if (tt === 'kiosk') {
        if (at === 'student_officer' && (reqPerm || actionMeta.allowOfficer === true)) {
            if (terminalMode === 'tablet_first') {
                return { ok: false, status: 403, code: 'TERMINAL_MODE_FORBIDDEN', error: '当前班级为平板协同模式，班委操作请在学生平板操作' };
            }
            if (!permSet.has('student:officer-action')) {
                return { ok: false, status: 403, code: 'PLUGIN_PERMISSION_DENIED', error: '插件未声明 student:officer-action 权限' };
            }
            if (reqPerm && !officerPermSet.has(reqPerm)) {
                return { ok: false, status: 403, code: 'OFFICER_PERMISSION_DENIED', error: `缺少班委权限: ${reqPerm}` };
            }
            return { ok: true };
        }
        if (at === 'student' && actionMeta.allowStudent === true) {
            if (!permSet.has('student:action')) {
                return { ok: false, status: 403, code: 'PLUGIN_PERMISSION_DENIED', error: '插件未声明 student:action 权限' };
            }
            return { ok: true };
        }
        if (actionMeta.allowKiosk === true) {
            if (!permSet.has('kiosk:public-action')) {
                return { ok: false, status: 403, code: 'PLUGIN_PERMISSION_DENIED', error: '插件未声明 kiosk:public-action 权限' };
            }
            return { ok: true };
        }
        return { ok: false, status: 403, code: 'PLUGIN_ACTION_FORBIDDEN', error: '该动作未授权一体机端调用' };
    }

    if (tt === 'system') {
        return { ok: true };
    }

    return { ok: false, status: 403, code: 'PLUGIN_ACTION_FORBIDDEN', error: '未知终端类型，拒绝执行动作' };
};

const runPluginCodeInIsolatedVm = ({
    plugin,
    snapshot,
    mode,
    actionName = '',
    payload = null
}) => {
    const serverCode = typeof plugin.serverCode === 'string' ? plugin.serverCode : '';
    if (!serverCode.trim()) {
        if (mode === 'view') {
            return {
                ok: true,
                result: { status: 'ok', data: null, intents: [], actionMeta: null, error: null }
            };
        }
        return {
            ok: false,
            status: 404,
            code: 'PLUGIN_ACTION_NOT_FOUND',
            error: `插件未实现动作 ${actionName}`
        };
    }

    // Syntax pre-check guarantees serverCode is valid standalone JS before isolating inside an IIFE.
    try {
        new vm.Script(serverCode, { filename: `${plugin.pluginId}.server.js` });
    } catch (err) {
        return {
            ok: false,
            status: 400,
            code: 'PLUGIN_SYNTAX_ERROR',
            error: `插件服务端代码语法错误: ${err?.message || String(err)}`
        };
    }

    // Zero host-function / zero host-object reference sandbox: only primitive strings cross the boundary.
    const sandbox = Object.create(null);
    sandbox.__cmSnapshotJson = JSON.stringify(snapshot);
    sandbox.__cmMode = String(mode);
    sandbox.__cmActionName = String(actionName || '');
    sandbox.__cmPayloadJson = JSON.stringify(payload === undefined ? null : payload);
    sandbox.__cmRuntimeResultJson = '';

    vm.createContext(sandbox, {
        codeGeneration: { strings: false, wasm: false }
    });

    const combinedScript = [
        'var exports = {};',
        'var module = { exports: exports };',
        '(function(exports, module) {',
        serverCode,
        '\n})(exports, module);',
        '(function(__global) {',
        VM_RUNTIME_BOOTSTRAP_SCRIPT,
        '})(this);'
    ].join('\n');

    try {
        const script = new vm.Script(combinedScript, {
            filename: `${plugin.pluginId}.runtime.js`
        });
        script.runInContext(sandbox, { timeout: VM_EXEC_TIMEOUT_MS });
    } catch (err) {
        let msg = '沙盒执行失败';
        try {
            msg = typeof err?.message === 'string' ? err.message : String(err);
        } catch (_) {}
        const isTimeout = err?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' || /timed out/i.test(msg);
        return {
            ok: false,
            status: isTimeout ? 408 : 400,
            code: isTimeout ? 'PLUGIN_TIMEOUT' : 'PLUGIN_EXECUTION_ERROR',
            error: isTimeout ? `插件执行超时（超过 ${VM_EXEC_TIMEOUT_MS}ms 硬限制）` : `插件沙盒执行错误: ${msg}`
        };
    }

    const rawResultJson = sandbox.__cmRuntimeResultJson;
    if (typeof rawResultJson !== 'string' || !rawResultJson) {
        return {
            ok: false,
            status: 500,
            code: 'PLUGIN_RUNTIME_ERROR',
            error: '插件沙盒未返回有效 JSON 结果'
        };
    }

    const byteSize = Buffer.byteLength(rawResultJson, 'utf8');
    if (byteSize > MAX_PLUGIN_OUTPUT_BYTES) {
        return {
            ok: false,
            status: 400,
            code: 'PLUGIN_OUTPUT_TOO_LARGE',
            error: `插件输出体积（${byteSize} 字节）超过 ${MAX_PLUGIN_OUTPUT_BYTES} 字节上限`
        };
    }

    let parsed = null;
    try {
        parsed = JSON.parse(rawResultJson);
    } catch (err) {
        return {
            ok: false,
            status: 400,
            code: 'PLUGIN_OUTPUT_INVALID_JSON',
            error: `插件输出无法解析为 JSON: ${err?.message || String(err)}`
        };
    }

    if (!isPlainObject(parsed)) {
        return {
            ok: false,
            status: 500,
            code: 'PLUGIN_RUNTIME_ERROR',
            error: '插件返回结果结构异常'
        };
    }

    return { ok: true, result: parsed };
};

// ==================== 宿主机 Intent 校验与原子提交 ====================

const isDeclaredEmitEvent = (manifestEmits, eventName) => {
    const clean = String(eventName || '').trim();
    if (!clean) return false;
    const stripped = stripEventVersion(clean);
    for (const item of manifestEmits || []) {
        const raw = typeof item === 'string' ? item : item?.event;
        const declared = typeof raw === 'string' ? raw.trim() : '';
        if (!declared) continue;
        if (declared === clean) return true;
        if (!declared.includes('@') && stripped === declared) return true;
    }
    return false;
};

const normalizeLedgerAdjustSpec = (payload) => {
    if (!isPlainObject(payload)) {
        return { ok: false, error: 'ledger.adjust 参数必须是对象' };
    }
    const enrollmentId = typeof payload.enrollmentId === 'string' ? payload.enrollmentId.trim() : '';
    if (!enrollmentId) {
        return { ok: false, error: 'ledger.adjust 缺少 enrollmentId' };
    }

    const category = typeof payload.category === 'string' ? payload.category.trim() : '';
    if (!isValidStandardCategory(category)) {
        return {
            ok: false,
            code: 'INVALID_POINT_CATEGORY',
            error: `积分分类必须为标准 7 分类之一（${STANDARD_POINT_CATEGORIES.join('/')}），当前为: ${category || '(空)'}`
        };
    }

    const scene = normalizeStandardScene(payload.scene);
    const subCategory = typeof payload.subCategory === 'string' && payload.subCategory.trim()
        ? payload.subCategory.trim().slice(0, 40)
        : null;
    const reason = typeof payload.reason === 'string' && payload.reason.trim()
        ? payload.reason.trim().slice(0, 120)
        : '';

    let deltaZizai = 0;
    let deltaPenalty = 0;
    let deltaBalance = 0;
    let effectiveDelta = 0;

    if (payload.delta !== undefined && payload.delta !== null && payload.delta !== '') {
        const numDelta = Number(payload.delta);
        if (!Number.isFinite(numDelta) || numDelta === 0) {
            return { ok: false, code: 'INVALID_POINT_DELTA', error: 'ledger.adjust delta 必须为非零有限数值' };
        }
        if (Math.abs(numDelta) > MAX_POINT_ABS_DELTA) {
            return {
                ok: false,
                code: 'POINT_DELTA_EXCEEDED',
                error: `单次积分调整绝对值不得超过 ${MAX_POINT_ABS_DELTA} 分`
            };
        }
        deltaZizai = numDelta > 0 ? numDelta : 0;
        deltaPenalty = numDelta < 0 ? Math.abs(numDelta) : 0;
        deltaBalance = numDelta;
        effectiveDelta = numDelta;
    } else {
        const hasAnyTrack = ['zizai', 'penalty', 'balance'].some(
            (k) => payload[k] !== undefined && payload[k] !== null && payload[k] !== ''
        );
        if (!hasAnyTrack) {
            return { ok: false, code: 'INVALID_POINT_DELTA', error: 'ledger.adjust 缺少有效的分值参数' };
        }
        deltaZizai = payload.zizai !== undefined && payload.zizai !== null && payload.zizai !== '' ? Number(payload.zizai) : 0;
        deltaPenalty = payload.penalty !== undefined && payload.penalty !== null && payload.penalty !== '' ? Number(payload.penalty) : 0;
        deltaBalance = payload.balance !== undefined && payload.balance !== null && payload.balance !== '' ? Number(payload.balance) : 0;

        if (![deltaZizai, deltaPenalty, deltaBalance].every(Number.isFinite)) {
            return { ok: false, code: 'INVALID_POINT_DELTA', error: '积分分值必须为有效数值' };
        }
        if ([deltaZizai, deltaPenalty, deltaBalance].some((v) => Math.abs(v) > MAX_POINT_ABS_DELTA)) {
            return {
                ok: false,
                code: 'POINT_DELTA_EXCEEDED',
                error: `单次积分调整绝对值不得超过 ${MAX_POINT_ABS_DELTA} 分`
            };
        }
        effectiveDelta = deltaBalance !== 0 ? deltaBalance : (deltaZizai !== 0 ? deltaZizai : -deltaPenalty);
        if (effectiveDelta === 0 && deltaZizai === 0 && deltaPenalty === 0 && deltaBalance === 0) {
            return { ok: false, code: 'INVALID_POINT_DELTA', error: '积分调整不能全为 0' };
        }
    }

    const idempotencyKey = typeof payload.idempotencyKey === 'string' && payload.idempotencyKey.trim()
        ? payload.idempotencyKey.trim().slice(0, 96)
        : null;

    return {
        ok: true,
        spec: {
            enrollmentId,
            category,
            subCategory,
            scene,
            reason,
            deltaZizai,
            deltaPenalty,
            deltaBalance,
            effectiveDelta,
            idempotencyKey
        }
    };
};

const pickOfficerRoleIdForAdjustment = (db, classId, enrollmentId, preferredRoleId, spec) => {
    const rows = db.prepare(`
        SELECT cr.id, cr.name, cr.capabilities_json
        FROM enrollment_roles er
        INNER JOIN class_roles cr ON cr.id = er.role_id
        WHERE er.enrollment_id = ? AND cr.class_id = ?
        ORDER BY cr.rowid ASC
    `).all(enrollmentId, classId);

    if (preferredRoleId) {
        return preferredRoleId;
    }
    if (rows.length === 0) return '';

    for (const row of rows) {
        const caps = parseJsonSafe(row.capabilities_json, {}) || {};
        if (caps.canAdjustPoints === false) continue;
        const cats = Array.isArray(caps.allowedCategories) ? caps.allowedCategories : [];
        const scenes = Array.isArray(caps.allowedScenes) ? caps.allowedScenes : [];
        const minD = Number.isFinite(Number(caps.minDelta)) ? Number(caps.minDelta) : -5;
        const maxD = Number.isFinite(Number(caps.maxDelta)) ? Number(caps.maxDelta) : 5;
        if (
            (cats.length === 0 || cats.includes(spec.category))
            && (scenes.length === 0 || scenes.includes(spec.scene))
            && spec.effectiveDelta >= minD
            && spec.effectiveDelta <= maxD
        ) {
            return row.id;
        }
    }
    return rows[0].id;
};

const validateAndCommitIntents = ({
    db,
    eventBus = null,
    sseHub = null,
    plugin,
    resolvedViewer,
    rawIntents,
    nowMs,
    testSessionId = null
}) => {
    const intents = Array.isArray(rawIntents) ? rawIntents : [];
    if (intents.length > MAX_PLUGIN_INTENTS) {
        return {
            ok: false,
            status: 400,
            code: 'PLUGIN_INTENT_LIMIT_EXCEEDED',
            error: `单次插件调用意图数（${intents.length}）超过上限 ${MAX_PLUGIN_INTENTS}`
        };
    }

    const permSet = new Set(plugin.permissions);
    const classId = plugin.classId;
    const pluginId = plugin.pluginId;
    const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();

    const activeEnrollmentStmt = db.prepare(`
        SELECT ce.id, ce.student_account_id, ce.zizai, ce.penalty, ce.balance, ce.group_id, ce.profile_json, sa.name
        FROM class_enrollments ce
        INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
        WHERE ce.id = ? AND ce.class_id = ? AND ce.status = 'active'
        LIMIT 1
    `);

    const validatedSteps = [];

    for (let i = 0; i < intents.length; i += 1) {
        const intent = intents[i];
        if (!isPlainObject(intent) || typeof intent.type !== 'string') {
            return {
                ok: false,
                status: 400,
                code: 'INVALID_PLUGIN_INTENT',
                error: `意图 #${i + 1} 格式无效`
            };
        }

        if (intent.type === 'storage.set') {
            if (!permSet.has('storage:readwrite')) {
                return { ok: false, status: 403, code: 'PLUGIN_PERMISSION_DENIED', error: '插件未声明 storage:readwrite 权限' };
            }
            const key = typeof intent.key === 'string' ? intent.key : '';
            if (!key || key.length > 128) {
                return { ok: false, status: 400, code: 'INVALID_STORAGE_KEY', error: 'storage.set key 必须为 1~128 字符' };
            }
            let encoded = '';
            try {
                encoded = JSON.stringify(intent.value === undefined ? null : intent.value);
            } catch (_) {
                return { ok: false, status: 400, code: 'INVALID_STORAGE_VALUE', error: 'storage.set 值无法序列化' };
            }
            const bytes = Buffer.byteLength(encoded, 'utf8');
            if (bytes > MAX_STORAGE_VALUE_BYTES) {
                return {
                    ok: false,
                    status: 400,
                    code: 'PLUGIN_STORAGE_QUOTA_EXCEEDED',
                    error: `storage.set 单键体积（${bytes} 字节）超过 64KB 上限`
                };
            }
            validatedSteps.push({
                type: 'storage.set',
                key,
                value: intent.value === undefined ? null : intent.value
            });
            continue;
        }

        if (intent.type === 'storage.delete') {
            if (!permSet.has('storage:readwrite')) {
                return { ok: false, status: 403, code: 'PLUGIN_PERMISSION_DENIED', error: '插件未声明 storage:readwrite 权限' };
            }
            const key = typeof intent.key === 'string' ? intent.key : '';
            if (!key || key.length > 128) {
                return { ok: false, status: 400, code: 'INVALID_STORAGE_KEY', error: 'storage.delete key 必须为 1~128 字符' };
            }
            validatedSteps.push({ type: 'storage.delete', key });
            continue;
        }

        if (intent.type === 'ledger.adjust') {
            if (!permSet.has('ledger:write')) {
                return { ok: false, status: 403, code: 'PLUGIN_PERMISSION_DENIED', error: '插件未声明 ledger:write 权限' };
            }
            const norm = normalizeLedgerAdjustSpec(intent.payload);
            if (!norm.ok) {
                return {
                    ok: false,
                    status: 400,
                    code: norm.code || 'INVALID_LEDGER_ADJUST',
                    error: norm.error
                };
            }
            const stuRow = activeEnrollmentStmt.get(norm.spec.enrollmentId, classId);
            if (!stuRow) {
                return {
                    ok: false,
                    status: 404,
                    code: 'TARGET_STUDENT_NOT_FOUND',
                    error: `目标学生 ${norm.spec.enrollmentId} 不在本班在籍名单中`
                };
            }
            validatedSteps.push({
                type: 'ledger.adjust',
                spec: {
                    ...norm.spec,
                    reason: norm.spec.reason || plugin.name
                }
            });
            continue;
        }

        if (intent.type === 'roster.updateGroups') {
            if (!permSet.has('roster:write-group')) {
                return { ok: false, status: 403, code: 'PLUGIN_PERMISSION_DENIED', error: '插件未声明 roster:write-group 权限' };
            }
            if (!isPlainObject(intent.assignments)) {
                return { ok: false, status: 400, code: 'INVALID_GROUP_ASSIGNMENTS', error: 'roster.updateGroups 参数必须是对象映射' };
            }
            const entries = Object.entries(intent.assignments);
            if (entries.length === 0 || entries.length > 200) {
                return { ok: false, status: 400, code: 'INVALID_GROUP_ASSIGNMENTS', error: '分组调整人数必须在 1~200 之间' };
            }
            const cleaned = {};
            for (const [rawEid, rawGid] of entries) {
                const eid = String(rawEid || '').trim();
                const stuRow = eid ? activeEnrollmentStmt.get(eid, classId) : null;
                if (!stuRow) {
                    return {
                        ok: false,
                        status: 404,
                        code: 'TARGET_STUDENT_NOT_FOUND',
                        error: `目标学生 ${eid || '(空)'} 不在本班在籍名单中`
                    };
                }
                cleaned[eid] = rawGid != null && String(rawGid).trim() ? String(rawGid).trim().slice(0, 64) : null;
            }
            validatedSteps.push({ type: 'roster.updateGroups', assignments: cleaned });
            continue;
        }

        if (intent.type === 'events.emit') {
            if (!permSet.has('events:emit')) {
                return { ok: false, status: 403, code: 'PLUGIN_PERMISSION_DENIED', error: '插件未声明 events:emit 权限' };
            }
            const eventName = typeof intent.eventName === 'string' ? intent.eventName.trim() : '';
            if (!isDeclaredEmitEvent(plugin.emits, eventName)) {
                return {
                    ok: false,
                    status: 403,
                    code: 'PLUGIN_PERMISSION_DENIED',
                    error: `事件 "${eventName || '(空)'}" 未在 manifest.emits 中声明`
                };
            }
            const evPayload = isPlainObject(intent.payload) ? intent.payload : {};
            const evBytes = Buffer.byteLength(JSON.stringify(evPayload), 'utf8');
            if (evBytes > 16 * 1024) {
                return { ok: false, status: 400, code: 'EVENT_PAYLOAD_TOO_LARGE', error: '事件载荷超过 16KB 上限' };
            }
            validatedSteps.push({ type: 'events.emit', eventName, payload: evPayload });
            continue;
        }

        if (intent.type === 'kiosk.announce') {
            const p = isPlainObject(intent.payload) ? intent.payload : {};
            const tone = typeof p.tone === 'string' && p.tone.trim() ? p.tone.trim() : 'honor';
            if (tone !== 'honor' && tone !== 'info') {
                return {
                    ok: false,
                    status: 400,
                    code: 'INVALID_ANNOUNCE_TONE',
                    error: `kiosk.announce tone 仅限 honor 或 info，当前为: ${tone}`
                };
            }
            const title = typeof p.title === 'string' ? p.title.trim().slice(0, 120) : '';
            const subtitle = typeof p.subtitle === 'string' ? p.subtitle.trim().slice(0, 200) : '';
            if (!title) {
                return { ok: false, status: 400, code: 'INVALID_ANNOUNCE_TITLE', error: 'kiosk.announce title 不能为空' };
            }
            if (containsExamSensitiveText(title) || containsExamSensitiveText(subtitle)) {
                return {
                    ok: false,
                    status: 403,
                    code: 'PLUGIN_PRIVACY_VIOLATION',
                    error: 'kiosk.announce 严禁向大屏播报成绩/排名敏感文本'
                };
            }
            validatedSteps.push({
                type: 'kiosk.announce',
                popup: { title, subtitle, tone }
            });
            continue;
        }

        return {
            ok: false,
            status: 400,
            code: 'UNKNOWN_PLUGIN_INTENT',
            error: `不支持的插件意图类型: ${intent.type}`
        };
    }

    if (validatedSteps.length === 0) {
        return { ok: true, committed: [], ledgerResults: [] };
    }

    const eventsToEmit = [];
    const popupsToSend = [];
    const ledgerResults = [];
    let hasLedgerMutation = false;
    let hasRosterMutation = false;
    let hasStorageMutation = false;

    const deleteStorageStmt = db.prepare(`
        DELETE FROM plugin_storage
        WHERE class_id = ? AND plugin_id = ? AND storage_key = ?
    `);
    const updateEnrollmentPointsStmt = db.prepare(`
        UPDATE class_enrollments
        SET zizai = ?, penalty = ?, balance = ?, profile_json = ?
        WHERE id = ?
    `);
    const updateEnrollmentGroupStmt = db.prepare(`
        UPDATE class_enrollments
        SET group_id = ?, profile_json = ?
        WHERE id = ? AND class_id = ?
    `);
    const insertLedgerStmt = db.prepare(`
        INSERT INTO point_ledger (
            id, class_id, enrollment_id,
            delta_zizai, delta_penalty, delta_balance,
            scene, category, sub_category, reason,
            status, operator_type, operator_id, operator_label,
            source_plugin_id, idempotency_key, reverted_by_id,
            event_ts_ms, seq, meta_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'applied', ?, ?, ?, ?, ?, NULL, ?, ?, ?)
    `);

    const commitTx = db.transaction(() => {
        for (const step of validatedSteps) {
            if (step.type === 'storage.set') {
                upsertPluginStorageValue(db, classId, pluginId, step.key, step.value);
                hasStorageMutation = true;
                continue;
            }

            if (step.type === 'storage.delete') {
                deleteStorageStmt.run(classId, pluginId, step.key);
                hasStorageMutation = true;
                continue;
            }

            if (step.type === 'roster.updateGroups') {
                for (const [eid, nextGroupId] of Object.entries(step.assignments)) {
                    const row = activeEnrollmentStmt.get(eid, classId);
                    if (!row) {
                        const err = new Error(`目标学生 ${eid} 不在本班在籍名单中`);
                        err.status = 404;
                        err.code = 'TARGET_STUDENT_NOT_FOUND';
                        throw err;
                    }
                    const profile = parseJsonSafe(row.profile_json, {}) || {};
                    profile.hasGroup = true;
                    profile.groupValueType = nextGroupId === null ? 'null' : 'string';
                    updateEnrollmentGroupStmt.run(nextGroupId, JSON.stringify(profile), eid, classId);
                }
                hasRosterMutation = true;
                eventsToEmit.push({
                    eventName: STD_EVENTS.GROUP_UPDATED,
                    payload: { assignments: step.assignments }
                });
                continue;
            }

            if (step.type === 'ledger.adjust') {
                const spec = step.spec;
                if (resolvedViewer.actorType === 'student_officer') {
                    const actorRow = resolvedViewer.enrollmentId
                        ? activeEnrollmentStmt.get(resolvedViewer.enrollmentId, classId)
                        : null;
                    if (!actorRow) {
                        const err = new Error('班委在籍身份无效');
                        err.status = 403;
                        err.code = 'OFFICER_IDENTITY_REQUIRED';
                        throw err;
                    }
                    const roleId = pickOfficerRoleIdForAdjustment(
                        db,
                        classId,
                        actorRow.id,
                        resolvedViewer.roleId,
                        spec
                    );
                    const officerRes = submitOfficerPointAdjustment({
                        db,
                        eventBus: null, // Deferred until outer transaction commits
                        classId,
                        actorEnrollment: {
                            enrollmentId: actorRow.id,
                            studentName: actorRow.name
                        },
                        roleId,
                        targetEnrollmentIds: [spec.enrollmentId],
                        delta: spec.effectiveDelta,
                        category: spec.category,
                        subCategory: spec.subCategory,
                        scene: spec.scene,
                        reason: spec.reason,
                        terminalType: resolvedViewer.terminalType === 'kiosk' ? 'kiosk' : 'student_tablet',
                        idempotencyKey: spec.idempotencyKey ? `plg_${pluginId}_${spec.idempotencyKey}` : null,
                        nowMs: ts,
                        testSessionId
                    });
                    if (!officerRes.ok) {
                        const err = new Error(officerRes.error || '班委积分调整被拒绝');
                        err.status = officerRes.status || 403;
                        err.code = officerRes.code || 'OFFICER_ADJUSTMENT_REJECTED';
                        throw err;
                    }
                    ledgerResults.push({
                        queuedForApproval: Boolean(officerRes.queuedForApproval),
                        replayed: Boolean(officerRes.replayed),
                        operatorLabel: officerRes.operatorLabel,
                        entries: officerRes.entries || []
                    });
                    if (!officerRes.queuedForApproval && !officerRes.replayed && Array.isArray(officerRes.entries)) {
                        for (const entry of officerRes.entries) {
                            eventsToEmit.push({
                                eventName: STD_EVENTS.POINTS_CHANGED,
                                sourcePluginId: 'core',
                                payload: {
                                    enrollmentId: entry.enrollmentId,
                                    studentName: entry.studentName,
                                    operatorLabel: entry.operatorLabel,
                                    isUndoLog: false,
                                    entryType: entry.type,
                                    delta: entry.deltaBalance,
                                    deltaZizai: entry.deltaZizai,
                                    deltaPenalty: entry.deltaPenalty,
                                    deltaBalance: entry.deltaBalance,
                                    scene: entry.scene,
                                    category: entry.category,
                                    subCategory: entry.subCategory,
                                    reason: entry.reason,
                                    sourcePluginId: 'core'
                                }
                            });
                        }
                    }
                    hasLedgerMutation = true;
                    continue;
                }

                // Teacher or plugin_auto ledger write
                const classCfg = readClassConfigSafe(db, classId);
                if (classCfg?.frozen === true) {
                    const err = new Error('当前班级处于冻结期，无法进行积分变动');
                    err.status = 400;
                    err.code = 'CLASS_FROZEN';
                    throw err;
                }

                const fullKey = spec.idempotencyKey
                    ? `${classId}:plugin:${pluginId}:${spec.idempotencyKey}`
                    : null;
                if (fullKey) {
                    const dup = db.prepare('SELECT id FROM point_ledger WHERE idempotency_key = ? LIMIT 1').get(fullKey);
                    if (dup) {
                        ledgerResults.push({ replayed: true, queuedForApproval: false, ledgerId: dup.id });
                        continue;
                    }
                }

                const stuRow = activeEnrollmentStmt.get(spec.enrollmentId, classId);
                if (!stuRow) {
                    const err = new Error(`目标学生 ${spec.enrollmentId} 不在本班在籍名单中`);
                    err.status = 404;
                    err.code = 'TARGET_STUDENT_NOT_FOUND';
                    throw err;
                }

                const { historyStudentId } = getStudentLegacyRef(stuRow);
                const beforeZizai = Number(stuRow.zizai) || 0;
                const beforePenalty = Number(stuRow.penalty) || 0;
                const beforeBalance = Number(stuRow.balance) || 0;
                const nextZizai = beforeZizai + spec.deltaZizai;
                const nextPenalty = beforePenalty + spec.deltaPenalty;
                const nextBalance = beforeBalance + spec.deltaBalance;
                const profile = parseJsonSafe(stuRow.profile_json, {}) || {};
                if (spec.deltaPenalty > 0) {
                    profile.hasLastPenaltyAt = true;
                    profile.lastPenaltyAt = ts;
                }
                updateEnrollmentPointsStmt.run(nextZizai, nextPenalty, nextBalance, JSON.stringify(profile), stuRow.id);

                const nextSeq = (Number(
                    db.prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM point_ledger WHERE class_id = ? AND status = 'applied'").get(classId)?.max_seq
                ) || 0) + 1;
                const ledgerId = `pl_${crypto.randomBytes(10).toString('hex')}`;
                const entryType = spec.deltaPenalty > 0 || spec.deltaBalance < 0 ? 'penalty' : 'bonus';
                const val = spec.deltaBalance !== 0 ? spec.deltaBalance : (spec.deltaZizai > 0 ? spec.deltaZizai : -spec.deltaPenalty);
                const operatorType = resolvedViewer.actorType === 'teacher' ? 'teacher' : 'plugin_auto';
                const operatorId = resolvedViewer.actorType === 'teacher'
                    ? String(resolvedViewer.teacherId ?? 'teacher')
                    : pluginId;
                const operatorLabel = resolvedViewer.actorType === 'teacher'
                    ? (resolvedViewer.operatorLabel || `插件(${plugin.name})`)
                    : `插件(${plugin.name})`;

                const metaJson = buildV1CompatibleMeta({
                    historyId: ledgerId,
                    studentId: historyStudentId,
                    studentName: stuRow.name,
                    val,
                    snapshot: {
                        zizai: beforeZizai,
                        balance: beforeBalance,
                        penalty: beforePenalty
                    },
                    type: entryType,
                    scene: spec.scene,
                    category: spec.category,
                    extra: {
                        source: pluginId,
                        extraFields: {
                            operatorLabel,
                            terminalType: resolvedViewer.terminalType
                        }
                    }
                });

                insertLedgerStmt.run(
                    ledgerId,
                    classId,
                    stuRow.id,
                    spec.deltaZizai,
                    spec.deltaPenalty,
                    spec.deltaBalance,
                    spec.scene,
                    spec.category,
                    spec.subCategory,
                    spec.reason,
                    operatorType,
                    operatorId,
                    operatorLabel,
                    pluginId,
                    fullKey,
                    ts,
                    nextSeq,
                    metaJson
                );

                ledgerResults.push({
                    queuedForApproval: false,
                    replayed: false,
                    ledgerId,
                    enrollmentId: stuRow.id,
                    deltaZizai: spec.deltaZizai,
                    deltaPenalty: spec.deltaPenalty,
                    deltaBalance: spec.deltaBalance
                });
                eventsToEmit.push({
                    eventName: STD_EVENTS.POINTS_CHANGED,
                    payload: {
                        enrollmentId: stuRow.id,
                        studentName: stuRow.name,
                        operatorLabel,
                        isUndoLog: false,
                        entryType,
                        delta: spec.deltaBalance,
                        deltaZizai: spec.deltaZizai,
                        deltaPenalty: spec.deltaPenalty,
                        deltaBalance: spec.deltaBalance,
                        scene: spec.scene,
                        category: spec.category,
                        subCategory: spec.subCategory,
                        reason: spec.reason,
                        sourcePluginId: pluginId
                    }
                });
                hasLedgerMutation = true;
                continue;
            }

            if (step.type === 'events.emit') {
                eventsToEmit.push({
                    eventName: step.eventName,
                    payload: step.payload
                });
                continue;
            }

            if (step.type === 'kiosk.announce') {
                popupsToSend.push(step.popup);
            }
        }

        if (hasLedgerMutation) {
            updateDomainFlag(db, classId, 'hasHistory', true);
            updateDomainFlag(db, classId, 'hasStudents', true);
        }
        if (hasRosterMutation) {
            updateDomainFlag(db, classId, 'hasStudents', true);
        }
        if (hasLedgerMutation || hasRosterMutation || hasStorageMutation) {
            bumpClassMetaUpdatedAt(db, classId, ts);
        }
    });

    try {
        commitTx();
    } catch (err) {
        return {
            ok: false,
            status: err?.status || 400,
            code: err?.code || 'PLUGIN_INTENT_COMMIT_FAILED',
            error: err?.message || '插件意图提交失败'
        };
    }

    if (eventBus && typeof eventBus.emit === 'function') {
        for (const ev of eventsToEmit) {
            eventBus.emit({
                classId,
                eventName: ev.eventName,
                sourcePluginId: ev.sourcePluginId || pluginId,
                testSessionId,
                timestamp: ts,
                payload: ev.payload
            });
        }
    }

    if (sseHub) {
        if (typeof sseHub.broadcastHonorPopup === 'function') {
            for (const popup of popupsToSend) {
                sseHub.broadcastHonorPopup(classId, {
                    title: popup.title,
                    subtitle: popup.subtitle,
                    tone: popup.tone,
                    operatorLabel: plugin.name
                }, testSessionId);
            }
        }
        if (hasStorageMutation && typeof sseHub.broadcastStateUpdate === 'function') {
            sseHub.broadcastStateUpdate(classId, 'plugin', { pluginId }, testSessionId);
        }
        if (hasRosterMutation && typeof sseHub.broadcastStateUpdate === 'function') {
            sseHub.broadcastStateUpdate(classId, 'roster', { sourcePluginId: pluginId }, testSessionId);
        }
    }

    return {
        ok: true,
        committedCount: validatedSteps.length,
        ledgerResults,
        emittedEvents: eventsToEmit.map((e) => e.eventName),
        announcedPopups: popupsToSend
    };
};

// ==================== 对外执行入口 ====================

/**
 * Execute an installed L3 plugin's getViewData(ctx) inside an isolated 50ms VM sandbox.
 */
const executePluginViewData = ({
    db,
    classId,
    pluginId,
    viewer = {},
    nowMs = Date.now(),
    eventBus = null,
    sseHub = null,
    testSessionId = null,
    kernelVersion = KERNEL_VERSION
}) => {
    const loaded = loadInstalledL3Plugin(db, classId, pluginId, kernelVersion);
    if (!loaded.ok) return loaded;

    const { plugin } = loaded;
    const { snapshot, resolvedViewer } = buildRuntimeSnapshot({
        db,
        plugin,
        viewer,
        nowMs,
        kernelVersion
    });

    const vmRes = runPluginCodeInIsolatedVm({
        plugin,
        snapshot,
        mode: 'view'
    });
    if (!vmRes.ok) return vmRes;

    const res = vmRes.result;
    if (res.status === 'async_error') {
        return { ok: false, status: 400, code: 'PLUGIN_ASYNC_NOT_ALLOWED', error: res.error };
    }
    if (res.status !== 'ok') {
        return { ok: false, status: 400, code: 'PLUGIN_EXECUTION_ERROR', error: res.error || '插件视图执行失败' };
    }

    if (resolvedViewer.terminalType === 'kiosk') {
        const sensitiveHit = findExamSensitiveDataInValue(res.data);
        if (sensitiveHit) {
            return {
                ok: false,
                status: 403,
                code: 'PLUGIN_PRIVACY_VIOLATION',
                error: `物理隔离拦截：一体机视图严禁输出成绩或排名信息（${sensitiveHit}）`
            };
        }
    }

    if (Array.isArray(res.intents) && res.intents.length > 0) {
        return {
            ok: false,
            status: 403,
            code: 'VIEW_SIDE_EFFECT_FORBIDDEN',
            error: 'getViewData 为只读视图接口，严禁执行写库、记账、发事件或弹幕等副作用'
        };
    }

    return {
        ok: true,
        pluginId: plugin.pluginId,
        version: plugin.version,
        terminalType: resolvedViewer.terminalType,
        data: res.data,
        config: plugin.config
    };
};

/**
 * Execute an installed L3 plugin action inside an isolated 50ms VM sandbox and atomically commit intents.
 */
const executePluginAction = ({
    db,
    eventBus = null,
    sseHub = null,
    classId,
    pluginId,
    actionName,
    payload = null,
    viewer = {},
    nowMs = Date.now(),
    testSessionId = null,
    kernelVersion = KERNEL_VERSION
}) => {
    const cleanActionName = String(actionName || '').trim();
    if (!cleanActionName) {
        return { ok: false, status: 400, code: 'ACTION_NAME_REQUIRED', error: '缺少插件动作名称' };
    }

    const loaded = loadInstalledL3Plugin(db, classId, pluginId, kernelVersion);
    if (!loaded.ok) return loaded;

    const { plugin } = loaded;
    const { snapshot, resolvedViewer, terminalMode } = buildRuntimeSnapshot({
        db,
        plugin,
        viewer,
        nowMs,
        kernelVersion
    });

    const vmRes = runPluginCodeInIsolatedVm({
        plugin,
        snapshot,
        mode: 'action',
        actionName: cleanActionName,
        payload
    });
    if (!vmRes.ok) return vmRes;

    const res = vmRes.result;
    if (res.status === 'action_not_found') {
        return { ok: false, status: 404, code: 'PLUGIN_ACTION_NOT_FOUND', error: res.error || `插件未定义动作 ${cleanActionName}` };
    }
    if (res.status === 'action_forbidden') {
        const hostCheck = verifyActionAuthorizationOnHost({
            actionMeta: res.actionMeta,
            plugin,
            resolvedViewer,
            terminalMode
        });
        return {
            ok: false,
            status: 403,
            code: hostCheck.code || 'PLUGIN_ACTION_FORBIDDEN',
            error: res.error || hostCheck.error || '当前终端或身份无权触发此插件动作'
        };
    }
    if (res.status === 'async_error') {
        return { ok: false, status: 400, code: 'PLUGIN_ASYNC_NOT_ALLOWED', error: res.error };
    }
    if (res.status !== 'ok') {
        return { ok: false, status: 400, code: 'PLUGIN_EXECUTION_ERROR', error: res.error || '插件动作执行失败' };
    }

    // Host-side defense-in-depth authorization re-verification before committing anything.
    const hostAuth = verifyActionAuthorizationOnHost({
        actionMeta: res.actionMeta,
        plugin,
        resolvedViewer,
        terminalMode
    });
    if (!hostAuth.ok) {
        return hostAuth;
    }

    if (resolvedViewer.terminalType === 'kiosk') {
        const sensitiveHit = findExamSensitiveDataInValue(res.data);
        if (sensitiveHit) {
            return {
                ok: false,
                status: 403,
                code: 'PLUGIN_PRIVACY_VIOLATION',
                error: `物理隔离拦截：一体机动作响应严禁输出成绩或排名信息（${sensitiveHit}）`
            };
        }
    }

    const commitRes = validateAndCommitIntents({
        db,
        eventBus,
        sseHub,
        plugin,
        resolvedViewer,
        rawIntents: res.intents,
        nowMs: snapshot.nowMs,
        testSessionId
    });
    if (!commitRes.ok) return commitRes;

    return {
        ok: true,
        pluginId: plugin.pluginId,
        version: plugin.version,
        actionName: cleanActionName,
        terminalType: resolvedViewer.terminalType,
        data: res.data,
        committedCount: commitRes.committedCount,
        ledgerResults: commitRes.ledgerResults,
        emittedEvents: commitRes.emittedEvents,
        announcedPopups: commitRes.announcedPopups
    };
};

module.exports = {
    validatePluginConfig,
    VM_EXEC_TIMEOUT_MS,
    MAX_PLUGIN_OUTPUT_BYTES,
    MAX_PLUGIN_INTENTS,
    MAX_STORAGE_VALUE_BYTES,
    MAX_POINT_ABS_DELTA,
    findExamSensitiveDataInValue,
    containsExamSensitiveText,
    loadInstalledL3Plugin,
    listRunnableL3PluginsForTerminal,
    getClassPluginConfig,
    updateClassPluginConfig,
    executePluginViewData,
    executePluginAction
};
