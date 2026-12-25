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
    buildV1CompatibleMeta,
    getStudentLegacyRef
} = require('./ledger-service');
const {
    VALID_REGISTER_PERIODS,
    EVENT_NAME_REGEX,
    containsSensitiveKioskWords,
    formatLocalDateKey,
    getPeriodRangeMs,
    validateRegisterDefinitions,
    listCustomRegisters
} = require('./stage3-custom-register');

const PLUGIN_ID_RULES = 'official.rules';
const PLUGIN_ID_CUSTOM_REGISTER = 'official.custom-register';
const PLUGIN_ID_PET = 'official.pet';

const STORAGE_KEY_RULES = 'rules';
const STORAGE_KEY_EVENT_JOURNAL = 'eventJournal';
const STORAGE_KEY_EXECUTION_LOGS = 'executionLogs';
const STORAGE_KEY_ONCE_LOCKS = 'onceLocks';
const STORAGE_KEY_PACKAGE_META = 'packageMeta';

const MAX_RULE_DEPTH = 2;
const MAX_RULE_DELTA = 50;
const MAX_PET_BOOST_VALUE = 50;
const MAX_EVENT_JOURNAL = 2000;
const MAX_EXECUTION_LOGS = 200;
const MAX_CMRULE_PACKAGE_BYTES = 256 * 1024;

const SCHEDULE_REGEX = /^daily@([01]\d|2[0-3]):([0-5]\d)$/;
const CUSTOM_EVENT_REGEX = /^custom\.[a-z0-9-]+\.[a-z0-9_-]+$/;
const VALID_PERIOD_SET = new Set(VALID_REGISTER_PERIODS);
const ALLOWED_IF_KEYS = new Set(['match', 'hasOfficerRole', 'countInPeriod', 'streakDays']);
const ALLOWED_ACTIONS = new Set(['ledger.adjust', 'kiosk.announce', 'event.emit', 'pet.boost']);

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const parseJsonSafe = (raw, fallback = null) => {
    if (typeof raw !== 'string' || !raw) return fallback;
    try {
        return JSON.parse(raw);
    } catch (_) {
        return fallback;
    }
};

const stripEventVersion = (eventName) => String(eventName || '').replace(/@\d+$/, '');

const matchesEventPattern = (pattern, eventName) => {
    if (!pattern || !eventName) return false;
    if (pattern === '*') return true;
    if (pattern === eventName) return true;
    if (!pattern.includes('@') && stripEventVersion(eventName) === pattern) return true;
    if (pattern.includes('@') && !eventName.includes('@') && stripEventVersion(pattern) === eventName) return true;
    return false;
};

const isPluginEnabled = (db, classId, pluginId) => {
    const row = db.prepare(`
        SELECT enabled
        FROM class_plugins
        WHERE class_id = ? AND plugin_id = ?
        LIMIT 1
    `).get(classId, pluginId);
    return Boolean(row && Number(row.enabled) === 1);
};

const generateRuleId = (name, idx) => {
    const slug = String(name || 'rule')
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 24);
    const hash = crypto.createHash('sha1').update(`${idx}:${name}`).digest('hex').slice(0, 6);
    return `rule_${slug || 'item'}_${hash}`;
};

const normalizeRuleLedgerAdjust = (rawAct, ruleName, prefix, errors) => {
    const category = typeof rawAct.category === 'string' ? rawAct.category.trim() : '';
    if (!isValidStandardCategory(category)) {
        errors.push(`${prefix}.category 必须是标准分类之一（${STANDARD_POINT_CATEGORIES.join(' / ')}）`);
        return null;
    }

    const hasDelta = rawAct.delta !== undefined && rawAct.delta !== null && rawAct.delta !== '';
    const hasZizai = rawAct.zizai !== undefined && rawAct.zizai !== null && rawAct.zizai !== '';
    const hasPenalty = rawAct.penalty !== undefined && rawAct.penalty !== null && rawAct.penalty !== '';
    const hasBalance = rawAct.balance !== undefined && rawAct.balance !== null && rawAct.balance !== '';

    let zizai = 0;
    let penalty = 0;
    let balance = 0;

    if (hasDelta && !hasZizai && !hasPenalty && !hasBalance) {
        const deltaNum = Number(rawAct.delta);
        if (!Number.isFinite(deltaNum) || deltaNum === 0) {
            errors.push(`${prefix}.delta 必须是非零有效数字`);
            return null;
        }
        if (Math.abs(deltaNum) > MAX_RULE_DELTA) {
            errors.push(`${prefix}.delta 超出单次上限 [-${MAX_RULE_DELTA}, ${MAX_RULE_DELTA}]`);
            return null;
        }
        zizai = deltaNum > 0 ? deltaNum : 0;
        penalty = deltaNum < 0 ? Math.abs(deltaNum) : 0;
        balance = deltaNum;
    } else {
        zizai = hasZizai ? Number(rawAct.zizai) : 0;
        penalty = hasPenalty ? Number(rawAct.penalty) : 0;
        balance = hasBalance ? Number(rawAct.balance) : (zizai - penalty);

        for (const [field, val] of [['zizai', zizai], ['penalty', penalty], ['balance', balance]]) {
            if (!Number.isFinite(val)) {
                errors.push(`${prefix}.${field} 必须是有效数字`);
                return null;
            }
            if (val < -MAX_RULE_DELTA || val > MAX_RULE_DELTA) {
                errors.push(`${prefix}.${field} 必须在 [-${MAX_RULE_DELTA}, ${MAX_RULE_DELTA}] 范围内`);
                return null;
            }
        }
        if (zizai === 0 && penalty === 0 && balance === 0) {
            errors.push(`${prefix} 必须包含非零积分变动`);
            return null;
        }
    }

    const scene = normalizeStandardScene(rawAct.scene);
    const subCategory = typeof rawAct.subCategory === 'string' && rawAct.subCategory.trim()
        ? rawAct.subCategory.trim().slice(0, 40)
        : null;
    const reason = typeof rawAct.reason === 'string' && rawAct.reason.trim()
        ? rawAct.reason.trim().slice(0, 120)
        : String(ruleName || '规则触发奖惩').slice(0, 120);

    return {
        action: 'ledger.adjust',
        zizai,
        penalty,
        balance,
        category,
        ...(subCategory ? { subCategory } : {}),
        scene,
        reason
    };
};

/**
 * Validate and normalize an array of cm-rule/v1 rules, including cycle detection.
 */
