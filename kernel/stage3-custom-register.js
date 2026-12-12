const crypto = require('crypto');
const {
    STANDARD_POINT_CATEGORIES,
    isValidStandardCategory,
    normalizeStandardScene
} = require('./taxonomy');
const { STD_EVENTS } = require('./event-bus');
const {
    readPluginStorageRow,
    upsertPluginStorageValue,
    updateDomainFlag
} = require('./v2-store');
const {
    bumpClassMetaUpdatedAt,
    submitOfficerPointAdjustment,
    buildV1CompatibleMeta,
    getStudentLegacyRef
} = require('./ledger-service');

const PLUGIN_ID_CUSTOM_REGISTER = 'official.custom-register';
const STORAGE_KEY_DEFINITIONS = 'definitions';
const STORAGE_KEY_ENTRIES = 'entries';
const STORAGE_KEY_IDEMPOTENCY = 'idempotency';

const MAX_CUSTOM_REGISTER_DELTA = 50;
const MAX_REGISTER_ENTRIES = 2000;
const MAX_IDEMPOTENCY_KEYS = 500;
const VALID_REGISTER_PERIODS = Object.freeze(['daily', 'weekly', 'long_term']);
const VALID_PERIOD_SET = new Set(VALID_REGISTER_PERIODS);

const REGISTER_KEY_REGEX = /^[a-z0-9_-]{1,40}$/;
const EVENT_NAME_REGEX = /^(std\.[a-z0-9-]+(\.[a-z0-9-]+)*(@\d+)?|custom\.[a-z0-9-]+\.[a-z0-9_-]+)$/;
const SENSITIVE_KIOSK_TEXT_REGEX = /成绩|排名|分数段|单科分|考试分|考分|成绩单|名次|倒数|末位|总分|平均分|及格率|优秀率|排位|及格线|分数线|第\s*\d+\s*名/;

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const parseJsonSafe = (raw, fallback = null) => {
    if (typeof raw !== 'string' || !raw) return fallback;
    try {
        return JSON.parse(raw);
    } catch (_) {
        return fallback;
    }
};

const containsSensitiveKioskWords = (text) => {
    if (typeof text !== 'string' || !text.trim()) return false;
    return SENSITIVE_KIOSK_TEXT_REGEX.test(text);
};

const formatLocalDateKey = (ms) => {
    const d = new Date(Number.isFinite(Number(ms)) ? Number(ms) : Date.now());
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
};

const getPeriodRangeMs = (period = 'long_term', nowMs = Date.now()) => {
    const safeNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const d = new Date(safeNow);
    if (period === 'daily') {
        const startMs = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
        return {
            period: 'daily',
            startMs,
            endMs: startMs + 24 * 60 * 60 * 1000,
            periodKey: `daily:${formatLocalDateKey(safeNow)}`
        };
    }
    if (period === 'weekly') {
        const day = d.getDay();
        const diffToMonday = (day + 6) % 7;
        const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - diffToMonday, 0, 0, 0, 0);
        const startMs = monday.getTime();
        return {
            period: 'weekly',
            startMs,
            endMs: startMs + 7 * 24 * 60 * 60 * 1000,
            periodKey: `weekly:${formatLocalDateKey(startMs)}`
        };
    }
    return {
        period: 'long_term',
        startMs: 0,
        endMs: Number.POSITIVE_INFINITY,
        periodKey: 'long_term'
    };
};

const normalizePointDeltaSpec = (rawSpec, contextLabel, errors) => {
    if (!isPlainObject(rawSpec)) {
        errors.push(`${contextLabel} 必须是对象`);
        return null;
    }

    const category = typeof rawSpec.category === 'string' ? rawSpec.category.trim() : '';
    if (!isValidStandardCategory(category)) {
        errors.push(`${contextLabel}.category 必须是标准分类之一（${STANDARD_POINT_CATEGORIES.join(' / ')}）`);
        return null;
    }

    const hasDelta = rawSpec.delta !== undefined && rawSpec.delta !== null && rawSpec.delta !== '';
    const hasZizai = rawSpec.zizai !== undefined && rawSpec.zizai !== null && rawSpec.zizai !== '';
    const hasPenalty = rawSpec.penalty !== undefined && rawSpec.penalty !== null && rawSpec.penalty !== '';
    const hasBalance = rawSpec.balance !== undefined && rawSpec.balance !== null && rawSpec.balance !== '';

    let zizai = 0;
    let penalty = 0;
    let balance = 0;

    if (hasDelta && !hasZizai && !hasPenalty && !hasBalance) {
        const deltaNum = Number(rawSpec.delta);
        if (!Number.isFinite(deltaNum)) {
            errors.push(`${contextLabel}.delta 必须是有效数字`);
            return null;
        }
        if (Math.abs(deltaNum) > MAX_CUSTOM_REGISTER_DELTA) {
            errors.push(`${contextLabel}.delta 超出单次上限 [-${MAX_CUSTOM_REGISTER_DELTA}, ${MAX_CUSTOM_REGISTER_DELTA}]`);
            return null;
        }
        zizai = deltaNum > 0 ? deltaNum : 0;
        penalty = deltaNum < 0 ? Math.abs(deltaNum) : 0;
        balance = deltaNum;
    } else {
        zizai = hasZizai ? Number(rawSpec.zizai) : 0;
        penalty = hasPenalty ? Number(rawSpec.penalty) : 0;
        balance = hasBalance ? Number(rawSpec.balance) : (zizai - penalty);

        for (const [field, val] of [['zizai', zizai], ['penalty', penalty], ['balance', balance]]) {
            if (!Number.isFinite(val)) {
                errors.push(`${contextLabel}.${field} 必须是有效数字`);
                return null;
            }
            if (val < -MAX_CUSTOM_REGISTER_DELTA || val > MAX_CUSTOM_REGISTER_DELTA) {
                errors.push(`${contextLabel}.${field} 必须在 [-${MAX_CUSTOM_REGISTER_DELTA}, ${MAX_CUSTOM_REGISTER_DELTA}] 范围内`);
                return null;
            }
        }
    }

    const subCategory = typeof rawSpec.subCategory === 'string' && rawSpec.subCategory.trim()
        ? rawSpec.subCategory.trim().slice(0, 40)
        : null;
    const scene = normalizeStandardScene(rawSpec.scene);

    return {
        zizai,
        penalty,
        balance,
        category,
        ...(subCategory ? { subCategory } : {}),
        scene
    };
};

