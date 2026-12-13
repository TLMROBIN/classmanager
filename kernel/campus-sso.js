const crypto = require('crypto');
const fs = require('fs');

const CONFIRM_TTL_MS = 120 * 1000;
const DEFAULT_CONFIG_FILE = '/home/yub/.cm-campus-sso/config.json';
const CAMPUS_CONFIRM_COOKIE_NAME = 'cm_campus_confirmation';
const MAX_TOKEN_INFO_BYTES = 512 * 1024;
const TOKEN_INFO_TIMEOUT_MS = 5000;

class CampusSsoError extends Error {
    constructor(message, status = 403, code = 'CAMPUS_SSO_ERROR') {
        super(message);
        this.name = 'CampusSsoError';
        this.status = status;
        this.code = code;
    }
}

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const normalizedName = (value) => String(value || '').normalize('NFKC').trim();

const compactText = (value) => (
    normalizedName(value)
        .replace(/[（）]/g, (ch) => (ch === '（' ? '(' : ')'))
        .replace(/\s+/g, '')
);

const stripParens = (value) => compactText(value).replace(/[()]/g, '');

const getCampusSsoConfigFile = () => (
    (typeof process.env.CLASSMANAGER_CAMPUS_SSO_CONFIG_FILE === 'string' && process.env.CLASSMANAGER_CAMPUS_SSO_CONFIG_FILE.trim())
        ? process.env.CLASSMANAGER_CAMPUS_SSO_CONFIG_FILE.trim()
        : DEFAULT_CONFIG_FILE
);

const isCampusSsoAllowHttp = () => (
    String(process.env.CLASSMANAGER_CAMPUS_SSO_ALLOW_HTTP ?? 'true').trim().toLowerCase() !== 'false'
);

const isLoopbackHttpTokenUrlAllowed = (parsedUrl) => (
    String(process.env.CLASSMANAGER_CAMPUS_SSO_ALLOW_HTTP_TOKEN_URL || '').trim().toLowerCase() === 'true'
    && parsedUrl?.protocol === 'http:'
    && (parsedUrl.hostname === '127.0.0.1' || parsedUrl.hostname === 'localhost' || parsedUrl.hostname === '::1')
);

const loadCampusSsoConfig = () => {
    const filePath = getCampusSsoConfigFile();
    let parsed;
    try {
        const raw = fs.readFileSync(filePath, 'utf8');
        parsed = JSON.parse(raw);
    } catch (_) {
        throw new CampusSsoError('校园中台登录暂不可用', 503, 'CAMPUS_SSO_UNAVAILABLE');
    }

    if (!isPlainObject(parsed)) {
        throw new CampusSsoError('校园中台登录暂不可用', 503, 'CAMPUS_SSO_UNAVAILABLE');
    }

    let tokenUrl;
    try {
        tokenUrl = new URL(String(parsed.token_url || ''));
    } catch (_) {
        tokenUrl = null;
    }

    const schemeOk = Boolean(
        tokenUrl
        && (tokenUrl.protocol === 'https:' || isLoopbackHttpTokenUrlAllowed(tokenUrl))
    );

    if (
        !tokenUrl
        || !schemeOk
        || !tokenUrl.hostname
        || tokenUrl.username
        || tokenUrl.password
        || tokenUrl.search
        || tokenUrl.hash
        || typeof parsed.school_id !== 'string' || !parsed.school_id.trim()
        || typeof parsed.project_id !== 'string' || !parsed.project_id.trim()
        || !isPlainObject(parsed.roster)
    ) {
        throw new CampusSsoError('校园中台登录暂不可用', 503, 'CAMPUS_SSO_UNAVAILABLE');
    }

    return {
        ...parsed,
        token_url: parsed.token_url,
        school_id: parsed.school_id.trim(),
        project_id: parsed.project_id.trim(),
        roster: parsed.roster
    };
};

