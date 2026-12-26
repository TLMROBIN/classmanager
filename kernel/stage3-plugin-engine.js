const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const { types } = require('node:util');
const {
    STANDARD_POINT_CATEGORIES,
    STANDARD_POINT_SCENES,
    isValidStandardCategory,
    normalizeCustomSubCategories
} = require('./taxonomy');
const { getDeploymentSettings } = require('./auth-adapter');
const { STD_EVENTS } = require('./event-bus');
const { readPluginStorageRow } = require('./v2-store');
const { bumpClassMetaUpdatedAt } = require('./ledger-service');
const { validateRegisterDefinitions } = require('./stage3-custom-register');
const { validateRuleDefinitions } = require('./stage3-rules-engine');

const KERNEL_VERSION = '2.0.0';
const MAX_RULE_PACKAGE_BYTES = 256 * 1024;
const MAX_PLUGIN_PACKAGE_BYTES = 512 * 1024;
const MAX_POINT_ABS_DELTA = 50;
const VM_DRY_RUN_TIMEOUT_MS = 50;

const ALLOWED_PLUGIN_PERMISSIONS = Object.freeze([
    'roster:read',
    'roster:write-group',
    'ledger:read',
    'ledger:write',
    'storage:readwrite',
    'events:emit',
    'events:subscribe',
    'kiosk:public-action',
    'student:action',
    'student:officer-action',
    'exam:read'
]);

const ALLOWED_PERMISSION_SET = new Set(ALLOWED_PLUGIN_PERMISSIONS);
const STANDARD_SCENE_SET = new Set(STANDARD_POINT_SCENES);
const STANDARD_EVENT_SET = new Set(Object.values(STD_EVENTS));

const PLUGIN_ID_REGEX = /^custom\.[a-z0-9-]{2,48}$/;
const REGISTER_KEY_REGEX = /^[a-z0-9_-]{1,40}$/;
const CUSTOM_EVENT_REGEX = /^custom\.[a-z0-9-]+\.[a-z0-9_-]+$/;
const STD_EVENT_REGEX = /^std\.[a-z0-9-]+(?:\.[a-z0-9_-]+)*(?:@\d+)?$/;
const SEMVER_EXACT_REGEX = /^v?(\d+)\.(\d+)\.(\d+)$/;
const SEMVER_PARTIAL_REGEX = /^v?(\d+)(?:\.(\d+)(?:\.(\d+))?)?$/;

