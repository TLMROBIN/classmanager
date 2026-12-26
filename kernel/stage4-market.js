const policy = require('./plugin-policy');
const qiwu = require('./qiwu-packages');
const crypto = require('crypto');
const {
    KERNEL_VERSION,
    isValidSemver,
    isKernelCompatSatisfied,
    validatePluginPackage
} = require('./stage3-plugin-engine');
const {
    getDeploymentSettings,
    ensureDeploymentSettings
} = require('./auth-adapter');
const { validateRuleDefinitions } = require('./stage3-rules-engine');
const { bumpClassMetaUpdatedAt } = require('./ledger-service');

const VALID_MAINTENANCE_STATUSES = new Set(['active', 'unmaintained', 'withdrawn']);
const VALID_SUBMISSION_CHANNELS = new Set(['official_market', 'school_market']);

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const parseJsonSafe = (raw, fallback = null) => {
    if (typeof raw !== 'string' || !raw) return fallback;
    try {
        return JSON.parse(raw);
    } catch (_) {
        return fallback;
    }
};

const parseSemverParts = (raw) => {
    const str = typeof raw === 'string' ? raw.trim() : '';
    const match = str.match(/^v?(\d+)\.(\d+)\.(\d+)$/);
    if (!match) return null;
    return {
        major: Number(match[1]),
        minor: Number(match[2]),
        patch: Number(match[3])
    };
};

const compareSemver = (aStr, bStr) => {
    const a = parseSemverParts(aStr);
    const b = parseSemverParts(bStr);
    if (!a && !b) return String(aStr || '').localeCompare(String(bStr || ''));
    if (!a) return -1;
    if (!b) return 1;
    if (a.major !== b.major) return a.major - b.major;
    if (a.minor !== b.minor) return a.minor - b.minor;
    return a.patch - b.patch;
};

const canonicalizeValue = (value) => {
    if (Array.isArray(value)) {
        return value.map((item) => (item === undefined ? null : canonicalizeValue(item)));
    }
    if (isPlainObject(value)) {
        const sorted = Object.create(null);
        for (const key of Object.keys(value).sort()) {
            if (value[key] === undefined) continue;
            sorted[key] = canonicalizeValue(value[key]);
        }
        return sorted;
    }
    return value;
};

const resolveMarketSigningSecret = (signingSecret = '') => {
    if (typeof signingSecret === 'string' && signingSecret) {
        return signingSecret;
    }
    return process.env.CLASSMANAGER_PLUGIN_SIGNING_SECRET || process.env.JWT_SECRET || '';
};

/**
 * Build deterministic key-sorted JSON payload for official plugin package signing.
 */
const buildCanonicalPluginSignPayload = (pkg) => {
    const safe = isPlainObject(pkg) ? pkg : {};
    const payloadObj = {
        apiVersion: typeof safe.apiVersion === 'string' && safe.apiVersion.trim()
            ? safe.apiVersion.trim()
            : 'cm-plugin/v1',
        pluginId: typeof safe.pluginId === 'string' ? safe.pluginId.trim() : '',
        name: typeof safe.name === 'string' ? safe.name.trim() : '',
        version: typeof safe.version === 'string' ? safe.version.trim() : '',
        kernelCompat: typeof safe.kernelCompat === 'string' ? safe.kernelCompat.trim() : '',
        requires: Array.isArray(safe.requires) ? safe.requires : [],
        permissions: Array.isArray(safe.permissions) ? safe.permissions : [],
        emits: Array.isArray(safe.emits) ? safe.emits : [],
        subscribes: Array.isArray(safe.subscribes) ? safe.subscribes : [],
        slots: isPlainObject(safe.slots) ? safe.slots : {},
        serverCode: typeof safe.serverCode === 'string' ? safe.serverCode : '',
        uiCode: typeof safe.uiCode === 'string' ? safe.uiCode : ''
    };
    return JSON.stringify(canonicalizeValue(payloadObj));
};

const signOfficialPluginPackage = (pkg, secret) => {
    if (typeof secret !== 'string' || !secret) {
        throw new Error('签名密钥不能为空');
    }
    const payload = buildCanonicalPluginSignPayload(pkg);
    const hex = crypto.createHmac('sha256', secret).update(payload, 'utf8').digest('hex');
    return `hmac-sha256:${hex}`;
};

const verifyOfficialPluginSignature = (pkg, signature, secret) => {
    if (typeof secret !== 'string' || !secret) return false;
    if (typeof signature !== 'string' || !signature.startsWith('hmac-sha256:')) return false;
    const expected = signOfficialPluginPackage(pkg, secret);
    const actualBuf = Buffer.from(signature, 'utf8');
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (actualBuf.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(actualBuf, expectedBuf);
};

const isRulePackage = (pkg) => pkg?.apiVersion === 'cm-rule/v1';
const isRulePluginId = (id) => typeof id === 'string' && /^rules\.[a-z0-9-]{2,40}$/.test(id);

const validateMarketPackage = (pkg, { kernelVersion }) => {
    if (pkg?.apiVersion === qiwu.apiVersion || qiwu.isId(pkg?.pluginId)) return qiwu.validate(pkg);
    if (!isRulePackage(pkg)) return validatePluginPackage(pkg, { kernelVersion });

    const validation = validateRuleDefinitions(pkg.rules, []);
    const errors = [...validation.errors];
    if (!isRulePluginId(pkg.pluginId)) errors.push('规则插件 ID 必须使用 rules. 前缀及小写字母、数字或连字符');
    if (!isValidSemver(pkg.version)) errors.push('请填写三段式规则包版本号');
    if (!isKernelCompatSatisfied(pkg.kernelCompat, kernelVersion)) errors.push('规则包与当前底座版本不兼容');
    if (typeof pkg.name !== 'string' || !pkg.name.trim() || pkg.name.length > 60) errors.push('规则包名称必须为 1 至 60 字');
    if (pkg.description !== undefined && (typeof pkg.description !== 'string' || pkg.description.length > 240)) {
        errors.push('规则包说明不能超过 240 字');
    }
    const fields = ['apiVersion', 'pluginId', 'version', 'kernelCompat', 'name', 'description', 'rules', 'signature'];
    if (Object.keys(pkg).some((key) => !fields.includes(key))) errors.push('离线规则包只允许规则和发布说明，不能携带班级数据');
    if (!validation.rules.length || validation.rules.some((rule) =>
        !rule.when.schedule || rule.then.some((action) => action.action !== 'ledger.adjust')
    )) errors.push('离线规则包仅支持定时积分规则');
    const ids = Array.isArray(pkg.rules) ? pkg.rules.map((rule) => rule?.id) : [];
    if (ids.some((id) => typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,32}$/.test(id)) || new Set(ids).size !== ids.length) {
        errors.push('每条规则必须有唯一且稳定的 ID（1 至 32 位字母、数字、下划线或连字符）');
    }
    if (Buffer.byteLength(JSON.stringify(pkg), 'utf8') > 256 * 1024) errors.push('离线规则包不能超过 256 KB');
    return { valid: errors.length === 0, errors, warnings: validation.warnings, rules: validation.rules };
};

const ruleSignPayload = ({ signature, ...pkg }) => Buffer.from(JSON.stringify(canonicalizeValue(pkg)));

const readRuleKey = (pem, readKey) => {
    if (!pem) return null;
    try {
        const key = readKey(pem);
        return key.asymmetricKeyType === 'ed25519' ? key : null;
    } catch (_) {
        return null;
    }
};

const verifyRuleSignature = (pkg, signature) => {
    if (typeof signature !== 'string' || !/^ed25519:[A-Za-z0-9_-]{86}$/.test(signature)) return false;
    const localKey = readRuleKey(process.env.CLASSMANAGER_RULE_SIGNING_KEY, crypto.createPrivateKey);
    const trustedKey = readRuleKey(process.env.CLASSMANAGER_RULE_TRUSTED_KEY, crypto.createPublicKey);
    const bytes = Buffer.from(signature.slice('ed25519:'.length), 'base64url');
    return [localKey && crypto.createPublicKey(localKey), trustedKey].some(
        (key) => key && crypto.verify(null, ruleSignPayload(pkg), key, bytes)
    );
};

const verifyMarketSignature = (pkg, signature, secret) => isRulePackage(pkg)
    ? verifyRuleSignature(pkg, signature)
    : verifyOfficialPluginSignature(pkg, signature, secret);