const getBlockedStudentNumbers = (config) => {
    const blocked = new Set();
    const fromCfg = config?.blocked_student_numbers;
    if (typeof fromCfg === 'string') {
        fromCfg.split(',').forEach((s) => {
            const v = s.trim();
            if (v) blocked.add(v);
        });
    } else if (Array.isArray(fromCfg)) {
        fromCfg.forEach((s) => {
            const v = String(s || '').trim();
            if (v) blocked.add(v);
        });
    }
    const fromEnv = process.env.CLASSMANAGER_CAMPUS_SSO_BLOCKED_STUDENT_NUMBERS || '';
    fromEnv.split(',').forEach((s) => {
        const v = s.trim();
        if (v) blocked.add(v);
    });
    return blocked;
};

/**
 * Call school control platform getTokenInfo and strictly validate scid, projectID & userType.
 */
const verifyCampusPortalToken = async (token, config, { fetchImpl = fetch } = {}) => {
    const invalidMsg = '登录凭证无效，请从学校中控平台重新打开班级管理系统';
    if (typeof token !== 'string' || !token || token.length > 4096 || /\s/.test(token)) {
        throw new CampusSsoError(invalidMsg, 401, 'CAMPUS_TOKEN_INVALID');
    }

    const query = new URLSearchParams({
        cmd: 'API',
        mode: 'getTokenInfo',
        cfg: token
    }).toString();
    const requestUrl = `${config.token_url}?${query}`;

    let result;
    try {
        const res = await fetchImpl(requestUrl, {
            method: 'GET',
            headers: { Accept: 'application/json' },
            redirect: 'manual',
            signal: AbortSignal.timeout(TOKEN_INFO_TIMEOUT_MS)
        });
        if (!res || res.status !== 200) {
            throw new Error(`Unexpected status ${res?.status}`);
        }
        const text = await res.text();
        if (Buffer.byteLength(text, 'utf8') > MAX_TOKEN_INFO_BYTES) {
            throw new Error('Response exceeded 512KB limit');
        }
        result = JSON.parse(text);
    } catch (_) {
        throw new CampusSsoError('校园中台认证服务暂不可用，请稍后重试', 503, 'CAMPUS_SSO_UNAVAILABLE');
    }

    if (!isPlainObject(result) || String(result.result) !== '0') {
        throw new CampusSsoError(invalidMsg, 401, 'CAMPUS_TOKEN_INVALID');
    }

    const data = result.data;
    if (
        !isPlainObject(data)
        || data.scid !== config.school_id
        || data.projectID !== config.project_id
    ) {
        throw new CampusSsoError('该身份未获准通过此入口登录', 403, 'CAMPUS_IDENTITY_DENIED');
    }

    const userType = data.userType;
    const role = Number.isInteger(userType)
        ? (userType === 3 ? 'student' : (userType === 2 ? 'teacher' : null))
        : null;

    const externalId = typeof data._id === 'string' ? data._id.trim() : '';
    const number = typeof data.number === 'string' ? data.number.trim() : '';
    const rawName = typeof data.name === 'string' ? data.name.trim() : '';

    if (
        !role
        || !externalId || externalId.length > 128
        || !number || number.length > 64
        || !rawName || rawName.length > 100
    ) {
        throw new CampusSsoError('该身份未获准通过此入口登录', 403, 'CAMPUS_IDENTITY_DENIED');
    }

    return {
        schoolId: config.school_id,
        externalId,
        number,
        role,
        name: normalizedName(rawName)
    };
};