const FORBIDDEN_IDENTIFIER_REGEX = /\b(eval|Function|AsyncFunction|GeneratorFunction|fetch|XMLHttpRequest|WebSocket|window|document|localStorage|sessionStorage|process|require|import|importScripts|globalThis|global|child_process|Reflect|Proxy|WebAssembly|constructor|__proto__|prototype)\b/;
const FORBIDDEN_DATE_NOW_REGEX = /\bDate\s*\.\s*now\b/;
const FORBIDDEN_DATE_NOW_BRACKET_REGEX = /\bDate\s*\[\s*['"`]now['"`]\s*\]/;
const FORBIDDEN_NEW_DATE_REGEX = /\bnew\s+Date\s*\(\s*\)/;
const FORBIDDEN_NEW_DATE_PAREN_REGEX = /\bnew\s*\(\s*Date\s*\)\s*\(\s*\)/;
const EXTERNAL_URL_REGEX = /https?:\/\//i;
const JSX_TAG_REGEX = /<[A-Za-z][A-Za-z0-9]*[\s/>]/;

const EXAM_SENSITIVE_TEXT_REGEX = /(?:考试|期中|期末|月考|单科|各科|全科)?成绩|总分|平均分|均分|单科分|考分|成绩单|及格率|优秀率|及格线|分数段|分数线|年级排名|班级排名|成绩排名|排名|排位|名次|排第|第\s*\d+\s*名|末位|倒数/i;
const EXAM_SENSITIVE_KEY_REGEX = /^(?:exam|exams|examArchives|examScores|scores|score|grades|grade|scoreBand|scoreDistribution|classRank|gradeRank|totalScore|avgScore|averageScore|subjectScores|examRank|rankList|ranking|rankings)$/i;

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const parseJsonSafe = (raw, fallback = null) => {
    if (typeof raw !== 'string' || !raw) return fallback;
    try {
        return JSON.parse(raw);
    } catch (_) {
        return fallback;
    }
};

const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ==================== Semver 兼容解析 ====================

const parseSemver = (raw, { allowPartial = false } = {}) => {
    const str = typeof raw === 'string' ? raw.trim() : '';
    if (!str) return null;
    const match = str.match(allowPartial ? SEMVER_PARTIAL_REGEX : SEMVER_EXACT_REGEX);
    if (!match) return null;
    const major = Number(match[1]);
    const minor = match[2] !== undefined ? Number(match[2]) : 0;
    const patch = match[3] !== undefined ? Number(match[3]) : 0;
    if (![major, minor, patch].every(Number.isInteger)) return null;
    return {
        major,
        minor,
        patch,
        partsCount: match[3] !== undefined ? 3 : (match[2] !== undefined ? 2 : 1)
    };
};

const isValidSemver = (version) => Boolean(parseSemver(version, { allowPartial: false }));

const compareSemver = (a, b) => {
    if (a.major !== b.major) return a.major - b.major;
    if (a.minor !== b.minor) return a.minor - b.minor;
    return a.patch - b.patch;
};

const evalSingleComparator = (target, op, bound) => {
    const cmp = compareSemver(target, bound);
    if (op === '=') return cmp === 0;
    if (op === '>=') return cmp >= 0;
    if (op === '<=') return cmp <= 0;
    if (op === '>') return cmp > 0;
    if (op === '<') return cmp < 0;
    return false;
};

const expandCaretRange = (ver) => {
    const lower = { major: ver.major, minor: ver.minor, patch: ver.patch };
    let upper;
    if (ver.partsCount === 1 || ver.major > 0) {
        upper = { major: ver.major + 1, minor: 0, patch: 0 };
    } else if (ver.partsCount === 2 || ver.minor > 0) {
        upper = { major: 0, minor: ver.minor + 1, patch: 0 };
    } else {
        upper = { major: 0, minor: 0, patch: ver.patch + 1 };
    }
    return [
        { op: '>=', ver: lower },
        { op: '<', ver: upper }
    ];
};

const expandTildeRange = (ver) => {
    const lower = { major: ver.major, minor: ver.minor, patch: ver.patch };
    const upper = ver.partsCount === 1
        ? { major: ver.major + 1, minor: 0, patch: 0 }
        : { major: ver.major, minor: ver.minor + 1, patch: 0 };
    return [
        { op: '>=', ver: lower },
        { op: '<', ver: upper }
    ];
};

/**
 * Check whether a kernel compatibility range satisfies the running kernel version.
 * Fails closed (returns false) for malformed or unrecognized ranges.
 */
const isKernelCompatSatisfied = (compatRange, kernelVersion = KERNEL_VERSION) => {
    const target = parseSemver(kernelVersion, { allowPartial: false });
    if (!target) return false;

    const raw = typeof compatRange === 'string' ? compatRange.trim() : '';
    if (!raw) return false;

    if (raw === 'cm-plugin/v1') {
        return target.major === 2;
    }

    // Normalize optional spaces between operator and version (e.g. ">= 2.0" -> ">=2.0")
    const normalized = raw.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1');
    const tokens = normalized.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return false;

    const comparators = [];
    for (const token of tokens) {
        if (token.startsWith('^')) {
            const ver = parseSemver(token.slice(1), { allowPartial: true });
            if (!ver) return false;
            comparators.push(...expandCaretRange(ver));
            continue;
        }
        if (token.startsWith('~')) {
            const ver = parseSemver(token.slice(1), { allowPartial: true });
            if (!ver) return false;
            comparators.push(...expandTildeRange(ver));
            continue;
        }

        const opMatch = token.match(/^(>=|<=|>|<|=)?(.+)$/);
        if (!opMatch) return false;
        const op = opMatch[1] || '=';
        const verStr = opMatch[2];
        const ver = parseSemver(verStr, { allowPartial: op !== '=' });
        if (!ver) return false;
        comparators.push({ op, ver });
    }

    return comparators.every((c) => evalSingleComparator(target, c.op, c.ver));
};

// ==================== 静态代码扫描辅助 ====================

const REGEX_BEFORE_KEYWORDS = new Set([
    'return', 'throw', 'case', 'delete', 'void', 'typeof', 'in',
    'instanceof', 'new', 'of', 'await', 'yield', 'else', 'do'
]);

const REGEX_BEFORE_SINGLE_CHARS = new Set([
    '(', '[', '{', ',', ';', ':', '?', '=', '!', '&', '|', '^', '~', '+', '-', '*', '/', '%', '<', '>'
]);

const lexJsCode = (code, { stripStrings = false, stripRegexes = false } = {}) => {
    const src = String(code || '');
    let out = '';
    let i = 0;
    const len = src.length;
    const templateBraceStack = [];
    let expectRegex = true;

    const readRegexLiteral = () => {
        const start = i;
        i += 1; // skip opening '/'
        let inClass = false;
        while (i < len) {
            const c = src[i];
            if (c === '\n' || c === '\r') {
                break;
            }
            if (c === '\\' && i + 1 < len && src[i + 1] !== '\n' && src[i + 1] !== '\r') {
                i += 2;
                continue;
            }
            if (c === '[' && !inClass) {
                inClass = true;
                i += 1;
                continue;
            }
            if (c === ']' && inClass) {
                inClass = false;
                i += 1;
                continue;
            }
            if (c === '/' && !inClass) {
                i += 1;
                while (i < len && /[a-zA-Z]/.test(src[i])) {
                    i += 1;
                }
                break;
            }
            i += 1;
        }
        if (stripRegexes) {
            out += ' ';
        } else {
            out += src.slice(start, i);
        }
        expectRegex = false;
    };

    const readQuoted = (quote) => {
        out += quote;
        i += 1;
        while (i < len) {
            const c = src[i];
            if (c === '\\' && i + 1 < len) {
                out += stripStrings ? '  ' : (c + src[i + 1]);
                i += 2;
                continue;
            }
            if (c === quote) {
                out += quote;
                i += 1;
                expectRegex = false;
                return;
            }
            out += stripStrings ? (c === '\n' ? '\n' : ' ') : c;
            i += 1;
        }
        expectRegex = false;
    };

    const continueTemplate = () => {
        while (i < len) {
            const c = src[i];
            if (c === '\\' && i + 1 < len) {
                out += stripStrings ? '  ' : (c + src[i + 1]);
                i += 2;
                continue;
            }
            if (c === '$' && src[i + 1] === '{') {
                out += '${';
                i += 2;
                templateBraceStack.push(1);
                expectRegex = true;
                return;
            }
            if (c === '`') {
                out += '`';
                i += 1;
                expectRegex = false;
                return;
            }
            out += stripStrings ? (c === '\n' ? '\n' : ' ') : c;
            i += 1;
        }
        expectRegex = false;
    };

    while (i < len) {
        const ch = src[i];
        const next = src[i + 1];

        if (ch === '/' && next === '/') {
            out += '  ';
            i += 2;
            while (i < len && src[i] !== '\n') {
                out += ' ';
                i += 1;
            }
            continue;
        }

        if (ch === '/' && next === '*') {
            out += '  ';
            i += 2;
            while (i < len && !(src[i] === '*' && src[i + 1] === '/')) {
                out += src[i] === '\n' ? '\n' : ' ';
                i += 1;
            }
            if (i < len) {
                out += '  ';
                i += 2;
            }
            continue;
        }

        if (ch === '/' && expectRegex) {
            readRegexLiteral();
            continue;
        }

        if (ch === "'" || ch === '"') {
            readQuoted(ch);
            continue;
        }

        if (ch === '`') {
            out += '`';
            i += 1;
            continueTemplate();
            continue;
        }

        if (templateBraceStack.length > 0) {
            if (ch === '{') {
                templateBraceStack[templateBraceStack.length - 1] += 1;
            } else if (ch === '}') {
                templateBraceStack[templateBraceStack.length - 1] -= 1;
                if (templateBraceStack[templateBraceStack.length - 1] === 0) {
                    templateBraceStack.pop();
                    out += '}';
                    i += 1;
                    continueTemplate();
                    continue;
                }
            }
        }

        if (/[A-Za-z_$]/.test(ch)) {
            const start = i;
            i += 1;
            while (i < len && /[A-Za-z0-9_$]/.test(src[i])) {
                i += 1;
            }
            const word = src.slice(start, i);
            out += word;
            expectRegex = REGEX_BEFORE_KEYWORDS.has(word);
            continue;
        }

        if (/[0-9]/.test(ch)) {
            const start = i;
            i += 1;
            while (i < len && /[0-9A-Za-z_.]/.test(src[i])) {
                i += 1;
            }
            out += src.slice(start, i);
            expectRegex = false;
            continue;
        }

        if (/\s/.test(ch)) {
            out += ch;
            i += 1;
            continue;
        }

        if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
            out += ch + next;
            i += 2;
            expectRegex = false;
            continue;
        }

        if (REGEX_BEFORE_SINGLE_CHARS.has(ch)) {
            expectRegex = true;
        } else if (ch === ')' || ch === ']' || ch === '}') {
            expectRegex = false;
        }

        out += ch;
        i += 1;
    }

    return out;
};

const stripJsCommentsOnly = (code) => lexJsCode(code, { stripStrings: false, stripRegexes: false });

const stripJsCommentsAndStringLiterals = (code) => lexJsCode(code, { stripStrings: true, stripRegexes: true });

const scanCodeSecurity = (code, label, errors, { checkJsx = false } = {}) => {
    const raw = typeof code === 'string' ? code : '';
    if (EXTERNAL_URL_REGEX.test(raw)) {
        errors.push(`${label} 包含外网 URL（http:// 或 https://），插件源码严禁外链`);
    }

    const noComments = stripJsCommentsOnly(raw);
    if (checkJsx && JSX_TAG_REGEX.test(noComments)) {
        errors.push(`${label} 严禁使用 JSX 尖括号标签，请改用 api.h(type, props, ...children)`);
    }
    if (FORBIDDEN_DATE_NOW_BRACKET_REGEX.test(noComments)) {
        errors.push(`${label} 严禁调用 Date['now']()，请统一使用 ctx.now()`);
    }
    if (FORBIDDEN_NEW_DATE_PAREN_REGEX.test(noComments)) {
        errors.push(`${label} 严禁无参调用 new (Date)()，请使用 new Date(ctx.now())`);
    }

    const stripped = stripJsCommentsAndStringLiterals(raw);
    const idMatch = stripped.match(FORBIDDEN_IDENTIFIER_REGEX);
    if (idMatch) {
        errors.push(`${label} 包含禁用标识符或受限 API: ${idMatch[1]}`);
    }
    if (FORBIDDEN_DATE_NOW_REGEX.test(stripped)) {
        errors.push(`${label} 严禁调用 Date.now()，请统一使用 ctx.now()`);
    }
    if (FORBIDDEN_NEW_DATE_REGEX.test(stripped)) {
        errors.push(`${label} 严禁无参调用 new Date()，请使用 new Date(ctx.now())`);
    }
};

const hasSlotDefinitionInUiCode = (uiCode, slotName) => {
    const clean = stripJsCommentsOnly(uiCode);
    const escaped = escapeRegex(slotName);
    const dotPattern = new RegExp(`\\bslots\\s*\\.\\s*${escaped}\\b`);
    const bracketPattern = new RegExp(`\\bslots\\s*\\[\\s*['"]${escaped}['"]\\s*\\]`);
    const objPropPattern = new RegExp(`slots\\s*[:=]\\s*\\{[\\s\\S]*\\b${escaped}\\b\\s*(?::|\\(|,|\\})`);
    return dotPattern.test(clean) || bracketPattern.test(clean) || objPropPattern.test(clean);
};

// ==================== 敏感词与事件校验 ====================

const isValidEventName = (eventName) => {
    const str = typeof eventName === 'string' ? eventName.trim() : '';
    if (!str) return false;
    return STD_EVENT_REGEX.test(str) || CUSTOM_EVENT_REGEX.test(str);
};

const stripEventVersion = (eventName) => String(eventName || '').trim().replace(/@\d+$/, '');

const containsExamSensitiveText = (value) => {
    if (typeof value !== 'string') return false;
    return EXAM_SENSITIVE_TEXT_REGEX.test(value);
};

const findExamSensitiveDataInValue = (value, visited = new Set(), pathStr = '') => {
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
        if (EXAM_SENSITIVE_KEY_REGEX.test(key)) {
            return `包含成绩/排名敏感字段: ${pathStr ? `${pathStr}.` : ''}${key}`;
        }
        const hit = findExamSensitiveDataInValue(val, visited, pathStr ? `${pathStr}.${key}` : key);
        if (hit) return hit;
    }
    return null;
};

