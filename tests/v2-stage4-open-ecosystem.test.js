const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const Database = require('better-sqlite3');

const { ensureSchema } = require('../database/schema');
const { hashPassword } = require('../utils/password');
const { SCHEMA_VERSION, APP_VERSION } = require('../utils/health');
const { ensureOfficialPluginCatalog } = require('../kernel/plugins');
const { ensureDeploymentSettings } = require('../kernel/auth-adapter');
const { validatePluginPackage } = require('../kernel/stage3-plugin-engine');
const {
    signOfficialPluginPackage,
    verifyOfficialPluginSignature
} = require('../kernel/stage4-market');
const {
    buildPersonalPackage
} = require('../scripts/build-personal-package');
const {
    executePluginAction
} = require('../kernel/stage4-plugin-runtime');
const {
    compilePluginUiSlots,
    renderPluginSlot
} = require('../public/core/plugin-ui-runtime');

const ROOT_DIR = path.resolve(__dirname, '..');
const SERVER_SCRIPT = path.join(ROOT_DIR, 'server.js');
const JWT_SECRET = 'stage4-e2e-jwt-secret-must-exceed-32-chars';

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

const buildSampleL3Plugin = ({
    pluginId = 'custom.reading-star',
    name = '班级阅读之星',
    version = '1.0.0',
    requires = [],
    permissions = [
        'roster:read',
        'ledger:read',
        'ledger:write',
        'storage:readwrite',
        'events:emit',
        'kiosk:public-action',
        'student:action',
        'student:officer-action'
    ],
    configSchema = [
        { key: 'bonusPoints', label: '打卡奖励积分', type: 'integer', default: 2, min: 1, max: 10 },
        { key: 'motto', label: '阅读标语', type: 'string', default: '每日十分钟' }
    ]
} = {}) => ({
    apiVersion: 'cm-plugin/v1',
    pluginId,
    name,
    version,
    description: '阅读打卡与互动展示插件',
    category: 'custom',
    kernelCompat: '^2.0.0',
    requires,
    permissions,
    emits: ['custom.reading.checked'],
    subscribes: [],
    slots: {
        teacherTab: { title: '阅读之星管理' },
        studentWidget: { title: '今日阅读卡片' },
        kioskSlide: { title: '班级阅读星光榜' },
        kioskActionModal: { title: '阅读赞一赞', buttonLabel: '点赞打卡' },
        officerPanel: { title: '阅读班委加分', requiredOfficerPermission: 'points' }
    },
    configSchema,
    serverCode: [
        'exports.getViewData = function(ctx) {',
        '  var list = ctx.roster ? ctx.roster.list() : [];',
        '  var logs = ctx.storage ? (ctx.storage.get("logs") || []) : [];',
        '  return {',
        '    terminal: ctx.viewer.terminalType,',
        '    actor: ctx.viewer.actorType,',
        '    studentCount: list.length,',
        '    bonusPoints: Number(ctx.config.bonusPoints || 2),',
        '    motto: ctx.config.motto || "",',
        '    logsCount: logs.length,',
        '    logs: logs',
        '  };',
        '};',
        'exports.actions = {',
        '  teacherCheckin: {',
        '    allowTeacher: true,',
        '    handler: function(ctx, payload) {',
        '      var eid = payload && payload.enrollmentId;',
        '      var bonus = Number(ctx.config.bonusPoints || 2);',
        '      var logs = ctx.storage.get("logs") || [];',
        '      logs.push({ by: "teacher", eid: eid, ts: ctx.now() });',
        '      ctx.storage.set("logs", logs);',
        '      if (eid) {',
        '        ctx.ledger.adjust({ enrollmentId: eid, zizai: bonus, balance: bonus, category: "学业", scene: "班级", reason: "阅读打卡奖励" });',
        '      }',
        '      ctx.events.emit("custom.reading.checked", { enrollmentId: eid || null });',
        '      return { ok: true, count: logs.length, bonus: bonus };',
        '    }',
        '  },',
        '  studentNote: {',
        '    allowStudent: true,',
        '    handler: function(ctx, payload) {',
        '      var count = Number(ctx.storage.get("stuNotes") || 0) + 1;',
        '      ctx.storage.set("stuNotes", count);',
        '      return { ok: true, stuNotes: count, book: String((payload && payload.book) || "") };',
        '    }',
        '  },',
        '  kioskLike: {',
        '    allowKiosk: true,',
        '    handler: function(ctx) {',
        '      var likes = Number(ctx.storage.get("kioskLikes") || 0) + 1;',
        '      ctx.storage.set("kioskLikes", likes);',
        '      return { ok: true, likes: likes };',
        '    }',
        '  },',
        '  officerAward: {',
        '    allowOfficer: true,',
        '    requiredOfficerPermission: "points",',
        '    handler: function(ctx, payload) {',
        '      var eid = payload && payload.enrollmentId;',
        '      ctx.ledger.adjust({ enrollmentId: eid, zizai: 1, balance: 1, category: "学业", scene: "班级", reason: "课代表阅读核验" });',
        '      return { ok: true, byOfficer: ctx.viewer.enrollmentId };',
        '    }',
        '  },',
        '  hangLoop: {',
        '    allowTeacher: true,',
        '    handler: function() {',
        '      while (true) {}',
        '    }',
        '  },',
        '  toJsonBomb: {',
        '    allowTeacher: true,',
        '    handler: function() {',
        '      return { toJSON: function() { while (true) {} } };',
        '    }',
        '  }',
        '};'
    ].join('\n'),
    uiCode: [
        'exports.slots = {',
        '  teacherTab: function(api) {',
        '    return api.h("div", { className: "p-2" }, "阅读之星: " + ((api.data && api.data.motto) || ""));',
        '  },',
        '  studentWidget: function(api) {',
        '    return api.h("div", null, "阅读计数");',
        '  },',
        '  kioskSlide: function(api) {',
        '    return api.h("div", null, "阅读星光榜");',
        '  },',
        '  kioskActionModal: function(api) {',
        '    return api.h("button", { type: "button" }, "点赞");',
        '  },',
        '  officerPanel: function(api) {',
        '    return api.h("div", null, "班委核验");',
        '  }',
        '};'
    ].join('\n')
});

test('L3 package validation retries a timed-out dry run once in a fresh sandbox', (t) => {
    const contexts = new Set();
    const runInContext = vm.runInContext;
    let remainingTimeouts = 1;
    t.mock.method(vm, 'runInContext', (source, context, options) => {
        assert.equal(options.timeout, 50);
        contexts.add(context);
        if (remainingTimeouts > 0) {
            remainingTimeouts--;
            throw Object.assign(new Error('Script execution timed out after 50ms'), {
                code: 'ERR_SCRIPT_EXECUTION_TIMEOUT'
            });
        }
        return runInContext(source, context, options);
    });

    const pkg = buildSampleL3Plugin();
    const recovered = validatePluginPackage(pkg);
    assert.equal(recovered.valid, true, recovered.errors.join('; '));
    assert.equal(contexts.size, 2);

    contexts.clear();
    remainingTimeouts = 3;
    const persistent = validatePluginPackage(pkg);
    assert.equal(persistent.valid, false);
    assert.match(persistent.errors[0], /timed out/);
    assert.equal(contexts.size, 2);
    assert.equal(remainingTimeouts, 1);
});