/**
 * Validate and normalize an array of L2 custom register definitions.
 */
const validateRegisterDefinitions = (rawList) => {
    const errors = [];
    const warnings = [];
    const normalized = [];

    if (!Array.isArray(rawList)) {
        return {
            valid: false,
            errors: ['自定义登记项列表（registers）必须是数组'],
            warnings: [],
            definitions: []
        };
    }

    const seenKeys = new Set();

    rawList.forEach((rawItem, idx) => {
        const prefix = `registers[${idx}]`;
        if (!isPlainObject(rawItem)) {
            errors.push(`${prefix} 必须是对象`);
            return;
        }

        const key = typeof rawItem.key === 'string' ? rawItem.key.trim() : '';
        if (!REGISTER_KEY_REGEX.test(key)) {
            errors.push(`${prefix}.key 必须匹配 /^[a-z0-9_-]{1,40}$/`);
        } else if (seenKeys.has(key)) {
            errors.push(`${prefix}.key "${key}" 重复`);
        } else {
            seenKeys.add(key);
        }

        const label = typeof rawItem.label === 'string' ? rawItem.label.trim() : '';
        if (!label || label.length > 50) {
            errors.push(`${prefix}.label 必须是 1~50 个字符的非空字符串`);
        }

        const description = typeof rawItem.description === 'string'
            ? rawItem.description.trim().slice(0, 200)
            : '';

        const enabled = rawItem.enabled !== false;

        let recorder = { teacher: true, officerRole: '' };
        if (rawItem.recorder !== undefined) {
            if (!isPlainObject(rawItem.recorder)) {
                errors.push(`${prefix}.recorder 必须是对象`);
            } else {
                const officerRole = typeof rawItem.recorder.officerRole === 'string'
                    ? rawItem.recorder.officerRole.trim().slice(0, 40)
                    : '';
                recorder = {
                    teacher: rawItem.recorder.teacher !== false,
                    officerRole
                };
            }
        }

        if (!Array.isArray(rawItem.options) || rawItem.options.length === 0) {
            errors.push(`${prefix}.options 必须是非空字符串数组`);
        }
        const options = [];
        const optionSet = new Set();
        if (Array.isArray(rawItem.options)) {
            if (rawItem.options.length > 20) {
                errors.push(`${prefix}.options 最多包含 20 个选项`);
            }
            rawItem.options.forEach((opt, optIdx) => {
                const cleanOpt = typeof opt === 'string' ? opt.trim() : '';
                if (!cleanOpt || cleanOpt.length > 30) {
                    errors.push(`${prefix}.options[${optIdx}] 必须是 1~30 个字符的非空字符串`);
                    return;
                }
                if (optionSet.has(cleanOpt)) {
                    errors.push(`${prefix}.options 存在重复选项 "${cleanOpt}"`);
                    return;
                }
                optionSet.add(cleanOpt);
                options.push(cleanOpt);
            });
        }

        const points = {};
        if (rawItem.points !== undefined && rawItem.points !== null) {
            if (!isPlainObject(rawItem.points)) {
                errors.push(`${prefix}.points 必须是对象`);
            } else {
                for (const [optKey, pointSpec] of Object.entries(rawItem.points)) {
                    if (optionSet.size > 0 && !optionSet.has(optKey)) {
                        errors.push(`${prefix}.points["${optKey}"] 不在 options 列表中`);
                        continue;
                    }
                    const normPoint = normalizePointDeltaSpec(pointSpec, `${prefix}.points["${optKey}"]`, errors);
                    if (normPoint) {
                        points[optKey] = normPoint;
                    }
                }
            }
        }

        const period = rawItem.period === undefined ? 'long_term' : String(rawItem.period).trim();
        if (!VALID_PERIOD_SET.has(period)) {
            errors.push(`${prefix}.period 必须是 ${VALID_REGISTER_PERIODS.join(' / ')} 之一`);
        }

        let kioskCard = { enabled: false, title: label || key, show: 'top_progress' };
        if (rawItem.kioskCard !== undefined && rawItem.kioskCard !== null) {
            if (!isPlainObject(rawItem.kioskCard)) {
                errors.push(`${prefix}.kioskCard 必须是对象`);
            } else {
                const cardEnabled = rawItem.kioskCard.enabled === true;
                const cardTitle = typeof rawItem.kioskCard.title === 'string'
                    ? rawItem.kioskCard.title.trim().slice(0, 60)
                    : (label || key);
                const cardShow = rawItem.kioskCard.show === 'today_passed' ? 'today_passed' : 'top_progress';

                if (containsSensitiveKioskWords(cardTitle)) {
                    errors.push(`${prefix}.kioskCard.title 严禁包含成绩、排名或分数段敏感词`);
                }
                if (cardEnabled && containsSensitiveKioskWords(label)) {
                    errors.push(`${prefix}.label 开启大屏展示时严禁包含成绩、排名或分数段敏感词`);
                }
                if (cardEnabled && !cardTitle) {
                    errors.push(`${prefix}.kioskCard 开启时必须提供有效标题`);
                }
                kioskCard = {
                    enabled: cardEnabled,
                    title: cardTitle || label || key,
                    show: cardShow
                };
            }
        }

        let emits = '';
        if (rawItem.emits !== undefined && rawItem.emits !== null && String(rawItem.emits).trim() !== '') {
            emits = String(rawItem.emits).trim();
            if (!EVENT_NAME_REGEX.test(emits)) {
                errors.push(`${prefix}.emits 事件名 "${emits}" 格式非法`);
            }
        }

        normalized.push({
            key,
            label,
            description,
            enabled,
            recorder,
            options,
            points,
            period,
            kioskCard,
            ...(emits ? { emits } : {})
        });
    });

    return {
        valid: errors.length === 0,
        errors,
        warnings,
        definitions: normalized
    };
};