const reconstructPackageFromRow = (row) => {
    if (qiwu.isId(row.plugin_id)) return qiwu.source(row);
    const manifest = parseJsonSafe(row.manifest_json, {}) || {};
    if (isRulePackage(manifest)) return manifest;
    return {
        ...manifest,
        apiVersion: manifest.apiVersion || 'cm-plugin/v1',
        pluginId: row.plugin_id,
        name: manifest.name || row.plugin_id,
        version: row.version,
        kernelCompat: row.kernel_compat || manifest.kernelCompat || 'cm-plugin/v1',
        requires: Array.isArray(manifest.requires) ? manifest.requires : [],
        permissions: Array.isArray(manifest.permissions) ? manifest.permissions : [],
        emits: Array.isArray(manifest.emits) ? manifest.emits : [],
        subscribes: Array.isArray(manifest.subscribes) ? manifest.subscribes : [],
        slots: isPlainObject(manifest.slots) ? manifest.slots : {},
        serverCode: typeof row.server_code === 'string' ? row.server_code : '',
        uiCode: typeof row.ui_code === 'string' ? row.ui_code : ''
    };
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

const evaluatePackageRequirements = (manifest, deploymentMode) => {
    const requires = Array.isArray(manifest?.requires) ? manifest.requires : [];
    if (requires.includes('school-mode') && deploymentMode !== 'school') {
        return {
            requires,
            requiresSatisfied: false,
            requiresReason: '该插件依赖校园部署模式（school-mode），个人模式下不可安装'
        };
    }
    return {
        requires,
        requiresSatisfied: true,
        requiresReason: null
    };
};

const normalizeMarketChannelFilter = (channel = 'all') => {
    const raw = String(channel || 'all').trim().toLowerCase();
    if (raw === 'official' || raw === 'official_market') return 'official_market';
    if (raw === 'school' || raw === 'school_market') return 'school_market';
    return 'all';
};

const resolveRowMarketChannel = (row) => {
    if (row.source === 'school_market' || row.visibility === 'school_market') {
        return 'school_market';
    }
    if (row.source === 'official_market' || row.visibility === 'official') {
        return 'official_market';
    }
    return null;
};

const isOwnedOfflineRule = (row, teacherId) => row.source === 'imported'
    && isRulePluginId(row.plugin_id)
    && teacherId != null
    && Number(row.author_teacher_id) === Number(teacherId);

const isPackageRowAccessibleToClass = (row, { installedVersion = null, deploymentMode = 'personal', teacherId = null } = {}) => {
    if (!row) return false;
    if (isOwnedOfflineRule(row, teacherId) || (installedVersion && row.version === installedVersion)) {
        return true;
    }
    const rowChannel = resolveRowMarketChannel(row);
    if (rowChannel === 'official_market') return true;
    if (rowChannel === 'school_market' && deploymentMode === 'school') return true;
    return false;
};

/**
 * List market plugins across official_market and (in school mode) school_market.
 */
const listMarketPlugins = (db, {
    classId = null,
    channel = 'all',
    teacherId = null,
    deploymentMode = null,
    kernelVersion = KERNEL_VERSION,
    signingSecret = ''
} = {}) => {
    const deployment = getDeploymentSettings(db);
    const effectiveMode = deploymentMode === 'school' || deploymentMode === 'personal'
        ? deploymentMode
        : deployment.mode;
    const channelFilter = normalizeMarketChannelFilter(channel);
    const effectiveSecret = resolveMarketSigningSecret(signingSecret);

    const allMarketRows = db.prepare(`
        SELECT
            plugin_id,
            version,
            source,
            visibility,
            featured,
            author_teacher_id,
            author_name,
            maintainer_name,
            maintenance_status,
            kernel_compat,
            signature,
            manifest_json,
            server_code,
            ui_code,
            created_at
        FROM plugin_packages
        WHERE source IN ('official_market', 'school_market')
           OR visibility IN ('official', 'school_market')
           OR (source = 'imported' AND plugin_id LIKE 'rules.%' AND author_teacher_id = ?)
        ORDER BY plugin_id ASC, created_at DESC, rowid DESC
    `).all(teacherId);

    const visibleRows = allMarketRows.filter((row) => {
        const rowChannel = resolveRowMarketChannel(row);
        if (!rowChannel) return channelFilter === 'all' && isOwnedOfflineRule(row, teacherId);
        if (rowChannel === 'school_market' && effectiveMode !== 'school') return false;
        if (channelFilter !== 'all' && rowChannel !== channelFilter) return false;
        return true;
    });

    const installedMap = new Map();
    if (classId) {
        const installedRows = db.prepare(`
            SELECT plugin_id, version, enabled, disabled_reason
            FROM class_plugins
            WHERE class_id = ?
        `).all(classId);
        for (const inst of installedRows) {
            installedMap.set(inst.plugin_id, inst);
        }
    }

    const grouped = new Map();
    for (const row of visibleRows) {
        if (!grouped.has(row.plugin_id)) {
            grouped.set(row.plugin_id, []);
        }
        grouped.get(row.plugin_id).push(row);
    }

    const plugins = [];
    for (const [pluginId, rows] of grouped.entries()) {
        rows.sort((a, b) => compareSemver(b.version, a.version));
        const latestRow = rows[0];
        const latestPkg = reconstructPackageFromRow(latestRow);
        const latestManifest = parseJsonSafe(latestRow.manifest_json, {}) || {};
        const compatRange = latestRow.kernel_compat || latestManifest.kernelCompat || '';
        const compatible = Boolean(compatRange) && isKernelCompatSatisfied(compatRange, kernelVersion);
        const compatReason = compatible
            ? null
            : `插件兼容范围 (${compatRange || '未声明'}) 与当前底座 ${kernelVersion} 不兼容`;
        const { requires, requiresSatisfied, requiresReason } = evaluatePackageRequirements(latestManifest, effectiveMode);
        const maintenanceStatus = VALID_MAINTENANCE_STATUSES.has(latestRow.maintenance_status)
            ? latestRow.maintenance_status
            : 'active';
        const signatureValid = latestRow.signature
            ? verifyMarketSignature(latestPkg, latestRow.signature, effectiveSecret)
            : false;

        const installedRow = installedMap.get(pluginId) || null;
        const installedVersion = installedRow ? installedRow.version : null;
        const installedEnabled = installedRow ? Boolean(installedRow.enabled) : false;

        const latestIsUpdatable = Boolean(
            installedVersion
            && compareSemver(latestRow.version, installedVersion) > 0
            && compatible
            && maintenanceStatus !== 'withdrawn'
            && requiresSatisfied
        );

        const availableVersions = rows.map((r) => {
            const m = parseJsonSafe(r.manifest_json, {}) || {};
            const rPkg = reconstructPackageFromRow(r);
            const rCompatRange = r.kernel_compat || m.kernelCompat || '';
            const rCompatible = Boolean(rCompatRange) && isKernelCompatSatisfied(rCompatRange, kernelVersion);
            const rReq = evaluatePackageRequirements(m, effectiveMode);
            const rStatus = VALID_MAINTENANCE_STATUSES.has(r.maintenance_status)
                ? r.maintenance_status
                : 'active';
            const rSigValid = r.signature
                ? verifyMarketSignature(rPkg, r.signature, effectiveSecret)
                : false;

            return {
                version: r.version,
                source: r.source,
                visibility: r.visibility,
                channel: resolveRowMarketChannel(r),
                featured: Boolean(r.featured),
                maintenanceStatus: rStatus,
                kernelCompat: rCompatRange || null,
                compatible: rCompatible,
                requiresSatisfied: rReq.requiresSatisfied,
                requiresReason: rReq.requiresReason,
                signature: r.signature || null,
                signed: Boolean(r.signature),
                signatureValid: rSigValid,
                createdAt: r.created_at || null
            };
        });

        plugins.push({
            pluginId,
            kind: qiwu.isId(pluginId) ? 'qiwu' : isRulePackage(latestManifest) ? 'rule' : 'plugin',
            name: latestManifest.name || pluginId,
            description: latestManifest.description || '',
            category: latestManifest.category || 'custom',
            version: latestRow.version,
            latestVersion: latestRow.version,
            source: latestRow.source,
            visibility: latestRow.visibility,
            channel: resolveRowMarketChannel(latestRow),
            featured: Boolean(latestRow.featured),
            maintenanceStatus,
            authorName: latestRow.author_name || '',
            maintainerName: latestRow.maintainer_name || '',
            kernelCompat: compatRange || null,
            compatible,
            compatReason,
            requires,
            requiresSatisfied,
            requiresReason,
            permissions: Array.isArray(latestManifest.permissions) ? latestManifest.permissions : [],
            emits: Array.isArray(latestManifest.emits) ? latestManifest.emits : [],
            subscribes: Array.isArray(latestManifest.subscribes) ? latestManifest.subscribes : [],
            slots: isPlainObject(latestManifest.slots) ? latestManifest.slots : {},
            configSchema: Array.isArray(latestManifest.configSchema) ? latestManifest.configSchema : [],
            signature: latestRow.signature || null,
            signed: Boolean(latestRow.signature),
            signatureValid,
            isBuiltinOfficial: pluginId.startsWith('official.'),
            installed: Boolean(installedRow),
            installedVersion,
            installedEnabled,
            hasUpdate: latestIsUpdatable,
            availableVersions
        });
    }

    plugins.sort((a, b) => {
        if (a.featured !== b.featured) return a.featured ? -1 : 1;
        if (a.channel !== b.channel) return a.channel === 'official_market' ? -1 : 1;
        return a.pluginId.localeCompare(b.pluginId);
    });

    return {
        ok: true,
        deploymentMode: effectiveMode,
        officialMarketUrl: deployment.officialMarketUrl || null,
        channel: channelFilter,
        kernelVersion,
        plugins
    };
};

const ensureClassExists = (db, classId) => {
    const cls = db.prepare('SELECT id, title FROM classes WHERE id = ? LIMIT 1').get(classId);
    return cls || null;
};

const validateMarketInstallableRow = ({ row, deploymentMode, kernelVersion = KERNEL_VERSION, teacherId, db, classId, restoring = false }) => {
    if (!row) {
        return { ok: false, status: 404, code: 'PLUGIN_NOT_FOUND', error: '未在插件市场中找到指定插件' };
    }

    const rowChannel = resolveRowMarketChannel(row);
    const ownSigned = row.source === 'imported' && row.plugin_id.startsWith('custom.') && teacherId
        && row.author_teacher_id === teacherId && deploymentMode === 'personal' && row.signature
        && verifyOfficialPluginSignature(reconstructPackageFromRow(row), row.signature,
            process.env.PLUGIN_SIGNING_SECRET || resolveMarketSigningSecret());
    const ownCopy = row.source === 'fork' && deploymentMode === 'school' && db
        && policy.project(db, row.plugin_id).home_class === classId && row.author_teacher_id === teacherId;
    const ownRestore = restoring && row.plugin_id.startsWith('custom.') && ['local','imported'].includes(row.source)
        && row.author_teacher_id === teacherId && !row.signature;
    if (!rowChannel && !ownRestore && !ownCopy && !ownSigned && !isOwnedOfflineRule(row, teacherId)) {
        return {
            ok: false,
            status: 403,
            code: 'PLUGIN_NOT_IN_MARKET',
            error: '该插件版本未公开发布至插件市场，不可从市场安装或升级'
        };
    }
    if (rowChannel === 'school_market' && deploymentMode !== 'school') {
        return {
            ok: false,
            status: 403,
            code: 'SCHOOL_MODE_REQUIRED',
            error: '本校市场插件仅在校园部署模式下可安装'
        };
    }

    if (row.maintenance_status === 'withdrawn') {
        return {
            ok: false,
            status: 403,
            code: 'PLUGIN_WITHDRAWN',
            error: '该插件版本已下架，无法新安装或升级到该版本'
        };
    }

    const manifest = parseJsonSafe(row.manifest_json, {}) || {};
    if (qiwu.isId(row.plugin_id)) {
        const pkg = qiwu.source(row);
        if (!db || !qiwu.validate(pkg).valid || policy.project(db,row.plugin_id).root_id !== qiwu.prefix+pkg.feature) {
            return policy.denied('班务包来源或规则不匹配',403);
        }
    }
    if (isRulePackage(manifest) && !verifyRuleSignature(manifest, row.signature)) {
        return { ok: false, status: 403, code: 'RULE_REVIEW_REQUIRED', error: '规则包签名无效或签发方未受信任' };
    }
    const { requiresSatisfied, requiresReason } = evaluatePackageRequirements(manifest, deploymentMode);
    if (!requiresSatisfied) {
        return {
            ok: false,
            status: 403,
            code: 'SCHOOL_MODE_REQUIRED',
            error: requiresReason
        };
    }

    const compatRange = row.kernel_compat || manifest.kernelCompat || '';
    if (!compatRange || !isKernelCompatSatisfied(compatRange, kernelVersion)) {
        return {
            ok: false,
            status: 409,
            code: 'INCOMPATIBLE_KERNEL',
            error: `插件版本兼容范围 (${compatRange || '未知'}) 与当前底座 ${kernelVersion} 不兼容`
        };
    }

    return { ok: true, manifest };
};

/**
 * Install a market plugin and lock its version in class_plugins.
 */
const installMarketPlugin = (db, {
    classId, inactive = false,
    teacherId = null,
    pluginId,
    version = null,
    nowMs = Date.now(),
    kernelVersion = KERNEL_VERSION
}) => {
    const cleanPluginId = String(pluginId || '').trim();
    if (!cleanPluginId) {
        return { ok: false, status: 400, code: 'PLUGIN_ID_REQUIRED', error: '请指定 pluginId' };
    }
    if (!classId || !ensureClassExists(db, classId)) {
        return { ok: false, status: 404, code: 'CLASS_NOT_FOUND', error: '目标班级不存在' };
    }

    const deploymentMode = getDeploymentSettings(db).mode;
    const cleanVersion = typeof version === 'string' && version.trim() ? version.trim() : null;

    let targetRow = null;
    if (cleanVersion) {
        targetRow = db.prepare(`
            SELECT * FROM plugin_packages
            WHERE plugin_id = ? AND version = ?
            LIMIT 1
        `).get(cleanPluginId, cleanVersion);
        if (!targetRow) {
            return { ok: false, status: 404, code: 'PLUGIN_VERSION_NOT_FOUND', error: `未找到插件 ${cleanPluginId}@${cleanVersion}` };
        }
    } else {
        const allRows = db.prepare(`
            SELECT * FROM plugin_packages
            WHERE plugin_id = ?
              AND (source IN ('official_market', 'school_market') OR visibility IN ('official', 'school_market')
                OR (source = 'imported' AND plugin_id LIKE 'rules.%' AND author_teacher_id = ?))
        `).all(cleanPluginId, teacherId);
        if (allRows.length === 0) {
            return { ok: false, status: 404, code: 'PLUGIN_NOT_FOUND', error: `未在市场中找到插件 ${cleanPluginId}` };
        }
        allRows.sort((a, b) => compareSemver(b.version, a.version));
        const visibleRows = allRows.filter((r) => !(resolveRowMarketChannel(r) === 'school_market' && deploymentMode !== 'school'));
        if (visibleRows.length === 0) {
            return {
                ok: false,
                status: 403,
                code: 'SCHOOL_MODE_REQUIRED',
                error: '该插件仅存在于本校市场，个人部署模式下不可安装'
            };
        }
        targetRow = visibleRows.find((r) => r.maintenance_status !== 'withdrawn') || visibleRows[0];
    }

    const check = validateMarketInstallableRow({ db, classId, row: targetRow, deploymentMode, kernelVersion, teacherId });
    if (!check.ok) return check;

    const conflict = policy.activationConflict(db, classId, cleanPluginId);
    if (conflict && !inactive) return conflict;
    if (db.prepare(
        'SELECT 1 FROM class_plugins WHERE class_id = ? AND plugin_id = ?'
    ).get(classId, cleanPluginId)) {
        return { ok: false, status: 409, code: isRulePackage(check.manifest) ? 'RULE_MANUAL_UPGRADE_REQUIRED' : 'MANUAL_UPGRADE_REQUIRED', error: '本班已安装，请从更新中心升级' };
    }

    const ts = Number(nowMs) || Date.now();
    const defaultCfg = buildDefaultPluginConfig(check.manifest.configSchema);

    db.transaction(() => {
        db.prepare(`
            INSERT INTO class_plugins (class_id, plugin_id, version, enabled, disabled_reason, config_json)
            VALUES (?, ?, ?, ?, NULL, ?)
        `).run(classId, cleanPluginId, targetRow.version, inactive ? 0 : 1, JSON.stringify(defaultCfg));

        bumpClassMetaUpdatedAt(db, classId, ts);
    })();

    return {
        ok: true,
        classId,
        pluginId: cleanPluginId,
        version: targetRow.version,
        enabled: !inactive,
        maintenanceStatus: targetRow.maintenance_status || 'active',
        source: targetRow.source,
        visibility: targetRow.visibility
    };
};

/**
 * Manually upgrade an already installed plugin to a newer compatible version.
 */
const upgradeInstalledPlugin = (db, {
    classId,
    teacherId = null,
    pluginId,
    targetVersion = null,
    nowMs = Date.now(),
    kernelVersion = KERNEL_VERSION
}) => {
    const cleanPluginId = String(pluginId || '').trim();
    if (!cleanPluginId) {
        return { ok: false, status: 400, code: 'PLUGIN_ID_REQUIRED', error: '请指定 pluginId' };
    }
    if (!classId || !ensureClassExists(db, classId)) {
        return { ok: false, status: 404, code: 'CLASS_NOT_FOUND', error: '目标班级不存在' };
    }

    const installed = db.prepare(`
        SELECT * FROM class_plugins
        WHERE class_id = ? AND plugin_id = ?
        LIMIT 1
    `).get(classId, cleanPluginId);
    if (!installed) {
        return { ok: false, status: 404, code: 'PLUGIN_NOT_INSTALLED', error: '当前班级尚未安装该插件，请先安装' };
    }

    const deploymentMode = getDeploymentSettings(db).mode;
    const cleanTarget = typeof targetVersion === 'string' && targetVersion.trim() ? targetVersion.trim() : null;

    let targetRow = null;
    if (cleanTarget) {
        targetRow = db.prepare(`
            SELECT * FROM plugin_packages
            WHERE plugin_id = ? AND version = ?
            LIMIT 1
        `).get(cleanPluginId, cleanTarget);
        if (!targetRow) {
            return { ok: false, status: 404, code: 'PLUGIN_VERSION_NOT_FOUND', error: `未找到目标版本 ${cleanPluginId}@${cleanTarget}` };
        }
    } else {
        const candidates = db.prepare(`
            SELECT * FROM plugin_packages
            WHERE plugin_id = ?
              AND (source IN ('official_market', 'school_market') OR visibility IN ('official', 'school_market')
                OR (source = 'imported' AND plugin_id LIKE 'rules.%' AND author_teacher_id = ?))
        `).all(cleanPluginId, teacherId);
        candidates.sort((a, b) => compareSemver(b.version, a.version));
        targetRow = candidates.find((row) => {
            if (compareSemver(row.version, installed.version) <= 0) return false;
            const res = validateMarketInstallableRow({ db, classId, row, deploymentMode, kernelVersion, teacherId });
            return res.ok;
        }) || null;
        if (!targetRow) {
            return {
                ok: false,
                status: 409,
                code: 'NO_UPGRADE_AVAILABLE',
                error: '暂无更高且兼容的可用版本可升级'
            };
        }
    }

    if (cleanTarget && compareSemver(targetRow.version, installed.version) <= 0) {
        return {
            ok: false,
            status: 409,
            code: 'NO_UPGRADE_AVAILABLE',
            error: `目标版本 ${targetRow.version} 不高于当前已装版本 ${installed.version}`
        };
    }

    const check = validateMarketInstallableRow({ db, classId, row: targetRow, deploymentMode, kernelVersion, teacherId });
    if (!check.ok) return check;

    const ts = Number(nowMs) || Date.now();
    const defaultCfg = buildDefaultPluginConfig(check.manifest.configSchema);
    const existingCfg = parseJsonSafe(installed.config_json, {}) || {};
    const mergedCfg = { ...defaultCfg, ...(isPlainObject(existingCfg) ? existingCfg : {}) };

    if (cleanPluginId.startsWith('custom.')) {
        const validation = require('./stage4-plugin-runtime').validatePluginConfig(check.manifest.configSchema || [], mergedCfg);
        if (!validation.ok) return validation;
    }
    db.transaction(() => {
        db.prepare(`INSERT OR REPLACE INTO plugin_update_state
            (class_id,plugin_id,previous_version,previous_config,current_version) VALUES(?,?,?,?,?)`)
            .run(classId, cleanPluginId, installed.version, installed.config_json, targetRow.version);
        db.prepare(`
            UPDATE class_plugins
            SET version = ?, config_json = ?
            WHERE class_id = ? AND plugin_id = ?
        `).run(targetRow.version, JSON.stringify(mergedCfg), classId, cleanPluginId);

        bumpClassMetaUpdatedAt(db, classId, ts);
    })();

    return {
        ok: true,
        classId,
        pluginId: cleanPluginId,
        previousVersion: installed.version,
        version: targetRow.version,
        enabled: !!installed.enabled
    };
};

/**
 * Publish a class's installed custom plugin to the school market (school mode only).
 */
const publishPluginToSchoolMarket = (db, {
    classId,
    pluginId,
    version = null,
    teacherUser,
    nowMs = Date.now(),
    kernelVersion = KERNEL_VERSION
}) => {
    const deployment = getDeploymentSettings(db);
    if (deployment.mode !== 'school') {
        return {
            ok: false,
            status: 403,
            code: 'SCHOOL_MODE_REQUIRED',
            error: '本校插件市场仅在校园部署模式下可用'
        };
    }

    const cleanPluginId = String(pluginId || '').trim();
    if (!cleanPluginId) {
        return { ok: false, status: 400, code: 'PLUGIN_ID_REQUIRED', error: '请指定 pluginId' };
    }
    if (isRulePluginId(cleanPluginId)) {
        return { ok: false, status: 403, code: 'RULE_SCHOOL_REVIEW_REQUIRED', error: '离线规则包须提交学校审核，不能直接发布' };
    }
    if (cleanPluginId.startsWith('official.')) {
        return { ok: false, status: 400, code: 'OFFICIAL_PLUGIN_NOT_PUBLISHABLE', error: '官方核心插件不可重复发布至本校市场' };
    }

    const installed = db.prepare(`
        SELECT version FROM class_plugins
        WHERE class_id = ? AND plugin_id = ?
        LIMIT 1
    `).get(classId, cleanPluginId);
    if (!installed) {
        return { ok: false, status: 404, code: 'PLUGIN_NOT_FOUND', error: '本班未安装该自定义插件' };
    }

    const targetVersion = (typeof version === 'string' && version.trim())
        ? version.trim()
        : installed.version;
    if (!targetVersion) {
        return { ok: false, status: 404, code: 'PLUGIN_NOT_FOUND', error: '本班未安装该自定义插件' };
    }

    const row = db.prepare(`
        SELECT * FROM plugin_packages
        WHERE plugin_id = ? AND version = ?
        LIMIT 1
    `).get(cleanPluginId, targetVersion);
    if (!row) {
        return { ok: false, status: 404, code: 'PLUGIN_VERSION_NOT_FOUND', error: `未找到插件包 ${cleanPluginId}@${targetVersion}` };
    }

    if (row.source === 'official_market' || row.visibility === 'official') {
        return {
            ok: false,
            status: 403,
            code: 'OFFICIAL_PLUGIN_PROTECTED',
            error: '官方市场插件不可被降级或覆盖发布至本校市场'
        };
    }
    if (
        targetVersion !== installed.version
        && !(row.author_teacher_id != null && teacherUser?.id != null && Number(row.author_teacher_id) === Number(teacherUser.id))
    ) {
        return {
            ok: false,
            status: 403,
            code: 'PLUGIN_PUBLISH_FORBIDDEN',
            error: '仅可发布本班已安装版本或本人创作的插件版本'
        };
    }

    if (policy.project(db, cleanPluginId).parent_id || policy.versions(db, cleanPluginId).some(policy.published)) {
        return policy.denied('新版或改编版请从更新中心提交审核');
    }
    if (!teacherUser?.id || row.author_teacher_id !== teacherUser.id) return policy.denied('仅作者可首次发布', 403);
    const pkg = reconstructPackageFromRow(row);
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

    const teacherId = teacherUser?.id != null ? Number(teacherUser.id) : (row.author_teacher_id ?? null);
    const teacherName = String(teacherUser?.username || row.author_name || row.maintainer_name || '本校教师').trim();
    const maintainerName = String(row.maintainer_name || teacherName).trim();

    db.prepare(`
        INSERT INTO plugin_packages (
            plugin_id, version, source, visibility, featured,
            author_teacher_id, author_name, maintainer_name,
            maintenance_status, kernel_compat, signature,
            manifest_json, server_code, ui_code
        ) VALUES (?, ?, 'school_market', 'school_market', ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)
        ON CONFLICT(plugin_id, version) DO UPDATE SET
            source = 'school_market',
            visibility = 'school_market',
            author_teacher_id = COALESCE(plugin_packages.author_teacher_id, excluded.author_teacher_id),
            author_name = CASE WHEN plugin_packages.author_name IS NULL OR plugin_packages.author_name = '' THEN excluded.author_name ELSE plugin_packages.author_name END,
            maintainer_name = CASE WHEN plugin_packages.maintainer_name IS NULL OR plugin_packages.maintainer_name = '' THEN excluded.maintainer_name ELSE plugin_packages.maintainer_name END,
            maintenance_status = 'active',
            kernel_compat = excluded.kernel_compat,
            manifest_json = excluded.manifest_json,
            server_code = excluded.server_code,
            ui_code = excluded.ui_code
    `).run(
        cleanPluginId,
        targetVersion,
        row.featured ? 1 : 0,
        teacherId,
        teacherName,
        maintainerName,
        pkg.kernelCompat,
        row.signature || null,
        row.manifest_json,
        pkg.serverCode,
        pkg.uiCode
    );

    if (classId && ensureClassExists(db, classId)) {
        bumpClassMetaUpdatedAt(db, classId, Number(nowMs) || Date.now());
    }

    return {
        ok: true,
        pluginId: cleanPluginId,
        version: targetVersion,
        channel: 'school_market',
        source: 'school_market',
        visibility: 'school_market',
        authorName: teacherName,
        maintainerName
    };
};

/**
 * Import an offline .cmplugin.json package privately into the class.
 */
const importOfflinePluginPackage = (db, {
    classId = null,
    pkg,
    autoInstall = false,
    nowMs = Date.now(),
    kernelVersion = KERNEL_VERSION,
    operatorUser = null,
    signingSecret = ''
}) => {
    const validation = validateMarketPackage(pkg, { kernelVersion });
    if (!validation.valid) {
        return {
            ok: false,
            status: 400,
            code: 'VALIDATION_FAILED',
            error: validation.errors.join('；'),
            errors: validation.errors,
            warnings: validation.warnings
        };
    }

    if (qiwu.isId(pkg.pluginId)) return policy.denied('班务包请通过更新中心投稿审核',403);
    const rulePackage = isRulePackage(pkg);
    const deploymentMode = getDeploymentSettings(db).mode;
    const { requiresSatisfied, requiresReason } = evaluatePackageRequirements(pkg, deploymentMode);
    if (!requiresSatisfied) {
        return {
            ok: false,
            status: 403,
            code: 'SCHOOL_MODE_REQUIRED',
            error: requiresReason
        };
    }

    if (autoInstall && (!classId || !ensureClassExists(db, classId))) {
        return { ok: false, status: 404, code: 'CLASS_NOT_FOUND', error: '目标班级不存在，无法自动安装' };
    }

    const cleanPluginId = String(pkg.pluginId).trim();
    const cleanVersion = String(pkg.version).trim();
    const rawSignature = typeof pkg.signature === 'string' && pkg.signature.trim() ? pkg.signature.trim() : null;
    const effectiveSecret = resolveMarketSigningSecret(signingSecret);
    const signatureValid = rawSignature ? verifyMarketSignature(pkg, rawSignature, effectiveSecret) : false;
    if (rulePackage && !signatureValid) {
        return { ok: false, status: 403, code: 'RULE_REVIEW_REQUIRED', error: '签名无效、未审核或签发方未受信任；有来源依据的规则请先提交学校审核' };
    }
    const alreadyInstalled = classId && db.prepare(
        'SELECT 1 FROM class_plugins WHERE class_id = ? AND plugin_id = ?'
    ).get(classId, cleanPluginId);
    if (alreadyInstalled) autoInstall = false;

    const existingRow = db.prepare(`
        SELECT *
        FROM plugin_packages
        WHERE plugin_id = ? AND version = ?
        LIMIT 1
    `).get(cleanPluginId, cleanVersion);

    if (autoInstall && existingRow?.maintenance_status === 'withdrawn') {
        return {
            ok: false,
            status: 403,
            code: 'PLUGIN_WITHDRAWN',
            error: '该插件版本已下架，无法自动安装'
        };
    }

    const isIdenticalPayload = existingRow
        ? (rulePackage
            ? ruleSignPayload(pkg).equals(ruleSignPayload(reconstructPackageFromRow(existingRow)))
            : buildCanonicalPluginSignPayload(pkg) === buildCanonicalPluginSignPayload(reconstructPackageFromRow(existingRow)))
        : false;
    const isMarketProtectedRow = Boolean(
        existingRow
        && (
            ['official_market', 'school_market'].includes(existingRow.source)
            || ['official', 'school_market'].includes(existingRow.visibility)
        )
    );

    if (rulePackage && existingRow && (
        !isIdenticalPayload || existingRow.signature !== rawSignature
        || (existingRow.source === 'imported' && !isOwnedOfflineRule(existingRow, operatorUser?.id))
    )) {
        return { ok: false, status: 409, code: 'PLUGIN_VERSION_CONFLICT', error: '此规则包版本已存在，无法替换或改属' };
    }
    if (isMarketProtectedRow && !isIdenticalPayload) {
        return {
            ok: false,
            status: 409,
            code: 'MARKET_VERSION_PROTECTED',
            error: '该插件版本已存在于官方或本校市场，禁止通过离线导入覆盖其代码'
        };
    }
    if (
        existingRow
        && !isIdenticalPayload
        && existingRow.author_teacher_id != null
        && operatorUser?.id != null
        && Number(existingRow.author_teacher_id) !== Number(operatorUser.id)
    ) {
        return {
            ok: false,
            status: 409,
            code: 'PLUGIN_VERSION_CONFLICT',
            error: '该插件版本已被其他教师占用，请修改插件 ID 或版本号后再导入'
        };
    }

    if (existingRow && !isIdenticalPayload) return policy.denied('版本已锁定，请提高版本号');
    const project = policy.project(db, cleanPluginId);
    if (project.parent_id || (!existingRow && project.owner_id && !policy.canMaintain(project, operatorUser?.id))) {
        return policy.denied('请通过更新中心管理版本', 403);
    }
    if (existingRow && !isMarketProtectedRow && existingRow.author_teacher_id !== operatorUser?.id) return policy.denied('不可访问其他教师的私有包', 403);
    if (autoInstall) {
        const conflict = policy.activationConflict(db, classId, cleanPluginId);
        if (conflict) return conflict;
    }
    const manifest = { ...pkg };
    delete manifest.serverCode;
    delete manifest.uiCode;
    delete manifest.signature;

    const authorName = rulePackage ? '已审核规则' : String(pkg.authorName || pkg.author || operatorUser?.username || '离线导入').trim().slice(0, 80);
    const maintainerName = rulePackage ? '签发学校' : String(pkg.maintainerName || pkg.maintainer?.name || authorName).trim().slice(0, 80);
    const ts = Number(nowMs) || Date.now();

    const targetSource = isMarketProtectedRow ? existingRow.source : 'imported';
    const targetVisibility = isMarketProtectedRow ? existingRow.visibility : 'private';
    const shouldWritePackageRow = !existingRow;

    db.transaction(() => {
        if (shouldWritePackageRow) {
            db.prepare(`
                INSERT INTO plugin_packages (
                    plugin_id, version, source, visibility, featured,
                    author_teacher_id, author_name, maintainer_name,
                    maintenance_status, kernel_compat, signature,
                    manifest_json, server_code, ui_code
                ) VALUES (?, ?, 'imported', 'private', 0, ?, ?, ?, 'active', ?, ?, ?, ?, ?)
                ON CONFLICT(plugin_id, version) DO UPDATE SET
                    source = 'imported',
                    visibility = 'private',
                    kernel_compat = excluded.kernel_compat,
                    signature = COALESCE(excluded.signature, plugin_packages.signature),
                    manifest_json = excluded.manifest_json,
                    server_code = excluded.server_code,
                    ui_code = excluded.ui_code
            `).run(
                cleanPluginId,
                cleanVersion,
                operatorUser?.id != null ? Number(operatorUser.id) : null,
                authorName,
                maintainerName,
                pkg.kernelCompat,
                rawSignature,
                JSON.stringify(manifest),
                pkg.serverCode || '',
                pkg.uiCode || ''
            );
        }

        if (autoInstall && classId) {
            const defaultCfg = buildDefaultPluginConfig(pkg.configSchema);
            const existingInstalled = db.prepare(`
                SELECT config_json FROM class_plugins
                WHERE class_id = ? AND plugin_id = ?
                LIMIT 1
            `).get(classId, cleanPluginId);
            const existingCfg = parseJsonSafe(existingInstalled?.config_json, {}) || {};
            const mergedCfg = { ...defaultCfg, ...(isPlainObject(existingCfg) ? existingCfg : {}) };

            db.prepare(`
                INSERT INTO class_plugins (class_id, plugin_id, version, enabled, disabled_reason, config_json)
                VALUES (?, ?, ?, 1, NULL, ?)
                ON CONFLICT(class_id, plugin_id) DO UPDATE SET
                    version = excluded.version,
                    enabled = 1,
                    disabled_reason = NULL,
                    config_json = excluded.config_json
            `).run(classId, cleanPluginId, cleanVersion, JSON.stringify(mergedCfg));

            bumpClassMetaUpdatedAt(db, classId, ts);
        }
    })();

    return {
        ok: true,
        pluginId: cleanPluginId,
        version: cleanVersion,
        source: targetSource,
        visibility: targetVisibility,
        signed: Boolean(rawSignature),
        signatureValid,
        installed: Boolean(autoInstall && classId),
        validation
    };
};

/**
 * Export a plugin package as a standalone .cmplugin.json payload.
 */
const exportPluginOfflinePackage = (db, { classId = null, pluginId, version = null, teacherId = null }) => {
    const cleanPluginId = String(pluginId || '').trim();
    if (!cleanPluginId) {
        return { ok: false, status: 400, code: 'PLUGIN_ID_REQUIRED', error: '请指定 pluginId' };
    }
    if (cleanPluginId.startsWith('official.') || qiwu.isId(cleanPluginId)) {
        return {
            ok: false,
            status: 400,
            code: 'BUILTIN_PLUGIN_NOT_EXPORTABLE',
            error: '内置官方插件随底座内核内置分发，不支持导出为独立离线包'
        };
    }

    const deploymentMode = getDeploymentSettings(db).mode;
    let installedVersion = null;
    if (classId) {
        const inst = db.prepare(`
            SELECT version FROM class_plugins
            WHERE class_id = ? AND plugin_id = ?
            LIMIT 1
        `).get(classId, cleanPluginId);
        if (inst?.version) {
            installedVersion = inst.version;
        }
    }

    const targetVersion = typeof version === 'string' && version.trim()
        ? version.trim()
        : installedVersion;

    let row = null;
    if (targetVersion) {
        const candidate = db.prepare(`
            SELECT * FROM plugin_packages
            WHERE plugin_id = ? AND version = ?
            LIMIT 1
        `).get(cleanPluginId, targetVersion);
        if (candidate && isPackageRowAccessibleToClass(candidate, { installedVersion, deploymentMode, teacherId })) {
            row = candidate;
        }
    } else {
        const rows = db.prepare(`
            SELECT * FROM plugin_packages
            WHERE plugin_id = ?
        `).all(cleanPluginId).filter((candidate) => isPackageRowAccessibleToClass(candidate, { installedVersion, deploymentMode, teacherId }));
        rows.sort((a, b) => compareSemver(b.version, a.version));
        row = rows[0] || null;
    }

    if (!row) {
        return { ok: false, status: 404, code: 'PLUGIN_NOT_FOUND', error: '未找到可导出的插件包版本' };
    }

    if (row.source === 'fork') return policy.denied('私有改编版不能直接导出，请先申请分享审核',403);
    const pkg = reconstructPackageFromRow(row);
    if (isRulePackage(pkg)) {
        return {
            ok: true,
            filename: `${row.plugin_id}-${row.version}.cmrule.json`,
            package: { ...pkg, signature: row.signature }
        };
    }
    if (row.author_name && !pkg.authorName) {
        pkg.authorName = row.author_name;
    }
    if (row.maintainer_name && !pkg.maintainerName) {
        pkg.maintainerName = row.maintainer_name;
    }
    if (row.signature) {
        pkg.signature = row.signature;
    }

    return {
        ok: true,
        filename: `${row.plugin_id}-${row.version}.cmplugin.json`,
        package: pkg
    };
};

/**
 * Admin market governance: toggle featured, set maintenanceStatus, or transfer maintainerName.
 */
const updateMarketPluginGovernance = (db, {
    pluginId,
    version = null,
    featured,
    maintenanceStatus,
    maintainerName
}) => {
    const cleanPluginId = String(pluginId || '').trim();
    if (!cleanPluginId) {
        return { ok: false, status: 400, code: 'PLUGIN_ID_REQUIRED', error: '请指定 pluginId' };
    }

    const cleanVersion = typeof version === 'string' && version.trim() ? version.trim() : null;
    const existingRows = cleanVersion
        ? db.prepare('SELECT plugin_id, version, featured, maintenance_status, maintainer_name FROM plugin_packages WHERE plugin_id = ? AND version = ?').all(cleanPluginId, cleanVersion)
        : db.prepare('SELECT plugin_id, version, featured, maintenance_status, maintainer_name FROM plugin_packages WHERE plugin_id = ?').all(cleanPluginId);

    if (existingRows.length === 0) {
        return { ok: false, status: 404, code: 'PLUGIN_NOT_FOUND', error: '未找到目标市场插件' };
    }

    const updates = [];
    const params = [];

    if (featured !== undefined) {
        updates.push('featured = ?');
        params.push(featured ? 1 : 0);
    }
    if (maintenanceStatus !== undefined) {
        const cleanStatus = String(maintenanceStatus || '').trim();
        if (!VALID_MAINTENANCE_STATUSES.has(cleanStatus)) {
            return {
                ok: false,
                status: 400,
                code: 'INVALID_MAINTENANCE_STATUS',
                error: 'maintenanceStatus 仅支持 active、unmaintained 或 withdrawn'
            };
        }
        updates.push('maintenance_status = ?');
        params.push(cleanStatus);
    }
    if (maintainerName !== undefined) {
        const cleanMaintainer = String(maintainerName || '').trim().slice(0, 80);
        if (!cleanMaintainer) {
            return { ok: false, status: 400, code: 'INVALID_MAINTAINER', error: '维护人名称不能为空' };
        }
        updates.push('maintainer_name = ?');
        params.push(cleanMaintainer);
    }

    if (updates.length === 0) {
        return { ok: false, status: 400, code: 'NO_GOVERNANCE_CHANGES', error: '请至少提供一项治理变更字段' };
    }

    let sql = `UPDATE plugin_packages SET ${updates.join(', ')} WHERE plugin_id = ?`;
    params.push(cleanPluginId);
    if (cleanVersion) {
        sql += ' AND version = ?';
        params.push(cleanVersion);
    }

    const result = db.prepare(sql).run(...params);

    const updatedRows = cleanVersion
        ? db.prepare('SELECT plugin_id, version, featured, maintenance_status, maintainer_name FROM plugin_packages WHERE plugin_id = ? AND version = ?').all(cleanPluginId, cleanVersion)
        : db.prepare('SELECT plugin_id, version, featured, maintenance_status, maintainer_name FROM plugin_packages WHERE plugin_id = ?').all(cleanPluginId);

    return {
        ok: true,
        pluginId: cleanPluginId,
        version: cleanVersion,
        updatedCount: result.changes,
        versions: updatedRows.map((r) => ({
            version: r.version,
            featured: Boolean(r.featured),
            maintenanceStatus: r.maintenance_status,
            maintainerName: r.maintainer_name || ''
        }))
    };
};

/**
 * Admin configuration for officialMarketUrl (empty clears to offline mode).
 */
const updateOfficialMarketUrl = (db, { officialMarketUrl }) => {
    const raw = officialMarketUrl == null ? '' : String(officialMarketUrl).trim();
    if (raw) {
        let parsed = null;
        try {
            parsed = new URL(raw);
        } catch (_) {
            parsed = null;
        }
        if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
            return {
                ok: false,
                status: 400,
                code: 'INVALID_MARKET_URL',
                error: '官方市场源 URL 必须为空或有效的 http(s):// 地址'
            };
        }
    }

    ensureDeploymentSettings(db);
    db.prepare('UPDATE deployment_settings SET official_market_url = ? WHERE id = 1').run(raw || null);

    return {
        ok: true,
        officialMarketUrl: raw || null
    };
};

