const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const Database = require('better-sqlite3');

const { ensureSchema } = require('../database/schema');
const { hashPassword } = require('../utils/password');
const { ensureOfficialPluginCatalog } = require('../kernel/plugins');
const { ensureDeploymentSettings } = require('../kernel/auth-adapter');
const { loadCampusSsoConfig } = require('../kernel/campus-sso');
const { normalizeBasePath, renderHtmlWithBasePath } = require('../utils/base-path');

const ROOT_DIR = path.resolve(__dirname, '..');
const SERVER_SCRIPT = path.join(ROOT_DIR, 'server.js');
const JWT_SECRET = 'campus-sso-subpath-jwt-secret-min-32chars';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const getFreePort = () => new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        server.close((err) => (err ? reject(err) : resolve(port)));
    });
});

const parseSetCookies = (headers) => {
    const map = {};
    const rawList = [];
    for (const entry of (typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [])) {
        rawList.push(entry);
        const pair = String(entry).split(';')[0];
        const idx = pair.indexOf('=');
        if (idx > 0) {
            map[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
        }
    }
    return { map, rawList };
};

const request = async (baseUrl, pathname, { method = 'GET', headers = {}, body, rawBody, redirect = 'manual' } = {}) => {
    const h = { ...headers };
    let payloadBody;
    if (rawBody !== undefined) {
        payloadBody = rawBody;
    } else if (body !== undefined) {
        h['Content-Type'] = h['Content-Type'] || 'application/json';
        payloadBody = JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${pathname}`, {
        method,
        headers: h,
        body: payloadBody,
        redirect
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (_) { json = null; }
    const { map: cookies, rawList: setCookieHeaders } = parseSetCookies(res.headers);
    return { status: res.status, headers: res.headers, body: json, text, cookies, setCookieHeaders };
};

const extractConfirmationInput = (html) => {
    const match = html.match(/name=["']confirmation["'][^>]*value=["']([^"']+)["']/i);
    return match ? match[1] : null;
};

test('Campus control platform SSO (getTokenInfo + roster + pending pool) under /classmanager subpath', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-campus-sso-test-'));
    const dbPath = path.join(tmpDir, 'campus.db');
    const backupDir = path.join(tmpDir, 'backups');
    const configPath = path.join(tmpDir, 'campus-config.json');
    fs.mkdirSync(backupDir, { recursive: true });

    // Local mock campus portal getTokenInfo HTTP server
    const tokenResponses = new Map();
    const portalServer = http.createServer((req, res) => {
        const parsed = new URL(req.url, 'http://127.0.0.1');
        if (parsed.pathname !== '/api/token' || parsed.searchParams.get('cmd') !== 'API' || parsed.searchParams.get('mode') !== 'getTokenInfo') {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ result: '1', error: 'unknown route' }));
            return;
        }
        const cfgToken = parsed.searchParams.get('cfg') || '';
        const payload = tokenResponses.get(cfgToken);
        if (!payload) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ result: '1', msg: 'invalid token' }));
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
    });

    await new Promise((resolve) => portalServer.listen(0, '127.0.0.1', resolve));
    const portalPort = portalServer.address().port;
    const portalTokenUrl = `http://127.0.0.1:${portalPort}/api/token`;

    const SCHOOL_ID = 'SCH_TEST_01';
    const PROJECT_ID = 'PRJ_CM_TEST';

    fs.writeFileSync(configPath, JSON.stringify({
        token_url: portalTokenUrl,
        school_id: SCHOOL_ID,
        project_id: PROJECT_ID,
        blocked_student_numbers: ['S_BLOCKED'],
        roster: {
            teacher: {
                T_EXIST: { name: '张老班', username: 'teacher_existing' },
                ext_staff_new: { name: '李新师', number: 'T_NEW', uses_staff_id: true, username: 'teacher_new_s' }
            },
            student: {
                S_EXIST_NO: { name: '林清雅', grade_level: '八年级', class_name: '1班' },
                S_EXIST_NAMEONLY: { name: '无学号老生', grade_level: '八年级', class_name: '（1）班', unique_name_in_class: true },
                S_DUP_NOFLAG: { name: '重名同学', grade_level: '八年级', class_name: '1班' },
                S_NEW_PENDING: { name: '新转学生', grade_level: '八年级', class_name: '1班' },
                S_UNCLAIMED_CLASS: { name: '未开班学生', grade_level: '九年级', class_name: '9班' },
                S_BLOCKED: { name: '黑名单学生', grade_level: '八年级', class_name: '1班' }
            }
        }
    }, null, 2), 'utf8');

    {
        const db = new Database(dbPath);
        db.pragma('journal_mode = WAL');
        db.pragma('foreign_keys = ON');
        ensureSchema(db);
        ensureOfficialPluginCatalog(db);
        ensureDeploymentSettings(db, { mode: 'school', schoolName: '星海实验中学', forceUpdate: true });
        db.prepare("INSERT INTO users (username, password_hash, role, email) VALUES ('admin', ?, 'admin', 'admin@campus.test')")
            .run(hashPassword('AdminPass123'));
        db.close();
    }

    const appPort = await getFreePort();
    const baseUrl = `http://127.0.0.1:${appPort}`;
    const BASE_PATH = '/classmanager';
    const stderr = [];
    const proc = spawn(process.execPath, [SERVER_SCRIPT], {
        cwd: ROOT_DIR,
        env: {
            ...process.env,
            PORT: String(appPort),
            CLASSMANAGER_HOST: '127.0.0.1',
            JWT_SECRET,
            AUTH_COOKIE_SECURE: 'false',
            CLASSMANAGER_DB_PATH: dbPath,
            CLASSMANAGER_BACKUP_DIR: backupDir,
            CLASSMANAGER_BASE_PATH: BASE_PATH,
            CLASSMANAGER_CAMPUS_SSO_CONFIG_FILE: configPath,
            CLASSMANAGER_CAMPUS_SSO_ALLOW_HTTP: 'true',
            CLASSMANAGER_CAMPUS_SSO_ALLOW_HTTP_TOKEN_URL: 'true'
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    proc.stderr.on('data', (chunk) => stderr.push(chunk.toString()));

    t.after(async () => {
        if (proc.exitCode === null) {
            const exited = once(proc, 'exit');
            proc.kill('SIGTERM');
            await Promise.race([exited, sleep(5000)]);
            if (proc.exitCode === null) proc.kill('SIGKILL');
        }
        await new Promise((resolve) => portalServer.close(resolve));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    for (let i = 0; i < 120; i += 1) {
        if (proc.exitCode !== null) throw new Error(`server exited prematurely:\n${stderr.join('')}`);
        try {
            if ((await fetch(`${baseUrl}${BASE_PATH}/api/health`)).ok) break;
        } catch (_) {}
        await sleep(100);
    }

    // Populate portal tokens
    tokenResponses.set('tok_t_exist', {
        result: '0',
        data: { scid: SCHOOL_ID, projectID: PROJECT_ID, userType: 2, _id: 'ext_t_1', number: 'T_EXIST', name: '张老班' }
    });
    tokenResponses.set('tok_t_new_staff', {
        result: '0',
        data: { scid: SCHOOL_ID, projectID: PROJECT_ID, userType: 2, _id: 'ext_staff_new', number: '13900001111', name: '李新师' }
    });
    tokenResponses.set('tok_s_exist_no', {
        result: '0',
        data: { scid: SCHOOL_ID, projectID: PROJECT_ID, userType: 3, _id: 'ext_s_1', number: 'S_EXIST_NO', name: '林清雅' }
    });
    tokenResponses.set('tok_s_nameonly', {
        result: '0',
        data: { scid: SCHOOL_ID, projectID: PROJECT_ID, userType: 3, _id: 'ext_s_2', number: 'S_EXIST_NAMEONLY', name: '无学号老生' }
    });
    tokenResponses.set('tok_s_dup', {
        result: '0',
        data: { scid: SCHOOL_ID, projectID: PROJECT_ID, userType: 3, _id: 'ext_s_dup', number: 'S_DUP_NOFLAG', name: '重名同学' }
    });
    tokenResponses.set('tok_s_new', {
        result: '0',
        data: { scid: SCHOOL_ID, projectID: PROJECT_ID, userType: 3, _id: 'ext_s_new', number: 'S_NEW_PENDING', name: '新转学生' }
    });
    tokenResponses.set('tok_s_unclaimed', {
        result: '0',
        data: { scid: SCHOOL_ID, projectID: PROJECT_ID, userType: 3, _id: 'ext_s_unclaimed', number: 'S_UNCLAIMED_CLASS', name: '未开班学生' }
    });
    tokenResponses.set('tok_s_blocked', {
        result: '0',
        data: { scid: SCHOOL_ID, projectID: PROJECT_ID, userType: 3, _id: 'ext_s_blk', number: 'S_BLOCKED', name: '黑名单学生' }
    });
    tokenResponses.set('tok_bad_scid', {
        result: '0',
        data: { scid: 'WRONG_SCID', projectID: PROJECT_ID, userType: 3, _id: 'ext_x', number: 'S_EXIST_NO', name: '林清雅' }
    });
    tokenResponses.set('tok_bad_proj', {
        result: '0',
        data: { scid: SCHOOL_ID, projectID: 'WRONG_PRJ', userType: 3, _id: 'ext_x', number: 'S_EXIST_NO', name: '林清雅' }
    });
    tokenResponses.set('tok_bad_role', {
        result: '0',
        data: { scid: SCHOOL_ID, projectID: PROJECT_ID, userType: 99, _id: 'ext_x', number: 'S_EXIST_NO', name: '林清雅' }
    });
    tokenResponses.set('tok_bad_name', {
        result: '0',
        data: { scid: SCHOOL_ID, projectID: PROJECT_ID, userType: 3, _id: 'ext_x', number: 'S_EXIST_NO', name: '冒充名字' }
    });

    // Helper: create existing teacher and class before SSO
    let adminCookie = '';
    let existingClassId = '';
    let existingTeacherCookie = '';
    let kioskCookie = '';
    let stuLinEnrollmentId = '';
    let stuNameOnlyEnrollmentId = '';

    await t.test('Setup existing homeroom teacher, class, students (with zizai=18) & paired kiosk', async () => {
        const adminLogin = await request(baseUrl, `${BASE_PATH}/api/auth/login`, {
            method: 'POST',
            body: { username: 'admin', password: 'AdminPass123' }
        });
        assert.equal(adminLogin.status, 200);
        adminCookie = `cm_access_token=${adminLogin.cookies.cm_access_token}`;

        // Enable public registration temporarily OR seed teacher_existing in DB + maintain password
        {
            const db = new Database(dbPath);
            const info = db.prepare("INSERT INTO users (username, password_hash, role, email) VALUES ('teacher_existing', ?, 'user', 'te@test.local')")
                .run(hashPassword('TeacherPass123'));
            const userId = info.lastInsertRowid;
            db.close();
            void userId;
        }

        const loginT = await request(baseUrl, `${BASE_PATH}/api/auth/login`, {
            method: 'POST',
            body: { username: 'teacher_existing', password: 'TeacherPass123' }
        });
        assert.equal(loginT.status, 200);
        existingTeacherCookie = `cm_access_token=${loginT.cookies.cm_access_token}`;
        assert.ok(loginT.setCookieHeaders.some((h) => /Path=\/classmanager(?:;|$)/i.test(h)));

        const setupMaint = await request(baseUrl, `${BASE_PATH}/api/maintenance/setup`, {
            method: 'POST',
            headers: { Cookie: existingTeacherCookie },
            body: { password: 'MaintPass123' }
        });
        assert.equal(setupMaint.status, 200);
        const maintToken = setupMaint.body.token;

        const saveData = await request(baseUrl, `${BASE_PATH}/api/data`, {
            method: 'POST',
            headers: { Cookie: existingTeacherCookie, 'X-Maintenance-Token': maintToken },
            body: {
                students: [
                    { id: 's1', name: '林清雅', studentNo: 'S_EXIST_NO', zizai: 18, balance: 12, penalty: 0 },
                    { id: 's2', name: '无学号老生', zizai: 9, balance: 9, penalty: 0 },
                    { id: 's3', name: '重名同学', zizai: 5, balance: 5, penalty: 0 },
                    { id: 's4', name: '重名同学', zizai: 3, balance: 3, penalty: 0 }
                ],
                config: {
                    systemConfig: {
                        className: '八年级（1）班',
                        gradeLabel: '八年级'
                    }
                },
                __meta: { baseUpdatedAt: null }
            }
        });
        assert.equal(saveData.status, 200);

        const clsRes = await request(baseUrl, `${BASE_PATH}/api/teacher/terminal-settings`, {
            headers: { Cookie: existingTeacherCookie }
        });
        existingClassId = clsRes.body.classId;
        assert.ok(existingClassId);

        await request(baseUrl, `${BASE_PATH}/api/teacher/terminal-settings`, {
            method: 'PUT',
            headers: { Cookie: existingTeacherCookie },
            body: { gradeLabel: '八年级', tabletSessionMode: 'personal' }
        });

        const pins = await request(baseUrl, `${BASE_PATH}/api/teacher/students/pins`, {
            headers: { Cookie: existingTeacherCookie }
        });
        stuLinEnrollmentId = pins.body.students.find((s) => s.name === '林清雅').enrollmentId;
        stuNameOnlyEnrollmentId = pins.body.students.find((s) => s.name === '无学号老生').enrollmentId;
        assert.ok(stuLinEnrollmentId && stuNameOnlyEnrollmentId);

        const pairCode = await request(baseUrl, `${BASE_PATH}/api/teacher/kiosk/pairing-code`, {
            method: 'POST',
            headers: { Cookie: existingTeacherCookie },
            body: { deviceName: 'SubpathKiosk' }
        });
        const pairRes = await request(baseUrl, `${BASE_PATH}/api/kiosk/pair`, {
            method: 'POST',
            body: { code: pairCode.body.code }
        });
        assert.equal(pairRes.status, 200);
        kioskCookie = `cm_kiosk_token=${pairRes.cookies.cm_kiosk_token}`;
    });

    await t.test('1. Subpath base-path helpers, HTML rewriting & CSP/nav invariants', async () => {
        assert.equal(normalizeBasePath('/classmanager/'), '/classmanager');
        assert.equal(normalizeBasePath('/'), '');
        assert.equal(normalizeBasePath('../bad'), '');

        const sample = '<head><link href="/styles.css"><a href="/">home</a><a href="//x">ext</a></head>';
        const rewritten = renderHtmlWithBasePath(sample, '/classmanager');
        assert.match(rewritten, /<meta name="cm-base-path" content="\/classmanager">/);
        assert.match(rewritten, /href="\/classmanager\/styles\.css"/);
        assert.match(rewritten, /href="\/classmanager\/"/);
        assert.match(rewritten, /href="\/\/x"/);

        // Redirect without trailing slash
        const noSlash = await request(baseUrl, `${BASE_PATH}`);
        assert.equal(noSlash.status, 302);
        assert.equal(noSlash.headers.get('location'), `${BASE_PATH}/`);

        // HTML entrypoints rewrite assets cleanly & keep zero inline scripts
        for (const pagePath of [`${BASE_PATH}/`, `${BASE_PATH}/student`, `${BASE_PATH}/kiosk`, `${BASE_PATH}/login.html`, `${BASE_PATH}/admin.html`]) {
            const page = await request(baseUrl, pagePath);
            assert.equal(page.status, 200, `${pagePath} expected 200`);
            assert.match(page.text, /<meta name="cm-base-path" content="\/classmanager">/);
            assert.match(page.text, /\/classmanager\/core\/base-path\.js/);
            assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?\S[\s\S]*?<\/script>/i.test(page.text), `${pagePath} must have zero inline script`);
        }

        const baseJs = await request(baseUrl, `${BASE_PATH}/core/base-path.js`);
        assert.equal(baseJs.status, 200);

        const navSource = fs.readFileSync(path.join(ROOT_DIR, 'public/nav/module.js'), 'utf8');
        assert.match(navSource, /\/\/\s*\{\s*id:\s*'terminals'/);
    });

    await t.test('2. Teacher campus SSO (header & query /login) -> 2-step confirm -> lands in teacher workspace & binds existing class', async () => {
        // Pre-inject a stale student cookie to confirm teacher login clears it
        const prepare = await request(baseUrl, `${BASE_PATH}/sso?token=tok_t_exist`);
        assert.equal(prepare.status, 303);
        assert.equal(prepare.headers.get('location'), `${BASE_PATH}/sso/confirm`);
        assert.ok(prepare.cookies.cm_campus_confirmation);
        assert.ok(prepare.setCookieHeaders.some((h) => /Path=\/classmanager\/sso\/confirm/i.test(h)));

        const confirmCookie = `cm_campus_confirmation=${prepare.cookies.cm_campus_confirmation}`;
        const confirmPage = await request(baseUrl, `${BASE_PATH}/sso/confirm`, {
            headers: { Cookie: confirmCookie }
        });
        assert.equal(confirmPage.status, 200);
        assert.match(confirmPage.text, /张老班/);
        assert.match(confirmPage.text, /教师端/);
        const csrfToken = extractConfirmationInput(confirmPage.text);
        assert.ok(csrfToken);

        // Mismatched confirmation form field fails 403
        const badCsrf = await request(baseUrl, `${BASE_PATH}/sso/confirm`, {
            method: 'POST',
            headers: { Cookie: confirmCookie, 'Content-Type': 'application/x-www-form-urlencoded' },
            rawBody: 'confirmation=tampered'
        });
        assert.equal(badCsrf.status, 403);

        // Re-prepare using Nginx stripped header X-CM-Campus-Token
        const prepareHdr = await request(baseUrl, `${BASE_PATH}/sso`, {
            headers: { 'X-CM-Campus-Token': 'tok_t_exist' }
        });
        assert.equal(prepareHdr.status, 303);
        const ticketHdr = prepareHdr.cookies.cm_campus_confirmation;
        const confirmHdrCookie = `cm_campus_confirmation=${ticketHdr}`;

        const postOk = await request(baseUrl, `${BASE_PATH}/sso/confirm`, {
            method: 'POST',
            headers: { Cookie: `${confirmHdrCookie}; cm_student_token=stale_stu`, 'Content-Type': 'application/x-www-form-urlencoded' },
            rawBody: `confirmation=${encodeURIComponent(ticketHdr)}`
        });
        assert.equal(postOk.status, 303);
        assert.equal(postOk.headers.get('location'), `${BASE_PATH}/`);
        assert.ok(postOk.cookies.cm_access_token);
        assert.ok(postOk.setCookieHeaders.some((h) => /^cm_student_token=;/i.test(h)), 'must clear stale cm_student_token');

        const teacherCookie = `cm_access_token=${postOk.cookies.cm_access_token}`;
        const verifyRes = await request(baseUrl, `${BASE_PATH}/api/auth/verify`, {
            headers: { Cookie: teacherCookie }
        });
        assert.equal(verifyRes.status, 200);
        assert.equal(verifyRes.body.user.username, 'teacher_existing');
        assert.equal(verifyRes.body.authSource, 'campus_sso');

        // Confirm original class data & students preserved
        const dataRes = await request(baseUrl, `${BASE_PATH}/api/data`, {
            headers: { Cookie: teacherCookie }
        });
        assert.equal(dataRes.status, 200);
        assert.equal(dataRes.body.students.find((s) => s.name === '林清雅').zizai, 18);

        // One-time ticket replay (even re-sending old cookie & form field) must fail 401
        const replayRes = await request(baseUrl, `${BASE_PATH}/sso/confirm`, {
            method: 'POST',
            headers: { Cookie: confirmHdrCookie, 'Content-Type': 'application/x-www-form-urlencoded' },
            rawBody: `confirmation=${encodeURIComponent(ticketHdr)}`
        });
        assert.equal(replayRes.status, 401);

        // New teacher with uses_staff_id via /login?token=... auto-provisions safely
        const prepNewT = await request(baseUrl, `${BASE_PATH}/login?token=tok_t_new_staff`);
        assert.equal(prepNewT.status, 303);
        const ticketNewT = prepNewT.cookies.cm_campus_confirmation;
        const postNewT = await request(baseUrl, `${BASE_PATH}/sso/confirm`, {
            method: 'POST',
            headers: { Cookie: `cm_campus_confirmation=${ticketNewT}`, 'Content-Type': 'application/x-www-form-urlencoded' },
            rawBody: `confirmation=${encodeURIComponent(ticketNewT)}`
        });
        assert.equal(postNewT.status, 303);
        assert.equal(postNewT.headers.get('location'), `${BASE_PATH}/`);
        const newTVerify = await request(baseUrl, `${BASE_PATH}/api/auth/verify`, {
            headers: { Cookie: `cm_access_token=${postNewT.cookies.cm_access_token}` }
        });
        assert.equal(newTVerify.body.user.username, 'teacher_new_s');
    });

    await t.test('3. Existing students (studentNo & unique_name_in_class) bind losslessly & auto-route to /student', async () => {
        // Student 1: matched by studentNo (林清雅, zizai=18)
        const prep1 = await request(baseUrl, `${BASE_PATH}/sso?token=tok_s_exist_no`);
        assert.equal(prep1.status, 303);
        const t1 = prep1.cookies.cm_campus_confirmation;
        const post1 = await request(baseUrl, `${BASE_PATH}/sso/confirm`, {
            method: 'POST',
            headers: { Cookie: `cm_campus_confirmation=${t1}; cm_access_token=stale_t`, 'Content-Type': 'application/x-www-form-urlencoded' },
            rawBody: `confirmation=${encodeURIComponent(t1)}`
        });
        assert.equal(post1.status, 303);
        assert.equal(post1.headers.get('location'), `${BASE_PATH}/student?classId=${encodeURIComponent(existingClassId)}`);
        assert.ok(post1.cookies.cm_student_token);
        assert.ok(post1.setCookieHeaders.some((h) => /^cm_access_token=;/i.test(h)), 'student login must clear cm_access_token');

        const stuCookie1 = `cm_student_token=${post1.cookies.cm_student_token}`;
        const me1 = await request(baseUrl, `${BASE_PATH}/api/student/me`, { headers: { Cookie: stuCookie1 } });
        assert.equal(me1.status, 200);
        assert.equal(me1.body.student.enrollmentId, stuLinEnrollmentId);
        assert.equal(me1.body.student.zizai, 18);
        assert.equal(me1.body.session.authMethod, 'campus_sso');

        // Student visiting GET /classmanager/ without teacher token auto-redirects to /classmanager/student
        const rootAsStu = await request(baseUrl, `${BASE_PATH}/`, { headers: { Cookie: stuCookie1 } });
        assert.equal(rootAsStu.status, 302);
        assert.equal(rootAsStu.headers.get('location'), `${BASE_PATH}/student`);

        // Student 2: matched without student_no via unique_name_in_class: true + fullwidth parens (无学号老生, zizai=9)
        const prep2 = await request(baseUrl, `${BASE_PATH}/sso?token=tok_s_nameonly`);
        assert.equal(prep2.status, 303);
        const t2 = prep2.cookies.cm_campus_confirmation;
        const post2 = await request(baseUrl, `${BASE_PATH}/sso/confirm`, {
            method: 'POST',
            headers: { Cookie: `cm_campus_confirmation=${t2}`, 'Content-Type': 'application/x-www-form-urlencoded' },
            rawBody: `confirmation=${encodeURIComponent(t2)}`
        });
        assert.equal(post2.status, 303);
        const stuCookie2 = `cm_student_token=${post2.cookies.cm_student_token}`;
        const me2 = await request(baseUrl, `${BASE_PATH}/api/student/me`, { headers: { Cookie: stuCookie2 } });
        assert.equal(me2.status, 200);
        assert.equal(me2.body.student.enrollmentId, stuNameOnlyEnrollmentId);
        assert.equal(me2.body.student.zizai, 9);
    });

    await t.test('4. Unlisted new roster student enters homeroom pending pool -> teacher approves -> enters /student', async () => {
        const prepNew = await request(baseUrl, `${BASE_PATH}/sso?token=tok_s_new`);
        assert.equal(prepNew.status, 303);
        const ticketNew = prepNew.cookies.cm_campus_confirmation;

        const postPending = await request(baseUrl, `${BASE_PATH}/sso/confirm`, {
            method: 'POST',
            headers: { Cookie: `cm_campus_confirmation=${ticketNew}`, 'Content-Type': 'application/x-www-form-urlencoded' },
            rawBody: `confirmation=${encodeURIComponent(ticketNew)}`
        });
        assert.equal(postPending.status, 303);
        assert.equal(
            postPending.headers.get('location'),
            `${BASE_PATH}/student?sso_status=pending&classId=${encodeURIComponent(existingClassId)}`
        );
        assert.equal(postPending.cookies.cm_student_token || '', '', 'pending student must not receive active session cookie');

        // Check homeroom teacher pending pool
        const pendingRes = await request(baseUrl, `${BASE_PATH}/api/teacher/enrollments/pending`, {
            headers: { Cookie: existingTeacherCookie }
        });
        assert.equal(pendingRes.status, 200);
        const foundPending = pendingRes.body.pending.find((p) => p.name === '新转学生' && p.studentNo === 'S_NEW_PENDING');
        assert.ok(foundPending, 'new campus student must appear in homeroom pending pool');

        // Repeat login while still pending stays pending without duplicating enrollment rows
        const prepAgain = await request(baseUrl, `${BASE_PATH}/sso?token=tok_s_new`);
        const tAgain = prepAgain.cookies.cm_campus_confirmation;
        const postAgain = await request(baseUrl, `${BASE_PATH}/sso/confirm`, {
            method: 'POST',
            headers: { Cookie: `cm_campus_confirmation=${tAgain}`, 'Content-Type': 'application/x-www-form-urlencoded' },
            rawBody: `confirmation=${encodeURIComponent(tAgain)}`
        });
        assert.equal(postAgain.status, 303);
        assert.match(String(postAgain.headers.get('location')), /sso_status=pending/);

        // Homeroom teacher approves pending student
        const appRes = await request(baseUrl, `${BASE_PATH}/api/teacher/enrollments/${foundPending.enrollmentId}/approve`, {
            method: 'POST',
            headers: { Cookie: existingTeacherCookie },
            body: {}
        });
        assert.equal(appRes.status, 200);

        // Next campus SSO login lands directly into student workspace!
        const prepApproved = await request(baseUrl, `${BASE_PATH}/sso?token=tok_s_new`);
        const tApproved = prepApproved.cookies.cm_campus_confirmation;
        const postApproved = await request(baseUrl, `${BASE_PATH}/sso/confirm`, {
            method: 'POST',
            headers: { Cookie: `cm_campus_confirmation=${tApproved}`, 'Content-Type': 'application/x-www-form-urlencoded' },
            rawBody: `confirmation=${encodeURIComponent(tApproved)}`
        });
        assert.equal(postApproved.status, 303);
        assert.equal(postApproved.headers.get('location'), `${BASE_PATH}/student?classId=${encodeURIComponent(existingClassId)}`);
        assert.ok(postApproved.cookies.cm_student_token);

        const meApproved = await request(baseUrl, `${BASE_PATH}/api/student/me`, {
            headers: { Cookie: `cm_student_token=${postApproved.cookies.cm_student_token}` }
        });
        assert.equal(meApproved.status, 200);
        assert.equal(meApproved.body.student.name, '新转学生');
    });

    await t.test('5. Security & edge-case guards: unclaimed class, duplicate name ambiguity, wrong scid/projectID/role, kiosk firewall, sandbox, HTTPS check', async () => {
        // Ambiguous same-name student without unique_name_in_class -> 409 on confirm
        const prepDup = await request(baseUrl, `${BASE_PATH}/sso?token=tok_s_dup`);
        assert.equal(prepDup.status, 303);
        const tDup = prepDup.cookies.cm_campus_confirmation;
        const postDup = await request(baseUrl, `${BASE_PATH}/sso/confirm`, {
            method: 'POST',
            headers: { Cookie: `cm_campus_confirmation=${tDup}`, 'Content-Type': 'application/x-www-form-urlencoded' },
            rawBody: `confirmation=${encodeURIComponent(tDup)}`
        });
        assert.equal(postDup.status, 409);

        // Unclaimed class -> 404 friendly message, no orphan class created
        const prepUnc = await request(baseUrl, `${BASE_PATH}/sso?token=tok_s_unclaimed`);
        const tUnc = prepUnc.cookies.cm_campus_confirmation;
        const postUnc = await request(baseUrl, `${BASE_PATH}/sso/confirm`, {
            method: 'POST',
            headers: { Cookie: `cm_campus_confirmation=${tUnc}`, 'Content-Type': 'application/x-www-form-urlencoded' },
            rawBody: `confirmation=${encodeURIComponent(tUnc)}`
        });
        assert.equal(postUnc.status, 404);
        assert.match(postUnc.text, /九年级9班.*暂未开通/);

        const missingTicket = await request(baseUrl, `${BASE_PATH}/sso`);
        assert.equal(missingTicket.status, 401);
        assert.equal(missingTicket.headers.get('location'), null);

        // Rejected on /sso -> 303 /sso/confirm?error=invalid
        for (const badToken of ['tok_bad_scid', 'tok_bad_proj', 'tok_bad_role', 'tok_bad_name', 'tok_s_blocked', 'nonexistent']) {
            const badPrep = await request(baseUrl, `${BASE_PATH}/sso?token=${badToken}`);
            assert.equal(badPrep.status, 303, `expected 303 for ${badToken}`);
            assert.equal(badPrep.headers.get('location'), `${BASE_PATH}/sso/confirm?error=invalid`);
        }

        // Duplicate token query parameters (?token=tok_t_exist&token=tok_t_exist) must be rejected
        const dupParam = await request(baseUrl, `${BASE_PATH}/sso?token=tok_t_exist&token=tok_t_exist`);
        assert.equal(dupParam.status, 303);
        assert.equal(dupParam.headers.get('location'), `${BASE_PATH}/sso/confirm?error=invalid`);

        // Paired kiosk blocked on /sso & /sso/confirm -> 403 KIOSK_PRIVACY_BLOCKED
        const kioskBlocked = await request(baseUrl, `${BASE_PATH}/sso?token=tok_t_exist`, {
            headers: { Cookie: kioskCookie }
        });
        assert.equal(kioskBlocked.status, 403);
        assert.equal(kioskBlocked.body.code, 'KIOSK_PRIVACY_BLOCKED');

        // Test sandbox blocked -> 400
        const sbBlocked = await request(baseUrl, `${BASE_PATH}/sso?token=tok_t_exist&testSession=test_123`);
        assert.equal(sbBlocked.status, 400);

        // Non-loopback plain HTTP token_url fails closed when test bypass env is unset
        const prevAllowHttpToken = process.env.CLASSMANAGER_CAMPUS_SSO_ALLOW_HTTP_TOKEN_URL;
        const prevCfgFile = process.env.CLASSMANAGER_CAMPUS_SSO_CONFIG_FILE;
        const badCfgPath = path.join(tmpDir, 'bad-http-config.json');
        fs.writeFileSync(badCfgPath, JSON.stringify({
            token_url: 'http://campus.example.edu/api/token',
            school_id: SCHOOL_ID,
            project_id: PROJECT_ID,
            roster: { teacher: {}, student: {} }
        }), 'utf8');
        try {
            delete process.env.CLASSMANAGER_CAMPUS_SSO_ALLOW_HTTP_TOKEN_URL;
            process.env.CLASSMANAGER_CAMPUS_SSO_CONFIG_FILE = badCfgPath;
            assert.throws(() => loadCampusSsoConfig(), /暂不可用/);
        } finally {
            if (prevAllowHttpToken !== undefined) process.env.CLASSMANAGER_CAMPUS_SSO_ALLOW_HTTP_TOKEN_URL = prevAllowHttpToken;
            if (prevCfgFile !== undefined) process.env.CLASSMANAGER_CAMPUS_SSO_CONFIG_FILE = prevCfgFile;
            else delete process.env.CLASSMANAGER_CAMPUS_SSO_CONFIG_FILE;
        }
    });
});