const validateRuleDefinitions = (rawRules, registerDefs = []) => {
    const errors = [];
    const warnings = [];
    const normalized = [];

    if (!Array.isArray(rawRules)) {
        return {
            valid: false,
            errors: ['规则列表（rules）必须是数组'],
            warnings: [],
            rules: []
        };
    }

    const knownEvents = new Set(Object.values(STD_EVENTS));
    (Array.isArray(registerDefs) ? registerDefs : []).forEach((reg) => {
        if (reg && typeof reg.emits === 'string' && reg.emits.trim()) {
            knownEvents.add(reg.emits.trim());
        }
    });

    const seenIds = new Set();

    rawRules.forEach((rawRule, idx) => {
        const prefix = `rules[${idx}]`;
        if (!isPlainObject(rawRule)) {
            errors.push(`${prefix} 必须是对象`);
            return;
        }

        const name = typeof rawRule.name === 'string' ? rawRule.name.trim() : '';
        if (!name || name.length > 60) {
            errors.push(`${prefix}.name 必须是 1~60 个字符的非空字符串`);
        }

        let id = typeof rawRule.id === 'string' && rawRule.id.trim()
            ? rawRule.id.trim().slice(0, 64)
            : generateRuleId(name || `r${idx}`, idx);
        if (seenIds.has(id)) {
            id = `${id}_${idx}`;
        }
        seenIds.add(id);

        const enabled = rawRule.enabled !== false;

        // Validate `when`
        let normWhen = null;
        if (!isPlainObject(rawRule.when)) {
            errors.push(`${prefix}.when 必须是对象`);
        } else {
            const hasEvent = typeof rawRule.when.event === 'string' && rawRule.when.event.trim() !== '';
            const hasSchedule = typeof rawRule.when.schedule === 'string' && rawRule.when.schedule.trim() !== '';
            if (!hasEvent && !hasSchedule) {
                errors.push(`${prefix}.when 必须指定 event 或 schedule`);
            } else if (hasEvent && hasSchedule) {
                errors.push(`${prefix}.when 不能同时指定 event 与 schedule`);
            } else if (hasEvent) {
                const evName = rawRule.when.event.trim();
                if (!EVENT_NAME_REGEX.test(evName)) {
                    errors.push(`${prefix}.when.event "${evName}" 事件名格式非法`);
                } else {
                    normWhen = { event: evName };
                }
            } else {
                const sched = rawRule.when.schedule.trim();
                if (!SCHEDULE_REGEX.test(sched)) {
                    errors.push(`${prefix}.when.schedule "${sched}" 格式非法，应为 daily@HH:MM`);
                } else {
                    normWhen = { schedule: sched };
                }
            }
        }

        // Validate `if`
        const normIf = {};
        if (rawRule.if !== undefined && rawRule.if !== null) {
            if (!isPlainObject(rawRule.if)) {
                errors.push(`${prefix}.if 必须是对象`);
            } else {
                for (const key of Object.keys(rawRule.if)) {
                    if (!ALLOWED_IF_KEYS.has(key)) {
                        errors.push(`${prefix}.if 包含不支持的条件字段 "${key}"`);
                    }
                }

                if (rawRule.if.match !== undefined) {
                    if (!isPlainObject(rawRule.if.match) || Object.keys(rawRule.if.match).length === 0) {
                        errors.push(`${prefix}.if.match 必须是非空对象`);
                    } else {
                        const cleanMatch = {};
                        for (const [mKey, mVal] of Object.entries(rawRule.if.match)) {
                            const isPrimitive = mVal === null || ['string', 'number', 'boolean'].includes(typeof mVal);
                            const isPrimArray = Array.isArray(mVal) && mVal.every((x) => x === null || ['string', 'number', 'boolean'].includes(typeof x));
                            if (!isPrimitive && !isPrimArray) {
                                errors.push(`${prefix}.if.match["${mKey}"] 仅支持基本类型或基本类型数组`);
                            } else {
                                cleanMatch[mKey] = mVal;
                            }
                        }
                        normIf.match = cleanMatch;
                    }
                }

                if (rawRule.if.hasOfficerRole !== undefined) {
                    const roleName = typeof rawRule.if.hasOfficerRole === 'string'
                        ? rawRule.if.hasOfficerRole.trim()
                        : '';
                    if (!roleName || roleName.length > 40) {
                        errors.push(`${prefix}.if.hasOfficerRole 必须是非空岗位名`);
                    } else {
                        normIf.hasOfficerRole = roleName;
                    }
                }

                if (rawRule.if.countInPeriod !== undefined) {
                    const cp = rawRule.if.countInPeriod;
                    if (!isPlainObject(cp)) {
                        errors.push(`${prefix}.if.countInPeriod 必须是对象`);
                    } else {
                        const cpEvent = typeof cp.event === 'string' && cp.event.trim()
                            ? cp.event.trim()
                            : (normWhen?.event || '');
                        if (!cpEvent || !EVENT_NAME_REGEX.test(cpEvent)) {
                            errors.push(`${prefix}.if.countInPeriod.event 事件名非法或缺失`);
                        }
                        const cpPeriod = cp.period === undefined ? 'long_term' : String(cp.period).trim();
                        if (!VALID_PERIOD_SET.has(cpPeriod)) {
                            errors.push(`${prefix}.if.countInPeriod.period 必须是 ${VALID_REGISTER_PERIODS.join(' / ')} 之一`);
                        }
                        const gte = Number(cp.gte);
                        if (!Number.isFinite(gte) || gte < 1 || !Number.isInteger(gte)) {
                            errors.push(`${prefix}.if.countInPeriod.gte 必须是 >= 1 的整数`);
                        }
                        const normCp = {
                            event: cpEvent,
                            period: cpPeriod,
                            gte,
                            once: cp.once === true
                        };
                        if (cp.status !== undefined && cp.status !== null && String(cp.status).trim() !== '') {
                            normCp.status = String(cp.status).trim();
                        }
                        if (isPlainObject(cp.match)) {
                            normCp.match = { ...cp.match };
                        }
                        normIf.countInPeriod = normCp;
                    }
                }

                if (rawRule.if.streakDays !== undefined) {
                    const sd = rawRule.if.streakDays;
                    if (!isPlainObject(sd)) {
                        errors.push(`${prefix}.if.streakDays 必须是对象`);
                    } else {
                        const sdEvent = typeof sd.event === 'string' && sd.event.trim()
                            ? sd.event.trim()
                            : (normWhen?.event || '');
                        if (!sdEvent || !EVENT_NAME_REGEX.test(sdEvent)) {
                            errors.push(`${prefix}.if.streakDays.event 事件名非法或缺失`);
                        }
                        const gte = Number(sd.gte);
                        if (!Number.isFinite(gte) || gte < 1 || !Number.isInteger(gte)) {
                            errors.push(`${prefix}.if.streakDays.gte 必须是 >= 1 的整数`);
                        }
                        const normSd = {
                            event: sdEvent,
                            gte,
                            once: sd.once === true
                        };
                        if (sd.status !== undefined && sd.status !== null && String(sd.status).trim() !== '') {
                            normSd.status = String(sd.status).trim();
                        }
                        normIf.streakDays = normSd;
                    }
                }
            }
        }

        // Validate `then`
        const normThen = [];
        if (!Array.isArray(rawRule.then) || rawRule.then.length === 0) {
            errors.push(`${prefix}.then 必须是非空动作数组`);
        } else {
            if (rawRule.then.length > 10) {
                errors.push(`${prefix}.then 最多包含 10 个动作`);
            }
            rawRule.then.forEach((rawAct, actIdx) => {
                const actPrefix = `${prefix}.then[${actIdx}]`;
                if (!isPlainObject(rawAct)) {
                    errors.push(`${actPrefix} 必须是对象`);
                    return;
                }
                const actionType = typeof rawAct.action === 'string' ? rawAct.action.trim() : '';
                if (!ALLOWED_ACTIONS.has(actionType)) {
                    errors.push(`${actPrefix}.action 不支持 “${actionType}”`);
                    return;
                }

                if (actionType === 'ledger.adjust') {
                    const normAct = normalizeRuleLedgerAdjust(rawAct, name, actPrefix, errors);
                    if (normAct) normThen.push(normAct);
                    return;
                }

                if (actionType === 'kiosk.announce') {
                    const title = typeof rawAct.title === 'string' ? rawAct.title.trim() : '';
                    const subtitle = typeof rawAct.subtitle === 'string' ? rawAct.subtitle.trim().slice(0, 160) : '';
                    const tone = rawAct.tone === undefined ? 'honor' : String(rawAct.tone).trim();

                    if (!title || title.length > 120) {
                        errors.push(`${actPrefix}.title 必须是 1~120 个字符的非空字符串`);
                    }
                    if (containsSensitiveKioskWords(title) || containsSensitiveKioskWords(subtitle)) {
                        errors.push(`${actPrefix} 严禁在大屏播报中出现成绩、排名或分数段敏感词`);
                    }
                    if (tone !== 'honor' && tone !== 'info') {
                        errors.push(`${actPrefix}.tone 仅允许 'honor' 或 'info'`);
                    }
                    normThen.push({
                        action: 'kiosk.announce',
                        title,
                        subtitle,
                        tone: tone === 'info' ? 'info' : 'honor'
                    });
                    return;
                }

                if (actionType === 'event.emit') {
                    const emitEvent = typeof rawAct.event === 'string' ? rawAct.event.trim() : '';
                    if (!CUSTOM_EVENT_REGEX.test(emitEvent)) {
                        errors.push(`${actPrefix}.event 仅限合法的 custom.<模块>.<动作> 自定义事件名`);
                    }
                    if (rawAct.payload !== undefined && !isPlainObject(rawAct.payload)) {
                        errors.push(`${actPrefix}.payload 必须是对象`);
                    }
                    if (emitEvent) {
                        knownEvents.add(emitEvent);
                    }
                    normThen.push({
                        action: 'event.emit',
                        event: emitEvent,
                        payload: isPlainObject(rawAct.payload) ? { ...rawAct.payload } : {}
                    });
                    return;
                }

                if (actionType === 'pet.boost') {
                    const fields = ['exp', 'happiness', 'energy', 'health'];
                    const boost = { action: 'pet.boost' };
                    let hasNonZero = false;
                    for (const field of fields) {
                        if (rawAct[field] !== undefined && rawAct[field] !== null && rawAct[field] !== '') {
                            const num = Number(rawAct[field]);
                            if (!Number.isFinite(num)) {
                                errors.push(`${actPrefix}.${field} 必须是有效数字`);
                                return;
                            }
                            if (num < -MAX_PET_BOOST_VALUE || num > MAX_PET_BOOST_VALUE) {
                                errors.push(`${actPrefix}.${field} 必须在 [-${MAX_PET_BOOST_VALUE}, ${MAX_PET_BOOST_VALUE}] 范围内`);
                                return;
                            }
                            boost[field] = num;
                            if (num !== 0) hasNonZero = true;
                        }
                    }
                    if (!hasNonZero) {
                        errors.push(`${actPrefix} 必须至少包含一个非零宠物加成字段（exp/happiness/energy/health）`);
                        return;
                    }
                    normThen.push(boost);
                }
            });
        }

        const normalizedRule = {
            id,
            name,
            enabled,
            when: normWhen || {},
            ...(Object.keys(normIf).length > 0 ? { if: normIf } : {}),
            then: normThen
        };
        normalized.push(normalizedRule);
    });

    // Check unknown custom.* warnings & direct/indirect self-loop cycles
    const graph = new Map();
    normalized.forEach((rule) => {
        if (!rule.enabled || !rule.when?.event) return;
        const whenBase = stripEventVersion(rule.when.event);

        if (whenBase.startsWith('custom.') && !knownEvents.has(rule.when.event) && !knownEvents.has(whenBase)) {
            warnings.push(`规则“${rule.name}”监听的自定义事件 ${rule.when.event} 暂未在登记项或规则产出中声明`);
        }

        const hasOnceGuard = Boolean(rule.if?.countInPeriod?.once || rule.if?.streakDays?.once);
        const pointsChangedBase = stripEventVersion(STD_EVENTS.POINTS_CHANGED);

        (rule.then || []).forEach((act) => {
            if (!act) return;
            if (act.action === 'event.emit' && act.event) {
                const emitBase = stripEventVersion(act.event);
                if (emitBase === whenBase) {
                    errors.push(`检测到规则自循环：规则“${rule.name}”监听 ${rule.when.event} 又发射 ${act.event}`);
                    return;
                }
                if (!hasOnceGuard) {
                    if (!graph.has(whenBase)) graph.set(whenBase, []);
                    graph.get(whenBase).push({ target: emitBase, ruleName: rule.name });
                }
            } else if (act.action === 'ledger.adjust') {
                if (whenBase === pointsChangedBase && !hasOnceGuard) {
                    errors.push(`规则“${rule.name}”监听 ${rule.when.event} 并执行 ledger.adjust 且未启用 once: true，可能引发死循环`);
                    return;
                }
                if (!hasOnceGuard) {
                    if (!graph.has(whenBase)) graph.set(whenBase, []);
                    graph.get(whenBase).push({ target: pointsChangedBase, ruleName: rule.name });
                }
            }
        });
    });

    // Detect multi-hop cycles across rules without `once` guard
    const visitState = new Map(); // 0=unvisited, 1=visiting, 2=done
    const reportedCycles = new Set();
    const dfsCycle = (node, trail) => {
        visitState.set(node, 1);
        const edges = graph.get(node) || [];
        for (const edge of edges) {
            const nextState = visitState.get(edge.target) || 0;
            if (nextState === 1) {
                const cycleStart = trail.indexOf(edge.target);
                const cyclePath = [...trail.slice(Math.max(0, cycleStart)), edge.target].join(' -> ');
                if (!reportedCycles.has(cyclePath)) {
                    reportedCycles.add(cyclePath);
                    errors.push(`检测到规则级联循环（无 once 防重）：${cyclePath}`);
                }
            } else if (nextState === 0) {
                dfsCycle(edge.target, [...trail, edge.target]);
            }
        }
        visitState.set(node, 2);
    };
    for (const startNode of graph.keys()) {
        if ((visitState.get(startNode) || 0) === 0) {
            dfsCycle(startNode, [startNode]);
        }
    }

    return {
        valid: errors.length === 0,
        errors,
        warnings,
        rules: normalized
    };
};