const readStoredEntries = (db, classId) => {
    const row = readPluginStorageRow(db, classId, PLUGIN_ID_CUSTOM_REGISTER, STORAGE_KEY_ENTRIES);
    const parsed = parseJsonSafe(row?.storage_value, []);
    return Array.isArray(parsed) ? parsed : [];
};

const appendStoredEntries = (db, classId, newEntries) => {
    if (!Array.isArray(newEntries) || newEntries.length === 0) return;
    const existing = readStoredEntries(db, classId);
    const combined = [...newEntries, ...existing].slice(0, MAX_REGISTER_ENTRIES);
    upsertPluginStorageValue(db, classId, PLUGIN_ID_CUSTOM_REGISTER, STORAGE_KEY_ENTRIES, combined);
};

const readIdempotencyRecords = (db, classId) => {
    const row = readPluginStorageRow(db, classId, PLUGIN_ID_CUSTOM_REGISTER, STORAGE_KEY_IDEMPOTENCY);
    const parsed = parseJsonSafe(row?.storage_value, {});
    return isPlainObject(parsed) ? parsed : {};
};

const writeIdempotencyRecord = (db, classId, scopedKey, fingerprint, responsePayload, nowMs) => {
    if (!scopedKey) return;
    const existing = readIdempotencyRecords(db, classId);
    const next = { ...existing };
    next[scopedKey] = {
        fingerprint,
        response: responsePayload,
        createdAtMs: nowMs
    };
    const keys = Object.keys(next);
    if (keys.length > MAX_IDEMPOTENCY_KEYS) {
        keys.sort((a, b) => (Number(next[a]?.createdAtMs) || 0) - (Number(next[b]?.createdAtMs) || 0));
        const removeCount = keys.length - MAX_IDEMPOTENCY_KEYS;
        for (let idx = 0; idx < removeCount; idx += 1) {
            delete next[keys[idx]];
        }
    }
    upsertPluginStorageValue(db, classId, PLUGIN_ID_CUSTOM_REGISTER, STORAGE_KEY_IDEMPOTENCY, next);
};

/**
 * List custom register definitions for a class.
 */
const listCustomRegisters = (db, classId) => {
    const row = readPluginStorageRow(db, classId, PLUGIN_ID_CUSTOM_REGISTER, STORAGE_KEY_DEFINITIONS);
    const parsed = parseJsonSafe(row?.storage_value, []);
    return Array.isArray(parsed) ? parsed : [];
};

/**
 * Validate and persist custom register definitions for a class.
 */
const saveCustomRegisters = (db, classId, definitions, nowMs = Date.now()) => {
    const validation = validateRegisterDefinitions(definitions);
    if (!validation.valid) {
        return {
            ok: false,
            status: 400,
            code: 'INVALID_CUSTOM_REGISTERS',
            errors: validation.errors,
            error: validation.errors[0]
        };
    }

    db.transaction(() => {
        upsertPluginStorageValue(db, classId, PLUGIN_ID_CUSTOM_REGISTER, STORAGE_KEY_DEFINITIONS, validation.definitions);
        bumpClassMetaUpdatedAt(db, classId, nowMs);
    })();

    return {
        ok: true,
        definitions: validation.definitions,
        warnings: validation.warnings
    };
};