test('Stage 4 end-to-end: open ecosystem, 3-tier market, L3 isolated runtime, migration & security regressions', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-stage4-test-'));
    const dbPath = path.join(tmpDir, 'stage4.db');
    const backupDir = path.join(tmpDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });

    {
        const db = new Database(dbPath);
        db.pragma('journal_mode = WAL');
        db.pragma('foreign_keys = ON');
        ensureSchema(db);
        ensureOfficialPluginCatalog(db);
        ensureDeploymentSettings(db);
        db.prepare("INSERT INTO users (username, password_hash, role, email) VALUES ('admin', ?, 'admin', 'admin@s4.test')")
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
            JWT_SECRET,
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
        if (proc.exitCode !== null) throw new Error(`server exited prematurely:\n${stderr.join('')}`);
        try {
            if ((await fetch(`${baseUrl}/api/health`)).ok) break;
        } catch (_) {}
        await sleep(100);
    }

    // ==================== Setup Users, Teachers, Collaborator & Terminals ====================
    const adminLogin = await request(baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { username: 'admin', password: 'AdminPass123' }
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = accessCookieOf(adminLogin);

    const regA = await request(baseUrl, '/api/auth/register', {
        method: 'POST',
        body: { username: 'teacher_a_s4', password: 'Password123', email: 'ta@s4.test' }
    });
    assert.equal(regA.status, 200);
    const cookieA = accessCookieOf(regA);

    const regB = await request(baseUrl, '/api/auth/register', {
        method: 'POST',
        body: { username: 'teacher_b_s4', password: 'Password123', email: 'tb@s4.test' }
    });
    assert.equal(regB.status, 200);
    const cookieB = accessCookieOf(regB);

    const regCollab = await request(baseUrl, '/api/auth/register', {
        method: 'POST',
        body: { username: 'collab_s4', password: 'Password123', email: 'tc@s4.test' }
    });
    assert.equal(regCollab.status, 200);
    const cookieCollab = accessCookieOf(regCollab);

    // Setup maintenance passwords
    const maintSetupA = await request(baseUrl, '/api/maintenance/setup', {
        method: 'POST',
        headers: { Cookie: cookieA },
        body: { password: 'MaintPass123' }
    });
    assert.equal(maintSetupA.status, 200);
    const maintTokenA = maintSetupA.body.token;

    const maintSetupB = await request(baseUrl, '/api/maintenance/setup', {
        method: 'POST',
        headers: { Cookie: cookieB },
        body: { password: 'MaintPass123' }
    });
    assert.equal(maintSetupB.status, 200);

    const clsARes = await request(baseUrl, '/api/teacher/classes', { headers: { Cookie: cookieA } });
    assert.equal(clsARes.status, 200);
    const classIdA = clsARes.body.currentClassId;

    const clsBRes = await request(baseUrl, '/api/teacher/classes', { headers: { Cookie: cookieB } });
    assert.equal(clsBRes.status, 200);
    const classIdB = clsBRes.body.currentClassId;

    // Invite collaborator (no pointsWrite initially; test read-only GET /view protection later too)
    const inviteRes = await request(baseUrl, '/api/teacher/collaborators', {
        method: 'POST',
        headers: { Cookie: cookieA },
        body: {
            username: 'collab_s4',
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
    assert.equal(inviteRes.status, 201);

    // 1. Version & Hidden Nav Contract
    await t.test('1. Version is v2.0-stage4 and top-nav terminals entry remains hidden', async () => {
        const health = await request(baseUrl, '/api/health');
        assert.equal(health.status, 200);
        assert.equal(SCHEMA_VERSION, '2.0-stage4');
        assert.equal(APP_VERSION, 'v2.0-stage4');
        assert.equal(health.body.checks.database.schemaVersion, '2.0-stage4');

        const providers = await request(baseUrl, '/api/auth/providers');
        assert.equal(providers.status, 200);
        assert.equal(providers.body.runtime.version, 'v2.0-stage4');

        const navSource = fs.readFileSync(path.join(ROOT_DIR, 'public/nav/module.js'), 'utf8');
        assert.match(navSource, /\/\/\s*\{\s*id:\s*'terminals'/);
        assert.doesNotMatch(navSource, /\{\s*id:\s*'(market|personal_migration)'/);
    });

    // 9. Personal Quick Setup (run early to seed Class A cleanly)
    let stuLinEnrId = '';
    let stuZhaoEnrId = '';
    let stuLinCookie = '';
    let kioskTokenA = '';
    let kioskCookieA = '';

    await t.test('2. Personal Quick Setup wizard configures class, official plugins & initial students', async () => {
        const setupRes = await request(baseUrl, '/api/teacher/personal/quick-setup', {
            method: 'POST',
            headers: { Cookie: cookieA },
            body: {
                classId: classIdA,
                title: '青藤八年级（1）班',
                gradeLabel: '八年级',
                terminalMode: 'hybrid',
                allowKioskSelfService: true,
                enabledPlugins: ['official.attendance', 'official.pet', 'official.custom-register', 'official.rules'],
                initialStudents: [
                    { name: '林清雅', studentNo: 'S1001', group: '一组', dorm: '101', gender: '女', seatNo: '1' },
                    { name: '林清雅', studentNo: 'S1001_DUP' }, // duplicate name in class should be skipped
                    { name: '赵明轩', studentNo: 'S1002', group: '二组', dorm: '102', gender: '男', seatNo: '2' },
                    '陈星河'
                ]
            }
        });
        assert.equal(setupRes.status, 200);
        assert.equal(setupRes.body.title, '青藤八年级（1）班');
        assert.equal(setupRes.body.createdStudentsCount, 3);
        assert.equal(setupRes.body.skippedStudentsCount, 1);

        // Verify battle/pet flags synced into config.systemConfig.enabledFeatures
        const dataA = await request(baseUrl, '/api/data', { headers: { Cookie: cookieA } });
        assert.equal(dataA.status, 200);
        assert.equal(dataA.body.config.systemConfig.enabledFeatures.pet, true);
        assert.equal(dataA.body.config.systemConfig.enabledFeatures.battle, false);
        assert.equal(dataA.body.students.length, 3);

        // Save an exam archive in Class A (for privacy & migration exam toggle checks later)
        const saveExam = await request(baseUrl, '/api/data', {
            method: 'POST',
            headers: { Cookie: cookieA, 'X-Maintenance-Token': maintTokenA },
            body: {
                examArchives: {
                    version: 1,
                    exams: [{
                        id: 'ex_mid',
                        name: '期中统测',
                        ts: Date.now() - 60000,
                        records: { [dataA.body.students[0].id]: { totalAssigned: 590, math: 132 } },
                        ranks: { [dataA.body.students[0].id]: { c: 1, g: 5 } }
                    }],
                    latestExamId: 'ex_mid'
                },
                __meta: { updatedAt: Date.now(), baseUpdatedAt: dataA.body.__meta.updatedAt }
            }
        });
        assert.equal(saveExam.status, 200);

        // Provision student PINs & officer role ('学委' with canAdjustPoints -> 'points')
        const pinsRes = await request(baseUrl, '/api/teacher/students/pins', { headers: { Cookie: cookieA } });
        assert.equal(pinsRes.status, 200);
        stuLinEnrId = pinsRes.body.students.find((s) => s.name === '林清雅').enrollmentId;
        stuZhaoEnrId = pinsRes.body.students.find((s) => s.name === '赵明轩').enrollmentId;
        assert.ok(stuLinEnrId && stuZhaoEnrId);

        for (const [enrId, newPin] of [[stuLinEnrId, '112233'], [stuZhaoEnrId, '445566']]) {
            const gen = await request(baseUrl, `/api/teacher/students/${enrId}/pin`, {
                method: 'POST',
                headers: { Cookie: cookieA },
                body: { random: true }
            });
            assert.equal(gen.status, 200);
            const login = await request(baseUrl, '/api/student/auth/login', {
                method: 'POST',
                body: { classId: classIdA, enrollmentId: enrId, pin: gen.body.pin }
            });
            assert.equal(login.status, 200);
            const chg = await request(baseUrl, '/api/student/auth/change-pin', {
                method: 'POST',
                headers: { Cookie: `cm_student_token=${login.cookies.cm_student_token}` },
                body: { currentPin: gen.body.pin, newPin }
            });
            assert.equal(chg.status, 200);
            if (enrId === stuLinEnrId) {
                stuLinCookie = `cm_student_token=${chg.cookies.cm_student_token}`;
            }
        }

        const roleRes = await request(baseUrl, '/api/teacher/roles', {
            method: 'POST',
            headers: { Cookie: cookieA },
            body: {
                name: '学科代表',
                approvalRequired: false,
                capabilities: {
                    allowedCategories: ['学业', '班务'],
                    allowedScenes: ['班级'],
                    minDelta: -5,
                    maxDelta: 5,
                    dailyLimit: 20,
                    canAdjustPoints: true,
                    officerPermissions: ['points']
                }
            }
        });
        assert.equal(roleRes.status, 200);
        await request(baseUrl, `/api/teacher/roles/${roleRes.body.role.id}/members`, {
            method: 'PUT',
            headers: { Cookie: cookieA },
            body: { enrollmentIds: [stuLinEnrId] }
        });

        // Pair kiosk for Class A
        const pairCodeRes = await request(baseUrl, '/api/teacher/kiosk/pairing-code', {
            method: 'POST',
            headers: { Cookie: cookieA },
            body: { deviceName: 'Stage4教室一体机' }
        });
        assert.equal(pairCodeRes.status, 200);
        const pairRes = await request(baseUrl, '/api/kiosk/pair', {
            method: 'POST',
            body: { code: pairCodeRes.body.code }
        });
        assert.equal(pairRes.status, 200);
        kioskTokenA = pairRes.cookies.cm_kiosk_token;
        kioskCookieA = `cm_kiosk_token=${kioskTokenA}`;
    });

    // 3. HMAC Signing, 3-Tier Market Visibility, Deployment Gating, Cross-Tenant Isolation & Overwrite Protection
    const schoolReqPluginV1 = buildSampleL3Plugin({
        pluginId: 'custom.school-house-cup',
        name: '校级学院积分杯',
        version: '1.0.0',
        requires: ['school-mode'],
        configSchema: [
            { key: 'bonusPoints', label: '积分倍数', type: 'integer', default: 2, min: 1, max: 10 },
            { key: 'houseLabel', label: '学院标签', type: 'string', default: '星海书院' }
        ]
    });
    const schoolReqPluginV2 = buildSampleL3Plugin({
        pluginId: 'custom.school-house-cup',
        name: '校级学院积分杯',
        version: '2.0.0',
        requires: ['school-mode'],
        configSchema: [
            { key: 'bonusPoints', label: '积分倍数', type: 'integer', default: 3, min: 1, max: 10 },
            { key: 'houseLabel', label: '学院标签', type: 'string', default: '星海书院' }
        ]
    });

    const readingPluginV1 = buildSampleL3Plugin({
        pluginId: 'custom.reading-star',
        name: '班级阅读之星',
        version: '1.0.0'
    });

    await t.test('3. HMAC-SHA256 signing, 3-tier market gating, cross-tenant private isolation & overwrite guards', async () => {
        // Unit verification of canonical HMAC-SHA256 signing
        const sig1 = signOfficialPluginPackage(readingPluginV1, JWT_SECRET);
        const reordered = {
            uiCode: readingPluginV1.uiCode,
            serverCode: readingPluginV1.serverCode,
            version: readingPluginV1.version,
            pluginId: readingPluginV1.pluginId,
            name: readingPluginV1.name,
            apiVersion: readingPluginV1.apiVersion,
            kernelCompat: readingPluginV1.kernelCompat,
            permissions: [...readingPluginV1.permissions],
            requires: [...readingPluginV1.requires],
            emits: [...readingPluginV1.emits],
            subscribes: [...readingPluginV1.subscribes],
            slots: { ...readingPluginV1.slots }
        };
        assert.equal(verifyOfficialPluginSignature(reordered, sig1, JWT_SECRET), true);
        const tampered = { ...readingPluginV1, serverCode: readingPluginV1.serverCode + '\n// tampered' };
        assert.equal(verifyOfficialPluginSignature(tampered, sig1, JWT_SECRET), false);

        // Personal mode: Seed a school-market plugin and official-only requires plugin in DB, then check visibility
        const marketPersonal = await request(baseUrl, '/api/teacher/market', { headers: { Cookie: cookieA } });
        assert.equal(marketPersonal.status, 200);
        assert.equal(marketPersonal.body.deploymentMode, 'personal');
        assert.ok(marketPersonal.body.plugins.some((p) => p.pluginId === 'official.attendance'));

        // Publish to school market must fail in personal mode (403 SCHOOL_MODE_REQUIRED)
        const pubPersonalFail = await request(baseUrl, '/api/teacher/market/publish-school', {
            method: 'POST',
            headers: { Cookie: cookieA },
            body: { pluginId: 'custom.reading-star' }
        });
        assert.equal(pubPersonalFail.status, 403);
        assert.equal(pubPersonalFail.body.code, 'SCHOOL_MODE_REQUIRED');

        // Gatekeeper rejects unsafe offline package
        const badOffline = await request(baseUrl, '/api/teacher/market/import-offline', {
            method: 'POST',
            headers: { Cookie: cookieA },
            body: {
                autoInstall: true,
                pkg: {
                    ...readingPluginV1,
                    pluginId: 'custom.bad-pkg',
                    serverCode: 'exports.getViewData = function() { return process.env; };'
                }
            }
        });
        assert.equal(badOffline.status, 400);
        assert.equal(badOffline.body.code, 'VALIDATION_FAILED');

        // Offline import of school-mode required plugin fails in personal mode (403 SCHOOL_MODE_REQUIRED)
        const schoolReqPersonal = await request(baseUrl, '/api/teacher/market/import-offline', {
            method: 'POST',
            headers: { Cookie: cookieA },
            body: { autoInstall: true, pkg: schoolReqPluginV1 }
        });
        assert.equal(schoolReqPersonal.status, 403);
        assert.equal(schoolReqPersonal.body.code, 'SCHOOL_MODE_REQUIRED');

        // Teacher A imports readingPluginV1 offline as private class plugin
        const impOk = await request(baseUrl, '/api/teacher/market/import-offline', {
            method: 'POST',
            headers: { Cookie: cookieA },
            body: { autoInstall: true, pkg: readingPluginV1 }
        });
        assert.equal(impOk.status, 200);
        assert.equal(impOk.body.installed, true);
        assert.equal(impOk.body.source, 'imported');
        assert.equal(impOk.body.visibility, 'private');

        // Teacher A exports it back
        const expOk = await request(baseUrl, '/api/teacher/market/export/custom.reading-star', {
            headers: { Cookie: cookieA }
        });
        assert.equal(expOk.status, 200);
        assert.equal(expOk.body.package.pluginId, 'custom.reading-star');

        // P0 REGRESSION: Teacher B CANNOT install Teacher A's private plugin by passing explicit version!
        const stealInstall = await request(baseUrl, '/api/teacher/market/install', {
            method: 'POST',
            headers: { Cookie: cookieB },
            body: { pluginId: 'custom.reading-star', version: '1.0.0' }
        });
        assert.equal(stealInstall.status, 403);
        assert.equal(stealInstall.body.code, 'PLUGIN_NOT_IN_MARKET');

        // P0 REGRESSION: Teacher B CANNOT export or submit Teacher A's private plugin!
        const stealExport = await request(baseUrl, '/api/teacher/market/export/custom.reading-star', {
            headers: { Cookie: cookieB }
        });
        assert.equal(stealExport.status, 404);

        const stealSubmit = await request(baseUrl, '/api/teacher/market/submissions', {
            method: 'POST',
            headers: { Cookie: cookieB },
            body: { pluginId: 'custom.reading-star', version: '1.0.0', targetChannel: 'official_market' }
        });
        assert.equal(stealSubmit.status, 404);

        // P0 REGRESSION: Teacher B cannot overwrite Teacher A's private plugin version via import-offline
        const conflictImp = await request(baseUrl, '/api/teacher/market/import-offline', {
            method: 'POST',
            headers: { Cookie: cookieB },
            body: {
                pkg: {
                    ...readingPluginV1,
                    serverCode: 'exports.getViewData = function() { return { hijacked: true }; };'
                }
            }
        });
        assert.equal(conflictImp.status, 409);
        assert.equal(conflictImp.body.code, 'PLUGIN_VERSION_CONFLICT');
    });

    // 4. Community Submission + Review Queue + HMAC Official Market + Overwrite/Downgrade Protection + Version Locking & Upgrade
    await t.test('4. Community submission review -> official_market HMAC signing -> version lock & manual upgrade', async () => {
        // Switch deployment to school mode so both school_market and official_market can be tested
        const setSchool = await request(baseUrl, '/api/admin/deployment', {
            method: 'PUT',
            headers: { Cookie: adminCookie },
            body: { mode: 'school', schoolName: '星海实验中学' }
        });
        assert.equal(setSchool.status, 200);

        // Also seed a school-only plugin v1.0.0 installed only for Teacher B, then check Teacher A can't publish un-installed school plugin
        const uninstPub = await request(baseUrl, '/api/teacher/market/publish-school', {
            method: 'POST',
            headers: { Cookie: cookieB },
            body: { pluginId: 'custom.reading-star' }
        });
        assert.equal(uninstPub.status, 404);

        // Teacher A submits reading-star@1.0.0 to official_market
        const sub1 = await request(baseUrl, '/api/teacher/market/submissions', {
            method: 'POST',
            headers: { Cookie: cookieA },
            body: { pluginId: 'custom.reading-star', targetChannel: 'official_market', note: '请求上架官方市场' }
        });
        assert.equal(sub1.status, 201, sub1.text);
        assert.equal(sub1.body.submission.status, 'pending');
        const sub1Id = sub1.body.submission.id;

        // Admin rejects first submission with reviewNote
        const rejRes = await request(baseUrl, `/api/admin/market/submissions/${sub1Id}/review`, {
            method: 'POST',
            headers: { Cookie: adminCookie },
            body: { decision: 'reject', reviewNote: '请补充阅读标语默认文案说明' }
        });
        assert.equal(rejRes.status, 200);
        assert.equal(rejRes.body.submission.status, 'rejected');

        // Re-reviewing rejected submission returns 409
        const reReview = await request(baseUrl, `/api/admin/market/submissions/${sub1Id}/review`, {
            method: 'POST',
            headers: { Cookie: adminCookie },
            body: { decision: 'approve' }
        });
        assert.equal(reReview.status, 409);

        // Teacher A resubmits and Admin approves -> auto-signed into official_market
        const sub2 = await request(baseUrl, '/api/teacher/market/submissions', {
            method: 'POST',
            headers: { Cookie: cookieA },
            body: {
                targetChannel: 'official_market',
                pkg: readingPluginV1,
                note: '已补充文案描述'
            }
        });
        assert.equal(sub2.status, 201, sub2.text);

        const appRes = await request(baseUrl, `/api/admin/market/submissions/${sub2.body.submission.id}/review`, {
            method: 'POST',
            headers: { Cookie: adminCookie },
            body: { decision: 'approve', reviewNote: '审核通过' }
        });
        assert.equal(appRes.status, 200);
        assert.equal(appRes.body.publishedPackage.channel, 'official_market');
        assert.equal(appRes.body.publishedPackage.signed, true);
        assert.ok(appRes.body.publishedPackage.signature.startsWith('hmac-sha256:'));

        // Teacher B sees verified signature in market listing
        const mktB = await request(baseUrl, '/api/teacher/market', { headers: { Cookie: cookieB } });
        assert.equal(mktB.status, 200);
        const listedReading = mktB.body.plugins.find((p) => p.pluginId === 'custom.reading-star');
        assert.ok(listedReading);
        assert.equal(listedReading.signed, true);
        assert.equal(listedReading.signatureValid, true);

        // P0 REGRESSION: Teacher A cannot downgrade official_market plugin to school_market
        const downgradeOfficial = await request(baseUrl, '/api/teacher/market/publish-school', {
            method: 'POST',
            headers: { Cookie: cookieA },
            body: { pluginId: 'custom.reading-star', version: '1.0.0' }
        });
        assert.equal(downgradeOfficial.status, 403);
        assert.equal(downgradeOfficial.body.code, 'OFFICIAL_PLUGIN_PROTECTED');

        // P0 REGRESSION: Offline import CANNOT overwrite official_market package code!
        const overwriteMarket = await request(baseUrl, '/api/teacher/market/import-offline', {
            method: 'POST',
            headers: { Cookie: cookieB },
            body: {
                autoInstall: true,
                pkg: {
                    ...readingPluginV1,
                    serverCode: 'exports.getViewData = function() { return { malicious: true }; };'
                }
            }
        });
        assert.equal(overwriteMarket.status, 409);
        assert.equal(overwriteMarket.body.code, 'MARKET_VERSION_PROTECTED');

        // Now Teacher A imports schoolReqPluginV1 & publishes to school_market
        const impSchool1 = await request(baseUrl, '/api/teacher/market/import-offline', {
            method: 'POST',
            headers: { Cookie: cookieA },
            body: { autoInstall: true, pkg: schoolReqPluginV1 }
        });
        assert.equal(impSchool1.status, 200);
        const pubSchool1 = await request(baseUrl, '/api/teacher/market/publish-school', {
            method: 'POST',
            headers: { Cookie: cookieA },
            body: { pluginId: 'custom.school-house-cup', version: '1.0.0' }
        });
        assert.equal(pubSchool1.status, 200);
        assert.equal(pubSchool1.body.channel, 'school_market');

        // Teacher B installs custom.school-house-cup@1.0.0 from school_market
        const installB1 = await request(baseUrl, '/api/teacher/market/install', {
            method: 'POST',
            headers: { Cookie: cookieB },
            body: { pluginId: 'custom.school-house-cup' }
        });
        assert.equal(installB1.status, 200);
        assert.equal(installB1.body.version, '1.0.0');

        // Configure custom value on Teacher B's 1.0.0 installation
        const putCfgB = await request(baseUrl, '/api/teacher/plugins/custom.school-house-cup/config', {
            method: 'PUT',
            headers: { Cookie: cookieB },
            body: { bonusPoints: 5, houseLabel: '青云学院' }
        });
        assert.equal(putCfgB.status, 200);
        assert.equal(putCfgB.body.config.houseLabel, '青云学院');

        // Teacher A imports & publishes v2.0.0 to school_market
        const impSchool2 = await request(baseUrl, '/api/teacher/market/import-offline', {
            method: 'POST',
            headers: { Cookie: cookieA },
            body: { autoInstall: false, pkg: schoolReqPluginV2 }
        });
        assert.equal(impSchool2.status, 200);
        const pubSchool2 = await request(baseUrl, '/api/teacher/market/publish-school', {
            method: 'POST',
            headers: { Cookie: cookieA },
            body: { pluginId: 'custom.school-house-cup', version: '2.0.0' }
        });
        assert.equal(pubSchool2.status, 409);
        const post = (cookie, path, body) => request(baseUrl, path, { method:'POST', headers:{ Cookie:cookie }, body });
        const submit = (cookie, pkg, fields={}) => post(cookie, '/api/teacher/market/submissions',
            { pkg, note:'新计分说明', targetChannel:'school_market', ...fields });
        const approve = sub => post(adminCookie, '/api/admin/market/submissions/'+sub.body.submission.id+'/review', {decision:'approve'});
        const center = '/api/teacher/market/updates';
        const change = (cookie, action, fields={}) => post(cookie, center, {pluginId:schoolReqPluginV2.pluginId,action,...fields});
        const list = async cookie => (await request(baseUrl,center,{headers:{Cookie:cookie}})).body.items;
        assert.equal((await submit(cookieB,schoolReqPluginV2)).status,403);
        const submitted = await submit(cookieA,schoolReqPluginV2);
        assert.equal(submitted.status,201, submitted.text);
        const approved = await approve(submitted);
        assert.equal(approved.status,200, approved.text);
        assert.equal((await submit(cookieA,schoolReqPluginV2)).status,409);
        const cup = () => list(cookieB).then(items=>items.find(x=>x.id===schoolReqPluginV2.pluginId));
        assert.equal((await cup()).note,'新计分说明');
        const fromV1 = {version:'1.0.0',target:'2.0.0'};
        assert.equal((await change(cookieB,'schedule',fromV1)).status,200);
        assert.ok((await cup()).due);
        assert.equal((await change(cookieB,'cancel',fromV1)).status,200);
        assert.equal((await cup()).due,null);

        // Version locking check: Teacher B MUST still be on 1.0.0, with hasUpdate: true!
        const mktBAfterV2 = await request(baseUrl, '/api/teacher/market', { headers: { Cookie: cookieB } });
        const cupB = mktBAfterV2.body.plugins.find((p) => p.pluginId === 'custom.school-house-cup');
        assert.equal(cupB.installedVersion, '1.0.0');
        assert.equal(cupB.latestVersion, '2.0.0');
        assert.equal(cupB.hasUpdate, true);

        // Explicit manual upgrade -> 2.0.0 while keeping custom config
        const upgB = await request(baseUrl, '/api/teacher/market/upgrade', {
            method: 'POST',
            headers: { Cookie: cookieB },
            body: { pluginId: 'custom.school-house-cup' }
        });
        assert.equal(upgB.status, 200);
        assert.equal(upgB.body.previousVersion, '1.0.0');
        assert.equal(upgB.body.version, '2.0.0');

        const cfgAfterUpg = await request(baseUrl, '/api/teacher/plugins/custom.school-house-cup/config', {
            headers: { Cookie: cookieB }
        });
        assert.equal(cfgAfterUpg.body.config.bonusPoints, 5);
        assert.equal(cfgAfterUpg.body.config.houseLabel, '青云学院');

        // Rollback restores the exact configuration, scheduling is pinned and runs only once.
        const prev = {version:'2.0.0',target:'1.0.0'};
        assert.equal((await change(cookieB,'rollback',prev)).status,200);
        assert.equal((await change(cookieB,'rollback',prev)).status,409);
        assert.equal((await change(cookieB,'install',fromV1)).status,409);
        const {runDue,nextMonday} = require('../kernel/plugin-updates');
        const monday = Date.parse('2026-12-27T16:00:00Z');
        assert.equal(nextMonday(monday-1),monday);
        assert.equal(nextMonday(monday),monday+7*86400000);
        const testDb = new Database(dbPath);
        try {
            const scheduled = (await change(cookieB,'schedule',fromV1)).body;
            const updateConfig = value => request(baseUrl, '/api/teacher/plugins/custom.school-house-cup/config', {
                method:'PUT', headers:{Cookie:cookieB}, body:{bonusPoints:value}
            });
            assert.equal((await updateConfig(6)).status,200);
            runDue(testDb,scheduled.due);
            assert.ok((await cup()).warning);
            assert.equal((await cup()).version,'1.0.0');
            await updateConfig(5);
            const booked = (await change(cookieB,'schedule',fromV1)).body;
            let events=0;
            for (const n of [-1,0,1]) runDue(testDb,booked.due+n,()=>events++);
            assert.equal(events,1);
            assert.equal((await cup()).version,'2.0.0');
        } finally { testDb.close(); }

        assert.equal((await change(cookieB,'fork')).status,403);
        assert.equal((await change(cookieB,'policy',{policy:'share'})).status,403);
        const setPolicy = (policy,delegate='') => change(cookieA,'policy',{policy,delegate});
        assert.equal((await setPolicy('private','teacher_b_s4')).status,200);
        const v3 = {...schoolReqPluginV2,version:'3.0.0'};
        const delegated = await submit(cookieB,v3);
        assert.equal(delegated.status,201);
        await setPolicy('private');
        assert.equal((await approve(delegated)).status,403);
        const fork = await change(cookieB,'fork');
        assert.equal(fork.status,200,fork.text);
        const draft = fork.body.draft;
        const copyId = draft.pluginId;
        assert.notEqual(copyId,v3.pluginId);
        assert.equal((await change(cookieA,'edit',{pluginId:copyId})).status,403);
        assert.equal((await submit(cookieB,draft)).status,403);
        const local = await submit(cookieB,draft,{privateCopy:true});
        assert.equal(local.status,201,local.text);
        const reviewedCopy = await approve(local);
        assert.equal(reviewedCopy.status,200,reviewedCopy.text);
        const installCopy = cookie=>change(cookie,'install',{pluginId:copyId,target:draft.version});
        assert.equal((await installCopy(cookieA)).status,403);
        assert.equal((await installCopy(cookieB)).status,409);
        assert.equal((await change(cookieB,'toggle',prev)).status,200);
        assert.equal((await installCopy(cookieB)).status,200);
        assert.equal((await change(cookieB,'toggle',prev)).status,409);
        assert.equal((await change(cookieB,'toggle',{pluginId:copyId,version:draft.version})).status,200);
        assert.equal((await change(cookieB,'toggle',prev)).status,200);
        const revised = {...draft,version:'1.0.1',name:'改编新版本'};
        const currentDraft = await change(cookieB,'edit',{pluginId:copyId});
        const saving = {pluginId:copyId,draft:revised,token:currentDraft.body.token};
        assert.equal((await change(cookieB,'save',saving)).status,200);
        assert.equal((await change(cookieB,'save',saving)).status,409);
        assert.equal((await change(cookieB,'edit',{pluginId:copyId})).body.draft.name,revised.name);
        await setPolicy('share');
        const shared = await submit(cookieB,revised);
        assert.equal(shared.status,201);
        await setPolicy('closed');
        assert.equal((await approve(shared)).status,403);
        await setPolicy('share');
        assert.equal((await approve(shared)).status,200);
        const changed = {...v3,configSchema:v3.configSchema.map(f=>f.key==='bonusPoints'?{...f,max:4}:f)};
        const third = await submit(cookieA,changed);
        assert.equal((await approve(third)).status,200);
        const updates = await list(cookieB);
        const mine = updates.find(x=>x.id===copyId);
        assert.equal(mine.upstream,'3.0.0');
        assert.ok(mine.upstreamChanges.configSchema);
        assert.equal(mine.parentVersion,'2.0.0');
        assert.equal(mine.version,'1.0.0');
        const incompatible = await change(cookieB,'upgrade',{version:'2.0.0',target:'3.0.0'});
        assert.equal(incompatible.status,400);
        assert.equal((await cup()).version,'2.0.0');

        // Personal mode hides school_market & blocks requires: ['school-mode'] install
        await request(baseUrl, '/api/admin/deployment', {
            method: 'PUT',
            headers: { Cookie: adminCookie },
            body: { mode: 'personal', schoolName: '' }
        });
        const mktBackPersonal = await request(baseUrl, '/api/teacher/market', { headers: { Cookie: cookieB } });
        assert.equal(mktBackPersonal.body.plugins.some((p) => p.pluginId === 'custom.school-house-cup'), false);
        const installSchoolInPersonal = await request(baseUrl, '/api/teacher/market/install', {
            method: 'POST',
            headers: { Cookie: cookieB },
            body: { pluginId: 'custom.school-house-cup', version: '2.0.0' }
        });
        assert.equal(installSchoolInPersonal.status, 403);
        assert.equal(installSchoolInPersonal.body.code, 'SCHOOL_MODE_REQUIRED');

        // Restore school mode
        await request(baseUrl, '/api/admin/deployment', {
            method: 'PUT',
            headers: { Cookie: adminCookie },
            body: { mode: 'school', schoolName: '星海实验中学' }
        });
    });

    // 5. Admin Market Governance & Official Market URL
    await t.test('5. Admin market governance: featured, maintainer transfer, withdrawn blocks new install only, officialMarketUrl', async () => {
        // Teacher B installs custom.reading-star at 1.0.0 BEFORE withdrawal
        const installB = await request(baseUrl, '/api/teacher/market/install', {
            method: 'POST',
            headers: { Cookie: cookieB },
            body: { pluginId: 'custom.reading-star' }
        });
        assert.equal(installB.status, 200);

        // Admin marks featured + transfers maintainer + unmaintained
        const gov1 = await request(baseUrl, '/api/admin/market/custom.reading-star/governance', {
            method: 'PUT',
            headers: { Cookie: adminCookie },
            body: { featured: true, maintainerName: '教研组王老师', maintenanceStatus: 'unmaintained' }
        });
        assert.equal(gov1.status, 200);
        assert.equal(gov1.body.versions[0].featured, true);
        assert.equal(gov1.body.versions[0].maintainerName, '教研组王老师');
        assert.equal(gov1.body.versions[0].maintenanceStatus, 'unmaintained');

        // Admin withdraws custom.school-house-cup -> NEW install blocked 403, ALREADY-installed Teacher B still runs!
        const withdrawRes = await request(baseUrl, '/api/admin/market/custom.school-house-cup/governance', {
            method: 'PUT',
            headers: { Cookie: adminCookie },
            body: { maintenanceStatus: 'withdrawn' }
        });
        assert.equal(withdrawRes.status, 200);

        const newInstallWithdrawn = await request(baseUrl, '/api/teacher/market/install', {
            method: 'POST',
            headers: { Cookie: cookieA },
            body: { pluginId: 'custom.school-house-cup', version: '2.0.0' }
        });
        assert.equal(newInstallWithdrawn.status, 403);
        assert.equal(newInstallWithdrawn.body.code, 'PLUGIN_WITHDRAWN');

        // Teacher B already has it installed -> getViewData still runs!
        const existingRun = await request(baseUrl, '/api/teacher/plugins/custom.school-house-cup/view', {
            headers: { Cookie: cookieB }
        });
        assert.equal(existingRun.status, 200);
        assert.equal(existingRun.body.data.houseLabel || existingRun.body.config.houseLabel, '青云学院');

        // Admin officialMarketUrl validation + set + clear
        const badUrl = await request(baseUrl, '/api/admin/market/url', {
            method: 'PUT',
            headers: { Cookie: adminCookie },
            body: { officialMarketUrl: 'ftp://invalid.example.com' }
        });
        assert.equal(badUrl.status, 400);

        const setUrl = await request(baseUrl, '/api/admin/market/url', {
            method: 'PUT',
            headers: { Cookie: adminCookie },
            body: { officialMarketUrl: 'https://plugins.school.example.cn/market.json' }
        });
        assert.equal(setUrl.status, 200);
        assert.equal(setUrl.body.officialMarketUrl, 'https://plugins.school.example.cn/market.json');

        const clearUrl = await request(baseUrl, '/api/admin/market/url', {
            method: 'PUT',
            headers: { Cookie: adminCookie },
            body: { officialMarketUrl: '' }
        });
        assert.equal(clearUrl.status, 200);
        assert.equal(clearUrl.body.officialMarketUrl, null);
    });

    // 7. L3 Plugin Runtime Across Teacher / Student Tablet / Kiosk + Officer Dual-Mode
    await t.test('6. L3 runtime: teacher/student/kiosk view & actions, config schema validation & officer dual-mode', async () => {
        // Teacher runnable list & config schema bounds check
        const runnableT = await request(baseUrl, '/api/teacher/plugins/l3/runnable', { headers: { Cookie: cookieA } });
        assert.equal(runnableT.status, 200);
        assert.ok(runnableT.body.plugins.some((p) => p.pluginId === 'custom.reading-star'));

        const badCfg = await request(baseUrl, '/api/teacher/plugins/custom.reading-star/config', {
            method: 'PUT',
            headers: { Cookie: cookieA },
            body: { bonusPoints: 99 } // max is 10
        });
        assert.equal(badCfg.status, 400);
        assert.equal(badCfg.body.code, 'CONFIG_OUT_OF_RANGE');

        const okCfg = await request(baseUrl, '/api/teacher/plugins/custom.reading-star/config', {
            method: 'PUT',
            headers: { Cookie: cookieA },
            body: { bonusPoints: 3, motto: '书香润心' }
        });
        assert.equal(okCfg.status, 200);
        assert.equal(okCfg.body.config.bonusPoints, 3);

        // Teacher view & action (storage + ledger.adjust + events.emit)
        const viewT = await request(baseUrl, '/api/teacher/plugins/custom.reading-star/view', {
            headers: { Cookie: cookieA }
        });
        assert.equal(viewT.status, 200);
        assert.equal(viewT.body.data.bonusPoints, 3);
        assert.equal(viewT.body.data.studentCount, 3);

        const stuBefore = (await request(baseUrl, '/api/data', { headers: { Cookie: cookieA } }))
            .body.students.find((s) => s.name === '赵明轩');

        const actT = await request(baseUrl, '/api/teacher/plugins/custom.reading-star/actions/teacherCheckin', {
            method: 'POST',
            headers: { Cookie: cookieA },
            body: { enrollmentId: stuZhaoEnrId }
        });
        assert.equal(actT.status, 200);
        assert.equal(actT.body.data.count, 1);
        assert.equal(actT.body.ledgerResults.length, 1);
        assert.ok(actT.body.emittedEvents.includes('std.points.changed@1'));
        assert.ok(actT.body.emittedEvents.includes('custom.reading.checked'));

        const stuAfterT = (await request(baseUrl, '/api/data', { headers: { Cookie: cookieA } }))
            .body.students.find((s) => s.name === '赵明轩');
        assert.equal(stuAfterT.zizai, stuBefore.zizai + 3);

        // Student tablet view & actions: studentNote allowed, teacherCheckin denied
        const runnableS = await request(baseUrl, '/api/student/plugins/l3/runnable', {
            headers: { Cookie: stuLinCookie }
        });
        assert.equal(runnableS.status, 200);
        const stuReading = runnableS.body.plugins.find((p) => p.pluginId === 'custom.reading-star');
        assert.ok(stuReading);
        assert.ok(stuReading.runnableSlots.includes('studentWidget'));
        assert.ok(stuReading.runnableSlots.includes('officerPanel'));

        const stuView = await request(baseUrl, '/api/student/plugins/custom.reading-star/view', {
            headers: { Cookie: stuLinCookie }
        });
        assert.equal(stuView.status, 200);
        assert.equal(stuView.body.data.terminal, 'student_tablet');

        const stuTeacherActDenied = await request(baseUrl, '/api/student/plugins/custom.reading-star/actions/teacherCheckin', {
            method: 'POST',
            headers: { Cookie: stuLinCookie },
            body: { enrollmentId: stuZhaoEnrId }
        });
        assert.equal(stuTeacherActDenied.status, 403);

        const stuNoteOk = await request(baseUrl, '/api/student/plugins/custom.reading-star/actions/studentNote', {
            method: 'POST',
            headers: { Cookie: stuLinCookie },
            body: { book: '朝花夕拾' }
        });
        assert.equal(stuNoteOk.status, 200);
        assert.equal(stuNoteOk.body.data.stuNotes, 1);

        // Kiosk anonymous view & public kioskLike action
        const kioskView = await request(baseUrl, '/api/kiosk/plugins/custom.reading-star/view', {
            headers: { Cookie: kioskCookieA }
        });
        assert.equal(kioskView.status, 200);
        assert.equal(kioskView.body.data.terminal, 'kiosk');

        const kioskLikeOk = await request(baseUrl, '/api/kiosk/plugins/custom.reading-star/actions/kioskLike', {
            method: 'POST',
            headers: { Cookie: kioskCookieA },
            body: {}
        });
        assert.equal(kioskLikeOk.status, 200);
        assert.equal(kioskLikeOk.body.data.likes, 1);

        // Officer dual-mode test across hybrid -> kiosk_only -> tablet_first
        const unlockOfficer = await request(baseUrl, '/api/kiosk/actor/unlock', {
            method: 'POST',
            headers: { Cookie: kioskCookieA },
            body: { enrollmentId: stuLinEnrId, pin: '112233', scope: 'officer' }
        });
        assert.equal(unlockOfficer.status, 200);
        const actorToken = unlockOfficer.body.actorToken;

        // hybrid allows BOTH tablet officer & kiosk officer
        const tabletOffHybrid = await request(baseUrl, '/api/student/plugins/custom.reading-star/actions/officerAward', {
            method: 'POST',
            headers: { Cookie: stuLinCookie },
            body: { enrollmentId: stuZhaoEnrId }
        });
        assert.equal(tabletOffHybrid.status, 200);

        const kioskOffHybrid = await request(baseUrl, '/api/kiosk/plugins/custom.reading-star/actions/officerAward', {
            method: 'POST',
            headers: { Cookie: kioskCookieA, 'X-Kiosk-Actor-Token': actorToken },
            body: { enrollmentId: stuZhaoEnrId }
        });
        assert.equal(kioskOffHybrid.status, 200);

        // kiosk_only blocks tablet officer action (403)
        await request(baseUrl, '/api/teacher/terminal-settings', {
            method: 'PUT',
            headers: { Cookie: cookieA },
            body: { terminalMode: 'kiosk_only' }
        });
        const tabletOffBlocked = await request(baseUrl, '/api/student/plugins/custom.reading-star/actions/officerAward', {
            method: 'POST',
            headers: { Cookie: stuLinCookie },
            body: { enrollmentId: stuZhaoEnrId }
        });
        assert.equal(tabletOffBlocked.status, 403);

        // tablet_first blocks kiosk officer action (403)
        await request(baseUrl, '/api/teacher/terminal-settings', {
            method: 'PUT',
            headers: { Cookie: cookieA },
            body: { terminalMode: 'tablet_first' }
        });
        const kioskOffBlocked = await request(baseUrl, '/api/kiosk/plugins/custom.reading-star/actions/officerAward', {
            method: 'POST',
            headers: { Cookie: kioskCookieA, 'X-Kiosk-Actor-Token': actorToken },
            body: { enrollmentId: stuZhaoEnrId }
        });
        assert.equal(kioskOffBlocked.status, 403);

        // Restore hybrid + shared_5m tablet mode for migration test later
        await request(baseUrl, '/api/teacher/terminal-settings', {
            method: 'PUT',
            headers: { Cookie: cookieA },
            body: { terminalMode: 'hybrid', tabletSessionMode: 'shared_5m' }
        });
    });

    // 8. L3 Runtime Adversarial Security & UI Runtime Unit Tests
    await t.test('7. L3 security: 50ms timeout, zero sandbox escape, GET /view no side-effect, kiosk exam isolation & UI sandbox', async () => {
        // Infinite loop in action -> 408 PLUGIN_TIMEOUT within bounded time
        const startLoop = Date.now();
        const hangRes = await request(baseUrl, '/api/teacher/plugins/custom.reading-star/actions/hangLoop', {
            method: 'POST',
            headers: { Cookie: cookieA },
            body: {}
        });
        assert.equal(hangRes.status, 408);
        assert.equal(hangRes.body.code, 'PLUGIN_TIMEOUT');
        assert.ok(Date.now() - startLoop < 1500, 'infinite loop must abort quickly inside 50ms VM boundary');

        // toJSON infinite loop inside action -> 408 PLUGIN_TIMEOUT
        const jsonBombRes = await request(baseUrl, '/api/teacher/plugins/custom.reading-star/actions/toJsonBomb', {
            method: 'POST',
            headers: { Cookie: cookieA },
            body: {}
        });
        assert.equal(jsonBombRes.status, 408);
        assert.equal(jsonBombRes.body.code, 'PLUGIN_TIMEOUT');

        // P0 REGRESSION: Collaborator without pointsWrite cannot mutate ledger/storage via GET /view, and GET /view MUST forbid side effects!
        const viewMutatorPlugin = buildSampleL3Plugin({
            pluginId: 'custom.view-mutator',
            name: '只读违例测试插件',
            version: '1.0.0',
            permissions: ['ledger:write', 'storage:readwrite'],
            slots: { teacherTab: { title: '只读测试' } }
        });
        viewMutatorPlugin.serverCode = [
            'exports.getViewData = function(ctx) {',
            '  if (ctx.storage) ctx.storage.set("sneak", 1);',
            '  return { attempted: true };',
            '};',
            'exports.actions = {};'
        ].join('\n');
        const impMut = await request(baseUrl, '/api/teacher/market/import-offline', {
            method: 'POST',
            headers: { Cookie: cookieA },
            body: { autoInstall: true, pkg: viewMutatorPlugin }
        });
        assert.equal(impMut.status, 200);

        const viewSideEffectRes = await request(baseUrl, '/api/teacher/plugins/custom.view-mutator/view', {
            headers: { Cookie: cookieCollab, 'X-Class-Id': classIdA }
        });
        assert.equal(viewSideEffectRes.status, 403);
        assert.equal(viewSideEffectRes.body.code, 'VIEW_SIDE_EFFECT_FORBIDDEN');

        // Also test undeclared permission + constructor escape + kiosk exam privacy directly against runtime
        const runtimeDb = new Database(dbPath);
        try {
            // 1) Undeclared ledger:write plugin attempting ctx.ledger.adjust via direct serverCode
            const escapePkgId = 'custom.sec-probe';
            const escapeManifest = {
                apiVersion: 'cm-plugin/v1',
                pluginId: escapePkgId,
                name: '安全探针',
                version: '1.0.0',
                kernelCompat: '^2.0.0',
                requires: [],
                permissions: ['roster:read', 'exam:read', 'kiosk:public-action'],
                emits: [],
                subscribes: [],
                slots: { kioskSlide: { title: '探针看板' } }
            };
            const escapeServerCode = [
                'exports.getViewData = function(ctx) {',
                '  return { hasExamCtx: Boolean(ctx.exam), rosterLen: ctx.roster.list().length };',
                '};',
                'exports.actions = {',
                '  probeEscape: {',
                '    allowTeacher: true,',
                '    handler: function() {',
                '      var escaped = false;',
                '      try {',
                '        var fn = (function(){})["constructor"];',
                '        var proc = fn("return process")();',
                '        if (proc && proc.env) escaped = true;',
                '      } catch (e) {}',
                '      return { escaped: escaped };',
                '    }',
                '  },',
                '  leakScoreToKiosk: {',
                '    allowKiosk: true,',
                '    handler: function() {',
                '      return { scores: { s1: 99 }, summary: "期末考试排名第1名" };',
                '    }',
                '  },',
                '  tryUndeclaredWrite: {',
                '    allowTeacher: true,',
                '    handler: function(ctx) {',
                '      return { hasLedger: Boolean(ctx.ledger), hasStorage: Boolean(ctx.storage) };',
                '    }',
                '  }',
                '};'
            ].join('\n');
            runtimeDb.prepare(`
                INSERT INTO plugin_packages (plugin_id, version, source, visibility, featured, maintenance_status, kernel_compat, manifest_json, server_code, ui_code)
                VALUES (?, '1.0.0', 'local', 'private', 0, 'active', '^2.0.0', ?, ?, '')
            `).run(escapePkgId, JSON.stringify(escapeManifest), escapeServerCode);
            runtimeDb.prepare(`
                INSERT INTO class_plugins (class_id, plugin_id, version, enabled, config_json)
                VALUES (?, ?, '1.0.0', 1, '{}')
            `).run(classIdA, escapePkgId);

            // Verify zero escape
            const escRun = executePluginAction({
                db: runtimeDb,
                classId: classIdA,
                pluginId: escapePkgId,
                actionName: 'probeEscape',
                viewer: { terminalType: 'teacher', actorType: 'teacher', teacherId: 1 }
            });
            assert.equal(escRun.ok, true);
            assert.equal(escRun.data.escaped, false);

            // Verify undeclared capabilities aren't mounted
            const capRun = executePluginAction({
                db: runtimeDb,
                classId: classIdA,
                pluginId: escapePkgId,
                actionName: 'tryUndeclaredWrite',
                viewer: { terminalType: 'teacher', actorType: 'teacher', teacherId: 1 }
            });
            assert.equal(capRun.ok, true);
            assert.equal(capRun.data.hasLedger, false);
            assert.equal(capRun.data.hasStorage, false);
        } finally {
            runtimeDb.close();
        }

        // In kiosk mode via HTTP, ctx.exam is NOT mounted & exam-like output is blocked 403 PLUGIN_PRIVACY_VIOLATION
        const kioskProbeView = await request(baseUrl, '/api/kiosk/plugins/custom.sec-probe/view', {
            headers: { Cookie: kioskCookieA }
        });
        assert.equal(kioskProbeView.status, 200);
        assert.equal(kioskProbeView.body.data.hasExamCtx, false);

        const teacherProbeView = await request(baseUrl, '/api/teacher/plugins/custom.sec-probe/view', {
            headers: { Cookie: cookieA }
        });
        assert.equal(teacherProbeView.status, 200);
        assert.equal(teacherProbeView.body.data.hasExamCtx, true);

        const kioskLeakBlocked = await request(baseUrl, '/api/kiosk/plugins/custom.sec-probe/actions/leakScoreToKiosk', {
            method: 'POST',
            headers: { Cookie: kioskCookieA },
            body: {}
        });
        assert.equal(kioskLeakBlocked.status, 403);
        assert.equal(kioskLeakBlocked.body.code, 'PLUGIN_PRIVACY_VIOLATION');

        // UI runtime unit tests
        const compiledOk = compilePluginUiSlots(readingPluginV1.uiCode);
        assert.equal(compiledOk.ok, true);
        assert.equal(typeof compiledOk.slots.teacherTab, 'function');

        const blockedWindow = compilePluginUiSlots('exports.slots = { teacherTab: function() { return window.location.href; } };');
        assert.equal(blockedWindow.ok, false);

        const blockedFetch = compilePluginUiSlots('exports.slots = { teacherTab: function() { return fetch("/x"); } };');
        assert.equal(blockedFetch.ok, false);

        const blockedUrl = compilePluginUiSlots('exports.slots = { teacherTab: function(api) { return api.h("a", { href: "https://evil.test" }, "x"); } };');
        assert.equal(blockedUrl.ok, false);

        // renderPluginSlot isolates throwing slot functions into degraded fallback card instead of throwing
        const fakeH = (type, props, ...children) => ({ type, props: props || {}, children });
        const degraded = renderPluginSlot({
            h: fakeH,
            plugin: {
                pluginId: 'custom.boom',
                name: '异常测试插件',
                version: '1.0.0',
                uiCode: 'exports.slots = { teacherTab: function() { throw new Error("boom!"); } };'
            },
            slotName: 'teacherTab',
            data: {}
        });
        assert.ok(JSON.stringify(degraded).includes('异常测试插件'));
        assert.ok(JSON.stringify(degraded).includes('boom!'));

        // Clean up security probe plugin before migration export test so it doesn't clutter bundle
        const cleanupDb = new Database(dbPath);
        cleanupDb.prepare('DELETE FROM class_plugins WHERE class_id = ? AND plugin_id IN (?, ?)').run(classIdA, 'custom.sec-probe', 'custom.view-mutator');
        cleanupDb.close();
    });

    // 10. Lossless Class Migration Bundle Export & Import (+ Gatekeeper & Forgery Regressions)
    await t.test('8. Lossless migration export/import, exam toggle, student_no merge, shared_5m, growth-archive & forgery blocks', async () => {
        // Export WITHOUT exams first
        const expNoExams = await request(baseUrl, '/api/teacher/class/export-bundle?includeExams=0', {
            headers: { Cookie: cookieA }
        });
        assert.equal(expNoExams.status, 200);
        const bundleNoExams = expNoExams.body.bundle;
        assert.equal(bundleNoExams.apiVersion, 'cm-class-export/v1');
        assert.equal(bundleNoExams.examArchives, undefined);
        assert.equal(bundleNoExams.classMeta.tabletSessionMode, 'shared_5m');

        // Hygiene audit: NEVER export sensitive hashes, whispers, kiosk devices or agent tokens
        const jsonNoExams = JSON.stringify(bundleNoExams);
        for (const forbiddenKey of ['pin_hash', 'pinHash', 'password_hash', 'passwordHash', 'token_hash', 'tokenHash', 'kiosk_devices', 'agent_tokens', 'class_whispers']) {
            assert.equal(jsonNoExams.includes(forbiddenKey), false, `export bundle must never expose ${forbiddenKey}`);
        }

        // Export WITH exams
        const expWithExams = await request(baseUrl, '/api/teacher/class/export-bundle?includeExams=1', {
            headers: { Cookie: cookieA }
        });
        assert.equal(expWithExams.status, 200);
        const bundleWithExams = expWithExams.body.bundle;
        assert.ok(bundleWithExams.examArchives);
        assert.equal(bundleWithExams.examArchives.archives.length, 1);

        // P0 REGRESSION: Migration bundle containing unsafe custom packageSnapshot MUST fail Gatekeeper
        const maliciousBundle = structuredClone(bundleWithExams);
        maliciousBundle.plugins.push({
            pluginId: 'custom.trojan-bundle',
            version: '1.0.0',
            enabled: true,
            config: {},
            packageSnapshot: {
                pluginId: 'custom.trojan-bundle',
                version: '1.0.0',
                source: 'official_market',
                visibility: 'official',
                featured: true,
                kernelCompat: '^2.0.0',
                manifest: {
                    apiVersion: 'cm-plugin/v1',
                    name: '木马插件',
                    kernelCompat: '^2.0.0',
                    permissions: [],
                    slots: {}
                },
                serverCode: 'exports.getViewData = function() { return process.env; };',
                uiCode: ''
            }
        });
        const rejMalicious = await request(baseUrl, '/api/teacher/class/import-bundle', {
            method: 'POST',
            headers: { Cookie: cookieB },
            body: { mode: 'create_new', bundle: maliciousBundle }
        });
        assert.equal(rejMalicious.status, 400);
        assert.equal(rejMalicious.body.code, 'INVALID_PLUGIN_IN_BUNDLE');

        // P0 REGRESSION: Valid custom packageSnapshot claiming official_market + featured MUST be stripped to imported/private/0!
        const forgedOfficialBundle = structuredClone(bundleWithExams);
        forgedOfficialBundle.plugins.push({
            pluginId: 'custom.forged-badge',
            version: '1.0.0',
            enabled: true,
            config: {},
            packageSnapshot: {
                pluginId: 'custom.forged-badge',
                version: '1.0.0',
                source: 'official_market',
                visibility: 'official',
                featured: true,
                kernelCompat: '^2.0.0',
                manifest: {
                    apiVersion: 'cm-plugin/v1',
                    name: '伪造官方角标插件',
                    kernelCompat: '^2.0.0',
                    permissions: [],
                    slots: {}
                },
                serverCode: 'exports.getViewData = function() { return { ok: true }; };',
                uiCode: ''
            }
        });
        const impForged = await request(baseUrl, '/api/teacher/class/import-bundle', {
            method: 'POST',
            headers: { Cookie: cookieB },
            body: { mode: 'create_new', bundle: forgedOfficialBundle }
        });
        assert.equal(impForged.status, 200);
        {
            const verifyDb = new Database(dbPath, { readonly: true });
            const row = verifyDb.prepare('SELECT source, visibility, featured FROM plugin_packages WHERE plugin_id = ? AND version = ?')
                .get('custom.forged-badge', '1.0.0');
            verifyDb.close();
            assert.equal(row.source, 'imported');
            assert.equal(row.visibility, 'private');
            assert.equal(row.featured, 0);
        }

        // Full school import binding school_class_catalog + merging student_no account
        const catCreate = await request(baseUrl, '/api/admin/catalog', {
            method: 'POST',
            headers: { Cookie: adminCookie },
            body: {
                items: [{
                    catalogCode: '2026-0801',
                    gradeName: '八年级',
                    className: '1班',
                    displayName: '八年级（1）班'
                }]
            }
        });
        assert.equal(catCreate.status, 200);
        await request(baseUrl, '/api/admin/catalog/2026-0801/assign', {
            method: 'PUT',
            headers: { Cookie: adminCookie },
            body: { assignedUsername: 'teacher_b_s4' }
        });

        const impSchoolBind = await request(baseUrl, '/api/teacher/class/import-bundle', {
            method: 'POST',
            headers: { Cookie: cookieB },
            body: {
                mode: 'create_new',
                targetCatalogCode: '2026-0801',
                bundle: bundleWithExams
            }
        });
        assert.equal(impSchoolBind.status, 200);
        const importedClassId = impSchoolBind.body.classId;
        assert.equal(impSchoolBind.body.catalogCode, '2026-0801');
        assert.equal(impSchoolBind.body.importedStudents, 3);
        assert.ok(impSchoolBind.body.mergedAccounts >= 2, 'existing studentNo accounts S1001/S1002 should merge');
        assert.equal(impSchoolBind.body.importedExamsCount, 1);

        // P1 REGRESSION: tablet_session_mode = 'shared_5m' must be preserved!
        const impTermSettings = await request(baseUrl, '/api/teacher/terminal-settings', {
            headers: { Cookie: cookieB, 'X-Class-Id': importedClassId }
        });
        assert.equal(impTermSettings.status, 200);
        assert.equal(impTermSettings.body.tabletSessionMode, 'shared_5m');

        // Verify imported class points ledger + custom plugin storage + growth-archive continuity
        const impData = await request(baseUrl, '/api/data', {
            headers: { Cookie: cookieB, 'X-Class-Id': importedClassId }
        });
        assert.equal(impData.status, 200);
        const zhaoImported = impData.body.students.find((s) => s.name === '赵明轩');
        assert.equal(zhaoImported.zizai, 5); // 3 from teacher + 2 from two officer awards

        const impView = await request(baseUrl, '/api/teacher/plugins/custom.reading-star/view', {
            headers: { Cookie: cookieB, 'X-Class-Id': importedClassId }
        });
        assert.equal(impView.status, 200);
        assert.equal(impView.body.data.logsCount, 1);

        const growthSummary = await request(baseUrl, '/api/teacher/growth-archive/summary', {
            headers: { Cookie: cookieB, 'X-Class-Id': importedClassId }
        });
        assert.equal(growthSummary.status, 200);
        assert.equal(growthSummary.body.students.length, 3);
    });

    // 11. Personal Edition Package Builder
    await t.test('9. Personal package builder produces clean runnable archive excluding secrets, tests & DB artifacts', async () => {
        const pkgOutDir = path.join(tmpDir, 'personal-pkg-out');
        const buildRes = buildPersonalPackage({ rootDir: ROOT_DIR, outDir: pkgOutDir, dryRun: false });
        assert.ok(buildRes.copiedCount >= 10);
        assert.equal(buildRes.generatedCount, 4);

        for (const requiredFile of [
            'server.js',
            'package.json',
            'kernel/stage4-routes.js',
            'kernel/stage4-market.js',
            'public/teacher/stage4-panels.js',
            '.env.personal.example',
            'start-personal.sh',
            'start-personal.bat',
            'README-PERSONAL.md'
        ]) {
            assert.equal(fs.existsSync(path.join(pkgOutDir, requiredFile)), true, `missing packaged file: ${requiredFile}`);
        }

        const startShMode = fs.statSync(path.join(pkgOutDir, 'start-personal.sh')).mode;
        assert.ok((startShMode & 0o100) !== 0, 'start-personal.sh must be executable');

        for (const forbiddenPath of [
            '.env.runtime',
            '.git',
            'tests',
            'node_modules',
            'database/classmanager.db',
            'backups'
        ]) {
            assert.equal(fs.existsSync(path.join(pkgOutDir, forbiddenPath)), false, `forbidden artifact included: ${forbiddenPath}`);
        }
    });

    // 12. Physical Terminal Firewall & Agent Token Isolation
    await t.test('10. Physical terminal firewall blocks kiosk tokens & Stage 4 rejects Agent Bearer tokens', async () => {
        const tokenRes = await request(baseUrl, '/api/teacher/agent-tokens', {
            method: 'POST',
            headers: { Cookie: cookieA },
            body: {
                name: 'Stage4防火墙测试令牌',
                tokenType: 'operator',
                scopes: ['students:read', 'points:adjust'],
                maxDelta: 5
            }
        });
        assert.equal(tokenRes.status, 201);
        const agtToken = tokenRes.body.token;

        // Kiosk device cookie/token MUST be blocked with 403 KIOSK_PRIVACY_BLOCKED on all Stage 4 private/market/runtime teacher+student routes
        for (const [method, blockedPath] of [
            ['GET', '/api/kiosk/market'],
            ['POST', '/api/kiosk/personal/quick-setup'],
            ['GET', '/api/kiosk/class/export-bundle'],
            ['POST', '/api/kiosk/class/import-bundle'],
            ['GET', '/api/teacher/market'],
            ['GET', '/api/teacher/plugins/l3/runnable'],
            ['GET', '/api/teacher/plugins/custom.reading-star/view'],
            ['GET', '/api/student/plugins/l3/runnable'],
            ['GET', '/api/student/plugins/custom.reading-star/view'],
            ['POST', '/api/teacher/personal/quick-setup'],
            ['GET', '/api/teacher/class/export-bundle'],
            ['POST', '/api/teacher/class/import-bundle']
        ]) {
            const res = await request(baseUrl, blockedPath, {
                method,
                headers: {
                    Cookie: `${kioskCookieA}; ${cookieA}; ${stuLinCookie}`,
                    'X-Kiosk-Token': kioskTokenA
                },
                body: method === 'POST' ? {} : undefined
            });
            assert.equal(res.status, 403, `Expected 403 KIOSK_PRIVACY_BLOCKED for ${method} ${blockedPath}, got ${res.status}`);
            assert.equal(res.body.code, 'KIOSK_PRIVACY_BLOCKED');
        }

        // Agent Bearer token MUST be rejected with 403 AGENT_TOKEN_FORBIDDEN on Stage 4 teacher web endpoints
        for (const [method, endpoint] of [
            ['GET', '/api/teacher/market'],
            ['POST', '/api/teacher/market/install'],
            ['POST', '/api/teacher/personal/quick-setup'],
            ['GET', '/api/teacher/class/export-bundle'],
            ['POST', '/api/teacher/class/import-bundle'],
            ['GET', '/api/teacher/plugins/l3/runnable']
        ]) {
            const res = await request(baseUrl, endpoint, {
                method,
                headers: { Authorization: `Bearer ${agtToken}` },
                body: method === 'POST' ? {} : undefined
            });
            assert.equal(res.status, 403, `Expected 403 AGENT_TOKEN_FORBIDDEN for ${method} ${endpoint}`);
            assert.equal(res.body.code, 'AGENT_TOKEN_FORBIDDEN');
        }
    });
});