/**
 * List persisted rules for a class.
 */
const listClassRules = (db, classId) => {
    const row = readPluginStorageRow(db, classId, PLUGIN_ID_RULES, STORAGE_KEY_RULES);
    const parsed = parseJsonSafe(row?.storage_value, []);
    return Array.isArray(parsed) ? parsed : [];
};

/**
 * Validate and persist rules for a class.
 */
const saveClassRules = (db, classId, rules, nowMs = Date.now()) => {
    const registerDefs = listCustomRegisters(db, classId);
    const validation = validateRuleDefinitions(rules, registerDefs);
    if (!validation.valid) {
        return {
            ok: false,
            status: 400,
            code: 'INVALID_RULES',
            errors: validation.errors,
            error: validation.errors[0]
        };
    }

    db.transaction(() => {
        upsertPluginStorageValue(db, classId, PLUGIN_ID_RULES, STORAGE_KEY_RULES, validation.rules);
        bumpClassMetaUpdatedAt(db, classId, nowMs);
    })();

    return {
        ok: true,
        rules: validation.rules,
        warnings: validation.warnings
    };
};

/**
 * List rule execution logs for a class.
 */
const listRuleExecutionLogs = (db, classId, limit = 50) => {
    const row = readPluginStorageRow(db, classId, PLUGIN_ID_RULES, STORAGE_KEY_EXECUTION_LOGS);
    const parsed = parseJsonSafe(row?.storage_value, []);
    const list = Array.isArray(parsed) ? parsed : [];
    const safeLimit = Math.max(1, Math.min(MAX_EXECUTION_LOGS, Number(limit) || 50));
    return list.slice(0, safeLimit);
};