/**
 * List enabled custom registers assigned to any of the given officer role names.
 */
const listOfficerCustomRegisters = (db, classId, roleNames = []) => {
    const roleSet = new Set(
        (Array.isArray(roleNames) ? roleNames : [...(roleNames || [])])
            .map((name) => String(name || '').trim())
            .filter(Boolean)
    );
    if (roleSet.size === 0) return [];

    return listCustomRegisters(db, classId).filter((def) => {
        if (!def || def.enabled === false) return false;
        const targetRole = typeof def.recorder?.officerRole === 'string' ? def.recorder.officerRole.trim() : '';
        return Boolean(targetRole && roleSet.has(targetRole));
    });
};

const isPositiveRegisterOption = (def, option) => {
    const pointCfg = def?.points?.[option];
    if (pointCfg) {
        const z = Number(pointCfg.zizai) || 0;
        const p = Number(pointCfg.penalty) || 0;
        const b = Number(pointCfg.balance ?? (z - p)) || 0;
        if (z > 0 || b > 0) return true;
        if (p > 0 || b < 0) return false;
    }

    const optText = String(option || '').trim();
    if (!optText) return false;
    if (/^(未|不|未通过|未完成|不合格|未达标|缺|迟到|违纪)/.test(optText)) {
        return false;
    }
    if (/^(通过|完成|已完成|达标|合格|优秀|过关|已背诵|已交|满分)$/.test(optText)) {
        return true;
    }

    const hasAnyPositivePoint = Object.values(def?.points || {}).some(
        (pt) => (Number(pt?.zizai) || 0) > 0 || (Number(pt?.balance) || 0) > 0
    );
    if (hasAnyPositivePoint) {
        return false;
    }
    return Array.isArray(def?.options) && def.options[0] === optText;
};

/**
 * Record one or more custom register entries on behalf of a teacher, agent, or student officer.
 */