// ==================== L2 规则包校验器 ====================

const validatePointBounds = (spec, prefix, errors) => {
    if (!isPlainObject(spec)) {
        errors.push(`${prefix} 必须是对象`);
        return;
    }
    if (!isValidStandardCategory(spec.category)) {
        errors.push(`${prefix}.category 必须是标准分类（${STANDARD_POINT_CATEGORIES.join(' / ')}），当前为: ${spec.category || '(空)'}`);
    }
    if (spec.scene !== undefined && spec.scene !== null && spec.scene !== '') {
        if (!STANDARD_SCENE_SET.has(String(spec.scene).trim())) {
            errors.push(`${prefix}.scene 必须是标准场景（${STANDARD_POINT_SCENES.join(' / ')}），当前为: ${spec.scene}`);
        }
    }
    for (const field of ['zizai', 'penalty', 'balance', 'delta']) {
        if (spec[field] === undefined || spec[field] === null) continue;
        const num = Number(spec[field]);
        if (!Number.isFinite(num) || num < -MAX_POINT_ABS_DELTA || num > MAX_POINT_ABS_DELTA) {
            errors.push(`${prefix}.${field} 分值必须在 [${-MAX_POINT_ABS_DELTA}, ${MAX_POINT_ABS_DELTA}] 范围内`);
        }
    }
};

const detectRuleCycles = (rules, errors) => {
    const graph = new Map();
    const addEdge = (from, to, ruleName) => {
        const f = stripEventVersion(from);
        const t = stripEventVersion(to);
        if (!f || !t) return;
        if (!graph.has(f)) graph.set(f, []);
        graph.get(f).push({ to: t, ruleName });
    };

    for (let i = 0; i < rules.length; i += 1) {
        const rule = rules[i];
        if (!isPlainObject(rule) || !isPlainObject(rule.when)) continue;
        const whenEvent = typeof rule.when.event === 'string' ? rule.when.event.trim() : '';
        if (!whenEvent) continue;
        const ruleName = rule.name || `rules[${i}]`;
        const actions = Array.isArray(rule.then) ? rule.then : [];
        const hasOnceGuard = Boolean(rule.if?.countInPeriod?.once || rule.if?.streakDays?.once);

        for (const action of actions) {
            if (!isPlainObject(action)) continue;
            if (action.action === 'event.emit' && typeof action.event === 'string') {
                const targetEvent = action.event.trim();
                if (stripEventVersion(whenEvent) === stripEventVersion(targetEvent)) {
                    errors.push(`规则 "${ruleName}" 存在自循环：触发事件与 event.emit 目标事件同为 ${targetEvent}`);
                } else {
                    addEdge(whenEvent, targetEvent, ruleName);
                }
            } else if (action.action === 'ledger.adjust') {
                if (stripEventVersion(whenEvent) === stripEventVersion(STD_EVENTS.POINTS_CHANGED) && !hasOnceGuard) {
                    errors.push(`规则 "${ruleName}" 监听 std.points.changed 并执行 ledger.adjust 且未启用 once: true，可能引发死循环`);
                } else if (!hasOnceGuard) {
                    addEdge(whenEvent, STD_EVENTS.POINTS_CHANGED, ruleName);
                }
            }
        }
    }

    const visiting = new Set();
    const visited = new Set();
    const dfs = (node, trail) => {
        visiting.add(node);
        const edges = graph.get(node) || [];
        for (const edge of edges) {
            if (visiting.has(edge.to)) {
                errors.push(`规则间存在事件循环链（涉及规则 "${edge.ruleName}"）：${[...trail, edge.to].join(' -> ')}`);
                continue;
            }
            if (!visited.has(edge.to)) {
                dfs(edge.to, [...trail, edge.to]);
            }
        }
        visiting.delete(node);
        visited.add(node);
    };

    for (const start of graph.keys()) {
        if (!visited.has(start)) {
            dfs(start, [start]);
        }
    }
};

const validateRulePackage = (pkg, _context = {}) => {
    const errors = [];
    const warnings = [];

    if (!isPlainObject(pkg)) {
        return { valid: false, kind: 'rule', errors: ['规则包必须是 JSON 对象'], warnings };
    }

    let serializedBytes = 0;
    try {
        serializedBytes = Buffer.byteLength(JSON.stringify(pkg), 'utf8');
    } catch (_) {
        return { valid: false, kind: 'rule', errors: ['规则包无法序列化为 JSON'], warnings };
    }
    if (serializedBytes > MAX_RULE_PACKAGE_BYTES) {
        errors.push(`规则包体积超过上限 (${serializedBytes} > ${MAX_RULE_PACKAGE_BYTES} 字节)`);
    }

    if (pkg.apiVersion !== 'cm-rule/v1') {
        errors.push(`apiVersion 必须为 cm-rule/v1，当前为: ${pkg.apiVersion || '(空)'}`);
    }

    const pkgName = typeof pkg.name === 'string' ? pkg.name.trim() : '';
    if (!pkgName || pkgName.length > 100) {
        errors.push('规则包 name 不能为空且不超过 100 字符');
    }

    const registers = pkg.registers === undefined ? [] : pkg.registers;
    const rules = pkg.rules === undefined ? [] : pkg.rules;

    if (!Array.isArray(registers)) {
        errors.push('registers 必须是数组');
    }
    if (!Array.isArray(rules)) {
        errors.push('rules 必须是数组');
    }
    if (Array.isArray(registers) && Array.isArray(rules) && registers.length === 0 && rules.length === 0) {
        errors.push('registers 与 rules 不能同时为空');
    }

    let regDefs = [];
    if (Array.isArray(registers) && registers.length > 0) {
        const regRes = validateRegisterDefinitions(registers);
        errors.push(...regRes.errors);
        warnings.push(...regRes.warnings);
        regDefs = regRes.definitions;
        registers.forEach((reg, idx) => {
            if (isPlainObject(reg) && isPlainObject(reg.kioskCard)) {
                if (reg.kioskCard.subtitle && containsExamSensitiveText(String(reg.kioskCard.subtitle))) {
                    errors.push(`registers[${idx}].kioskCard.subtitle 严禁包含成绩/排名/分数段敏感词`);
                }
            }
        });
    }

    if (Array.isArray(rules) && rules.length > 0) {
        const ruleRes = validateRuleDefinitions(rules, regDefs);
        errors.push(...ruleRes.errors);
        warnings.push(...ruleRes.warnings);
        rules.forEach((rule, idx) => {
            const ev = typeof rule?.when?.event === 'string' ? rule.when.event.trim() : '';
            if (ev.startsWith('std.') && !STANDARD_EVENT_SET.has(ev) && !STANDARD_EVENT_SET.has(`${stripEventVersion(ev)}@1`)) {
                warnings.push(`rules[${idx}].when.event "${ev}" 不在已知标准事件列表中`);
            }
        });
    }

    const uniqueErrors = [...new Set(errors)];
    const uniqueWarnings = [...new Set(warnings)];

    return {
        valid: uniqueErrors.length === 0,
        kind: 'rule',
        errors: uniqueErrors,
        warnings: uniqueWarnings
    };
};

// ==================== L3 插件包校验器与 VM 干跑器 ====================