const lookupCampusRosterEntry = (identity, config) => {
    const blocked = getBlockedStudentNumbers(config);
    if (identity.role === 'student' && blocked.has(identity.number)) {
        throw new CampusSsoError('当前学生身份未获准通过此入口登录', 403, 'CAMPUS_STUDENT_BLOCKED');
    }

    const rosterGroup = isPlainObject(config?.roster?.[identity.role])
        ? config.roster[identity.role]
        : {};

    let entry = Object.prototype.hasOwnProperty.call(rosterGroup, identity.number)
        ? rosterGroup[identity.number]
        : null;

    if (!entry && identity.role === 'teacher') {
        const byStaffId = Object.prototype.hasOwnProperty.call(rosterGroup, identity.externalId)
            ? rosterGroup[identity.externalId]
            : null;
        if (byStaffId && byStaffId.uses_staff_id === true) {
            entry = byStaffId;
        }
    }

    if (!isPlainObject(entry) || normalizedName(entry.name) !== identity.name) {
        throw new CampusSsoError('当前身份未匹配开通名册，请联系管理员', 403, 'CAMPUS_ROSTER_MISMATCH');
    }

    const canonicalNumber = (typeof entry.number === 'string' && entry.number.trim())
        ? entry.number.trim()
        : identity.number;

    if (identity.role === 'student' && blocked.has(canonicalNumber)) {
        throw new CampusSsoError('当前学生身份未获准通过此入口登录', 403, 'CAMPUS_STUDENT_BLOCKED');
    }

    return { entry, canonicalNumber };
};

const doesClassRowMatchDescriptor = (row, gradeLevel, className) => {
    const targetGrade = stripParens(gradeLevel);
    const targetClassRaw = stripParens(className);
    if (!targetClassRaw) return false;

    const targetCombined = targetGrade && !targetClassRaw.startsWith(targetGrade)
        ? `${targetGrade}${targetClassRaw}`
        : targetClassRaw;

    const targetClassTail = targetGrade && targetClassRaw.startsWith(targetGrade)
        ? targetClassRaw.slice(targetGrade.length)
        : targetClassRaw;

    const rowCatalogGrade = stripParens(row.catalog_grade_name || row.grade_label || '');
    const rowCatalogClass = stripParens(row.catalog_class_name || '');
    const rowDisplay = stripParens(row.catalog_display_name || '');
    const rowTitle = stripParens(row.title || '');

    if (rowCatalogClass && rowCatalogGrade && targetGrade) {
        if (rowCatalogGrade === targetGrade && (rowCatalogClass === targetClassTail || rowCatalogClass === targetClassRaw)) {
            return true;
        }
    }

    if (rowDisplay && (rowDisplay === targetCombined || rowDisplay === targetClassRaw)) {
        return true;
    }

    if (rowTitle && (rowTitle === targetCombined || (targetGrade ? rowTitle === targetCombined : rowTitle === targetClassRaw))) {
        return true;
    }

    if (targetGrade && rowCatalogGrade === targetGrade && rowTitle) {
        const titleTail = rowTitle.startsWith(targetGrade) ? rowTitle.slice(targetGrade.length) : rowTitle;
        if (titleTail === targetClassTail) {
            return true;
        }
    }

    return false;
};

const resolveTargetClassForCampusStudent = (db, entry) => {
    const explicitCatalogCode = String(entry.catalog_code || entry.catalogCode || '').trim();
    if (explicitCatalogCode) {
        const byCatalog = db.prepare(`
            SELECT id, catalog_code, title, grade_label, tablet_session_mode
            FROM classes
            WHERE catalog_code = ?
            LIMIT 1
        `).get(explicitCatalogCode);
        if (byCatalog) {
            return byCatalog;
        }
        const catalogEntry = db.prepare(`
            SELECT display_name FROM school_class_catalog WHERE catalog_code = ? LIMIT 1
        `).get(explicitCatalogCode);
        const label = catalogEntry?.display_name || explicitCatalogCode;
        throw new CampusSsoError(
            `你所在的班级（${label}）暂未开通班级管理系统，请联系班主任开通`,
            404,
            'CLASS_NOT_CLAIMED'
        );
    }

    const gradeLevel = String(entry.grade_level || '').trim();
    const className = String(entry.class_name || '').trim();
    if (!className) {
        throw new CampusSsoError('开通名册缺少年级或班级，请联系管理员', 403, 'CAMPUS_CLASS_MISSING');
    }

    const candidates = db.prepare(`
        SELECT
            c.id,
            c.catalog_code,
            c.title,
            c.grade_label,
            c.tablet_session_mode,
            scc.grade_name AS catalog_grade_name,
            scc.class_name AS catalog_class_name,
            scc.display_name AS catalog_display_name
        FROM classes c
        LEFT JOIN school_class_catalog scc ON scc.catalog_code = c.catalog_code
        ORDER BY c.rowid ASC
    `).all();

    const matched = candidates.filter((row) => doesClassRowMatchDescriptor(row, gradeLevel, className));
    if (matched.length === 1) {
        return matched[0];
    }
    if (matched.length > 1) {
        throw new CampusSsoError(
            '检测到多个同名班级，请联系管理员在全校班级目录中明确绑定',
            409,
            'CAMPUS_CLASS_AMBIGUOUS'
        );
    }

    const label = gradeLevel && !compactText(className).startsWith(compactText(gradeLevel))
        ? `${gradeLevel}${className}`
        : className;
    throw new CampusSsoError(
        `你所在的班级（${label}）暂未开通班级管理系统，请联系班主任开通`,
        404,
        'CLASS_NOT_CLAIMED'
    );
};