const formatSubmissionRow = (row) => {
    const pkg = parseJsonSafe(row.package_json, null);
    const validation = parseJsonSafe(row.validation_json, {}) || {};
    return {
        id: row.id,
        pluginId: row.plugin_id,
        version: row.version,
        name: pkg?.name || row.plugin_id,
        targetChannel: row.target_channel,
        submitterTeacherId: Number(row.submitter_teacher_id),
        submitterName: row.submitter_name,
        classId: row.class_id || null,
        package: pkg,
        validation,
        status: row.status,
        reviewNote: row.review_note || '',
        reviewedBy: row.reviewed_by != null ? Number(row.reviewed_by) : null,
        createdAtMs: Number(row.created_at_ms) || 0,
        reviewedAtMs: row.reviewed_at_ms != null ? Number(row.reviewed_at_ms) : null
    };
};

/**
 * Submit an installed or standalone .cmplugin.json package to the market review queue.
 */
const submitPluginToMarket = (db, {
    classId = null,
    pluginId = null,
    version = null,
    targetChannel = 'official_market',
    pkg = null,
    submitterUser,
    privateCopy = false,
    note = '',
    nowMs = Date.now(),
    kernelVersion = KERNEL_VERSION
}) => {
    const cleanChannel = String(targetChannel || 'official_market').trim();
    if (!VALID_SUBMISSION_CHANNELS.has(cleanChannel)) {
        return {
            ok: false,
            status: 400,
            code: 'INVALID_TARGET_CHANNEL',
            error: 'targetChannel 仅支持 official_market 或 school_market'
        };
    }

    const deploymentMode = getDeploymentSettings(db).mode;
    if (cleanChannel === 'school_market' && deploymentMode !== 'school') {
        return {
            ok: false,
            status: 403,
            code: 'SCHOOL_MODE_REQUIRED',
            error: '本校插件市场仅在校园部署模式下可用'
        };
    }

    let targetPkg = isPlainObject(pkg) ? pkg : null;
    if (!targetPkg) {
        const cleanPluginId = String(pluginId || '').trim();
        if (!cleanPluginId) {
            return { ok: false, status: 400, code: 'PLUGIN_ID_REQUIRED', error: '请提供插件包或指定 pluginId' };
        }
        if (cleanPluginId.startsWith('official.')) {
            return { ok: false, status: 400, code: 'OFFICIAL_PLUGIN_NOT_SUBMITTABLE', error: '官方核心插件无需重复投稿' };
        }

        let installedVersion = null;
        if (classId) {
            const inst = db.prepare('SELECT version FROM class_plugins WHERE class_id = ? AND plugin_id = ? LIMIT 1').get(classId, cleanPluginId);
            if (inst?.version) installedVersion = inst.version;
        }
        const targetVersion = typeof version === 'string' && version.trim()
            ? version.trim()
            : installedVersion;
        let row = null;
        if (targetVersion) {
            const candidate = db.prepare('SELECT * FROM plugin_packages WHERE plugin_id = ? AND version = ? LIMIT 1').get(cleanPluginId, targetVersion);
            if (candidate && isPackageRowAccessibleToClass(candidate, { installedVersion, deploymentMode })) {
                row = candidate;
            }
        } else {
            const rows = db.prepare('SELECT * FROM plugin_packages WHERE plugin_id = ?').all(cleanPluginId)
                .filter((candidate) => isPackageRowAccessibleToClass(candidate, { installedVersion, deploymentMode }));
            rows.sort((a, b) => compareSemver(b.version, a.version));
            row = rows[0] || null;
        }
        if (!row) {
            return { ok: false, status: 404, code: 'PLUGIN_NOT_FOUND', error: '未找到要投稿的插件包' };
        }
        targetPkg = reconstructPackageFromRow(row);
    }

    if (String(targetPkg.pluginId || '').trim().startsWith('official.') && !qiwu.root(targetPkg.pluginId)) {
        return { ok: false, status: 400, code: 'OFFICIAL_PLUGIN_NOT_SUBMITTABLE', error: '官方核心插件不可投稿' };
    }

    const validation = validateMarketPackage(targetPkg, { kernelVersion });
    if (!validation.valid) {
        return {
            ok: false,
            status: 400,
            code: 'VALIDATION_FAILED',
            error: validation.errors.join('；'),
            errors: validation.errors
        };
    }

    const submitterId = Number(submitterUser?.id);
    if (!Number.isInteger(submitterId) || submitterId <= 0) {
        return { ok: false, status: 400, code: 'SUBMITTER_REQUIRED', error: '缺少提交教师身份信息' };
    }
    const submitterName = String(submitterUser?.username || '班主任').trim().slice(0, 80);
    const submissionId = `sub_${crypto.randomBytes(8).toString('hex')}`;
    const ts = Number(nowMs) || Date.now();
    const cleanNote = String(note || '').trim().slice(0, 500);

    const guard = policy.releaseGuard(db, targetPkg, submitterId, cleanChannel, privateCopy, classId, compareSemver);
    if (guard) return guard;
    validation.releaseNote = cleanNote || String(targetPkg.description || '').slice(0, 500);
    if (!validation.releaseNote && policy.versions(db,targetPkg.pluginId.trim()).some(policy.published)) {
        return policy.denied('请填写更新说明',400);
    }
    validation.privateCopy = privateCopy;
    const payloadToStore = { ...targetPkg };
    if (isRulePackage(targetPkg)) {
        if (cleanChannel !== 'school_market') {
            return { ok: false, status: 400, code: 'RULE_SCHOOL_REVIEW_REQUIRED', error: '离线规则包必须通过本校市场审核' };
        }
        // Keep only validated rule data in the signed release, with reviewer notes kept on the submission.
        delete payloadToStore.signature;
        payloadToStore.rules = validation.rules;
    } else if (!qiwu.isId(targetPkg.pluginId) && cleanNote && !payloadToStore.submitterNote) {
        payloadToStore.submitterNote = cleanNote;
    }

    db.prepare(`
        INSERT INTO plugin_market_submissions (
            id, plugin_id, version, target_channel,
            submitter_teacher_id, submitter_name, class_id,
            package_json, validation_json, status, review_note,
            reviewed_by, created_at_ms, reviewed_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, ?, NULL)
    `).run(
        submissionId,
        String(targetPkg.pluginId).trim(),
        String(targetPkg.version).trim(),
        cleanChannel,
        submitterId,
        submitterName,
        classId || null,
        JSON.stringify(payloadToStore),
        JSON.stringify(validation),
        cleanNote || null,
        ts
    );

    const inserted = db.prepare('SELECT * FROM plugin_market_submissions WHERE id = ?').get(submissionId);
    return {
        ok: true,
        submission: formatSubmissionRow(inserted)
    };
};