const VM_DRY_RUN_BOOTSTRAP_SCRIPT = `
var __cmBuildStubCtx;
(function() {
    var __boot = JSON.parse(__cmBootstrapJson);
    var __nowMs = __boot.nowMs;
    var __perms = {};
    for (var i = 0; i < __boot.perms.length; i += 1) {
        __perms[__boot.perms[i]] = true;
    }
    var __pad2 = function(n) { return n < 10 ? '0' + n : String(n); };
    __cmBuildStubCtx = function(terminalType) {
        var isKiosk = terminalType === 'kiosk';
        var isTeacher = terminalType === 'teacher';
        var ctx = {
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
            config: JSON.parse(__boot.configJson),
            deployment: {
                mode: 'personal',
                kernelVersion: __boot.kernelVersion
            },
            classSettings: {
                terminalMode: 'hybrid',
                publicPenaltyFeed: true,
                pointLabels: { zizai: '自在分', penalty: '扣分', balance: '余额' },
                categories: __boot.categories.slice()
            },
            viewer: {
                terminalType: terminalType,
                actorType: isTeacher ? 'teacher' : 'kiosk_anonymous',
                clientType: isTeacher ? 'teacher' : 'kiosk',
                isPublicView: isKiosk,
                enrollmentId: null,
                roleNames: [],
                hasOfficerPermission: function() { return false; }
            },
            kiosk: {
                announce: function() { return { ok: true }; }
            }
        };

        if (__perms['roster:read'] || __perms['roster:write-group']) {
            ctx.roster = {
                list: function() { return []; },
                getById: function() { return null; }
            };
            if (__perms['roster:write-group']) {
                ctx.roster.updateGroups = function() { return { ok: true }; };
            }
        }

        if (__perms['ledger:read'] || __perms['ledger:write']) {
            ctx.ledger = {
                listPublic: function() { return []; }
            };
            if (isTeacher && __perms['ledger:read']) {
                ctx.ledger.list = function() { return []; };
            }
            if (__perms['ledger:write']) {
                ctx.ledger.adjust = function() { return { ok: true }; };
            }
        }

        if (__perms['storage:readwrite']) {
            var __mem = Object.create(null);
            ctx.storage = {
                get: function(k) { var sk = String(k); return Object.prototype.hasOwnProperty.call(__mem, sk) ? __mem[sk] : null; },
                set: function(k, v) { __mem[String(k)] = v; },
                delete: function(k) { delete __mem[String(k)]; },
                listKeys: function(prefix) {
                    var p = String(prefix || '');
                    var keys = Object.keys(__mem);
                    var out = [];
                    for (var j = 0; j < keys.length; j += 1) {
                        if (keys[j].indexOf(p) === 0) out.push(keys[j]);
                    }
                    return out;
                }
            };
        }

        if (__perms['events:emit']) {
            ctx.events = {
                emit: function() { return { ok: true }; }
            };
        }

        // 物理终端边界：kiosk 模式下绝对不挂载 ctx.exam！
        if (!isKiosk && __perms['exam:read']) {
            ctx.exam = {
                list: function() { return []; },
                getOwn: function() { return null; }
            };
        }

        return ctx;
    };
})();
`;

const isVmDryRunTimeout = (err) => types.isNativeError(err)
    && Object.getOwnPropertyDescriptor(err, 'code')?.value === 'ERR_SCRIPT_EXECUTION_TIMEOUT';

const runServerCodeVmDryRun = (pkg, kernelVersion, errors, warnings) => {
    const serverCode = typeof pkg.serverCode === 'string' ? pkg.serverCode : '';
    if (!serverCode.trim()) return false;
    let timedOut = false;

    const sandbox = Object.create(null);
    const exportsObj = Object.create(null);
    const moduleObj = Object.create(null);
    moduleObj.exports = exportsObj;
    sandbox.exports = exportsObj;
    sandbox.module = moduleObj;

    const config = {};
    if (Array.isArray(pkg.configSchema)) {
        for (const field of pkg.configSchema) {
            if (isPlainObject(field) && typeof field.key === 'string' && field.default !== undefined) {
                config[field.key] = field.default;
            }
        }
    }

    try {
        vm.createContext(sandbox, {
            codeGeneration: { strings: false, wasm: false }
        });

        const loadScript = new vm.Script(serverCode, {
            filename: `${pkg.pluginId || 'plugin'}.server.js`
        });
        loadScript.runInContext(sandbox, { timeout: VM_DRY_RUN_TIMEOUT_MS });
    } catch (err) {
        let msg = '沙盒执行失败';
        try { msg = typeof err?.message === 'string' ? err.message : String(err); } catch (_) {}
        errors.push(`serverCode 沙盒加载干跑失败: ${msg}`);
        return isVmDryRunTimeout(err);
    }

    const exported = sandbox.module.exports !== exportsObj ? sandbox.module.exports : sandbox.exports;
    if (!exported || (typeof exported !== 'object' && typeof exported !== 'function')) {
        errors.push('serverCode 必须通过 exports 或 module.exports 导出对象');
        return false;
    }

    if (typeof exported.getViewData === 'function') {
        const fixedNowMs = 1735689600000;
        sandbox.__cmTargetGetViewData = exported.getViewData;
        sandbox.__cmBootstrapJson = JSON.stringify({
            nowMs: fixedNowMs,
            configJson: JSON.stringify(config),
            kernelVersion,
            perms: Array.isArray(pkg.permissions) ? pkg.permissions : [],
            categories: [...STANDARD_POINT_CATEGORIES]
        });

        try {
            vm.runInContext(VM_DRY_RUN_BOOTSTRAP_SCRIPT, sandbox, { timeout: VM_DRY_RUN_TIMEOUT_MS });
        } catch (err) {
            let msg = '初始化干跑上下文失败';
            try { msg = typeof err?.message === 'string' ? err.message : String(err); } catch (_) {}
            errors.push(`serverCode 沙盒干跑初始化失败: ${msg}`);
            return isVmDryRunTimeout(err);
        }

        for (const terminalType of ['kiosk', 'teacher']) {
            sandbox.__cmTerminalType = terminalType;
            sandbox.__cmDryRunStatus = '';
            sandbox.__cmDryRunJson = '';
            sandbox.__cmDryRunErr = '';

            try {
                // 在 vm 50ms 超时边界内同步执行并完成 JSON.stringify，防止恶意 getter/toJSON 死循环拖垮宿主机
                vm.runInContext(`
                    (function() {
                        try {
                            var __res = __cmTargetGetViewData(__cmBuildStubCtx(__cmTerminalType));
                            if (__res && typeof __res.then === 'function') {
                                __cmDryRunStatus = 'async_error';
                                return;
                            }
                            if (__res === undefined) {
                                __cmDryRunStatus = 'ok_undefined';
                                __cmDryRunJson = '';
                                return;
                            }
                            __cmDryRunJson = JSON.stringify(__res);
                            if (typeof __cmDryRunJson !== 'string') {
                                __cmDryRunStatus = 'ok_undefined';
                                __cmDryRunJson = '';
                                return;
                            }
                            __cmDryRunStatus = 'ok';
                        } catch (e) {
                            __cmDryRunStatus = 'threw';
                            try {
                                __cmDryRunErr = e && typeof e.message === 'string' ? e.message : String(e);
                            } catch (_) {
                                __cmDryRunErr = '未知异常';
                            }
                        }
                    })();
                `, sandbox, { timeout: VM_DRY_RUN_TIMEOUT_MS });
            } catch (err) {
                let msg = '执行超时或异常';
                try { msg = typeof err?.message === 'string' ? err.message : String(err); } catch (_) {}
                errors.push(`serverCode getViewData(${terminalType}) 沙盒干跑超时或异常: ${msg}`);
                timedOut ||= isVmDryRunTimeout(err);
                continue;
            }

            if (sandbox.__cmDryRunStatus === 'async_error') {
                errors.push(`serverCode getViewData(${terminalType}) 必须为同步函数，不得返回 Promise`);
                continue;
            }
            if (sandbox.__cmDryRunStatus === 'threw') {
                errors.push(`serverCode getViewData(${terminalType}) 沙盒干跑报错: ${sandbox.__cmDryRunErr}`);
                continue;
            }
            if (sandbox.__cmDryRunStatus !== 'ok') {
                continue;
            }

            let parsedResult = null;
            try {
                parsedResult = JSON.parse(sandbox.__cmDryRunJson);
            } catch (err) {
                errors.push(`serverCode getViewData(${terminalType}) 返回值无法 JSON 序列化: ${err?.message || String(err)}`);
                continue;
            }

            if (terminalType === 'kiosk') {
                const sensitiveHit = findExamSensitiveDataInValue(parsedResult);
                if (sensitiveHit) {
                    errors.push(`serverCode getViewData(kiosk) 违规向大屏输出成绩/排名信息: ${sensitiveHit}`);
                }
            }
        }
    } else {
        warnings.push('serverCode 未导出 getViewData(ctx)，如插件无视图数据需求可忽略');
    }
    return timedOut;
};

