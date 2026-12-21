const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const Database = require('better-sqlite3');
const jwt = require('jsonwebtoken');

const { ensureSchema } = require('../database/schema');
const { hashPassword } = require('../utils/password');
const { SCHEMA_VERSION, APP_VERSION } = require('../utils/health');
const { ensureOfficialPluginCatalog } = require('../kernel/plugins');
const { ensureDeploymentSettings } = require('../kernel/auth-adapter');
const {
    createTerminalAuthHelpers,
    getKioskCookieNameForSession,
    getStudentCookieNameForSession
} = require('../kernel/terminal-auth');
const { ensureClassForUser, readStudents, writeStudents, readExamArchives, writeExamArchives } = require('../kernel/v2-store');
const { createTestSandboxManager } = require('../kernel/sandbox-manager');
const { buildComputedPet } = require('../public/pet/state');

const ROOT_DIR = path.resolve(__dirname, '..');
const SERVER_SCRIPT = path.join(ROOT_DIR, 'server.js');
const SSO_SECRET = 'stage1-campus-sso-shared-secret-min-32-chars';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const getFreePort = () => new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        server.close((err) => (err ? reject(err) : resolve(port)));
    });
});

const getSetCookieList = (headers) => {
    if (!headers) return [];
    if (typeof headers.getSetCookie === 'function') {
        return headers.getSetCookie();
    }
    const single = headers.get('set-cookie');
    return single ? [single] : [];
};

const parseCookiesMap = (setCookieList) => {
    const jar = {};
    for (const entry of setCookieList) {
        const pair = String(entry || '').split(';')[0];
        const eqIdx = pair.indexOf('=');
        if (eqIdx > 0) {
            const name = pair.slice(0, eqIdx).trim();
            const val = pair.slice(eqIdx + 1).trim();
            jar[name] = val;
        }
    }
    return jar;
};

const toCookieHeader = (jarOrPairs) => Object.entries(jarOrPairs)
    .filter(([, val]) => val !== undefined && val !== null && val !== '')
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');