const ticketHash = (ticket) => (
    crypto.createHash('sha256').update(String(ticket || ''), 'utf8').digest('hex')
);

const prepareCampusLogin = async (db, token, { nowMs = Date.now(), fetchImpl = fetch } = {}) => {
    const config = loadCampusSsoConfig();
    const identity = await verifyCampusPortalToken(token, config, { fetchImpl });
    lookupCampusRosterEntry(identity, config);

    const ts = Number(nowMs) || Date.now();
    const ticket = crypto.randomBytes(32).toString('base64url');

    db.transaction(() => {
        db.prepare('DELETE FROM campus_login_attempts WHERE expires_at_ms <= ?').run(ts);
        db.prepare(`
            INSERT INTO campus_login_attempts (ticket_hash, identity_json, expires_at_ms)
            VALUES (?, ?, ?)
        `).run(ticketHash(ticket), JSON.stringify(identity), ts + CONFIRM_TTL_MS);
    })();

    return { ticket, identity };
};

const getPendingCampusLogin = (db, ticket, nowMs = Date.now()) => {
    if (typeof ticket !== 'string' || !ticket.trim()) return null;
    const row = db.prepare(`
        SELECT identity_json, expires_at_ms
        FROM campus_login_attempts
        WHERE ticket_hash = ?
        LIMIT 1
    `).get(ticketHash(ticket.trim()));
    if (!row || Number(row.expires_at_ms) <= (Number(nowMs) || Date.now())) {
        return null;
    }
    try {
        const parsed = JSON.parse(row.identity_json);
        return isPlainObject(parsed) ? parsed : null;
    } catch (_) {
        return null;
    }
};

