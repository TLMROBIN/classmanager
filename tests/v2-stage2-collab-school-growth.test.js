const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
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
const { writeConfig, writeStudents, upsertPluginStorageValue } = require('../kernel/v2-store');

const ROOT_DIR = path.resolve(__dirname, '..');
const SERVER_SCRIPT = path.join(ROOT_DIR, 'server.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const getFreePort = () => new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        server.close((err) => (err ? reject(err) : resolve(port)));
    });
});

const request = async (baseUrl, pathname, { method = 'GET', headers = {}, body, redirect = 'manual' } = {}) => {
    const h = { ...headers };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const res = await fetch(`${baseUrl}${pathname}`, {
        method,
        headers: h,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (_) { json = null; }
    const cookies = {};
    for (const entry of (typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [])) {
        const pair = String(entry).split(';')[0];
        const idx = pair.indexOf('=');
        if (idx > 0) cookies[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
    }
    return { status: res.status, body: json, text, cookies, headers: res.headers };
};

const accessCookieOf = (res) => `cm_access_token=${res.cookies.cm_access_token}`;

test('Stage 2 end-to-end: collaboration, ownership transfer, grade promotion, transfer, school dashboard & growth archive', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-stage2-test-'));
    const dbPath = path.join(tmpDir, 'stage2.db');
    const backupDir = path.join(tmpDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });

    {
        const db = new Database(dbPath);
        db.pragma('journal_mode = WAL');
        db.pragma('foreign_keys = ON');
        ensureSchema(db);
        ensureOfficialPluginCatalog(db);
        ensureDeploymentSettings(db);
        db.prepare("INSERT INTO users (username, password_hash, role, email) VALUES ('admin', ?, 'admin', 'admin@s.test')")
            .run(hashPassword('AdminPass123'));
        db.close();
    }

    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const stderr = [];
    const proc = spawn(process.execPath, [SERVER_SCRIPT], {
        cwd: ROOT_DIR,
        env: {
            ...process.env,
            PORT: String(port),
            CLASSMANAGER_HOST: '127.0.0.1',
            JWT_SECRET: 'stage2-e2e-jwt-secret-must-exceed-32-chars',
            AUTH_COOKIE_SECURE: 'false',
            CLASSMANAGER_DB_PATH: dbPath,
            CLASSMANAGER_BACKUP_DIR: backupDir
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
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    for (let i = 0; i < 120; i += 1) {
        if (proc.exitCode !== null) throw new Error(`server exited unexpectedly:\n${stderr.join('')}`);
        try {
            if ((await fetch(`${baseUrl}/api/health`)).ok) break;
        } catch (_) {}
        await sleep(100);
    }

    // 12. 隐藏入口静态契约校验（先检查 public/nav/module.js 未暴露新可见导航）
    const navSource = fs.readFileSync(path.join(ROOT_DIR, 'public/nav/module.js'), 'utf8');
    assert.match(navSource, /\/\/\s*\{\s*id:\s*'terminals'/);
    assert.doesNotMatch(navSource, /\{\s*id:\s*'(collab|taxonomy|growth|school)'/);

    // 准备账号：admin, teacherA, teacherB, teacherC, teacherViewer
    const adminLogin = await request(baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { username: 'admin', password: 'AdminPass123' }
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = accessCookieOf(adminLogin);

    const regA = await request(baseUrl, '/api/auth/register', {
        method: 'POST',
        body: { username: 'teacher_a', password: 'PassA12345', email: 'a@s.test' }
    });
    const regB = await request(baseUrl, '/api/auth/register', {
        method: 'POST',
        body: { username: 'teacher_b', password: 'PassB12345', email: 'b@s.test' }
    });
    const regC = await request(baseUrl, '/api/auth/register', {
        method: 'POST',
        body: { username: 'teacher_c', password: 'PassC12345', email: 'c@s.test' }
    });
    const regV = await request(baseUrl, '/api/auth/register', {
        method: 'POST',
        body: { username: 'viewer_dean', password: 'PassV12345', email: 'v@s.test' }
    });
    assert.equal(regA.status, 200);
    assert.equal(regB.status, 200);
    assert.equal(regC.status, 200);
    assert.equal(regV.status, 200);

    const cookieA = accessCookieOf(regA);
    const cookieB = accessCookieOf(regB);
    const cookieC = accessCookieOf(regC);
    const cookieV = accessCookieOf(regV);
    const idA = regA.body.user.id;
    const idB = regB.body.user.id;
    const idC = regC.body.user.id;
    const idV = regV.body.user.id;

    // 1. 初始化 teacherA、teacherB、teacherC 的班级基础数据（含学生、成绩、宠物、分组、考试）
    const baseStudentsA = [
        { id: 'stu_a1', name: '张同学<script>alert(1)</script>', zizai: 10, penalty: 0, balance: 10, group: '一组', studentNo: '2026001' },
        { id: 'stu_a2', name: '李同学', zizai: 5, penalty: 0, balance: 5, group: '二组', studentNo: '2026002' }
    ];
    const baseConfigA = {
        systemConfig: {
            className: '七年级1班',
            enabledFeatures: { battle: true, pet: true },
            attendance: {
                schedule: [{ id: 'morning', name: '早读', start: '06:00', end: '09:00', lateTime: '08:00' }],
                weekendRules: { monday: [0], tuesday: [0], wednesday: [0], thursday: [0], friday: [0], saturday: [0], sunday: [0] }
            }
        }
    };
    const baseExamsA = {
        version: 1,
        exams: [
            {
                id: 'exam_1',
                name: '期中测试',
                examDate: '2026-10-15',
                records: { stu_a1: { 语文: 95, 数学: 98 }, stu_a2: { 语文: 88, 数学: 90 } }
            }
        ]
    };

    const maintSetupA = await request(baseUrl, '/api/maintenance/setup', {
        method: 'POST',
        headers: { Cookie: cookieA },
        body: { password: 'MaintA123' }
    });
    assert.equal(maintSetupA.status, 200);
    const maintTokenA = maintSetupA.body.token;

    const saveA = await request(baseUrl, '/api/data', {
        method: 'POST',
        headers: { Cookie: cookieA, 'X-Maintenance-Token': maintTokenA },
        body: {
            students: baseStudentsA,
            config: baseConfigA,
            examArchives: baseExamsA,
            pets: { version: 1, pets: { stu_a1: { speciesId: 'cat', name: '小橘', manualBoosts: 0 } } },
            history: [
                {
                    id: 'h_a1',
                    ts: Date.now() - 3600 * 1000,
                    studentId: 'stu_a1',
                    studentName: '张同学<script>alert(1)</script>',
                    val: 10,
                    type: 'bonus',
                    scene: '班级',
                    category: '学业',
                    reason: '朗读过关<script>alert(2)</script>'
                }
            ],
            __meta: { updatedAt: Date.now(), allowServerOverwrite: true }
        }
    });
    assert.equal(saveA.status, 200);

    // 给 teacherA 设定班委岗位并把 stu_a1 设成班委，同时初始化 teacherB 和 teacherC 班级
    const maintSetupB = await request(baseUrl, '/api/maintenance/setup', {
        method: 'POST',
        headers: { Cookie: cookieB },
        body: { password: 'MaintB123' }
    });
    const saveB = await request(baseUrl, '/api/data', {
        method: 'POST',
        headers: { Cookie: cookieB, 'X-Maintenance-Token': maintSetupB.body.token },
        body: {
            students: [{ id: 'stu_b1', name: '王同学', zizai: 3, penalty: 0, balance: 3, studentNo: '2026101' }],
            config: { systemConfig: { className: '八年级2班' } },
            __meta: { updatedAt: Date.now(), allowServerOverwrite: true }
        }
    });
    assert.equal(saveB.status, 200);

    const maintSetupC = await request(baseUrl, '/api/maintenance/setup', {
        method: 'POST',
        headers: { Cookie: cookieC },
        body: { password: 'MaintC123' }
    });
    const saveC = await request(baseUrl, '/api/data', {
        method: 'POST',
        headers: { Cookie: cookieC, 'X-Maintenance-Token': maintSetupC.body.token },
        body: {
            students: [{ id: 'stu_c1', name: '赵同学', zizai: 2, penalty: 0, balance: 2, studentNo: '2026201' }],
            config: { systemConfig: { className: '七年级2班' } },
            __meta: { updatedAt: Date.now(), allowServerOverwrite: true }
        }
    });
    assert.equal(saveC.status, 200);

    // 7a. 官方插件 official.growth-archive 自动注册检查
    const classesA = await request(baseUrl, '/api/teacher/classes', { headers: { Cookie: cookieA } });
    const classesB = await request(baseUrl, '/api/teacher/classes', { headers: { Cookie: cookieB } });
    const classesC = await request(baseUrl, '/api/teacher/classes', { headers: { Cookie: cookieC } });
    assert.equal(classesA.status, 200);
    const classIdA = classesA.body.classes[0].classId;
    const classIdB = classesB.body.classes[0].classId;
    const classIdC = classesC.body.classes[0].classId;

    {
        const db = new Database(dbPath, { readonly: true });
        const pkg = db.prepare("SELECT plugin_id FROM plugin_packages WHERE plugin_id = 'official.growth-archive'").get();
        const clsPlugin = db.prepare("SELECT enabled FROM class_plugins WHERE class_id = ? AND plugin_id = 'official.growth-archive'").get(classIdA);
        assert.ok(pkg, 'official.growth-archive must exist in plugin_packages');
        assert.equal(clsPlugin?.enabled, 1, 'official.growth-archive must be enabled by default');
        db.close();
    }

    // 1. 多师协作邀请、候选人脱敏搜索、X-Class-Id 切班与越权拦截
    const candRes = await request(baseUrl, '/api/teacher/collaborators/candidates?q=teacher_', {
        headers: { Cookie: cookieA }
    });
    assert.equal(candRes.status, 200);
    assert.ok(candRes.body.candidates.some((c) => c.id === idB));
    assert.ok(!candRes.body.candidates.some((c) => c.id === idA));
    assert.ok(!candRes.body.candidates.some((c) => 'password_hash' in c || 'email' in c || 'sso_uid' in c));

    // teacherB 未受邀前访问 classIdA 必须 403 CLASS_ACCESS_DENIED
    const deniedBefore = await request(baseUrl, '/api/data', {
        headers: { Cookie: cookieB, 'X-Class-Id': classIdA }
    });
    assert.equal(deniedBefore.status, 403);
    assert.equal(deniedBefore.body.code, 'CLASS_ACCESS_DENIED');

    // teacherA 禁止邀请 admin 为协管
    const adminRowRes = await request(baseUrl, '/api/admin/users', { headers: { Cookie: adminCookie } });
    const adminId = adminRowRes.body.users.find((u) => u.username === 'admin').id;
    const inviteAdmin = await request(baseUrl, '/api/teacher/collaborators', {
        method: 'POST',
        headers: { Cookie: cookieA },
        body: { teacherId: adminId }
    });
    assert.equal(inviteAdmin.status, 403);

    // teacherA 邀请 teacherB 为协管（无 examsRead、无 config、无 rosterManage、有 pointsWrite & growthRead）
    const inviteB = await request(baseUrl, '/api/teacher/collaborators', {
        method: 'POST',
        headers: { Cookie: cookieA },
        body: {
            teacherId: idB,
            permissions: {
                pointsWrite: true,
                attendanceWrite: true,
                examsRead: false,
                examsWrite: false,
                treasureRedeem: false,
                messagesModerate: false,
                growthRead: true,
                rosterManage: false
            }
        }
    });
    assert.equal(inviteB.status, 201);

    const classesB2 = await request(baseUrl, '/api/teacher/classes', { headers: { Cookie: cookieB } });
    assert.equal(classesB2.status, 200);
    assert.ok(classesB2.body.classes.some((c) => c.classId === classIdA && c.role === 'collaborator'));
    assert.equal(classesB2.body.currentClassId, classIdB);

    const switchedClasses = await request(baseUrl, '/api/teacher/classes', {
        headers: { Cookie: cookieB, 'X-Class-Id': classIdA }
    });
    assert.equal(switchedClasses.status, 200);
    assert.deepEqual(switchedClasses.body, {
        ...classesB2.body,
        currentClassId: classIdA,
        classes: classesB2.body.classes.map((cls) => ({ ...cls, isCurrent: cls.classId === classIdA }))
    });

    const currentClasses = await request(baseUrl, `/api/teacher/classes?classId=${encodeURIComponent(classIdB)}`, {
        headers: { Cookie: cookieB }
    });
    assert.equal(currentClasses.status, 200);
    assert.deepEqual(currentClasses.body, classesB2.body);

    const inaccessibleClasses = await request(baseUrl, '/api/teacher/classes', {
        headers: { Cookie: cookieB, 'X-Class-Id': classIdC }
    });
    assert.equal(inaccessibleClasses.status, 200);
    assert.deepEqual(inaccessibleClasses.body, { ...classesB2.body, requestedClassRevoked: true });

    // 2. 协管权限隔离测试
    // 2a. GET /api/data 无 examsRead 时剔除 examArchives
    const collabGetNoExam = await request(baseUrl, '/api/data', {
        headers: { Cookie: cookieB, 'X-Class-Id': classIdA }
    });
    assert.equal(collabGetNoExam.status, 200);
    assert.equal('examArchives' in collabGetNoExam.body, false, 'examArchives must be stripped when !examsRead');
    assert.equal(collabGetNoExam.body.students.length, 2);

    // 2b. POST /api/data 拦截修改 config / 增删改名册 / 藏宝阁
    const collabEditConfig = await request(baseUrl, '/api/data', {
        method: 'POST',
        headers: { Cookie: cookieB, 'X-Class-Id': classIdA },
        body: {
            config: { systemConfig: { className: '篡改班名' } },
            __meta: { updatedAt: Date.now(), baseUpdatedAt: collabGetNoExam.body.__meta.updatedAt }
        }
    });
    assert.equal(collabEditConfig.status, 403);
    assert.equal(collabEditConfig.body.code, 'COLLABORATOR_PERMISSION_DENIED');

    const collabEditRoster = await request(baseUrl, '/api/data', {
        method: 'POST',
        headers: { Cookie: cookieB, 'X-Class-Id': classIdA },
        body: {
            students: [
                ...collabGetNoExam.body.students,
                { id: 'stu_hack', name: '黑户', zizai: 0, penalty: 0, balance: 0 }
            ],
            __meta: { updatedAt: Date.now(), baseUpdatedAt: collabGetNoExam.body.__meta.updatedAt }
        }
    });
    assert.equal(collabEditRoster.status, 403);
    assert.equal(collabEditRoster.body.code, 'COLLABORATOR_PERMISSION_DENIED');

    const collabEditTreasure = await request(baseUrl, '/api/data', {
        method: 'POST',
        headers: { Cookie: cookieB, 'X-Class-Id': classIdA },
        body: {
            treasures: [{ id: 't1', name: '免死金牌', price: 1, stock: 99 }],
            __meta: { updatedAt: Date.now(), baseUpdatedAt: collabGetNoExam.body.__meta.updatedAt }
        }
    });
    assert.equal(collabEditTreasure.status, 403);
    assert.equal(collabEditTreasure.body.code, 'COLLABORATOR_PERMISSION_DENIED');

    // 2c. Stage 1 路由边界：terminal-settings / kiosk / roles / messages 均被拦 403
    const collabPutTerm = await request(baseUrl, '/api/teacher/terminal-settings', {
        method: 'PUT',
        headers: { Cookie: cookieB, 'X-Class-Id': classIdA },
        body: { terminalMode: 'kiosk_only' }
    });
    assert.equal(collabPutTerm.status, 403);

    const collabGetRoles = await request(baseUrl, '/api/teacher/roles', {
        headers: { Cookie: cookieB, 'X-Class-Id': classIdA }
    });
    assert.equal(collabGetRoles.status, 403);

    const collabGetWhispers = await request(baseUrl, '/api/teacher/whispers', {
        headers: { Cookie: cookieB, 'X-Class-Id': classIdA }
    });
    assert.equal(collabGetWhispers.status, 403);

    // 2d. 允许 pointsWrite 正常加分，且 point_ledger 带 teacher_b（协管）标注
    const updatedStudentsByB = collabGetNoExam.body.students.map((s) => (
        s.id === 'stu_a1' ? { ...s, zizai: s.zizai + 5, balance: s.balance + 5 } : s
    ));
    const newHistoryEntryByB = {
        id: 'h_b_collab_1',
        ts: Date.now(),
        studentId: 'stu_a1',
        studentName: '张同学<script>alert(1)</script>',
        val: 5,
        type: 'bonus',
        scene: '班级',
        category: '纪律',
        subCategory: '早读表现',
        reason: '协管加分测试'
    };
    const collabPointsSave = await request(baseUrl, '/api/data', {
        method: 'POST',
        headers: { Cookie: cookieB, 'X-Class-Id': classIdA },
        body: {
            students: updatedStudentsByB,
            history: [newHistoryEntryByB, ...collabGetNoExam.body.history],
            __meta: { updatedAt: Date.now(), baseUpdatedAt: collabGetNoExam.body.__meta.updatedAt }
        }
    });
    assert.equal(collabPointsSave.status, 200);

    {
        const db = new Database(dbPath, { readonly: true });
        const ledgerRow = db.prepare("SELECT operator_label FROM point_ledger WHERE class_id = ? AND reason = '协管加分测试'").get(classIdA);
        assert.equal(ledgerRow?.operator_label, 'teacher_b（协管）');
        db.close();
    }

    // 2e. 更新权限使 examsRead: true 后可以读 examArchives；协管主动退出协作后立即失去权限
    const updatePermB = await request(baseUrl, `/api/teacher/collaborators/${idB}`, {
        method: 'PUT',
        headers: { Cookie: cookieA },
        body: { permissions: { pointsWrite: true, examsRead: true, growthRead: true } }
    });
    assert.equal(updatePermB.status, 200);
    const collabGetWithExam = await request(baseUrl, '/api/data', {
        headers: { Cookie: cookieB, 'X-Class-Id': classIdA }
    });
    assert.equal(collabGetWithExam.status, 200);
    assert.equal(collabGetWithExam.body.examArchives?.exams?.length, 1);

    // 11. 真测试沙盒隔离：协管 teacherB 进入测试模式，在沙盒内切到 classIdA 改分并退出沙盒，正式库零污染
    const sbCreateB = await request(baseUrl, '/api/test-sessions', {
        method: 'POST',
        headers: { Cookie: cookieB },
        body: { simTimeMs: Date.now(), timeSpeed: 1 }
    });
    assert.equal(sbCreateB.status, 200);
    const sbIdB = sbCreateB.body.sessionId;
    const sbGetA = await request(baseUrl, '/api/data', {
        headers: { Cookie: cookieB, 'X-Class-Id': classIdA, 'X-Test-Session': sbIdB }
    });
    assert.equal(sbGetA.status, 200);
    const sbSaveA = await request(baseUrl, '/api/data', {
        method: 'POST',
        headers: { Cookie: cookieB, 'X-Class-Id': classIdA, 'X-Test-Session': sbIdB },
        body: {
            students: sbGetA.body.students.map((s) => (s.id === 'stu_a1' ? { ...s, zizai: 999, balance: 999 } : s)),
            __meta: { updatedAt: Date.now(), baseUpdatedAt: sbGetA.body.__meta.updatedAt }
        }
    });
    assert.equal(sbSaveA.status, 200);
    await request(baseUrl, `/api/test-sessions/${sbIdB}`, { method: 'DELETE', headers: { Cookie: cookieB } });
    const formalAfterSb = await request(baseUrl, '/api/data', { headers: { Cookie: cookieA } });
    assert.equal(formalAfterSb.body.students.find((s) => s.id === 'stu_a1').zizai, 15, 'sandbox write must not affect formal DB');

    // 协管自退 & 被移除后访问 403
    const selfLeave = await request(baseUrl, `/api/teacher/collaborators/${idB}`, {
        method: 'DELETE',
        headers: { Cookie: cookieB, 'X-Class-Id': classIdA }
    });
    assert.equal(selfLeave.status, 200);
    assert.equal(selfLeave.body.selfRemoved, true);

    const deniedAfterLeave = await request(baseUrl, '/api/data', {
        headers: { Cookie: cookieB, 'X-Class-Id': classIdA }
    });
    assert.equal(deniedAfterLeave.status, 403);
    assert.equal(deniedAfterLeave.body.code, 'CLASS_ACCESS_DENIED');

    // 4. 全班升年级测试（保持 classIdA 不变，积分/宠物/分组/历史全部延续）
    const promoteRes = await request(baseUrl, '/api/teacher/class/promote', {
        method: 'POST',
        headers: { Cookie: cookieA },
        body: { nextGradeLabel: '八年级', nextTitle: '八年级1班', termLabel: '2026秋' }
    });
    assert.equal(promoteRes.status, 200);
    assert.equal(promoteRes.body.classId, classIdA);
    assert.equal(promoteRes.body.gradeLabel, '八年级');
    assert.equal(promoteRes.body.gradeHistory.length, 1);

    const dataAfterPromote = await request(baseUrl, '/api/data', { headers: { Cookie: cookieA } });
    assert.equal(dataAfterPromote.body.config.systemConfig.className, '八年级1班');
    assert.equal(dataAfterPromote.body.students.find((s) => s.id === 'stu_a1').zizai, 15);
    assert.equal(dataAfterPromote.body.pets.pets.stu_a1.name, '小橘');
    assert.equal(dataAfterPromote.body.history.length, 2);

    // 5. 学生归档与转班测试（设置班委 + 学生平板登录 -> 转班 -> 旧token/岗位失效 -> 目标班零起点且共享 student_account_id）
    const roleCreate = await request(baseUrl, '/api/teacher/roles', {
        method: 'POST',
        headers: { Cookie: cookieA },
        body: { name: '学习委员', approvalRequired: false, capabilities: { canAdjustPoints: true, allowedCategories: ['学业'], allowedScenes: ['班级'], minDelta: -5, maxDelta: 5, dailyLimit: 20 } }
    });
    assert.equal(roleCreate.status, 200);
    const pinsResA = await request(baseUrl, '/api/teacher/students/pins', { headers: { Cookie: cookieA } });
    const stuA1 = pinsResA.body.students.find((s) => s.name.startsWith('张同学'));
    assert.ok(stuA1);

    await request(baseUrl, `/api/teacher/roles/${roleCreate.body.role.id}/members`, {
        method: 'PUT',
        headers: { Cookie: cookieA },
        body: { enrollmentIds: [stuA1.enrollmentId] }
    });
    await request(baseUrl, `/api/teacher/students/${stuA1.enrollmentId}/pin`, {
        method: 'POST',
        headers: { Cookie: cookieA },
        body: { pin: '135790', mustChangePin: false }
    });
    const stuLogin = await request(baseUrl, '/api/student/auth/login', {
        method: 'POST',
        body: { classId: classIdA, enrollmentId: stuA1.enrollmentId, pin: '135790' }
    });
    assert.equal(stuLogin.status, 200);
    const stuCookie = `cm_student_token=${stuLogin.cookies.cm_student_token}`;

    // 一体机配对，用于后面测试防火墙与打卡
    const pairCodeRes = await request(baseUrl, '/api/teacher/kiosk/pairing-code', {
        method: 'POST',
        headers: { Cookie: cookieA },
        body: { deviceName: '前屏一体机' }
    });
    const kioskPair = await request(baseUrl, '/api/kiosk/pair', {
        method: 'POST',
        body: { code: pairCodeRes.body.code }
    });
    assert.equal(kioskPair.status, 200);
    const kioskCookie = `cm_kiosk_token=${kioskPair.cookies.cm_kiosk_token}`;

    // 给 stuA1 在原班加一条考勤准点记录
    const attCheckInA = await request(baseUrl, '/api/attendance/check-in', {
        method: 'POST',
        headers: { Cookie: cookieA },
        body: { studentName: stuA1.name }
    });
    // 若不在当前系统时间的早读窗口（因为正式时间取决于测试运行钟表），用测试忽略或通过 teacher/kiosk 不影响；若恰在早读窗口则 200，不在则 400。
    assert.ok([200, 400].includes(attCheckInA.status));

    // 先尝试无目标班权限的转班 -> 403 TARGET_CLASS_FORBIDDEN
    const forbiddenTransfer = await request(baseUrl, `/api/teacher/students/${stuA1.enrollmentId}/transfer`, {
        method: 'POST',
        headers: { Cookie: cookieA },
        body: { mode: 'transfer', targetClassId: classIdC, reason: '越权测试' }
    });
    assert.equal(forbiddenTransfer.status, 403);
    assert.equal(forbiddenTransfer.body.code, 'TARGET_CLASS_FORBIDDEN');

    // 授权 teacherA 为 classIdC 的具备 rosterManage 的协管，再转班到 classIdC
    await request(baseUrl, '/api/teacher/collaborators', {
        method: 'POST',
        headers: { Cookie: cookieC },
        body: { teacherId: idA, permissions: { rosterManage: true, growthRead: true, pointsWrite: true } }
    });
    const transferOk = await request(baseUrl, `/api/teacher/students/${stuA1.enrollmentId}/transfer`, {
        method: 'POST',
        headers: { Cookie: cookieA },
        body: { mode: 'transfer', targetClassId: classIdC, reason: '分班调整' }
    });
    assert.equal(transferOk.status, 200);
    assert.equal(transferOk.body.targetClassId, classIdC);
    const targetEnrollmentId = transferOk.body.targetEnrollmentId;

    // 原班 token 必须立刻失效 (401)，原班班委岗位清零，原班已归档名单可见
    const oldStuMe = await request(baseUrl, '/api/student/me', { headers: { Cookie: stuCookie } });
    assert.equal(oldStuMe.status, 401);
    const archivedList = await request(baseUrl, '/api/teacher/students/archived', { headers: { Cookie: cookieA } });
    assert.equal(archivedList.status, 200);
    assert.ok(archivedList.body.students.some((s) => s.enrollmentId === stuA1.enrollmentId));

    // 在新班 classIdC 给同一学生加分（用于跨班成长档案验证）
    const dataC = await request(baseUrl, '/api/data', { headers: { Cookie: cookieC } });
    const transferredInC = dataC.body.students.find((s) => s.name.startsWith('张同学'));
    assert.ok(transferredInC, 'transferred student must appear in target class roster');
    assert.equal(transferredInC.zizai, 0, 'transferred student starts with 0 points in new class');

    await request(baseUrl, '/api/data', {
        method: 'POST',
        headers: { Cookie: cookieC },
        body: {
            students: dataC.body.students.map((s) => (s.id === transferredInC.id ? { ...s, zizai: 8, balance: 8 } : s)),
            history: [
                {
                    id: 'h_c_new',
                    ts: Date.now(),
                    studentId: transferredInC.id,
                    studentName: transferredInC.name,
                    val: 8,
                    type: 'bonus',
                    scene: '班级',
                    category: '班务',
                    reason: '新班积极值日'
                },
                ...(dataC.body.history || [])
            ],
            __meta: { updatedAt: Date.now(), baseUpdatedAt: dataC.body.__meta.updatedAt }
        }
    });

    // 7b & 8 & 9. 口径配置、跨班成长档案聚合（教师端+学生端）与 HTML 导出防 XSS
    // 切换校园模式并配置校级映射
    await request(baseUrl, '/api/admin/deployment', {
        method: 'PUT',
        headers: { Cookie: adminCookie },
        body: { mode: 'school', schoolName: '实验中学' }
    });
    const schoolTaxPut = await request(baseUrl, '/api/admin/taxonomy', {
        method: 'PUT',
        headers: { Cookie: adminCookie },
        body: { compEvalMapping: { 学业: '学业水平', 纪律: '思想品德', 卫生: '身心健康', 出勤: '身心健康', 班务: '社会实践', 兑奖: '思想品德', 待定: '艺术素养' } }
    });
    assert.equal(schoolTaxPut.status, 200);

    // 协管 teacherA 无权修改 classIdC 的口径（因为是 classIdC 协管，非 owner）
    const collabTaxPut = await request(baseUrl, '/api/teacher/taxonomy', {
        method: 'PUT',
        headers: { Cookie: cookieA, 'X-Class-Id': classIdC },
        body: { compEvalMapping: { 班务: '艺术素养' } }
    });
    assert.equal(collabTaxPut.status, 403);

    // classIdC owner (teacherC) 覆盖口径并配置自定义子分类，随后可一键重置
    const ownerTaxPut = await request(baseUrl, '/api/teacher/taxonomy', {
        method: 'PUT',
        headers: { Cookie: cookieC },
        body: {
            compEvalMapping: { 班务: '艺术素养' },
            customSubCategories: { 早读表现: { category: '学业', compEvalDimension: '学业水平' } }
        }
    });
    assert.equal(ownerTaxPut.status, 200);
    assert.equal(ownerTaxPut.body.hasClassOverride, true);
    assert.equal(ownerTaxPut.body.compEvalMapping['班务'], '艺术素养');

    // 教师端查跨班成长档案（含原班 archived + 现班 active）
    const teacherGrowthRes = await request(baseUrl, `/api/teacher/growth-archive/students/${targetEnrollmentId}?includeCrossClass=1`, {
        headers: { Cookie: cookieC }
    });
    assert.equal(teacherGrowthRes.status, 200);
    const archive = teacherGrowthRes.body.archive;
    assert.equal(archive.classJourney.length, 2, 'cross-class growth archive must include both source and target classes');
    assert.equal(archive.overview.totalPositivePoints, 23, '10 + 5 (old class) + 8 (new class) = 23');
    assert.equal('examArchives' in archive, false);
    assert.equal('whispers' in archive, false);
    // 确认 classIdC 的自定义映射「班务 -> 艺术素养」已生效
    const artDim = archive.dimensions.find((d) => d.dimension === '艺术素养');
    assert.ok(artDim && artDim.positivePoints >= 8);

    // 一键重置 classIdC 口径回全校默认
    const taxReset = await request(baseUrl, '/api/teacher/taxonomy', {
        method: 'PUT',
        headers: { Cookie: cookieC },
        body: { resetToSchoolDefault: true }
    });
    assert.equal(taxReset.status, 200);
    assert.equal(taxReset.body.hasClassOverride, false);
    assert.equal(taxReset.body.compEvalMapping['班务'], '社会实践');

    // 学生端登录新班查看个人成长档案
    const newStuLogin = await request(baseUrl, '/api/student/auth/login', {
        method: 'POST',
        body: { classId: classIdC, enrollmentId: targetEnrollmentId, pin: '135790' }
    });
    assert.equal(newStuLogin.status, 200);
    const newStuCookie = `cm_student_token=${newStuLogin.cookies.cm_student_token}`;
    const stuGrowthRes = await request(baseUrl, '/api/student/growth-archive', {
        headers: { Cookie: newStuCookie }
    });
    assert.equal(stuGrowthRes.status, 200);
    assert.equal(stuGrowthRes.body.archive.classJourney.length, 2);
    assert.equal(stuGrowthRes.body.archive.overview.totalPositivePoints, 23);

    // 9. HTML 成长报告导出 & 防 XSS & 零外网 CDN
    const htmlExport = await request(baseUrl, `/api/teacher/growth-archive/students/${targetEnrollmentId}/export?format=html`, {
        headers: { Cookie: cookieC }
    });
    assert.equal(htmlExport.status, 200);
    assert.match(htmlExport.headers.get('content-type') || '', /text\/html/);
    assert.match(htmlExport.text, /不含考试成绩明细/);
    assert.doesNotMatch(htmlExport.text, /<script>alert\(1\)<\/script>/);
    assert.doesNotMatch(htmlExport.text, /https?:\/\//i);
    assert.match(htmlExport.text, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);

    // 10. 物理终端数据防火墙测试（携带 cm_kiosk_token 拦截全部成长档案与校级看板）
    for (const protectedPath of [
        '/api/kiosk/growth-archive',
        '/api/kiosk/school',
        '/api/student/growth-archive',
        '/api/teacher/growth-archive/summary',
        '/api/school/dashboard'
    ]) {
        const fwRes = await request(baseUrl, protectedPath, {
            headers: { Cookie: `${kioskCookie}; ${cookieA}; ${newStuCookie}` }
        });
        assert.equal(fwRes.status, 403, `${protectedPath} must be blocked for kiosk token`);
        assert.equal(fwRes.body.code, 'KIOSK_PRIVACY_BLOCKED');
    }

    // 6. 校级只读看板测试（personal 403 -> 无角色 403 -> 按年级授权聚合 -> 越界班 403 -> 切回 school 模式验证）
    await request(baseUrl, '/api/admin/deployment', {
        method: 'PUT',
        headers: { Cookie: adminCookie },
        body: { mode: 'personal', schoolName: '实验中学' }
    });
    const dashPersonalDenied = await request(baseUrl, '/api/school/dashboard', { headers: { Cookie: cookieV } });
    assert.equal(dashPersonalDenied.status, 403);
    assert.equal(dashPersonalDenied.body.code, 'SCHOOL_MODE_REQUIRED');

    await request(baseUrl, '/api/admin/deployment', {
        method: 'PUT',
        headers: { Cookie: adminCookie },
        body: { mode: 'school', schoolName: '实验中学' }
    });
    const dashNoRoleDenied = await request(baseUrl, '/api/school/dashboard', { headers: { Cookie: cookieV } });
    assert.equal(dashNoRoleDenied.status, 403);
    assert.equal(dashNoRoleDenied.body.code, 'SCHOOL_VIEWER_REQUIRED');

    // 仅授予 viewer_dean 查看「八年级」（包含 classIdA 和 classIdB，不包含七年级2班 classIdC）
    const grantViewer = await request(baseUrl, `/api/admin/staff-roles/${idV}`, {
        method: 'PUT',
        headers: { Cookie: adminCookie },
        body: { role: 'school_viewer', scope: { all: false, gradeNames: ['八年级'], classIds: [classIdB], catalogCodes: [] } }
    });
    assert.equal(grantViewer.status, 200);

    const dashRes = await request(baseUrl, '/api/school/dashboard', { headers: { Cookie: cookieV } });
    assert.equal(dashRes.status, 200);
    assert.equal(dashRes.body.overview.classCount, 2);
    assert.ok(dashRes.body.classes.some((c) => c.classId === classIdA));
    assert.ok(!dashRes.body.classes.some((c) => c.classId === classIdC));
    assert.equal(dashRes.body.categoryBreakdown.length, 7);
    assert.equal(dashRes.body.compEvalBreakdown.length, 5);
    assert.equal('examArchives' in dashRes.body, false);
    assert.equal('whispers' in dashRes.body, false);

    // 越界单班详情 -> 403 CLASS_OUT_OF_SCOPE
    const outOfScopeDetail = await request(baseUrl, `/api/school/dashboard/classes/${classIdC}`, {
        headers: { Cookie: cookieV }
    });
    assert.equal(outOfScopeDetail.status, 403);
    assert.equal(outOfScopeDetail.body.code, 'CLASS_OUT_OF_SCOPE');

    // 3. 主权移交测试（错密码 403 -> 正确密码移交并同步 catalog -> 原班主任退出后再建班不撞主键）
    await request(baseUrl, '/api/admin/catalog', {
        method: 'POST',
        headers: { Cookie: adminCookie },
        body: { catalogCode: '2026-0801', gradeName: '八年级', className: '1班', assignedUsername: 'teacher_a' }
    });
    await request(baseUrl, '/api/teacher/class/claim', {
        method: 'POST',
        headers: { Cookie: cookieA },
        body: { catalogCode: '2026-0801', password: 'PassA12345' }
    });

    const wrongPwTransfer = await request(baseUrl, '/api/teacher/class/transfer-owner', {
        method: 'POST',
        headers: { Cookie: cookieA },
        body: { targetTeacherId: idB, currentPassword: 'WrongPassword' }
    });
    assert.equal(wrongPwTransfer.status, 403);
    assert.equal(wrongPwTransfer.body.code, 'INVALID_PASSWORD');

    const okTransferOwner = await request(baseUrl, '/api/teacher/class/transfer-owner', {
        method: 'POST',
        headers: { Cookie: cookieA },
        body: { targetTeacherId: idB, currentPassword: 'PassA12345', keepAsCollaborator: false }
    });
    assert.equal(okTransferOwner.status, 200);
    assert.equal(okTransferOwner.body.newOwner.teacherId, idB);

    // 验证 catalog.assigned_teacher_id 已同步为 idB
    const adminCat = await request(baseUrl, '/api/admin/catalog', { headers: { Cookie: adminCookie } });
    const cat0801 = adminCat.body.catalog.find((item) => item.catalogCode === '2026-0801');
    assert.equal(cat0801.assignedTeacherId, idB);

    // 原班主任 teacherA 已退出 classIdA（访问 classIdA 被拒 403）
    const oldOwnerDenied = await request(baseUrl, '/api/data', {
        headers: { Cookie: cookieA, 'X-Class-Id': classIdA }
    });
    assert.equal(oldOwnerDenied.status, 403);

    // 若 teacherA 同时退出唯一协作班 classIdC（此时名下零班级），再次写数据会触发自动建班且不会撞 cls_u<id> 主键！
    await request(baseUrl, `/api/teacher/collaborators/${idA}`, {
        method: 'DELETE',
        headers: { Cookie: cookieA, 'X-Class-Id': classIdC }
    });

    const newClassForA = await request(baseUrl, '/api/data', {
        method: 'POST',
        headers: { Cookie: cookieA, 'X-Maintenance-Token': maintTokenA },
        body: {
            students: [{ id: 'stu_new_1', name: '新生甲', zizai: 1, penalty: 0, balance: 1 }],
            config: { systemConfig: { className: '新接班' } },
            __meta: { updatedAt: Date.now() }
        }
    });
    assert.equal(newClassForA.status, 200);
    const classesAAfterTransfer = await request(baseUrl, '/api/teacher/classes', { headers: { Cookie: cookieA } });
    assert.equal(classesAAfterTransfer.body.classes.length, 1, 'teacherA owns newly created class');
    assert.equal(classesAAfterTransfer.body.classes[0].role, 'owner');
    assert.notEqual(classesAAfterTransfer.body.classes[0].classId, classIdA);

    // 同时验证 keepAsCollaborator: true（teacherB 将 classIdA 移交回 teacherA 并保留自己为协管）
    const transferKeepCollab = await request(baseUrl, '/api/teacher/class/transfer-owner', {
        method: 'POST',
        headers: { Cookie: cookieB, 'X-Class-Id': classIdA },
        body: {
            targetTeacherId: idA,
            currentPassword: 'PassB12345',
            keepAsCollaborator: true,
            collaboratorPermissions: { pointsWrite: true, growthRead: true }
        }
    });
    assert.equal(transferKeepCollab.status, 200);
    assert.equal(transferKeepCollab.body.previousOwner.keptAsCollaborator, true);
    const bClassesAfter = await request(baseUrl, '/api/teacher/classes', { headers: { Cookie: cookieB } });
    const bOnClassA = bClassesAfter.body.classes.find((c) => c.classId === classIdA);
    assert.equal(bOnClassA?.role, 'collaborator');

    // 13. 验收加固回归：过期 X-Class-Id 不阻塞 /api/teacher/classes 与 /api/school/dashboard；协管无权改 pets/quotes；school_viewer 沙盒不复制外班成绩与悄悄话
    const staleClassesRes = await request(baseUrl, '/api/teacher/classes', {
        headers: { Cookie: cookieB, 'X-Class-Id': 'cls_revoked_nonexistent' }
    });
    assert.equal(staleClassesRes.status, 200);
    assert.equal(staleClassesRes.body.requestedClassRevoked, true);
    assert.ok(staleClassesRes.body.classes.some((c) => c.classId === classIdA));

    const staleDashRes = await request(baseUrl, '/api/school/dashboard', {
        headers: { Cookie: cookieV, 'X-Class-Id': 'cls_revoked_nonexistent' }
    });
    assert.equal(staleDashRes.status, 200);
    assert.equal(staleDashRes.body.success, true);

    // 缩减 teacherB 在 classIdA 权限为仅查看成长档案（关闭 pointsWrite/messagesModerate），验证拦截 pets/quotes 写入
    await request(baseUrl, `/api/teacher/collaborators/${idB}`, {
        method: 'PUT',
        headers: { Cookie: cookieA, 'X-Class-Id': classIdA },
        body: {
            permissions: {
                pointsWrite: false,
                attendanceWrite: false,
                examsRead: false,
                examsWrite: false,
                treasureRedeem: false,
                messagesModerate: false,
                growthRead: true,
                rosterManage: false
            }
        }
    });
    const classAMeta = (await request(baseUrl, '/api/data', { headers: { Cookie: cookieA, 'X-Class-Id': classIdA } })).body.__meta?.updatedAt || 0;
    const petsBlocked = await request(baseUrl, '/api/data', {
        method: 'POST',
        headers: { Cookie: cookieB, 'X-Class-Id': classIdA },
        body: {
            pets: { version: 1, pets: { hacked: true } },
            __meta: { baseUpdatedAt: classAMeta, updatedAt: Date.now() }
        }
    });
    assert.equal(petsBlocked.status, 403);
    assert.equal(petsBlocked.body.code, 'COLLABORATOR_PERMISSION_DENIED');

    const quotesBlocked = await request(baseUrl, '/api/data', {
        method: 'POST',
        headers: { Cookie: cookieB, 'X-Class-Id': classIdA },
        body: {
            quotes: ['未授权格言'],
            __meta: { baseUpdatedAt: classAMeta, updatedAt: Date.now() }
        }
    });
    assert.equal(quotesBlocked.status, 403);
    assert.equal(quotesBlocked.body.code, 'COLLABORATOR_PERMISSION_DENIED');

    // school_viewer 创建测试沙盒时，不复制其非成员班级的 exam_scores / class_whispers
    const viewerSandboxRes = await request(baseUrl, '/api/test-sessions', {
        method: 'POST',
        headers: { Cookie: cookieV },
        body: {}
    });
    assert.equal(viewerSandboxRes.status, 200);
    const viewerSessionId = viewerSandboxRes.body.sessionId;
    assert.ok(viewerSessionId);
    const viewerSandboxPath = path.join(path.dirname(dbPath), '.test-sandboxes', `${viewerSessionId}.db`);
    {
        const sdb = new Database(viewerSandboxPath, { readonly: true });
        const foreignExamScores = sdb.prepare('SELECT COUNT(*) AS cnt FROM exam_scores WHERE class_id = ?').get(classIdA)?.cnt || 0;
        const foreignWhispers = sdb.prepare('SELECT COUNT(*) AS cnt FROM class_whispers WHERE class_id = ?').get(classIdA)?.cnt || 0;
        sdb.close();
        assert.equal(foreignExamScores, 0, 'school_viewer sandbox must not copy foreign exam_scores');
        assert.equal(foreignWhispers, 0, 'school_viewer sandbox must not copy foreign class_whispers');
    }

    const dateKey = '2026-03-30';
    const historicalDate = '2026-03-27';
    const roster = ['准点甲', '迟到乙', '请假丙', '已结算丁', '未打卡戊'];
    const storedAttendance = {
        [dateKey]: {
            [roster[0]]: { morning: { status: 'ok' } },
            [roster[1]]: { morning: { status: 'late' } },
            [roster[2]]: { morning: { status: 'leave' } },
            [roster[3]]: { morning: { status: 'absent' } }
        },
        [historicalDate]: {
            已转班学生: { morning: { status: 'ok' } }
        }
    };
    const sandboxDb = new Database(viewerSandboxPath);
    try {
        writeStudents(sandboxDb, null, classIdA, roster.map((name, index) => ({ id: `attendance-${index}`, name })), { emitEvents: false });
        writeConfig(sandboxDb, classIdA, baseConfigA);
        const saveAttendance = (records) => upsertPluginStorageValue(sandboxDb, classIdA, 'official.attendance', 'records', records);
        saveAttendance(storedAttendance);

        const queryAbsences = async (date, hour, minute = 0) => {
            const now = new Date(2026, 2, 30, hour, minute).getTime();
            const headers = { Cookie: cookieV, 'X-Test-Session': viewerSessionId, 'X-Test-Now': String(now) };
            const query = `?startDate=${date}&endDate=${date}`;
            const detail = await request(baseUrl, `/api/school/dashboard/classes/${classIdA}${query}`, { headers });
            assert.equal(detail.status, 200);
            const dashboard = await request(baseUrl, `/api/school/dashboard${query}`, { headers });
            assert.equal(dashboard.status, 200);
            const attendance = detail.body.attendance;
            assert.deepEqual(dashboard.body.classes.find((cls) => cls.classId === classIdA).attendance, attendance);
            return attendance;
        };
        assert.equal((await queryAbsences(dateKey, 9, 2)).absent, 1, 'grace period includes its endpoint');
        assert.deepEqual(await queryAbsences(dateKey, 10), {
            ok: 1, late: 1, leave: 1, absent: 2, totalRecords: 5, attendanceRate: 50, punctualRate: 25
        });
        assert.equal((await queryAbsences(historicalDate, 10)).absent, 0, 'historical transfers do not generate absences');
        const attendanceRow = sandboxDb.prepare("SELECT storage_value FROM plugin_storage WHERE class_id = ? AND plugin_id = 'official.attendance' AND storage_key = 'records'");
        assert.deepEqual(JSON.parse(attendanceRow.get(classIdA).storage_value), storedAttendance);
        writeConfig(sandboxDb, classIdA, { ...baseConfigA, frozen: true });
        assert.equal((await queryAbsences(dateKey, 10)).absent, 1, 'frozen classes do not infer absences');
        writeConfig(sandboxDb, classIdA, baseConfigA);
        saveAttendance({ [dateKey]: { [roster[2]]: { morning: { status: 'leave' } } } });
        assert.equal((await queryAbsences(dateKey, 10)).absent, 0, 'at least one present record is required');
    } finally {
        sandboxDb.close();
    }

    await request(baseUrl, `/api/test-sessions/${viewerSessionId}`, {
        method: 'DELETE',
        headers: { Cookie: cookieV }
    });
});