const validatePluginPackage = (pkg, context = {}) => {
    const errors = [];
    const warnings = [];
    const kernelVersion = context.kernelVersion || KERNEL_VERSION;

    if (!isPlainObject(pkg)) {
        return { valid: false, kind: 'plugin', errors: ['插件包必须是 JSON 对象'], warnings };
    }

    let serializedBytes = 0;
    try {
        serializedBytes = Buffer.byteLength(JSON.stringify(pkg), 'utf8');
    } catch (_) {
        return { valid: false, kind: 'plugin', errors: ['插件包无法序列化为 JSON'], warnings };
    }
    if (serializedBytes > MAX_PLUGIN_PACKAGE_BYTES) {
        errors.push(`插件包体积超过上限 (${serializedBytes} > ${MAX_PLUGIN_PACKAGE_BYTES} 字节)`);
    }

    if (pkg.apiVersion !== 'cm-plugin/v1') {
        errors.push(`apiVersion 必须为 cm-plugin/v1，当前为: ${pkg.apiVersion || '(空)'}`);
    }

    const pluginId = typeof pkg.pluginId === 'string' ? pkg.pluginId.trim() : '';
    if (!PLUGIN_ID_REGEX.test(pluginId)) {
        errors.push(`pluginId 必须匹配 ^custom\\.[a-z0-9-]{2,48}$，当前为: ${pluginId || '(空)'}`);
    }

    if (typeof pkg.name !== 'string' || !pkg.name.trim()) {
        errors.push('插件 name 不能为空');
    }

    if (!isValidSemver(pkg.version)) {
        errors.push(`插件 version 必须符合 semver（如 1.0.0），当前为: ${pkg.version || '(空)'}`);
    }

    if (typeof pkg.kernelCompat !== 'string' || !pkg.kernelCompat.trim()) {
        errors.push('插件必须声明 kernelCompat 兼容版本范围');
    } else if (!isKernelCompatSatisfied(pkg.kernelCompat, kernelVersion)) {
        errors.push(`插件 kernelCompat (${pkg.kernelCompat}) 与当前底座版本 ${kernelVersion} 不兼容`);
    }

    const permissions = Array.isArray(pkg.permissions) ? pkg.permissions : null;
    if (!permissions) {
        errors.push('permissions 必须是数组');
    } else {
        for (const perm of permissions) {
            if (!ALLOWED_PERMISSION_SET.has(perm)) {
                errors.push(`存在未授权的权限声明: ${perm}`);
            }
        }
    }

    if (pkg.emits !== undefined && !Array.isArray(pkg.emits)) {
        errors.push('emits 必须是数组');
    } else if (Array.isArray(pkg.emits)) {
        pkg.emits.forEach((item, idx) => {
            const evName = typeof item === 'string' ? item : item?.event;
            if (!isValidEventName(evName)) {
                errors.push(`emits[${idx}] 事件名不合法: ${evName || '(空)'}`);
            }
        });
    }

    if (pkg.subscribes !== undefined && !Array.isArray(pkg.subscribes)) {
        errors.push('subscribes 必须是数组');
    } else if (Array.isArray(pkg.subscribes)) {
        pkg.subscribes.forEach((item, idx) => {
            const evName = typeof item === 'string' ? item : item?.event;
            if (!isValidEventName(evName)) {
                errors.push(`subscribes[${idx}] 事件名不合法: ${evName || '(空)'}`);
            }
        });
    }

    const slots = pkg.slots === undefined ? {} : pkg.slots;
    if (!isPlainObject(slots)) {
        errors.push('slots 必须是对象');
    }

    if (typeof pkg.serverCode !== 'string') {
        errors.push('serverCode 必须是字符串');
    } else {
        scanCodeSecurity(pkg.serverCode, 'serverCode', errors, { checkJsx: false });
        try {
            new vm.Script(pkg.serverCode, { filename: `${pluginId || 'plugin'}.server.js` });
        } catch (err) {
            errors.push(`serverCode 语法错误: ${err?.message || String(err)}`);
        }
    }

    if (typeof pkg.uiCode !== 'string') {
        errors.push('uiCode 必须是字符串');
    } else {
        scanCodeSecurity(pkg.uiCode, 'uiCode', errors, { checkJsx: true });
        if (pkg.uiCode.trim()) {
            try {
                vm.compileFunction(pkg.uiCode, ['exports', 'module', 'api'], {
                    filename: `${pluginId || 'plugin'}.ui.js`
                });
            } catch (err) {
                errors.push(`uiCode 语法错误: ${err?.message || String(err)}`);
            }
        }
    }

    if (isPlainObject(slots) && typeof pkg.uiCode === 'string') {
        const declaredSlots = Object.entries(slots)
            .filter(([, cfg]) => cfg != null && cfg !== false)
            .map(([slotName]) => slotName);
        if (declaredSlots.length > 0 && !pkg.uiCode.trim()) {
            errors.push('声明了 manifest.slots，但 uiCode 为空');
        } else {
            for (const slotName of declaredSlots) {
                if (!hasSlotDefinitionInUiCode(pkg.uiCode, slotName)) {
                    errors.push(`manifest.slots 声明了槽位 "${slotName}"，但 uiCode 中未找到 slots.${slotName} 定义`);
                }
            }
        }

        if (isPlainObject(slots.kioskSlide) && slots.kioskSlide.title && containsExamSensitiveText(String(slots.kioskSlide.title))) {
            errors.push('slots.kioskSlide.title 严禁包含成绩/排名/分数段敏感词');
        }
        if (isPlainObject(slots.kioskActionModal) && slots.kioskActionModal.buttonLabel && containsExamSensitiveText(String(slots.kioskActionModal.buttonLabel))) {
            errors.push('slots.kioskActionModal.buttonLabel 严禁包含成绩/排名/分数段敏感词');
        }
    }

    // 声明 exam:read 时检查是否同时声明了大屏槽位并输出成绩
    if (permissions?.includes('exam:read') && isPlainObject(slots) && (slots.kioskSlide || slots.kioskActionModal)) {
        warnings.push('插件同时声明了 exam:read 与一体机大屏槽位，请确保一体机仅展示非成绩正向荣誉');
        const uiNoComments = stripJsCommentsOnly(pkg.uiCode || '');
        if (EXAM_SENSITIVE_TEXT_REGEX.test(uiNoComments) || /\b(?:examScores|scoreBand|gradeRank|classRank|totalScore|avgScore)\b/.test(uiNoComments)) {
            errors.push('声明 exam:read 且包含一体机槽位（kioskSlide / kioskActionModal）时，uiCode 严禁向大屏输出成绩/分数段/排名');
        }
        const serverNoComments = stripJsCommentsOnly(pkg.serverCode || '');
        if (/kiosk\s*\.\s*announce/.test(serverNoComments) && EXAM_SENSITIVE_TEXT_REGEX.test(serverNoComments)) {
            errors.push('声明 exam:read 时，serverCode 严禁通过 kiosk.announce 向大屏播报成绩敏感内容');
        }
    }

    // 仅当静态语法与安全扫描通过后再执行 vm 50ms 干跑（避免执行含恶意标识符的代码）
    if (errors.length === 0 && typeof pkg.serverCode === 'string' && pkg.serverCode.trim()) {
        const dryRunErrors = [];
        const dryRunWarnings = [];
        // The VM watchdog measures elapsed time. Retry once in a fresh sandbox
        // so a brief host scheduling pause does not reject a valid package.
        if (runServerCodeVmDryRun(pkg, kernelVersion, dryRunErrors, dryRunWarnings)) {
            runServerCodeVmDryRun(pkg, kernelVersion, errors, warnings);
        } else {
            errors.push(...dryRunErrors);
            warnings.push(...dryRunWarnings);
        }
    }

    return {
        valid: errors.length === 0,
        kind: 'plugin',
        errors,
        warnings
    };
};

const validateAnyCustomizationPackage = (pkg, context = {}) => {
    if (!isPlainObject(pkg)) {
        return {
            valid: false,
            kind: 'unknown',
            errors: ['配置内容必须是合法的 JSON 对象'],
            warnings: []
        };
    }
    if (pkg.apiVersion === 'cm-rule/v1') {
        return validateRulePackage(pkg, context);
    }
    if (pkg.apiVersion === 'cm-plugin/v1') {
        return validatePluginPackage(pkg, context);
    }
    return {
        valid: false,
        kind: 'unknown',
        errors: [`不支持的 apiVersion: ${pkg.apiVersion || '(空)'}，仅支持 cm-rule/v1 或 cm-plugin/v1`],
        warnings: []
    };
};

// ==================== 插件兼容检查与启停 ====================