const resolveTeacherForCampusLogin = (db, { identity, entry, canonicalNumber, ensureClassForUser }) => {
    const schoolId = identity.schoolId;

    let binding = db.prepare(`
        SELECT id, school_id, external_id, number, role, local_user_id
        FROM campus_accounts
        WHERE school_id = ? AND external_id = ?
        LIMIT 1
    `).get(schoolId, identity.externalId);

    if (binding) {
        if (binding.role !== 'teacher' || binding.number !== canonicalNumber || !binding.local_user_id) {
            throw new CampusSsoError('原绑定教师身份需要核对，请联系管理员', 409, 'CAMPUS_BINDING_CONFLICT');
        }
        const user = db.prepare('SELECT id, username, email, role, created_at FROM users WHERE id = ? LIMIT 1').get(binding.local_user_id);
        if (!user || user.role !== 'user') {
            throw new CampusSsoError('教师账号状态或角色异常，请联系管理员', 403, 'CAMPUS_ACCOUNT_INVALID');
        }
        return user;
    }

    binding = db.prepare(`
        SELECT id, school_id, external_id, number, role, local_user_id
        FROM campus_accounts
        WHERE school_id = ? AND role = 'teacher' AND number = ?
        LIMIT 1
    `).get(schoolId, canonicalNumber);

    if (binding) {
        if (binding.external_id != null || !binding.local_user_id) {
            throw new CampusSsoError('教师中台身份与已有绑定冲突，请联系管理员', 409, 'CAMPUS_BINDING_CONFLICT');
        }
        const user = db.prepare('SELECT id, username, email, role, created_at FROM users WHERE id = ? LIMIT 1').get(binding.local_user_id);
        if (!user || user.role !== 'user') {
            throw new CampusSsoError('教师账号状态或角色异常，请联系管理员', 403, 'CAMPUS_ACCOUNT_INVALID');
        }
        const upd = db.prepare(`
            UPDATE campus_accounts
            SET external_id = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND external_id IS NULL
        `).run(identity.externalId, binding.id);
        if (upd.changes !== 1) {
            throw new CampusSsoError('教师中台身份已绑定，请重新从学校中控平台打开', 409, 'CAMPUS_BINDING_CONFLICT');
        }
        return user;
    }

    // First-time binding or new teacher provisioning
    const candidateUsernames = [];
    if (typeof entry.username === 'string' && entry.username.trim()) {
        candidateUsernames.push(entry.username.trim());
    }
    if (canonicalNumber) {
        candidateUsernames.push(canonicalNumber);
    }
    if (entry.uses_staff_id === true && identity.externalId) {
        candidateUsernames.push(identity.externalId);
    }

    let matchedUser = null;
    for (const candidate of candidateUsernames) {
        const rows = db.prepare(`
            SELECT id, username, email, role, created_at
            FROM users
            WHERE lower(trim(username)) = lower(?)
            LIMIT 2
        `).all(candidate);
        if (rows.length > 1) {
            throw new CampusSsoError('发现重名教师账号，请联系管理员核对', 409, 'CAMPUS_TEACHER_AMBIGUOUS');
        }
        if (rows.length === 1) {
            matchedUser = rows[0];
            break;
        }
    }

    if (matchedUser) {
        if (matchedUser.role !== 'user') {
            throw new CampusSsoError('教师账号角色不匹配，请联系管理员核对', 403, 'CAMPUS_ROLE_CONFLICT');
        }
        const alreadyBound = db.prepare(`
            SELECT id FROM campus_accounts
            WHERE school_id = ? AND local_user_id = ?
            LIMIT 1
        `).get(schoolId, matchedUser.id);
        if (alreadyBound) {
            throw new CampusSsoError('该教师账号已绑定其他校园中台身份，请联系管理员核对', 409, 'CAMPUS_BINDING_CONFLICT');
        }
    } else {
        let baseUsername = (typeof entry.username === 'string' && entry.username.trim())
            ? entry.username.trim().slice(0, 40)
            : `teacher_${canonicalNumber.slice(0, 32)}`;
        if (baseUsername.length < 3) {
            baseUsername = `teacher_${crypto.randomBytes(4).toString('hex')}`;
        }
        const taken = db.prepare('SELECT id FROM users WHERE lower(trim(username)) = lower(?) LIMIT 1').get(baseUsername);
        if (taken) {
            const digest = crypto.createHash('sha256').update(`${schoolId}:teacher:${identity.externalId}`).digest('hex').slice(0, 12);
            baseUsername = `cm_t_${digest}`;
        }
        const placeholderHash = `!campus-sso:${crypto.randomBytes(24).toString('hex')}`;
        const insertRes = db.prepare(`
            INSERT INTO users (username, password_hash, role, email)
            VALUES (?, ?, 'user', NULL)
        `).run(baseUsername, placeholderHash);
        matchedUser = db.prepare('SELECT id, username, email, role, created_at FROM users WHERE id = ? LIMIT 1').get(insertRes.lastInsertRowid);
        if (typeof ensureClassForUser === 'function') {
            ensureClassForUser(db, matchedUser.id, { title: `${identity.name}的班级` });
        }
    }

    db.prepare(`
        INSERT INTO campus_accounts (id, school_id, external_id, number, role, local_user_id, student_account_id)
        VALUES (?, ?, ?, ?, 'teacher', ?, NULL)
    `).run(
        `ca_${crypto.randomBytes(8).toString('hex')}`,
        schoolId,
        identity.externalId,
        canonicalNumber,
        matchedUser.id
    );

    const catalogCodes = Array.from(new Set([
        ...(typeof entry.catalog_code === 'string' && entry.catalog_code.trim() ? [entry.catalog_code.trim()] : []),
        ...(Array.isArray(entry.catalog_codes)
            ? entry.catalog_codes.map((c) => String(c || '').trim()).filter(Boolean)
            : [])
    ]));
    if (catalogCodes.length > 0) {
        db.prepare(`
            INSERT INTO school_staff_roles (teacher_id, role, scope_json)
            VALUES (?, 'homeroom_catalog', ?)
            ON CONFLICT(teacher_id, role) DO UPDATE SET scope_json = excluded.scope_json
        `).run(matchedUser.id, JSON.stringify({ catalogCodes }));
    }

    return matchedUser;
};