const listMarketSubmissions = (db, { status = null, submitterTeacherId = null } = {}) => {
    const clauses = [];
    const params = [];

    if (typeof status === 'string' && status.trim()) {
        clauses.push('status = ?');
        params.push(status.trim());
    }
    if (submitterTeacherId != null && submitterTeacherId !== '') {
        clauses.push('submitter_teacher_id = ?');
        params.push(Number(submitterTeacherId));
    }

    let sql = 'SELECT * FROM plugin_market_submissions';
    if (clauses.length > 0) {
        sql += ` WHERE ${clauses.join(' AND ')}`;
    }
    sql += ' ORDER BY created_at_ms DESC, rowid DESC';

    const rows = db.prepare(sql).all(...params);
    return {
        ok: true,
        submissions: rows.map(formatSubmissionRow)
    };
};

/**
 * Review a market submission and sign packages eligible for offline distribution.
 */
const reviewMarketSubmission = (db, {
    submissionId,
    decision,
    reviewNote = '',
    adminUser = null,
    signingSecret = '',
    nowMs = Date.now(),
    kernelVersion = KERNEL_VERSION
}) => {
    const cleanDecision = String(decision || '').trim().toLowerCase();
    if (!['approve', 'reject'].includes(cleanDecision)) {
        return { ok: false, status: 400, code: 'INVALID_DECISION', error: '审核决定仅支持 approve 或 reject' };
    }

    const row = db.prepare('SELECT * FROM plugin_market_submissions WHERE id = ? LIMIT 1').get(String(submissionId || ''));
    if (!row) {
        return { ok: false, status: 404, code: 'SUBMISSION_NOT_FOUND', error: '未找到指定市场投稿' };
    }
    if (row.status !== 'pending') {
        return { ok: false, status: 409, code: 'SUBMISSION_ALREADY_REVIEWED', error: '该投稿已审核完毕，不可重复操作' };
    }

    const ts = Number(nowMs) || Date.now();
    const cleanNote = String(reviewNote || '').trim().slice(0, 500);
    const reviewerId = adminUser?.id != null ? Number(adminUser.id) : null;

    if (cleanDecision === 'reject') {
        db.prepare(`
            UPDATE plugin_market_submissions
            SET status = 'rejected',
                review_note = ?,
                reviewed_by = ?,
                reviewed_at_ms = ?
            WHERE id = ?
        `).run(cleanNote || null, reviewerId, ts, row.id);

        const updated = db.prepare('SELECT * FROM plugin_market_submissions WHERE id = ?').get(row.id);
        return {
            ok: true,
            decision: 'reject',
            submission: formatSubmissionRow(updated)
        };
    }

    const pkg = parseJsonSafe(row.package_json, null);
    const validation = validateMarketPackage(pkg, { kernelVersion });
    if (!validation.valid) {
        return {
            ok: false,
            status: 400,
            code: 'VALIDATION_FAILED',
            error: validation.errors.join('；'),
            errors: validation.errors
        };
    }

    const targetChannel = row.target_channel === 'school_market' ? 'school_market' : 'official_market';
    const privateCopy = parseJsonSafe(row.validation_json, {})?.privateCopy === true;
    const guard = policy.releaseGuard(db, pkg, row.submitter_teacher_id, targetChannel, privateCopy, row.class_id, compareSemver);
    if (guard) return guard;
    const targetSource = privateCopy ? 'fork' : targetChannel;
    const targetVisibility = privateCopy ? 'private' : (targetChannel === 'school_market' ? 'school_market' : 'official');
    const project = policy.project(db, pkg.pluginId.trim());
    const same = policy.versions(db, pkg.pluginId.trim()).find(r => r.version === pkg.version.trim());
    if (same && !isRulePackage(pkg)) {
        const original = reconstructPackageFromRow(same);
        const clean = obj => canonicalizeValue({ ...obj, submitterNote: null, signature: null,
            requires: obj.requires || [], slots: obj.slots || {}, emits: obj.emits || [], subscribes: obj.subscribes || [], permissions: obj.permissions || [] });
        if (JSON.stringify(clean(original)) !== JSON.stringify(clean(pkg))) return policy.denied('此版本已安装，内容不可替换');
    }

    const effectiveSecret = resolveMarketSigningSecret(signingSecret);
    let signature = !qiwu.isId(pkg.pluginId) && targetChannel === 'official_market' && effectiveSecret
        ? signOfficialPluginPackage(pkg, effectiveSecret)
        : null;
    const rulePackage = isRulePackage(pkg);
    if (rulePackage) {
        if (targetChannel !== 'school_market' || getDeploymentSettings(db).mode !== 'school') {
            return { ok: false, status: 403, code: 'RULE_SCHOOL_REVIEW_REQUIRED', error: '离线规则包须由学校实例审核签发' };
        }
        const key = readRuleKey(process.env.CLASSMANAGER_RULE_SIGNING_KEY, crypto.createPrivateKey);
        if (!key) return { ok: false, status: 503, code: 'RULE_SIGNING_NOT_CONFIGURED', error: '本校未配置离线规则签发密钥' };
        const existing = db.prepare('SELECT signature FROM plugin_packages WHERE plugin_id = ? AND version = ?')
            .get(pkg.pluginId, pkg.version);
        if (existing) return { ok: false, status: 409, code: 'PLUGIN_VERSION_CONFLICT', error: '此规则版本已发布，请提交新版本' };
        signature = `ed25519:${crypto.sign(null, ruleSignPayload(pkg), key).toString('base64url')}`;
    }

    const manifest = { ...pkg };
    delete manifest.serverCode;
    delete manifest.uiCode;
    delete manifest.signature;

    if (qiwu.isId(pkg.pluginId)) {
        const { permissions, emits, requires, subscribes, category } = qiwu.root(project.root_id);
        Object.assign(manifest,{permissions,emits,requires,subscribes,category});
    }
    const cleanPluginId = String(pkg.pluginId).trim();
    const cleanVersion = String(pkg.version).trim();
    const original = policy.versions(db, cleanPluginId).find(policy.published);
    const authorName = original?.author_name || (project.parent_id ? row.submitter_name :
        (rulePackage ? row.submitter_name : String(pkg.authorName || row.submitter_name || '社区作者').trim().slice(0, 80)));
    const maintainerName = rulePackage ? '签发学校' : String(pkg.maintainerName || pkg.maintainer?.name || authorName).trim().slice(0, 80);

    db.transaction(() => {
        db.prepare(`
            INSERT INTO plugin_packages (
                plugin_id, version, source, visibility, featured,
                author_teacher_id, author_name, maintainer_name,
                maintenance_status, kernel_compat, signature,
                manifest_json, server_code, ui_code
            ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, 'active', ?, ?, ?, ?, ?)
            ON CONFLICT(plugin_id, version) DO UPDATE SET
                source = excluded.source,
                visibility = excluded.visibility,
                author_teacher_id = COALESCE(plugin_packages.author_teacher_id, excluded.author_teacher_id),
                author_name = excluded.author_name,
                maintainer_name = excluded.maintainer_name,
                maintenance_status = 'active',
                kernel_compat = excluded.kernel_compat,
                signature = COALESCE(excluded.signature, plugin_packages.signature),
                manifest_json = excluded.manifest_json,
                server_code = excluded.server_code,
                ui_code = excluded.ui_code
        `).run(
            cleanPluginId,
            cleanVersion,
            targetSource,
            targetVisibility,
            qiwu.root(cleanPluginId) ? null : (project.owner_id || Number(row.submitter_teacher_id)),
            authorName,
            maintainerName,
            pkg.kernelCompat,
            signature,
            JSON.stringify(manifest),
            pkg.serverCode || '',
            pkg.uiCode || ''
        );

        if (project.draft_json) {
            const draft = parseJsonSafe(project.draft_json);
            if (draft && draft.version === cleanVersion && JSON.stringify(canonicalizeValue({...draft,submitterNote:null,signature:null})) ===
                JSON.stringify(canonicalizeValue({...pkg,submitterNote:null,signature:null}))) {
                db.prepare('UPDATE plugin_projects SET draft_json=NULL WHERE plugin_id=?').run(cleanPluginId);
            }
        }
        db.prepare(`
            UPDATE plugin_market_submissions
            SET status = 'approved',
                review_note = ?,
                reviewed_by = ?,
                reviewed_at_ms = ?
            WHERE id = ?
        `).run(cleanNote || null, reviewerId, ts, row.id);
    })();

    const updated = db.prepare('SELECT * FROM plugin_market_submissions WHERE id = ?').get(row.id);
    return {
        ok: true,
        decision: 'approve',
        submission: formatSubmissionRow(updated),
        publishedPackage: {
            pluginId: cleanPluginId,
            version: cleanVersion,
            channel: targetChannel,
            source: targetSource,
            visibility: targetVisibility,
            signed: Boolean(signature),
            signature
        }
    };
};

module.exports = {
    validateMarketInstallableRow, reconstructPackageFromRow, bumpClassMetaUpdatedAt,
    isValidSemver,
    compareSemver,
    buildCanonicalPluginSignPayload,
    signOfficialPluginPackage,
    verifyOfficialPluginSignature,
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
};