const checkClassPluginsCompatibility = (db, classId, kernelVersion = KERNEL_VERSION) => {
    const rows = db.prepare(`
        SELECT
            cp.class_id,
            cp.plugin_id,
            cp.version,
            cp.enabled,
            cp.disabled_reason,
            pp.source,
            pp.kernel_compat,
            pp.manifest_json
        FROM class_plugins cp
        LEFT JOIN plugin_packages pp
            ON pp.plugin_id = cp.plugin_id AND pp.version = cp.version
        WHERE cp.class_id = ?
        ORDER BY cp.rowid ASC
    `).all(classId);

    const disableStmt = db.prepare(`
        UPDATE class_plugins
        SET enabled = 0, disabled_reason = 'incompatible_kernel'
        WHERE class_id = ? AND plugin_id = ?
    `);
    const clearCompatReasonStmt = db.prepare(`
        UPDATE class_plugins
        SET disabled_reason = NULL
        WHERE class_id = ? AND plugin_id = ? AND disabled_reason = 'incompatible_kernel'
    `);

    let disabled = 0;
    const items = [];

    for (const row of rows) {
        const manifest = parseJsonSafe(row.manifest_json, {}) || {};
        const compatRange = row.kernel_compat || manifest.kernelCompat || '';
        const compatible = Boolean(compatRange) && isKernelCompatSatisfied(compatRange, kernelVersion);

        let nextEnabled = Boolean(row.enabled);
        let nextReason = row.disabled_reason || null;

        if (!compatible) {
            if (nextEnabled || nextReason !== 'incompatible_kernel') {
                disableStmt.run(classId, row.plugin_id);
            }
            nextEnabled = false;
            nextReason = 'incompatible_kernel';
            disabled += 1;
        } else if (nextReason === 'incompatible_kernel') {
            clearCompatReasonStmt.run(classId, row.plugin_id);
            nextReason = null;
        }

        items.push({
            pluginId: row.plugin_id,
            name: manifest.name || row.plugin_id,
            version: row.version,
            source: row.source || 'local',
            kernelCompat: compatRange || null,
            compatible,
            enabled: nextEnabled,
            disabledReason: nextReason
        });
    }

    return {
        classId,
        kernelVersion,
        checked: rows.length,
        disabled,
        items
    };
};

const checkAllClassesPluginsCompatibility = (db, kernelVersion = KERNEL_VERSION) => {
    const classRows = db.prepare('SELECT id FROM classes ORDER BY created_at ASC, id ASC').all();
    let totalChecked = 0;
    let totalDisabled = 0;
    const results = [];

    for (const cls of classRows) {
        const summary = checkClassPluginsCompatibility(db, cls.id, kernelVersion);
        totalChecked += summary.checked;
        totalDisabled += summary.disabled;
        results.push(summary);
    }

    return {
        kernelVersion,
        classCount: classRows.length,
        checked: totalChecked,
        disabled: totalDisabled,
        results
    };
};

const listClassPlugins = (db, classId, kernelVersion = KERNEL_VERSION) => {
    checkClassPluginsCompatibility(db, classId, kernelVersion);

    const rows = db.prepare(`
        SELECT
            cp.class_id,
            cp.plugin_id,
            cp.version,
            cp.enabled,
            cp.disabled_reason,
            cp.config_json,
            cp.installed_at,
            pp.source,
            pp.visibility,
            pp.author_name,
            pp.maintainer_name,
            pp.maintenance_status,
            pp.kernel_compat,
            pp.manifest_json
        FROM class_plugins cp
        LEFT JOIN plugin_packages pp
            ON pp.plugin_id = cp.plugin_id AND pp.version = cp.version
        WHERE cp.class_id = ?
        ORDER BY CASE WHEN cp.plugin_id LIKE 'official.%' THEN 0 ELSE 1 END, cp.rowid ASC
    `).all(classId);

    return rows.map((row) => {
        const manifest = parseJsonSafe(row.manifest_json, {}) || {};
        const compatRange = row.kernel_compat || manifest.kernelCompat || '';
        const compatible = Boolean(compatRange) && isKernelCompatSatisfied(compatRange, kernelVersion);
        return {
            pluginId: row.plugin_id,
            name: manifest.name || row.plugin_id,
            description: manifest.description || '',
            version: row.version,
            category: manifest.category || 'custom',
            source: row.source || 'local',
            visibility: row.visibility || 'private',
            authorName: row.author_name || '',
            maintainerName: row.maintainer_name || '',
            maintenanceStatus: row.maintenance_status || 'active',
            kernelCompat: compatRange || null,
            compatible,
            enabled: Boolean(row.enabled) && compatible,
            disabledReason: row.disabled_reason || null,
            permissions: Array.isArray(manifest.permissions) ? manifest.permissions : [],
            emits: Array.isArray(manifest.emits) ? manifest.emits : [],
            subscribes: Array.isArray(manifest.subscribes) ? manifest.subscribes : [],
            slots: isPlainObject(manifest.slots) ? manifest.slots : {},
            configSchema: Array.isArray(manifest.configSchema) ? manifest.configSchema : [],
            config: parseJsonSafe(row.config_json, {}) || {},
            installedAt: row.installed_at || null
        };
    });
};

const toggleClassPlugin = (db, classId, pluginId, enabled, nowMs = Date.now(), kernelVersion = KERNEL_VERSION) => {
    if (enabled) {
        const conflict = require('./plugin-policy').activationConflict(db, classId, String(pluginId).trim());
        if (conflict) return conflict;
    }
    const cleanPluginId = String(pluginId || '').trim();
    const row = db.prepare(`
        SELECT
            cp.plugin_id,
            cp.version,
            cp.enabled,
            cp.disabled_reason,
            pp.kernel_compat,
            pp.manifest_json
        FROM class_plugins cp
        LEFT JOIN plugin_packages pp
            ON pp.plugin_id = cp.plugin_id AND pp.version = cp.version
        WHERE cp.class_id = ? AND cp.plugin_id = ?
        LIMIT 1
    `).get(classId, cleanPluginId);

    if (!row) {
        return { ok: false, status: 404, code: 'PLUGIN_NOT_FOUND', error: '当前班级未安装该插件' };
    }

    const manifest = parseJsonSafe(row.manifest_json, {}) || {};
    const compatRange = row.kernel_compat || manifest.kernelCompat || '';
    const compatible = Boolean(compatRange) && isKernelCompatSatisfied(compatRange, kernelVersion);
    const nextEnabled = Boolean(enabled);
    if (nextEnabled && require('./qiwu-packages').isId(cleanPluginId)) {
        const pkg = db.prepare('SELECT * FROM plugin_packages WHERE plugin_id=? AND version=?').get(cleanPluginId,row.version);
        const owner = db.prepare('SELECT owner_teacher_id FROM classes WHERE id=?').get(classId);
        const result = require('./stage4-market').validateMarketInstallableRow({
            db,classId,row:pkg,teacherId:owner?.owner_teacher_id,
            deploymentMode:require('./auth-adapter').getDeploymentSettings(db).mode
        });
        if (!result.ok) return result;
    }

    if (nextEnabled && !compatible) {
        db.prepare(`
            UPDATE class_plugins
            SET enabled = 0, disabled_reason = 'incompatible_kernel'
            WHERE class_id = ? AND plugin_id = ?
        `).run(classId, cleanPluginId);
        return {
            ok: false,
            status: 409,
            code: 'INCOMPATIBLE_KERNEL',
            error: `插件版本兼容要求（${compatRange || '未知'}）与当前底座 ${kernelVersion} 不兼容，无法启用`
        };
    }

    db.transaction(() => {
        if (!nextEnabled) {
            db.prepare('UPDATE plugin_update_state SET due=NULL,target=NULL WHERE class_id=? AND plugin_id=? AND due IS NOT NULL').run(classId,cleanPluginId);
        }
        db.prepare(`
            UPDATE class_plugins
            SET enabled = ?, disabled_reason = ?
            WHERE class_id = ? AND plugin_id = ?
        `).run(nextEnabled ? 1 : 0, null, classId, cleanPluginId);

        if (cleanPluginId === 'official.battle' || cleanPluginId === 'official.pet') {
            const cls = db.prepare('SELECT config_json FROM classes WHERE id = ?').get(classId);
            const config = parseJsonSafe(cls?.config_json, {}) || {};
            const sys = isPlainObject(config.systemConfig) ? { ...config.systemConfig } : {};
            const features = isPlainObject(sys.enabledFeatures) ? { ...sys.enabledFeatures } : {};
            features[cleanPluginId === 'official.battle' ? 'battle' : 'pet'] = nextEnabled;
            sys.enabledFeatures = features;
            config.systemConfig = sys;
            db.prepare('UPDATE classes SET config_json = ? WHERE id = ?').run(JSON.stringify(config), classId);
        }

        bumpClassMetaUpdatedAt(db, classId, nowMs);
    })();

    const updated = listClassPlugins(db, classId, kernelVersion).find((p) => p.pluginId === cleanPluginId);
    return {
        ok: true,
        plugin: updated
    };
};

// ==================== 动态 AI 上下文与引导包 ====================