const readEventJournal = (db, classId) => {
    const row = readPluginStorageRow(db, classId, PLUGIN_ID_RULES, STORAGE_KEY_EVENT_JOURNAL);
    const parsed = parseJsonSafe(row?.storage_value, []);
    return Array.isArray(parsed) ? parsed : [];
};

const sanitizeJournalPayload = (payload) => {
    if (!isPlainObject(payload)) return {};
    const safe = {};
    for (const [k, v] of Object.entries(payload)) {
        if (k === '__ruleDepth' || k === '__triggeredByRule') continue;
        if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) {
            safe[k] = v;
        }
    }
    return safe;
};

const appendEventJournalEntry = (db, classId, envelope) => {
    const existing = readEventJournal(db, classId);
    if (envelope.id && existing.some((item) => item && item.id === envelope.id)) {
        return existing;
    }
    const payload = isPlainObject(envelope.payload) ? envelope.payload : {};
    const entry = {
        id: envelope.id || `evt_${crypto.randomBytes(8).toString('hex')}`,
        eventName: String(envelope.eventName || ''),
        baseEventName: stripEventVersion(envelope.eventName),
        enrollmentId: payload.enrollmentId ? String(payload.enrollmentId) : null,
        studentName: payload.studentName ? String(payload.studentName) : '',
        status: payload.status !== undefined && payload.status !== null ? String(payload.status) : null,
        payload: sanitizeJournalPayload(payload),
        sourcePluginId: String(envelope.sourcePluginId || 'core'),
        timestamp: Number.isFinite(Number(envelope.timestamp)) ? Number(envelope.timestamp) : Date.now()
    };
    const next = [entry, ...existing].slice(0, MAX_EVENT_JOURNAL);
    upsertPluginStorageValue(db, classId, PLUGIN_ID_RULES, STORAGE_KEY_EVENT_JOURNAL, next);
    return next;
};

const appendRuleExecutionLog = (db, classId, logEntry) => {
    const row = readPluginStorageRow(db, classId, PLUGIN_ID_RULES, STORAGE_KEY_EXECUTION_LOGS);
    const existing = parseJsonSafe(row?.storage_value, []);
    const list = Array.isArray(existing) ? existing : [];
    const next = [logEntry, ...list].slice(0, MAX_EXECUTION_LOGS);
    upsertPluginStorageValue(db, classId, PLUGIN_ID_RULES, STORAGE_KEY_EXECUTION_LOGS, next);
    return next;
};

const readOnceLocks = (db, classId) => {
    const row = readPluginStorageRow(db, classId, PLUGIN_ID_RULES, STORAGE_KEY_ONCE_LOCKS);
    const parsed = parseJsonSafe(row?.storage_value, {});
    return isPlainObject(parsed) ? parsed : {};
};

const saveOnceLocks = (db, classId, locks) => {
    upsertPluginStorageValue(db, classId, PLUGIN_ID_RULES, STORAGE_KEY_ONCE_LOCKS, locks);
};

const computeStreakFromDates = (dateSet, referenceMs) => {
    const refDate = new Date(Number.isFinite(Number(referenceMs)) ? Number(referenceMs) : Date.now());
    const startYear = refDate.getFullYear();
    const startMonth = refDate.getMonth();
    const startDay = refDate.getDate();

    let streak = 0;
    let earliestDateKey = null;

    for (let offset = 0; offset < 400; offset += 1) {
        const d = new Date(startYear, startMonth, startDay - offset, 12, 0, 0, 0);
        const key = formatLocalDateKey(d.getTime());
        if (!dateSet.has(key)) {
            break;
        }
        streak += 1;
        earliestDateKey = key;
    }

    return { streak, streakStartDateKey: earliestDateKey };
};

const matchesConditionMap = (expectedMap, actualPayload) => {
    for (const [k, expected] of Object.entries(expectedMap)) {
        const actual = actualPayload?.[k];
        if (Array.isArray(expected)) {
            if (!expected.includes(actual)) return false;
        } else if (actual !== expected) {
            return false;
        }
    }
    return true;
};

const evaluateRuleConditions = ({
    db,
    classId,
    rule,
    enrollmentId,
    payload,
    timestamp,
    eventJournal,
    onceLocks
}) => {
    const cond = rule.if;
    if (!isPlainObject(cond) || Object.keys(cond).length === 0) {
        return { matched: true, locksToAcquire: [] };
    }

    const locksToAcquire = [];

    if (isPlainObject(cond.match)) {
        if (!matchesConditionMap(cond.match, payload || {})) {
            return { matched: false, locksToAcquire: [] };
        }
    }

    if (typeof cond.hasOfficerRole === 'string' && cond.hasOfficerRole.trim()) {
        if (!enrollmentId) {
            return { matched: false, locksToAcquire: [] };
        }
        const roleHit = db.prepare(`
            SELECT 1
            FROM enrollment_roles er
            INNER JOIN class_roles cr ON cr.id = er.role_id
            WHERE er.enrollment_id = ? AND cr.class_id = ? AND cr.name = ?
            LIMIT 1
        `).get(enrollmentId, classId, cond.hasOfficerRole.trim());
        if (!roleHit) {
            return { matched: false, locksToAcquire: [] };
        }
    }

    if (isPlainObject(cond.countInPeriod)) {
        if (!enrollmentId) {
            return { matched: false, locksToAcquire: [] };
        }
        const cp = cond.countInPeriod;
        const targetPattern = cp.event || rule.when?.event;
        const range = getPeriodRangeMs(cp.period || 'long_term', timestamp);
        const lockKey = `${rule.id}::count::${enrollmentId}::${range.periodKey}`;
        if (cp.once === true && onceLocks[lockKey]) {
            return { matched: false, locksToAcquire: [] };
        }

        let count = 0;
        for (const item of eventJournal) {
            if (!item || item.enrollmentId !== enrollmentId) continue;
            const ts = Number(item.timestamp) || 0;
            if (ts < range.startMs || ts >= range.endMs) continue;
            if (!matchesEventPattern(targetPattern, item.eventName)) continue;
            if (cp.status && item.status !== cp.status && item.payload?.status !== cp.status) continue;
            if (isPlainObject(cp.match) && !matchesConditionMap(cp.match, item.payload || {})) continue;
            count += 1;
        }

        if (count < (Number(cp.gte) || 1)) {
            return { matched: false, locksToAcquire: [] };
        }
        if (cp.once === true) {
            locksToAcquire.push(lockKey);
        }
    }

    if (isPlainObject(cond.streakDays)) {
        if (!enrollmentId) {
            return { matched: false, locksToAcquire: [] };
        }
        const sd = cond.streakDays;
        const targetPattern = sd.event || rule.when?.event;
        const dateSet = new Set();

        for (const item of eventJournal) {
            if (!item || item.enrollmentId !== enrollmentId) continue;
            if (!matchesEventPattern(targetPattern, item.eventName)) continue;
            if (sd.status && item.status !== sd.status && item.payload?.status !== sd.status) continue;
            const ts = Number(item.timestamp);
            if (!Number.isFinite(ts) || ts > timestamp + 60 * 1000) continue;
            dateSet.add(formatLocalDateKey(ts));
        }

        const { streak, streakStartDateKey } = computeStreakFromDates(dateSet, timestamp);
        if (streak < (Number(sd.gte) || 1)) {
            return { matched: false, locksToAcquire: [] };
        }

        if (sd.once === true) {
            const lockKey = `${rule.id}::streak::${enrollmentId}::${streakStartDateKey || formatLocalDateKey(timestamp)}`;
            if (onceLocks[lockKey]) {
                return { matched: false, locksToAcquire: [] };
            }
            locksToAcquire.push(lockKey);
        }
    }

    return { matched: true, locksToAcquire };
};