const resolveStudentAccountForCampusLogin = (db, { identity, entry, canonicalNumber, targetClass }) => {
    const schoolId = identity.schoolId;

    // 1) Existing campus binding by (school_id, external_id)
    let binding = db.prepare(`
        SELECT id, school_id, external_id, number, role, student_account_id
        FROM campus_accounts
        WHERE school_id = ? AND external_id = ?
        LIMIT 1
    `).get(schoolId, identity.externalId);

    if (binding) {
        if (binding.role !== 'student' || binding.number !== canonicalNumber || !binding.student_account_id) {
            throw new CampusSsoError('原绑定学生身份需要核对，请联系管理员', 409, 'CAMPUS_BINDING_CONFLICT');
        }
        return binding.student_account_id;
    }

    // 2) Pre-bound row by (school_id, 'student', canonicalNumber)
    binding = db.prepare(`
        SELECT id, school_id, external_id, number, role, student_account_id
        FROM campus_accounts
        WHERE school_id = ? AND role = 'student' AND number = ?
        LIMIT 1
    `).get(schoolId, canonicalNumber);

    if (binding) {
        if (binding.external_id != null || !binding.student_account_id) {
            throw new CampusSsoError('学生中台身份与已有绑定冲突，请联系管理员', 409, 'CAMPUS_BINDING_CONFLICT');
        }
        const upd = db.prepare(`
            UPDATE campus_accounts
            SET external_id = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND external_id IS NULL
        `).run(identity.externalId, binding.id);
        if (upd.changes !== 1) {
            throw new CampusSsoError('学生中台身份已绑定，请重新从学校中控平台打开', 409, 'CAMPUS_BINDING_CONFLICT');
        }
        return binding.student_account_id;
    }

    // 3) First-time match against targetClass enrollments & global student_accounts
    let matchedAccountId = null;

    const byStudentNoInClass = db.prepare(`
        SELECT sa.id AS account_id, sa.name, sa.student_no
        FROM class_enrollments ce
        INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
        WHERE ce.class_id = ? AND sa.student_no = ?
        LIMIT 2
    `).all(targetClass.id, canonicalNumber);

    if (byStudentNoInClass.length > 0) {
        if (byStudentNoInClass.length > 1 || normalizedName(byStudentNoInClass[0].name) !== identity.name) {
            throw new CampusSsoError('本班已有学号记录与中台姓名不一致，请联系班主任核对', 409, 'CAMPUS_STUDENT_CONFLICT');
        }
        matchedAccountId = byStudentNoInClass[0].account_id;
    }

    if (!matchedAccountId) {
        const classStudents = db.prepare(`
            SELECT ce.id AS enrollment_id, sa.id AS account_id, sa.name, sa.student_no
            FROM class_enrollments ce
            INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
            WHERE ce.class_id = ?
            ORDER BY ce.rowid ASC
        `).all(targetClass.id);

        const sameName = classStudents.filter((row) => normalizedName(row.name) === identity.name);
        if (sameName.length > 0) {
            if (entry.unique_name_in_class === true && sameName.length === 1) {
                const candidate = sameName[0];
                const candNo = candidate.student_no != null ? String(candidate.student_no).trim() : '';
                if (candNo && candNo !== canonicalNumber) {
                    throw new CampusSsoError('本班同名学生学号不一致，请联系班主任核对', 409, 'CAMPUS_STUDENT_CONFLICT');
                }
                matchedAccountId = candidate.account_id;
            } else {
                throw new CampusSsoError('本班发现同名学生档案，请联系班主任核对学号后重试', 409, 'CAMPUS_STUDENT_AMBIGUOUS');
            }
        }
    }

    if (!matchedAccountId) {
        const globalByNo = db.prepare(`
            SELECT id, name, student_no
            FROM student_accounts
            WHERE student_no = ?
            LIMIT 1
        `).get(canonicalNumber);
        if (globalByNo) {
            if (normalizedName(globalByNo.name) !== identity.name) {
                throw new CampusSsoError('已有学号档案与中台姓名不一致，请联系管理员核对', 409, 'CAMPUS_STUDENT_CONFLICT');
            }
            matchedAccountId = globalByNo.id;
        }
    }

    if (matchedAccountId) {
        const alreadyBound = db.prepare(`
            SELECT id FROM campus_accounts
            WHERE school_id = ? AND student_account_id = ?
            LIMIT 1
        `).get(schoolId, matchedAccountId);
        if (alreadyBound) {
            throw new CampusSsoError('该学生档案已绑定其他校园中台身份，请联系管理员核对', 409, 'CAMPUS_BINDING_CONFLICT');
        }
        if (targetClass.catalog_code) {
            db.prepare('UPDATE student_accounts SET last_sso_catalog_code = ? WHERE id = ?')
                .run(targetClass.catalog_code, matchedAccountId);
        }
    } else {
        matchedAccountId = `acc_campus_${crypto.randomBytes(6).toString('hex')}`;
        db.prepare(`
            INSERT INTO student_accounts (id, student_no, name, must_change_pin, last_sso_catalog_code)
            VALUES (?, ?, ?, 0, ?)
        `).run(
            matchedAccountId,
            canonicalNumber,
            identity.name,
            targetClass.catalog_code || null
        );
    }

    db.prepare(`
        INSERT INTO campus_accounts (id, school_id, external_id, number, role, local_user_id, student_account_id)
        VALUES (?, ?, ?, ?, 'student', NULL, ?)
    `).run(
        `ca_${crypto.randomBytes(8).toString('hex')}`,
        schoolId,
        identity.externalId,
        canonicalNumber,
        matchedAccountId
    );

    return matchedAccountId;
};