const sanitizeOrganizationDict = (rawList) => {
    if (!Array.isArray(rawList)) return [];
    return rawList
        .map((item) => {
            if (typeof item === 'string') {
                const name = item.trim();
                return name ? { id: name, name } : null;
            }
            if (!isPlainObject(item)) return null;
            const id = item.id != null ? String(item.id).trim() : String(item.name || '').trim();
            const name = item.name != null ? String(item.name).trim() : id;
            if (!id && !name) return null;
            return { id: id || name, name: name || id };
        })
        .filter(Boolean);
};

const STD_EVENT_DESCRIPTIONS = Object.freeze({
    [STD_EVENTS.POINTS_CHANGED]: '学生积分变动时由统一账本自动发出',
    [STD_EVENTS.ATTENDANCE_RECORDED]: '学生完成考勤打卡或考勤记录写入时发出',
    [STD_EVENTS.GROUP_UPDATED]: '学生分组调整时发出',
    [STD_EVENTS.TASK_COMPLETED]: '悬赏任务完成时发出'
});

const buildClassDevContext = (db, classId, kernelVersion = KERNEL_VERSION) => {
    const deployment = getDeploymentSettings(db);
    const cls = db.prepare(`
        SELECT id, terminal_mode, config_json
        FROM classes
        WHERE id = ?
        LIMIT 1
    `).get(classId);

    const config = parseJsonSafe(cls?.config_json, {}) || {};
    const sys = isPlainObject(config.systemConfig) ? config.systemConfig : {};

    const officerRoleRows = db.prepare(`
        SELECT id, name, approval_required
        FROM class_roles
        WHERE class_id = ?
        ORDER BY rowid ASC
    `).all(classId);

    const officerRoles = officerRoleRows.map((r) => ({
        id: r.id,
        name: r.name,
        approvalRequired: Boolean(r.approval_required)
    }));

    const plugins = listClassPlugins(db, classId, kernelVersion);
    const eventMap = new Map();

    for (const eventName of Object.values(STD_EVENTS)) {
        eventMap.set(eventName, {
            event: eventName,
            source: 'core',
            description: STD_EVENT_DESCRIPTIONS[eventName] || ''
        });
    }

    for (const plugin of plugins) {
        if (!plugin.enabled) continue;
        for (const item of plugin.emits) {
            const evName = typeof item === 'string' ? item : item?.event;
            const cleanEv = typeof evName === 'string' ? evName.trim() : '';
            if (!cleanEv) continue;
            if (!eventMap.has(cleanEv)) {
                eventMap.set(cleanEv, {
                    event: cleanEv,
                    source: plugin.pluginId,
                    description: typeof item === 'object' ? (item.description || '') : ''
                });
            }
        }
    }

    const customRegRow = readPluginStorageRow(db, classId, 'official.custom-register', 'definitions');
    const customDefs = parseJsonSafe(customRegRow?.storage_value, []);
    if (Array.isArray(customDefs)) {
        for (const def of customDefs) {
            if (!isPlainObject(def) || def.enabled === false) continue;
            const emitsEv = typeof def.emits === 'string' ? def.emits.trim() : '';
            if (!emitsEv) continue;
            if (!eventMap.has(emitsEv)) {
                eventMap.set(emitsEv, {
                    event: emitsEv,
                    source: 'official.custom-register',
                    description: def.label ? `自定义登记项「${def.label}」触发` : '自定义登记事件'
                });
            }
        }
    }

    return {
        deploymentMode: deployment.mode,
        kernelVersion,
        apiVersion: 'cm-plugin/v1',
        ruleApiVersion: 'cm-rule/v1',
        terminalMode: cls?.terminal_mode || 'hybrid',
        publicPenaltyFeed: sys.publicPenaltyFeed !== false,
        groups: sanitizeOrganizationDict(sys.organization?.groups),
        dorms: sanitizeOrganizationDict(sys.organization?.dorms),
        officerRoles,
        standardCategories: [...STANDARD_POINT_CATEGORIES],
        standardScenes: [...STANDARD_POINT_SCENES],
        customSubCategories: normalizeCustomSubCategories(sys.customSubCategories),
        installedPlugins: plugins
            .filter((p) => p.enabled)
            .map((p) => ({
                pluginId: p.pluginId,
                name: p.name,
                version: p.version
            })),
        availableEvents: [...eventMap.values()]
    };
};

const buildDynamicAiGuideMarkdown = (db, classId, kernelVersion = KERNEL_VERSION) => {
    const guidePath = path.resolve(__dirname, '..', 'docs', 'plugin-agent-guide.md');
    let baseGuide = '';
    try {
        baseGuide = fs.readFileSync(guidePath, 'utf8');
    } catch (_) {
        baseGuide = '# ClassManager 插件开发规范与 AI Agent 引导手册\n';
    }

    const devContext = buildClassDevContext(db, classId, kernelVersion);
    const contextSection = [
        '',
        '---',
        '',
        '## 第八部分：本班当前环境上下文',
        '',
        '> 以下内容由当前 ClassManager 底座根据本班实时配置动态生成（已严格脱敏，不含学生姓名、学号、成绩、密码与悄悄话）。',
        '',
        `- **部署模式**：\`${devContext.deploymentMode}\``,
        `- **底座版本 / 协议**：\`${devContext.kernelVersion}\`（插件协议 \`${devContext.apiVersion}\` / 规则协议 \`${devContext.ruleApiVersion}\`）`,
        `- **本班终端模式（terminalMode）**：\`${devContext.terminalMode}\``,
        `- **扣分记录公开展示（publicPenaltyFeed）**：\`${devContext.publicPenaltyFeed}\``,
        `- **标准积分分类**：${devContext.standardCategories.join('、')}`,
        `- **已配置班委角色**：${devContext.officerRoles.length > 0 ? devContext.officerRoles.map((r) => `${r.name}${r.approvalRequired ? '（先审后效）' : ''}`).join('、') : '暂无'}`,
        '',
        '```json',
        JSON.stringify(devContext, null, 2),
        '```',
        ''
    ].join('\n');

    return `${baseGuide.trimEnd()}\n${contextSection}`;
};

// ==================== 沙盒草稿箱管理 ====================

const formatDraftRow = (row) => ({
    id: row.id,
    classId: row.class_id,
    kind: row.kind,
    name: row.name,
    packageId: row.package_id,
    version: row.version,
    payload: parseJsonSafe(row.payload_json, null),
    validation: parseJsonSafe(row.validation_json, {}) || {},
    source: row.source,
    createdByLabel: row.created_by_label,
    status: row.status,
    createdAtMs: Number(row.created_at_ms) || 0,
    promotedAtMs: row.promoted_at_ms != null ? Number(row.promoted_at_ms) : null
});

const slugifyRuleId = (rawName) => {
    const ascii = String(rawName || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 32);
    const hash = crypto.createHash('sha1').update(String(rawName || '')).digest('hex').slice(0, 6);
    return `rule.${ascii || 'custom'}-${hash}`;
};

const listPluginSandboxDrafts = (db, classId) => {
    const rows = db.prepare(`
        SELECT *
        FROM plugin_sandbox_drafts
        WHERE class_id = ?
        ORDER BY created_at_ms DESC, rowid DESC
    `).all(classId);
    return rows.map(formatDraftRow);
};

const savePluginSandboxDraft = (db, {
    classId,
    pkg,
    validation,
    source = 'manual_paste',
    createdByLabel = '',
    nowMs = Date.now()
}) => {
    if (!validation || validation.valid !== true) {
        return {
            ok: false,
            status: 400,
            code: 'VALIDATION_FAILED',
            error: '准入校验未通过，无法保存到沙盒草稿箱',
            errors: Array.isArray(validation?.errors) ? validation.errors : ['校验失败']
        };
    }

    const kind = validation.kind === 'plugin' ? 'plugin' : 'rule';
    const name = String(pkg?.name || '').trim() || (kind === 'plugin' ? pkg.pluginId : '未命名规则');
    const packageId = kind === 'plugin'
        ? String(pkg.pluginId || '').trim()
        : slugifyRuleId(pkg.packageId || pkg.id || name);
    const version = String(pkg?.version || '1.0.0').trim() || '1.0.0';
    const cleanSource = source === 'agent_push' ? 'agent_push' : 'manual_paste';
    const cleanLabel = String(createdByLabel || '').trim().slice(0, 80);
    const draftId = `drf_${crypto.randomBytes(8).toString('hex')}`;

    db.prepare(`
        INSERT INTO plugin_sandbox_drafts (
            id, class_id, kind, name, package_id, version,
            payload_json, validation_json, source, created_by_label,
            status, created_at_ms, promoted_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, NULL)
    `).run(
        draftId,
        classId,
        kind,
        name,
        packageId,
        version,
        JSON.stringify(pkg),
        JSON.stringify(validation),
        cleanSource,
        cleanLabel,
        Number(nowMs) || Date.now()
    );

    const inserted = db.prepare('SELECT * FROM plugin_sandbox_drafts WHERE id = ?').get(draftId);
    return {
        ok: true,
        draft: formatDraftRow(inserted)
    };
};