const interpolateTemplate = (text, studentName) => {
    const safeName = studentName ? String(studentName) : '同学';
    return String(text || '').replace(/\{name\}/g, safeName);
};

const executeRuleActions = ({
    db,
    eventBus,
    sseHub,
    classId,
    rule,
    enrollmentId,
    studentRow,
    payload,
    triggerEventId,
    nowMs,
    testSessionId,
    nextRuleDepth
}) => {
    const executedActions = [];
    const studentName = studentRow?.name || payload?.studentName || '';

    for (let actIdx = 0; actIdx < (rule.then || []).length; actIdx += 1) {
        const act = rule.then[actIdx];
        if (!act || !act.action) continue;

        if (act.action === 'ledger.adjust') {
            if (!enrollmentId || !studentRow) {
                executedActions.push({ action: 'ledger.adjust', status: 'skipped', reason: '缺少目标学生' });
                continue;
            }
            if (!isValidStandardCategory(act.category)) {
                executedActions.push({ action: 'ledger.adjust', status: 'skipped', reason: '非法分类' });
                continue;
            }

            const dZizai = Math.max(-MAX_RULE_DELTA, Math.min(MAX_RULE_DELTA, Number(act.zizai) || 0));
            const dPenalty = Math.max(-MAX_RULE_DELTA, Math.min(MAX_RULE_DELTA, Number(act.penalty) || 0));
            const dBalance = Math.max(-MAX_RULE_DELTA, Math.min(MAX_RULE_DELTA, Number(act.balance) || 0));
            if (dZizai === 0 && dPenalty === 0 && dBalance === 0) {
                executedActions.push({ action: 'ledger.adjust', status: 'skipped', reason: '零分变动' });
                continue;
            }

            const triggerToken = String(triggerEventId || nowMs).slice(0, 48);
            const idempotencyKey = `${classId}:rule:${rule.id}:${triggerToken}:${enrollmentId}:${actIdx}`.slice(0, 180);
            const reasonText = interpolateTemplate(act.reason || rule.name, studentName).slice(0, 120);
            const scene = normalizeStandardScene(act.scene);
            const category = act.category;
            const subCategory = act.subCategory ? String(act.subCategory).slice(0, 40) : null;
            const operatorLabel = `规则引擎-${rule.name}`.slice(0, 60);

            let appliedEntry = null;
            db.transaction(() => {
                const dup = db.prepare('SELECT id FROM point_ledger WHERE idempotency_key = ? LIMIT 1').get(idempotencyKey);
                if (dup) {
                    return;
                }

                const freshRow = db.prepare(`
                    SELECT ce.id, ce.student_account_id, ce.zizai, ce.penalty, ce.balance, ce.profile_json, sa.name
                    FROM class_enrollments ce
                    INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
                    WHERE ce.id = ? AND ce.class_id = ? AND ce.status = 'active'
                    LIMIT 1
                `).get(enrollmentId, classId);
                if (!freshRow) return;

                const { historyStudentId } = getStudentLegacyRef(freshRow);
                const beforeZizai = Number(freshRow.zizai) || 0;
                const beforePenalty = Number(freshRow.penalty) || 0;
                const beforeBalance = Number(freshRow.balance) || 0;
                const nextZizai = beforeZizai + dZizai;
                const nextPenalty = beforePenalty + dPenalty;
                const nextBalance = beforeBalance + dBalance;
                const profile = parseJsonSafe(freshRow.profile_json, {}) || {};
                if (dPenalty > 0) {
                    profile.hasLastPenaltyAt = true;
                    profile.lastPenaltyAt = nowMs;
                }

                db.prepare(`
                    UPDATE class_enrollments
                    SET zizai = ?, penalty = ?, balance = ?, profile_json = ?
                    WHERE id = ?
                `).run(nextZizai, nextPenalty, nextBalance, JSON.stringify(profile), freshRow.id);

                const nextSeq = (Number(
                    db.prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM point_ledger WHERE class_id = ? AND status = 'applied'").get(classId)?.max_seq
                ) || 0) + 1;
                const ledgerId = `pl_${crypto.randomBytes(10).toString('hex')}`;
                const entryType = dPenalty > 0 || dBalance < 0 ? 'penalty' : 'bonus';
                const val = dBalance !== 0 ? dBalance : (dZizai > 0 ? dZizai : -dPenalty);

                const metaJson = buildV1CompatibleMeta({
                    historyId: ledgerId,
                    studentId: historyStudentId,
                    studentName: freshRow.name,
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
                        source: PLUGIN_ID_RULES,
                        extraFields: {
                            ruleId: rule.id,
                            ruleName: rule.name,
                            operatorLabel
                        }
                    }
                });

                db.prepare(`
                    INSERT INTO point_ledger (
                        id, class_id, enrollment_id,
                        delta_zizai, delta_penalty, delta_balance,
                        scene, category, sub_category, reason,
                        status, operator_type, operator_id, operator_label,
                        source_plugin_id, idempotency_key, reverted_by_id,
                        event_ts_ms, seq, meta_json
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'applied', 'plugin_auto', ?, ?, ?, ?, NULL, ?, ?, ?)
                `).run(
                    ledgerId,
                    classId,
                    freshRow.id,
                    dZizai,
                    dPenalty,
                    dBalance,
                    scene,
                    category,
                    subCategory,
                    reasonText,
                    PLUGIN_ID_RULES,
                    operatorLabel,
                    PLUGIN_ID_RULES,
                    idempotencyKey,
                    nowMs,
                    nextSeq,
                    metaJson
                );

                updateDomainFlag(db, classId, 'hasHistory', true);
                updateDomainFlag(db, classId, 'hasStudents', true);
                bumpClassMetaUpdatedAt(db, classId, nowMs);

                appliedEntry = {
                    ledgerId,
                    enrollmentId: freshRow.id,
                    studentName: freshRow.name,
                    entryType,
                    deltaBalance: dBalance,
                    deltaZizai: dZizai,
                    deltaPenalty: dPenalty
                };
            })();

            if (appliedEntry) {
                if (eventBus && typeof eventBus.emit === 'function') {
                    eventBus.emit({
                        classId,
                        eventName: STD_EVENTS.POINTS_CHANGED,
                        sourcePluginId: PLUGIN_ID_RULES,
                        testSessionId,
                        timestamp: nowMs,
                        payload: {
                            enrollmentId: appliedEntry.enrollmentId,
                            studentName: appliedEntry.studentName,
                            operatorLabel,
                            isUndoLog: false,
                            entryType: appliedEntry.entryType,
                            delta: appliedEntry.deltaBalance,
                            deltaZizai: appliedEntry.deltaZizai,
                            deltaPenalty: appliedEntry.deltaPenalty,
                            deltaBalance: appliedEntry.deltaBalance,
                            scene,
                            category,
                            subCategory,
                            reason: reasonText,
                            sourcePluginId: PLUGIN_ID_RULES,
                            __ruleDepth: nextRuleDepth,
                            __triggeredByRule: rule.id
                        }
                    });
                }
                executedActions.push({
                    action: 'ledger.adjust',
                    status: 'applied',
                    ledgerId: appliedEntry.ledgerId,
                    deltaBalance: appliedEntry.deltaBalance,
                    deltaZizai: appliedEntry.deltaZizai,
                    deltaPenalty: appliedEntry.deltaPenalty
                });
            } else {
                executedActions.push({ action: 'ledger.adjust', status: 'deduped' });
            }
            continue;
        }

        if (act.action === 'kiosk.announce') {
            const title = interpolateTemplate(act.title, studentName).slice(0, 120);
            const subtitle = interpolateTemplate(act.subtitle || '', studentName).slice(0, 160);
            if (containsSensitiveKioskWords(title) || containsSensitiveKioskWords(subtitle)) {
                executedActions.push({ action: 'kiosk.announce', status: 'blocked_sensitive' });
                continue;
            }
            const tone = act.tone === 'info' ? 'info' : 'honor';
            if (sseHub && typeof sseHub.broadcastHonorPopup === 'function') {
                sseHub.broadcastHonorPopup(classId, {
                    title,
                    subtitle,
                    studentName,
                    operatorLabel: `规则引擎-${rule.name}`,
                    tone
                }, testSessionId);
            }
            executedActions.push({ action: 'kiosk.announce', status: 'sent', title, tone });
            continue;
        }

        if (act.action === 'event.emit') {
            const emitEvent = typeof act.event === 'string' ? act.event.trim() : '';
            if (!CUSTOM_EVENT_REGEX.test(emitEvent)) {
                executedActions.push({ action: 'event.emit', status: 'skipped', reason: '非法的自定义事件名' });
                continue;
            }
            if (eventBus && typeof eventBus.emit === 'function') {
                eventBus.emit({
                    classId,
                    eventName: emitEvent,
                    sourcePluginId: PLUGIN_ID_RULES,
                    testSessionId,
                    timestamp: nowMs,
                    payload: {
                        ...(isPlainObject(act.payload) ? act.payload : {}),
                        ...(enrollmentId ? { enrollmentId } : {}),
                        ...(studentName ? { studentName } : {}),
                        __ruleDepth: nextRuleDepth,
                        __triggeredByRule: rule.id
                    }
                });
            }
            executedActions.push({ action: 'event.emit', status: 'emitted', event: emitEvent });
            continue;
        }

        if (act.action === 'pet.boost') {
            if (!enrollmentId || !studentRow) {
                executedActions.push({ action: 'pet.boost', status: 'skipped', reason: '缺少目标学生' });
                continue;
            }
            if (!isPluginEnabled(db, classId, PLUGIN_ID_PET)) {
                executedActions.push({ action: 'pet.boost', status: 'skipped', reason: 'official.pet 未启用' });
                continue;
            }

            let boosted = false;
            db.transaction(() => {
                const { storageKey } = getStudentLegacyRef(studentRow);
                const row = readPluginStorageRow(db, classId, PLUGIN_ID_PET, 'state');
                const domain = parseJsonSafe(row?.storage_value, { version: 1, pets: {} }) || { version: 1, pets: {} };
                const petsMap = { ...(isPlainObject(domain.pets) ? domain.pets : {}) };
                const existingPet = isPlainObject(petsMap[storageKey])
                    ? { ...petsMap[storageKey] }
                    : {
                        speciesId: '',
                        nickname: '宠物蛋',
                        initializedAt: nowMs,
                        hatchedAt: 0,
                        manualBoosts: { happiness: 0, health: 0, energy: 0, exp: 0 },
                        careLog: [],
                        accessories: []
                    };
                const prev = isPlainObject(existingPet.manualBoosts) ? existingPet.manualBoosts : {};
                existingPet.manualBoosts = {
                    happiness: (Number(prev.happiness) || 0) + (Number(act.happiness) || 0),
                    health: (Number(prev.health) || 0) + (Number(act.health) || 0),
                    energy: (Number(prev.energy) || 0) + (Number(act.energy) || 0),
                    exp: (Number(prev.exp) || 0) + (Number(act.exp) || 0)
                };
                petsMap[storageKey] = existingPet;
                upsertPluginStorageValue(db, classId, PLUGIN_ID_PET, 'state', {
                    version: Number(domain.version) || 1,
                    pets: petsMap
                });
                bumpClassMetaUpdatedAt(db, classId, nowMs);
                boosted = true;
            })();

            if (boosted && sseHub && typeof sseHub.broadcastStateUpdate === 'function') {
                sseHub.broadcastStateUpdate(classId, 'pet', { enrollmentId }, testSessionId);
            }
            executedActions.push({
                action: 'pet.boost',
                status: boosted ? 'applied' : 'skipped',
                boost: {
                    exp: Number(act.exp) || 0,
                    happiness: Number(act.happiness) || 0,
                    energy: Number(act.energy) || 0,
                    health: Number(act.health) || 0
                }
            });
        }
    }

    return executedActions;
};

