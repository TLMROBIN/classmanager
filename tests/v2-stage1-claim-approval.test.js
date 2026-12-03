const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const Database = require('better-sqlite3');
const jwt = require('jsonwebtoken');

const { ensureSchema } = require('../database/schema');
const { hashPassword } = require('../utils/password');
const { ensureOfficialPluginCatalog } = require('../kernel/plugins');
const { ensureDeploymentSettings } = require('../kernel/auth-adapter');

const ROOT_DIR = path.resolve(__dirname, '..');
const SERVER_SCRIPT = path.join(ROOT_DIR, 'server.js');
const SSO_SECRET = 'claim-approval-sso-shared-secret-min-32-chars';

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
    return { status: res.status, body: json, cookies, headers: res.headers };
};

const cookieOf = (res) => `cm_access_token=${res.cookies.cm_access_token}`;

const signSso = (payload) => {
    const nowSec = Math.floor(Date.now() / 1000);
    return jwt.sign({
        iss: 'campus-idp',
        aud: 'classmanager',
        iat: nowSec,
        exp: nowSec + 120,
        jti: `jti_${crypto.randomBytes(8).toString('hex')}`,
        ...payload
    }, SSO_SECRET, { algorithm: 'HS256' });
};

test('Class claim approval & SSO teacher bind-by-password', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-claim-test-'));
    const dbPath = path.join(tmpDir, 'claim.db');
    const backupDir = path.join(tmpDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });

    {
        const db = new Database(dbPath);
        db.pragma('journal_mode = WAL');
        db.pragma('foreign_keys = ON');
        ensureSchema(db);
        ensureOfficialPluginCatalog(db);
        ensureDeploymentSettings(db);
        db.prepare("INSERT INTO users (username, password_hash, role, email) VALUES ('admin', ?, 'admin', 'a@s.test')")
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
            JWT_SECRET: 'claim-approval-jwt-secret-must-exceed-32-chars',
            AUTH_COOKIE_SECURE: 'false',
            CLASSMANAGER_DB_PATH: dbPath,
            CLASSMANAGER_BACKUP_DIR: backupDir
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    proc.stderr.on('data', (c) => stderr.push(c.toString()));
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
        if (proc.exitCode !== null) throw new Error(`server exited:\n${stderr.join('')}`);
        try { if ((await fetch(`${baseUrl}/api/health`)).ok) break; } catch (_) {}
        await sleep(120);
    }

    // 1.x 老用户：个人模式下注册的教师账号（此时 users.role = 'user'，各自已有班级）
    const regA = await request(baseUrl, '/api/auth/register', { method: 'POST', body: { username: 'old_teacher_a', password: 'PassA12345', email: 'a1@s.test' } });
    const regB = await request(baseUrl, '/api/auth/register', { method: 'POST', body: { username: 'old_teacher_b', password: 'PassB12345', email: 'b1@s.test' } });
    assert.equal(regA.status, 200);
    assert.equal(regB.status, 200);
    const cookieA = cookieOf(regA);
    const cookieB = cookieOf(regB);

    const adminLogin = await request(baseUrl, '/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'AdminPass123' } });
    const adminCookie = cookieOf(adminLogin);

    // 切换校园模式 + 开启统一认证 + 建立班级目录
    const dep = await request(baseUrl, '/api/admin/deployment', {
        method: 'PUT',
        headers: { Cookie: adminCookie },
        body: {
            mode: 'school',
            schoolName: '测试中学',
            sso: { enabled: true, protocol: 'signed_token', issuer: 'campus-idp', audience: 'classmanager', sharedSecret: SSO_SECRET, autoProvisionTeachers: false }
        }
    });
    assert.equal(dep.status, 200);
    const cat = await request(baseUrl, '/api/admin/catalog', {
        method: 'POST',
        headers: { Cookie: adminCookie },
        body: { items: [
            { catalogCode: 'C-701', gradeName: '七年级', className: '1班', displayName: '七年级1班' },
            { catalogCode: 'C-702', gradeName: '七年级', className: '2班', displayName: '七年级2班' }
        ] }
    });
    assert.equal(cat.status, 200);

    await t.test('claim requires original account password, unauthorized teachers file a request', async () => {
        const noPwd = await request(baseUrl, '/api/teacher/class/claim', { method: 'POST', headers: { Cookie: cookieA }, body: { catalogCode: 'C-701' } });
        assert.equal(noPwd.status, 400);
        assert.equal(noPwd.body.code, 'CLAIM_PASSWORD_REQUIRED');

        const wrongPwd = await request(baseUrl, '/api/teacher/class/claim', { method: 'POST', headers: { Cookie: cookieA }, body: { catalogCode: 'C-701', password: 'nope' } });
        assert.equal(wrongPwd.status, 403);
        assert.equal(wrongPwd.body.code, 'CLAIM_PASSWORD_INVALID');

        const ok = await request(baseUrl, '/api/teacher/class/claim', { method: 'POST', headers: { Cookie: cookieA }, body: { catalogCode: 'C-701', password: 'PassA12345', note: '七1班班主任' } });
        assert.equal(ok.status, 202);
        assert.equal(ok.body.code, 'CLAIM_PENDING_APPROVAL');

        const mine = await request(baseUrl, '/api/teacher/class/claim-request', { headers: { Cookie: cookieA } });
        assert.equal(mine.body.request.status, 'pending');
        assert.equal(mine.body.request.catalogCode, 'C-701');

        // 班级尚未被认领：学生统一认证仍提示班级尚未开通
        const stu = await request(baseUrl, '/api/student/auth/sso', {
            method: 'POST',
            body: { token: signSso({ sub: 'uid_stu1', role: 'student', catalogCode: 'C-701', studentNo: 'S1', name: '学生甲' }) }
        });
        assert.equal(stu.status, 404);
        assert.equal(stu.body.code, 'CLASS_NOT_CLAIMED');

        // 非管理员不能审批
        const forged = await request(baseUrl, `/api/admin/claim-requests/${ok.body.requestId}/approve`, { method: 'POST', headers: { Cookie: cookieA }, body: {} });
        assert.ok([401, 403].includes(forged.status));
    });

    await t.test('admin approves: class bound to catalog, student SSO no longer reports unclaimed', async () => {
        const list = await request(baseUrl, '/api/admin/claim-requests?status=pending', { headers: { Cookie: adminCookie } });
        assert.equal(list.status, 200);
        assert.equal(list.body.requests.length, 1);
        assert.equal(list.body.requests[0].username, 'old_teacher_a');

        const approve = await request(baseUrl, `/api/admin/claim-requests/${list.body.requests[0].id}/approve`, { method: 'POST', headers: { Cookie: adminCookie }, body: {} });
        assert.equal(approve.status, 200);

        const again = await request(baseUrl, `/api/admin/claim-requests/${list.body.requests[0].id}/approve`, { method: 'POST', headers: { Cookie: adminCookie }, body: {} });
        assert.equal(again.status, 409);

        const catView = await request(baseUrl, '/api/teacher/catalog', { headers: { Cookie: cookieA } });
        const mine = catView.body.catalog.find((c) => c.catalogCode === 'C-701');
        assert.equal(mine.claimedByMe, true);

        const stu = await request(baseUrl, '/api/student/auth/sso', {
            method: 'POST',
            body: { token: signSso({ sub: 'uid_stu1', role: 'student', catalogCode: 'C-701', studentNo: 'S1', name: '学生甲' }) }
        });
        assert.notEqual(stu.body?.code, 'CLASS_NOT_CLAIMED');

        // 其他老师不能再申请同一目录
        const dup = await request(baseUrl, '/api/teacher/class/claim', { method: 'POST', headers: { Cookie: cookieB }, body: { catalogCode: 'C-701', password: 'PassB12345' } });
        assert.equal(dup.status, 409);
    });

    await t.test('admin can reject a request and teacher sees the result', async () => {
        const req = await request(baseUrl, '/api/teacher/class/claim', { method: 'POST', headers: { Cookie: cookieB }, body: { catalogCode: 'C-702', password: 'PassB12345' } });
        assert.equal(req.status, 202);
        const rej = await request(baseUrl, `/api/admin/claim-requests/${req.body.requestId}/reject`, { method: 'POST', headers: { Cookie: adminCookie }, body: { note: '请先与教务确认' } });
        assert.equal(rej.status, 200);
        const mine = await request(baseUrl, '/api/teacher/class/claim-request', { headers: { Cookie: cookieB } });
        assert.equal(mine.body.request.status, 'rejected');
        assert.equal(mine.body.request.reviewNote, '请先与教务确认');
        const stu = await request(baseUrl, '/api/student/auth/sso', {
            method: 'POST',
            body: { token: signSso({ sub: 'uid_stu2', role: 'student', catalogCode: 'C-702', studentNo: 'S2', name: '学生乙' }) }
        });
        assert.equal(stu.body.code, 'CLASS_NOT_CLAIMED');
    });

    await t.test('unbound SSO teacher merges into legacy account by verifying its password', async () => {
        const first = await request(baseUrl, '/api/auth/sso/teacher', {
            method: 'POST',
            body: { token: signSso({ sub: 'uid_teacher_b', role: 'teacher', name: '乙老师' }) }
        });
        assert.equal(first.status, 404);
        assert.equal(first.body.code, 'SSO_TEACHER_NOT_BOUND');
        assert.ok(first.body.bindTicket);
        const ticket = first.body.bindTicket;

        const wrong = await request(baseUrl, '/api/auth/sso/teacher/bind', { method: 'POST', body: { ticket, username: 'old_teacher_b', password: 'bad' } });
        assert.equal(wrong.status, 401);
        assert.equal(wrong.cookies.cm_access_token, undefined);

        // 不能借此绑定管理员账号
        const adminTry = await request(baseUrl, '/api/auth/sso/teacher/bind', { method: 'POST', body: { ticket, username: 'admin', password: 'AdminPass123' } });
        assert.equal(adminTry.status, 401);

        const forgedTicket = await request(baseUrl, '/api/auth/sso/teacher/bind', { method: 'POST', body: { ticket: 'forged.ticket.value', username: 'old_teacher_b', password: 'PassB12345' } });
        assert.equal(forgedTicket.status, 401);
        assert.equal(forgedTicket.body.code, 'SSO_BIND_TICKET_INVALID');

        const good = await request(baseUrl, '/api/auth/sso/teacher/bind', { method: 'POST', body: { ticket, username: 'old_teacher_b', password: 'PassB12345' } });
        assert.equal(good.status, 200);
        assert.equal(good.body.user.username, 'old_teacher_b');
        assert.ok(good.cookies.cm_access_token);

        const reuse = await request(baseUrl, '/api/auth/sso/teacher/bind', { method: 'POST', body: { ticket, username: 'old_teacher_b', password: 'PassB12345' } });
        assert.equal(reuse.status, 401);

        const second = await request(baseUrl, '/api/auth/sso/teacher', {
            method: 'POST',
            body: { token: signSso({ sub: 'uid_teacher_b', role: 'teacher', name: '乙老师' }) }
        });
        assert.equal(second.status, 200);
        assert.equal(second.body.user.username, 'old_teacher_b');

        // 同一系统账号不能再被另一个校园账号绑定
        const other = await request(baseUrl, '/api/auth/sso/teacher', {
            method: 'POST',
            body: { token: signSso({ sub: 'uid_someone_else', role: 'teacher' }) }
        });
        const conflict = await request(baseUrl, '/api/auth/sso/teacher/bind', { method: 'POST', body: { ticket: other.body.bindTicket, username: 'old_teacher_b', password: 'PassB12345' } });
        assert.equal(conflict.status, 409);
        assert.equal(conflict.body.code, 'SSO_ACCOUNT_ALREADY_BOUND');
    });
});