const discardPluginSandboxDraft = (db, classId, draftId) => {
    const row = db.prepare(`
        SELECT id, status
        FROM plugin_sandbox_drafts
        WHERE id = ? AND class_id = ?
        LIMIT 1
    `).get(String(draftId || ''), classId);

    if (!row) {
        return { ok: false, status: 404, code: 'DRAFT_NOT_FOUND', error: '未找到指定沙盒草稿' };
    }
    if (row.status === 'promoted') {
        return { ok: false, status: 409, code: 'DRAFT_ALREADY_PROMOTED', error: '已转正的草稿不可丢弃' };
    }

    db.prepare(`
        UPDATE plugin_sandbox_drafts
        SET status = 'discarded'
        WHERE id = ? AND class_id = ?
    `).run(row.id, classId);

    return { ok: true, draftId: row.id };
};

const buildDefaultPluginConfig = (configSchema) => {
    const config = {};
    if (!Array.isArray(configSchema)) return config;
    for (const item of configSchema) {
        if (isPlainObject(item) && typeof item.key === 'string' && item.default !== undefined) {
            config[item.key] = item.default;
        }
    }
    return config;
};

const promotePluginSandboxDraft = (db, {
    classId,
    draftId,
    nowMs = Date.now(),
    importCmRuleFn = null,
    ownerTeacherId = null,
    ownerUsername = '',
    kernelVersion = KERNEL_VERSION
}) => {
    const row = db.prepare(`
        SELECT *
        FROM plugin_sandbox_drafts
        WHERE id = ? AND class_id = ?
        LIMIT 1
    `).get(String(draftId || ''), classId);

    if (!row) {
        return { ok: false, status: 404, code: 'DRAFT_NOT_FOUND', error: '未找到指定沙盒草稿' };
    }
    if (row.status !== 'draft') {
        return { ok: false, status: 409, code: 'DRAFT_NOT_ACTIVE', error: '该草稿已被处理，无法重复转正' };
    }

    const pkg = parseJsonSafe(row.payload_json, null);
    if (!pkg) {
        return { ok: false, status: 400, code: 'DRAFT_PAYLOAD_INVALID', error: '草稿载荷 JSON 已损坏' };
    }

    const ts = Number(nowMs) || Date.now();

    if (row.kind === 'rule') {
        const validation = validateRulePackage(pkg, { kernelVersion });
        if (!validation.valid) {
            return {
                ok: false,
                status: 400,
                code: 'VALIDATION_FAILED',
                error: validation.errors.join('；'),
                errors: validation.errors
            };
        }
        if (typeof importCmRuleFn !== 'function') {
            return { ok: false, status: 500, code: 'IMPORT_FN_MISSING', error: '缺少规则导入处理器' };
        }

        const importResult = db.transaction(() => {
            const res = importCmRuleFn(db, classId, pkg, ts);
            if (res && res.ok === false) {
                return res;
            }
            db.prepare(`
                UPDATE plugin_sandbox_drafts
                SET status = 'promoted', promoted_at_ms = ?
                WHERE id = ? AND class_id = ?
            `).run(ts, row.id, classId);
            bumpClassMetaUpdatedAt(db, classId, ts);
            return { ok: true, result: res };
        })();

        if (importResult && importResult.ok === false) {
            return importResult;
        }

        const updated = db.prepare('SELECT * FROM plugin_sandbox_drafts WHERE id = ?').get(row.id);
        return {
            ok: true,
            kind: 'rule',
            draft: formatDraftRow(updated),
            importResult: importResult.result
        };
    }

    if (row.kind === 'plugin') {
        const validation = validatePluginPackage(pkg, { kernelVersion });
        if (!validation.valid) {
            return {
                ok: false,
                status: 400,
                code: 'VALIDATION_FAILED',
                error: validation.errors.join('；'),
                errors: validation.errors
            };
        }

        const manifest = { ...pkg };
        delete manifest.serverCode;
        delete manifest.uiCode;

        const defaultConfig = buildDefaultPluginConfig(pkg.configSchema);
        if (db.prepare('SELECT 1 FROM plugin_packages WHERE plugin_id=? UNION SELECT 1 FROM plugin_projects WHERE plugin_id=?').get(pkg.pluginId, pkg.pluginId)) {
            return { ok:false, status:409, code:'PLUGIN_ID_EXISTS', error:'已有插件请从更新中心提交新版本' };
        }
        const maintainerName = String(pkg.maintainer?.name || ownerUsername || '').trim();
        const authorName = String(ownerUsername || pkg.maintainer?.name || '').trim();

        db.transaction(() => {
            db.prepare(`
                INSERT INTO plugin_packages (
                    plugin_id, version, source, visibility, featured,
                    author_teacher_id, author_name, maintainer_name,
                    maintenance_status, kernel_compat, signature,
                    manifest_json, server_code, ui_code
                ) VALUES (?, ?, 'local', 'private', 0, ?, ?, ?, 'active', ?, NULL, ?, ?, ?)
                ON CONFLICT(plugin_id, version) DO UPDATE SET
                    kernel_compat = excluded.kernel_compat,
                    maintainer_name = excluded.maintainer_name,
                    manifest_json = excluded.manifest_json,
                    server_code = excluded.server_code,
                    ui_code = excluded.ui_code
            `).run(
                pkg.pluginId,
                pkg.version,
                ownerTeacherId != null ? Number(ownerTeacherId) : null,
                authorName,
                maintainerName,
                pkg.kernelCompat,
                JSON.stringify(manifest),
                pkg.serverCode,
                pkg.uiCode
            );

            const existingInstalled = db.prepare(`
                SELECT config_json
                FROM class_plugins
                WHERE class_id = ? AND plugin_id = ?
                LIMIT 1
            `).get(classId, pkg.pluginId);
            const existingCfg = parseJsonSafe(existingInstalled?.config_json, {}) || {};
            const mergedCfg = { ...defaultConfig, ...(isPlainObject(existingCfg) ? existingCfg : {}) };

            db.prepare(`
                INSERT INTO class_plugins (class_id, plugin_id, version, enabled, disabled_reason, config_json)
                VALUES (?, ?, ?, 1, NULL, ?)
                ON CONFLICT(class_id, plugin_id) DO UPDATE SET
                    version = excluded.version,
                    enabled = 1,
                    disabled_reason = NULL,
                    config_json = excluded.config_json
            `).run(classId, pkg.pluginId, pkg.version, JSON.stringify(mergedCfg));

            db.prepare(`
                UPDATE plugin_sandbox_drafts
                SET status = 'promoted', promoted_at_ms = ?
                WHERE id = ? AND class_id = ?
            `).run(ts, row.id, classId);

            bumpClassMetaUpdatedAt(db, classId, ts);
        })();

        const updated = db.prepare('SELECT * FROM plugin_sandbox_drafts WHERE id = ?').get(row.id);
        const plugin = listClassPlugins(db, classId, kernelVersion).find((p) => p.pluginId === pkg.pluginId);
        return {
            ok: true,
            kind: 'plugin',
            draft: formatDraftRow(updated),
            plugin
        };
    }

    return { ok: false, status: 400, code: 'UNSUPPORTED_DRAFT_KIND', error: `未知草稿类型: ${row.kind}` };
};

module.exports = {
    KERNEL_VERSION,
    MAX_RULE_PACKAGE_BYTES,
    MAX_PLUGIN_PACKAGE_BYTES,
    ALLOWED_PLUGIN_PERMISSIONS,
    isValidSemver,
    isKernelCompatSatisfied,
    validateRulePackage,
    validatePluginPackage,
    validateAnyCustomizationPackage,
    checkClassPluginsCompatibility,
    checkAllClassesPluginsCompatibility,
    listClassPlugins,
    toggleClassPlugin,
    buildClassDevContext,
    buildDynamicAiGuideMarkdown,
    listPluginSandboxDrafts,
    savePluginSandboxDraft,
    discardPluginSandboxDraft,
    promotePluginSandboxDraft
};
