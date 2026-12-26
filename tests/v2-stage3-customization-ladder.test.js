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

const readSseEventMatching = async (baseUrl, headers, predicate, timeoutMs = 4000) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(`${baseUrl}/api/kiosk/events`, {
            headers,
            signal: controller.signal
        });
        assert.equal(res.status, 200);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        let currentEvent = 'message';
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            const lines = buf.split('\n');
            buf = lines.pop() || '';
            for (const rawLine of lines) {
                const line = rawLine.trimEnd();
                if (line.startsWith('event:')) {
                    currentEvent = line.slice(6).trim();
                } else if (line.startsWith('data:')) {
                    const dataStr = line.slice(5).trim();
                    let parsed = dataStr;
                    try { parsed = JSON.parse(dataStr); } catch (_) {}
                    if (predicate(currentEvent, parsed)) {
                        controller.abort();
                        return { event: currentEvent, data: parsed };
                    }
                } else if (line === '') {
                    currentEvent = 'message';
                }
            }
        }
    } catch (err) {
        if (err?.name !== 'AbortError') throw err;
    } finally {
        clearTimeout(timer);
    }
    return null;
};

test('Stage 3 end-to-end: customization ladder, custom registers, rules engine, Gatekeeper, AI Studio & Agent API 2.0', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-stage3-test-'));
    const dbPath = path.join(tmpDir, 'stage3.db');
    const backupDir = path.join(tmpDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });

    {
        const db = new Database(dbPath);
        db.pragma('journal_mode = WAL');
        db.pragma('foreign_keys = ON');
        ensureSchema(db);
        ensureOfficialPluginCatalog(db);
        ensureDeploymentSettings(db);
        db.prepare("INSERT INTO users (username, password_hash, role, email) VALUES ('admin', ?, 'admin', 'admin@s3.test')")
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
            JWT_SECRET: 'stage3-e2e-jwt-secret-must-exceed-32-chars',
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

    // ==================== 初始化教师、协管、班级、学生、班委与一体机 ====================
    const regTeacher = await request(baseUrl, '/api/auth/register', {
        method: 'POST',
        body: { username: 'teacher_s3', password: 'Password123', email: 't_s3@test.local' }
    });
    assert.equal(regTeacher.status, 200);
    const teacherCookie = accessCookieOf(regTeacher);

    const regCollab = await request(baseUrl, '/api/auth/register', {
        method: 'POST',
        body: { username: 'collab_s3', password: 'Password123', email: 'c_s3@test.local' }
    });
    assert.equal(regCollab.status, 200);
    const collabCookie = accessCookieOf(regCollab);

    const setupMaint = await request(baseUrl, '/api/maintenance/setup', {
        method: 'POST',
        headers: { Cookie: teacherCookie },
        body: { password: 'MaintPass123' }
    });
    assert.equal(setupMaint.status, 200);
    const unlockMaint = await request(baseUrl, '/api/maintenance/unlock', {
        method: 'POST',
        headers: { Cookie: teacherCookie },
        body: { password: 'MaintPass123' }
    });
    assert.equal(unlockMaint.status, 200);
    const maintToken = unlockMaint.body.token;
    assert.ok(maintToken);

    const clsRes = await request(baseUrl, '/api/teacher/classes', { headers: { Cookie: teacherCookie } });
    assert.equal(clsRes.status, 200);
    const classId = clsRes.body.currentClassId;
    assert.ok(classId);

    // 邀请协管教师（有 pointsWrite 权限，无 owner 权限）
    const inviteCollab = await request(baseUrl, '/api/teacher/collaborators', {
        method: 'POST',
        headers: { Cookie: teacherCookie },
        body: {
            username: 'collab_s3',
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
    assert.equal(inviteCollab.status, 201);

    // 导入 3 名学生并保存初始 config
    const initialData = {
        students: [
            { id: 's1', name: '张同学', group: '一组', dorm: '101', zizai: 10, penalty: 0, balance: 10 },
            { id: 's2', name: '李同学', group: '一组', dorm: '101', zizai: 8, penalty: 0, balance: 8 },
            { id: 's3', name: '王同学', group: '二组', dorm: '102', zizai: 6, penalty: 0, balance: 6 }
        ],
        history: [],
        treasures: [{ id: 'qi-card', name: '体验卡', stock: 5, price: 2 }],
        config: {
            systemConfig: {
                organization: { groups: ['一组', '二组'], dorms: ['101', '102'] },
                enabledFeatures: { pet: true, battle: true }
            }
        },
        __meta: { baseUpdatedAt: null }
    };
    const saveInit = await request(baseUrl, '/api/data', {
        method: 'POST',
        headers: { Cookie: teacherCookie, 'X-Maintenance-Token': maintToken },
        body: initialData
    });
    assert.equal(saveInit.status, 200);

    // 读取学生 enrollmentId 与初始 PIN
    const pinsRes = await request(baseUrl, '/api/teacher/students/pins', { headers: { Cookie: teacherCookie } });
    assert.equal(pinsRes.status, 200);
    const studentByName = new Map(pinsRes.body.students.map((s) => [s.name, s]));
    const zhangEnrId = studentByName.get('张同学').enrollmentId;
    const liEnrId = studentByName.get('李同学').enrollmentId;
    const wangEnrId = studentByName.get('王同学').enrollmentId;

    // 签发并改密学生 PIN（张同学 = 语文课代表，李同学 = 纪律委员，王同学 = 普通学生）
    const pinMap = {};
    for (const [name, enrId] of [['张同学', zhangEnrId], ['李同学', liEnrId], ['王同学', wangEnrId]]) {
        const genPin = await request(baseUrl, `/api/teacher/students/${enrId}/pin`, {
            method: 'POST',
            headers: { Cookie: teacherCookie },
            body: { random: true }
        });
        assert.equal(genPin.status, 200);
        const initPin = genPin.body.pin;
        const loginStu = await request(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: enrId, pin: initPin }
        });
        assert.equal(loginStu.status, 200);
        const initStuCookie = `cm_student_token=${loginStu.cookies.cm_student_token}`;
        const newPin = enrId === zhangEnrId ? '135791' : enrId === liEnrId ? '246802' : '369258';
        const changePin = await request(baseUrl, '/api/student/auth/change-pin', {
            method: 'POST',
            headers: { Cookie: initStuCookie },
            body: { currentPin: initPin, newPin }
        });
        assert.equal(changePin.status, 200);
        const stuCookie = `cm_student_token=${changePin.cookies.cm_student_token}`;
        pinMap[name] = { enrId, pin: newPin, cookie: stuCookie };
    }

    // 配置两个班委岗位：语文课代表（直通生效）、纪律委员（先审后效）
    const rolePoem = await request(baseUrl, '/api/teacher/roles', {
        method: 'POST',
        headers: { Cookie: teacherCookie },
        body: {
            name: '语文课代表',
            approvalRequired: false,
            capabilities: {
                allowedCategories: ['学业', '班务'],
                allowedScenes: ['班级'],
                minDelta: -5,
                maxDelta: 5,
                dailyLimit: 20,
                canRecordAttendance: false,
                allowSelfAdjust: false
            }
        }
    });
    assert.equal(rolePoem.status, 200);
    const setPoemMember = await request(baseUrl, `/api/teacher/roles/${rolePoem.body.role.id}/members`, {
        method: 'PUT',
        headers: { Cookie: teacherCookie },
        body: { enrollmentIds: [zhangEnrId] }
    });
    assert.equal(setPoemMember.status, 200);

    const roleDiscipline = await request(baseUrl, '/api/teacher/roles', {
        method: 'POST',
        headers: { Cookie: teacherCookie },
        body: {
            name: '纪律委员',
            approvalRequired: true,
            capabilities: {
                allowedCategories: ['纪律'],
                allowedScenes: ['班级'],
                minDelta: -5,
                maxDelta: 5,
                dailyLimit: 20,
                canRecordAttendance: true,
                allowSelfAdjust: false
            }
        }
    });
    assert.equal(roleDiscipline.status, 200);
    await request(baseUrl, `/api/teacher/roles/${roleDiscipline.body.role.id}/members`, {
        method: 'PUT',
        headers: { Cookie: teacherCookie },
        body: { enrollmentIds: [liEnrId] }
    });

    // 配对教室一体机
    const pairCodeRes = await request(baseUrl, '/api/teacher/kiosk/pairing-code', {
        method: 'POST',
        headers: { Cookie: teacherCookie },
        body: { deviceName: 'Stage3教室一体机' }
    });
    assert.equal(pairCodeRes.status, 200);
    const pairRes = await request(baseUrl, '/api/kiosk/pair', {
        method: 'POST',
        body: { code: pairCodeRes.body.code }
    });
    assert.equal(pairRes.status, 200);
    const kioskToken = pairRes.cookies.cm_kiosk_token;
    const kioskCookie = `cm_kiosk_token=${kioskToken}`;

    // ==================== 1. 自定义登记项 CRUD、红线校验与教师批量登记 ====================
    await t.test('1. Custom register CRUD, taxonomy/delta/sensitive validation & teacher batch recording', async () => {
        const initList = await request(baseUrl, '/api/teacher/custom-registers', { headers: { Cookie: teacherCookie } });
        assert.equal(initList.status, 200);
        assert.deepEqual(initList.body.registers, []);

        // 协管教师无权 PUT 自定义登记定义
        const collabPut = await request(baseUrl, '/api/teacher/custom-registers', {
            method: 'PUT',
            headers: { Cookie: collabCookie, 'X-Class-Id': classId },
            body: { registers: [] }
        });
        assert.equal(collabPut.status, 403);

        // 非法分类拦截
        const badCat = await request(baseUrl, '/api/teacher/custom-registers', {
            method: 'PUT',
            headers: { Cookie: teacherCookie },
            body: {
                registers: [{
                    key: 'badcat',
                    label: '非法分类',
                    options: ['通过'],
                    points: { 通过: { zizai: 2, balance: 2, category: '未知分类' } }
                }]
            }
        });
        assert.equal(badCat.status, 400);
        assert.equal(badCat.body.code, 'INVALID_CUSTOM_REGISTERS');

        // 超出 ±50 分值拦截
        const badDelta = await request(baseUrl, '/api/teacher/custom-registers', {
            method: 'PUT',
            headers: { Cookie: teacherCookie },
            body: {
                registers: [{
                    key: 'bigdelta',
                    label: '超大加分',
                    options: ['通过'],
                    points: { 通过: { zizai: 60, balance: 60, category: '学业' } }
                }]
            }
        });
        assert.equal(badDelta.status, 400);

        // 大屏标题含成绩敏感词拦截
        const badKiosk = await request(baseUrl, '/api/teacher/custom-registers', {
            method: 'PUT',
            headers: { Cookie: teacherCookie },
            body: {
                registers: [{
                    key: 'badcard',
                    label: '背诵',
                    options: ['通过'],
                    kioskCard: { enabled: true, title: '期末成绩排名榜' }
                }]
            }
        });
        assert.equal(badKiosk.status, 400);

        // 保存合法的两个自定义登记项（poem 与 reading_big）
        const putOk = await request(baseUrl, '/api/teacher/custom-registers', {
            method: 'PUT',
            headers: { Cookie: teacherCookie },
            body: {
                registers: [
                    {
                        key: 'poem',
                        label: '古诗背诵',
                        description: '语文课代表登记古诗背诵过关',
                        enabled: true,
                        recorder: { teacher: true, officerRole: '语文课代表' },
                        options: ['通过', '未通过'],
                        points: {
                            通过: { zizai: 1, penalty: 0, balance: 1, category: '学业', subCategory: '古诗背诵', scene: '班级' }
                        },
                        period: 'long_term',
                        kioskCard: { enabled: true, title: '古诗背诵闯关榜', show: 'top_progress' },
                        emits: 'custom.poem.passed'
                    },
                    {
                        key: 'big_award',
                        label: '专项大额表彰',
                        enabled: true,
                        recorder: { teacher: true, officerRole: '' },
                        options: ['表彰'],
                        points: {
                            表彰: { zizai: 12, penalty: 0, balance: 12, category: '班务', scene: '班级' }
                        },
                        period: 'daily',
                        kioskCard: { enabled: false }
                    }
                ]
            }
        });
        assert.equal(putOk.status, 200);
        assert.equal(putOk.body.registers.length, 2);

        // 教师批量登记
        const recTeacher = await request(baseUrl, '/api/teacher/custom-registers/poem/record', {
            method: 'POST',
            headers: { Cookie: teacherCookie },
            body: { enrollmentIds: [wangEnrId], option: '通过', note: '静夜思' }
        });
        assert.equal(recTeacher.status, 200);
        assert.equal(recTeacher.body.recordedCount, 1);

        const statsRes = await request(baseUrl, '/api/teacher/custom-registers/poem/stats', {
            headers: { Cookie: teacherCookie }
        });
        assert.equal(statsRes.status, 200);
        assert.equal(statsRes.body.totalPassedCount, 1);
        assert.equal(statsRes.body.studentStats[0].name, '王同学');
    });

    // ==================== 2. 班委跨端自动投射 + 一体机大屏荣誉卡 ====================
    await t.test('2. Officer cross-end projection across terminal_mode & Kiosk honor progress card', async () => {
        // hybrid 模式下：语文课代表在平板可见 poem，纪律委员不可见
        const zhangRegs = await request(baseUrl, '/api/student/officer/custom-registers', {
            headers: { Cookie: pinMap['张同学'].cookie }
        });
        assert.equal(zhangRegs.status, 200);
        assert.deepEqual(zhangRegs.body.registers.map((r) => r.key), ['poem']);

        const liRegs = await request(baseUrl, '/api/student/officer/custom-registers', {
            headers: { Cookie: pinMap['李同学'].cookie }
        });
        assert.equal(liRegs.status, 200);
        assert.deepEqual(liRegs.body.registers, []);

        // 纪律委员尝试越权登记 poem -> 403 OFFICER_ROLE_MISMATCH
        const liForbidden = await request(baseUrl, '/api/student/officer/custom-registers/poem/record', {
            method: 'POST',
            headers: { Cookie: pinMap['李同学'].cookie },
            body: { enrollmentIds: [wangEnrId], option: '通过' }
        });
        assert.equal(liForbidden.status, 403);
        assert.equal(liForbidden.body.code, 'OFFICER_ROLE_MISMATCH');

        // 语文课代表在平板登记李同学 -> 实名标注（平板登记）
        const zhangTabletRec = await request(baseUrl, '/api/student/officer/custom-registers/poem/record', {
            method: 'POST',
            headers: { Cookie: pinMap['张同学'].cookie, 'Idempotency-Key': 'tablet_cr_1' },
            body: { enrollmentIds: [liEnrId], option: '通过', note: '平板抽背' }
        });
        assert.equal(zhangTabletRec.status, 200);
        assert.equal(zhangTabletRec.body.queuedForApproval, false);
        assert.match(zhangTabletRec.body.operatorLabel, /平板登记/);

        // 一体机解锁语文课代表 PIN 抽屉
        const kioskUnlock = await request(baseUrl, '/api/kiosk/actor/unlock', {
            method: 'POST',
            headers: { 'X-Kiosk-Token': kioskToken },
            body: { enrollmentId: zhangEnrId, pin: pinMap['张同学'].pin, scope: 'officer' }
        });
        assert.equal(kioskUnlock.status, 200);
        const actorToken = kioskUnlock.body.actorToken;

        const kioskOfficerRegs = await request(baseUrl, '/api/kiosk/officer/custom-registers', {
            headers: { 'X-Kiosk-Token': kioskToken, 'X-Kiosk-Actor-Token': actorToken }
        });
        assert.equal(kioskOfficerRegs.status, 200);
        assert.deepEqual(kioskOfficerRegs.body.registers.map((r) => r.key), ['poem']);

        const kioskRec = await request(baseUrl, '/api/kiosk/officer/custom-registers/poem/record', {
            method: 'POST',
            headers: {
                'X-Kiosk-Token': kioskToken,
                'X-Kiosk-Actor-Token': actorToken,
                'Idempotency-Key': 'kiosk_cr_1'
            },
            body: { enrollmentIds: [wangEnrId], option: '通过', note: '讲台背诵' }
        });
        assert.equal(kioskRec.status, 200);
        assert.match(kioskRec.body.operatorLabel, /一体机登记/);

        // 切换至 kiosk_only -> 平板班委自定义登记返回 403 TERMINAL_MODE_DISABLED
        await request(baseUrl, '/api/teacher/terminal-settings', {
            method: 'PUT',
            headers: { Cookie: teacherCookie },
            body: { terminalMode: 'kiosk_only' }
        });
        const tabletBlocked = await request(baseUrl, '/api/student/officer/custom-registers', {
            headers: { Cookie: pinMap['张同学'].cookie }
        });
        assert.equal(tabletBlocked.status, 403);
        assert.equal(tabletBlocked.body.code, 'TERMINAL_MODE_DISABLED');

        // 切换至 tablet_first -> 一体机班委自定义登记返回 403 TERMINAL_MODE_DISABLED
        await request(baseUrl, '/api/teacher/terminal-settings', {
            method: 'PUT',
            headers: { Cookie: teacherCookie },
            body: { terminalMode: 'tablet_first' }
        });
        const kioskBlocked = await request(baseUrl, '/api/kiosk/officer/custom-registers', {
            method: 'GET',
            headers: { 'X-Kiosk-Token': kioskToken, 'X-Kiosk-Actor-Token': actorToken }
        });
        assert.equal(kioskBlocked.status, 403);
        assert.equal(kioskBlocked.body.code, 'TERMINAL_MODE_DISABLED');

        // 恢复 hybrid 并校验 GET /api/kiosk/state 中的 customRegisterCards
        await request(baseUrl, '/api/teacher/terminal-settings', {
            method: 'PUT',
            headers: { Cookie: teacherCookie },
            body: { terminalMode: 'hybrid' }
        });
        const kioskState = await request(baseUrl, '/api/kiosk/state', {
            headers: { 'X-Kiosk-Token': kioskToken }
        });
        assert.equal(kioskState.status, 200);
        assert.ok(Array.isArray(kioskState.body.customRegisterCards));
        const poemCard = kioskState.body.customRegisterCards.find((c) => c.key === 'poem');
        assert.ok(poemCard);
        assert.equal(poemCard.title, '古诗背诵闯关榜');
        assert.ok(poemCard.topStudents.some((s) => s.name === '王同学' && s.passedCount >= 2));
        assert.equal(JSON.stringify(poemCard).includes('成绩'), false);
    });

    // ==================== 3. 规则引擎事件联动、once 防重、pet.boost、kiosk.announce 与深度熔断 ====================
    await t.test('3. Rules engine event linkage, once guard, pet.boost, kiosk.announce & depth circuit breaker', async () => {
        // 拒绝自循环规则
        const badSelfLoop = await request(baseUrl, '/api/teacher/rules', {
            method: 'PUT',
            headers: { Cookie: teacherCookie },
            body: {
                rules: [{
                    name: '自循环拦截测试',
                    when: { event: 'custom.loop.ping' },
                    then: [{ action: 'event.emit', event: 'custom.loop.ping' }]
                }]
            }
        });
        assert.equal(badSelfLoop.status, 400);
        assert.equal(badSelfLoop.body.code, 'INVALID_RULES');

        // 拒绝无 once 护栏的级联环路（含 event.emit 与 ledger.adjust -> std.points.changed 隐式环）
        const badMultiLoop = await request(baseUrl, '/api/teacher/rules', {
            method: 'PUT',
            headers: { Cookie: teacherCookie },
            body: {
                rules: [
                    { name: '环1', when: { event: 'custom.a.step' }, then: [{ action: 'event.emit', event: 'custom.b.step' }] },
                    { name: '环2', when: { event: 'custom.b.step' }, then: [{ action: 'event.emit', event: 'custom.a.step' }] }
                ]
            }
        });
        assert.equal(badMultiLoop.status, 400);

        const badLedgerLoop = await request(baseUrl, '/api/teacher/rules', {
            method: 'PUT',
            headers: { Cookie: teacherCookie },
            body: {
                rules: [{
                    name: '积分自循环拦截',
                    when: { event: 'std.points.changed@1' },
                    then: [{ action: 'ledger.adjust', zizai: 1, balance: 1, category: '学业', reason: '不应放行' }]
                }]
            }
        });
        assert.equal(badLedgerLoop.status, 400);
        assert.equal(badLedgerLoop.body.code, 'INVALID_RULES');

        // 保存规则：1) 古诗累计 2 次 -> 加 3 分 + 大屏公告 + 宠物加成 + 发射链式事件验证深度熔断
        const putRules = await request(baseUrl, '/api/teacher/rules', {
            method: 'PUT',
            headers: { Cookie: teacherCookie },
            body: {
                rules: [
                    {
                        id: 'rule_poem_2',
                        name: '古诗2首里程碑',
                        enabled: true,
                        when: { event: 'custom.poem.passed' },
                        if: { countInPeriod: { event: 'custom.poem.passed', period: 'long_term', gte: 2, once: true } },
                        then: [
                            { action: 'ledger.adjust', zizai: 3, penalty: 0, balance: 3, category: '学业', scene: '班级', reason: '{name}古诗连过2首奖励' },
                            { action: 'kiosk.announce', title: '{name}古诗过关达人！', subtitle: '奖励自在分 +3', tone: 'honor' },
                            { action: 'pet.boost', exp: 15, happiness: 10, energy: 8 },
                            { action: 'event.emit', event: 'custom.chain.hop1' }
                        ]
                    },
                    {
                        id: 'rule_hop1',
                        name: '深度链1',
                        enabled: true,
                        when: { event: 'custom.chain.hop1' },
                        then: [{ action: 'event.emit', event: 'custom.chain.hop2' }]
                    },
                    {
                        id: 'rule_hop2',
                        name: '深度链2',
                        enabled: true,
                        when: { event: 'custom.chain.hop2' },
                        then: [{ action: 'event.emit', event: 'custom.chain.hop3' }]
                    },
                    {
                        id: 'rule_hop3',
                        name: '深度链3（应被熔断）',
                        enabled: true,
                        when: { event: 'custom.chain.hop3' },
                        then: [{ action: 'ledger.adjust', zizai: 1, balance: 1, category: '学业', reason: '不应触发' }]
                    }
                ]
            }
        });
        assert.equal(putRules.status, 200);

        const ssePromise = readSseEventMatching(
            baseUrl,
            { 'X-Kiosk-Token': kioskToken },
            (evName, data) => evName === 'honor_popup' && String(data?.title || '').includes('古诗过关达人')
        );

        // 张同学第 1 次过关（poem 自身 +1，尚不满 2 次不触发规则）
        const z1 = await request(baseUrl, '/api/teacher/custom-registers/poem/record', {
            method: 'POST',
            headers: { Cookie: teacherCookie },
            body: { enrollmentIds: [zhangEnrId], option: '通过' }
        });
        assert.equal(z1.status, 200);

        // 张同学第 2 次过关（poem 自身 +1，达到 2 次，规则奖励 +3，共 +4；且触发 pet.boost + kiosk.announce + 深度熔断）
        const z2 = await request(baseUrl, '/api/teacher/custom-registers/poem/record', {
            method: 'POST',
            headers: { Cookie: teacherCookie },
            body: { enrollmentIds: [zhangEnrId], option: '通过' }
        });
        assert.equal(z2.status, 200);

        const honorEvent = await ssePromise;
        assert.ok(honorEvent, 'Expected kiosk SSE honor_popup from kiosk.announce');
        assert.match(honorEvent.data.title, /张同学古诗过关达人/);

        // 张同学第 3 次过关 -> countInPeriod.once=true 防止重复发奖（只增加 poem 自身的 +1）
        const z3 = await request(baseUrl, '/api/teacher/custom-registers/poem/record', {
            method: 'POST',
            headers: { Cookie: teacherCookie },
            body: { enrollmentIds: [zhangEnrId], option: '通过' }
        });
        assert.equal(z3.status, 200);

        // 核对张同学积分：初始 10 + poem 3次(+3) + 规则1次(+3) = 16
        const agentStuRes = await request(baseUrl, '/api/agent/students?q=张同学', {
            headers: { Cookie: teacherCookie }
        });
        assert.equal(agentStuRes.status, 200);
        assert.equal(agentStuRes.body.students[0].zizai, 16);

        // 核对宠物 manualBoosts 已累加
        const petRes = await request(baseUrl, '/api/student/pet', {
            headers: { Cookie: pinMap['张同学'].cookie }
        });
        assert.equal(petRes.status, 200);
        assert.equal(petRes.body.enabled, true);
        assert.ok((petRes.body.pet?.manualBoosts?.exp || 0) >= 15);

        // 核对规则执行日志中的 circuit_broken
        const logsRes = await request(baseUrl, '/api/teacher/rules/logs?limit=50', {
            headers: { Cookie: teacherCookie }
        });
        assert.equal(logsRes.status, 200);
        assert.ok(logsRes.body.logs.some((l) => l.ruleId === 'rule_poem_2' && l.status === 'executed'));
        assert.ok(logsRes.body.logs.some((l) => l.status === 'circuit_broken'));
    });

    // ==================== 4. .cmrule.json 导入导出 & 定时规则 run-scheduled + streakDays ====================
    await t.test('4. .cmrule.json import/export, scheduled rule dryRun & streakDays with simulated time', async () => {
        const exportRes = await request(baseUrl, '/api/teacher/rules/export-cmrule', {
            headers: { Cookie: teacherCookie }
        });
        assert.equal(exportRes.status, 200);
        assert.equal(exportRes.body.apiVersion, 'cm-rule/v1');
        assert.ok(Array.isArray(exportRes.body.registers));
        assert.ok(Array.isArray(exportRes.body.rules));

        // 导入新增 1 个登记项 + 1 条定时规则 + 1 条 3 天连续准点考勤规则
        const cmruleImport = {
            apiVersion: 'cm-rule/v1',
            name: '日常考勤与值日扩展包',
            registers: [
                {
                    key: 'clean_check',
                    label: '卫生检查',
                    enabled: true,
                    recorder: { teacher: true, officerRole: '纪律委员' },
                    options: ['合格', '待改进'],
                    points: {
                        合格: { zizai: 1, balance: 1, category: '卫生', scene: '班级' }
                    },
                    period: 'daily',
                    emits: 'custom.clean.checked'
                }
            ],
            rules: [
                {
                    id: 'rule_evening_summary',
                    name: '晚间自律定奖',
                    enabled: true,
                    when: { schedule: 'daily@20:00' },
                    if: { hasOfficerRole: '语文课代表' },
                    then: [
                        { action: 'ledger.adjust', zizai: 2, balance: 2, category: '班务', reason: '{name}每日课代表履职奖励' }
                    ]
                },
                {
                    id: 'rule_streak_att',
                    name: '连续3天准点全勤',
                    enabled: true,
                    when: { event: 'std.attendance.recorded@1' },
                    if: { streakDays: { event: 'std.attendance.recorded@1', status: 'ok', gte: 3, once: true } },
                    then: [
                        { action: 'ledger.adjust', zizai: 4, balance: 4, category: '出勤', reason: '{name}连续3天准点奖励' }
                    ]
                }
            ]
        };

        const importRes = await request(baseUrl, '/api/teacher/rules/import-cmrule', {
            method: 'POST',
            headers: { Cookie: teacherCookie },
            body: cmruleImport
        });
        assert.equal(importRes.status, 200);
        assert.ok(importRes.body.registers.some((r) => r.key === 'clean_check'));
        assert.ok(importRes.body.rules.some((r) => r.id === 'rule_evening_summary'));

        // 在真测试沙盒里验证定时规则 dryRun 与执行 + 连续 3 天考勤 streakDays
        const sbCreate = await request(baseUrl, '/api/test-sessions', {
            method: 'POST',
            headers: { Cookie: teacherCookie },
            body: {}
        });
        assert.equal(sbCreate.status, 200);
        const sid = sbCreate.body.sessionId;

        const day1Morning = new Date(2026, 4, 11, 6, 30, 0).getTime();
        const day2Morning = new Date(2026, 4, 12, 6, 30, 0).getTime();
        const day3Morning = new Date(2026, 4, 13, 6, 30, 0).getTime();
        const day3Evening = new Date(2026, 4, 13, 20, 30, 0).getTime();

        for (const ts of [day1Morning, day2Morning, day3Morning]) {
            const chk = await request(baseUrl, '/api/attendance/check-in', {
                method: 'POST',
                headers: {
                    Cookie: teacherCookie,
                    'X-Test-Session': sid,
                    'X-Test-Now': String(ts)
                },
                body: { studentName: '王同学' }
            });
            assert.equal(chk.status, 200);
        }

        // dryRun 预览不改变积分
        const dryRes = await request(baseUrl, '/api/teacher/rules/run-scheduled', {
            method: 'POST',
            headers: {
                Cookie: teacherCookie,
                'X-Test-Session': sid,
                'X-Test-Now': String(day3Evening)
            },
            body: { dryRun: true }
        });
        assert.equal(dryRes.status, 200);
        assert.equal(dryRes.body.dryRun, true);
        const eveningDry = dryRes.body.results.find((r) => r.ruleId === 'rule_evening_summary');
        assert.ok(eveningDry);
        assert.equal(eveningDry.matchedStudents.length, 1);
        assert.equal(eveningDry.matchedStudents[0].name, '张同学');

        // 正式运行定时规则
        const runRes = await request(baseUrl, '/api/teacher/rules/run-scheduled', {
            method: 'POST',
            headers: {
                Cookie: teacherCookie,
                'X-Test-Session': sid,
                'X-Test-Now': String(day3Evening)
            },
            body: { dryRun: false }
        });
        assert.equal(runRes.status, 200);
        const eveningRun = runRes.body.results.find((r) => r.ruleId === 'rule_evening_summary');
        assert.equal(eveningRun.executedCount, 1);

        // 同日再次执行跳过
        const runAgain = await request(baseUrl, '/api/teacher/rules/run-scheduled', {
            method: 'POST',
            headers: {
                Cookie: teacherCookie,
                'X-Test-Session': sid,
                'X-Test-Now': String(day3Evening)
            },
            body: { dryRun: false }
        });
        assert.equal(runAgain.status, 200);
        assert.equal(runAgain.body.results.find((r) => r.ruleId === 'rule_evening_summary').alreadyRanToday, true);

        // 核对沙盒内王同学获得了 streakDays +4（初始 6 + poem 2次(+2) + 连续3天准点(+4) = 12）
        const sbStudents = await request(baseUrl, '/api/agent/students', {
            headers: { Cookie: teacherCookie, 'X-Test-Session': sid }
        });
        const sbWang = sbStudents.body.students.find((s) => s.name === '王同学');
        assert.equal(sbWang.zizai, 12);

        await request(baseUrl, `/api/test-sessions/${sid}`, {
            method: 'DELETE',
            headers: { Cookie: teacherCookie }
        });
    });

    // ==================== 5. Gatekeeper 静态安全与 vm 沙盒干跑拦截 ====================
    await t.test('5. Gatekeeper static security & vm dry-run enforcement', async () => {
        const makeValidPlugin = (overrides = {}) => ({
            apiVersion: 'cm-plugin/v1',
            pluginId: 'custom.gate-test',
            name: '安全门测试插件',
            version: '1.0.0',
            kernelCompat: '>=2.0 <3.0',
            permissions: ['roster:read', 'storage:readwrite'],
            slots: {
                teacherPanel: { title: '测试面板' }
            },
            serverCode: 'exports.getViewData = function(ctx) { return { now: ctx.now(), count: 1 }; };',
            uiCode: 'exports.slots = { teacherPanel: function(api) { return api.h("div", null, "ok"); } };',
            ...overrides
        });

        // 拦截禁用词 (eval / fetch / process / Date.now / Date['now'] / new (Date)())
        for (const badCode of [
            'exports.getViewData = function() { return eval("1+1"); };',
            'exports.getViewData = function() { return fetch("/x"); };',
            'exports.getViewData = function() { return process.env; };',
            'exports.getViewData = function() { return Date.now(); };',
            'exports.getViewData = function() { return Date["now"](); };',
            'exports.getViewData = function() { return new (Date)(); };'
        ]) {
            const res = await request(baseUrl, '/api/agent/plugins/validate', {
                method: 'POST',
                headers: { Cookie: teacherCookie },
                body: makeValidPlugin({ serverCode: badCode })
            });
            assert.equal(res.status, 200);
            assert.equal(res.body.valid, false);
        }

        // P0 回归：拦截宿主机原型链逃逸 (ctx.now.constructor.constructor) 与 toJSON/getter 死循环 DoS
        const protoEscape = await request(baseUrl, '/api/agent/plugins/validate', {
            method: 'POST',
            headers: { Cookie: teacherCookie },
            body: makeValidPlugin({
                serverCode: 'exports.getViewData = function(ctx) { var F = ctx.now.constructor.constructor; return { v: F("return this.process.version")() }; };'
            })
        });
        assert.equal(protoEscape.status, 200);
        assert.equal(protoEscape.body.valid, false);

        const toJsonDos = await request(baseUrl, '/api/agent/plugins/validate', {
            method: 'POST',
            headers: { Cookie: teacherCookie },
            body: makeValidPlugin({
                serverCode: 'exports.getViewData = function() { return { toJSON: function() { while (true) {} } }; };'
            })
        });
        assert.equal(toJsonDos.status, 200);
        assert.equal(toJsonDos.body.valid, false);

        const getterDos = await request(baseUrl, '/api/agent/plugins/validate', {
            method: 'POST',
            headers: { Cookie: teacherCookie },
            body: makeValidPlugin({
                serverCode: 'exports.getViewData = function() { return { get x() { while (true) {} } }; };'
            })
        });
        assert.equal(getterDos.status, 200);
        assert.equal(getterDos.body.valid, false);

        // P0 回归：正则字面量 /'/ 不得吞噬后续危险调用，也不得通过 }); 逃逸 uiCode 函数体
        const regexSwallow = await request(baseUrl, '/api/agent/plugins/validate', {
            method: 'POST',
            headers: { Cookie: teacherCookie },
            body: makeValidPlugin({
                uiCode: "const r = /'/; window.fetch('/steal'); // '\nexports.slots = { teacherPanel: function(api) { return api.h('div', null, 'x'); } };"
            })
        });
        assert.equal(regexSwallow.status, 200);
        assert.equal(regexSwallow.body.valid, false);

        const uiBodyEscape = await request(baseUrl, '/api/agent/plugins/validate', {
            method: 'POST',
            headers: { Cookie: teacherCookie },
            body: makeValidPlugin({
                uiCode: '}); (function(){ return "x";'
            })
        });
        assert.equal(uiBodyEscape.status, 200);
        assert.equal(uiBodyEscape.body.valid, false);

        // 拦截规则包 pet.boost 越界与 when 双字段冲突
        const badPetBoostRule = await request(baseUrl, '/api/agent/plugins/validate', {
            method: 'POST',
            headers: { Cookie: teacherCookie },
            body: {
                apiVersion: 'cm-rule/v1',
                name: '宠物加成越界测试',
                rules: [{
                    name: '越界加成',
                    when: { event: 'custom.poem.passed', schedule: 'daily@20:00' },
                    then: [{ action: 'pet.boost', exp: 999 }]
                }]
            }
        });
        assert.equal(badPetBoostRule.status, 200);
        assert.equal(badPetBoostRule.body.valid, false);

        // 拦截外网 URL 与 JSX 尖括号语法
        const badUrl = await request(baseUrl, '/api/agent/plugins/validate', {
            method: 'POST',
            headers: { Cookie: teacherCookie },
            body: makeValidPlugin({ serverCode: 'exports.getViewData = function() { return { u: "https://evil.test" }; };' })
        });
        assert.equal(badUrl.body.valid, false);

        const badJsx = await request(baseUrl, '/api/agent/plugins/validate', {
            method: 'POST',
            headers: { Cookie: teacherCookie },
            body: makeValidPlugin({ uiCode: 'exports.slots = { teacherPanel: function() { return <div>JSX</div>; } };' })
        });
        assert.equal(badJsx.body.valid, false);

        // 拦截超体积 (>512KB)
        const huge = await request(baseUrl, '/api/agent/plugins/validate', {
            method: 'POST',
            headers: { Cookie: teacherCookie },
            body: makeValidPlugin({ description: 'x'.repeat(520 * 1024) })
        });
        assert.equal(huge.body.valid, false);

        // 拦截非标准分类与大屏成绩敏感词
        const badRule = await request(baseUrl, '/api/agent/plugins/validate', {
            method: 'POST',
            headers: { Cookie: teacherCookie },
            body: {
                apiVersion: 'cm-rule/v1',
                name: '违规规则包',
                rules: [{
                    name: '违规规则',
                    when: { event: 'custom.poem.passed' },
                    then: [
                        { action: 'ledger.adjust', delta: 2, category: '非标准类' },
                        { action: 'kiosk.announce', title: '期末成绩排名通报' }
                    ]
                }]
            }
        });
        assert.equal(badRule.body.valid, false);

        // 拦截 kiosk 沙盒干跑越权访问 ctx.exam
        const kioskExamAccess = await request(baseUrl, '/api/agent/plugins/validate', {
            method: 'POST',
            headers: { Cookie: teacherCookie },
            body: makeValidPlugin({
                permissions: ['exam:read'],
                serverCode: 'exports.getViewData = function(ctx) { return { list: ctx.exam.list() }; };'
            })
        });
        assert.equal(kioskExamAccess.body.valid, false);
        assert.match(kioskExamAccess.body.errors.join('\n'), /getViewData\(kiosk\)/);

        // 合法插件包通过校验与沙盒干跑
        const goodRes = await request(baseUrl, '/api/agent/plugins/validate', {
            method: 'POST',
            headers: { Cookie: teacherCookie },
            body: makeValidPlugin()
        });
        assert.equal(goodRes.status, 200);
        assert.equal(goodRes.body.valid, true);
        assert.equal(goodRes.body.kind, 'plugin');
    });

    // ==================== 6. 插件版本兼容检查：不兼容 kernelCompat 自动停用 ====================
    await t.test('6. Kernel compatibility check auto-disables incompatible plugins safely', async () => {
        const db = new Database(dbPath);
        db.prepare(`
            INSERT INTO plugin_packages (
                plugin_id, version, source, visibility, featured,
                author_name, maintainer_name, maintenance_status, kernel_compat,
                manifest_json, server_code, ui_code
            ) VALUES (?, ?, 'local', 'private', 0, 'test', 'test', 'active', ?, ?, '', '')
        `).run(
            'custom.future-plugin',
            '1.0.0',
            '>=9.0.0',
            JSON.stringify({ apiVersion: 'cm-plugin/v1', pluginId: 'custom.future-plugin', name: '未来底座插件', version: '1.0.0', kernelCompat: '>=9.0.0' })
        );
        db.prepare(`
            INSERT INTO class_plugins (class_id, plugin_id, version, enabled, disabled_reason, config_json)
            VALUES (?, 'custom.future-plugin', '1.0.0', 1, NULL, '{}')
        `).run(classId);
        db.close();

        const checkRes = await request(baseUrl, '/api/teacher/plugins/check-compat', {
            method: 'POST',
            headers: { Cookie: teacherCookie }
        });
        assert.equal(checkRes.status, 200);
        const futurePlugin = checkRes.body.plugins.find((p) => p.pluginId === 'custom.future-plugin');
        assert.ok(futurePlugin);
        assert.equal(futurePlugin.compatible, false);
        assert.equal(futurePlugin.enabled, false);
        assert.equal(futurePlugin.disabledReason, 'incompatible_kernel');

        // 试图手动重新启用不兼容插件应被 409 INCOMPATIBLE_KERNEL 拦截
        const toggleRes = await request(baseUrl, '/api/teacher/plugins/custom.future-plugin/toggle', {
            method: 'PUT',
            headers: { Cookie: teacherCookie },
            body: { enabled: true }
        });
        assert.equal(toggleRes.status, 409);
        assert.equal(toggleRes.body.code, 'INCOMPATIBLE_KERNEL');
    });

    // ==================== 7. 动态 AI 引导包接口 ====================
    await t.test('7. Dynamic AI guide pack includes class context with zero student PII', async () => {
        const res = await request(baseUrl, '/api/teacher/ai-guide-pack', {
            headers: { Cookie: teacherCookie }
        });
        assert.equal(res.status, 200);
        assert.ok(res.body.markdown.includes('cm-plugin/v1'));
        assert.ok(res.body.markdown.includes('custom.poem.passed'));
        assert.ok(res.body.context.officerRoles.some((r) => r.name === '语文课代表'));
        // 严禁包含学生姓名、PIN、成绩
        assert.equal(res.body.markdown.includes('张同学'), false);
        assert.equal(res.body.markdown.includes('135791'), false);
    });

    // ==================== 8. Plugin Dev Token 完整链与严禁直接转正 ====================
    await t.test('8. Plugin Dev Token workflow: dev-context -> validate -> push-sandbox, block direct promote (403), owner promotes', async () => {
        // 严禁在 plugin_dev 令牌混授正式账本写权限
        const badMix = await request(baseUrl, '/api/teacher/agent-tokens', {
            method: 'POST',
            headers: { Cookie: teacherCookie },
            body: {
                name: '越权开发令牌',
                tokenType: 'plugin_dev',
                scopes: ['plugin:dev', 'points:adjust'],
                ttlHours: 2
            }
        });
        assert.equal(badMix.status, 400);

        const createDev = await request(baseUrl, '/api/teacher/agent-tokens', {
            method: 'POST',
            headers: { Cookie: teacherCookie },
            body: {
                name: 'Workbuddy 开发助手',
                tokenType: 'plugin_dev',
                scopes: ['plugin:dev'],
                ttlHours: 2
            }
        });
        assert.equal(createDev.status, 201);
        const devToken = createDev.body.token;
        assert.ok(devToken.startsWith('cm_dev_'));

        // dev-context
        const ctxRes = await request(baseUrl, '/api/agent/plugins/dev-context', {
            headers: { Authorization: `Bearer ${devToken}` }
        });
        assert.equal(ctxRes.status, 200);
        assert.equal(ctxRes.body.context.terminalMode, 'hybrid');
        assert.equal(JSON.stringify(ctxRes.body).includes('张同学'), false);

        // validate + push-sandbox (L3 plugin)
        const pluginPkg = {
            apiVersion: 'cm-plugin/v1',
            pluginId: 'custom.reading-corner',
            name: '班级阅读角',
            version: '1.0.0',
            kernelCompat: 'cm-plugin/v1',
            permissions: ['roster:read', 'storage:readwrite'],
            slots: {
                kioskSlide: { title: '今日阅读打卡星光榜' }
            },
            serverCode: 'exports.getViewData = function(ctx) { return { date: ctx.time.formatDate(ctx.now()), stars: [] }; };',
            uiCode: 'exports.slots = { kioskSlide: function(api) { return api.h("div", null, "阅读角"); } };'
        };

        const valRes = await request(baseUrl, '/api/agent/plugins/validate', {
            method: 'POST',
            headers: { Authorization: `Bearer ${devToken}` },
            body: pluginPkg
        });
        assert.equal(valRes.status, 200);
        assert.equal(valRes.body.valid, true);

        const pushRes = await request(baseUrl, '/api/agent/plugins/push-sandbox', {
            method: 'POST',
            headers: { Authorization: `Bearer ${devToken}` },
            body: pluginPkg
        });
        assert.equal(pushRes.status, 201);
        const draftId = pushRes.body.draft.id;
        assert.equal(pushRes.body.draft.status, 'draft');
        assert.equal(pushRes.body.draft.source, 'agent_push');

        // 未转正前插件不在正式 class_plugins 中
        const prePlugins = await request(baseUrl, '/api/teacher/plugins', { headers: { Cookie: teacherCookie } });
        assert.equal(prePlugins.body.plugins.some((p) => p.pluginId === 'custom.reading-corner'), false);

        // Plugin Dev Token 严禁访问正式学生接口与直接转正 (全部 403)
        const devStu = await request(baseUrl, '/api/agent/students', {
            headers: { Authorization: `Bearer ${devToken}` }
        });
        assert.equal(devStu.status, 403);

        const devGrowth = await request(baseUrl, '/api/agent/growth-archive/summary', {
            headers: { Authorization: `Bearer ${devToken}` }
        });
        assert.equal(devGrowth.status, 403);

        const devPromote = await request(baseUrl, `/api/teacher/plugin-drafts/${draftId}/promote`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${devToken}` }
        });
        assert.equal(devPromote.status, 403);

        // 协管教师无权转正草稿
        const collabPromote = await request(baseUrl, `/api/teacher/plugin-drafts/${draftId}/promote`, {
            method: 'POST',
            headers: { Cookie: collabCookie, 'X-Class-Id': classId }
        });
        assert.equal(collabPromote.status, 403);

        // 主班主任网页端确认后转正成功
        const ownerPromote = await request(baseUrl, `/api/teacher/plugin-drafts/${draftId}/promote`, {
            method: 'POST',
            headers: { Cookie: teacherCookie }
        });
        assert.equal(ownerPromote.status, 200);
        assert.equal(ownerPromote.body.draft.status, 'promoted');
        assert.equal(ownerPromote.body.plugin.pluginId, 'custom.reading-corner');
        assert.equal(ownerPromote.body.plugin.enabled, true);

        // 也验证 L2 规则草稿推沙盒 + 丢弃草稿
        const l2Draft = {
            apiVersion: 'cm-rule/v1',
            name: 'AI 推送的草稿规则包',
            rules: [{
                name: 'AI草稿规则',
                when: { event: 'custom.poem.passed' },
                then: [{ action: 'kiosk.announce', title: 'AI草稿规则播报', tone: 'info' }]
            }]
        };
        const pushL2 = await request(baseUrl, '/api/agent/plugins/push-sandbox', {
            method: 'POST',
            headers: { Authorization: `Bearer ${devToken}` },
            body: l2Draft
        });
        assert.equal(pushL2.status, 201);
        assert.equal(pushL2.body.draft.kind, 'rule');
        const delDraft = await request(baseUrl, `/api/teacher/plugin-drafts/${pushL2.body.draft.id}`, {
            method: 'DELETE',
            headers: { Cookie: teacherCookie }
        });
        assert.equal(delDraft.status, 200);
    });

    // ==================== 9. Agent 日常操作员受限令牌 + 审计留痕 + 撤回 + 吊销 ====================
    await t.test('9. Agent operator token scopes, maxDelta cap, audit trail, teacher revert & instant revocation', async () => {
        const createOp = await request(baseUrl, '/api/teacher/agent-tokens', {
            method: 'POST',
            headers: { Cookie: teacherCookie },
            body: {
                name: '桌面整理助手',
                tokenType: 'operator',
                scopes: ['students:read', 'points:adjust', 'custom-register:write', 'growth:read'],
                maxDelta: 5
            }
        });
        assert.equal(createOp.status, 201);
        const opToken = createOp.body.token;
        const opTokenId = createOp.body.tokenInfo.id;
        assert.ok(opToken.startsWith('cm_agt_'));

        // 读取学生列表与成长摘要（无成绩）
        const stuRes = await request(baseUrl, '/api/agent/students', {
            headers: { Authorization: `Bearer ${opToken}` }
        });
        assert.equal(stuRes.status, 200);
        const beforeLi = stuRes.body.students.find((s) => s.name === '李同学');
        assert.ok(beforeLi);

        const growthRes = await request(baseUrl, '/api/agent/growth-archive/summary', {
            headers: { Authorization: `Bearer ${opToken}` }
        });
        assert.equal(growthRes.status, 200);
        assert.equal(JSON.stringify(growthRes.body).includes('examScores'), false);

        // 超 maxDelta=5 拦截 403
        const overDelta = await request(baseUrl, '/api/agent/points/adjust', {
            method: 'POST',
            headers: { Authorization: `Bearer ${opToken}`, 'Idempotency-Key': 'agt_over_1' },
            body: { studentName: '李同学', delta: 8, reason: '超限加分' }
        });
        assert.equal(overDelta.status, 403);
        assert.equal(overDelta.body.code, 'AGENT_MAX_DELTA_EXCEEDED');

        // 缺少 points:set scope 拦截 403
        const noSetScope = await request(baseUrl, '/api/agent/points/set', {
            method: 'POST',
            headers: { Authorization: `Bearer ${opToken}`, 'Idempotency-Key': 'agt_noset_1' },
            body: {
                studentName: '李同学',
                expectedUpdatedAt: stuRes.body.updatedAt,
                values: { zizai: 10 },
                reason: '越权改分'
            }
        });
        assert.equal(noSetScope.status, 403);
        assert.equal(noSetScope.body.code, 'AGENT_SCOPE_DENIED');

        // 合规加分（delta: 3 <= 5，无需 X-Maintenance-Token）
        const adjOk = await request(baseUrl, '/api/agent/points/adjust', {
            method: 'POST',
            headers: { Authorization: `Bearer ${opToken}`, 'Idempotency-Key': 'agt_ok_1' },
            body: { studentName: '李同学', delta: 3, category: '班务', scene: '班级', reason: 'AI代记桌面加分' }
        });
        assert.equal(adjOk.status, 200);
        assert.equal(adjOk.body.student.zizai, beforeLi.zizai + 3);

        // Agent 触发自定义登记：分值 1 <= 5 成功，分值 12 > 5 拦截 403
        const regOver = await request(baseUrl, '/api/agent/custom-registers/big_award/record', {
            method: 'POST',
            headers: { Authorization: `Bearer ${opToken}` },
            body: { enrollmentIds: [liEnrId], option: '表彰' }
        });
        assert.equal(regOver.status, 403);
        assert.equal(regOver.body.code, 'AGENT_MAX_DELTA_EXCEEDED');

        const regOk = await request(baseUrl, '/api/agent/custom-registers/poem/record', {
            method: 'POST',
            headers: { Authorization: `Bearer ${opToken}`, 'Idempotency-Key': 'agt_cr_idem_1' },
            body: { enrollmentIds: [liEnrId], option: '通过', note: 'AI助手代录' }
        });
        assert.equal(regOk.status, 200);
        assert.equal(regOk.body.replayed, false);

        // 幂等重放不重复写账本也不重复加分
        const regReplay = await request(baseUrl, '/api/agent/custom-registers/poem/record', {
            method: 'POST',
            headers: { Authorization: `Bearer ${opToken}`, 'Idempotency-Key': 'agt_cr_idem_1' },
            body: { enrollmentIds: [liEnrId], option: '通过', note: 'AI助手代录' }
        });
        assert.equal(regReplay.status, 200);
        assert.equal(regReplay.body.replayed, true);

        const regConflict = await request(baseUrl, '/api/agent/custom-registers/poem/record', {
            method: 'POST',
            headers: { Authorization: `Bearer ${opToken}`, 'Idempotency-Key': 'agt_cr_idem_1' },
            body: { enrollmentIds: [liEnrId], option: '未通过', note: 'AI助手代录' }
        });
        assert.equal(regConflict.status, 409);
        assert.equal(regConflict.body.code, 'IDEMPOTENCY_KEY_REUSED');

        // 审计列表显示 operator_type = 'agent' 流水，标注 canRevert 并支持核心流水一键撤回
        const auditRes = await request(baseUrl, '/api/teacher/agent-tokens/audit', {
            headers: { Cookie: teacherCookie }
        });
        assert.equal(auditRes.status, 200);
        const adjAudit = auditRes.body.entries.find((e) => e.reason === 'AI代记桌面加分');
        assert.ok(adjAudit);
        assert.equal(adjAudit.operatorLabel, 'AI助手-桌面整理助手');
        assert.equal(adjAudit.operatorId, opTokenId);
        assert.equal(adjAudit.canRevert, true);
        const crAudit = auditRes.body.entries.find((e) => e.sourcePluginId === 'official.custom-register');
        assert.ok(crAudit);
        assert.equal(crAudit.canRevert, false);

        const revertRes = await request(baseUrl, '/api/teacher/ledger/revert', {
            method: 'POST',
            headers: { Cookie: teacherCookie },
            body: { ledgerIds: [adjAudit.id] }
        });
        assert.equal(revertRes.status, 200);

        // 吊销令牌后立刻返回 401
        const revokeRes = await request(baseUrl, `/api/teacher/agent-tokens/${opTokenId}`, {
            method: 'DELETE',
            headers: { Cookie: teacherCookie }
        });
        assert.equal(revokeRes.status, 200);

        const afterRevoke = await request(baseUrl, '/api/agent/students', {
            headers: { Authorization: `Bearer ${opToken}` }
        });
        assert.equal(afterRevoke.status, 401);
        assert.equal(afterRevoke.body.code, 'AGENT_TOKEN_REVOKED');

        // 验证带 points:set 的令牌受 maxDelta 约束且禁止跨班访问
        const createSetOp = await request(baseUrl, '/api/teacher/agent-tokens', {
            method: 'POST',
            headers: { Cookie: teacherCookie },
            body: {
                name: '校准专员',
                tokenType: 'operator',
                scopes: ['students:read', 'points:set'],
                maxDelta: 4
            }
        });
        assert.equal(createSetOp.status, 201);
        const setToken = createSetOp.body.token;
        const qStu = await request(baseUrl, '/api/agent/students?q=李同学', {
            headers: { Authorization: `Bearer ${setToken}` }
        });
        assert.equal(qStu.status, 200);
        const liBeforeSet = qStu.body.students[0];

        const crossClass = await request(baseUrl, '/api/agent/students', {
            headers: { Authorization: `Bearer ${setToken}`, 'X-Class-Id': 'cls_foreign_999' }
        });
        assert.equal(crossClass.status, 403);
        assert.equal(crossClass.body.code, 'CLASS_ACCESS_DENIED');

        const overSet = await request(baseUrl, '/api/agent/points/set', {
            method: 'POST',
            headers: { Authorization: `Bearer ${setToken}`, 'Idempotency-Key': 'set_over_1' },
            body: {
                studentName: '李同学',
                expectedUpdatedAt: qStu.body.updatedAt,
                values: { zizai: liBeforeSet.zizai + 10 },
                reason: '超限校准'
            }
        });
        assert.equal(overSet.status, 403);
        assert.equal(overSet.body.code, 'AGENT_MAX_DELTA_EXCEEDED');

        const okSet = await request(baseUrl, '/api/agent/points/set', {
            method: 'POST',
            headers: { Authorization: `Bearer ${setToken}`, 'Idempotency-Key': 'set_ok_1' },
            body: {
                studentName: '李同学',
                expectedUpdatedAt: qStu.body.updatedAt,
                values: { zizai: liBeforeSet.zizai + 2 },
                reason: '合规校准'
            }
        });
        assert.equal(okSet.status, 200);
        assert.equal(okSet.body.student.zizai, liBeforeSet.zizai + 2);

        // P1 回归：IEEE-754 浮点误差容忍（-4.9 -> 0.1 绝对差值为 5，带 4 位上限设为 5 验证 0.1 - (-4.9)）
        const setToNeg49 = await request(baseUrl, '/api/agent/points/set', {
            method: 'POST',
            headers: { Cookie: teacherCookie, 'X-Maintenance-Token': maintToken, 'Idempotency-Key': 'set_float_prep' },
            body: {
                studentName: '李同学',
                expectedUpdatedAt: okSet.body.updatedAt,
                values: { balance: -4.9 },
                reason: '构造浮点测试基准'
            }
        });
        assert.equal(setToNeg49.status, 200);

        const createFloatToken = await request(baseUrl, '/api/teacher/agent-tokens', {
            method: 'POST',
            headers: { Cookie: teacherCookie },
            body: {
                name: '浮点精度专员',
                tokenType: 'operator',
                scopes: ['students:read', 'points:set'],
                maxDelta: 5
            }
        });
        assert.equal(createFloatToken.status, 201);
        const floatOkSet = await request(baseUrl, '/api/agent/points/set', {
            method: 'POST',
            headers: { Authorization: `Bearer ${createFloatToken.body.token}`, 'Idempotency-Key': 'set_float_ok' },
            body: {
                studentName: '李同学',
                expectedUpdatedAt: setToNeg49.body.updatedAt,
                values: { balance: 0.1 },
                reason: '浮点边界差值恰好5分'
            }
        });
        assert.equal(floatOkSet.status, 200);
        assert.equal(floatOkSet.body.student.balance, 0.1);
    });

    // ==================== 10. 1.x 旧版 Agent API 向后兼容 ====================
    await t.test('10. Legacy 1.x Agent API (Cookie + X-Maintenance-Token) remains 100% compatible', async () => {
        const noMaint = await request(baseUrl, '/api/agent/points/adjust', {
            method: 'POST',
            headers: { Cookie: teacherCookie, 'Idempotency-Key': 'v1_nomaint_1' },
            body: { studentName: '王同学', delta: 2, reason: '缺少维护令牌' }
        });
        assert.equal(noMaint.status, 403);
        assert.equal(noMaint.body.code, 'MAINTENANCE_AUTH_REQUIRED');

        const q1 = await request(baseUrl, '/api/agent/students?q=王同学', {
            headers: { Cookie: teacherCookie }
        });
        assert.equal(q1.status, 200);
        const beforeWang = q1.body.students[0];

        const adj1 = await request(baseUrl, '/api/agent/points/adjust', {
            method: 'POST',
            headers: { Cookie: teacherCookie, 'X-Maintenance-Token': maintToken, 'Idempotency-Key': 'v1_adj_1' },
            body: { studentName: '王同学', delta: 2, reason: '1.x兼容加分' }
        });
        assert.equal(adj1.status, 200);
        assert.equal(adj1.body.student.zizai, beforeWang.zizai + 2);

        const set1 = await request(baseUrl, '/api/agent/points/set', {
            method: 'POST',
            headers: { Cookie: teacherCookie, 'X-Maintenance-Token': maintToken, 'Idempotency-Key': 'v1_set_1' },
            body: {
                studentName: '王同学',
                expectedUpdatedAt: adj1.body.updatedAt,
                values: { balance: beforeWang.balance + 10 },
                reason: '1.x兼容直接校准余额'
            }
        });
        assert.equal(set1.status, 200);
        assert.equal(set1.body.student.balance, beforeWang.balance + 10);
    });

    // ==================== 11. 真测试沙盒隔离 ====================
    await t.test('11. True test sandbox isolates custom registers and rules engine from formal DB', async () => {
        const formalBefore = await request(baseUrl, '/api/agent/students?q=张同学', {
            headers: { Cookie: teacherCookie }
        });
        const formalZizaiBefore = formalBefore.body.students[0].zizai;

        const sbCreate = await request(baseUrl, '/api/test-sessions', {
            method: 'POST',
            headers: { Cookie: teacherCookie },
            body: {}
        });
        assert.equal(sbCreate.status, 200);
        const sid = sbCreate.body.sessionId;

        // 仅在沙盒新增一个登记项与联动规则并触发
        const putSbReg = await request(baseUrl, '/api/teacher/custom-registers', {
            method: 'PUT',
            headers: { Cookie: teacherCookie, 'X-Test-Session': sid },
            body: {
                registers: [{
                    key: 'sb_only',
                    label: '沙盒专属实验登记',
                    enabled: true,
                    options: ['通过'],
                    points: { 通过: { zizai: 5, balance: 5, category: '班务', scene: '班级' } },
                    emits: 'custom.sb.only'
                }]
            }
        });
        assert.equal(putSbReg.status, 200);

        const putSbRule = await request(baseUrl, '/api/teacher/rules', {
            method: 'PUT',
            headers: { Cookie: teacherCookie, 'X-Test-Session': sid },
            body: {
                rules: [{
                    id: 'rule_sb_only',
                    name: '沙盒联动',
                    enabled: true,
                    when: { event: 'custom.sb.only' },
                    then: [{ action: 'ledger.adjust', zizai: 4, balance: 4, category: '班务', reason: '沙盒联动奖励' }]
                }]
            }
        });
        assert.equal(putSbRule.status, 200);

        const recSb = await request(baseUrl, '/api/teacher/custom-registers/sb_only/record', {
            method: 'POST',
            headers: { Cookie: teacherCookie, 'X-Test-Session': sid },
            body: { enrollmentIds: [zhangEnrId], option: '通过' }
        });
        assert.equal(recSb.status, 200);

        const sbAfter = await request(baseUrl, '/api/agent/students?q=张同学', {
            headers: { Cookie: teacherCookie, 'X-Test-Session': sid }
        });
        assert.equal(sbAfter.body.students[0].zizai, formalZizaiBefore + 9);

        // 验证正式库零污染
        const formalRegs = await request(baseUrl, '/api/teacher/custom-registers', {
            headers: { Cookie: teacherCookie }
        });
        assert.equal(formalRegs.body.registers.some((r) => r.key === 'sb_only'), false);

        const formalAfter = await request(baseUrl, '/api/agent/students?q=张同学', {
            headers: { Cookie: teacherCookie }
        });
        assert.equal(formalAfter.body.students[0].zizai, formalZizaiBefore);

        await request(baseUrl, `/api/test-sessions/${sid}`, {
            method: 'DELETE',
            headers: { Cookie: teacherCookie }
        });
    });

    // ==================== 12. 物理终端防火墙 + 隐藏入口静态契约 ====================
    await t.test('12. Physical terminal firewall blocks kiosk access (incl. /api/agent/*) & nav entry remains hidden', async () => {
        const fwTokenRes = await request(baseUrl, '/api/teacher/agent-tokens', {
            method: 'POST',
            headers: { Cookie: teacherCookie },
            body: {
                name: '防火墙验证令牌',
                tokenType: 'operator',
                scopes: ['students:read', 'points:adjust', 'points:set', 'custom-register:write', 'growth:read'],
                maxDelta: 5
            }
        });
        assert.equal(fwTokenRes.status, 201);
        const fwToken = fwTokenRes.body.token;

        for (const [method, blockedPath] of [
            ['GET', '/api/kiosk/agent-tokens'],
            ['GET', '/api/kiosk/plugin-drafts'],
            ['GET', '/api/kiosk/ai-guide-pack'],
            ['GET', '/api/teacher/agent-tokens'],
            ['GET', '/api/teacher/plugin-drafts'],
            ['GET', '/api/teacher/ai-guide-pack'],
            ['GET', '/api/agent/growth-archive/summary'],
            ['GET', '/api/agent/students'],
            ['POST', '/api/agent/points/adjust'],
            ['POST', '/api/agent/points/set'],
            ['POST', '/api/agent/custom-registers/poem/record']
        ]) {
            const res = await request(baseUrl, blockedPath, {
                method,
                headers: {
                    Cookie: kioskCookie,
                    'X-Kiosk-Token': kioskToken,
                    Authorization: `Bearer ${fwToken}`
                },
                body: method === 'POST' ? {} : undefined
            });
            assert.equal(res.status, 403, `Expected 403 for ${method} ${blockedPath}`);
            assert.equal(res.body.code, 'KIOSK_PRIVACY_BLOCKED');
        }

        const healthRes = await request(baseUrl, '/api/health');
        assert.equal(healthRes.status, 200);
        assert.match(String(healthRes.body.checks.database.schemaVersion), /^2\.0-stage\d+$/);
        const providersRes = await request(baseUrl, '/api/auth/providers');
        assert.equal(providersRes.status, 200);
        assert.match(String(providersRes.body.runtime.version), /^v2\.0-stage\d+$/);

        const navSource = fs.readFileSync(path.join(ROOT_DIR, 'public/nav/module.js'), 'utf8');
        assert.match(navSource, /\/\/\s*\{\s*id:\s*'terminals'/);
        assert.doesNotMatch(navSource, /\{\s*id:\s*'(custom_register|ai_studio|agent_tokens)'/);

        const terminalsSource = fs.readFileSync(path.join(ROOT_DIR, 'public/teacher/terminals-module.js'), 'utf8');
        assert.match(terminalsSource, /id:\s*'custom_register'/);
        assert.match(terminalsSource, /id:\s*'ai_studio'/);
        assert.match(terminalsSource, /id:\s*'agent_tokens'/);
        assert.match(terminalsSource, /createStage3TeacherPanels/);

        const scriptSource = fs.readFileSync(path.join(ROOT_DIR, 'public/script.js'), 'utf8');
        assert.match(scriptSource, /teacher\/stage3-panels\.js/);
    });

    // ==================== 13. P1 回归：先审后效班委自定义登记审批同步、零分守卫、禁止自评与班委幂等防重 ====================
    await t.test('13. Approval-required officer custom register lifecycle, zero-point guard, allowSelfAdjust & officer idempotency', async () => {
        // 1) 为班委开启直通和先审后效自定义登记幂等测试
        const officerSelfFail = await request(baseUrl, '/api/student/officer/custom-registers/poem/record', {
            method: 'POST',
            headers: { Cookie: pinMap['张同学'].cookie, 'Idempotency-Key': 'off_self_1' },
            body: { enrollmentIds: [zhangEnrId], option: '通过' }
        });
        assert.equal(officerSelfFail.status, 403);
        assert.equal(officerSelfFail.body.code, 'SELF_ADJUSTMENT_FORBIDDEN');

        const statsBeforeIdem = await request(baseUrl, '/api/teacher/custom-registers/poem/stats', {
            headers: { Cookie: teacherCookie }
        });
        const passedBeforeIdem = statsBeforeIdem.body.totalPassedCount;

        const offFirst = await request(baseUrl, '/api/student/officer/custom-registers/poem/record', {
            method: 'POST',
            headers: { Cookie: pinMap['张同学'].cookie, 'Idempotency-Key': 'off_idem_replay_1' },
            body: { enrollmentIds: [wangEnrId], option: '通过', note: '首录' }
        });
        assert.equal(offFirst.status, 200);
        assert.equal(offFirst.body.replayed, false);

        const offReplay = await request(baseUrl, '/api/student/officer/custom-registers/poem/record', {
            method: 'POST',
            headers: { Cookie: pinMap['张同学'].cookie, 'Idempotency-Key': 'off_idem_replay_1' },
            body: { enrollmentIds: [wangEnrId], option: '通过', note: '首录' }
        });
        assert.equal(offReplay.status, 200);
        assert.equal(offReplay.body.replayed, true);

        const statsAfterIdem = await request(baseUrl, '/api/teacher/custom-registers/poem/stats', {
            headers: { Cookie: teacherCookie }
        });
        assert.equal(statsAfterIdem.body.totalPassedCount, passedBeforeIdem + 1);

        // 2) 纪律委员（approvalRequired: true）授权卫生+纪律后登记 clean_check：
        //    - 有积分选项("合格", +1分)进入待审池，不计入 stats；教师审批通过后同步为 applied 且计入 stats 并触发规则奖励
        //    - 零分选项("待改进", 0分)同样不得绕过先审后效直接生效或计入 stats
        const updateDiscRole = await request(baseUrl, `/api/teacher/roles/${roleDiscipline.body.role.id}`, {
            method: 'PUT',
            headers: { Cookie: teacherCookie },
            body: {
                name: '纪律委员',
                approvalRequired: true,
                capabilities: {
                    allowedCategories: ['纪律', '卫生'],
                    allowedScenes: ['班级'],
                    minDelta: -5,
                    maxDelta: 5,
                    dailyLimit: 20,
                    canRecordAttendance: true,
                    allowSelfAdjust: false
                }
            }
        });
        assert.equal(updateDiscRole.status, 200);
        await request(baseUrl, '/api/teacher/rules', {
            method: 'PUT',
            headers: { Cookie: teacherCookie },
            body: {
                rules: [{
                    id: 'rule_clean_approve_bonus',
                    name: '卫生审批后联动',
                    enabled: true,
                    when: { event: 'custom.clean.checked' },
                    then: [{ action: 'ledger.adjust', zizai: 2, balance: 2, category: '卫生', reason: '卫生审批通过联动奖励' }]
                }]
            }
        });

        const zeroPending = await request(baseUrl, '/api/student/officer/custom-registers/clean_check/record', {
            method: 'POST',
            headers: { Cookie: pinMap['李同学'].cookie, 'Idempotency-Key': 'clean_zero_1' },
            body: { enrollmentIds: [wangEnrId], option: '待改进' }
        });
        assert.equal(zeroPending.status, 200);
        assert.equal(zeroPending.body.queuedForApproval, true);

        const cleanPending = await request(baseUrl, '/api/student/officer/custom-registers/clean_check/record', {
            method: 'POST',
            headers: { Cookie: pinMap['李同学'].cookie, 'Idempotency-Key': 'clean_pass_1' },
            body: { enrollmentIds: [wangEnrId], option: '合格' }
        });
        assert.equal(cleanPending.status, 200);
        assert.equal(cleanPending.body.queuedForApproval, true);
        const pendingLedgerId = cleanPending.body.ledgerEntries[0].id;

        const cleanStatsBefore = await request(baseUrl, '/api/teacher/custom-registers/clean_check/stats', {
            headers: { Cookie: teacherCookie }
        });
        assert.equal(cleanStatsBefore.body.totalEntries, 0);
        assert.equal(cleanStatsBefore.body.totalPassedCount, 0);

        const wangBeforeApprove = (await request(baseUrl, '/api/agent/students?q=王同学', {
            headers: { Cookie: teacherCookie }
        })).body.students[0].zizai;

        // 教师审批通过 -> 同步 entries 为 applied（stats 变为 1），并补发 custom.clean.checked 触发规则 +2（总 +3）
        const approveRes = await request(baseUrl, '/api/teacher/ledger/approve', {
            method: 'POST',
            headers: { Cookie: teacherCookie },
            body: { ledgerIds: [pendingLedgerId] }
        });
        assert.equal(approveRes.status, 200);

        const cleanStatsAfter = await request(baseUrl, '/api/teacher/custom-registers/clean_check/stats', {
            headers: { Cookie: teacherCookie }
        });
        assert.equal(cleanStatsAfter.body.totalEntries, 1);
        assert.equal(cleanStatsAfter.body.totalPassedCount, 1);

        const wangAfterApprove = (await request(baseUrl, '/api/agent/students?q=王同学', {
            headers: { Cookie: teacherCookie }
        })).body.students[0].zizai;
        assert.equal(wangAfterApprove, wangBeforeApprove + 3);
    });

    await t.test('qiwu7 opt-in, authorization, privacy, approvals and reversibility', async () => {
        const a = pinMap['张同学'].cookie;
        const b = pinMap['李同学'].cookie;
        async function call(cookie, path, body, status = 200, headers = {}, method = body ? 'POST' : 'GET') {
            const r = await request(baseUrl, '/api/' + path, { method, headers: { Cookie: cookie, ...headers }, body });
            assert.equal(r.status, status, path + ': ' + JSON.stringify(r.body).slice(0, 200));
            return r.body;
        }
        const teacher = (key, ...args) => call(teacherCookie, 'teacher/qiwu/' + key, ...args);
        const student = (key, ...args) => call(a, 'student/qiwu/' + key, ...args);
        const toggle = (id, enabled) => call(teacherCookie, 'teacher/plugins/' + id + '/toggle', { enabled }, 200, {}, 'PUT');
        const options = (await call(teacherCookie, 'teacher/plugins')).plugins.filter(p => p.pluginId.startsWith('official.qiwu-'));
        assert.equal(options.length, 7);
        await student('timer', undefined, 403);
        for (const p of options) {
            assert.equal(p.enabled, false);
            await toggle(p.pluginId, true);
        }
        assert.equal((await call(a,'student/me')).class.qiwu.length, 7);
        await call(collabCookie, 'teacher/qiwu/requests', undefined, 403, { 'X-Class-Id': classId });
        const market = await call(teacherCookie, 'teacher/market?channel=official_market');
        assert.equal(market.plugins.filter(p => p.pluginId.startsWith('official.qiwu-')).length, 7);
        const sb = await call(teacherCookie, 'test-sessions', {});
        const sandbox = { 'X-Test-Session': sb.sessionId };
        await call(teacherCookie, 'teacher/plugins/official.qiwu-rules/toggle', { enabled:true }, 200, sandbox, 'PUT');
        await teacher('rules', { action: 'publish', title: '沙盒', content: '不进入正式班', revision: 0 }, 200, sandbox);
        assert.equal((await teacher('rules')).versions.length, 0);
        await call(teacherCookie, 'test-sessions/' + sb.sessionId, undefined, 200, {}, 'DELETE');
        const before = (await call(a, 'student/me')).student.balance;
        const mine = await student('requests', { action: 'submit', kind: '学生自荐', content: '参加志愿活动', owner: liEnrId });
        const id = mine.list[0].id;
        assert.equal(mine.list[0].owner, zhangEnrId);
        await student('requests', { action: 'approve', id }, 403);
        await call(b, 'student/qiwu/requests', { action: 'withdraw', id }, 404);
        await teacher('requests', { action: 'approve', id, points: 2 });
        await teacher('requests', { action: 'approve', id, points: 2 }, 409);
        assert.equal((await call(a,'student/me')).student.balance, before + 2);
        const post = await student('requests', { action: 'submit', kind: '匿名表扬', content: '乐于助人' });
        await teacher('requests', { action: 'approve', id: post.list[0].id });
        const peer = await call(b, 'student/qiwu/requests');
        assert.equal(peer.list.length, 0);
        assert.deepEqual(Object.keys(peer.wall[0]).sort(), ['text','time']);
        const timer = await student('timer', { action: 'start', revision: 0, pomodoro: true });
        assert.equal(timer.limit, 1500000);
        await student('timer', { action: 'start', revision: 0 }, 409);
        for (const [i,action] of ['pause','resume','finish'].entries()) await student('timer', { action, revision: i+1 });
        const week = await teacher('week', { action: 'configure', revision: 0, base: 80 });
        await teacher('week', { action: 'close', revision: 1, check: week.check, note: '继续努力' });
        await teacher('week', { action: 'close', revision: 2, check: week.check, note: '重复' }, 409);
        assert.equal((await student('week')).history[0].row.id, zhangEnrId);
        const rule = { action: 'publish', title: '值日', content: '按时到岗', revision: 0 };
        await teacher('rules', { ...rule, image: 'https://example.com/a' }, 400);
        await teacher('rules', rule);
        await teacher('rules', { ...rule, revision: 1, title: '更新' });
        assert.equal((await student('rules')).versions.length, 1);
        const report = await teacher('reports', { action: 'publish', id: zhangEnrId, revision: 0, note: '表现很好' });
        assert.equal((await student('reports')).list.length, 1);
        const noExams = (await call(teacherCookie, 'teacher/class/export-bundle?includeExams=0')).bundle;
        assert.ok(!noExams.pluginStorage.some(r => r.pluginId === 'official.qiwu-reports'));
        assert.ok(!JSON.stringify(noExams).includes('表现很好'));
        const full = (await call(teacherCookie, 'teacher/class/export-bundle?includeExams=1')).bundle;
        // Earlier compatibility tests deliberately seeded an incompatible future plugin.
        full.plugins = full.plugins.filter(p => p.pluginId !== 'custom.future-plugin');
        const copy = await call(collabCookie, 'teacher/class/import-bundle', { mode: 'create_new', bundle: full });
        const copied = await call(collabCookie, 'teacher/qiwu/reports', undefined, 200, { 'X-Class-Id': copy.classId });
        assert.notEqual(copied.list[0].id, zhangEnrId);
        assert.equal(copied.list[0].id, copied.roster.find(r => r.name === '张同学').id);
        const kioskHeaders = { 'X-Kiosk-Token': kioskToken };
        const { board } = await call(kioskCookie, 'kiosk/state', undefined, 200, kioskHeaders);
        assert.deepEqual(board.qiwu.rule, { title: '更新', body: '按时到岗' });
        assert.deepEqual(board.qiwu.wall, peer.wall);
        assert.doesNotMatch(JSON.stringify(board.qiwu), /志愿活动|表现很好|张同学/);
        await call(a, 'student/qiwu/reports', undefined, 403, kioskHeaders);
        assert.equal((await call(b, 'student/qiwu/reports')).list.length, 0);
        await teacher('reports', { action: 'withdraw', revision: 1, reportId: report.list[0].reportId });
        assert.equal((await student('reports')).list.length, 0);
        const entries = (await student('inbox')).entries;
        assert.ok(entries.length);
        assert.ok((await student('inbox', { action: 'read', ids: entries.map(e => e.id) })).entries.every(e => e.read));
        const redemption = { itemId: 'qi-card' };
        const path = 'student/treasures/redeem';
        assert.ok((await call(a, path, redemption)).pending);
        await call(a, path, redemption, 409);
        const order = (await student('orders')).list[0];
        assert.equal((await call(a, 'student/me')).student.balance, before + 2);
        await teacher('orders', { action: 'approve', id: order.id });
        assert.equal((await call(a, 'student/me')).student.balance, before);
        const refund = { action: 'refund', id: order.id };
        await teacher('orders', refund, 403);
        await teacher('orders', refund, 200, { 'X-Maintenance-Token': maintToken });
        await teacher('orders', refund, 409, { 'X-Maintenance-Token': maintToken });
        assert.equal((await call(a, 'student/me')).student.balance, before + 2);
        const admin = accessCookieOf(await request(baseUrl,'/api/auth/login',{
            method:'POST',body:{username:'admin',password:'AdminPass123'}
        }));
        await call(admin,'admin/deployment',{mode:'school',schoolName:'测试学校'},200,{},'PUT');
        const center = 'teacher/market/updates';
        const act = (id,action,fields={},status=200)=>call(teacherCookie,center,{pluginId:id,action,...fields},status);
        const submit = (pkg,privateCopy=false,status=201)=>call(teacherCookie,'teacher/market/submissions',{
            pkg,privateCopy,note:'测试独立发布',targetChannel:privateCopy?'school_market':'official_market'
        },status);
        const approve = (sub,status=200)=>call(admin,'admin/market/submissions/'+sub.submission.id+'/review',{decision:'approve'},status);
        const assign = (id,username)=>call(admin,'admin/market/'+id+'/qiwu-maintainer',{username},200,{},'PUT');
        const params = {week:['weight',2],requests:['reward',3],timer:['minutes',15],rules:['preview',0],
            orders:['daily',1],reports:['exams',0],inbox:['count',1]};
        const releases = (await call(teacherCookie,center)).items.filter(x=>x.feature);
        assert.equal(releases.length,7);
        const originalBalance = (await call(a,'student/me')).student.balance;
        for (const original of releases) {
            const {id,feature} = original;
            const [k,v] = params[feature];
            assert.equal(original.canFork,true);
            await act(id,'edit',{},403);
            const {draft} = await act(id,'fork');
            const forkId = draft.pluginId;
            draft.settings[k]=v;
            await submit({...draft,serverCode:'void 0'},true,400);
            await submit({...draft,settings:{...draft.settings,[k]:999999}},true,400);
            await approve(await submit(draft,true));
            await act(forkId,'collect',{target:'1.0.0'});
            if (feature==='week') {
                const trial = await act(forkId,'trial');
                assert.ok(trial.rows.length>0);
                assert.ok(trial.rows.every(r=>Number.isFinite(r.before) && Number.isFinite(r.after)));
            }
            await act(forkId,'toggle',{version:'1.0.0'},409);
            await act(forkId,'switch',{version:'1.0.0',from:id+'@1.0.0'});
            const switched = await student(feature);
            assert.equal(switched.release,forkId+'@1.0.0');
            assert.equal(switched.settings[k],v);
            assert.equal((await call(a,'student/me')).class.qiwu.length,7);
            if(feature==='timer') {
                const session=await student('timer',{action:'start',revision:switched.revision,pomodoro:true});
                assert.equal(session.limit,900000);
            }
            if(feature==='week') {
                assert.equal(switched.history[0].row.id,zhangEnrId);
                assert.equal(switched.current.base,80);
            }
            if(feature==='orders') await call(a,path,redemption,429);
            if(feature==='inbox') assert.equal(switched.entries.length,1);
            await act(id,'switch',{version:'1.0.0',from:forkId+'@1.0.0'});
            await assign(id,'teacher_s3');
            const adminList=await call(admin,'admin/market');
            assert.equal(adminList.plugins.find(item=>item.pluginId===id).authorizedMaintainer,'teacher_s3');
            const edit = await act(id,'edit');
            assert.equal(edit.draft.version,'1.0.1');
            edit.draft.settings[k]=v;
            const sub=await submit(edit.draft);
            if (feature==='week') {
                await assign(id,'');
                await approve(sub,403);
                await assign(id,'teacher_s3');
            }
            await approve(sub);
            await submit(edit.draft,false,409);
            const all = (await call(teacherCookie,center)).items;
            assert.equal(all.find(x=>x.id===forkId).upstream,'1.0.1');
            assert.equal(all.find(x=>x.id===id).changes['settings.'+k][1],v);
            assert.equal((await student(feature)).release,id+'@1.0.0');
            await act(id,'schedule',{version:'1.0.0',target:'1.0.1'});
            await act(id,'cancel',{version:'1.0.0'});
            await act(id,'upgrade',{version:'1.0.0',target:'1.0.1'});
            assert.equal((await student(feature)).settings[k],v);
            if (feature==='timer') {
                const running = await student(feature);
                assert.equal(running.limit,900000);
                await student('timer',{action:'finish',revision:running.revision,release:id+'@1.0.0'},409);
                await student('timer',{action:'finish',revision:running.revision,release:running.release});
            }
            await act(id,'rollback',{version:'1.0.1',target:'1.0.0'});
            assert.equal((await student(feature)).settings[k],original.settings[k]);
            if (feature==='rules') {
                const shared = { ...draft,version:'1.0.1',name:'公开班规' };
                const queued = await call(teacherCookie,'teacher/market/submissions',{
                    pkg:shared,targetChannel:'school_market',note:'分享审核'
                },201);
                assert.ok(!(await call(teacherCookie,'teacher/market')).plugins.some(p=>p.pluginId===forkId));
                await approve(queued);
                assert.ok((await call(teacherCookie,'teacher/market')).plugins.some(p=>p.pluginId===forkId));
                await act(forkId,'upgrade',{version:'1.0.0',target:'1.0.1'});
                assert.equal((await student(feature)).release,id+'@1.0.0');
            }
        }
        assert.equal((await call(a,'student/me')).student.balance,originalBalance);
        for (const p of options) await toggle(p.pluginId, false);
        await student('requests', undefined, 403);
    });
});