/**
 * Export a class's custom registers and rules as a standard cm-rule/v1 package.
 */
const exportClassCmRulePackage = (db, classId) => {
    const classRow = db.prepare('SELECT id, title FROM classes WHERE id = ? LIMIT 1').get(classId);
    const metaRow = readPluginStorageRow(db, classId, PLUGIN_ID_RULES, STORAGE_KEY_PACKAGE_META);
    const savedMeta = parseJsonSafe(metaRow?.storage_value, null);

    const registers = listCustomRegisters(db, classId);
    const rules = listClassRules(db, classId);

    return {
        apiVersion: 'cm-rule/v1',
        name: savedMeta?.name || `${classRow?.title || '本班'}规则包`,
        description: savedMeta?.description || '包含自定义登记项与积分规则配置',
        registers,
        rules
    };
};

/**
 * Validate and transactionally merge-import a cm-rule/v1 package into a class.
 */
const importClassCmRulePackage = (db, classId, cmRulePkg, nowMs = Date.now(), { allowMarketDraft = false } = {}) => {
    const safeNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    if (!isPlainObject(cmRulePkg)) {
        return { ok: false, status: 400, code: 'INVALID_CMRULE_PACKAGE', errors: ['规则包必须是 JSON 对象'], error: '规则包必须是 JSON 对象' };
    }

    if (!allowMarketDraft && typeof cmRulePkg.pluginId === 'string' && cmRulePkg.pluginId.startsWith('rules.')) {
        return {
            ok: false,
            status: 403,
            code: 'RULE_REVIEW_REQUIRED',
            error: '版本化规则包请通过插件市场审核和安装，草稿可在测试模式演练'
        };
    }

    const byteSize = Buffer.byteLength(JSON.stringify(cmRulePkg), 'utf8');
    if (byteSize > MAX_CMRULE_PACKAGE_BYTES) {
        return {
            ok: false,
            status: 400,
            code: 'CMRULE_PACKAGE_TOO_LARGE',
            errors: [`规则包体积（${byteSize} 字节）超过 ${MAX_CMRULE_PACKAGE_BYTES} 字节上限`],
            error: '规则包体积超过 256 KB 上限'
        };
    }

    const errors = [];
    if (cmRulePkg.apiVersion !== 'cm-rule/v1') {
        errors.push('apiVersion 必须为 "cm-rule/v1"');
    }

    const pkgName = typeof cmRulePkg.name === 'string' && cmRulePkg.name.trim()
        ? cmRulePkg.name.trim().slice(0, 60)
        : '';
    if (!pkgName) {
        errors.push('name 必须是非空字符串');
    }
    const pkgDescription = typeof cmRulePkg.description === 'string'
        ? cmRulePkg.description.trim().slice(0, 240)
        : '';

    const rawRegisters = cmRulePkg.registers === undefined ? [] : cmRulePkg.registers;
    const rawRules = cmRulePkg.rules === undefined ? [] : cmRulePkg.rules;

    const regValidation = validateRegisterDefinitions(rawRegisters);
    errors.push(...regValidation.errors);

    const existingRegisters = listCustomRegisters(db, classId);
    const mergedRegistersMap = new Map();
    existingRegisters.forEach((reg) => {
        if (reg && reg.key) mergedRegistersMap.set(reg.key, reg);
    });
    regValidation.definitions.forEach((reg) => {
        mergedRegistersMap.set(reg.key, reg);
    });
    const mergedRegisters = [...mergedRegistersMap.values()];

    const ruleValidation = validateRuleDefinitions(rawRules, mergedRegisters);
    errors.push(...ruleValidation.errors);

    const existingRules = listClassRules(db, classId);
    const mergedRules = existingRules.map((item) => ({ ...item }));
    ruleValidation.rules.forEach((incomingRule) => {
        const matchIdx = mergedRules.findIndex((item) => (
            (incomingRule.id && item.id === incomingRule.id)
            || (incomingRule.name && item.name === incomingRule.name)
        ));
        if (matchIdx >= 0) {
            mergedRules[matchIdx] = incomingRule;
        } else {
            mergedRules.push(incomingRule);
        }
    });

    const mergedRuleValidation = validateRuleDefinitions(mergedRules, mergedRegisters);
    if (!mergedRuleValidation.valid) {
        errors.push(...mergedRuleValidation.errors);
    }

    if (errors.length > 0) {
        const uniqueErrors = [...new Set(errors)];
        return {
            ok: false,
            status: 400,
            code: 'INVALID_CMRULE_PACKAGE',
            errors: uniqueErrors,
            error: uniqueErrors[0]
        };
    }

    db.transaction(() => {
        upsertPluginStorageValue(db, classId, PLUGIN_ID_CUSTOM_REGISTER, 'definitions', mergedRegisters);
        upsertPluginStorageValue(db, classId, PLUGIN_ID_RULES, STORAGE_KEY_RULES, mergedRuleValidation.rules);
        upsertPluginStorageValue(db, classId, PLUGIN_ID_RULES, STORAGE_KEY_PACKAGE_META, {
            name: pkgName,
            description: pkgDescription,
            importedAtMs: safeNow
        });
        bumpClassMetaUpdatedAt(db, classId, safeNow);
    })();

    return {
        ok: true,
        name: pkgName,
        description: pkgDescription,
        registers: mergedRegisters,
        rules: mergedRuleValidation.rules,
        importedRegistersCount: regValidation.definitions.length,
        importedRulesCount: ruleValidation.rules.length,
        warnings: [...new Set([...regValidation.warnings, ...mergedRuleValidation.warnings])]
    };
};