const recordCustomRegisterEntries = ({
    db,
    eventBus = null,
    sseHub = null,
    classId,
    key,
    enrollmentIds,
    option,
    note = '',
    actor = {},
    nowMs = Date.now(),
    testSessionId = null
}) => {
    const safeNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const cleanKey = typeof key === 'string' ? key.trim() : '';
    const defs = listCustomRegisters(db, classId);
    const def = defs.find((item) => item && item.key === cleanKey && item.enabled !== false);
    if (!def) {
        return {
            ok: false,
            status: 404,
            code: 'CUSTOM_REGISTER_NOT_FOUND',
            error: '未找到启用的自定义登记项'
        };
    }

    const cleanOption = typeof option === 'string' ? option.trim() : '';
    if (!cleanOption || !Array.isArray(def.options) || !def.options.includes(cleanOption)) {
        return {
            ok: false,
            status: 400,
            code: 'INVALID_REGISTER_OPTION',
            error: `无效的登记选项“${cleanOption || ''}”`
        };
    }

    const targets = [...new Set(
        (Array.isArray(enrollmentIds) ? enrollmentIds : [])
            .map((id) => String(id || '').trim())
            .filter(Boolean)
    )];
    if (targets.length === 0) {
        return { ok: false, status: 400, code: 'TARGETS_REQUIRED', error: '请至少选择一名学生' };
    }
    if (targets.length > 60) {
        return { ok: false, status: 400, code: 'TOO_MANY_TARGETS', error: '单次最多选择 60 名学生' };
    }

    const cleanNote = typeof note === 'string' ? note.trim().slice(0, 120) : '';
    const pointCfg = isPlainObject(def.points?.[cleanOption]) ? def.points[cleanOption] : null;
    const dZizai = pointCfg ? (Number(pointCfg.zizai) || 0) : 0;
    const dPenalty = pointCfg ? (Number(pointCfg.penalty) || 0) : 0;
    const dBalance = pointCfg
        ? (pointCfg.balance !== undefined ? (Number(pointCfg.balance) || 0) : (dZizai - dPenalty))
        : 0;
    const hasPointChange = Boolean(pointCfg && (dZizai !== 0 || dPenalty !== 0 || dBalance !== 0));

    const actorType = actor?.actorType || 'teacher';
    const cleanIdempotencyKey = typeof actor?.idempotencyKey === 'string' && actor.idempotencyKey.trim()
        ? actor.idempotencyKey.trim().slice(0, 128)
        : null;
    const actorIdentity = actorType === 'student_officer'
        ? String(actor?.officerEnrollmentId || actor?.operatorId || '')
        : String(actor?.operatorId || (actorType === 'agent' ? 'agent' : 'teacher'));
    const scopedIdempotencyKey = cleanIdempotencyKey
        ? `${actorType}:${actorIdentity}:${cleanIdempotencyKey}`
        : null;
    const requestFingerprint = cleanIdempotencyKey
        ? crypto.createHash('sha256').update(JSON.stringify({
            classId,
            key: def.key,
            option: cleanOption,
            note: cleanNote,
            targets: [...targets].sort(),
            actorType,
            actorIdentity
        })).digest('hex')
        : null;

    if (scopedIdempotencyKey) {
        const storedIdem = readIdempotencyRecords(db, classId)[scopedIdempotencyKey];
        if (storedIdem) {
            if (storedIdem.fingerprint !== requestFingerprint) {
                return {
                    ok: false,
                    status: 409,
                    code: 'IDEMPOTENCY_KEY_REUSED',
                    error: 'Idempotency-Key 已用于其他自定义登记操作'
                };
            }
            return {
                ...(storedIdem.response || {}),
                ok: true,
                replayed: true
            };
        }
    }

    if (actorType === 'student_officer') {
        const requiredRoleName = typeof def.recorder?.officerRole === 'string' ? def.recorder.officerRole.trim() : '';
        if (!requiredRoleName) {
            return {
                ok: false,
                status: 403,
                code: 'OFFICER_REGISTER_FORBIDDEN',
                error: '该登记项未授权给班委登记'
            };
        }

        const officerEnrollmentId = String(actor.officerEnrollmentId || actor.operatorId || '').trim();
        if (!officerEnrollmentId) {
            return { ok: false, status: 403, code: 'OFFICER_IDENTITY_REQUIRED', error: '缺少班委身份标识' };
        }

        const officerRow = db.prepare(`
            SELECT ce.id, sa.name
            FROM class_enrollments ce
            INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
            WHERE ce.id = ? AND ce.class_id = ? AND ce.status = 'active'
            LIMIT 1
        `).get(officerEnrollmentId, classId);

        if (!officerRow) {
            return { ok: false, status: 403, code: 'OFFICER_NOT_FOUND', error: '班委在籍身份无效' };
        }

        const officerRoles = db.prepare(`
            SELECT cr.id, cr.name, cr.approval_required, cr.capabilities_json
            FROM enrollment_roles er
            INNER JOIN class_roles cr ON cr.id = er.role_id
            WHERE er.enrollment_id = ? AND cr.class_id = ? AND cr.name = ?
            ORDER BY cr.rowid ASC
        `).all(officerRow.id, classId, requiredRoleName);

        const matchedRole = actor.officerRoleId
            ? officerRoles.find((r) => r.id === String(actor.officerRoleId))
            : officerRoles[0];

        if (!matchedRole) {
            return {
                ok: false,
                status: 403,
                code: 'OFFICER_ROLE_MISMATCH',
                error: `需要“${requiredRoleName}”班委岗位才可登记此项`
            };
        }

        const roleCaps = parseJsonSafe(matchedRole.capabilities_json, {}) || {};
        if (roleCaps.allowSelfAdjust !== true && targets.includes(officerRow.id)) {
            return {
                ok: false,
                status: 403,
                code: 'SELF_ADJUSTMENT_FORBIDDEN',
                error: '班委不得给自己登记或改分'
            };
        }

        const placeholders = targets.map(() => '?').join(', ');
        const targetRows = db.prepare(`
            SELECT ce.id, sa.name
            FROM class_enrollments ce
            INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
            WHERE ce.class_id = ? AND ce.status = 'active' AND ce.id IN (${placeholders})
        `).all(classId, ...targets);
        const targetMap = new Map(targetRows.map((row) => [row.id, row]));
        if (targetMap.size !== targets.length) {
            return { ok: false, status: 404, code: 'TARGET_STUDENT_NOT_FOUND', error: '部分目标学生不在本班在籍名单中' };
        }

        const terminalType = actor.terminalType === 'kiosk' ? 'kiosk' : 'student_tablet';
        const terminalSuffix = terminalType === 'kiosk' ? '一体机登记' : '平板登记';
        const defaultOfficerLabel = `${matchedRole.name}-${officerRow.name}（${terminalSuffix}）`;
        const reason = `${def.label}：${cleanOption}${cleanNote ? `（${cleanNote}）` : ''}`.slice(0, 120);

        let ledgerResult = null;
        if (hasPointChange) {
            let effectiveDelta = dBalance;
            if (effectiveDelta === 0) {
                effectiveDelta = dZizai > 0 ? dZizai : -dPenalty;
            }
            ledgerResult = submitOfficerPointAdjustment({
                db,
                eventBus,
                classId,
                actorEnrollment: {
                    enrollmentId: officerRow.id,
                    studentName: officerRow.name
                },
                roleId: matchedRole.id,
                targetEnrollmentIds: targets,
                delta: effectiveDelta,
                category: pointCfg.category,
                subCategory: pointCfg.subCategory || def.label,
                scene: pointCfg.scene || '班级',
                reason,
                terminalType,
                idempotencyKey: cleanIdempotencyKey,
                nowMs: safeNow,
                testSessionId
            });

            if (!ledgerResult.ok) {
                return ledgerResult;
            }
            if (ledgerResult.replayed === true) {
                return {
                    ok: true,
                    replayed: true,
                    queuedForApproval: Boolean(ledgerResult.queuedForApproval),
                    operatorLabel: ledgerResult.operatorLabel || defaultOfficerLabel,
                    entries: [],
                    batchId: ledgerResult.batchId || null,
                    ledgerEntries: ledgerResult.entries || []
                };
            }
        }

        const isPendingApproval = hasPointChange
            ? Boolean(ledgerResult?.queuedForApproval)
            : Boolean(matchedRole.approval_required);
        const entryStatus = isPendingApproval ? 'pending_approval' : 'applied';
        const effectiveLabel = ledgerResult?.operatorLabel || defaultOfficerLabel;
        const ledgerByEnrollment = new Map(
            (ledgerResult?.entries || []).map((e) => [e.enrollmentId, e])
        );

        const createdEntries = targets.map((targetId) => {
            const target = targetMap.get(targetId);
            const ledgerEntry = ledgerByEnrollment.get(targetId);
            return {
                id: `cre_${crypto.randomBytes(8).toString('hex')}`,
                key: def.key,
                label: def.label,
                enrollmentId: target.id,
                studentName: target.name,
                option: cleanOption,
                note: cleanNote,
                deltaZizai: hasPointChange ? (ledgerEntry?.deltaZizai ?? dZizai) : 0,
                deltaPenalty: hasPointChange ? (ledgerEntry?.deltaPenalty ?? dPenalty) : 0,
                deltaBalance: hasPointChange ? (ledgerEntry?.deltaBalance ?? dBalance) : 0,
                period: def.period,
                emits: def.emits || '',
                status: entryStatus,
                operatorType: 'student_officer',
                operatorId: officerRow.id,
                operatorLabel: effectiveLabel,
                terminalType,
                ledgerId: ledgerEntry?.id || null,
                timestamp: safeNow
            };
        });

        const responsePayload = {
            ok: true,
            replayed: false,
            queuedForApproval: isPendingApproval,
            operatorLabel: effectiveLabel,
            entries: createdEntries,
            ...(ledgerResult ? {
                batchId: ledgerResult.batchId || null,
                remainingToday: ledgerResult.remainingToday,
                ledgerEntries: ledgerResult.entries
            } : {})
        };

        db.transaction(() => {
            appendStoredEntries(db, classId, createdEntries);
            if (scopedIdempotencyKey) {
                writeIdempotencyRecord(db, classId, scopedIdempotencyKey, requestFingerprint, responsePayload, safeNow);
            }
            if (!isPendingApproval) {
                bumpClassMetaUpdatedAt(db, classId, safeNow);
            }
        })();

        if (!isPendingApproval) {
            if (eventBus && def.emits) {
                createdEntries.forEach((entry) => {
                    eventBus.emit({
                        classId,
                        eventName: def.emits,
                        sourcePluginId: PLUGIN_ID_CUSTOM_REGISTER,
                        testSessionId,
                        timestamp: safeNow,
                        payload: {
                            enrollmentId: entry.enrollmentId,
                            studentName: entry.studentName,
                            registerKey: def.key,
                            option: cleanOption,
                            note: cleanNote,
                            timestamp: safeNow,
                            period: def.period
                        }
                    });
                });
            }
            if (!hasPointChange && sseHub && typeof sseHub.broadcastStateUpdate === 'function') {
                sseHub.broadcastStateUpdate(classId, 'custom_register', { registerKey: def.key }, testSessionId);
            }
        }

        return responsePayload;
    }

    // teacher or agent path
    const normalizedOperatorType = actorType === 'agent' ? 'agent' : 'teacher';
    const operatorId = String(actor?.operatorId || (normalizedOperatorType === 'agent' ? 'agent' : 'teacher'));
    const operatorLabel = String(
        actor?.operatorLabel || (normalizedOperatorType === 'agent' ? 'AI助手' : '班主任')
    );
    const terminalType = actor?.terminalType || (normalizedOperatorType === 'agent' ? 'agent' : 'teacher');
    const reason = `${def.label}：${cleanOption}${cleanNote ? `（${cleanNote}）` : ''}`.slice(0, 120);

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

    const createdEntries = [];
    const pointEventsToEmit = [];

    const txOutcome = db.transaction(() => {
        if (scopedIdempotencyKey) {
            const storedIdem = readIdempotencyRecords(db, classId)[scopedIdempotencyKey];
            if (storedIdem) {
                if (storedIdem.fingerprint !== requestFingerprint) {
                    return {
                        ok: false,
                        status: 409,
                        code: 'IDEMPOTENCY_KEY_REUSED',
                        error: 'Idempotency-Key 已用于其他自定义登记操作'
                    };
                }
                return {
                    ...(storedIdem.response || {}),
                    ok: true,
                    replayed: true
                };
            }
        }

        let nextSeq = hasPointChange
            ? (Number(db.prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM point_ledger WHERE class_id = ? AND status = 'applied'").get(classId)?.max_seq) || 0)
            : 0;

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
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'applied', ?, ?, ?, ?, ?, NULL, ?, ?, ?)
        `);

        targets.forEach((targetId) => {
            const row = rowMap.get(targetId);
            let ledgerId = null;

            if (hasPointChange) {
                const { historyStudentId } = getStudentLegacyRef(row);
                const beforeZizai = Number(row.zizai) || 0;
                const beforePenalty = Number(row.penalty) || 0;
                const beforeBalance = Number(row.balance) || 0;
                const nextZizai = beforeZizai + dZizai;
                const nextPenalty = beforePenalty + dPenalty;
                const nextBalance = beforeBalance + dBalance;
                const profile = parseJsonSafe(row.profile_json, {}) || {};
                if (dPenalty > 0) {
                    profile.hasLastPenaltyAt = true;
                    profile.lastPenaltyAt = safeNow;
                }
                updateEnrollmentStmt.run(nextZizai, nextPenalty, nextBalance, JSON.stringify(profile), row.id);

                ledgerId = `pl_${crypto.randomBytes(10).toString('hex')}`;
                const entryType = dPenalty > 0 || dBalance < 0 ? 'penalty' : 'bonus';
                const val = dBalance !== 0 ? dBalance : (dZizai > 0 ? dZizai : -dPenalty);
                const scene = normalizeStandardScene(pointCfg.scene);
                const category = pointCfg.category;
                const subCategory = pointCfg.subCategory || def.label;
                const ledgerIdemKey = cleanIdempotencyKey
                    ? `${classId}:cr:${cleanIdempotencyKey}:${row.id}`.slice(0, 180)
                    : null;
                nextSeq += 1;

                const metaJson = buildV1CompatibleMeta({
                    historyId: ledgerId,
                    studentId: historyStudentId,
                    studentName: row.name,
                    val,
                    snapshot: {
                        zizai: beforeZizai,
                        balance: beforeBalance,
                        penalty: beforePenalty
                    },
                    type: entryType,
                    scene,
                    category,
                    extra: {
                        source: PLUGIN_ID_CUSTOM_REGISTER,
                        extraFields: {
                            registerKey: def.key,
                            option: cleanOption,
                            note: cleanNote || null,
                            operatorLabel
                        }
                    }
                });

                insertLedgerStmt.run(
                    ledgerId,
                    classId,
                    row.id,
                    dZizai,
                    dPenalty,
                    dBalance,
                    scene,
                    category,
                    subCategory,
                    reason,
                    normalizedOperatorType,
                    operatorId,
                    operatorLabel,
                    PLUGIN_ID_CUSTOM_REGISTER,
                    ledgerIdemKey,
                    safeNow,
                    nextSeq,
                    metaJson
                );

                pointEventsToEmit.push({
                    enrollmentId: row.id,
                    studentName: row.name,
                    operatorLabel,
                    entryType,
                    deltaBalance: dBalance,
                    deltaZizai: dZizai,
                    deltaPenalty: dPenalty,
                    scene,
                    category,
                    subCategory,
                    reason
                });
            }

            createdEntries.push({
                id: `cre_${crypto.randomBytes(8).toString('hex')}`,
                key: def.key,
                label: def.label,
                enrollmentId: row.id,
                studentName: row.name,
                option: cleanOption,
                note: cleanNote,
                deltaZizai: hasPointChange ? dZizai : 0,
                deltaPenalty: hasPointChange ? dPenalty : 0,
                deltaBalance: hasPointChange ? dBalance : 0,
                period: def.period,
                emits: def.emits || '',
                status: 'applied',
                operatorType: normalizedOperatorType,
                operatorId,
                operatorLabel,
                terminalType,
                ledgerId,
                timestamp: safeNow
            });
        });

        const responsePayload = {
            ok: true,
            replayed: false,
            queuedForApproval: false,
            operatorLabel,
            entries: createdEntries
        };

        if (hasPointChange) {
            updateDomainFlag(db, classId, 'hasHistory', true);
            updateDomainFlag(db, classId, 'hasStudents', true);
        }
        appendStoredEntries(db, classId, createdEntries);
        if (scopedIdempotencyKey) {
            writeIdempotencyRecord(db, classId, scopedIdempotencyKey, requestFingerprint, responsePayload, safeNow);
        }
        bumpClassMetaUpdatedAt(db, classId, safeNow);
        return responsePayload;
    })();

    if (!txOutcome.ok || txOutcome.replayed) {
        return txOutcome;
    }

    if (eventBus) {
        pointEventsToEmit.forEach((ev) => {
            eventBus.emit({
                classId,
                eventName: STD_EVENTS.POINTS_CHANGED,
                sourcePluginId: PLUGIN_ID_CUSTOM_REGISTER,
                testSessionId,
                timestamp: safeNow,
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
                    sourcePluginId: PLUGIN_ID_CUSTOM_REGISTER
                }
            });
        });

        if (def.emits) {
            createdEntries.forEach((entry) => {
                eventBus.emit({
                    classId,
                    eventName: def.emits,
                    sourcePluginId: PLUGIN_ID_CUSTOM_REGISTER,
                    testSessionId,
                    timestamp: safeNow,
                    payload: {
                        enrollmentId: entry.enrollmentId,
                        studentName: entry.studentName,
                        registerKey: def.key,
                        option: cleanOption,
                        note: cleanNote,
                        timestamp: safeNow,
                        period: def.period
                    }
                });
            });
        }
    }

    if (!hasPointChange && sseHub && typeof sseHub.broadcastStateUpdate === 'function') {
        sseHub.broadcastStateUpdate(classId, 'custom_register', { registerKey: def.key }, testSessionId);
    }

    return txOutcome;
};

/**
 * Aggregate statistics for a custom register within its configured period around nowMs.
 */
const getCustomRegisterStats = (db, classId, key, nowMs = Date.now()) => {
    const safeNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const cleanKey = typeof key === 'string' ? key.trim() : '';
    const defs = listCustomRegisters(db, classId);
    const def = defs.find((item) => item && item.key === cleanKey);
    if (!def) {
        return {
            ok: false,
            status: 404,
            code: 'CUSTOM_REGISTER_NOT_FOUND',
            error: '未找到自定义登记项'
        };
    }

    const range = getPeriodRangeMs(def.period, safeNow);
    const todayRange = getPeriodRangeMs('daily', safeNow);
    const allEntries = readStoredEntries(db, classId);

    const periodEntries = allEntries.filter((entry) => (
        entry
        && entry.key === def.key
        && (entry.status === 'applied' || !entry.status)
        && Number(entry.timestamp) >= range.startMs
        && Number(entry.timestamp) < range.endMs
    ));

    const statsByStudent = new Map();
    const todayPassedEnrollmentIds = new Set();
    let totalPassedCount = 0;

    periodEntries.forEach((entry) => {
        const eid = String(entry.enrollmentId || '');
        if (!eid) return;
        const passed = isPositiveRegisterOption(def, entry.option);
        if (passed) {
            totalPassedCount += 1;
            const ts = Number(entry.timestamp) || 0;
            if (ts >= todayRange.startMs && ts < todayRange.endMs) {
                todayPassedEnrollmentIds.add(eid);
            }
        }
        const current = statsByStudent.get(eid) || {
            enrollmentId: eid,
            name: entry.studentName || '',
            passedCount: 0,
            totalCount: 0,
            lastOption: entry.option || '',
            lastTimestamp: Number(entry.timestamp) || 0
        };
        current.totalCount += 1;
        if (passed) {
            current.passedCount += 1;
        }
        if ((Number(entry.timestamp) || 0) >= current.lastTimestamp) {
            current.lastTimestamp = Number(entry.timestamp) || 0;
            current.lastOption = entry.option || '';
            if (entry.studentName) current.name = entry.studentName;
        }
        statsByStudent.set(eid, current);
    });

    const studentStats = [...statsByStudent.values()].sort((a, b) => {
        if (b.passedCount !== a.passedCount) return b.passedCount - a.passedCount;
        if (b.totalCount !== a.totalCount) return b.totalCount - a.totalCount;
        return b.lastTimestamp - a.lastTimestamp;
    });

    return {
        ok: true,
        register: def,
        period: def.period,
        periodKey: range.periodKey,
        totalEntries: periodEntries.length,
        totalPassedCount,
        todayPassedCount: todayPassedEnrollmentIds.size,
        studentStats,
        recentEntries: periodEntries.slice(0, 100)
    };
};

/**
 * Build strictly positive custom register progress cards for Kiosk display (Top 6 / today passed count).
 */
const buildKioskCustomRegisterCards = (db, classId, nowMs = Date.now()) => {
    const safeNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const defs = listCustomRegisters(db, classId);
    const cards = [];

    for (const def of defs) {
        if (!def || def.enabled === false || def.kioskCard?.enabled !== true) continue;
        const title = String(def.kioskCard.title || def.label || '').trim();
        if (!title || containsSensitiveKioskWords(title) || containsSensitiveKioskWords(def.label)) continue;

        const stats = getCustomRegisterStats(db, classId, def.key, safeNow);
        if (!stats.ok) continue;

        const topStudents = stats.studentStats
            .filter((item) => item.passedCount > 0)
            .slice(0, 6)
            .map((item, idx) => ({
                rank: idx + 1,
                enrollmentId: item.enrollmentId,
                name: item.name,
                passedCount: item.passedCount,
                lastTimestamp: item.lastTimestamp
            }));

        cards.push({
            key: def.key,
            label: def.label,
            title,
            show: def.kioskCard.show === 'today_passed' ? 'today_passed' : 'top_progress',
            period: def.period,
            todayPassedCount: stats.todayPassedCount,
            periodPassedStudents: stats.studentStats.filter((item) => item.passedCount > 0).length,
            topStudents
        });
    }

    return cards;
};

module.exports = {
    PLUGIN_ID_CUSTOM_REGISTER,
    MAX_CUSTOM_REGISTER_DELTA,
    VALID_REGISTER_PERIODS,
    REGISTER_KEY_REGEX,
    EVENT_NAME_REGEX,
    SENSITIVE_KIOSK_TEXT_REGEX,
    containsSensitiveKioskWords,
    formatLocalDateKey,
    getPeriodRangeMs,
    validateRegisterDefinitions,
    listCustomRegisters,
    saveCustomRegisters,
    listOfficerCustomRegisters,
    recordCustomRegisterEntries,
    getCustomRegisterStats,
    buildKioskCustomRegisterCards
};