const requestApi = async (baseUrl, pathname, options = {}) => {
    const headers = { ...(options.headers || {}) };
    let body = options.body;
    if (body !== undefined) {
        headers['Content-Type'] = headers['Content-Type'] || 'application/json';
        body = JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${pathname}`, {
        method: options.method || 'GET',
        headers,
        body,
        redirect: options.redirect || 'manual'
    });
    const text = await res.text();
    let json = null;
    if (text) {
        try {
            json = JSON.parse(text);
        } catch (_) {
            json = null;
        }
    }
    const setCookies = getSetCookieList(res.headers);
    return {
        status: res.status,
        headers: res.headers,
        body: json,
        text,
        setCookies,
        cookies: parseCookiesMap(setCookies)
    };
};

const waitForServerReady = async (baseUrl, child, logs, timeoutMs = 15000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        if (child.exitCode !== null) {
            throw new Error(`Server exited prematurely (${child.exitCode}):\n${logs.stderr.join('')}`);
        }
        try {
            const res = await fetch(`${baseUrl}/api/health`);
            if (res.ok) return;
        } catch (_) {}
        await sleep(120);
    }
    throw new Error(`Timed out waiting for server:\n${logs.stderr.join('')}`);
};

const stopServerGracefully = async (child) => {
    if (!child || child.exitCode !== null) {
        return { code: child?.exitCode ?? 0, signal: child?.signalCode ?? null };
    }
    const exitPromise = once(child, 'exit').then(([code, signal]) => ({ code, signal }));
    child.kill('SIGTERM');
    const result = await Promise.race([exitPromise, sleep(5000).then(() => null)]);
    if (!result) {
        child.kill('SIGKILL');
        await once(child, 'exit');
        throw new Error('Server did not exit gracefully on SIGTERM within 5000ms (possible hanging SSE connection)');
    }
    return result;
};

const signSsoJwt = (payload, nowSec, expiresInSec = 120) => jwt.sign(
    {
        iss: 'campus-idp',
        aud: 'classmanager',
        iat: nowSec,
        exp: nowSec + expiresInSec,
        jti: `jti_${crypto.randomBytes(8).toString('hex')}`,
        ...payload
    },
    SSO_SECRET,
    { algorithm: 'HS256' }
);

const assertHtmlSafeFromInlineAndExternal = (html, routeLabel) => {
    assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?\S[\s\S]*?<\/script>/i.test(html), `${routeLabel} must not contain inline script`);
    assert.ok(!/<(?:script|link)\b[^>]+(?:src|href)=["']https?:\/\//i.test(html), `${routeLabel} must not load external HTTP(S) CDN assets`);
};

test('Stage 1 three-end architecture end-to-end verification', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-stage1-test-'));
    const dbPath = path.join(tmpDir, 'stage1.db');
    const backupDir = path.join(tmpDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });

    // Bootstrap admin and initial SQLite schema
    {
        const initDb = new Database(dbPath);
        initDb.pragma('journal_mode = WAL');
        initDb.pragma('foreign_keys = ON');
        ensureSchema(initDb);
        ensureOfficialPluginCatalog(initDb);
        ensureDeploymentSettings(initDb);
        initDb.prepare(`
            INSERT INTO users (username, password_hash, role, email)
            VALUES ('admin', ?, 'admin', 'admin@school.test')
        `).run(hashPassword('AdminPass123'));
        initDb.close();
    }

    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const logs = { stdout: [], stderr: [] };
    const serverProc = spawn(process.execPath, [SERVER_SCRIPT], {
        cwd: ROOT_DIR,
        env: {
            ...process.env,
            PORT: String(port),
            CLASSMANAGER_HOST: '127.0.0.1',
            JWT_SECRET: 'stage1-test-jwt-secret-must-exceed-32-chars',
            AUTH_COOKIE_SECURE: 'false',
            CLASSMANAGER_DB_PATH: dbPath,
            CLASSMANAGER_BACKUP_DIR: backupDir
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    serverProc.stdout.on('data', (chunk) => logs.stdout.push(chunk.toString()));
    serverProc.stderr.on('data', (chunk) => logs.stderr.push(chunk.toString()));

    let serverShutdownVerified = false;
    t.after(async () => {
        if (!serverShutdownVerified) {
            try {
                await stopServerGracefully(serverProc);
            } catch (_) {}
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    await waitForServerReady(baseUrl, serverProc, logs);

    // Shared test state across subtests
    let adminCookieHeader = '';
    let teacherCookieHeader = '';
    let maintToken = '';
    let classId = '';
    const enrollmentsByName = {};
    let kioskDeviceId = '';
    let kioskCookieHeader = '';
    let baseMetaUpdatedAt = 0;
    const baseSimNowMs = Date.now();

    await t.test('1. HTML entrypoints, no-store cache, CSP compliance & Stage 1 health schema', async () => {
        const health = await requestApi(baseUrl, '/api/health');
        assert.equal(health.status, 200);
        assert.equal(health.body.checks.database.schemaVersion, SCHEMA_VERSION);
        assert.match(SCHEMA_VERSION, /^2\.0-stage\d+$/);

        const providers = await requestApi(baseUrl, '/api/auth/providers');
        assert.equal(providers.status, 200);
        assert.equal(providers.body.runtime.version, APP_VERSION);
        assert.equal(APP_VERSION, `v${SCHEMA_VERSION}`);

        for (const htmlRoute of ['/kiosk', '/student', '/teacher', '/login.html', '/admin.html']) {
            const page = await requestApi(baseUrl, htmlRoute);
            assert.equal(page.status, 200, `${htmlRoute} should return 200`);
            assert.match(String(page.headers.get('cache-control') || ''), /no-store/i);
            assert.match(String(page.headers.get('content-type') || ''), /text\/html/i);
            assertHtmlSafeFromInlineAndExternal(page.text, htmlRoute);
        }

        const kioskBundle = await requestApi(baseUrl, '/kiosk/app.js');
        assert.equal(kioskBundle.status, 200);
        assert.match(String(kioskBundle.headers.get('cache-control') || ''), /no-store/i);
    });

    await t.test('Setup teacher class data (students, exam archives, treasures, pet enabled)', async () => {
        const adminLogin = await requestApi(baseUrl, '/api/auth/login', {
            method: 'POST',
            body: { username: 'admin', password: 'AdminPass123' }
        });
        assert.equal(adminLogin.status, 200);
        adminCookieHeader = toCookieHeader({ cm_access_token: adminLogin.cookies.cm_access_token });
        assert.ok(adminLogin.cookies.cm_access_token);

        const regTeacher = await requestApi(baseUrl, '/api/auth/register', {
            method: 'POST',
            body: { username: 'teacher_one', password: 'TeacherPass123', email: 't1@school.test' }
        });
        assert.equal(regTeacher.status, 200);
        teacherCookieHeader = toCookieHeader({ cm_access_token: regTeacher.cookies.cm_access_token });
        assert.ok(regTeacher.cookies.cm_access_token);

        const maintSetup = await requestApi(baseUrl, '/api/maintenance/setup', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { password: 'MaintPass123' }
        });
        assert.equal(maintSetup.status, 200);
        maintToken = maintSetup.body.token;
        assert.ok(maintToken);

        const initData = await requestApi(baseUrl, '/api/data', {
            method: 'GET',
            headers: { Cookie: teacherCookieHeader }
        });
        assert.equal(initData.status, 200);
        baseMetaUpdatedAt = Number(initData.body?.__meta?.updatedAt) || 0;

        const nowTs = Date.now();
        const saveRes = await requestApi(baseUrl, '/api/data', {
            method: 'POST',
            headers: {
                Cookie: teacherCookieHeader,
                'X-Maintenance-Token': maintToken
            },
            body: {
                students: [
                    { id: 'stu_1', name: '张伟', gender: 'M', group: 'g1', role: 'member', studentNo: 'S202601', zizai: 50, balance: 50, penalty: 0 },
                    { id: 'stu_2', name: '李敏', gender: 'F', group: 'g1', role: 'member', studentNo: 'S202602', zizai: 40, balance: 40, penalty: 0 },
                    { id: 'stu_3', name: '王芳', gender: 'F', group: 'g2', role: 'member', studentNo: 'S202603', zizai: 30, balance: 30, penalty: 0 }
                ],
                config: {
                    systemConfig: {
                        className: '高一（3）班',
                        enabledFeatures: { battle: true, pet: true },
                        publicPenaltyFeed: true,
                        allowKioskCheckin: true,
                        requireMessageApproval: true
                    }
                },
                treasures: [
                    { id: 't_hw_free', name: '免作业卡', rarity: 'SSR', price: 15, stock: 3, desc: '免一次书面作业', ladderPrices: [], dailyLimit: 2 }
                ],
                examArchives: {
                    version: 1,
                    exams: [
                        {
                            id: 'ex_01',
                            name: '十月月考',
                            ts: nowTs - 100000,
                            records: {
                                stu_1: { totalAssigned: 625.5, chinese: 112, math: 138, totalClassRank: 2 },
                                stu_2: { totalAssigned: 540, chinese: 98, math: 109, totalClassRank: 15 }
                            },
                            ranks: {
                                stu_1: { c: 2, g: 18 },
                                stu_2: { c: 15, g: 140 }
                            }
                        }
                    ],
                    latestExamId: 'ex_01'
                },
                __meta: {
                    updatedAt: nowTs,
                    baseUpdatedAt: baseMetaUpdatedAt
                }
            }
        });
        assert.equal(saveRes.status, 200);
        baseMetaUpdatedAt = Number(saveRes.body.updatedAt) || nowTs;

        const settingsRes = await requestApi(baseUrl, '/api/teacher/terminal-settings', {
            headers: { Cookie: teacherCookieHeader }
        });
        assert.equal(settingsRes.status, 200);
        classId = settingsRes.body.classId;
        assert.ok(classId);

        const rosterRes = await requestApi(baseUrl, `/api/student/classes/${encodeURIComponent(classId)}/roster`);
        assert.equal(rosterRes.status, 200);
        assert.equal(rosterRes.body.students.length, 3);
        rosterRes.body.students.forEach((s) => {
            enrollmentsByName[s.name] = s.enrollmentId;
        });
        assert.ok(enrollmentsByName['张伟']);
        assert.ok(enrollmentsByName['李敏']);
        assert.ok(enrollmentsByName['王芳']);
    });

    await t.test('2. School mode deployment, secret hygiene, catalog claim & Campus SSO Scenario A/B + replay', async () => {
        const putDep = await requestApi(baseUrl, '/api/admin/deployment', {
            method: 'PUT',
            headers: { Cookie: adminCookieHeader },
            body: {
                mode: 'school',
                schoolName: '星海实验中学',
                sso: {
                    enabled: true,
                    protocol: 'signed_token',
                    label: '校园一卡通认证',
                    issuer: 'campus-idp',
                    audience: 'classmanager',
                    sharedSecret: SSO_SECRET,
                    autoProvisionTeachers: false
                }
            }
        });
        assert.equal(putDep.status, 200);
        assert.equal(putDep.body.mode, 'school');
        assert.equal(putDep.body.sso.hasSharedSecret, true);
        assert.equal(putDep.body.sso.sharedSecret, undefined);

        const getDep = await requestApi(baseUrl, '/api/admin/deployment', {
            headers: { Cookie: adminCookieHeader }
        });
        assert.equal(getDep.status, 200);
        assert.equal(getDep.body.sso.sharedSecret, undefined);
        assert.equal(JSON.stringify(getDep.body).includes(SSO_SECRET), false);

        const providers = await requestApi(baseUrl, '/api/auth/providers');
        assert.equal(providers.status, 200);
        assert.equal(providers.body.ssoEnabled, true);
        assert.equal(providers.body.ssoLabel, '校园一卡通认证');
        assert.equal(JSON.stringify(providers.body).includes(SSO_SECRET), false);

        const catalogCreate = await requestApi(baseUrl, '/api/admin/catalog', {
            method: 'POST',
            headers: { Cookie: adminCookieHeader },
            body: {
                items: [
                    { catalogCode: '2026-0103', gradeName: '高一', className: '3班', displayName: '高一（3）班' },
                    { catalogCode: '2026-0199', gradeName: '高一', className: '99班', displayName: '高一（99）班' }
                ]
            }
        });
        assert.equal(catalogCreate.status, 200);
        assert.equal(catalogCreate.body.saved.length, 2);

        // Teacher cannot claim unassigned catalog before admin assignment
        const deniedClaimRes = await requestApi(baseUrl, '/api/teacher/class/claim', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { catalogCode: '2026-0103', password: 'TeacherPass123' }
        });
        assert.equal(deniedClaimRes.status, 202);
        assert.equal(deniedClaimRes.body.code, 'CLAIM_PENDING_APPROVAL');

        // Before teacher claims catalogCode, SSO reports CLASS_NOT_CLAIMED
        const nowSec = Math.floor(Date.now() / 1000);
        const unclaimedToken = signSsoJwt({
            sub: 'uid_zw',
            role: 'student',
            catalogCode: '2026-0103',
            studentNo: 'S202601',
            name: '张伟'
        }, nowSec);
        const unclaimedRes = await requestApi(baseUrl, '/api/student/auth/sso', {
            method: 'POST',
            body: { token: unclaimedToken }
        });
        assert.equal(unclaimedRes.status, 404);
        assert.equal(unclaimedRes.body.code, 'CLASS_NOT_CLAIMED');

        // Admin assigns 2026-0103 to teacher_one, then teacher claims it
        const assignRes = await requestApi(baseUrl, '/api/admin/catalog/2026-0103/assign', {
            method: 'PUT',
            headers: { Cookie: adminCookieHeader },
            body: { assignedUsername: 'teacher_one' }
        });
        assert.equal(assignRes.status, 200);
        assert.equal(assignRes.body.assignedUsername, 'teacher_one');

        const claimRes = await requestApi(baseUrl, '/api/teacher/class/claim', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { catalogCode: '2026-0103', password: 'TeacherPass123' }
        });
        assert.equal(claimRes.status, 200);
        assert.equal(claimRes.body.catalogCode, '2026-0103');

        // Scenario A: existing student matches and binds sso_uid passwordlessly
        const ssoTokenA = signSsoJwt({
            sub: 'uid_zw',
            role: 'student',
            catalogCode: '2026-0103',
            studentNo: 'S202601',
            name: '张伟'
        }, nowSec);
        const loginA = await requestApi(baseUrl, '/api/student/auth/sso', {
            method: 'POST',
            body: { token: ssoTokenA }
        });
        assert.equal(loginA.status, 200);
        assert.equal(loginA.body.status, 'authenticated');
        assert.equal(loginA.body.enrollmentId, enrollmentsByName['张伟']);
        assert.ok(loginA.cookies.cm_student_token);

        // Replay of the exact same SSO JWT must fail
        const replayRes = await requestApi(baseUrl, '/api/student/auth/sso', {
            method: 'POST',
            body: { token: ssoTokenA }
        });
        assert.equal(replayRes.status, 401);
        assert.equal(replayRes.body.code, 'SSO_TOKEN_REPLAYED');

        // Scenario B: unknown transfer student enters pending enrollment pool until teacher approves
        const transferToken1 = signSsoJwt({
            sub: 'uid_transfer_chen',
            role: 'student',
            catalogCode: '2026-0103',
            studentNo: 'S202699',
            name: '陈新'
        }, nowSec);
        const loginB1 = await requestApi(baseUrl, '/api/student/auth/sso', {
            method: 'POST',
            body: { token: transferToken1 }
        });
        assert.equal(loginB1.status, 202);
        assert.equal(loginB1.body.status, 'pending_approval');
        assert.equal(loginB1.body.code, 'ENROLLMENT_PENDING');

        const pendingList = await requestApi(baseUrl, '/api/teacher/enrollments/pending', {
            headers: { Cookie: teacherCookieHeader }
        });
        assert.equal(pendingList.status, 200);
        assert.equal(pendingList.body.pending.length, 1);
        const pendingEnrollId = pendingList.body.pending[0].enrollmentId;

        const approveB = await requestApi(baseUrl, `/api/teacher/enrollments/${encodeURIComponent(pendingEnrollId)}/approve`, {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: {}
        });
        assert.equal(approveB.status, 200);
        enrollmentsByName['陈新'] = pendingEnrollId;

        const transferToken2 = signSsoJwt({
            sub: 'uid_transfer_chen',
            role: 'student',
            catalogCode: '2026-0103',
            studentNo: 'S202699',
            name: '陈新'
        }, nowSec + 1);
        const loginB2 = await requestApi(baseUrl, '/api/student/auth/sso', {
            method: 'POST',
            body: { token: transferToken2 }
        });
        assert.equal(loginB2.status, 200);
        assert.equal(loginB2.body.status, 'authenticated');
        assert.equal(loginB2.body.enrollmentId, pendingEnrollId);
    });

    await t.test('3. Student PIN auth, 5-attempt lockout, change-PIN session revocation & shared_5m timeout', async () => {
        // Unset PIN rejected
        const unsetRes = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: enrollmentsByName['张伟'], pin: '1234' }
        });
        assert.equal(unsetRes.status, 403);
        assert.equal(unsetRes.body.code, 'PIN_NOT_CONFIGURED');

        // Shared fixed batch PIN must be rejected with 400 SHARED_INITIAL_PIN_FORBIDDEN
        const fixedBatchReject = await requestApi(baseUrl, '/api/teacher/students/pins/batch', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { mode: 'fixed', pin: '1234', onlyUnset: true }
        });
        assert.equal(fixedBatchReject.status, 400);
        assert.equal(fixedBatchReject.body.code, 'SHARED_INITIAL_PIN_FORBIDDEN');

        // Batch initialize unique 6-digit random activation PINs for all active students
        const batchRes = await requestApi(baseUrl, '/api/teacher/students/pins/batch', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { mode: 'random', onlyUnset: true }
        });
        assert.equal(batchRes.status, 200);
        assert.ok(batchRes.body.updatedCount >= 3);
        const batchCreds = Array.isArray(batchRes.body.credentials) ? batchRes.body.credentials : [];
        batchCreds.forEach((cred) => {
            assert.match(String(cred.pin || ''), /^\d{6}$/, 'Batch activation PIN must be 6 digits');
        });
        assert.equal(new Set(batchCreds.map((c) => c.pin)).size, batchCreds.length, 'Every student must receive an independent random initial PIN');
        const zwInitPin = batchCreds.find((c) => c.name === '张伟')?.pin;
        assert.ok(zwInitPin);

        // 5 wrong PIN attempts lock out 王芳
        for (let i = 0; i < 4; i += 1) {
            const failTry = await requestApi(baseUrl, '/api/student/auth/login', {
                method: 'POST',
                body: { classId, enrollmentId: enrollmentsByName['王芳'], pin: '9999' }
            });
            assert.equal(failTry.status, 401);
            assert.equal(failTry.body.code, 'INVALID_PIN');
        }
        const lockTry = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: enrollmentsByName['王芳'], pin: '9999' }
        });
        assert.equal(lockTry.status, 429);
        assert.equal(lockTry.body.code, 'PIN_LOCKED');

        // Teacher PIN reset clears lockout immediately
        const wfUnlockByTeacher = await requestApi(baseUrl, `/api/teacher/students/${encodeURIComponent(enrollmentsByName['王芳'])}/pin`, {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { pin: '1234', mustChangePin: false }
        });
        assert.equal(wfUnlockByTeacher.status, 200);

        // Login 张伟 twice (tablet1 + tablet2) using initial PIN, reject same-PIN update, then rotate to 5678
        const zwLogin1 = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: enrollmentsByName['张伟'], pin: zwInitPin }
        });
        assert.equal(zwLogin1.status, 200);
        assert.equal(zwLogin1.body.mustChangePin, true);
        const zwCookie1 = toCookieHeader({ cm_student_token: zwLogin1.cookies.cm_student_token });

        const zwLogin2 = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: enrollmentsByName['张伟'], pin: zwInitPin }
        });
        assert.equal(zwLogin2.status, 200);
        const zwCookie2 = toCookieHeader({ cm_student_token: zwLogin2.cookies.cm_student_token });

        const samePinRes = await requestApi(baseUrl, '/api/student/auth/change-pin', {
            method: 'POST',
            headers: { Cookie: zwCookie1 },
            body: { currentPin: zwInitPin, newPin: zwInitPin }
        });
        assert.equal(samePinRes.status, 400);
        assert.equal(samePinRes.body.code, 'PIN_SAME_AS_CURRENT');

        const changePinRes = await requestApi(baseUrl, '/api/student/auth/change-pin', {
            method: 'POST',
            headers: { Cookie: zwCookie1 },
            body: { currentPin: zwInitPin, newPin: '5678' }
        });
        assert.equal(changePinRes.status, 200);
        assert.equal(changePinRes.body.mustChangePin, false);
        assert.equal(changePinRes.body.sessionRotated, true);
        assert.ok(changePinRes.cookies.cm_student_token);
        assert.notEqual(changePinRes.cookies.cm_student_token, zwLogin1.cookies.cm_student_token);
        const zwRotatedCookie = toCookieHeader({ cm_student_token: changePinRes.cookies.cm_student_token });

        const oldDevice1Me = await requestApi(baseUrl, '/api/student/me', {
            headers: { Cookie: zwCookie1 }
        });
        assert.equal(oldDevice1Me.status, 401);
        assert.equal(oldDevice1Me.body.code, 'STUDENT_SESSION_EXPIRED');

        const meAfterChange = await requestApi(baseUrl, '/api/student/me', {
            headers: { Cookie: zwRotatedCookie }
        });
        assert.equal(meAfterChange.status, 200);
        assert.equal(meAfterChange.body.student.mustChangePin, false);

        const otherDeviceMe = await requestApi(baseUrl, '/api/student/me', {
            headers: { Cookie: zwCookie2 }
        });
        assert.equal(otherDeviceMe.status, 401);
        assert.equal(otherDeviceMe.body.code, 'STUDENT_SESSION_EXPIRED');

        // Set individual PIN for 李敏 without forcing change
        const lmPinSet = await requestApi(baseUrl, `/api/teacher/students/${encodeURIComponent(enrollmentsByName['李敏'])}/pin`, {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { pin: '2468', mustChangePin: false }
        });
        assert.equal(lmPinSet.status, 200);

        // shared_5m auto-logout test inside an isolated True Test Mode session
        const testSessRes = await requestApi(baseUrl, '/api/test-sessions', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { simTimeMs: baseSimNowMs, timeSpeed: 1 }
        });
        assert.equal(testSessRes.status, 200);
        const sharedTestSessionId = testSessRes.body.sessionId;

        const setSharedRes = await requestApi(baseUrl, '/api/teacher/terminal-settings', {
            method: 'PUT',
            headers: {
                Cookie: teacherCookieHeader,
                'X-Test-Session': sharedTestSessionId,
                'X-Test-Now': String(baseSimNowMs)
            },
            body: { tabletSessionMode: 'shared_5m' }
        });
        assert.equal(setSharedRes.status, 200);
        assert.equal(setSharedRes.body.tabletSessionMode, 'shared_5m');

        const sharedLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            headers: {
                'X-Test-Session': sharedTestSessionId,
                'X-Test-Now': String(baseSimNowMs + 1000)
            },
            body: { classId, enrollmentId: enrollmentsByName['张伟'], pin: '5678' }
        });
        assert.equal(sharedLogin.status, 200);
        assert.equal(sharedLogin.body.sessionMode, 'shared_5m');
        const sbStuCookieName = getStudentCookieNameForSession(sharedTestSessionId);
        assert.equal(sharedLogin.cookies.cm_student_token, undefined, 'Sandbox login must not write formal cm_student_token cookie');
        assert.ok(sharedLogin.cookies[sbStuCookieName]);
        const sharedCookie = toCookieHeader({ [sbStuCookieName]: sharedLogin.cookies[sbStuCookieName] });

        const stillAlive = await requestApi(baseUrl, '/api/student/me', {
            headers: {
                Cookie: sharedCookie,
                'X-Test-Session': sharedTestSessionId,
                'X-Test-Now': String(baseSimNowMs + 2 * 60 * 1000)
            }
        });
        assert.equal(stillAlive.status, 200);

        // Advance past 5-minute idle threshold
        const expiredRes = await requestApi(baseUrl, '/api/student/me', {
            headers: {
                Cookie: sharedCookie,
                'X-Test-Session': sharedTestSessionId,
                'X-Test-Now': String(baseSimNowMs + 8 * 60 * 1000)
            }
        });
        assert.equal(expiredRes.status, 401);
        assert.equal(expiredRes.body.code, 'STUDENT_SESSION_EXPIRED');

        await requestApi(baseUrl, `/api/test-sessions/${encodeURIComponent(sharedTestSessionId)}`, {
            method: 'DELETE',
            headers: { Cookie: teacherCookieHeader }
        });
    });

    await t.test('4. Setup role + pair kiosk & verify Physical Terminal Data Firewall (403 KIOSK_PRIVACY_BLOCKED)', async () => {
        // Create instant officer role assigned to 张伟
        const createInstantRole = await requestApi(baseUrl, '/api/teacher/roles', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: {
                name: '值日班长',
                approvalRequired: false,
                capabilities: {
                    canAdjustPoints: true,
                    canRecordAttendance: true,
                    allowSelfAdjust: false,
                    allowedCategories: ['纪律', '卫生', '学业'],
                    allowedScenes: ['班级', '宿舍'],
                    minDelta: -5,
                    maxDelta: 5,
                    dailyLimit: 4
                },
                memberEnrollmentIds: [enrollmentsByName['张伟']]
            }
        });
        assert.equal(createInstantRole.status, 200);

        // Generate 6-digit pairing code and pair kiosk
        const codeRes = await requestApi(baseUrl, '/api/teacher/kiosk/pairing-code', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { deviceName: '一体机一号' }
        });
        assert.equal(codeRes.status, 200);
        const pairingCode = codeRes.body.code;
        assert.match(pairingCode, /^\d{6}$/);

        const pairRes = await requestApi(baseUrl, '/api/kiosk/pair', {
            method: 'POST',
            body: { code: pairingCode }
        });
        assert.equal(pairRes.status, 200);
        kioskDeviceId = pairRes.body.deviceId;
        assert.ok(pairRes.cookies.cm_kiosk_token);
        kioskCookieHeader = toCookieHeader({ cm_kiosk_token: pairRes.cookies.cm_kiosk_token });

        // Pairing code must be single-use
        const reuseCodeRes = await requestApi(baseUrl, '/api/kiosk/pair', {
            method: 'POST',
            body: { code: pairingCode }
        });
        assert.equal(reuseCodeRes.status, 400);

        // Log in 张伟 (stu_1) and 李敏 (stu_2) separately on tablets
        const zwLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: enrollmentsByName['张伟'], pin: '5678' }
        });
        assert.equal(zwLogin.status, 200);
        const zwCookie = toCookieHeader({ cm_student_token: zwLogin.cookies.cm_student_token });

        const lmLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: enrollmentsByName['李敏'], pin: '2468' }
        });
        assert.equal(lmLogin.status, 200);
        const lmCookie = toCookieHeader({ cm_student_token: lmLogin.cookies.cm_student_token });

        // Seed private whispers from 张伟 and 李敏
        const zwWhisperPost = await requestApi(baseUrl, '/api/student/whispers', {
            method: 'POST',
            headers: { Cookie: zwCookie },
            body: { content: 'SECRET_ZW_WHISPER_内容' }
        });
        assert.equal(zwWhisperPost.status, 200);

        const lmWhisperPost = await requestApi(baseUrl, '/api/student/whispers', {
            method: 'POST',
            headers: { Cookie: lmCookie },
            body: { content: 'SECRET_LM_WHISPER_内容' }
        });
        assert.equal(lmWhisperPost.status, 200);

        // Own-only exams & whispers on Student Tablet
        const zwExams = await requestApi(baseUrl, '/api/student/exams', { headers: { Cookie: zwCookie } });
        assert.equal(zwExams.status, 200);
        assert.equal(zwExams.body.exams.length, 1);
        assert.deepEqual(Object.keys(zwExams.body).sort(), ['exams', 'studentName', 'success']);
        const [ownExam] = zwExams.body.exams;
        assert.deepEqual(Object.keys(ownExam).sort(), ['examDate', 'id', 'name', 'rank', 'record', 'ts']);
        assert.deepEqual(ownExam.record, { totalAssigned: 625.5, chinese: 112, math: 138, totalClassRank: 2 });
        assert.deepEqual(ownExam.rank, { c: 2, g: 18 });

        const zwWhispers = await requestApi(baseUrl, '/api/student/whispers', { headers: { Cookie: zwCookie } });
        assert.equal(zwWhispers.status, 200);
        assert.equal(zwWhispers.body.whispers.length, 1);
        assert.equal(zwWhispers.body.whispers[0].content, 'SECRET_ZW_WHISPER_内容');

        // Kiosk state leaks zero exam scores, whispers, pin_hash, or sharedSecret
        const kioskState = await requestApi(baseUrl, '/api/kiosk/state', { headers: { Cookie: kioskCookieHeader } });
        assert.equal(kioskState.status, 200);
        const stateStr = JSON.stringify(kioskState.body);
        assert.equal(stateStr.includes('625.5'), false);
        assert.equal(stateStr.includes('totalAssigned'), false);
        assert.equal(stateStr.includes('十月月考'), false);
        assert.equal(stateStr.includes('SECRET_ZW_WHISPER'), false);
        assert.equal(stateStr.includes('pin_hash'), false);
        assert.equal(stateStr.includes('$2'), false);
        assert.equal(stateStr.includes(SSO_SECRET), false);

        // Unlock officer actor token on kiosk
        const unlockRes = await requestApi(baseUrl, '/api/kiosk/actor/unlock', {
            method: 'POST',
            headers: { Cookie: kioskCookieHeader },
            body: { enrollmentId: enrollmentsByName['张伟'], pin: '5678', scope: 'officer' }
        });
        assert.equal(unlockRes.status, 200);
        const actorToken = unlockRes.body.actorToken;
        assert.ok(actorToken);

        // Firewall: /api/kiosk/exams & /api/kiosk/whispers hard-blocked even with officer actor token
        for (const blockedPath of ['/api/kiosk/exams', '/api/kiosk/exams/ex_01', '/api/kiosk/whispers', '/api/kiosk/private-profile']) {
            const unauthBlock = await requestApi(baseUrl, blockedPath);
            assert.equal(unauthBlock.status, 403);
            assert.equal(unauthBlock.body.code, 'KIOSK_PRIVACY_BLOCKED');

            const authBlock = await requestApi(baseUrl, blockedPath, {
                headers: {
                    Cookie: kioskCookieHeader,
                    'X-Kiosk-Actor-Token': actorToken
                }
            });
            assert.equal(authBlock.status, 403);
            assert.equal(authBlock.body.code, 'KIOSK_PRIVACY_BLOCKED');
        }

        // Firewall: /api/student/exams & /api/student/whispers with BOTH valid cm_kiosk_token AND valid cm_student_token must return 403 KIOSK_PRIVACY_BLOCKED
        const mixedCookie = `${kioskCookieHeader}; ${zwCookie}`;
        const mixedExams = await requestApi(baseUrl, '/api/student/exams', {
            headers: { Cookie: mixedCookie }
        });
        assert.equal(mixedExams.status, 403);
        assert.equal(mixedExams.body.code, 'KIOSK_PRIVACY_BLOCKED');

        const mixedWhispers = await requestApi(baseUrl, '/api/student/whispers', {
            headers: { Cookie: mixedCookie }
        });
        assert.equal(mixedWhispers.status, 403);
        assert.equal(mixedWhispers.body.code, 'KIOSK_PRIVACY_BLOCKED');

        // Also block if actor token header is sent alongside student cookie
        const actorMixedExams = await requestApi(baseUrl, '/api/student/exams', {
            headers: {
                Cookie: zwCookie,
                'X-Kiosk-Actor-Token': actorToken
            }
        });
        assert.equal(actorMixedExams.status, 403);
        assert.equal(actorMixedExams.body.code, 'KIOSK_PRIVACY_BLOCKED');

        await requestApi(baseUrl, '/api/kiosk/actor/lock', {
            method: 'POST',
            headers: { Cookie: kioskCookieHeader, 'X-Kiosk-Actor-Token': actorToken }
        });
    });

    await t.test('5. Terminal modes, memory-only actor token, officer guardrails, 90s lock & 30s self-service', async () => {
        // Test tablet_first blocks kiosk officer drawer
        await requestApi(baseUrl, '/api/teacher/terminal-settings', {
            method: 'PUT',
            headers: { Cookie: teacherCookieHeader },
            body: { terminalMode: 'tablet_first' }
        });
        const blockedUnlock = await requestApi(baseUrl, '/api/kiosk/actor/unlock', {
            method: 'POST',
            headers: { Cookie: kioskCookieHeader },
            body: { enrollmentId: enrollmentsByName['张伟'], pin: '5678', scope: 'officer' }
        });
        assert.equal(blockedUnlock.status, 403);
        assert.equal(blockedUnlock.body.code, 'KIOSK_OFFICER_DISABLED');

        // Enable kiosk_only + allowKioskSelfService
        const setModeRes = await requestApi(baseUrl, '/api/teacher/terminal-settings', {
            method: 'PUT',
            headers: { Cookie: teacherCookieHeader },
            body: { terminalMode: 'kiosk_only', allowKioskSelfService: true }
        });
        assert.equal(setModeRes.status, 200);

        const unlockOfficer = await requestApi(baseUrl, '/api/kiosk/actor/unlock', {
            method: 'POST',
            headers: { Cookie: kioskCookieHeader },
            body: { enrollmentId: enrollmentsByName['张伟'], pin: '5678', scope: 'officer' }
        });
        assert.equal(unlockOfficer.status, 200);
        assert.equal(unlockOfficer.setCookies.length, 0, 'Actor token must be returned in memory only, never via Set-Cookie');
        const actorToken = unlockOfficer.body.actorToken;
        const instantRoleId = unlockOfficer.body.roles[0].id;

        // Guardrail: self-adjustment blocked
        const selfAdjust = await requestApi(baseUrl, '/api/kiosk/officer/points/adjust', {
            method: 'POST',
            headers: { Cookie: kioskCookieHeader, 'X-Kiosk-Actor-Token': actorToken },
            body: {
                roleId: instantRoleId,
                targetEnrollmentIds: [enrollmentsByName['张伟']],
                delta: 2,
                category: '纪律',
                scene: '班级',
                reason: '给自己加分测试'
            }
        });
        assert.equal(selfAdjust.status, 403);
        assert.equal(selfAdjust.body.code, 'SELF_ADJUSTMENT_FORBIDDEN');

        // Guardrail: out-of-range delta blocked
        const overRange = await requestApi(baseUrl, '/api/kiosk/officer/points/adjust', {
            method: 'POST',
            headers: { Cookie: kioskCookieHeader, 'X-Kiosk-Actor-Token': actorToken },
            body: {
                roleId: instantRoleId,
                targetEnrollmentIds: [enrollmentsByName['李敏']],
                delta: 20,
                category: '纪律',
                scene: '班级',
                reason: '超分值范围'
            }
        });
        assert.equal(overRange.status, 400);
        assert.equal(overRange.body.code, 'DELTA_OUT_OF_RANGE');

        // Guardrail: disallowed category blocked (only 纪律/卫生/学习 allowed; 体育 forbidden)
        const badCategory = await requestApi(baseUrl, '/api/kiosk/officer/points/adjust', {
            method: 'POST',
            headers: { Cookie: kioskCookieHeader, 'X-Kiosk-Actor-Token': actorToken },
            body: {
                roleId: instantRoleId,
                targetEnrollmentIds: [enrollmentsByName['李敏']],
                delta: 2,
                category: '体育',
                scene: '班级',
                reason: '越权分类'
            }
        });
        assert.equal(badCategory.status, 403);
        assert.equal(badCategory.body.code, 'CATEGORY_NOT_ALLOWED');

        // Idempotent instant adjustment updates V2 & V1 /api/data with (一体机登记)
        const idemKey = `idem-${Date.now()}`;
        const adjustOk1 = await requestApi(baseUrl, '/api/kiosk/officer/points/adjust', {
            method: 'POST',
            headers: {
                Cookie: kioskCookieHeader,
                'X-Kiosk-Actor-Token': actorToken,
                'Idempotency-Key': idemKey
            },
            body: {
                roleId: instantRoleId,
                targetEnrollmentIds: [enrollmentsByName['李敏'], enrollmentsByName['王芳']],
                delta: 3,
                category: '学业',
                scene: '班级',
                reason: '早读表现突出'
            }
        });
        assert.equal(adjustOk1.status, 200);
        assert.equal(adjustOk1.body.queuedForApproval, false);
        assert.match(adjustOk1.body.operatorLabel, /一体机登记/);

        const adjustReplay = await requestApi(baseUrl, '/api/kiosk/officer/points/adjust', {
            method: 'POST',
            headers: {
                Cookie: kioskCookieHeader,
                'X-Kiosk-Actor-Token': actorToken,
                'Idempotency-Key': idemKey
            },
            body: {
                roleId: instantRoleId,
                targetEnrollmentIds: [enrollmentsByName['李敏'], enrollmentsByName['王芳']],
                delta: 3,
                category: '学业',
                scene: '班级',
                reason: '早读表现突出'
            }
        });
        assert.equal(adjustReplay.status, 200);
        assert.equal(adjustReplay.body.replayed, true);

        // Daily limit is 4; already used 2 -> trying 3 targets fails with 429
        const overLimit = await requestApi(baseUrl, '/api/kiosk/officer/points/adjust', {
            method: 'POST',
            headers: { Cookie: kioskCookieHeader, 'X-Kiosk-Actor-Token': actorToken },
            body: {
                roleId: instantRoleId,
                targetEnrollmentIds: [enrollmentsByName['李敏'], enrollmentsByName['王芳'], enrollmentsByName['陈新']],
                delta: 1,
                category: '纪律',
                scene: '班级',
                reason: '超出日限额'
            }
        });
        assert.equal(overLimit.status, 429);
        assert.equal(overLimit.body.code, 'OFFICER_DAILY_LIMIT_EXCEEDED');

        // Verify V1 teacher /api/data reflects adjusted points & history operator label
        const teacherData = await requestApi(baseUrl, '/api/data', {
            headers: { Cookie: teacherCookieHeader }
        });
        assert.equal(teacherData.status, 200);
        const lmStudent = teacherData.body.students.find((s) => s.name === '李敏');
        assert.equal(lmStudent.zizai, 43);
        assert.equal(lmStudent.balance, 43);
        assert.ok(teacherData.body.history.some((h) => h.reason === '早读表现突出' && h.studentName === '李敏'));

        // Manual lock immediately invalidates actor token
        await requestApi(baseUrl, '/api/kiosk/actor/lock', {
            method: 'POST',
            headers: { Cookie: kioskCookieHeader, 'X-Kiosk-Actor-Token': actorToken }
        });
        const afterManualLock = await requestApi(baseUrl, '/api/kiosk/officer/my-logs', {
            headers: { Cookie: kioskCookieHeader, 'X-Kiosk-Actor-Token': actorToken }
        });
        assert.equal(afterManualLock.status, 401);

        // Simulated time test for 90s officer idle auto-lock & 30s self-service redeem + timeout
        const sandboxRes = await requestApi(baseUrl, '/api/test-sessions', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { simTimeMs: baseSimNowMs, timeSpeed: 1 }
        });
        assert.equal(sandboxRes.status, 200);
        const sbId = sandboxRes.body.sessionId;

        // Formal kiosk token must NOT be copied or accepted inside sandbox
        const formalKioskInSb = await requestApi(baseUrl, '/api/kiosk/state', {
            headers: {
                Cookie: kioskCookieHeader,
                'X-Test-Session': sbId,
                'X-Test-Now': String(baseSimNowMs)
            }
        });
        assert.equal(formalKioskInSb.status, 401);
        assert.equal(formalKioskInSb.body.code, 'KIOSK_UNPAIRED');

        // Independently pair a dedicated kiosk inside the sandbox
        const sbPairCodeRes = await requestApi(baseUrl, '/api/teacher/kiosk/pairing-code', {
            method: 'POST',
            headers: {
                Cookie: teacherCookieHeader,
                'X-Test-Session': sbId,
                'X-Test-Now': String(baseSimNowMs)
            },
            body: { deviceName: '沙盒测试一体机' }
        });
        assert.equal(sbPairCodeRes.status, 200);
        const sbPairRes = await requestApi(baseUrl, '/api/kiosk/pair', {
            method: 'POST',
            headers: {
                'X-Test-Session': sbId,
                'X-Test-Now': String(baseSimNowMs)
            },
            body: { code: sbPairCodeRes.body.code }
        });
        assert.equal(sbPairRes.status, 200);
        const sbKioskCookieName = getKioskCookieNameForSession(sbId);
        assert.equal(sbPairRes.cookies.cm_kiosk_token, undefined, 'Sandbox kiosk pair must not overwrite formal cm_kiosk_token cookie');
        assert.ok(sbPairRes.cookies[sbKioskCookieName]);
        const sbKioskCookie = toCookieHeader({ [sbKioskCookieName]: sbPairRes.cookies[sbKioskCookieName] });

        const sbUnlockOfficer = await requestApi(baseUrl, '/api/kiosk/actor/unlock', {
            method: 'POST',
            headers: {
                Cookie: sbKioskCookie,
                'X-Test-Session': sbId,
                'X-Test-Now': String(baseSimNowMs)
            },
            body: { enrollmentId: enrollmentsByName['张伟'], pin: '5678', scope: 'officer' }
        });
        assert.equal(sbUnlockOfficer.status, 200);
        const sbActorToken = sbUnlockOfficer.body.actorToken;

        const officerIdleExpired = await requestApi(baseUrl, '/api/kiosk/officer/my-logs', {
            headers: {
                Cookie: sbKioskCookie,
                'X-Kiosk-Actor-Token': sbActorToken,
                'X-Test-Session': sbId,
                'X-Test-Now': String(baseSimNowMs + 95 * 1000)
            }
        });
        assert.equal(officerIdleExpired.status, 401);
        assert.equal(officerIdleExpired.body.code, 'KIOSK_ACTOR_EXPIRED');

        // 30s student self-service unlock -> atomic treasure redeem -> expires after 35s
        const unlockSelf = await requestApi(baseUrl, '/api/kiosk/actor/unlock', {
            method: 'POST',
            headers: {
                Cookie: sbKioskCookie,
                'X-Test-Session': sbId,
                'X-Test-Now': String(baseSimNowMs + 1000)
            },
            body: { enrollmentId: enrollmentsByName['王芳'], pin: '1234', scope: 'self_service' }
        });
        assert.equal(unlockSelf.status, 200);
        const selfToken = unlockSelf.body.actorToken;

        const selfRedeem = await requestApi(baseUrl, '/api/kiosk/self-service/treasures/redeem', {
            method: 'POST',
            headers: {
                Cookie: sbKioskCookie,
                'X-Kiosk-Actor-Token': selfToken,
                'X-Test-Session': sbId,
                'X-Test-Now': String(baseSimNowMs + 5000)
            },
            body: { itemId: 't_hw_free' }
        });
        assert.equal(selfRedeem.status, 200);
        assert.equal(selfRedeem.body.balance, 18);
        assert.equal(selfRedeem.body.ownedCount, 1);

        const selfMeAfter = await requestApi(baseUrl, '/api/kiosk/self-service/me', {
            headers: {
                Cookie: sbKioskCookie,
                'X-Kiosk-Actor-Token': selfToken,
                'X-Test-Session': sbId,
                'X-Test-Now': String(baseSimNowMs + 6000)
            }
        });
        assert.equal(selfMeAfter.status, 200);
        assert.equal(selfMeAfter.body.treasures.find((t) => t.id === 't_hw_free').stock, 2);

        const selfExpired = await requestApi(baseUrl, '/api/kiosk/self-service/me', {
            headers: {
                Cookie: sbKioskCookie,
                'X-Kiosk-Actor-Token': selfToken,
                'X-Test-Session': sbId,
                'X-Test-Now': String(baseSimNowMs + 36 * 1000)
            }
        });
        assert.equal(selfExpired.status, 401);
        assert.equal(selfExpired.body.code, 'KIOSK_ACTOR_EXPIRED');

        await requestApi(baseUrl, `/api/test-sessions/${encodeURIComponent(sbId)}`, {
            method: 'DELETE',
            headers: { Cookie: teacherCookieHeader }
        });
    });

    await t.test('6. Dual-mode officer ledger (pending_approval -> approve/reject) & teacher batchId revert', async () => {
        // Restore hybrid mode
        await requestApi(baseUrl, '/api/teacher/terminal-settings', {
            method: 'PUT',
            headers: { Cookie: teacherCookieHeader },
            body: { terminalMode: 'hybrid' }
        });

        // Create approval_required role for 李敏
        const roleRes = await requestApi(baseUrl, '/api/teacher/roles', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: {
                name: '纪律委员',
                approvalRequired: true,
                capabilities: {
                    canAdjustPoints: true,
                    canRecordAttendance: false,
                    allowSelfAdjust: false,
                    allowedCategories: ['纪律', '卫生'],
                    allowedScenes: ['班级'],
                    minDelta: -5,
                    maxDelta: 5,
                    dailyLimit: 20
                },
                memberEnrollmentIds: [enrollmentsByName['李敏']]
            }
        });
        assert.equal(roleRes.status, 200);
        const approvalRoleId = roleRes.body.role.id;

        const lmLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: enrollmentsByName['李敏'], pin: '2468' }
        });
        assert.equal(lmLogin.status, 200);
        const lmCookie = toCookieHeader({ cm_student_token: lmLogin.cookies.cm_student_token });

        // Submit batch of 2 pending adjustments
        const pendingSubmit = await requestApi(baseUrl, '/api/student/officer/points/adjust', {
            method: 'POST',
            headers: { Cookie: lmCookie },
            body: {
                roleId: approvalRoleId,
                targetEnrollmentIds: [enrollmentsByName['张伟'], enrollmentsByName['王芳']],
                delta: 4,
                category: '纪律',
                scene: '班级',
                reason: '午休安静表彰'
            }
        });
        assert.equal(pendingSubmit.status, 200);
        assert.equal(pendingSubmit.body.queuedForApproval, true);
        const batchId = pendingSubmit.body.batchId;
        const zwLedgerId = pendingSubmit.body.entries.find((e) => e.studentName === '张伟').id;
        const wfLedgerId = pendingSubmit.body.entries.find((e) => e.studentName === '王芳').id;

        // Pending items must NOT affect V1 balance or V1 history yet
        const preApproveData = await requestApi(baseUrl, '/api/data', {
            headers: { Cookie: teacherCookieHeader }
        });
        assert.equal(preApproveData.body.students.find((s) => s.name === '张伟').balance, 50);
        assert.equal((preApproveData.body.history || []).some((h) => h.reason === '午休安静表彰'), false);

        // Reject 王芳's entry, approve 张伟's entry
        const rejRes = await requestApi(baseUrl, '/api/teacher/ledger/reject', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { ledgerIds: [wfLedgerId], reason: '王芳当时请假' }
        });
        assert.equal(rejRes.status, 200);

        const appRes = await requestApi(baseUrl, '/api/teacher/ledger/approve', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { ledgerIds: [zwLedgerId] }
        });
        assert.equal(appRes.status, 200);

        const postApproveData = await requestApi(baseUrl, '/api/data', {
            headers: { Cookie: teacherCookieHeader }
        });
        assert.equal(postApproveData.body.students.find((s) => s.name === '张伟').balance, 54);
        assert.equal(postApproveData.body.students.find((s) => s.name === '王芳').balance, 33);
        assert.equal(postApproveData.body.history.some((h) => h.reason === '午休安静表彰' && h.studentName === '张伟'), true);
        assert.equal(postApproveData.body.history.some((h) => h.reason === '午休安静表彰' && h.studentName === '王芳'), false);

        // Now batch revert the earlier instant batch (早读表现突出 applied to 李敏 + 王芳)
        const recentRes = await requestApi(baseUrl, '/api/teacher/ledger/officer-recent', {
            headers: { Cookie: teacherCookieHeader }
        });
        assert.equal(recentRes.status, 200);
        const instantBatchEntry = recentRes.body.entries.find((e) => e.reason === '早读表现突出');
        assert.ok(instantBatchEntry?.batchId);
        assert.notEqual(batchId, instantBatchEntry.batchId);

        const revertRes = await requestApi(baseUrl, '/api/teacher/ledger/revert', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { batchId: instantBatchEntry.batchId }
        });
        assert.equal(revertRes.status, 200);
        assert.equal(revertRes.body.reverted.length, 2);

        const afterRevertData = await requestApi(baseUrl, '/api/data', {
            headers: { Cookie: teacherCookieHeader }
        });
        assert.equal(afterRevertData.body.students.find((s) => s.name === '李敏').balance, 40);
        assert.equal(afterRevertData.body.students.find((s) => s.name === '王芳').balance, 30);
        assert.ok(afterRevertData.body.history.some((h) => h.isUndoLog === true && h.reason.includes('早读表现突出')));

        const recentAfter = await requestApi(baseUrl, '/api/teacher/ledger/officer-recent', {
            headers: { Cookie: teacherCookieHeader }
        });
        const revertedItems = recentAfter.body.entries.filter((e) => e.batchId === instantBatchEntry.batchId);
        assert.equal(revertedItems.length, 2);
        revertedItems.forEach((item) => {
            assert.equal(item.status, 'reverted');
            assert.ok(item.revertedById);
        });
    });

    await t.test('7. publicPenaltyFeed toggle across kiosk, student classmate feed, own ledger, officer logs & teacher view', async () => {
        // Officer 张伟 deducts -2 from 王芳 for penalty visibility check
        const zwLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: enrollmentsByName['张伟'], pin: '5678' }
        });
        assert.equal(zwLogin.status, 200);
        const zwCookie = toCookieHeader({ cm_student_token: zwLogin.cookies.cm_student_token });

        const wfLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: enrollmentsByName['王芳'], pin: '1234' }
        });
        assert.equal(wfLogin.status, 200);
        const wfCookie = toCookieHeader({ cm_student_token: wfLogin.cookies.cm_student_token });

        const lmLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: enrollmentsByName['李敏'], pin: '2468' }
        });
        assert.equal(lmLogin.status, 200);
        const lmCookie = toCookieHeader({ cm_student_token: lmLogin.cookies.cm_student_token });

        const zwMe = await requestApi(baseUrl, '/api/student/me', { headers: { Cookie: zwCookie } });
        const instantRoleId = zwMe.body.roles[0].id;

        const penaltyRes = await requestApi(baseUrl, '/api/student/officer/points/adjust', {
            method: 'POST',
            headers: { Cookie: zwCookie },
            body: {
                roleId: instantRoleId,
                targetEnrollmentIds: [enrollmentsByName['王芳']],
                delta: -2,
                category: '卫生',
                scene: '宿舍',
                reason: '内务未整理扣分'
            }
        });
        assert.equal(penaltyRes.status, 200);

        // When publicPenaltyFeed = true, penalty appears on kiosk & classmate feed
        const kioskTrue = await requestApi(baseUrl, '/api/kiosk/state', { headers: { Cookie: kioskCookieHeader } });
        assert.equal(kioskTrue.body.class.publicPenaltyFeed, true);
        assert.equal(kioskTrue.body.feed.some((f) => f.reason === '内务未整理扣分'), true);

        const lmFeedTrue = await requestApi(baseUrl, '/api/student/feed', { headers: { Cookie: lmCookie } });
        assert.equal(lmFeedTrue.body.entries.some((f) => f.reason === '内务未整理扣分'), true);

        // Toggle publicPenaltyFeed = false
        await requestApi(baseUrl, '/api/teacher/terminal-settings', {
            method: 'PUT',
            headers: { Cookie: teacherCookieHeader },
            body: { publicPenaltyFeed: false }
        });

        // Hidden on kiosk (even with officer actor token) & classmate 李敏 feed
        const kioskFalse = await requestApi(baseUrl, '/api/kiosk/state', { headers: { Cookie: kioskCookieHeader } });
        assert.equal(kioskFalse.body.class.publicPenaltyFeed, false);
        assert.equal(kioskFalse.body.feed.some((f) => f.reason === '内务未整理扣分'), false);
        assert.equal(kioskFalse.body.feed.some((f) => f.reason === '午休安静表彰'), true);

        const lmFeedFalse = await requestApi(baseUrl, '/api/student/feed', { headers: { Cookie: lmCookie } });
        assert.equal(lmFeedFalse.body.entries.some((f) => f.reason === '内务未整理扣分'), false);
        assert.equal(lmFeedFalse.body.entries.some((f) => f.reason === '午休安静表彰'), true);

        // Visible in target 王芳's own ledger, operator 张伟's officer logs, and teacher's view
        const wfOwnLedger = await requestApi(baseUrl, '/api/student/me/ledger', { headers: { Cookie: wfCookie } });
        assert.equal(wfOwnLedger.body.entries.some((e) => e.reason === '内务未整理扣分'), true);

        const zwOfficerLogs = await requestApi(baseUrl, '/api/student/officer/my-logs', { headers: { Cookie: zwCookie } });
        assert.equal(zwOfficerLogs.body.entries.some((e) => e.reason === '内务未整理扣分'), true);

        const teacherView = await requestApi(baseUrl, '/api/data', { headers: { Cookie: teacherCookieHeader } });
        assert.equal(teacherView.body.history.some((h) => h.reason === '内务未整理扣分'), true);
    });

    await t.test('8. Live SSE (/api/kiosk/events honor_popup vs penalty), device revocation & graceful SIGTERM exit', async () => {
        const receivedSseEvents = [];
        const sseAbort = new AbortController();
        const sseResponse = await fetch(`${baseUrl}/api/kiosk/events`, {
            headers: { Cookie: kioskCookieHeader },
            signal: sseAbort.signal
        });
        assert.equal(sseResponse.status, 200);
        assert.match(String(sseResponse.headers.get('content-type') || ''), /text\/event-stream/i);

        const reader = sseResponse.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        const pumpPromise = (async () => {
            try {
                while (true) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    buffer += decoder.decode(value, { stream: true });
                    let sepIdx = buffer.indexOf('\n\n');
                    while (sepIdx >= 0) {
                        const rawFrame = buffer.slice(0, sepIdx);
                        buffer = buffer.slice(sepIdx + 2);
                        const lines = rawFrame.split('\n').filter((l) => l && !l.startsWith(':'));
                        let eventName = 'message';
                        let dataStr = '';
                        for (const line of lines) {
                            if (line.startsWith('event:')) eventName = line.slice(6).trim();
                            else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
                        }
                        if (dataStr) {
                            let parsed = null;
                            try { parsed = JSON.parse(dataStr); } catch (_) {}
                            receivedSseEvents.push({ event: eventName, data: parsed });
                        }
                        sepIdx = buffer.indexOf('\n\n');
                    }
                }
            } catch (_) {}
        })();

        const waitForSse = async (predicate, timeoutMs = 4000) => {
            const start = Date.now();
            while (Date.now() - start < timeoutMs) {
                const found = receivedSseEvents.find(predicate);
                if (found) return found;
                await sleep(40);
            }
            throw new Error(`Timed out waiting for SSE event. Received: ${JSON.stringify(receivedSseEvents)}`);
        };

        await waitForSse((e) => e.event === 'connected');

        const zwLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: enrollmentsByName['张伟'], pin: '5678' }
        });
        const zwCookie = toCookieHeader({ cm_student_token: zwLogin.cookies.cm_student_token });
        const zwMe = await requestApi(baseUrl, '/api/student/me', { headers: { Cookie: zwCookie } });
        const instantRoleId = zwMe.body.roles[0].id;

        // Positive adjustment -> triggers honor_popup
        const bonusRes = await requestApi(baseUrl, '/api/student/officer/points/adjust', {
            method: 'POST',
            headers: { Cookie: zwCookie },
            body: {
                roleId: instantRoleId,
                targetEnrollmentIds: [enrollmentsByName['李敏']],
                delta: 2,
                category: '学业',
                scene: '班级',
                reason: '课堂展示满分'
            }
        });
        assert.equal(bonusRes.status, 200);
        const honorEvt = await waitForSse((e) => e.event === 'honor_popup' && e.data?.studentName === '李敏');
        assert.equal(honorEvt.data.tone, 'honor');

        // Penalty adjustment -> state_update only, no honor_popup
        const beforePenaltyHonorCount = receivedSseEvents.filter((e) => e.event === 'honor_popup').length;
        const penRes = await requestApi(baseUrl, '/api/student/officer/points/adjust', {
            method: 'POST',
            headers: { Cookie: zwCookie },
            body: {
                roleId: instantRoleId,
                targetEnrollmentIds: [enrollmentsByName['王芳']],
                delta: -1,
                category: '纪律',
                scene: '班级',
                reason: '自习交头接耳'
            }
        });
        assert.equal(penRes.status, 200);
        await waitForSse((e) => e.event === 'state_update' && e.data?.kind === 'points' && e.data?.category === '纪律');
        await sleep(120);
        assert.equal(receivedSseEvents.filter((e) => e.event === 'honor_popup').length, beforePenaltyHonorCount);

        // Public message moderation approve -> honor_popup
        const msgPost = await requestApi(baseUrl, '/api/student/messages', {
            method: 'POST',
            headers: { Cookie: zwCookie },
            body: { content: '大家期中加油！' }
        });
        assert.equal(msgPost.status, 200);
        assert.equal(msgPost.body.requiresApproval, true);
        const msgId = msgPost.body.message.id;

        const msgApprove = await requestApi(baseUrl, `/api/teacher/messages/${encodeURIComponent(msgId)}/moderate`, {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { action: 'approve' }
        });
        assert.equal(msgApprove.status, 200);
        const msgPopup = await waitForSse((e) => e.event === 'honor_popup' && String(e.data?.subtitle || '').includes('期中加油'));
        assert.ok(msgPopup);

        // Also open a second kiosk connection in a True Test Mode session and verify device revocation works cleanly on main kiosk
        // First keep a test-free open SSE stream on main kiosk while testing SIGTERM at the end — before SIGTERM let's open a second paired kiosk to test DELETE revocation!
        const codeRes2 = await requestApi(baseUrl, '/api/teacher/kiosk/pairing-code', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { deviceName: '临时一体机二号' }
        });
        const pair2 = await requestApi(baseUrl, '/api/kiosk/pair', {
            method: 'POST',
            body: { code: codeRes2.body.code }
        });
        assert.equal(pair2.status, 200);
        const kioskCookie2 = toCookieHeader({ cm_kiosk_token: pair2.cookies.cm_kiosk_token });

        const revokeRes = await requestApi(baseUrl, `/api/teacher/kiosk/devices/${encodeURIComponent(pair2.body.deviceId)}`, {
            method: 'DELETE',
            headers: { Cookie: teacherCookieHeader }
        });
        assert.equal(revokeRes.status, 200);
        assert.equal(revokeRes.body.revoked, true);

        const revokedState = await requestApi(baseUrl, '/api/kiosk/state', {
            headers: { Cookie: kioskCookie2 }
        });
        assert.equal(revokedState.status, 401);
        assert.equal(revokedState.body.code, 'KIOSK_UNPAIRED');

        sseAbort.abort();
        await pumpPromise.catch(() => {});
        void kioskDeviceId;
    });

    let regressRoleId = '';

    await t.test('9. R1: Teacher/Browser SSO rejects sandbox & colliding sandbox user IDs', async () => {
        const sbRes = await requestApi(baseUrl, '/api/test-sessions', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { simTimeMs: Date.now(), timeSpeed: 1 }
        });
        assert.equal(sbRes.status, 200);
        const sbId = sbRes.body.sessionId;

        const nowSec = Math.floor(Date.now() / 1000);
        const teacherTok = signSsoJwt({
            sub: 'uid_teacher_sb',
            role: 'teacher',
            username: 'teacher_one'
        }, nowSec);

        const postTeacherHdr = await requestApi(baseUrl, '/api/auth/sso/teacher', {
            method: 'POST',
            headers: { 'X-Test-Session': sbId },
            body: { token: teacherTok }
        });
        assert.equal(postTeacherHdr.status, 400);
        assert.equal(postTeacherHdr.body.code, 'SSO_SANDBOX_FORBIDDEN');

        const startSb = await requestApi(baseUrl, `/api/auth/sso/start?role=teacher&testSession=${encodeURIComponent(sbId)}`);
        assert.equal(startSb.status, 400);
        assert.equal(startSb.body.code, 'SSO_SANDBOX_FORBIDDEN');

        const cbSbQuery = await requestApi(baseUrl, `/api/auth/sso/callback?testSession=${encodeURIComponent(sbId)}&state=abc&token=${encodeURIComponent(teacherTok)}`);
        assert.equal(cbSbQuery.status, 400);
        assert.equal(cbSbQuery.body.code, 'SSO_SANDBOX_FORBIDDEN');

        const cbSbHdr = await requestApi(baseUrl, `/api/auth/sso/callback?state=abc&token=${encodeURIComponent(teacherTok)}`, {
            headers: { 'X-Test-Session': sbId }
        });
        assert.equal(cbSbHdr.status, 400);
        assert.equal(cbSbHdr.body.code, 'SSO_SANDBOX_FORBIDDEN');

        await requestApi(baseUrl, `/api/test-sessions/${encodeURIComponent(sbId)}`, {
            method: 'DELETE',
            headers: { Cookie: teacherCookieHeader }
        });

        // Two-DB unit fixture: colliding numeric user ID in sandboxDb must be blocked on teacher SSO
        const unitMainDb = new Database(':memory:');
        const unitSandboxDb = new Database(':memory:');
        ensureSchema(unitMainDb);
        ensureSchema(unitSandboxDb);
        ensureOfficialPluginCatalog(unitMainDb);
        ensureDeploymentSettings(unitMainDb, { mode: 'school', forceUpdate: true });
        unitMainDb.prepare('UPDATE deployment_settings SET settings_json = ? WHERE id = 1').run(JSON.stringify({
            sso: {
                enabled: true,
                issuer: 'campus-idp',
                audience: 'classmanager',
                sharedSecret: SSO_SECRET,
                autoProvisionTeachers: true
            }
        }));
        unitMainDb.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'admin', ?, 'admin')")
            .run(hashPassword('AdminPass123'));
        unitSandboxDb.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'sb_teacher', ?, 'user')")
            .run(hashPassword('Pass123456'));

        const unitHelpers = createTerminalAuthHelpers({
            mainDb: unitMainDb,
            testSandboxManager: null,
            shouldUseSecureAuthCookie: () => false,
            generateAccessToken: () => 'tok',
            ensureClassForUser: (dbConn, uid) => ensureClassForUser(dbConn, uid)
        });
        const sbUnitRes = unitHelpers.verifyCampusSsoToken({
            db: unitSandboxDb,
            token: signSsoJwt({ sub: 'uid_col', role: 'teacher', username: 'sb_teacher' }, Math.floor(Date.now() / 1000)),
            expectedRole: 'teacher'
        });
        assert.equal(sbUnitRes.ok, false);
        assert.equal(sbUnitRes.status, 403);
        assert.equal(sbUnitRes.code, 'SSO_SANDBOX_FORBIDDEN');
        unitMainDb.close();
        unitSandboxDb.close();
    });

    await t.test('10. R2: Student SSO rejects conflicting sso_uid & bare-name bind; teacher SSO rejects admin fallback', async () => {
        const nowSec = Math.floor(Date.now() / 1000);

        // 张伟 (S202601) already bound to uid_zw -> conflicting sub returns 409 SSO_IDENTITY_CONFLICT
        const conflictRes = await requestApi(baseUrl, '/api/student/auth/sso', {
            method: 'POST',
            body: {
                token: signSsoJwt({
                    sub: 'uid_attacker',
                    role: 'student',
                    catalogCode: '2026-0103',
                    studentNo: 'S202601',
                    name: '张伟'
                }, nowSec)
            }
        });
        assert.equal(conflictRes.status, 409);
        assert.equal(conflictRes.body.code, 'SSO_IDENTITY_CONFLICT');

        // Bare name matching 李敏 without studentNo must NOT auto-bind active enrollment
        const bareNameRes = await requestApi(baseUrl, '/api/student/auth/sso', {
            method: 'POST',
            body: {
                token: signSsoJwt({
                    sub: 'uid_bare_lm_attacker',
                    role: 'student',
                    catalogCode: '2026-0103',
                    name: '李敏'
                }, nowSec)
            }
        });
        assert.equal(bareNameRes.status, 202);
        assert.equal(bareNameRes.body.code, 'ENROLLMENT_PENDING');

        const inspectDb = new Database(dbPath, { readonly: true });
        const lmAcc = inspectDb.prepare("SELECT sso_uid FROM student_accounts WHERE student_no = 'S202602'").get();
        inspectDb.close();
        assert.equal(lmAcc.sso_uid, null, 'Bare name SSO must not bind 李敏 account sso_uid');

        // Teacher SSO username fallback must NOT bind/authenticate local admin account
        const adminFallbackRes = await requestApi(baseUrl, '/api/auth/sso/teacher', {
            method: 'POST',
            body: {
                token: signSsoJwt({
                    sub: 'uid_sso_admin',
                    role: 'teacher',
                    username: 'admin'
                }, nowSec)
            }
        });
        assert.equal(adminFallbackRes.status, 404);
        assert.equal(adminFallbackRes.body.code, 'SSO_TEACHER_NOT_BOUND');
    });

    await t.test('11. R3: Browser SSO state binding, real-clock claims & persistent replay protection', async () => {
        const updateDepWithoutCb = await requestApi(baseUrl, '/api/admin/deployment', {
            method: 'PUT',
            headers: { Cookie: adminCookieHeader },
            body: {
                mode: 'school',
                sso: {
                    enabled: true,
                    authorizeUrl: 'https://idp.school.test/authorize',
                    callbackUrl: '',
                    issuer: 'campus-idp',
                    audience: 'classmanager',
                    autoProvisionTeachers: false
                }
            }
        });
        assert.equal(updateDepWithoutCb.status, 200);

        const missingCbStart = await requestApi(baseUrl, '/api/auth/sso/start?role=teacher');
        assert.equal(missingCbStart.status, 400);
        assert.equal(missingCbStart.body.code, 'SSO_CALLBACK_NOT_CONFIGURED');

        const updateDep = await requestApi(baseUrl, '/api/admin/deployment', {
            method: 'PUT',
            headers: { Cookie: adminCookieHeader },
            body: {
                mode: 'school',
                sso: {
                    enabled: true,
                    authorizeUrl: 'https://idp.school.test/authorize',
                    callbackUrl: 'https://class.school.edu/api/auth/sso/callback',
                    issuer: 'campus-idp',
                    audience: 'classmanager',
                    autoProvisionTeachers: false
                }
            }
        });
        assert.equal(updateDep.status, 200);

        const usersListRes = await requestApi(baseUrl, '/api/admin/users', { headers: { Cookie: adminCookieHeader } });
        assert.equal(usersListRes.status, 200);
        const t1User = usersListRes.body.users.find((u) => u.username === 'teacher_one');
        assert.ok(t1User);
        const bindT1 = await requestApi(baseUrl, `/api/admin/users/${encodeURIComponent(t1User.id)}/sso-binding`, {
            method: 'PUT',
            headers: { Cookie: adminCookieHeader },
            body: { ssoUid: 'uid_teacher_one' }
        });
        assert.equal(bindT1.status, 200);
        assert.equal(bindT1.body.ssoUid, 'uid_teacher_one');

        const nowSec = Math.floor(Date.now() / 1000);
        const teacherTok1 = signSsoJwt({ sub: 'uid_teacher_one', role: 'teacher', username: 'teacher_one' }, nowSec);

        // Unsolicited callback without state cookie -> 400 SSO_STATE_MISMATCH
        const noCookieCb = await requestApi(baseUrl, `/api/auth/sso/callback?state=fake&token=${encodeURIComponent(teacherTok1)}`);
        assert.equal(noCookieCb.status, 400);
        assert.equal(noCookieCb.body.code, 'SSO_STATE_MISMATCH');

        // Start flow with role=student -> mismatching state fails; teacher token fails SSO_ROLE_MISMATCH
        const startStu = await requestApi(baseUrl, '/api/auth/sso/start?role=student');
        assert.equal(startStu.status, 302);
        const stuStateCookie = toCookieHeader({ cm_sso_state: startStu.cookies.cm_sso_state });
        const stuStateParam = new URL(startStu.headers.get('location')).searchParams.get('state');
        assert.ok(stuStateParam);

        const badStateCb = await requestApi(baseUrl, `/api/auth/sso/callback?state=wrong&token=${encodeURIComponent(teacherTok1)}`, {
            headers: { Cookie: stuStateCookie }
        });
        assert.equal(badStateCb.status, 400);
        assert.equal(badStateCb.body.code, 'SSO_STATE_MISMATCH');

        // Restart as role=student cleanly -> sending teacher token rejected with 403 SSO_ROLE_MISMATCH
        const startStu2 = await requestApi(baseUrl, '/api/auth/sso/start?role=student');
        const stuStateCookie2 = toCookieHeader({ cm_sso_state: startStu2.cookies.cm_sso_state });
        const stuStateParam2 = new URL(startStu2.headers.get('location')).searchParams.get('state');
        const roleMismatchCb = await requestApi(baseUrl, `/api/auth/sso/callback?state=${encodeURIComponent(stuStateParam2)}&token=${encodeURIComponent(teacherTok1)}`, {
            headers: { Cookie: stuStateCookie2 }
        });
        assert.equal(roleMismatchCb.status, 403);
        assert.equal(roleMismatchCb.body.code, 'SSO_ROLE_MISMATCH');

        // Valid teacher browser start -> callback consumes state + nonce and succeeds
        const startTeacher = await requestApi(baseUrl, '/api/auth/sso/start?role=teacher');
        assert.equal(startTeacher.status, 302);
        const tStateCookie = toCookieHeader({ cm_sso_state: startTeacher.cookies.cm_sso_state });
        const startTeacherLoc = new URL(startTeacher.headers.get('location'));
        const tStateParam = startTeacherLoc.searchParams.get('state');
        const tNonceParam = startTeacherLoc.searchParams.get('nonce');
        assert.ok(tNonceParam);
        const teacherTokCb = signSsoJwt({
            sub: 'uid_teacher_one',
            role: 'teacher',
            username: 'teacher_one',
            nonce: tNonceParam
        }, nowSec);
        const teacherCb = await requestApi(baseUrl, `/api/auth/sso/callback?state=${encodeURIComponent(tStateParam)}&token=${encodeURIComponent(teacherTokCb)}`, {
            headers: { Cookie: tStateCookie, Accept: 'application/json' }
        });
        assert.equal(teacherCb.status, 200);
        assert.equal(teacherCb.body.user.username, 'teacher_one');
        assert.ok(teacherCb.setCookies.some((c) => /^cm_sso_state=;/i.test(c)));

        // Malformed claims rejected: missing iat, missing jti, excessive lifetime (>600s), future iat
        const noIatTok = jwt.sign({ iss: 'campus-idp', aud: 'classmanager', exp: nowSec + 120, jti: 'j_no_iat', sub: 'uid_zw', role: 'student' }, SSO_SECRET, { algorithm: 'HS256', noTimestamp: true });
        assert.equal((await requestApi(baseUrl, '/api/student/auth/sso', { method: 'POST', body: { token: noIatTok } })).status, 401);

        const noJtiTok = jwt.sign({ iss: 'campus-idp', aud: 'classmanager', iat: nowSec, exp: nowSec + 120, sub: 'uid_zw', role: 'student' }, SSO_SECRET, { algorithm: 'HS256' });
        assert.equal((await requestApi(baseUrl, '/api/student/auth/sso', { method: 'POST', body: { token: noJtiTok } })).status, 401);

        const longLifeTok = jwt.sign({ iss: 'campus-idp', aud: 'classmanager', iat: nowSec, exp: nowSec + 900, jti: 'j_long', sub: 'uid_zw', role: 'student' }, SSO_SECRET, { algorithm: 'HS256' });
        assert.equal((await requestApi(baseUrl, '/api/student/auth/sso', { method: 'POST', body: { token: longLifeTok } })).status, 401);

        const futureIatTok = jwt.sign({ iss: 'campus-idp', aud: 'classmanager', iat: nowSec + 180, exp: nowSec + 300, jti: 'j_future', sub: 'uid_zw', role: 'student' }, SSO_SECRET, { algorithm: 'HS256' });
        assert.equal((await requestApi(baseUrl, '/api/student/auth/sso', { method: 'POST', body: { token: futureIatTok } })).status, 401);

        // Replay persisted jti ignoring future X-Test-Now clock, and student SSO blocks sandbox requests
        const fixedJti = `jti_persist_${crypto.randomBytes(6).toString('hex')}`;
        const persistTok = signSsoJwt({
            sub: 'uid_zw',
            role: 'student',
            catalogCode: '2026-0103',
            studentNo: 'S202601',
            jti: fixedJti
        }, nowSec);
        const firstConsume = await requestApi(baseUrl, '/api/student/auth/sso', {
            method: 'POST',
            body: { token: persistTok }
        });
        assert.equal(firstConsume.status, 200);

        const sbFuture = await requestApi(baseUrl, '/api/test-sessions', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { simTimeMs: Date.now() + 86400000, timeSpeed: 1 }
        });
        const sbStudentBlocked = await requestApi(baseUrl, '/api/student/auth/sso', {
            method: 'POST',
            headers: {
                'X-Test-Session': sbFuture.body.sessionId,
                'X-Test-Now': String(Date.now() + 365 * 86400 * 1000)
            },
            body: { token: persistTok }
        });
        assert.equal(sbStudentBlocked.status, 400);
        assert.equal(sbStudentBlocked.body.code, 'SSO_SANDBOX_FORBIDDEN');

        const replayFutureClock = await requestApi(baseUrl, '/api/student/auth/sso', {
            method: 'POST',
            headers: {
                'X-Test-Now': String(Date.now() + 365 * 86400 * 1000)
            },
            body: { token: persistTok }
        });
        assert.equal(replayFutureClock.status, 401);
        assert.equal(replayFutureClock.body.code, 'SSO_TOKEN_REPLAYED');

        const inspectDb = new Database(dbPath, { readonly: true });
        const replayRow = inspectDb.prepare('SELECT replay_key FROM sso_consumed_tokens WHERE replay_key = ?').get(`campus-idp:${fixedJti}`);
        inspectDb.close();
        assert.ok(replayRow, 'Consumed SSO jti must be persisted in sso_consumed_tokens');

        await requestApi(baseUrl, `/api/test-sessions/${encodeURIComponent(sbFuture.body.sessionId)}`, {
            method: 'DELETE',
            headers: { Cookie: teacherCookieHeader }
        });
    });

    await t.test('12. R4: Shared tablet React workspace resets private state & discards late student A fetches', async () => {
        const studentAppSource = fs.readFileSync(path.join(ROOT_DIR, 'public/student/app.js'), 'utf8');
        const makeDeferred = () => {
            let resolve;
            let reject;
            const promise = new Promise((res, rej) => {
                resolve = res;
                reject = rej;
            });
            return { promise, resolve, reject };
        };

        let activeStudent = null;
        let delayExamsQueue = [];
        const abortedSignals = [];

        const mockResponse = (status, data) => ({
            ok: status >= 200 && status < 300,
            status,
            text: async () => JSON.stringify(data)
        });

        const fetchMock = async (url, init = {}) => {
            if (init.signal) {
                init.signal.addEventListener('abort', () => abortedSignals.push(url));
            }
            if (url === '/api/student/classes') {
                return mockResponse(200, {
                    success: true,
                    mode: 'school',
                    schoolName: '星海实验中学',
                    ssoEnabled: false,
                    classes: [{ id: 'cls_1', title: '高一（3）班', studentCount: 2 }]
                });
            }
            if (url === '/api/student/classes/cls_1/roster') {
                return mockResponse(200, {
                    success: true,
                    students: [
                        { enrollmentId: 'enr_A', name: '学生A', hasPin: true, isOfficer: false },
                        { enrollmentId: 'enr_B', name: '学生B', hasPin: true, isOfficer: false }
                    ]
                });
            }
            if (url === '/api/student/auth/login') {
                const payload = JSON.parse(init.body || '{}');
                activeStudent = payload.enrollmentId === 'enr_B' ? 'B' : 'A';
                return mockResponse(200, { success: true, enrollmentId: payload.enrollmentId });
            }
            if (url === '/api/student/auth/logout') {
                activeStudent = null;
                return mockResponse(200, { success: true });
            }
            if (url === '/api/student/me') {
                if (!activeStudent) return mockResponse(401, { code: 'STUDENT_AUTH_REQUIRED' });
                const isA = activeStudent === 'A';
                return mockResponse(200, {
                    success: true,
                    student: {
                        enrollmentId: isA ? 'enr_A' : 'enr_B',
                        name: isA ? '学生A' : '学生B',
                        zizai: isA ? 10 : 20,
                        balance: isA ? 10 : 20,
                        penalty: 0,
                        mustChangePin: false,
                        hasPin: true
                    },
                    roles: [],
                    class: {
                        id: 'cls_1',
                        title: '高一（3）班',
                        terminalMode: 'hybrid',
                        tabletOfficerEnabled: true,
                        tabletSessionMode: 'shared_5m',
                        publicPenaltyFeed: true,
                        petEnabled: false,
                        scoreNames: { bonus: '自在值', penalty: '不自在值' }
                    },
                    session: { id: isA ? 'sess_A' : 'sess_B', sessionMode: 'shared_5m', authMethod: 'pin' },
                    standardCategories: []
                });
            }
            if (url === '/api/student/feed') {
                return mockResponse(200, { entries: [], teacherMessages: [], quoteOfToday: '加油' });
            }
            if (url === '/api/student/exams') {
                if (delayExamsQueue.length > 0) {
                    const deferred = delayExamsQueue.shift();
                    return await deferred.promise;
                }
                return mockResponse(200, {
                    success: true,
                    exams: [{ id: 'ex_A1', name: '期中考试A', record: { totalAssigned: 625 } }]
                });
            }
            if (url === '/api/student/whispers') {
                return mockResponse(200, { whispers: [{ id: 'w1', content: 'SECRET_WHISPER_A' }] });
            }
            if (url === '/api/student/treasures') return mockResponse(200, { treasures: [], balance: 10 });
            if (url === '/api/student/messages') return mockResponse(200, { messages: [] });
            if (url === '/api/student/pet') return mockResponse(200, { enabled: false, pet: null });
            return mockResponse(404, {});
        };

        const cells = [];
        const effectEntries = [];
        let cursor = 0;
        let pendingEffects = [];
        let rootFactory = null;
        let currentTree = null;
        let scheduled = false;

        const depsChanged = (prev, next) => {
            if (!prev || !next || prev.length !== next.length) return true;
            for (let i = 0; i < next.length; i += 1) {
                if (!Object.is(prev[i], next[i])) return true;
            }
            return false;
        };
        const renderCycle = () => {
            scheduled = false;
            cursor = 0;
            pendingEffects = [];
            currentTree = rootFactory();
            const effs = pendingEffects.slice();
            pendingEffects = [];
            for (const eff of effs) {
                if (typeof eff.cleanup === 'function') {
                    try { eff.cleanup(); } catch (_) {}
                }
                const cleanup = eff.fn();
                eff.cleanup = typeof cleanup === 'function' ? cleanup : null;
            }
        };
        const scheduleRender = () => {
            if (scheduled) return;
            scheduled = true;
            queueMicrotask(() => {
                if (scheduled) renderCycle();
            });
        };
        const flushUi = async () => {
            for (let i = 0; i < 16; i += 1) {
                if (scheduled) renderCycle();
                await new Promise((r) => setImmediate(r));
            }
            if (scheduled) renderCycle();
        };

        const sandbox = {
            React: {
                createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
                useState: (initial) => {
                    const i = cursor++;
                    if (!(i in cells)) cells[i] = typeof initial === 'function' ? initial() : initial;
                    const setter = (next) => {
                        const val = typeof next === 'function' ? next(cells[i]) : next;
                        if (!Object.is(cells[i], val)) {
                            cells[i] = val;
                            scheduleRender();
                        }
                    };
                    return [cells[i], setter];
                },
                useRef: (initial) => {
                    const i = cursor++;
                    if (!(i in cells)) cells[i] = { current: initial };
                    return cells[i];
                },
                useMemo: (fn, deps) => {
                    const i = cursor++;
                    if (!cells[i] || depsChanged(cells[i].deps, deps)) {
                        cells[i] = { value: fn(), deps };
                    }
                    return cells[i].value;
                },
                useCallback: (fn, deps) => {
                    const i = cursor++;
                    if (!cells[i] || depsChanged(cells[i].deps, deps)) {
                        cells[i] = { value: fn, deps };
                    }
                    return cells[i].value;
                },
                useEffect: (fn, deps) => {
                    const i = cursor++;
                    if (!effectEntries[i] || depsChanged(effectEntries[i].deps, deps)) {
                        const entry = effectEntries[i] || { cleanup: null, deps: null, fn };
                        entry.deps = deps;
                        entry.fn = fn;
                        effectEntries[i] = entry;
                        pendingEffects.push(entry);
                    }
                }
            },
            ReactDOM: {
                createRoot: () => ({
                    render: (vnode) => {
                        rootFactory = vnode.type;
                        renderCycle();
                    }
                })
            },
            document: { getElementById: () => ({}) },
            window: { location: { search: '' }, addEventListener: () => {}, removeEventListener: () => {} },
            fetch: fetchMock,
            AbortController,
            URLSearchParams,
            Date,
            Math,
            JSON,
            Promise,
            setInterval: () => 1,
            clearInterval: () => {}
        };

        const extractText = (node) => {
            if (node == null || typeof node === 'boolean') return '';
            if (typeof node === 'string' || typeof node === 'number') return String(node);
            if (Array.isArray(node)) return node.map(extractText).join(' ');
            return extractText(node.props?.children);
        };
        const findNode = (node, pred) => {
            if (!node || typeof node !== 'object') return null;
            if (Array.isArray(node)) {
                for (const item of node) {
                    const f = findNode(item, pred);
                    if (f) return f;
                }
                return null;
            }
            if (pred(node)) return node;
            return findNode(node.props?.children, pred);
        };

        vm.runInNewContext(studentAppSource, sandbox);
        await flushUi();

        const loginAs = async (name, pin) => {
            const btn = findNode(currentTree, (n) => n.type === 'button' && extractText(n).includes(name));
            assert.ok(btn, `Should find roster button for ${name}`);
            btn.props.onClick();
            await flushUi();
            const pinInput = findNode(currentTree, (n) => n.type === 'input' && n.props.type === 'password');
            pinInput.props.onChange({ target: { value: pin } });
            await flushUi();
            const form = findNode(currentTree, (n) => n.type === 'form' && typeof n.props.onSubmit === 'function');
            form.props.onSubmit({ preventDefault: () => {} });
            await flushUi();
        };

        // Login A -> open whispers & exams
        await loginAs('学生A', '1234');
        assert.equal(currentTree.props.key, 'enr_A:sess_A');
        findNode(currentTree, (n) => n.type === 'button' && extractText(n).trim() === '互动').props.onClick();
        await flushUi();
        assert.ok(extractText(currentTree).includes('SECRET_WHISPER_A'));

        // Queue a slow exam fetch for A, click 成绩, then immediately logout before it resolves
        const deferredSlowA = makeDeferred();
        delayExamsQueue.push(deferredSlowA);
        findNode(currentTree, (n) => n.type === 'button' && extractText(n).trim() === '成绩').props.onClick();
        await flushUi();

        findNode(currentTree, (n) => n.type === 'button' && extractText(n).trim() === '退出').props.onClick();
        await flushUi();
        assert.ok(abortedSignals.includes('/api/student/exams'), 'Logout must abort in-flight exam fetch');
        assert.equal(extractText(currentTree).includes('SECRET_WHISPER_A'), false);

        // Login B with deliberately delayed /api/student/exams and resolve late A response mid-flight
        const deferredB = makeDeferred();
        delayExamsQueue.push(deferredB);
        await loginAs('学生B', '1234');
        assert.equal(currentTree.props.key, 'enr_B:sess_B');
        findNode(currentTree, (n) => n.type === 'button' && extractText(n).trim() === '成绩').props.onClick();
        await flushUi();

        // Late A response arrives while B's exam tab is loading
        deferredSlowA.resolve(mockResponse(200, {
            success: true,
            exams: [{ id: 'ex_A_late', name: '学生A机密试卷', record: { totalAssigned: 999 } }]
        }));
        await flushUi();
        const textBeforeB = extractText(currentTree);
        assert.equal(textBeforeB.includes('999'), false, 'Late response from Student A must be discarded');
        assert.equal(textBeforeB.includes('学生A机密试卷'), false);
        assert.equal(textBeforeB.includes('SECRET_WHISPER_A'), false);

        // Now B's exam response resolves
        deferredB.resolve(mockResponse(200, {
            success: true,
            exams: [{ id: 'ex_B1', name: '期末B卷', record: { totalAssigned: 540 } }]
        }));
        await flushUi();
        const textAfterB = extractText(currentTree);
        assert.ok(textAfterB.includes('540'));
        assert.ok(textAfterB.includes('期末B卷'));
        assert.equal(textAfterB.includes('999'), false);
    });

    await t.test('13. R5/R6: Prefix data firewall on /api/data & subpaths + kiosk pair cookie clearing', async () => {
        for (const reqInfo of [
            { method: 'GET', path: '/api/kiosk/exams/a/b', headers: {} },
            { method: 'POST', path: '/api/kiosk/exams/a/b', headers: {} },
            { method: 'GET', path: '/api/teacher/whispers', headers: { Cookie: `${teacherCookieHeader}; ${kioskCookieHeader}` } },
            { method: 'GET', path: '/api/data', headers: { Cookie: kioskCookieHeader } },
            { method: 'POST', path: '/api/data', headers: { Cookie: kioskCookieHeader } },
            { method: 'GET', path: '/api/data', headers: { Cookie: `${teacherCookieHeader}; ${kioskCookieHeader}` } },
            { method: 'POST', path: '/api/data', headers: { Cookie: `${teacherCookieHeader}; ${kioskCookieHeader}` } }
        ]) {
            const resp = await requestApi(baseUrl, reqInfo.path, { method: reqInfo.method, headers: reqInfo.headers });
            assert.equal(resp.status, 403, `${reqInfo.method} ${reqInfo.path} must return 403 KIOSK_PRIVACY_BLOCKED`);
            assert.equal(resp.body.code, 'KIOSK_PRIVACY_BLOCKED');
        }

        const codeRes = await requestApi(baseUrl, '/api/teacher/kiosk/pairing-code', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { deviceName: 'Cookie清理校验一体机' }
        });
        assert.equal(codeRes.status, 200);
        const pairRes = await requestApi(baseUrl, '/api/kiosk/pair', {
            method: 'POST',
            headers: { Cookie: `${teacherCookieHeader}; cm_student_token=stale_token` },
            body: { code: codeRes.body.code }
        });
        assert.equal(pairRes.status, 200);
        assert.ok(pairRes.cookies.cm_kiosk_token);
        assert.ok(pairRes.setCookies.some((c) => /^cm_access_token=;/i.test(c)));
        assert.ok(pairRes.setCookies.some((c) => /^cm_student_token=;/i.test(c)));

        // Cleanly revoke temporary test device
        await requestApi(baseUrl, `/api/teacher/kiosk/devices/${encodeURIComponent(pairRes.body.deviceId)}`, {
            method: 'DELETE',
            headers: { Cookie: teacherCookieHeader }
        });
    });

    await t.test('14. R7: Cross-endpoint PIN lockout ignores X-Forwarded-For & enforces mustChangePin', async () => {
        const cxId = enrollmentsByName['陈新'];
        const setCx = await requestApi(baseUrl, `/api/teacher/students/${encodeURIComponent(cxId)}/pin`, {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { pin: '1234', mustChangePin: true }
        });
        assert.equal(setCx.status, 200);

        // 3 failures on student login with rotating spoofed X-Forwarded-For
        for (let i = 0; i < 3; i += 1) {
            const failLogin = await requestApi(baseUrl, '/api/student/auth/login', {
                method: 'POST',
                headers: { 'X-Forwarded-For': `10.0.0.${i + 10}` },
                body: { classId, enrollmentId: cxId, pin: '9999' }
            });
            assert.equal(failLogin.status, 401);
        }

        // 4th & 5th failures via kiosk self_service unlock hit shared acct: lock on 5th attempt
        const kioskFail4 = await requestApi(baseUrl, '/api/kiosk/actor/unlock', {
            method: 'POST',
            headers: { Cookie: kioskCookieHeader, 'X-Forwarded-For': '10.0.1.99' },
            body: { enrollmentId: cxId, pin: '8888', scope: 'self_service' }
        });
        assert.equal(kioskFail4.status, 401);

        const kioskLock5 = await requestApi(baseUrl, '/api/kiosk/actor/unlock', {
            method: 'POST',
            headers: { Cookie: kioskCookieHeader, 'X-Forwarded-For': '10.0.2.99' },
            body: { enrollmentId: cxId, pin: '7777', scope: 'self_service' }
        });
        assert.equal(kioskLock5.status, 429);
        assert.equal(kioskLock5.body.code, 'PIN_LOCKED');

        // Teacher PIN reset clears account lockout
        const resetCx = await requestApi(baseUrl, `/api/teacher/students/${encodeURIComponent(cxId)}/pin`, {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { pin: '1234', mustChangePin: true }
        });
        assert.equal(resetCx.status, 200);

        // Login with initial PIN (mustChangePin=true) -> restricted routes return 403 PIN_CHANGE_REQUIRED
        const cxLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: cxId, pin: '1234' }
        });
        assert.equal(cxLogin.status, 200);
        const cxCookie = toCookieHeader({ cm_student_token: cxLogin.cookies.cm_student_token });

        for (const gated of [
            { method: 'GET', path: '/api/student/exams' },
            { method: 'GET', path: '/api/student/whispers' },
            { method: 'POST', path: '/api/student/treasures/redeem', body: { itemId: 't_hw_free' } }
        ]) {
            const gRes = await requestApi(baseUrl, gated.path, {
                method: gated.method,
                headers: { Cookie: cxCookie },
                body: gated.body
            });
            assert.equal(gRes.status, 403);
            assert.equal(gRes.body.code, 'PIN_CHANGE_REQUIRED');
        }

        // Kiosk unlock must also reject initial PIN with 403 PIN_CHANGE_REQUIRED
        const kioskNeedChange = await requestApi(baseUrl, '/api/kiosk/actor/unlock', {
            method: 'POST',
            headers: { Cookie: kioskCookieHeader },
            body: { enrollmentId: cxId, pin: '1234', scope: 'self_service' }
        });
        assert.equal(kioskNeedChange.status, 403);
        assert.equal(kioskNeedChange.body.code, 'PIN_CHANGE_REQUIRED');

        // Rotate PIN directly on kiosk -> invalidates old tablet session and allows kiosk unlock
        const kioskRotate = await requestApi(baseUrl, '/api/kiosk/actor/change-pin', {
            method: 'POST',
            headers: { Cookie: kioskCookieHeader },
            body: { enrollmentId: cxId, currentPin: '1234', newPin: '4321' }
        });
        assert.equal(kioskRotate.status, 200);
        assert.equal(kioskRotate.body.mustChangePin, false);

        const oldTabletMe = await requestApi(baseUrl, '/api/student/me', { headers: { Cookie: cxCookie } });
        assert.equal(oldTabletMe.status, 401);

        const kioskAfterRotate = await requestApi(baseUrl, '/api/kiosk/actor/unlock', {
            method: 'POST',
            headers: { Cookie: kioskCookieHeader },
            body: { enrollmentId: cxId, pin: '4321', scope: 'self_service' }
        });
        assert.equal(kioskAfterRotate.status, 200);
        await requestApi(baseUrl, '/api/kiosk/actor/lock', {
            method: 'POST',
            headers: { Cookie: kioskCookieHeader, 'X-Kiosk-Actor-Token': kioskAfterRotate.body.actorToken }
        });
    });

    await t.test('15. R8: Multi-target distinct string historyId & revert blocks treasure/pet entries', async () => {
        const regRoleRes = await requestApi(baseUrl, '/api/teacher/roles', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: {
                name: '回归值日生',
                approvalRequired: false,
                capabilities: {
                    canAdjustPoints: true,
                    canRecordAttendance: true,
                    allowSelfAdjust: false,
                    allowedCategories: ['纪律', '卫生', '学业', '出勤', '班务'],
                    allowedScenes: ['班级', '宿舍'],
                    minDelta: -5,
                    maxDelta: 5,
                    dailyLimit: 50
                },
                memberEnrollmentIds: [enrollmentsByName['张伟']]
            }
        });
        assert.equal(regRoleRes.status, 200);
        regressRoleId = regRoleRes.body.role.id;

        const zwLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: enrollmentsByName['张伟'], pin: '5678' }
        });
        const zwCookie = toCookieHeader({ cm_student_token: zwLogin.cookies.cm_student_token });

        const batch3 = await requestApi(baseUrl, '/api/student/officer/points/adjust', {
            method: 'POST',
            headers: { Cookie: zwCookie },
            body: {
                roleId: regressRoleId,
                targetEnrollmentIds: [enrollmentsByName['李敏'], enrollmentsByName['王芳'], enrollmentsByName['陈新']],
                delta: 1,
                category: '班务',
                scene: '班级',
                reason: '三人集体表扬R8'
            }
        });
        assert.equal(batch3.status, 200);
        assert.equal(batch3.body.entries.length, 3);

        const dataAfter3 = await requestApi(baseUrl, '/api/data', { headers: { Cookie: teacherCookieHeader } });
        const matchedHist = dataAfter3.body.history.filter((h) => h.reason === '三人集体表扬R8');
        assert.equal(matchedHist.length, 3);
        const histIds = matchedHist.map((h) => h.id);
        assert.equal(new Set(histIds).size, 3);
        histIds.forEach((id) => assert.equal(typeof id, 'string'));

        // Student 李敏 redeems a treasure & feeds pet -> teacher revert must block both with 400 LEDGER_NOT_REVERTIBLE
        const lmLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: enrollmentsByName['李敏'], pin: '2468' }
        });
        const lmCookie = toCookieHeader({ cm_student_token: lmLogin.cookies.cm_student_token });

        const lmRedeem = await requestApi(baseUrl, '/api/student/treasures/redeem', {
            method: 'POST',
            headers: { Cookie: lmCookie },
            body: { itemId: 't_hw_free' }
        });
        assert.equal(lmRedeem.status, 200);

        const lmHatch = await requestApi(baseUrl, '/api/student/pet/care', {
            method: 'POST',
            headers: { Cookie: lmCookie },
            body: { action: 'hatch' }
        });
        assert.equal(lmHatch.status, 200);

        const lmFeed = await requestApi(baseUrl, '/api/student/pet/care', {
            method: 'POST',
            headers: { Cookie: lmCookie },
            body: { action: 'buy', itemId: 'daily_feed' }
        });
        assert.equal(lmFeed.status, 200);

        const inspectDb = new Database(dbPath, { readonly: true });
        const redeemRow = inspectDb.prepare("SELECT id FROM point_ledger WHERE class_id = ? AND source_plugin_id = 'official.treasure' ORDER BY rowid DESC LIMIT 1").get(classId);
        const petRow = inspectDb.prepare("SELECT id FROM point_ledger WHERE class_id = ? AND source_plugin_id = 'official.pet' ORDER BY rowid DESC LIMIT 1").get(classId);
        inspectDb.close();
        assert.ok(redeemRow && petRow);

        for (const nonCoreId of [redeemRow.id, petRow.id]) {
            const revRes = await requestApi(baseUrl, '/api/teacher/ledger/revert', {
                method: 'POST',
                headers: { Cookie: teacherCookieHeader },
                body: { ledgerIds: [nonCoreId] }
            });
            assert.equal(revRes.status, 400);
            assert.equal(revRes.body.code, 'LEDGER_NOT_REVERTIBLE');
        }
    });

    await t.test('16. R9: Officer attendance roll call blocks overwrite conflicts & duplicate late penalties', async () => {
        // Choose a weekday morning late time (Wednesday 07:10 local time within [06:00..07:20], lateTime 07:00)
        const d = new Date();
        while (d.getDay() !== 3) d.setDate(d.getDate() + 1);
        d.setHours(7, 10, 0, 0);
        const wedLateMs = d.getTime();
        const pad = (n) => String(n).padStart(2, '0');
        const dateKey = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

        const sbAtt = await requestApi(baseUrl, '/api/test-sessions', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { simTimeMs: wedLateMs, timeSpeed: 1 }
        });
        assert.equal(sbAtt.status, 200);
        const sbAttId = sbAtt.body.sessionId;

        const zwLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            headers: { 'X-Test-Session': sbAttId, 'X-Test-Now': String(wedLateMs) },
            body: { classId, enrollmentId: enrollmentsByName['张伟'], pin: '5678' }
        });
        const sbAttStuCookieName = getStudentCookieNameForSession(sbAttId);
        assert.equal(zwLogin.cookies.cm_student_token, undefined);
        assert.ok(zwLogin.cookies[sbAttStuCookieName]);
        const zwCookie = toCookieHeader({ [sbAttStuCookieName]: zwLogin.cookies[sbAttStuCookieName] });

        const firstLate = await requestApi(baseUrl, '/api/student/officer/attendance/record', {
            method: 'POST',
            headers: { Cookie: zwCookie, 'X-Test-Session': sbAttId, 'X-Test-Now': String(wedLateMs) },
            body: { sessionId: 'morning', items: [{ enrollmentId: enrollmentsByName['王芳'], status: 'late' }] }
        });
        assert.equal(firstLate.status, 200);
        assert.equal(firstLate.body.recordedCount, 1);

        const data1 = await requestApi(baseUrl, '/api/data', {
            headers: { Cookie: teacherCookieHeader, 'X-Test-Session': sbAttId, 'X-Test-Now': String(wedLateMs) }
        });
        const wfPenalty1 = data1.body.students.find((s) => s.name === '王芳').penalty;
        assert.ok(data1.body.history.some((h) => h.studentName === '王芳' && h.reason === `考勤迟到: ${dateKey} 早读`));

        // Re-submitting identical status is idempotent with no duplicate penalty
        const repeatLate = await requestApi(baseUrl, '/api/student/officer/attendance/record', {
            method: 'POST',
            headers: { Cookie: zwCookie, 'X-Test-Session': sbAttId, 'X-Test-Now': String(wedLateMs) },
            body: { sessionId: 'morning', items: [{ enrollmentId: enrollmentsByName['王芳'], status: 'late' }] }
        });
        assert.equal(repeatLate.status, 200);
        assert.equal(repeatLate.body.recordedCount, 0);
        assert.equal(repeatLate.body.unchangedCount, 1);

        const data2 = await requestApi(baseUrl, '/api/data', {
            headers: { Cookie: teacherCookieHeader, 'X-Test-Session': sbAttId, 'X-Test-Now': String(wedLateMs) }
        });
        assert.equal(data2.body.students.find((s) => s.name === '王芳').penalty, wfPenalty1);

        // Attempting to overwrite late -> ok fails with 409 ATTENDANCE_ALREADY_RECORDED
        const conflictAtt = await requestApi(baseUrl, '/api/student/officer/attendance/record', {
            method: 'POST',
            headers: { Cookie: zwCookie, 'X-Test-Session': sbAttId, 'X-Test-Now': String(wedLateMs) },
            body: { sessionId: 'morning', items: [{ enrollmentId: enrollmentsByName['王芳'], status: 'ok' }] }
        });
        assert.equal(conflictAtt.status, 409);
        assert.equal(conflictAtt.body.code, 'ATTENDANCE_ALREADY_RECORDED');

        await requestApi(baseUrl, `/api/test-sessions/${encodeURIComponent(sbAttId)}`, {
            method: 'DELETE',
            headers: { Cookie: teacherCookieHeader }
        });
    });

    await t.test('17. R10: Sandbox SSE stream isolation & disconnect on sandbox delete', async () => {
        const openSse = async (pathStr, cookieStr) => {
            const abort = new AbortController();
            const res = await fetch(`${baseUrl}${pathStr}`, {
                headers: { Cookie: cookieStr },
                signal: abort.signal
            });
            assert.equal(res.status, 200);
            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            const events = [];
            let buf = '';
            let closed = false;
            const closedPromise = (async () => {
                try {
                    while (true) {
                        const { value, done } = await reader.read();
                        if (done) break;
                        buf += decoder.decode(value, { stream: true });
                        let idx = buf.indexOf('\n\n');
                        while (idx >= 0) {
                            const raw = buf.slice(0, idx);
                            buf = buf.slice(idx + 2);
                            const lines = raw.split('\n').filter((l) => l && !l.startsWith(':'));
                            let ev = 'message';
                            let dataStr = '';
                            for (const line of lines) {
                                if (line.startsWith('event:')) ev = line.slice(6).trim();
                                else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
                            }
                            if (dataStr) {
                                try { events.push({ event: ev, data: JSON.parse(dataStr) }); } catch (_) {}
                            }
                            idx = buf.indexOf('\n\n');
                        }
                    }
                } catch (_) {}
                closed = true;
            })();
            const waitEvent = async (pred, ms = 3000) => {
                const start = Date.now();
                while (Date.now() - start < ms) {
                    const hit = events.find(pred);
                    if (hit) return hit;
                    await sleep(30);
                }
                throw new Error(`Missing SSE event. Got: ${JSON.stringify(events)}`);
            };
            const waitClosed = async (ms = 3000) => {
                await Promise.race([closedPromise, sleep(ms)]);
                return closed;
            };
            await waitEvent((e) => e.event === 'connected');
            return { events, abort: () => abort.abort(), isClosed: () => closed, waitEvent, waitClosed };
        };

        const sbSse = await requestApi(baseUrl, '/api/test-sessions', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { simTimeMs: Date.now(), timeSpeed: 1 }
        });
        assert.equal(sbSse.status, 200);
        const sbId = sbSse.body.sessionId;

        const sbCode = await requestApi(baseUrl, '/api/teacher/kiosk/pairing-code', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader, 'X-Test-Session': sbId },
            body: { deviceName: '沙盒SSE一体机' }
        });
        const sbPair = await requestApi(baseUrl, '/api/kiosk/pair', {
            method: 'POST',
            headers: { 'X-Test-Session': sbId },
            body: { code: sbCode.body.code }
        });
        assert.equal(sbPair.status, 200);
        const sbSseCookieName = getKioskCookieNameForSession(sbId);
        assert.equal(sbPair.cookies.cm_kiosk_token, undefined);
        assert.ok(sbPair.cookies[sbSseCookieName]);
        const sbKioskCookie = toCookieHeader({ [sbSseCookieName]: sbPair.cookies[sbSseCookieName] });

        const formalSse = await openSse('/api/kiosk/events', kioskCookieHeader);
        const sandboxSse = await openSse(`/api/kiosk/events?testSession=${encodeURIComponent(sbId)}`, sbKioskCookie);

        const zwLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: enrollmentsByName['张伟'], pin: '5678' }
        });
        const zwCookie = toCookieHeader({ cm_student_token: zwLogin.cookies.cm_student_token });

        const formalAdj = await requestApi(baseUrl, '/api/student/officer/points/adjust', {
            method: 'POST',
            headers: { Cookie: zwCookie },
            body: {
                roleId: regressRoleId,
                targetEnrollmentIds: [enrollmentsByName['王芳']],
                delta: 1,
                category: '学业',
                scene: '班级',
                reason: '仅正式SSE可见动态'
            }
        });
        assert.equal(formalAdj.status, 200);
        await formalSse.waitEvent((e) => e.event === 'honor_popup' && String(e.data?.subtitle || '').includes('仅正式SSE可见动态'));
        await sleep(120);
        assert.equal(sandboxSse.events.some((e) => String(e.data?.subtitle || '').includes('仅正式SSE可见动态')), false);

        // Deleting sandbox closes sandbox SSE immediately without dropping formal SSE
        const delSb = await requestApi(baseUrl, `/api/test-sessions/${encodeURIComponent(sbId)}`, {
            method: 'DELETE',
            headers: { Cookie: teacherCookieHeader }
        });
        assert.equal(delSb.status, 200);
        assert.equal(await sandboxSse.waitClosed(3000), true);
        assert.equal(formalSse.isClosed(), false);

        formalSse.abort();
        sandboxSse.abort();
    });

    await t.test('18. R11: Campus studentNo preserves enrollmentId & pin_hash when legacy student.id changes', async () => {
        const inspectBefore = new Database(dbPath, { readonly: true });
        const beforeRow = inspectBefore.prepare(`
            SELECT ce.id AS enrollment_id, ce.student_account_id, ce.pin_hash
            FROM class_enrollments ce
            INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
            WHERE ce.class_id = ? AND sa.student_no = 'S202699'
        `).get(classId);
        const beforeCount = inspectBefore.prepare("SELECT COUNT(*) AS c FROM class_enrollments WHERE class_id = ? AND status = 'active'").get(classId).c;
        inspectBefore.close();
        assert.ok(beforeRow && beforeRow.pin_hash);

        const curData = await requestApi(baseUrl, '/api/data', { headers: { Cookie: teacherCookieHeader } });
        assert.equal(curData.status, 200);
        const updatedStudents = curData.body.students.map((s) => (
            s.studentNo === 'S202699' ? { ...s, id: 'stu_reimported_cx_999', name: '陈新' } : s
        ));

        const saveMerge = await requestApi(baseUrl, '/api/data', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader, 'X-Maintenance-Token': maintToken },
            body: {
                students: updatedStudents,
                __meta: {
                    updatedAt: Date.now(),
                    baseUpdatedAt: curData.body.__meta.updatedAt
                }
            }
        });
        assert.equal(saveMerge.status, 200);
        baseMetaUpdatedAt = Number(saveMerge.body.updatedAt);

        const inspectAfter = new Database(dbPath, { readonly: true });
        const afterRow = inspectAfter.prepare(`
            SELECT ce.id AS enrollment_id, ce.student_account_id, ce.pin_hash
            FROM class_enrollments ce
            INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
            WHERE ce.class_id = ? AND sa.student_no = 'S202699'
        `).get(classId);
        const afterCount = inspectAfter.prepare("SELECT COUNT(*) AS c FROM class_enrollments WHERE class_id = ? AND status = 'active'").get(classId).c;
        inspectAfter.close();

        assert.equal(afterRow.enrollment_id, beforeRow.enrollment_id);
        assert.equal(afterRow.pin_hash, beforeRow.pin_hash);
        assert.equal(afterCount, beforeCount);
    });

    await t.test('19. R12: Strict terminalMode matrix (kiosk_only vs tablet_first)', async () => {
        const zwLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: enrollmentsByName['张伟'], pin: '5678' }
        });
        const zwCookie = toCookieHeader({ cm_student_token: zwLogin.cookies.cm_student_token });

        // kiosk_only disables student tablet officer workbench & all /api/student/officer/* routes
        await requestApi(baseUrl, '/api/teacher/terminal-settings', {
            method: 'PUT',
            headers: { Cookie: teacherCookieHeader },
            body: { terminalMode: 'kiosk_only' }
        });

        const zwMeKioskOnly = await requestApi(baseUrl, '/api/student/me', { headers: { Cookie: zwCookie } });
        assert.equal(zwMeKioskOnly.status, 200);
        assert.equal(zwMeKioskOnly.body.class.tabletOfficerEnabled, false);

        const tabletOffAdj = await requestApi(baseUrl, '/api/student/officer/points/adjust', {
            method: 'POST',
            headers: { Cookie: zwCookie },
            body: {
                roleId: regressRoleId,
                targetEnrollmentIds: [enrollmentsByName['王芳']],
                delta: 1,
                category: '纪律',
                scene: '班级',
                reason: 'kiosk_only拦截'
            }
        });
        assert.equal(tabletOffAdj.status, 403);
        assert.equal(tabletOffAdj.body.code, 'TABLET_OFFICER_DISABLED');

        const tabletOffLogs = await requestApi(baseUrl, '/api/student/officer/my-logs', { headers: { Cookie: zwCookie } });
        assert.equal(tabletOffLogs.status, 403);
        assert.equal(tabletOffLogs.body.code, 'TABLET_OFFICER_DISABLED');

        const tabletOffAtt = await requestApi(baseUrl, '/api/student/officer/attendance/record', {
            method: 'POST',
            headers: { Cookie: zwCookie },
            body: { sessionId: 'morning', items: [{ enrollmentId: enrollmentsByName['王芳'], status: 'ok' }] }
        });
        assert.equal(tabletOffAtt.status, 403);
        assert.equal(tabletOffAtt.body.code, 'TABLET_OFFICER_DISABLED');

        // tablet_first forces kiosk self-service off even if allowKioskSelfService=true
        await requestApi(baseUrl, '/api/teacher/terminal-settings', {
            method: 'PUT',
            headers: { Cookie: teacherCookieHeader },
            body: { terminalMode: 'tablet_first', allowKioskSelfService: true }
        });

        const kioskTfState = await requestApi(baseUrl, '/api/kiosk/state', { headers: { Cookie: kioskCookieHeader } });
        assert.equal(kioskTfState.status, 200);
        assert.equal(kioskTfState.body.class.kioskOfficerEnabled, false);
        assert.equal(kioskTfState.body.class.allowKioskSelfService, false);

        const tfSelfUnlock = await requestApi(baseUrl, '/api/kiosk/actor/unlock', {
            method: 'POST',
            headers: { Cookie: kioskCookieHeader },
            body: { enrollmentId: enrollmentsByName['王芳'], pin: '1234', scope: 'self_service' }
        });
        assert.equal(tfSelfUnlock.status, 403);
        assert.equal(tfSelfUnlock.body.code, 'KIOSK_SELF_SERVICE_DISABLED');

        // Restore hybrid mode
        await requestApi(baseUrl, '/api/teacher/terminal-settings', {
            method: 'PUT',
            headers: { Cookie: teacherCookieHeader },
            body: { terminalMode: 'hybrid', allowKioskSelfService: true }
        });
    });

    await t.test('20. R13: Reverted penalty & undo entry remain hidden when publicPenaltyFeed=false', async () => {
        const zwLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: enrollmentsByName['张伟'], pin: '5678' }
        });
        const zwCookie = toCookieHeader({ cm_student_token: zwLogin.cookies.cm_student_token });
        const lmLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: enrollmentsByName['李敏'], pin: '2468' }
        });
        const lmCookie = toCookieHeader({ cm_student_token: lmLogin.cookies.cm_student_token });
        const wfLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: enrollmentsByName['王芳'], pin: '1234' }
        });
        const wfCookie = toCookieHeader({ cm_student_token: wfLogin.cookies.cm_student_token });

        const penRes = await requestApi(baseUrl, '/api/student/officer/points/adjust', {
            method: 'POST',
            headers: { Cookie: zwCookie },
            body: {
                roleId: regressRoleId,
                targetEnrollmentIds: [enrollmentsByName['王芳']],
                delta: -2,
                category: '卫生',
                scene: '宿舍',
                reason: '桌面凌乱扣分R13'
            }
        });
        assert.equal(penRes.status, 200);
        const penId = penRes.body.entries[0].id;

        const revRes = await requestApi(baseUrl, '/api/teacher/ledger/revert', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { ledgerIds: [penId] }
        });
        assert.equal(revRes.status, 200);

        await requestApi(baseUrl, '/api/teacher/terminal-settings', {
            method: 'PUT',
            headers: { Cookie: teacherCookieHeader },
            body: { publicPenaltyFeed: false }
        });

        const kioskFeed = await requestApi(baseUrl, '/api/kiosk/state', { headers: { Cookie: kioskCookieHeader } });
        assert.equal(kioskFeed.body.feed.some((e) => String(e.reason || '').includes('桌面凌乱扣分R13')), false);

        const lmFeed = await requestApi(baseUrl, '/api/student/feed', { headers: { Cookie: lmCookie } });
        assert.equal(lmFeed.body.entries.some((e) => String(e.reason || '').includes('桌面凌乱扣分R13')), false);

        const wfOwn = await requestApi(baseUrl, '/api/student/me/ledger', { headers: { Cookie: wfCookie } });
        assert.equal(wfOwn.body.entries.some((e) => e.reason === '桌面凌乱扣分R13'), true);
        assert.equal(wfOwn.body.entries.some((e) => e.reason === '撤销扣分: 桌面凌乱扣分R13'), true);

        await requestApi(baseUrl, '/api/teacher/terminal-settings', {
            method: 'PUT',
            headers: { Cookie: teacherCookieHeader },
            body: { publicPenaltyFeed: true }
        });
    });

    await t.test('21. R14: Pet live growth parity between /api/student/pet and public/pet/state.js buildComputedPet', async () => {
        const fixedNowMs = Date.now();
        const sbPet = await requestApi(baseUrl, '/api/test-sessions', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { simTimeMs: fixedNowMs, timeSpeed: 1 }
        });
        assert.equal(sbPet.status, 200);
        const sbId = sbPet.body.sessionId;
        const sbPetStuCookieName = getStudentCookieNameForSession(sbId);

        const zwLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            headers: { 'X-Test-Session': sbId, 'X-Test-Now': String(fixedNowMs) },
            body: { classId, enrollmentId: enrollmentsByName['张伟'], pin: '5678' }
        });
        assert.equal(zwLogin.cookies.cm_student_token, undefined);
        assert.ok(zwLogin.cookies[sbPetStuCookieName]);
        const zwCookie = toCookieHeader({ [sbPetStuCookieName]: zwLogin.cookies[sbPetStuCookieName] });
        const lmLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            headers: { 'X-Test-Session': sbId, 'X-Test-Now': String(fixedNowMs) },
            body: { classId, enrollmentId: enrollmentsByName['李敏'], pin: '2468' }
        });
        assert.equal(lmLogin.cookies.cm_student_token, undefined);
        assert.ok(lmLogin.cookies[sbPetStuCookieName]);
        const lmCookie = toCookieHeader({ [sbPetStuCookieName]: lmLogin.cookies[sbPetStuCookieName] });

        // Give 李敏 extra bonus points to elevate exp/level, then read /api/student/pet
        const bonusRes = await requestApi(baseUrl, '/api/student/officer/points/adjust', {
            method: 'POST',
            headers: { Cookie: zwCookie, 'X-Test-Session': sbId, 'X-Test-Now': String(fixedNowMs) },
            body: {
                roleId: regressRoleId,
                targetEnrollmentIds: [enrollmentsByName['李敏']],
                delta: 5,
                category: '学业',
                scene: '班级',
                reason: '宠物成长加分验证'
            }
        });
        assert.equal(bonusRes.status, 200);

        const petApi = await requestApi(baseUrl, '/api/student/pet', {
            headers: { Cookie: lmCookie, 'X-Test-Session': sbId, 'X-Test-Now': String(fixedNowMs) }
        });
        assert.equal(petApi.status, 200);
        assert.equal(petApi.body.enabled, true);

        const v1Data = await requestApi(baseUrl, '/api/data', {
            headers: { Cookie: teacherCookieHeader, 'X-Test-Session': sbId, 'X-Test-Now': String(fixedNowMs) }
        });
        const v1Att = await requestApi(baseUrl, '/api/attendance', {
            headers: { Cookie: teacherCookieHeader, 'X-Test-Session': sbId, 'X-Test-Now': String(fixedNowMs) }
        });
        const lmStudent = v1Data.body.students.find((s) => s.name === '李敏');
        const rawPet = v1Data.body.pets?.pets?.[lmStudent.id];
        assert.ok(rawPet);

        const expectedPet = buildComputedPet({
            pet: rawPet,
            history: v1Data.body.history,
            attendanceRecords: v1Att.body.records || v1Att.body.attendanceRecords || {},
            student: lmStudent
        });
        assert.equal(petApi.body.pet.exp, expectedPet.exp);
        assert.equal(petApi.body.pet.level, expectedPet.level);
        assert.equal(petApi.body.pet.stage, expectedPet.stage);
        assert.equal(petApi.body.pet.happiness, expectedPet.happiness);
        assert.equal(petApi.body.pet.health, expectedPet.health);
        assert.equal(petApi.body.pet.energy, expectedPet.energy);

        await requestApi(baseUrl, `/api/test-sessions/${encodeURIComponent(sbId)}`, {
            method: 'DELETE',
            headers: { Cookie: teacherCookieHeader }
        });
    });

    await t.test('22. R2-1: Per-student activation PIN, ban fixed PIN, same-PIN rejection & tablet session rotation', async () => {
        const cxId = enrollmentsByName['陈新'];

        const rejectFixedMode = await requestApi(baseUrl, '/api/teacher/students/pins/batch', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { mode: 'fixed', pin: '1234', onlyUnset: false }
        });
        assert.equal(rejectFixedMode.status, 400);
        assert.equal(rejectFixedMode.body.code, 'SHARED_INITIAL_PIN_FORBIDDEN');

        const rejectFixedPinParam = await requestApi(baseUrl, '/api/teacher/students/pins/batch', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { pin: '654321' }
        });
        assert.equal(rejectFixedPinParam.status, 400);
        assert.equal(rejectFixedPinParam.body.code, 'SHARED_INITIAL_PIN_FORBIDDEN');

        const randSingle = await requestApi(baseUrl, `/api/teacher/students/${encodeURIComponent(cxId)}/pin`, {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { random: true, mustChangePin: true }
        });
        assert.equal(randSingle.status, 200);
        assert.match(String(randSingle.body.pin || ''), /^\d{6}$/);
        const initPin = randSingle.body.pin;

        const cxLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: cxId, pin: initPin }
        });
        assert.equal(cxLogin.status, 200);
        assert.equal(cxLogin.body.mustChangePin, true);
        const cxInitCookie = toCookieHeader({ cm_student_token: cxLogin.cookies.cm_student_token });

        const tabletSamePin = await requestApi(baseUrl, '/api/student/auth/change-pin', {
            method: 'POST',
            headers: { Cookie: cxInitCookie },
            body: { currentPin: initPin, newPin: initPin }
        });
        assert.equal(tabletSamePin.status, 400);
        assert.equal(tabletSamePin.body.code, 'PIN_SAME_AS_CURRENT');

        const kioskSamePin = await requestApi(baseUrl, '/api/kiosk/actor/change-pin', {
            method: 'POST',
            headers: { Cookie: kioskCookieHeader },
            body: { enrollmentId: cxId, currentPin: initPin, newPin: initPin }
        });
        assert.equal(kioskSamePin.status, 400);
        assert.equal(kioskSamePin.body.code, 'PIN_SAME_AS_CURRENT');

        const tabletRotate = await requestApi(baseUrl, '/api/student/auth/change-pin', {
            method: 'POST',
            headers: { Cookie: cxInitCookie },
            body: { currentPin: initPin, newPin: '7482' }
        });
        assert.equal(tabletRotate.status, 200);
        assert.equal(tabletRotate.body.mustChangePin, false);
        assert.equal(tabletRotate.body.sessionRotated, true);
        assert.ok(tabletRotate.cookies.cm_student_token);
        assert.notEqual(tabletRotate.cookies.cm_student_token, cxLogin.cookies.cm_student_token);
        const cxRotatedCookie = toCookieHeader({ cm_student_token: tabletRotate.cookies.cm_student_token });

        const oldMe = await requestApi(baseUrl, '/api/student/me', { headers: { Cookie: cxInitCookie } });
        assert.equal(oldMe.status, 401);
        assert.equal(oldMe.body.code, 'STUDENT_SESSION_EXPIRED');

        const newMe = await requestApi(baseUrl, '/api/student/me', { headers: { Cookie: cxRotatedCookie } });
        assert.equal(newMe.status, 200);
        assert.equal(newMe.body.student.mustChangePin, false);

        const staleInitLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: cxId, pin: initPin }
        });
        assert.equal(staleInitLogin.status, 401);
        assert.equal(staleInitLogin.body.code, 'INVALID_PIN');
    });

    await t.test('23. R2-2: Full sandbox isolation (devices, sessions, real-clock limiters & student SSO)', async () => {
        const cxId = enrollmentsByName['陈新'];
        const zwId = enrollmentsByName['张伟'];

        const cxFormalLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: cxId, pin: '7482' }
        });
        assert.equal(cxFormalLogin.status, 200);
        const cxFormalCookie = toCookieHeader({ cm_student_token: cxFormalLogin.cookies.cm_student_token });

        const formalCodeRes = await requestApi(baseUrl, '/api/teacher/kiosk/pairing-code', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { deviceName: '正式待校验一体机' }
        });
        assert.equal(formalCodeRes.status, 200);

        const sbRes = await requestApi(baseUrl, '/api/test-sessions', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { simTimeMs: Date.now(), timeSpeed: 1 }
        });
        assert.equal(sbRes.status, 200);
        const sbId = sbRes.body.sessionId;

        // Formal kiosk, formal student cookie, and formal pairing code are isolated out of sandbox
        const formalKioskInSb = await requestApi(baseUrl, '/api/kiosk/state', {
            headers: { Cookie: kioskCookieHeader, 'X-Test-Session': sbId }
        });
        assert.equal(formalKioskInSb.status, 401);
        assert.equal(formalKioskInSb.body.code, 'KIOSK_UNPAIRED');

        const sbStuCookieName = getStudentCookieNameForSession(sbId);
        const formalStuInSb = await requestApi(baseUrl, '/api/student/me', {
            headers: { Cookie: cxFormalCookie, 'X-Test-Session': sbId }
        });
        assert.equal(formalStuInSb.status, 401);
        assert.equal(formalStuInSb.body.code, 'STUDENT_AUTH_REQUIRED');

        const forgedSbStuInSb = await requestApi(baseUrl, '/api/student/me', {
            headers: {
                Cookie: toCookieHeader({ [sbStuCookieName]: cxFormalLogin.cookies.cm_student_token }),
                'X-Test-Session': sbId
            }
        });
        assert.equal(forgedSbStuInSb.status, 401);
        assert.equal(forgedSbStuInSb.body.code, 'STUDENT_SESSION_EXPIRED');

        const formalPairInSb = await requestApi(baseUrl, '/api/kiosk/pair', {
            method: 'POST',
            headers: { 'X-Test-Session': sbId },
            body: { code: formalCodeRes.body.code }
        });
        assert.equal(formalPairInSb.status, 400);
        assert.equal(formalPairInSb.body.code, 'PAIRING_CODE_INVALID');

        // Lock 陈新 on formal endpoint (5 wrong PINs)
        for (let i = 0; i < 4; i += 1) {
            const fTry = await requestApi(baseUrl, '/api/student/auth/login', {
                method: 'POST',
                body: { classId, enrollmentId: cxId, pin: '0000' }
            });
            assert.equal(fTry.status, 401);
        }
        const cxFormalLocked = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: cxId, pin: '0000' }
        });
        assert.equal(cxFormalLocked.status, 429);
        assert.equal(cxFormalLocked.body.code, 'PIN_LOCKED');

        // Sandbox future X-Test-Now (+10h) and sandbox teacher PIN reset must NOT clear formal PIN lock
        const farFutureMs = Date.now() + 10 * 60 * 60 * 1000;
        const sbResetCx = await requestApi(baseUrl, `/api/teacher/students/${encodeURIComponent(cxId)}/pin`, {
            method: 'POST',
            headers: {
                Cookie: teacherCookieHeader,
                'X-Test-Session': sbId,
                'X-Test-Now': String(farFutureMs)
            },
            body: { pin: '8520', mustChangePin: false }
        });
        assert.equal(sbResetCx.status, 200);

        const sbCxOk = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            headers: {
                'X-Test-Session': sbId,
                'X-Test-Now': String(farFutureMs)
            },
            body: { classId, enrollmentId: cxId, pin: '8520' }
        });
        assert.equal(sbCxOk.status, 200);

        const stillLockedFormal = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: cxId, pin: '7482' }
        });
        assert.equal(stillLockedFormal.status, 429);
        assert.equal(stillLockedFormal.body.code, 'PIN_LOCKED');

        // Restore formal 陈新 PIN cleanly
        const restoreCx = await requestApi(baseUrl, `/api/teacher/students/${encodeURIComponent(cxId)}/pin`, {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { pin: '7482', mustChangePin: false }
        });
        assert.equal(restoreCx.status, 200);

        // Locking 张伟 inside sandbox must NOT lock formal 张伟
        for (let i = 0; i < 4; i += 1) {
            const sbFail = await requestApi(baseUrl, '/api/student/auth/login', {
                method: 'POST',
                headers: { 'X-Test-Session': sbId },
                body: { classId, enrollmentId: zwId, pin: '0000' }
            });
            assert.equal(sbFail.status, 401);
        }
        const sbZwLock = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            headers: { 'X-Test-Session': sbId },
            body: { classId, enrollmentId: zwId, pin: '0000' }
        });
        assert.equal(sbZwLock.status, 429);

        const formalZwOk = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: zwId, pin: '5678' }
        });
        assert.equal(formalZwOk.status, 200);

        // Exhausting pairing limiter in sandbox must NOT block formal /api/kiosk/pair
        for (let i = 0; i < 8; i += 1) {
            await requestApi(baseUrl, '/api/kiosk/pair', {
                method: 'POST',
                headers: { 'X-Test-Session': sbId },
                body: { code: `11111${i}` }
            });
        }
        const sbPairLimited = await requestApi(baseUrl, '/api/kiosk/pair', {
            method: 'POST',
            headers: { 'X-Test-Session': sbId },
            body: { code: '222222' }
        });
        assert.equal(sbPairLimited.status, 429);
        assert.equal(sbPairLimited.body.code, 'PAIRING_RATE_LIMITED');

        const formalPairOk = await requestApi(baseUrl, '/api/kiosk/pair', {
            method: 'POST',
            body: { code: formalCodeRes.body.code }
        });
        assert.equal(formalPairOk.status, 200);
        await requestApi(baseUrl, `/api/teacher/kiosk/devices/${encodeURIComponent(formalPairOk.body.deviceId)}`, {
            method: 'DELETE',
            headers: { Cookie: teacherCookieHeader }
        });

        // Sandbox student SSO rejects with 400 SSO_SANDBOX_FORBIDDEN WITHOUT burning jti
        const stuIsoJti = `jti_iso_${crypto.randomBytes(6).toString('hex')}`;
        const stuIsoTok = signSsoJwt({
            sub: 'uid_zw',
            role: 'student',
            catalogCode: '2026-0103',
            studentNo: 'S202601',
            jti: stuIsoJti
        }, Math.floor(Date.now() / 1000));

        const sbStuSso = await requestApi(baseUrl, '/api/student/auth/sso', {
            method: 'POST',
            headers: { 'X-Test-Session': sbId },
            body: { token: stuIsoTok }
        });
        assert.equal(sbStuSso.status, 400);
        assert.equal(sbStuSso.body.code, 'SSO_SANDBOX_FORBIDDEN');

        const formalStuSso = await requestApi(baseUrl, '/api/student/auth/sso', {
            method: 'POST',
            body: { token: stuIsoTok }
        });
        assert.equal(formalStuSso.status, 200);

        await requestApi(baseUrl, `/api/test-sessions/${encodeURIComponent(sbId)}`, {
            method: 'DELETE',
            headers: { Cookie: teacherCookieHeader }
        });

        // Two-DB unit fixture: verifyCampusSsoToken rejects sandboxDb for student role without burning jti
        const unitMainDb = new Database(':memory:');
        const unitSandboxDb = new Database(':memory:');
        ensureSchema(unitMainDb);
        ensureSchema(unitSandboxDb);
        ensureOfficialPluginCatalog(unitMainDb);
        ensureDeploymentSettings(unitMainDb, { mode: 'school', forceUpdate: true });
        unitMainDb.prepare('UPDATE deployment_settings SET settings_json = ? WHERE id = 1').run(JSON.stringify({
            sso: {
                enabled: true,
                issuer: 'campus-idp',
                audience: 'classmanager',
                sharedSecret: SSO_SECRET
            }
        }));
        const unitHelpers = createTerminalAuthHelpers({
            mainDb: unitMainDb,
            testSandboxManager: null,
            shouldUseSecureAuthCookie: () => false,
            generateAccessToken: () => 'tok',
            ensureClassForUser: (dbConn, uid) => ensureClassForUser(dbConn, uid)
        });
        const unitJti = 'jti_unit_stu_sb';
        const sbStuUnit = unitHelpers.verifyCampusSsoToken({
            db: unitSandboxDb,
            token: signSsoJwt({
                sub: 'uid_zw',
                role: 'student',
                catalogCode: '2026-0103',
                studentNo: 'S202601',
                jti: unitJti
            }, Math.floor(Date.now() / 1000)),
            expectedRole: 'student'
        });
        assert.equal(sbStuUnit.ok, false);
        assert.equal(sbStuUnit.status, 403);
        assert.equal(sbStuUnit.code, 'SSO_SANDBOX_FORBIDDEN');
        assert.equal(unitMainDb.prepare('SELECT COUNT(*) AS c FROM sso_consumed_tokens WHERE replay_key LIKE ?').get(`%:${unitJti}`).c, 0);
        unitMainDb.close();
        unitSandboxDb.close();
    });

    await t.test('24. R2-3: Conflicting non-empty studentNo rejected with 409 STUDENT_NO_CONFLICT on POST /api/data', async () => {
        const inspectBefore = new Database(dbPath, { readonly: true });
        const beforeCount = inspectBefore.prepare("SELECT COUNT(*) AS c FROM class_enrollments WHERE class_id = ? AND status = 'active'").get(classId).c;
        inspectBefore.close();

        const curData = await requestApi(baseUrl, '/api/data', { headers: { Cookie: teacherCookieHeader } });
        assert.equal(curData.status, 200);
        const dupStudentNoPayload = [
            ...curData.body.students,
            { id: 'stu_conflict_no', name: '学号冲突学生', gender: 'M', group: 'g1', role: 'member', studentNo: 'S202601', zizai: 0, balance: 0, penalty: 0 }
        ];

        const conflictSave = await requestApi(baseUrl, '/api/data', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader, 'X-Maintenance-Token': maintToken },
            body: {
                students: dupStudentNoPayload,
                __meta: { updatedAt: Date.now(), baseUpdatedAt: curData.body.__meta.updatedAt }
            }
        });
        assert.equal(conflictSave.status, 409);
        assert.equal(conflictSave.body.code, 'STUDENT_NO_CONFLICT');

        const inspectAfter = new Database(dbPath, { readonly: true });
        const afterCount = inspectAfter.prepare("SELECT COUNT(*) AS c FROM class_enrollments WHERE class_id = ? AND status = 'active'").get(classId).c;
        const rogueAcc = inspectAfter.prepare("SELECT id FROM student_accounts WHERE name = '学号冲突学生'").get();
        inspectAfter.close();
        assert.equal(afterCount, beforeCount);
        assert.equal(rogueAcc, undefined);
    });

    await t.test('25. R2-4: Strict enrollment_id exam ownership blocks foreign student_key lookup', async () => {
        const zwId = enrollmentsByName['张伟'];
        const lmId = enrollmentsByName['李敏'];

        const rwDb = new Database(dbPath);
        const zwRow = rwDb.prepare('SELECT id, student_account_id, profile_json FROM class_enrollments WHERE id = ?').get(zwId);
        const zwProfile = JSON.parse(zwRow.profile_json || '{}');
        const zwLegacyKey = zwProfile.legacyId !== undefined ? String(zwProfile.legacyId) : zwRow.student_account_id;

        rwDb.prepare(`
            INSERT INTO exam_archives (id, class_id, exam_key, title, exam_date, metadata_json, sort_order)
            VALUES ('ex_arch_forged_r2', ?, 'ex_forged_r2', '他生伪造考卷', '2026-11-01', ?, 99)
        `).run(classId, JSON.stringify({ legacyId: 'ex_forged_r2', ts: Date.now() }));
        rwDb.prepare(`
            INSERT INTO exam_scores (exam_archive_id, class_id, enrollment_id, student_key, scores_json, legacy_rank_json)
            VALUES ('ex_arch_forged_r2', ?, ?, ?, ?, NULL)
        `).run(classId, lmId, zwLegacyKey, JSON.stringify({ totalAssigned: 710, math: 149 }));
        rwDb.close();

        const zwLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: zwId, pin: '5678' }
        });
        assert.equal(zwLogin.status, 200);
        const zwCookie = toCookieHeader({ cm_student_token: zwLogin.cookies.cm_student_token });

        const zwExams = await requestApi(baseUrl, '/api/student/exams', { headers: { Cookie: zwCookie } });
        assert.equal(zwExams.status, 200);
        assert.equal(zwExams.body.exams.some((ex) => ex.id === 'ex_forged_r2' || ex.name === '他生伪造考卷'), false);

        const cleanupDb = new Database(dbPath);
        cleanupDb.prepare("DELETE FROM exam_archives WHERE id = 'ex_arch_forged_r2'").run();
        cleanupDb.close();
    });

    await t.test('26. R2-6: School mode disables public registration & requires authorization for catalog claim', async () => {
        const providers = await requestApi(baseUrl, '/api/auth/providers');
        assert.equal(providers.status, 200);
        assert.equal(providers.body.mode, 'school');
        assert.equal(providers.body.allowRegistration, false);

        const publicReg = await requestApi(baseUrl, '/api/auth/register', {
            method: 'POST',
            body: { username: 'uninvited_user', password: 'Password123' }
        });
        assert.equal(publicReg.status, 403);
        assert.equal(publicReg.body.code, 'SCHOOL_REGISTRATION_DISABLED');

        const createT2 = await requestApi(baseUrl, '/api/admin/users', {
            method: 'POST',
            headers: { Cookie: adminCookieHeader },
            body: { username: 'teacher_two', password: 'TeacherPass123', email: 't2@school.test', ssoUid: 'uid_teacher_two' }
        });
        assert.equal(createT2.status, 201);

        const t2Login = await requestApi(baseUrl, '/api/auth/login', {
            method: 'POST',
            body: { username: 'teacher_two', password: 'TeacherPass123' }
        });
        assert.equal(t2Login.status, 200);
        const t2Cookie = toCookieHeader({ cm_access_token: t2Login.cookies.cm_access_token });

        const catBefore = await requestApi(baseUrl, '/api/teacher/catalog', { headers: { Cookie: t2Cookie } });
        assert.equal(catBefore.status, 200);
        const item99Before = catBefore.body.catalog.find((c) => c.catalogCode === '2026-0199');
        assert.equal(item99Before.authorized, false);
        assert.equal(item99Before.canClaim, false);

        const unauthClaim = await requestApi(baseUrl, '/api/teacher/class/claim', {
            method: 'POST',
            headers: { Cookie: t2Cookie },
            body: { catalogCode: '2026-0199', password: 'TeacherPass123' }
        });
        assert.equal(unauthClaim.status, 202);
        assert.equal(unauthClaim.body.code, 'CLAIM_PENDING_APPROVAL');

        // Teacher SSO with catalogCodes grants homeroom_catalog role in school_staff_roles
        const t2Sso = await requestApi(baseUrl, '/api/auth/sso/teacher', {
            method: 'POST',
            body: {
                token: signSsoJwt({
                    sub: 'uid_teacher_two',
                    role: 'teacher',
                    username: 'teacher_two',
                    catalogCodes: ['2026-0199']
                }, Math.floor(Date.now() / 1000))
            }
        });
        assert.equal(t2Sso.status, 200);

        const catAfter = await requestApi(baseUrl, '/api/teacher/catalog', { headers: { Cookie: t2Cookie } });
        const item99After = catAfter.body.catalog.find((c) => c.catalogCode === '2026-0199');
        assert.equal(item99After.authorized, true);
        assert.equal(item99After.canClaim, true);

        const authClaimOk = await requestApi(baseUrl, '/api/teacher/class/claim', {
            method: 'POST',
            headers: { Cookie: t2Cookie },
            body: { catalogCode: '2026-0199', password: 'TeacherPass123' }
        });
        assert.equal(authClaimOk.status, 200);
        assert.equal(authClaimOk.body.catalogCode, '2026-0199');
    });

    await t.test('27. R2-5: Per-class class_enrollments PIN & rate-limit isolation across shared student_account', async () => {
        const t2Login = await requestApi(baseUrl, '/api/auth/login', {
            method: 'POST',
            body: { username: 'teacher_two', password: 'TeacherPass123' }
        });
        assert.equal(t2Login.status, 200);
        const t2Cookie = toCookieHeader({ cm_access_token: t2Login.cookies.cm_access_token });

        const t2Settings = await requestApi(baseUrl, '/api/teacher/terminal-settings', { headers: { Cookie: t2Cookie } });
        assert.equal(t2Settings.status, 200);
        const class2Id = t2Settings.body.classId;
        assert.equal(t2Settings.body.catalogCode, '2026-0199');

        const t2MaintSetup = await requestApi(baseUrl, '/api/maintenance/setup', {
            method: 'POST',
            headers: { Cookie: t2Cookie },
            body: { password: 'MaintPassTwo' }
        });
        assert.equal(t2MaintSetup.status, 200);
        const t2MaintToken = t2MaintSetup.body.token;

        // Cross-class POST /api/data with existing studentNo must fail with 409 STUDENT_NO_CONFLICT
        const t2InitData = await requestApi(baseUrl, '/api/data', { headers: { Cookie: t2Cookie } });
        const crossClassHijack = await requestApi(baseUrl, '/api/data', {
            method: 'POST',
            headers: { Cookie: t2Cookie, 'X-Maintenance-Token': t2MaintToken },
            body: {
                students: [
                    { id: 'stu_t2_zw', name: '张伟', gender: 'M', group: 'g1', role: 'member', studentNo: 'S202601', zizai: 12, balance: 12, penalty: 0 }
                ],
                __meta: { updatedAt: Date.now(), baseUpdatedAt: Number(t2InitData.body?.__meta?.updatedAt) || 0 }
            }
        });
        assert.equal(crossClassHijack.status, 409);
        assert.equal(crossClassHijack.body.code, 'STUDENT_NO_CONFLICT');

        // Genuine multi-class enrollment via Student SSO + homeroom teacher approval reuses student_account
        const ssoPending = await requestApi(baseUrl, '/api/student/auth/sso', {
            method: 'POST',
            body: {
                token: signSsoJwt({
                    sub: 'uid_zw',
                    role: 'student',
                    catalogCode: '2026-0199',
                    studentNo: 'S202601',
                    name: '张伟'
                }, Math.floor(Date.now() / 1000))
            }
        });
        assert.equal(ssoPending.status, 202);
        assert.equal(ssoPending.body.code, 'ENROLLMENT_PENDING');
        const enr2Id = ssoPending.body.enrollmentId;
        assert.ok(enr2Id);

        const approveC2 = await requestApi(baseUrl, `/api/teacher/enrollments/${encodeURIComponent(enr2Id)}/approve`, {
            method: 'POST',
            headers: { Cookie: t2Cookie },
            body: {}
        });
        assert.equal(approveC2.status, 200);

        const inspectShared = new Database(dbPath, { readonly: true });
        const r1 = inspectShared.prepare('SELECT student_account_id FROM class_enrollments WHERE id = ?').get(enrollmentsByName['张伟']);
        const r2 = inspectShared.prepare('SELECT student_account_id FROM class_enrollments WHERE id = ?').get(enr2Id);
        inspectShared.close();
        assert.equal(r1.student_account_id, r2.student_account_id, 'Both classes should reference same student_account');

        // Set class2 PIN cleanly without touching class1 PIN ('5678') or class1 sessions
        const setC2Pin = await requestApi(baseUrl, `/api/teacher/students/${encodeURIComponent(enr2Id)}/pin`, {
            method: 'POST',
            headers: { Cookie: t2Cookie },
            body: { pin: '9753', mustChangePin: false }
        });
        assert.equal(setC2Pin.status, 200);

        const c1Login = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: enrollmentsByName['张伟'], pin: '5678' }
        });
        assert.equal(c1Login.status, 200);
        const c1Cookie = toCookieHeader({ cm_student_token: c1Login.cookies.cm_student_token });

        const c2Login = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId: class2Id, enrollmentId: enr2Id, pin: '9753' }
        });
        assert.equal(c2Login.status, 200);
        const c2Cookie = toCookieHeader({ cm_student_token: c2Login.cookies.cm_student_token });

        const c2Change = await requestApi(baseUrl, '/api/student/auth/change-pin', {
            method: 'POST',
            headers: { Cookie: c2Cookie },
            body: { currentPin: '9753', newPin: '8642' }
        });
        assert.equal(c2Change.status, 200);

        // class1 active session & PIN ('5678') are completely unaffected
        const c1StillValid = await requestApi(baseUrl, '/api/student/me', { headers: { Cookie: c1Cookie } });
        assert.equal(c1StillValid.status, 200);
        const c1RejectNew = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: enrollmentsByName['张伟'], pin: '8642' }
        });
        assert.equal(c1RejectNew.status, 401);

        // Lockout in class2 does NOT lock class1
        for (let i = 0; i < 4; i += 1) {
            await requestApi(baseUrl, '/api/student/auth/login', {
                method: 'POST',
                body: { classId: class2Id, enrollmentId: enr2Id, pin: '0000' }
            });
        }
        const c2Locked = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId: class2Id, enrollmentId: enr2Id, pin: '0000' }
        });
        assert.equal(c2Locked.status, 429);

        const c1StillLoginOk = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: enrollmentsByName['张伟'], pin: '5678' }
        });
        assert.equal(c1StillLoginOk.status, 200);
    });

    await t.test('28. R2-7: Browser SSO JWT nonce validation & configured sso.callbackUrl', async () => {
        const badCbUrl = await requestApi(baseUrl, '/api/admin/deployment', {
            method: 'PUT',
            headers: { Cookie: adminCookieHeader },
            body: {
                mode: 'school',
                sso: {
                    enabled: true,
                    authorizeUrl: 'https://idp.school.test/authorize',
                    callbackUrl: 'javascript:alert(1)',
                    issuer: 'campus-idp',
                    audience: 'classmanager'
                }
            }
        });
        assert.equal(badCbUrl.status, 400);

        const goodCbUrl = await requestApi(baseUrl, '/api/admin/deployment', {
            method: 'PUT',
            headers: { Cookie: adminCookieHeader },
            body: {
                mode: 'school',
                sso: {
                    enabled: true,
                    authorizeUrl: 'https://idp.school.test/authorize',
                    callbackUrl: 'https://class.school.edu/api/auth/sso/callback',
                    issuer: 'campus-idp',
                    audience: 'classmanager'
                }
            }
        });
        assert.equal(goodCbUrl.status, 200);
        assert.equal(goodCbUrl.body.sso.callbackUrl, 'https://class.school.edu/api/auth/sso/callback');

        // Start ignores spoofed Host / X-Forwarded-Host and uses configured callbackUrl + nonce
        const ssoStart = await requestApi(baseUrl, '/api/auth/sso/start?role=teacher', {
            headers: {
                Host: 'evil.attacker.test',
                'X-Forwarded-Host': 'evil.attacker.test'
            }
        });
        assert.equal(ssoStart.status, 302);
        const startLoc = new URL(ssoStart.headers.get('location'));
        assert.equal(startLoc.searchParams.get('callback'), 'https://class.school.edu/api/auth/sso/callback');
        const state1 = startLoc.searchParams.get('state');
        const nonce1 = startLoc.searchParams.get('nonce');
        assert.ok(state1 && nonce1);
        const cookie1 = toCookieHeader({ cm_sso_state: ssoStart.cookies.cm_sso_state });

        const nowSec = Math.floor(Date.now() / 1000);
        const sharedJti = `jti_nonce_${crypto.randomBytes(6).toString('hex')}`;
        const badNonceTok = signSsoJwt({
            sub: 'uid_teacher_one',
            role: 'teacher',
            username: 'teacher_one',
            nonce: 'wrong_nonce_value',
            jti: sharedJti
        }, nowSec);

        const nonceMismatchCb = await requestApi(baseUrl, `/api/auth/sso/callback?state=${encodeURIComponent(state1)}&token=${encodeURIComponent(badNonceTok)}`, {
            headers: { Cookie: cookie1, Accept: 'application/json' }
        });
        assert.equal(nonceMismatchCb.status, 401);
        assert.equal(nonceMismatchCb.body.code, 'SSO_NONCE_MISMATCH');

        // Verify mismatched nonce did NOT consume the JWT's jti
        const inspectDb = new Database(dbPath, { readonly: true });
        assert.equal(inspectDb.prepare('SELECT COUNT(*) AS c FROM sso_consumed_tokens WHERE replay_key = ?').get(`campus-idp:${sharedJti}`).c, 0);
        inspectDb.close();

        // Retry with fresh start and matching nonce + same jti succeeds
        const ssoStart2 = await requestApi(baseUrl, '/api/auth/sso/start?role=teacher');
        assert.equal(ssoStart2.status, 302);
        const loc2 = new URL(ssoStart2.headers.get('location'));
        const state2 = loc2.searchParams.get('state');
        const nonce2 = loc2.searchParams.get('nonce');
        const cookie2 = toCookieHeader({ cm_sso_state: ssoStart2.cookies.cm_sso_state });
        const validNonceTok = signSsoJwt({
            sub: 'uid_teacher_one',
            role: 'teacher',
            username: 'teacher_one',
            nonce: nonce2,
            jti: sharedJti
        }, nowSec);
        const goodCb = await requestApi(baseUrl, `/api/auth/sso/callback?state=${encodeURIComponent(state2)}&token=${encodeURIComponent(validNonceTok)}`, {
            headers: { Cookie: cookie2, Accept: 'application/json' }
        });
        assert.equal(goodCb.status, 200);
        assert.equal(goodCb.body.user.username, 'teacher_one');
    });

    await t.test('29. R2-8: Mixed revert batch fails atomically with 400 LEDGER_NOT_REVERTIBLE', async () => {
        const zwLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: enrollmentsByName['张伟'], pin: '5678' }
        });
        assert.equal(zwLogin.status, 200);
        const zwCookie = toCookieHeader({ cm_student_token: zwLogin.cookies.cm_student_token });

        const wfId = enrollmentsByName['王芳'];
        const adj = await requestApi(baseUrl, '/api/student/officer/points/adjust', {
            method: 'POST',
            headers: { Cookie: zwCookie },
            body: {
                roleId: regressRoleId,
                targetEnrollmentIds: [wfId],
                delta: 1,
                category: '纪律',
                scene: '班级',
                reason: '混合撤回原子性测试R2'
            }
        });
        assert.equal(adj.status, 200);
        const coreLedgerId = adj.body.entries[0].id;

        const inspectBefore = new Database(dbPath, { readonly: true });
        const redeemRow = inspectBefore.prepare("SELECT id FROM point_ledger WHERE class_id = ? AND source_plugin_id = 'official.treasure' ORDER BY rowid DESC LIMIT 1").get(classId);
        const wfBefore = inspectBefore.prepare('SELECT zizai, balance FROM class_enrollments WHERE id = ?').get(wfId);
        const undoBeforeCount = inspectBefore.prepare("SELECT COUNT(*) AS c FROM point_ledger WHERE class_id = ? AND source_plugin_id = 'undo'").get(classId).c;
        inspectBefore.close();
        assert.ok(redeemRow && redeemRow.id);

        const mixedRev = await requestApi(baseUrl, '/api/teacher/ledger/revert', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { ledgerIds: [coreLedgerId, redeemRow.id] }
        });
        assert.equal(mixedRev.status, 400);
        assert.equal(mixedRev.body.code, 'LEDGER_NOT_REVERTIBLE');

        const inspectAfter = new Database(dbPath, { readonly: true });
        const coreAfter = inspectAfter.prepare('SELECT status, reverted_by_id FROM point_ledger WHERE id = ?').get(coreLedgerId);
        const wfAfter = inspectAfter.prepare('SELECT zizai, balance FROM class_enrollments WHERE id = ?').get(wfId);
        const undoAfterCount = inspectAfter.prepare("SELECT COUNT(*) AS c FROM point_ledger WHERE class_id = ? AND source_plugin_id = 'undo'").get(classId).c;
        inspectAfter.close();

        assert.equal(coreAfter.status, 'applied');
        assert.equal(coreAfter.reverted_by_id, null);
        assert.equal(wfAfter.zizai, wfBefore.zizai);
        assert.equal(wfAfter.balance, wfBefore.balance);
        assert.equal(undoAfterCount, undoBeforeCount);
    });

    await t.test('30. R3-1: Schema exam_scores scrubbing preserves R11 renamed IDs, quarantines collisions, and writeExamArchives keeps verified owners', async () => {
        const findFilesRecursive = (dir) => {
            const out = [];
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) out.push(...findFilesRecursive(full));
                else out.push(full);
            }
            return out;
        };

        const sbRes = await requestApi(baseUrl, '/api/test-sessions', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { simTimeMs: Date.now(), timeSpeed: 1 }
        });
        assert.equal(sbRes.status, 200);
        const sbId = sbRes.body.sessionId;
        const sbUnlock = await requestApi(baseUrl, '/api/maintenance/unlock', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader, 'X-Test-Session': sbId },
            body: { password: 'MaintPass123' }
        });
        assert.equal(sbUnlock.status, 200);
        const sbHeaders = { Cookie: teacherCookieHeader, 'X-Test-Session': sbId, 'X-Maintenance-Token': sbUnlock.body.token };

        const initSb = await requestApi(baseUrl, '/api/data', { headers: { Cookie: teacherCookieHeader, 'X-Test-Session': sbId } });
        assert.equal(initSb.status, 200);
        const baseStudents = Array.isArray(initSb.body.students) ? initSb.body.students : [];
        const baseExams = Array.isArray(initSb.body.examArchives?.exams) ? initSb.body.examArchives.exams : [];
        let sbMetaTs = Number(initSb.body?.__meta?.updatedAt) || 0;

        // Seed archived student (stu_r3_arch) and R11-to-be-renamed student (stu_r3_ren1) with exam scores
        const ts1 = Math.max(Date.now(), sbMetaTs + 10);
        const save1 = await requestApi(baseUrl, '/api/data', {
            method: 'POST',
            headers: sbHeaders,
            body: {
                students: [
                    ...baseStudents,
                    { id: 'stu_r3_arch', name: '周归档', gender: 'M', group: 'g1', role: 'member', studentNo: 'S202691', zizai: 10, balance: 10, penalty: 0 },
                    { id: 'stu_r3_ren1', name: '钱改名', gender: 'F', group: 'g1', role: 'member', studentNo: 'S202692', zizai: 15, balance: 15, penalty: 0 }
                ],
                examArchives: {
                    version: 1,
                    exams: [
                        ...baseExams,
                        {
                            id: 'ex_r3_1',
                            name: 'R3归属测试考卷',
                            ts: ts1 - 5000,
                            records: {
                                stu_r3_arch: { totalAssigned: 580, chinese: 110 },
                                stu_r3_ren1: { totalAssigned: 615, math: 132 }
                            },
                            ranks: {
                                stu_r3_arch: { c: 6 },
                                stu_r3_ren1: { c: 2 }
                            }
                        }
                    ],
                    latestExamId: 'ex_r3_1'
                },
                __meta: { updatedAt: ts1, baseUpdatedAt: sbMetaTs }
            }
        });
        assert.equal(save1.status, 200);
        sbMetaTs = Number(save1.body.updatedAt) || ts1;

        // Archive 周归档 (stu_r3_arch), add new active student 新顶替 (stu_r3_new), and rename 钱改名 id -> stu_r3_ren2 (R11)
        const ts2 = Math.max(Date.now(), sbMetaTs + 10);
        const save2 = await requestApi(baseUrl, '/api/data', {
            method: 'POST',
            headers: sbHeaders,
            body: {
                students: [
                    ...baseStudents,
                    { id: 'stu_r3_new', name: '新顶替', gender: 'M', group: 'g1', role: 'member', studentNo: 'S202693', zizai: 5, balance: 5, penalty: 0 },
                    { id: 'stu_r3_ren2', name: '钱改名', gender: 'F', group: 'g1', role: 'member', studentNo: 'S202692', zizai: 15, balance: 15, penalty: 0 }
                ],
                examArchives: {
                    version: 1,
                    exams: [
                        ...baseExams,
                        {
                            id: 'ex_r3_1',
                            name: 'R3归属测试考卷',
                            ts: ts1 - 5000,
                            records: {
                                stu_r3_arch: { totalAssigned: 580, chinese: 110 },
                                stu_r3_ren1: { totalAssigned: 615, math: 132 }
                            },
                            ranks: {
                                stu_r3_arch: { c: 6 },
                                stu_r3_ren1: { c: 2 }
                            }
                        }
                    ],
                    latestExamId: 'ex_r3_1'
                },
                __meta: { updatedAt: ts2, baseUpdatedAt: sbMetaTs }
            }
        });
        assert.equal(save2.status, 200);

        const sbStuCookieName = getStudentCookieNameForSession(sbId);
        const sbRoster = await requestApi(baseUrl, `/api/student/classes/${encodeURIComponent(classId)}/roster`, {
            headers: { 'X-Test-Session': sbId }
        });
        assert.equal(sbRoster.status, 200);
        const qianEnr = sbRoster.body.students.find((s) => s.name === '钱改名');
        const xinEnr = sbRoster.body.students.find((s) => s.name === '新顶替');
        assert.ok(qianEnr && xinEnr);

        await requestApi(baseUrl, `/api/teacher/students/${encodeURIComponent(qianEnr.enrollmentId)}/pin`, {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader, 'X-Test-Session': sbId },
            body: { pin: '2692', mustChangePin: false }
        });
        await requestApi(baseUrl, `/api/teacher/students/${encodeURIComponent(xinEnr.enrollmentId)}/pin`, {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader, 'X-Test-Session': sbId },
            body: { pin: '2693', mustChangePin: false }
        });

        // 钱改名 retains her R11 historical exam ex_r3_1; 新顶替 must NOT see 周归档's exam
        const qianLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            headers: { 'X-Test-Session': sbId },
            body: { classId, enrollmentId: qianEnr.enrollmentId, pin: '2692' }
        });
        assert.equal(qianLogin.status, 200);
        const qianExams = await requestApi(baseUrl, '/api/student/exams', {
            headers: { 'X-Test-Session': sbId, Cookie: toCookieHeader({ [sbStuCookieName]: qianLogin.cookies[sbStuCookieName] }) }
        });
        assert.equal(qianExams.status, 200);
        assert.ok(qianExams.body.exams.some((e) => e.id === 'ex_r3_1'), 'R11 renamed student must retain verified exam ownership');

        const xinLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            headers: { 'X-Test-Session': sbId },
            body: { classId, enrollmentId: xinEnr.enrollmentId, pin: '2693' }
        });
        assert.equal(xinLogin.status, 200);
        const xinExams = await requestApi(baseUrl, '/api/student/exams', {
            headers: { 'X-Test-Session': sbId, Cookie: toCookieHeader({ [sbStuCookieName]: xinLogin.cookies[sbStuCookieName] }) }
        });
        assert.equal(xinExams.status, 200);
        assert.equal(xinExams.body.exams.some((e) => e.id === 'ex_r3_1'), false, 'Other student must NOT inherit archived student exam');

        // Snapshot sandbox DB before deleting session, then test ensureSchema + writeExamArchives ownership
        const sbFilePath = path.join(tmpDir, '.test-sandboxes', `${sbId}.db`);
        assert.equal(fs.existsSync(sbFilePath), true, 'Expected sandbox sqlite file on disk');
        const copyPath = path.join(tmpDir, 'r3-1-copy.db');
        const srcConn = new Database(sbFilePath, { readonly: true });
        await srcConn.backup(copyPath);
        srcConn.close();

        const copyDb = new Database(copyPath);
        copyDb.pragma('foreign_keys = ON');
        // Restart-style ensureSchema must preserve 钱改名 (stu_r3_ren1) because keyCount === 0 for stu_r3_ren1
        ensureSchema(copyDb);
        const qianScoreAfterRestart = copyDb.prepare("SELECT student_key, enrollment_id FROM exam_scores WHERE enrollment_id = ? AND student_key = 'stu_r3_ren1'").get(qianEnr.enrollmentId);
        assert.ok(qianScoreAfterRestart, 'R11 renamed score key must remain bound across ensureSchema restart');

        // Test writeExamArchives: give active 新顶替 the same legacyId 'stu_r3_arch' as archived 周归档
        const zhouEnr = copyDb.prepare("SELECT id, profile_json FROM class_enrollments WHERE class_id = ? AND status = 'archived'").all(classId)
            .find((r) => JSON.parse(r.profile_json || '{}').legacyId === 'stu_r3_arch');
        assert.ok(zhouEnr, 'Expected archived 周归档 enrollment');
        const xinProfRow = copyDb.prepare('SELECT profile_json FROM class_enrollments WHERE id = ?').get(xinEnr.enrollmentId);
        const xinOrigProf = JSON.parse(xinProfRow.profile_json || '{}');
        copyDb.prepare('UPDATE class_enrollments SET profile_json = ? WHERE id = ?').run(JSON.stringify({ ...xinOrigProf, legacyId: 'stu_r3_arch' }), xinEnr.enrollmentId);

        const existingArchives = readExamArchives(copyDb, classId);
        writeExamArchives(copyDb, classId, {
            ...existingArchives,
            exams: [
                ...existingArchives.exams,
                {
                    id: 'ex_r3_2',
                    name: 'R3新增冲突考卷',
                    ts: ts2 + 1000,
                    records: { stu_r3_arch: { totalAssigned: 410 } },
                    ranks: {}
                }
            ]
        });

        const ex1ArchScore = copyDb.prepare(`
            SELECT es.enrollment_id
            FROM exam_scores es
            INNER JOIN exam_archives ea ON ea.id = es.exam_archive_id
            WHERE ea.exam_key = 'ex_r3_1' AND es.student_key = 'stu_r3_arch'
        `).get();
        const ex2ArchScore = copyDb.prepare(`
            SELECT es.enrollment_id
            FROM exam_scores es
            INNER JOIN exam_archives ea ON ea.id = es.exam_archive_id
            WHERE ea.exam_key = 'ex_r3_2' AND es.student_key = 'stu_r3_arch'
        `).get();
        assert.equal(ex1ArchScore.enrollment_id, zhouEnr.id, 'writeExamArchives must preserve prior verified binding on archived enrollment');
        assert.equal(ex2ArchScore.enrollment_id, 'review:stu_r3_arch', 'writeExamArchives must quarantine unverified new binding when legacyId collides across statuses');

        // Inject (a) mismatched keyCount === 1 ownership (stu_r3_new -> qianEnr while 新顶替 owns stu_r3_new)
        // and (b) colliding duplicate legacyId across two enrollments' profile_json
        copyDb.prepare('UPDATE class_enrollments SET profile_json = ? WHERE id = ?').run(JSON.stringify(xinOrigProf), xinEnr.enrollmentId);
        copyDb.prepare(`
            UPDATE exam_scores SET enrollment_id = ?, student_key = 'stu_r3_new'
            WHERE exam_archive_id IN (SELECT id FROM exam_archives WHERE exam_key = 'ex_r3_2')
              AND student_key = 'stu_r3_arch'
        `).run(qianEnr.enrollmentId);
        const zwEnrId = enrollmentsByName['张伟'];
        const lmEnrId = enrollmentsByName['李敏'];
        for (const eid of [zwEnrId, lmEnrId]) {
            const pRow = copyDb.prepare('SELECT profile_json FROM class_enrollments WHERE id = ?').get(eid);
            const prof = JSON.parse(pRow.profile_json || '{}');
            prof.legacyId = 'dup_key_r3';
            copyDb.prepare('UPDATE class_enrollments SET profile_json = ? WHERE id = ?').run(JSON.stringify(prof), eid);
        }
        copyDb.prepare("UPDATE exam_scores SET student_key = 'dup_key_r3' WHERE rowid = (SELECT rowid FROM exam_scores WHERE enrollment_id = ? LIMIT 1)").run(zwEnrId);
        ensureSchema(copyDb);

        const scrubbedMismatch = copyDb.prepare("SELECT student_key FROM exam_scores WHERE enrollment_id = 'review:stu_r3_new' AND student_key = 'stu_r3_new'").get();
        const scrubbedDup = copyDb.prepare("SELECT student_key FROM exam_scores WHERE enrollment_id = 'review:dup_key_r3' AND student_key = 'dup_key_r3'").get();
        const qianStillIntact = copyDb.prepare("SELECT enrollment_id FROM exam_scores WHERE enrollment_id = ? AND student_key = 'stu_r3_ren1'").get(qianEnr.enrollmentId);
        assert.ok(scrubbedMismatch, 'Inconsistent score binding whose key belongs to another enrollment must be scrubbed to review:');
        assert.ok(scrubbedDup, 'Score binding on duplicate legacyId must be scrubbed to review:');
        assert.ok(qianStillIntact, 'Valid R11 renamed student score must survive multiple ensureSchema passes');
        copyDb.close();
        fs.rmSync(copyPath, { force: true });

        await requestApi(baseUrl, `/api/test-sessions/${encodeURIComponent(sbId)}`, {
            method: 'DELETE',
            headers: { Cookie: teacherCookieHeader }
        });
    });

    await t.test('31. R3-2: Colliding rawStudentNo quarantined & round-tripped cleanly; non-DATA_CONFLICT 409 & Excel duplicate guards', async () => {
        const sbRes = await requestApi(baseUrl, '/api/test-sessions', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { simTimeMs: Date.now(), timeSpeed: 1 }
        });
        assert.equal(sbRes.status, 200);
        const sbId = sbRes.body.sessionId;
        const sbUnlock = await requestApi(baseUrl, '/api/maintenance/unlock', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader, 'X-Test-Session': sbId },
            body: { password: 'MaintPass123' }
        });
        assert.equal(sbUnlock.status, 200);
        const sbHeaders = { Cookie: teacherCookieHeader, 'X-Test-Session': sbId, 'X-Maintenance-Token': sbUnlock.body.token };

        const initSb = await requestApi(baseUrl, '/api/data', { headers: { Cookie: teacherCookieHeader, 'X-Test-Session': sbId } });
        const baseStudents = initSb.body.students;
        let sbMetaTs = Number(initSb.body?.__meta?.updatedAt) || 0;

        // Student without studentNo saves cleanly
        const ts1 = Math.max(Date.now(), sbMetaTs + 10);
        const addNoNum = await requestApi(baseUrl, '/api/data', {
            method: 'POST',
            headers: sbHeaders,
            body: {
                students: [
                    ...baseStudents,
                    { id: 'stu_nonum_r3', name: '无号同学', gender: 'M', group: 'g1', role: 'member', studentNo: '', zizai: 5, balance: 5, penalty: 0 }
                ],
                __meta: { updatedAt: ts1, baseUpdatedAt: sbMetaTs }
            }
        });
        assert.equal(addNoNum.status, 200);
        sbMetaTs = Number(addNoNum.body.updatedAt) || ts1;

        // Assigning existing S202601 (张伟) to 无号同学 fails with 409 STUDENT_NO_CONFLICT
        const tsConflict = Math.max(Date.now(), sbMetaTs + 10);
        const conflictSave = await requestApi(baseUrl, '/api/data', {
            method: 'POST',
            headers: sbHeaders,
            body: {
                students: [
                    ...baseStudents,
                    { id: 'stu_nonum_r3', name: '无号同学', gender: 'M', group: 'g1', role: 'member', studentNo: 'S202601', zizai: 5, balance: 5, penalty: 0 }
                ],
                __meta: { updatedAt: tsConflict, baseUpdatedAt: sbMetaTs }
            }
        });
        assert.equal(conflictSave.status, 409);
        assert.equal(conflictSave.body.code, 'STUDENT_NO_CONFLICT');

        // Legacy rawStudentNo collision quarantined to legacyConflictStudentNo on ensureSchema and preserved across round-trip
        const sbFilePath = path.join(tmpDir, '.test-sandboxes', `${sbId}.db`);
        assert.equal(fs.existsSync(sbFilePath), true);
        const copyPath = path.join(tmpDir, 'r3-2-copy.db');
        const srcConn = new Database(sbFilePath, { readonly: true });
        await srcConn.backup(copyPath);
        srcConn.close();

        const copyDb = new Database(copyPath);
        const enrollRows = copyDb.prepare('SELECT id, student_account_id, profile_json FROM class_enrollments WHERE class_id = ?').all(classId);
        const noNumRow = enrollRows.find((r) => JSON.parse(r.profile_json || '{}').legacyId === 'stu_nonum_r3');
        assert.ok(noNumRow);
        const origProfile = JSON.parse(noNumRow.profile_json || '{}');
        copyDb.prepare('UPDATE class_enrollments SET profile_json = ? WHERE id = ?').run(JSON.stringify({ ...origProfile, rawStudentNo: 'S202601' }), noNumRow.id);
        copyDb.prepare('UPDATE student_accounts SET student_no = NULL WHERE id = ?').run(noNumRow.student_account_id);
        ensureSchema(copyDb);

        const scrubbedRow = copyDb.prepare('SELECT profile_json FROM class_enrollments WHERE id = ?').get(noNumRow.id);
        const scrubbedProfile = JSON.parse(scrubbedRow.profile_json || '{}');
        assert.equal(scrubbedProfile.rawStudentNo, '');
        assert.equal(scrubbedProfile.legacyConflictStudentNo, 'S202601');

        const readBack = readStudents(copyDb, classId);
        const rStudent = readBack.find((s) => s.id === 'stu_nonum_r3');
        assert.equal(rStudent.studentNo, '');
        assert.equal(rStudent.legacyConflictStudentNo, 'S202601');
        writeStudents(copyDb, null, classId, readBack, { emitEvents: false });
        const readAfterWrite = readStudents(copyDb, classId).find((s) => s.id === 'stu_nonum_r3');
        assert.equal(readAfterWrite.studentNo, '');
        assert.equal(readAfterWrite.legacyConflictStudentNo, 'S202601');
        copyDb.close();
        fs.rmSync(copyPath, { force: true });

        // Frontend sync.js 409 differentiation & settings/module.js duplicate merge guards
        const syncSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/core/sync.js'), 'utf8');
        assert.match(syncSrc, /data\?\.code\s*&&\s*data\.code\s*!==\s*'DATA_CONFLICT'/);
        const settingsSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/settings/module.js'), 'utf8');
        assert.match(settingsSrc, /byStudentNoList/);
        assert.match(settingsSrc, /byNameList/);

        await requestApi(baseUrl, `/api/test-sessions/${encodeURIComponent(sbId)}`, {
            method: 'DELETE',
            headers: { Cookie: teacherCookieHeader }
        });
    });

    await t.test('32. R3-3: Sandbox cookie isolation in shared browser, deletion clears sandbox cookies, and legacy sandbox credential purge', async () => {
        const sbRes = await requestApi(baseUrl, '/api/test-sessions', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { simTimeMs: Date.now(), timeSpeed: 1 }
        });
        assert.equal(sbRes.status, 200);
        const sbId = sbRes.body.sessionId;
        const sbKioskName = getKioskCookieNameForSession(sbId);
        const sbStuName = getStudentCookieNameForSession(sbId);

        const codeRes = await requestApi(baseUrl, '/api/teacher/kiosk/pairing-code', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader, 'X-Test-Session': sbId },
            body: { deviceName: '沙盒测试一体机' }
        });
        assert.equal(codeRes.status, 200);

        const pairRes = await requestApi(baseUrl, '/api/kiosk/pair', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader, 'X-Test-Session': sbId },
            body: { code: codeRes.body.code }
        });
        assert.equal(pairRes.status, 200);
        assert.equal(pairRes.cookies.cm_kiosk_token, undefined, 'Sandbox kiosk pairing must not overwrite formal cm_kiosk_token');
        assert.ok(pairRes.cookies[sbKioskName], 'Sandbox kiosk pairing must set scoped cookie');
        assert.equal(pairRes.setCookies.some((c) => /^cm_access_token=;/i.test(c)), false, 'Sandbox pairing must not clear formal teacher cookie');

        // Same browser holding both teacher cm_access_token and sandbox kiosk cookie
        const sharedBrowserCookies = `${teacherCookieHeader}; ${sbKioskName}=${pairRes.cookies[sbKioskName]}`;
        const formalData = await requestApi(baseUrl, '/api/data', { headers: { Cookie: sharedBrowserCookies } });
        assert.equal(formalData.status, 200, 'Formal teacher data request must remain accessible alongside sandbox kiosk cookie');

        const sbBlocked = await requestApi(baseUrl, '/api/data', {
            headers: { Cookie: sharedBrowserCookies, 'X-Test-Session': sbId }
        });
        assert.equal(sbBlocked.status, 403);
        assert.equal(sbBlocked.body.code, 'KIOSK_PRIVACY_BLOCKED');

        // Student sandbox login uses scoped cookie without touching cm_student_token
        const stuLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            headers: { Cookie: sharedBrowserCookies, 'X-Test-Session': sbId },
            body: { classId, enrollmentId: enrollmentsByName['张伟'], pin: '5678' }
        });
        assert.equal(stuLogin.status, 200);
        assert.equal(stuLogin.cookies.cm_student_token, undefined);
        assert.ok(stuLogin.cookies[sbStuName]);

        // Deleting sandbox session emits Set-Cookie clears for both sandbox cookie names
        const delSb = await requestApi(baseUrl, `/api/test-sessions/${encodeURIComponent(sbId)}`, {
            method: 'DELETE',
            headers: { Cookie: teacherCookieHeader }
        });
        assert.equal(delSb.status, 200);
        assert.ok(delSb.setCookies.some((c) => c.startsWith(`${sbKioskName}=;`)), 'Sandbox delete must clear sandbox kiosk cookie');
        assert.ok(delSb.setCookies.some((c) => c.startsWith(`${sbStuName}=;`)), 'Sandbox delete must clear sandbox student cookie');

        // Legacy user_version=0 sandbox purge check via createTestSandboxManager.getSessionDb()
        const unitRoot = path.join(tmpDir, 'r3-3-unit');
        const unitMainPath = path.join(unitRoot, 'main.db');
        const unitSbDir = path.join(unitRoot, '.test-sandboxes');
        fs.mkdirSync(unitSbDir, { recursive: true });
        const uMainDb = new Database(unitMainPath);
        uMainDb.pragma('foreign_keys = ON');
        ensureSchema(uMainDb);
        uMainDb.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 't1', ?, 'user')").run(hashPassword('Pass1234'));
        const uCls = ensureClassForUser(uMainDb, 1);
        const legId = 'sb_legacy_r3';
        const legDbPath = path.join(unitSbDir, `${legId}.db`);
        await uMainDb.backup(legDbPath);

        const legDb = new Database(legDbPath);
        legDb.pragma('foreign_keys = ON');
        legDb.pragma('user_version = 0');
        legDb.prepare("INSERT INTO student_accounts (id, name) VALUES ('sa_leg', '测试生')").run();
        legDb.prepare("INSERT INTO class_enrollments (id, class_id, student_account_id) VALUES ('enr_leg', ?, 'sa_leg')").run(uCls.id);
        legDb.prepare("INSERT INTO kiosk_devices (id, class_id, device_name, token_hash) VALUES ('dev_leg', ?, '一体机', 'hash_dev')").run(uCls.id);
        legDb.prepare("INSERT INTO kiosk_pairing_codes (code, class_id, device_name, created_by_teacher_id, expires_at_ms) VALUES ('123456', ?, '一体机', 1, 9999999999999)").run(uCls.id);
        legDb.prepare("INSERT INTO kiosk_actor_sessions (id, kiosk_device_id, class_id, enrollment_id, actor_scope, token_hash, idle_timeout_ms, last_seen_at_ms, expires_at_ms) VALUES ('kas_1', 'dev_leg', ?, 'enr_leg', 'officer', 'kas_tok_1', 90000, 1000, 9999999999999)").run(uCls.id);
        legDb.prepare("INSERT INTO student_sessions (id, student_account_id, enrollment_id, class_id, token_hash, last_seen_at_ms, expires_at_ms) VALUES ('ss_1', 'sa_leg', 'enr_leg', ?, 'ss_tok_1', 1000, 9999999999999)").run(uCls.id);
        legDb.close();

        uMainDb.prepare("INSERT INTO test_sessions (id, user_id, status, sim_time_ms, time_speed, expires_at) VALUES (?, 1, 'active', ?, 1, '2099-01-01T00:00:00.000Z')")
            .run(legId, Date.now());
        const sbMgr = createTestSandboxManager({ mainDb: uMainDb, mainDbPath: unitMainPath });
        const openedDb = sbMgr.getSessionDb(legId);
        assert.ok(openedDb);
        assert.equal(openedDb.prepare('SELECT COUNT(*) AS c FROM kiosk_devices').get().c, 0);
        assert.equal(openedDb.prepare('SELECT COUNT(*) AS c FROM kiosk_pairing_codes').get().c, 0);
        assert.equal(openedDb.prepare('SELECT COUNT(*) AS c FROM kiosk_actor_sessions').get().c, 0);
        assert.equal(openedDb.prepare('SELECT COUNT(*) AS c FROM student_sessions').get().c, 0);
        assert.equal(openedDb.pragma('user_version', { simple: true }), 2);
        sbMgr.closeAll();
        uMainDb.close();
        fs.rmSync(unitRoot, { recursive: true, force: true });
    });

    await t.test('33. R3-4: Empty SSO callbackUrl fails closed & signed cm_sso_state blocks tampering/expiry', async () => {
        const clearCb = await requestApi(baseUrl, '/api/admin/deployment', {
            method: 'PUT',
            headers: { Cookie: adminCookieHeader },
            body: {
                mode: 'school',
                sso: {
                    enabled: true,
                    authorizeUrl: 'https://idp.school.test/authorize',
                    callbackUrl: '',
                    issuer: 'campus-idp',
                    audience: 'classmanager',
                    autoProvisionTeachers: false
                }
            }
        });
        assert.equal(clearCb.status, 200);

        const provEmpty = await requestApi(baseUrl, '/api/auth/providers');
        assert.equal(provEmpty.status, 200);
        assert.equal(provEmpty.body.ssoHasExternalUrl, false);

        const startSpoofed = await requestApi(baseUrl, '/api/auth/sso/start?role=teacher', {
            headers: { Host: 'evil.attacker.test', 'X-Forwarded-Host': 'evil.attacker.test' }
        });
        assert.equal(startSpoofed.status, 400);
        assert.equal(startSpoofed.body.code, 'SSO_CALLBACK_NOT_CONFIGURED');

        const restoreCb = await requestApi(baseUrl, '/api/admin/deployment', {
            method: 'PUT',
            headers: { Cookie: adminCookieHeader },
            body: {
                mode: 'school',
                sso: {
                    enabled: true,
                    authorizeUrl: 'https://idp.school.test/authorize',
                    callbackUrl: 'https://class.school.edu/api/auth/sso/callback',
                    issuer: 'campus-idp',
                    audience: 'classmanager',
                    autoProvisionTeachers: false
                }
            }
        });
        assert.equal(restoreCb.status, 200);

        const provRestored = await requestApi(baseUrl, '/api/auth/providers');
        assert.equal(provRestored.body.ssoHasExternalUrl, true);

        const nowSec = Math.floor(Date.now() / 1000);
        const startOk = await requestApi(baseUrl, '/api/auth/sso/start?role=teacher');
        assert.equal(startOk.status, 302);
        const loc = new URL(startOk.headers.get('location'));
        const stParam = loc.searchParams.get('state');
        const ncParam = loc.searchParams.get('nonce');
        const tTok = signSsoJwt({ sub: 'uid_teacher_one', role: 'teacher', nonce: ncParam }, nowSec);

        // Unsigned plain JSON cm_sso_state must be rejected
        const unsignedCookie = encodeURIComponent(JSON.stringify({ state: stParam, nonce: ncParam, role: 'teacher' }));
        const unsignedRes = await requestApi(baseUrl, `/api/auth/sso/callback?state=${encodeURIComponent(stParam)}&token=${encodeURIComponent(tTok)}`, {
            headers: { Cookie: `cm_sso_state=${unsignedCookie}` }
        });
        assert.equal(unsignedRes.status, 400);
        assert.equal(unsignedRes.body.code, 'SSO_STATE_MISMATCH');

        // Tampered signed cm_sso_state must be rejected
        const signedVal = String(startOk.cookies.cm_sso_state || '');
        const lastChar = signedVal.slice(-1);
        const flipped = signedVal.slice(0, -1) + (lastChar === 'a' ? 'b' : 'a');
        const tamperedRes = await requestApi(baseUrl, `/api/auth/sso/callback?state=${encodeURIComponent(stParam)}&token=${encodeURIComponent(tTok)}`, {
            headers: { Cookie: `cm_sso_state=${flipped}` }
        });
        assert.equal(tamperedRes.status, 400);
        assert.equal(tamperedRes.body.code, 'SSO_STATE_MISMATCH');

        // Expired signed cm_sso_state must be rejected
        const expStateTok = jwt.sign(
            { typ: 'sso_flow', state: stParam, nonce: ncParam, role: 'teacher' },
            'stage1-test-jwt-secret-must-exceed-32-chars',
            { algorithm: 'HS256', expiresIn: -10 }
        );
        const expiredRes = await requestApi(baseUrl, `/api/auth/sso/callback?state=${encodeURIComponent(stParam)}&token=${encodeURIComponent(tTok)}`, {
            headers: { Cookie: `cm_sso_state=${expStateTok}` }
        });
        assert.equal(expiredRes.status, 400);
        assert.equal(expiredRes.body.code, 'SSO_STATE_MISMATCH');
    });

    await t.test('34. R3-5: No bare-username SSO auto-bind, explicit admin binding guards, and authoritative homeroom_catalog sync', async () => {
        const createT3 = await requestApi(baseUrl, '/api/admin/users', {
            method: 'POST',
            headers: { Cookie: adminCookieHeader },
            body: { username: 'teacher_three', password: 'TeacherPass123', email: 't3@school.test' }
        });
        assert.equal(createT3.status, 201);
        const t3Id = createT3.body.user.id;

        const nowSec = Math.floor(Date.now() / 1000);
        const unboundAttempt = await requestApi(baseUrl, '/api/auth/sso/teacher', {
            method: 'POST',
            body: { token: signSsoJwt({ sub: 'uid_teacher_three', role: 'teacher', username: 'teacher_three' }, nowSec) }
        });
        assert.equal(unboundAttempt.status, 404);
        assert.equal(unboundAttempt.body.code, 'SSO_TEACHER_NOT_BOUND');

        const inspect1 = new Database(dbPath, { readonly: true });
        const t3Before = inspect1.prepare('SELECT sso_uid FROM users WHERE id = ?').get(t3Id);
        const adminRow = inspect1.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").get();
        const t2Row = inspect1.prepare("SELECT id FROM users WHERE username = 'teacher_two'").get();
        inspect1.close();
        assert.equal(t3Before.sso_uid, null, 'Unbound SSO attempt must not auto-bind sso_uid');

        // Binding an admin user is rejected with 403
        const adminBind = await requestApi(baseUrl, `/api/admin/users/${encodeURIComponent(adminRow.id)}/sso-binding`, {
            method: 'PUT',
            headers: { Cookie: adminCookieHeader },
            body: { ssoUid: 'uid_admin_forbidden' }
        });
        assert.equal(adminBind.status, 403);

        // Binding duplicate UID already held by teacher_one is rejected with 409
        const dupBind = await requestApi(baseUrl, `/api/admin/users/${encodeURIComponent(t3Id)}/sso-binding`, {
            method: 'PUT',
            headers: { Cookie: adminCookieHeader },
            body: { ssoUid: 'uid_teacher_one' }
        });
        assert.equal(dupBind.status, 409);

        // Valid admin binding succeeds & appears in /api/admin/users
        const okBind = await requestApi(baseUrl, `/api/admin/users/${encodeURIComponent(t3Id)}/sso-binding`, {
            method: 'PUT',
            headers: { Cookie: adminCookieHeader },
            body: { ssoUid: 'uid_teacher_three' }
        });
        assert.equal(okBind.status, 200);
        assert.equal(okBind.body.ssoUid, 'uid_teacher_three');

        const usersAfterBind = await requestApi(baseUrl, '/api/admin/users', { headers: { Cookie: adminCookieHeader } });
        const listedT3 = usersAfterBind.body.users.find((u) => Number(u.id) === Number(t3Id));
        assert.equal(listedT3.sso_uid, 'uid_teacher_three');

        // Authoritative homeroom_catalog sync for teacher_two (keep admin-claimed 2026-0199 class, replace/clear homeroom_catalog)
        const grantBoth = await requestApi(baseUrl, '/api/auth/sso/teacher', {
            method: 'POST',
            body: {
                token: signSsoJwt({
                    sub: 'uid_teacher_two',
                    role: 'teacher',
                    username: 'teacher_two',
                    catalogCodes: ['2026-0199', '2026-0103']
                }, nowSec)
            }
        });
        assert.equal(grantBoth.status, 200);

        const grantEmpty = await requestApi(baseUrl, '/api/auth/sso/teacher', {
            method: 'POST',
            body: {
                token: signSsoJwt({
                    sub: 'uid_teacher_two',
                    role: 'teacher',
                    username: 'teacher_two'
                }, nowSec)
            }
        });
        assert.equal(grantEmpty.status, 200);

        const inspect2 = new Database(dbPath, { readonly: true });
        const staffRows = inspect2.prepare("SELECT role, scope_json FROM school_staff_roles WHERE teacher_id = ? AND role = 'homeroom_catalog'").all(t2Row.id);
        const claimedClass = inspect2.prepare('SELECT id, catalog_code FROM classes WHERE owner_teacher_id = ?').get(t2Row.id);
        inspect2.close();
        assert.equal(staffRows.length, 0, 'Omitting catalogCodes in SSO must delete stale homeroom_catalog roles');
        assert.ok(claimedClass && claimedClass.catalog_code === '2026-0199', 'Class claimed by teacher_two must stay intact');
    });

    await t.test('35. R3-6: Pre-Stage-1 schema backfill grants PIN to 1-class students only, never multi-class accounts', async () => {
        const tmplDb = new Database(':memory:');
        ensureSchema(tmplDb);
        const ddlRows = tmplDb.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN ('users', 'classes', 'student_accounts', 'class_enrollments', 'deployment_settings')").all();
        tmplDb.close();

        const preStage1Db = new Database(':memory:');
        preStage1Db.pragma('foreign_keys = ON');
        for (const row of ddlRows) {
            let sql = row.sql;
            if (row.name === 'class_enrollments') {
                sql = sql
                    .replace(/,\s*pin_hash\s+[^,)]+/i, '')
                    .replace(/,\s*must_change_pin\s+[^,)]+/i, '');
            }
            preStage1Db.exec(sql);
        }

        preStage1Db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 't_mig', ?, 'user')").run(hashPassword('Pass1234'));
        preStage1Db.prepare("INSERT INTO classes (id, owner_teacher_id, title) VALUES ('c1', 1, '高一1班')").run();
        preStage1Db.prepare("INSERT INTO classes (id, owner_teacher_id, title) VALUES ('c2', 1, '高一2班')").run();

        const pinSingleHash = hashPassword('1111');
        const pinMultiHash = hashPassword('2222');
        preStage1Db.prepare("INSERT INTO student_accounts (id, name, student_no, pin_hash, must_change_pin) VALUES ('sa_single', '单班生', 'S1', ?, 0)").run(pinSingleHash);
        preStage1Db.prepare("INSERT INTO student_accounts (id, name, student_no, pin_hash, must_change_pin) VALUES ('sa_multi', '走班生', 'S2', ?, 0)").run(pinMultiHash);
        preStage1Db.prepare("INSERT INTO class_enrollments (id, class_id, student_account_id, profile_json) VALUES ('e_single_1', 'c1', 'sa_single', '{\"legacyId\":\"k1\"}')").run();
        preStage1Db.prepare("INSERT INTO class_enrollments (id, class_id, student_account_id, profile_json) VALUES ('e_multi_1', 'c1', 'sa_multi', '{\"legacyId\":\"k2a\"}')").run();
        preStage1Db.prepare("INSERT INTO class_enrollments (id, class_id, student_account_id, profile_json) VALUES ('e_multi_2', 'c2', 'sa_multi', '{\"legacyId\":\"k2b\"}')").run();

        ensureSchema(preStage1Db);

        const singleEnr = preStage1Db.prepare("SELECT pin_hash, must_change_pin FROM class_enrollments WHERE id = 'e_single_1'").get();
        const multiEnrs = preStage1Db.prepare("SELECT id, pin_hash, must_change_pin FROM class_enrollments WHERE student_account_id = 'sa_multi' ORDER BY id").all();
        assert.equal(singleEnr.pin_hash, pinSingleHash);
        assert.equal(singleEnr.must_change_pin, 0);
        assert.equal(multiEnrs.length, 2);
        for (const enr of multiEnrs) {
            assert.equal(enr.pin_hash, null, 'Multi-class enrollment must NOT inherit shared account pin_hash');
            assert.equal(enr.must_change_pin, 1);
        }
        preStage1Db.close();
    });

    await t.test('36. R3-7: Revert pre-validation for missing/non-applied/partial batches and idempotent full-batch re-revert', async () => {
        const zwLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: enrollmentsByName['张伟'], pin: '5678' }
        });
        assert.equal(zwLogin.status, 200);
        const zwCookie = toCookieHeader({ cm_student_token: zwLogin.cookies.cm_student_token });

        const wfId = enrollmentsByName['王芳'];
        const lmId = enrollmentsByName['李敏'];

        const adjBatch1 = await requestApi(baseUrl, '/api/student/officer/points/adjust', {
            method: 'POST',
            headers: { Cookie: zwCookie },
            body: {
                roleId: regressRoleId,
                targetEnrollmentIds: [wfId, lmId],
                delta: 2,
                category: '纪律',
                scene: '班级',
                reason: 'R3-7整批撤回校验'
            }
        });
        assert.equal(adjBatch1.status, 200);
        assert.equal(adjBatch1.body.entries.length, 2);
        const b1Id = adjBatch1.body.batchId;
        const b1Entry1 = adjBatch1.body.entries[0].id;
        const b1Entry2 = adjBatch1.body.entries[1].id;

        const inspectDb = new Database(dbPath, { readonly: true });
        const nonAppliedRow = inspectDb.prepare("SELECT id, status FROM point_ledger WHERE class_id = ? AND status IN ('pending_approval', 'rejected') ORDER BY rowid DESC LIMIT 1").get(classId);
        const wfSnap1 = inspectDb.prepare('SELECT zizai, balance FROM class_enrollments WHERE id = ?').get(wfId);
        const lmSnap1 = inspectDb.prepare('SELECT zizai, balance FROM class_enrollments WHERE id = ?').get(lmId);
        inspectDb.close();
        assert.ok(nonAppliedRow && nonAppliedRow.id, 'Expected a pending_approval or rejected ledger row from earlier approval tests');

        // Missing ID mixed with applied ID -> 404 LEDGER_NOT_FOUND, zero mutation
        const missingMix = await requestApi(baseUrl, '/api/teacher/ledger/revert', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { ledgerIds: [b1Entry1, 'nonexistent_ledger_id_r3'] }
        });
        assert.equal(missingMix.status, 404);
        assert.equal(missingMix.body.code, 'LEDGER_NOT_FOUND');

        // Non-applied (pending/rejected) ID mixed with applied ID -> 409 LEDGER_INVALID_STATUS, zero mutation
        const invalidStatusMix = await requestApi(baseUrl, '/api/teacher/ledger/revert', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { ledgerIds: [b1Entry1, nonAppliedRow.id] }
        });
        assert.equal(invalidStatusMix.status, 409);
        assert.equal(invalidStatusMix.body.code, 'LEDGER_INVALID_STATUS');

        const inspectAfterRejects = new Database(dbPath, { readonly: true });
        assert.equal(inspectAfterRejects.prepare('SELECT status, reverted_by_id FROM point_ledger WHERE id = ?').get(b1Entry1).status, 'applied');
        assert.equal(inspectAfterRejects.prepare('SELECT zizai FROM class_enrollments WHERE id = ?').get(wfId).zizai, wfSnap1.zizai);
        inspectAfterRejects.close();

        // First full-batch revert succeeds; repeating same full-batch revert is idempotent (no double reversal)
        const revFull1 = await requestApi(baseUrl, '/api/teacher/ledger/revert', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { batchId: b1Id }
        });
        assert.equal(revFull1.status, 200);

        const revFull2 = await requestApi(baseUrl, '/api/teacher/ledger/revert', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { batchId: b1Id }
        });
        assert.equal(revFull2.status, 200);
        assert.equal(revFull2.body.alreadyReverted, true);
        assert.equal(revFull2.body.idempotent, true);

        const inspectAfterIdem = new Database(dbPath, { readonly: true });
        assert.equal(inspectAfterIdem.prepare('SELECT zizai FROM class_enrollments WHERE id = ?').get(wfId).zizai, wfSnap1.zizai - 2);
        assert.equal(inspectAfterIdem.prepare('SELECT zizai FROM class_enrollments WHERE id = ?').get(lmId).zizai, lmSnap1.zizai - 2);
        assert.ok(inspectAfterIdem.prepare('SELECT reverted_by_id FROM point_ledger WHERE id = ?').get(b1Entry2).reverted_by_id);
        inspectAfterIdem.close();

        // Partial-reverted batch fails with 409 LEDGER_INVALID_STATUS atomically
        const adjBatch2 = await requestApi(baseUrl, '/api/student/officer/points/adjust', {
            method: 'POST',
            headers: { Cookie: zwCookie },
            body: {
                roleId: regressRoleId,
                targetEnrollmentIds: [wfId, lmId],
                delta: 1,
                category: '纪律',
                scene: '班级',
                reason: 'R3-7部分撤回后整批失败测试'
            }
        });
        assert.equal(adjBatch2.status, 200);
        const b2Id = adjBatch2.body.batchId;
        const b2Entry1 = adjBatch2.body.entries[0].id;
        const b2Entry2 = adjBatch2.body.entries[1].id;

        const revSingle = await requestApi(baseUrl, '/api/teacher/ledger/revert', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { ledgerIds: [b2Entry1] }
        });
        assert.equal(revSingle.status, 200);

        const partialBatchRev = await requestApi(baseUrl, '/api/teacher/ledger/revert', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { batchId: b2Id }
        });
        assert.equal(partialBatchRev.status, 409);
        assert.equal(partialBatchRev.body.code, 'LEDGER_INVALID_STATUS');

        const inspectPartial = new Database(dbPath, { readonly: true });
        const b2E2After = inspectPartial.prepare('SELECT status, reverted_by_id FROM point_ledger WHERE id = ?').get(b2Entry2);
        inspectPartial.close();
        assert.equal(b2E2After.status, 'applied');
        assert.equal(b2E2After.reverted_by_id, null);

        const termModuleSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/teacher/terminals-module.js'), 'utf8');
        assert.match(termModuleSrc, /blockedBatchIds/);
        assert.match(termModuleSrc, /delete\s+batchCounts\[bid\]/);
    });

    await t.test('37. R4: Exam import duplicate-name & studentNo guards, mixed revert nonexistent batchId, and server batchCanRevertAll', async () => {
        const { resolveExamImportRows } = require('../public/exam-archives-module');

        // A. Exam import disambiguation & duplicate blocking
        const mockRoster = [
            { id: 'stu_lm1', name: '李明', studentNo: 'S301' },
            { id: 'stu_lm2', name: '李明', studentNo: 'S302' },
            { id: 'stu_uniq', name: '赵六', studentNo: 'S303' }
        ];

        const ambigNoStudentNo = resolveExamImportRows([
            { '姓名': '李明', '总分(赋分)': 610 },
            { '姓名': '李明', '总分(赋分)': 480 }
        ], mockRoster);
        assert.equal(ambigNoStudentNo.conflictErrors.length, 2, 'Duplicate student names without studentNo must be rejected cleanly');
        assert.equal(ambigNoStudentNo.importedCount, 0);

        const disambigByStudentNo = resolveExamImportRows([
            { '姓名': '李明', '学号': 'S301', '总分(赋分)': 610, '总分(班级排名)': 1, '总分(年级排名)': 8 },
            { '姓名': '李明', '学号': 'S302', '总分(赋分)': 480, '总分(班级排名)': 20, '总分(年级排名)': 210 }
        ], mockRoster);
        assert.equal(disambigByStudentNo.conflictErrors.length, 0);
        assert.equal(disambigByStudentNo.importedCount, 2);
        assert.equal(disambigByStudentNo.records.stu_lm1.totalAssigned, 610);
        assert.equal(disambigByStudentNo.records.stu_lm2.totalAssigned, 480);

        const mismatchNameNo = resolveExamImportRows([
            { '姓名': '李明二号', '学号': 'S301', '总分(赋分)': 600 }
        ], mockRoster);
        assert.equal(mismatchNameNo.conflictErrors.length, 1);

        const dupSameStudent = resolveExamImportRows([
            { '姓名': '赵六', '学号': 'S303', '总分(赋分)': 550 },
            { '姓名': '赵六', '学号': 'S303', '总分(赋分)': 560 }
        ], mockRoster);
        assert.equal(dupSameStudent.conflictErrors.length, 1);

        const legacyUniqueOk = resolveExamImportRows([
            { '姓名': '赵六', '总分(赋分)': 555 }
        ], mockRoster);
        assert.equal(legacyUniqueOk.conflictErrors.length, 0);
        assert.equal(legacyUniqueOk.records.stu_uniq.totalAssigned, 555);

        // B. Mixed revert with valid ledgerIds + nonexistent batchId must fail atomically with 404 LEDGER_NOT_FOUND
        const zwLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: enrollmentsByName['张伟'], pin: '5678' }
        });
        assert.equal(zwLogin.status, 200);
        const zwCookie = toCookieHeader({ cm_student_token: zwLogin.cookies.cm_student_token });

        const wfId = enrollmentsByName['王芳'];
        const lmId = enrollmentsByName['李敏'];
        const cxId = enrollmentsByName['陈新'];

        const adjSingle = await requestApi(baseUrl, '/api/student/officer/points/adjust', {
            method: 'POST',
            headers: { Cookie: zwCookie },
            body: {
                roleId: regressRoleId,
                targetEnrollmentIds: [wfId],
                delta: 1,
                category: '纪律',
                scene: '班级',
                reason: 'R4混合无效batchId原子性验证'
            }
        });
        assert.equal(adjSingle.status, 200);
        const r4RowId = adjSingle.body.entries[0].id;

        const snapBefore = new Database(dbPath, { readonly: true });
        const wfBefore = snapBefore.prepare('SELECT zizai, balance FROM class_enrollments WHERE id = ?').get(wfId);
        snapBefore.close();

        const mixedNonexistentBatch = await requestApi(baseUrl, '/api/teacher/ledger/revert', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { ledgerIds: [r4RowId], batchId: 'nonexistent_batch_r4' }
        });
        assert.equal(mixedNonexistentBatch.status, 404);
        assert.equal(mixedNonexistentBatch.body.code, 'LEDGER_NOT_FOUND');

        const snapAfter = new Database(dbPath, { readonly: true });
        assert.equal(snapAfter.prepare('SELECT status, reverted_by_id FROM point_ledger WHERE id = ?').get(r4RowId).status, 'applied');
        assert.equal(snapAfter.prepare('SELECT zizai FROM class_enrollments WHERE id = ?').get(wfId).zizai, wfBefore.zizai);
        snapAfter.close();

        // C. Server-authoritative batchCanRevertAll reflects non-applied/rejected rows in the same batch
        const createApprRole = await requestApi(baseUrl, '/api/teacher/roles', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: {
                name: 'R4审核测试岗',
                approvalRequired: true,
                capabilities: {
                    canAdjustPoints: true,
                    allowedCategories: ['纪律'],
                    allowedScenes: ['班级'],
                    minDelta: -5,
                    maxDelta: 5,
                    dailyLimit: 20
                },
                memberEnrollmentIds: [enrollmentsByName['张伟']]
            }
        });
        assert.equal(createApprRole.status, 200);
        const apprRoleId = createApprRole.body.role.id;

        const mixedPending = await requestApi(baseUrl, '/api/student/officer/points/adjust', {
            method: 'POST',
            headers: { Cookie: zwCookie },
            body: {
                roleId: apprRoleId,
                targetEnrollmentIds: [lmId, wfId, cxId],
                delta: 1,
                category: '纪律',
                scene: '班级',
                reason: 'R4混合审批批次测试'
            }
        });
        assert.equal(mixedPending.status, 200);
        assert.equal(mixedPending.body.queuedForApproval, true);
        assert.equal(mixedPending.body.entries.length, 3);
        const mixedBatchId = mixedPending.body.batchId;

        const appTwo = await requestApi(baseUrl, '/api/teacher/ledger/approve', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { ledgerIds: [mixedPending.body.entries[0].id, mixedPending.body.entries[1].id] }
        });
        assert.equal(appTwo.status, 200);

        const rejOne = await requestApi(baseUrl, '/api/teacher/ledger/reject', {
            method: 'POST',
            headers: { Cookie: teacherCookieHeader },
            body: { ledgerIds: [mixedPending.body.entries[2].id], reason: '测试驳回一条' }
        });
        assert.equal(rejOne.status, 200);

        const fullApplied = await requestApi(baseUrl, '/api/student/officer/points/adjust', {
            method: 'POST',
            headers: { Cookie: zwCookie },
            body: {
                roleId: regressRoleId,
                targetEnrollmentIds: [lmId, wfId],
                delta: 1,
                category: '纪律',
                scene: '班级',
                reason: 'R4完整生效批次测试'
            }
        });
        assert.equal(fullApplied.status, 200);
        const fullBatchId = fullApplied.body.batchId;

        const recentRes = await requestApi(baseUrl, '/api/teacher/ledger/officer-recent?limit=120', {
            headers: { Cookie: teacherCookieHeader }
        });
        assert.equal(recentRes.status, 200);
        const mixedVisible = recentRes.body.entries.filter((e) => e.batchId === mixedBatchId);
        assert.equal(mixedVisible.length, 2, 'officer-recent lists the 2 applied entries');
        for (const item of mixedVisible) {
            assert.equal(item.batchTotalCount, 3);
            assert.equal(item.batchAppliedCount, 2);
            assert.equal(item.batchCanRevertAll, false, 'Partially rejected batch must expose batchCanRevertAll: false');
        }

        const fullVisible = recentRes.body.entries.filter((e) => e.batchId === fullBatchId);
        assert.equal(fullVisible.length, 2);
        for (const item of fullVisible) {
            assert.equal(item.batchTotalCount, 2);
            assert.equal(item.batchAppliedCount, 2);
            assert.equal(item.batchCanRevertAll, true);
        }

        // D. End-to-end V1->V2 migration with colliding same-name studentNo + numeric 0 studentNo -> exam import & DB storage
        const { LEGACY_SCHEMA_SQL } = require('../database/schema');
        const { migrateDatabaseV1ToV2, verifyV1ToV2Migration } = require('../kernel/migrate-v1-to-v2');
        const migExamDb = new Database(':memory:');
        migExamDb.pragma('foreign_keys = ON');
        migExamDb.exec(LEGACY_SCHEMA_SQL);
        migExamDb.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'admin', ?, 'admin')")
            .run(hashPassword('AdminPass123'));
        migExamDb.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (2, 't_mig_r5', ?, 'user')")
            .run(hashPassword('Pass1234'));
        migExamDb.prepare('INSERT INTO class_data (user_id, data_key, data_value) VALUES (?, ?, ?)').run(
            2,
            'students',
            JSON.stringify([
                { id: 'stu_lm_a', name: '李明', studentNo: 'S301', zizai: 10, penalty: 0, balance: 10 },
                { id: 'stu_lm_b', name: '李明', studentNo: 'S301', zizai: 8, penalty: 0, balance: 8 },
                { id: 'stu_zero', name: '零号生', studentNo: 0, zizai: 5, penalty: 0, balance: 5 }
            ])
        );
        migExamDb.prepare('INSERT INTO class_data (user_id, data_key, data_value) VALUES (?, ?, ?)').run(
            2,
            '__meta',
            JSON.stringify({ updatedAt: 1000 })
        );

        migrateDatabaseV1ToV2(migExamDb, { mode: 'school', schoolName: '复核测试中学' });
        assert.equal(verifyV1ToV2Migration(migExamDb).ok, true);

        const migratedStudents = readStudents(migExamDb, 'cls_u2');
        const blockedConflictImport = resolveExamImportRows([
            { '姓名': '李明', '学号': 'S301', '总分(赋分)': 480 }
        ], migratedStudents);
        assert.equal(blockedConflictImport.conflictErrors.length, 1, 'Importing Excel score against unresolved legacyConflictStudentNo must block');
        assert.equal(blockedConflictImport.importedCount, 0);

        const zeroStudentImport = resolveExamImportRows([
            { '姓名': '零号生', '学号': 0, '总分(赋分)': 520, '总分(班级排名)': 4, '总分(年级排名)': 30 }
        ], migratedStudents);
        assert.equal(zeroStudentImport.conflictErrors.length, 0);
        assert.equal(zeroStudentImport.importedCount, 1);
        assert.equal(zeroStudentImport.records.stu_zero.totalAssigned, 520);

        writeExamArchives(migExamDb, 'cls_u2', {
            version: 1,
            exams: [{
                id: 'ex_r5_zero',
                name: 'R5零号与重号隔离考卷',
                ts: Date.now(),
                records: zeroStudentImport.records,
                ranks: zeroStudentImport.ranks
            }],
            latestExamId: 'ex_r5_zero'
        });

        const storedScores = migExamDb.prepare(`
            SELECT es.student_key, sa.name
            FROM exam_scores es
            INNER JOIN class_enrollments ce ON ce.id = es.enrollment_id
            INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
            WHERE es.class_id = 'cls_u2'
        `).all();
        assert.equal(storedScores.length, 1);
        assert.equal(storedScores[0].student_key, 'stu_zero');
        assert.equal(storedScores[0].name, '零号生');
        migExamDb.close();
    });

    await t.test('38. R15: Idempotency replay & 409 mismatch, /teacher/ CSS path, pairing lockout & SIGTERM SSE exit', async () => {
        const teacherPage = await requestApi(baseUrl, '/teacher/');
        assert.equal(teacherPage.status, 200);
        assert.ok(teacherPage.text.includes('href="/styles.css"'), '/teacher/ must reference root-relative /styles.css');

        const zwLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: enrollmentsByName['张伟'], pin: '5678' }
        });
        const zwCookie = toCookieHeader({ cm_student_token: zwLogin.cookies.cm_student_token });
        const lmLogin = await requestApi(baseUrl, '/api/student/auth/login', {
            method: 'POST',
            body: { classId, enrollmentId: enrollmentsByName['李敏'], pin: '2468' }
        });
        const lmCookie = toCookieHeader({ cm_student_token: lmLogin.cookies.cm_student_token });

        // Officer adjust idempotency replay & 409 conflict
        const offKey = `off_idem_${Date.now()}`;
        const off1 = await requestApi(baseUrl, '/api/student/officer/points/adjust', {
            method: 'POST',
            headers: { Cookie: zwCookie, 'Idempotency-Key': offKey },
            body: {
                roleId: regressRoleId,
                targetEnrollmentIds: [enrollmentsByName['王芳']],
                delta: 2,
                category: '纪律',
                scene: '班级',
                reason: '幂等验证R15'
            }
        });
        assert.equal(off1.status, 200);
        const offReplay = await requestApi(baseUrl, '/api/student/officer/points/adjust', {
            method: 'POST',
            headers: { Cookie: zwCookie, 'Idempotency-Key': offKey },
            body: {
                roleId: regressRoleId,
                targetEnrollmentIds: [enrollmentsByName['王芳']],
                delta: 2,
                category: '纪律',
                scene: '班级',
                reason: '幂等验证R15'
            }
        });
        assert.equal(offReplay.status, 200);
        assert.equal(offReplay.body.replayed, true);
        const offConflict = await requestApi(baseUrl, '/api/student/officer/points/adjust', {
            method: 'POST',
            headers: { Cookie: zwCookie, 'Idempotency-Key': offKey },
            body: {
                roleId: regressRoleId,
                targetEnrollmentIds: [enrollmentsByName['王芳']],
                delta: 3,
                category: '纪律',
                scene: '班级',
                reason: '参数被篡改'
            }
        });
        assert.equal(offConflict.status, 409);
        assert.equal(offConflict.body.code, 'IDEMPOTENCY_KEY_CONFLICT');

        // Treasure redeem idempotency replay & 409 conflict
        const redKey = `red_idem_${Date.now()}`;
        const red1 = await requestApi(baseUrl, '/api/student/treasures/redeem', {
            method: 'POST',
            headers: { Cookie: zwCookie, 'Idempotency-Key': redKey },
            body: { itemId: 't_hw_free' }
        });
        assert.equal(red1.status, 200);
        const balAfterRed1 = red1.body.balance;
        const redReplay = await requestApi(baseUrl, '/api/student/treasures/redeem', {
            method: 'POST',
            headers: { Cookie: zwCookie, 'Idempotency-Key': redKey },
            body: { itemId: 't_hw_free' }
        });
        assert.equal(redReplay.status, 200);
        assert.equal(redReplay.body.replayed, true);
        assert.equal(redReplay.body.balance, balAfterRed1);
        const redConflict = await requestApi(baseUrl, '/api/student/treasures/redeem', {
            method: 'POST',
            headers: { Cookie: zwCookie, 'Idempotency-Key': redKey },
            body: { itemId: 't_other' }
        });
        assert.equal(redConflict.status, 409);
        assert.equal(redConflict.body.code, 'IDEMPOTENCY_KEY_CONFLICT');

        // Pet care idempotency replay & 409 conflict
        const petKey = `pet_idem_${Date.now()}`;
        const pet1 = await requestApi(baseUrl, '/api/student/pet/care', {
            method: 'POST',
            headers: { Cookie: lmCookie, 'Idempotency-Key': petKey },
            body: { action: 'buy', itemId: 'daily_feed' }
        });
        assert.equal(pet1.status, 200);
        const balAfterPet1 = pet1.body.balance;
        const petReplay = await requestApi(baseUrl, '/api/student/pet/care', {
            method: 'POST',
            headers: { Cookie: lmCookie, 'Idempotency-Key': petKey },
            body: { action: 'buy', itemId: 'daily_feed' }
        });
        assert.equal(petReplay.status, 200);
        assert.equal(petReplay.body.replayed, true);
        assert.equal(petReplay.body.balance, balAfterPet1);
        const petConflict = await requestApi(baseUrl, '/api/student/pet/care', {
            method: 'POST',
            headers: { Cookie: lmCookie, 'Idempotency-Key': petKey },
            body: { action: 'buy', itemId: 'play_ball' }
        });
        assert.equal(petConflict.status, 409);
        assert.equal(petConflict.body.code, 'IDEMPOTENCY_KEY_CONFLICT');

        // Kiosk pairing rate limiter: 8 failed codes trigger 429 PAIRING_RATE_LIMITED
        for (let i = 0; i < 7; i += 1) {
            const pFail = await requestApi(baseUrl, '/api/kiosk/pair', {
                method: 'POST',
                body: { code: `00000${i}` }
            });
            assert.equal(pFail.status, 400);
        }
        const pLock8 = await requestApi(baseUrl, '/api/kiosk/pair', {
            method: 'POST',
            body: { code: '000009' }
        });
        assert.equal(pLock8.status, 400);
        const pBlocked9 = await requestApi(baseUrl, '/api/kiosk/pair', {
            method: 'POST',
            body: { code: '000008' }
        });
        assert.equal(pBlocked9.status, 429);
        assert.equal(pBlocked9.body.code, 'PAIRING_RATE_LIMITED');

        // Finally verify graceful SIGTERM exit even with an open SSE client
        const liveSseAbort = new AbortController();
        const liveSseRes = await fetch(`${baseUrl}/api/kiosk/events`, {
            headers: { Cookie: kioskCookieHeader },
            signal: liveSseAbort.signal
        });
        assert.equal(liveSseRes.status, 200);
        const exitInfo = await stopServerGracefully(serverProc);
        serverShutdownVerified = true;
        assert.equal(exitInfo.code, 0, 'Server must exit cleanly with code 0 on SIGTERM even with open SSE clients');
        liveSseAbort.abort();
    });
});