/**
 * Subscribe the rules engine to the global EventBus with class/sandbox isolation and depth circuit breaking.
 */
const attachRulesEngineToEventBus = ({ eventBus, getDbForScope, sseHub = null }) => {
    if (!eventBus || typeof eventBus.subscribe !== 'function') {
        throw new TypeError('attachRulesEngineToEventBus requires an eventBus instance');
    }
    if (typeof getDbForScope !== 'function') {
        throw new TypeError('attachRulesEngineToEventBus requires getDbForScope(scope)');
    }

    return eventBus.subscribe('*', (envelope) => {
        if (!envelope || !envelope.classId || !envelope.eventName) return;

        const classId = String(envelope.classId);
        const testSessionId = envelope.testSessionId ? String(envelope.testSessionId) : null;
        const nowMs = Number.isFinite(Number(envelope.timestamp)) ? Number(envelope.timestamp) : Date.now();
        const payload = isPlainObject(envelope.payload) ? envelope.payload : {};

        let db = null;
        try {
            db = getDbForScope({ classId, testSessionId, envelope });
        } catch (_) {
            return;
        }
        if (!db) return;

        try {
            if (!isPluginEnabled(db, classId, PLUGIN_ID_RULES)) {
                return;
            }

            const currentDepth = Math.max(0, Number(payload.__ruleDepth) || 0);
            if (currentDepth > MAX_RULE_DEPTH) {
                appendRuleExecutionLog(db, classId, {
                    id: `rlog_${crypto.randomBytes(8).toString('hex')}`,
                    ruleId: payload.__triggeredByRule || null,
                    ruleName: '规则递归熔断护栏',
                    triggerType: 'circuit_breaker',
                    eventName: envelope.eventName,
                    enrollmentId: payload.enrollmentId ? String(payload.enrollmentId) : null,
                    studentName: payload.studentName ? String(payload.studentName) : '',
                    status: 'circuit_broken',
                    actions: [],
                    depth: currentDepth,
                    reason: `事件链深度 ${currentDepth} 超过上限 ${MAX_RULE_DEPTH}，已熔断跳过`,
                    timestamp: nowMs
                });
                return;
            }

            appendEventJournalEntry(db, classId, envelope);

            const rules = listClassRules(db, classId);
            const matchingRules = rules.filter((rule) => (
                rule
                && rule.enabled !== false
                && rule.when?.event
                && matchesEventPattern(rule.when.event, envelope.eventName)
            ));
            if (matchingRules.length === 0) return;

            const enrollmentId = payload.enrollmentId ? String(payload.enrollmentId) : null;
            const studentRow = enrollmentId
                ? db.prepare(`
                    SELECT ce.id, ce.student_account_id, ce.zizai, ce.penalty, ce.balance, ce.profile_json, sa.name
                    FROM class_enrollments ce
                    INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
                    WHERE ce.id = ? AND ce.class_id = ? AND ce.status = 'active'
                    LIMIT 1
                `).get(enrollmentId, classId)
                : null;

            for (const rule of matchingRules) {
                try {
                    const eventJournal = readEventJournal(db, classId);
                    const onceLocks = readOnceLocks(db, classId);
                    const evalResult = evaluateRuleConditions({
                        db,
                        classId,
                        rule,
                        enrollmentId,
                        payload,
                        timestamp: nowMs,
                        eventJournal,
                        onceLocks
                    });

                    if (!evalResult.matched) continue;

                    if (evalResult.locksToAcquire.length > 0) {
                        const updatedLocks = { ...onceLocks };
                        evalResult.locksToAcquire.forEach((lk) => {
                            updatedLocks[lk] = nowMs;
                        });
                        saveOnceLocks(db, classId, updatedLocks);
                    }

                    const executedActions = executeRuleActions({
                        db,
                        eventBus,
                        sseHub,
                        classId,
                        rule,
                        enrollmentId,
                        studentRow,
                        payload,
                        triggerEventId: envelope.id,
                        nowMs,
                        testSessionId,
                        nextRuleDepth: currentDepth + 1
                    });

                    appendRuleExecutionLog(db, classId, {
                        id: `rlog_${crypto.randomBytes(8).toString('hex')}`,
                        ruleId: rule.id,
                        ruleName: rule.name,
                        triggerType: 'event',
                        eventName: envelope.eventName,
                        enrollmentId,
                        studentName: studentRow?.name || payload.studentName || '',
                        status: 'executed',
                        actions: executedActions,
                        depth: currentDepth,
                        reason: '',
                        timestamp: nowMs
                    });
                } catch (ruleErr) {
                    appendRuleExecutionLog(db, classId, {
                        id: `rlog_${crypto.randomBytes(8).toString('hex')}`,
                        ruleId: rule.id,
                        ruleName: rule.name,
                        triggerType: 'event',
                        eventName: envelope.eventName,
                        enrollmentId,
                        studentName: studentRow?.name || payload.studentName || '',
                        status: 'error',
                        actions: [],
                        depth: currentDepth,
                        reason: String(ruleErr?.message || ruleErr || '规则执行异常'),
                        timestamp: nowMs
                    });
                }
            }
        } catch (err) {
            console.error('[RulesEngine] event processing error:', err);
        }
    });
};