/**
 * Atomically consume one-time confirmation ticket, bind/create campus account, and resolve landing session.
 * Unlisted/unclaimed students in an existing class enter status='pending' (homeroom pending pool).
 */
const consumeAndResolveCampusLogin = ({
    db,
    ticket,
    nowMs = Date.now(),
    generateToken,
    createStudentSession,
    ensureClassForUser
}) => {
    if (typeof ticket !== 'string' || !ticket.trim()) {
        throw new CampusSsoError('登录确认已失效，请从学校中控平台重新打开班级管理系统', 401, 'CAMPUS_TICKET_INVALID');
    }

    const ts = Number(nowMs) || Date.now();
    const config = loadCampusSsoConfig();

    const resolution = db.transaction(() => {
        const tHash = ticketHash(ticket.trim());
        const attemptRow = db.prepare(`
            SELECT identity_json, expires_at_ms
            FROM campus_login_attempts
            WHERE ticket_hash = ?
            LIMIT 1
        `).get(tHash);

        const deleted = db.prepare(`
            DELETE FROM campus_login_attempts
            WHERE ticket_hash = ? AND expires_at_ms > ?
        `).run(tHash, ts);

        if (!attemptRow || deleted.changes !== 1) {
            throw new CampusSsoError('登录确认已失效，请从学校中控平台重新打开班级管理系统', 401, 'CAMPUS_TICKET_INVALID');
        }

        let identity;
        try {
            identity = JSON.parse(attemptRow.identity_json);
        } catch (_) {
            identity = null;
        }
        if (!isPlainObject(identity) || !identity.externalId || !identity.number || !identity.name) {
            throw new CampusSsoError('登录确认已失效，请从学校中控平台重新打开班级管理系统', 401, 'CAMPUS_TICKET_INVALID');
        }

        const { entry, canonicalNumber } = lookupCampusRosterEntry(identity, config);

        if (identity.role === 'teacher') {
            const user = resolveTeacherForCampusLogin(db, {
                identity,
                entry,
                canonicalNumber,
                ensureClassForUser
            });
            db.prepare('UPDATE users SET last_login = CURRENT_TIMESTAMP WHERE id = ?').run(user.id);
            const accessToken = generateToken(user, { authSource: 'campus_sso' });
            return {
                ok: true,
                role: 'teacher',
                user,
                accessToken
            };
        }

        const targetClass = resolveTargetClassForCampusStudent(db, entry);
        const studentAccountId = resolveStudentAccountForCampusLogin(db, {
            identity,
            entry,
            canonicalNumber,
            targetClass
        });

        const existingEnrollment = db.prepare(`
            SELECT id, status, pin_hash
            FROM class_enrollments
            WHERE class_id = ? AND student_account_id = ?
            LIMIT 1
        `).get(targetClass.id, studentAccountId);

        if (existingEnrollment) {
            if (existingEnrollment.status === 'active') {
                const session = createStudentSession({
                    db,
                    studentAccountId,
                    enrollmentId: existingEnrollment.id,
                    classId: targetClass.id,
                    sessionMode: targetClass.tablet_session_mode || 'personal',
                    authMethod: 'campus_sso',
                    pinHash: existingEnrollment.pin_hash || null,
                    nowMs: ts
                });
                return {
                    ok: true,
                    role: 'student',
                    status: 'authenticated',
                    classId: targetClass.id,
                    className: targetClass.title,
                    enrollmentId: existingEnrollment.id,
                    session
                };
            }

            if (existingEnrollment.status === 'pending') {
                return {
                    ok: true,
                    role: 'student',
                    status: 'pending_approval',
                    classId: targetClass.id,
                    className: targetClass.title,
                    enrollmentId: existingEnrollment.id
                };
            }

            throw new CampusSsoError('该学生在本班已归档，请联系班主任核对', 403, 'CAMPUS_ENROLLMENT_ARCHIVED');
        }

        // First visit to this class without an enrollment record -> homeroom pending-approval pool
        const pendingEnrollmentId = `enr_campus_${crypto.randomBytes(6).toString('hex')}`;
        const pendingProfile = {
            source: 'campus_sso',
            campusSchoolId: identity.schoolId,
            campusExternalId: identity.externalId,
            studentNo: canonicalNumber,
            hasName: true,
            hasZizai: true,
            hasPenalty: true,
            hasBalance: true,
            hasStudentNo: true
        };
        db.prepare(`
            INSERT INTO class_enrollments (
                id, class_id, student_account_id, status,
                zizai, penalty, balance,
                pin_hash, must_change_pin,
                profile_json, avatar_json
            ) VALUES (?, ?, ?, 'pending', 0, 0, 0, NULL, 0, ?, '{}')
        `).run(
            pendingEnrollmentId,
            targetClass.id,
            studentAccountId,
            JSON.stringify(pendingProfile)
        );

        return {
            ok: true,
            role: 'student',
            status: 'pending_approval',
            classId: targetClass.id,
            className: targetClass.title,
            enrollmentId: pendingEnrollmentId
        };
    })();

    return resolution;
};

module.exports = {
    CONFIRM_TTL_MS,
    DEFAULT_CONFIG_FILE,
    CAMPUS_CONFIRM_COOKIE_NAME,
    CampusSsoError,
    normalizedName,
    compactText,
    getCampusSsoConfigFile,
    isCampusSsoAllowHttp,
    loadCampusSsoConfig,
    verifyCampusPortalToken,
    lookupCampusRosterEntry,
    resolveTargetClassForCampusStudent,
    prepareCampusLogin,
    getPendingCampusLogin,
    consumeAndResolveCampusLogin
};