/**
 * Evaluate and optionally execute all `when.schedule` rules for a class at `nowMs`.
 */
const runScheduledRules = ({
    db,
    eventBus = null,
    sseHub = null,
    classId,
    nowMs = Date.now(),
    dryRun = false,
    testSessionId = null
}) => {
    const safeNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    if (!isPluginEnabled(db, classId, PLUGIN_ID_RULES)) {
        return {
            ok: true,
            dryRun: Boolean(dryRun),
            enabled: false,
            results: []
        };
    }

    const nowDate = new Date(safeNow);
    const dateKey = formatLocalDateKey(safeNow);
    const currentMinutes = nowDate.getHours() * 60 + nowDate.getMinutes();

    const reviewedRules = db.prepare(`
        SELECT COALESCE(project.root_id, cp.plugin_id) AS plugin_id, pp.manifest_json
        FROM class_plugins cp
        JOIN plugin_packages pp ON pp.plugin_id = cp.plugin_id AND pp.version = cp.version
        LEFT JOIN plugin_projects project ON project.plugin_id = cp.plugin_id
        WHERE cp.class_id = ? AND cp.enabled = 1 AND cp.plugin_id LIKE 'rules.%'
        ORDER BY cp.plugin_id
    `).all(classId).flatMap(({ plugin_id, manifest_json }) => {
        const manifest = parseJsonSafe(manifest_json, null);
        if (manifest?.apiVersion !== 'cm-rule/v1' || !Array.isArray(manifest.rules)) return [];
        return manifest.rules.map((rule) => ({ ...rule, id: `${plugin_id}/${rule.id}` }));
    });
    const rules = [...listClassRules(db, classId), ...reviewedRules].filter((rule) => (
        rule && rule.enabled !== false && typeof rule.when?.schedule === 'string' && SCHEDULE_REGEX.test(rule.when.schedule)
    ));

    if (rules.length === 0) {
        return {
            ok: true,
            dryRun: Boolean(dryRun),
            enabled: true,
            dateKey,
            results: []
        };
    }

    const activeStudents = db.prepare(`
        SELECT ce.id, ce.student_account_id, ce.zizai, ce.penalty, ce.balance, ce.profile_json, sa.name
        FROM class_enrollments ce
        INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
        WHERE ce.class_id = ? AND ce.status = 'active'
        ORDER BY ce.rowid ASC
    `).all(classId);

    const results = [];

    for (const rule of rules) {
        const match = SCHEDULE_REGEX.exec(rule.when.schedule);
        const targetMinutes = Number(match[1]) * 60 + Number(match[2]);
        const isDueByClock = currentMinutes >= targetMinutes;
        const scheduleLockKey = `schedule::${rule.id}::${dateKey}`;
        const onceLocks = readOnceLocks(db, classId);
        const alreadyRanToday = Boolean(onceLocks[scheduleLockKey]);

        if (!isDueByClock || alreadyRanToday) {
            results.push({
                ruleId: rule.id,
                ruleName: rule.name,
                schedule: rule.when.schedule,
                due: isDueByClock,
                alreadyRanToday,
                executedCount: 0,
                matchedStudents: []
            });
            continue;
        }

        const eventJournal = readEventJournal(db, classId);
        const hasConditions = isPlainObject(rule.if) && Object.keys(rule.if).length > 0;
        const requiresStudentTarget = hasConditions || (rule.then || []).some((act) => (
            act.action === 'ledger.adjust'
            || act.action === 'pet.boost'
            || (act.action === 'kiosk.announce' && /\{name\}/.test(`${act.title || ''}${act.subtitle || ''}`))
        ));

        const matchedTargets = [];
        if (requiresStudentTarget) {
            for (const studentRow of activeStudents) {
                const payload = {
                    enrollmentId: studentRow.id,
                    studentName: studentRow.name
                };
                const evalResult = evaluateRuleConditions({
                    db,
                    classId,
                    rule,
                    enrollmentId: studentRow.id,
                    payload,
                    timestamp: safeNow,
                    eventJournal,
                    onceLocks
                });
                if (evalResult.matched) {
                    matchedTargets.push({
                        enrollmentId: studentRow.id,
                        name: studentRow.name,
                        studentRow,
                        locksToAcquire: evalResult.locksToAcquire
                    });
                }
            }
        } else {
            matchedTargets.push({
                enrollmentId: null,
                name: '',
                studentRow: null,
                locksToAcquire: []
            });
        }

        if (dryRun) {
            results.push({
                ruleId: rule.id,
                ruleName: rule.name,
                schedule: rule.when.schedule,
                due: true,
                alreadyRanToday: false,
                executedCount: matchedTargets.length,
                matchedStudents: matchedTargets
                    .filter((t) => t.enrollmentId)
                    .map((t) => ({ enrollmentId: t.enrollmentId, name: t.name })),
                plannedActions: rule.then
            });
            continue;
        }

        // Persist daily schedule lock before emitting actions
        const nextLocks = { ...readOnceLocks(db, classId), [scheduleLockKey]: safeNow };
        matchedTargets.forEach((t) => {
            t.locksToAcquire.forEach((lk) => {
                nextLocks[lk] = safeNow;
            });
        });
        saveOnceLocks(db, classId, nextLocks);

        const executedSummaries = [];
        for (const target of matchedTargets) {
            const triggerEventId = `sched_${dateKey}_${rule.id}`;
            const actions = executeRuleActions({
                db,
                eventBus,
                sseHub,
                classId,
                rule,
                enrollmentId: target.enrollmentId,
                studentRow: target.studentRow,
                payload: target.enrollmentId ? { enrollmentId: target.enrollmentId, studentName: target.name } : {},
                triggerEventId,
                nowMs: safeNow,
                testSessionId,
                nextRuleDepth: 1
            });
            executedSummaries.push({
                enrollmentId: target.enrollmentId,
                studentName: target.name,
                actions
            });
            appendRuleExecutionLog(db, classId, {
                id: `rlog_${crypto.randomBytes(8).toString('hex')}`,
                ruleId: rule.id,
                ruleName: rule.name,
                triggerType: 'schedule',
                eventName: `schedule:${rule.when.schedule}`,
                enrollmentId: target.enrollmentId,
                studentName: target.name,
                status: 'executed',
                actions,
                depth: 0,
                reason: '',
                timestamp: safeNow
            });
        }

        results.push({
            ruleId: rule.id,
            ruleName: rule.name,
            schedule: rule.when.schedule,
            due: true,
            alreadyRanToday: false,
            executedCount: executedSummaries.length,
            matchedStudents: matchedTargets
                .filter((t) => t.enrollmentId)
                .map((t) => ({ enrollmentId: t.enrollmentId, name: t.name })),
            executions: executedSummaries
        });
    }

    return {
        ok: true,
        dryRun: Boolean(dryRun),
        enabled: true,
        dateKey,
        results
    };
};

module.exports = {
    PLUGIN_ID_RULES,
    MAX_RULE_DEPTH,
    MAX_RULE_DELTA,
    MAX_CMRULE_PACKAGE_BYTES,
    SCHEDULE_REGEX,
    CUSTOM_EVENT_REGEX,
    validateRuleDefinitions,
    listClassRules,
    saveClassRules,
    listRuleExecutionLogs,
    exportClassCmRulePackage,
    importClassCmRulePackage,
    attachRulesEngineToEventBus,
    runScheduledRules
};
