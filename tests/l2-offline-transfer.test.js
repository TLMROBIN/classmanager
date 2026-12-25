const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync, randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { ensureSchema } = require('../database/schema');
const { ensureDeploymentSettings } = require('../kernel/auth-adapter');
const { ensureClassForUser } = require('../kernel/v2-store');
const { ensureOfficialPluginCatalog } = require('../kernel/plugins');
const { hashPassword } = require('../utils/password');

const ROOT = path.resolve(__dirname, '..');
const MARKET = '/api/teacher/market';
const PLUGIN_ID = 'rules.morning-reading';
const PASSWORD = 'SyntheticTestPass123';
const simulationTime = (day, hour = 8) => String(new Date(2026, 11, day, hour).getTime());
const pkg = (version, points) => ({
    apiVersion: 'cm-rule/v1',
    pluginId: PLUGIN_ID,
    version,
    kernelCompat: '^2.0.0',
    name: '早读完成奖励',
    description: version === '1.0.0' ? '教师确认全班完成早读后加一分' : '全班早读奖励调整为三分',
    rules: [{
        id: 'morning',
        name: '早读完成',
        when: { schedule: 'daily@07:30' },
        then: [{ action: 'ledger.adjust', category: '学业', zizai: points, balance: points, reason: '早读完成' }]
    }]
});

async function startInstance(t, directory, mode, issuer, trustedIssuer) {
    await fs.mkdir(directory);
    const dbPath = path.join(directory, 'test.sqlite3');
    const db = new Database(dbPath);
    ensureSchema(db);
    ensureOfficialPluginCatalog(db);
    ensureDeploymentSettings(db, { mode });
    db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('reviewer', ?, 'admin')").run(hashPassword(PASSWORD));
    if (mode === 'school') {
        const result = db.prepare("INSERT INTO users (username, password_hash, role, email) VALUES ('test_teacher', ?, 'user', 'teacher@example.test')").run(hashPassword(PASSWORD));
        ensureClassForUser(db, result.lastInsertRowid);
    }
    db.close();

    const reserver = net.createServer().listen(0, '127.0.0.1');
    await once(reserver, 'listening');
    const port = reserver.address().port;
    await new Promise((resolve, reject) => reserver.close((error) => error ? reject(error) : resolve()));
    const base = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, ['server.js'], {
        cwd: ROOT,
        env: {
            PATH: process.env.PATH,
            TZ: 'Asia/Shanghai',
            PORT: String(port),
            CLASSMANAGER_HOST: '127.0.0.1',
            AUTH_COOKIE_SECURE: 'false',
            CLASSMANAGER_DB_PATH: dbPath,
            CLASSMANAGER_BACKUP_DIR: directory,
            JWT_SECRET: randomBytes(32).toString('hex'),
            CLASSMANAGER_PLUGIN_SIGNING_SECRET: randomBytes(32).toString('hex'),
            CLASSMANAGER_RULE_SIGNING_KEY: issuer.privateKey.export({ type: 'pkcs8', format: 'pem' }),
            ...(trustedIssuer && { CLASSMANAGER_RULE_TRUSTED_KEY: trustedIssuer.publicKey.export({ type: 'spki', format: 'pem' }) })
        },
        stdio: 'ignore'
    });
    t.after(async () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = once(child, 'exit');
        child.kill('SIGTERM');
        const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
        try { await exited; } finally { clearTimeout(timer); }
    });

    for (let attempt = 0; attempt < 150; attempt += 1) {
        assert.equal(child.exitCode, null, `${mode} server stopped during startup`);
        const response = await fetch(`${base}/api/health`).catch(() => null);
        if (response?.ok) return { base, dbPath };
        await delay(50);
    }
    assert.fail(`${mode} server did not become ready`);
}

async function request(instance, url, { body, method = body === undefined ? 'GET' : 'POST', headers = {}, status = 200 } = {}) {
    const response = await fetch(instance.base + url, {
        method,
        headers: { ...(body !== undefined && { 'Content-Type': 'application/json' }), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    const data = await response.json();
    assert.equal(response.status, status, `${method} ${url}: ${data.code || ''} ${data.error || ''}`);
    const cookie = response.headers.getSetCookie().find((entry) => entry.startsWith('cm_access_token='));
    return { data, cookie: cookie?.split(';')[0] };
}

async function teacher(instance, mode) {
    const { cookie } = await request(instance, mode === 'school' ? '/api/auth/login' : '/api/auth/register', {
        body: { username: 'test_teacher', password: PASSWORD, email: 'teacher@example.test' }
    });
    assert.ok(cookie);
    const headers = { Cookie: cookie };
    const call = (url, options = {}) => request(instance, url, { ...options, headers: { ...headers, ...options.headers } }).then(({ data }) => data);
    const { currentClassId: classId } = await call('/api/teacher/classes');
    assert.ok(classId);
    if (mode === 'personal') {
        const setup = await call('/api/teacher/personal/quick-setup', {
            body: { classId, title: '合成个人班', initialStudents: ['合成个人学生'], enabledPlugins: ['official.rules'] }
        });
        assert.equal(setup.createdStudentsCount, 1);
    } else {
        const { token } = await call('/api/maintenance/setup', { body: { password: 'SyntheticMaintenance123' } });
        const data = await call('/api/data');
        await call('/api/data', {
            headers: { 'X-Maintenance-Token': token },
            body: { students: [{ id: 'synthetic-student-a', name: '合成学校学生', zizai: 0, penalty: 0, balance: 0 }], __meta: { baseUpdatedAt: data.__meta?.updatedAt || 0 } }
        });
    }
    return { call, cookie, classId };
}

function snapshot(instance, classId) {
    const db = new Database(instance.dbPath, { readonly: true });
    try {
        return {
            ledger: db.prepare('SELECT * FROM point_ledger WHERE class_id = ? ORDER BY rowid').all(classId),
            storage: db.prepare("SELECT * FROM plugin_storage WHERE class_id = ? AND plugin_id = 'official.rules' ORDER BY storage_key").all(classId)
        };
    } finally {
        db.close();
    }
}

async function runRules(call, day, headers, dryRun = false, hour = 8) {
    return call('/api/teacher/rules/run-scheduled', {
        headers: { ...headers, 'X-Test-Now': simulationTime(day, hour) },
        body: { dryRun }
    });
}

test('independent school and personal instances exchange reviewed L2 rules and preserve manual version locks', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cm-l2-transfer-'));
    const schoolKey = generateKeyPairSync('ed25519');
    const personalKey = generateKeyPairSync('ed25519');
    const school = await startInstance(t, path.join(root, 'school'), 'school', schoolKey);
    const personal = await startInstance(t, path.join(root, 'personal'), 'personal', personalKey, schoolKey);
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const a = await teacher(school, 'school');
    const b = await teacher(personal, 'personal');
    const reviewer = await request(school, '/api/auth/login', { body: { username: 'reviewer', password: PASSWORD } });

    await request(personal, '/api/auth/verify', { headers: { Cookie: a.cookie }, status: 401 });
    const originalA = snapshot(school, a.classId);
    const draftSandbox = await a.call('/api/test-sessions', { body: {} });
    const draftHeaders = { 'X-Test-Session': draftSandbox.sessionId, 'X-Test-Now': simulationTime(1) };
    await a.call('/api/teacher/rules/import-cmrule', { headers: draftHeaders, body: pkg('1.0.0', 1) });
    assert.equal((await runRules(a.call, 1, draftHeaders, true, 7)).results[0].due, false);
    assert.equal((await runRules(a.call, 1, draftHeaders, true)).results[0].matchedStudents.length, 1);
    assert.equal((await runRules(a.call, 1, draftHeaders)).results[0].executedCount, 1);
    assert.deepEqual(snapshot(school, a.classId), originalA);
    await a.call(`/api/test-sessions/${draftSandbox.sessionId}`, { method: 'DELETE' });

    async function reviewAndExport(pack) {
        const pending = await a.call(MARKET + '/submissions', { body: { pkg: pack, targetChannel: 'school_market' }, status: 201 });
        assert.equal(pending.submission.status, 'pending');
        const unavailable = await a.call(`${MARKET}/export/${PLUGIN_ID}?version=${pack.version}`, { status: 404 });
        assert.equal(unavailable.code, 'PLUGIN_NOT_FOUND');
        const listing = await request(school, '/api/admin/market/submissions?status=pending', { headers: { Cookie: reviewer.cookie } });
        const preview = listing.data.submissions.find((submission) => submission.id === pending.submission.id);
        assert.equal(preview.package.rules[0].then[0].zizai, pack.rules[0].then[0].zizai);
        const { data: reviewed } = await request(school, `/api/admin/market/submissions/${pending.submission.id}/review`, {
            headers: { Cookie: reviewer.cookie }, body: { decision: 'approve' }
        });
        assert.equal(reviewed.submission.status, 'approved');
        const exported = await a.call(`${MARKET}/export/${PLUGIN_ID}?version=${pack.version}`);
        assert.match(exported.filename, /\.cmrule\.json$/);
        assert.match(exported.pkg.signature, /^ed25519:/);
        assert.deepEqual(Object.keys(exported.pkg).sort(), [...Object.keys(pack), 'signature'].sort());
        assert.doesNotMatch(JSON.stringify(exported.pkg), /合成学校学生|合成个人学生|test_teacher|synthetic-student-a/);
        return exported.pkg;
    }

    const v1 = await reviewAndExport(pkg('1.0.0', 1));
    const localInstall = await a.call(MARKET + '/install', { body: { pluginId: PLUGIN_ID, version: '1.0.0' } });
    assert.equal(localInstall.version, '1.0.0');
    const update = (action, opts={}) => a.call(MARKET+'/updates',{ body:{action,pluginId:PLUGIN_ID, ...opts} });
    await update('policy',{policy:'private'});
    const {draft} = await update('fork');
    const copy = await a.call(MARKET+'/submissions',{body:{pkg:draft,privateCopy:true,targetChannel:'school_market'},status:201});
    await request(school, MARKET.replace('teacher','admin')+'/submissions/'+copy.submission.id+'/review',{
        headers:{ Cookie:reviewer.cookie },body:{decision:'approve'}
    });
    const confirmedA = await a.call('/api/test-sessions', { body: {} });
    const confirmedHeaders = { 'X-Test-Session': confirmedA.sessionId, 'X-Test-Now': simulationTime(2) };
    assert.equal((await runRules(a.call, 2, confirmedHeaders)).results[0].executedCount, 1);
    const inSandbox = body => a.call(MARKET+'/updates',{headers:confirmedHeaders,body});
    await inSandbox({action:'toggle',pluginId:PLUGIN_ID,version:v1.version});
    await inSandbox({action:'install',pluginId:draft.pluginId,target:draft.version});
    assert.equal((await runRules(a.call, 2, confirmedHeaders)).results[0].alreadyRanToday, true);
    const schoolSandboxData = await a.call('/api/data', { headers: confirmedHeaders });
    assert.equal(schoolSandboxData.students[0].zizai, 1);
    assert.equal(schoolSandboxData.history.filter((entry) => entry.reason === '早读完成').length, 1);
    await a.call(`/api/test-sessions/${confirmedA.sessionId}`, { method: 'DELETE' });
    assert.deepEqual(snapshot(school, a.classId), originalA);

    const beforeB = snapshot(personal, b.classId);
    const imported = await b.call(MARKET + '/import-offline', { body: { pkg: v1 } });
    assert.equal(imported.signatureValid, true);
    assert.equal(imported.installed, false);
    await b.call(MARKET + '/install', { body: { pluginId: PLUGIN_ID, version: '1.0.0' } });
    const sandbox = await b.call('/api/test-sessions', { body: {} });
    const sandboxHeaders = { 'X-Test-Session': sandbox.sessionId };
    const sandboxData = () => b.call('/api/data', { headers: { ...sandboxHeaders, 'X-Test-Now': simulationTime(2) } });
    assert.equal((await runRules(b.call, 2, sandboxHeaders, true)).results[0].matchedStudents.length, 1);
    assert.equal((await sandboxData()).students[0].zizai, 0);
    assert.equal((await runRules(b.call, 2, sandboxHeaders)).results[0].executedCount, 1);
    assert.equal((await sandboxData()).students[0].zizai, 1);
    assert.equal((await runRules(b.call, 2, sandboxHeaders)).results[0].alreadyRanToday, true);

    const direct = await a.call('/api/teacher/rules/import-cmrule', { body: pkg('1.1.0', 3), status: 403 });
    assert.equal(direct.code, 'RULE_REVIEW_REQUIRED');
    const unsigned = await a.call(MARKET + '/import-offline', { body: { pkg: pkg('1.1.0', 3), autoInstall: true }, status: 403 });
    assert.equal(unsigned.code, 'RULE_REVIEW_REQUIRED');
    const foreign = await request(personal, '/api/auth/register', {
        body: { username: 'different_teacher', password: PASSWORD, email: 'other@example.test' }
    });
    const anotherTeacher = await request(personal, MARKET, { headers: { Cookie: foreign.cookie } });
    assert.equal(anotherTeacher.data.plugins.some((entry) => entry.pluginId === PLUGIN_ID), false);
    await request(personal, MARKET + '/install', {
        headers: { Cookie: foreign.cookie }, body: { pluginId: PLUGIN_ID, version: '1.0.0' }, status: 403
    });

    const tampered = structuredClone(v1);
    tampered.rules[0].then[0].zizai = 30;
    for (const { call } of [a, b]) {
        const rejected = await call(MARKET + '/import-offline', { body: { pkg: tampered, autoInstall: true }, status: 403 });
        assert.equal(rejected.code, 'RULE_REVIEW_REQUIRED');
    }

    const v2 = await reviewAndExport(pkg('1.1.0', 3));
    const formalV2 = await b.call(MARKET + '/import-offline', { body: { pkg: v2, autoInstall: true } });
    assert.equal(formalV2.installed, false);
    assert.equal((await b.call(MARKET)).plugins.find((plugin) => plugin.pluginId === PLUGIN_ID).installedVersion, '1.0.0');
    const noDirectInstall = await b.call(MARKET + '/install', { body: { pluginId: PLUGIN_ID, version: '1.1.0' }, status: 409 });
    assert.equal(noDirectInstall.code, 'RULE_MANUAL_UPGRADE_REQUIRED');
    const staged = await b.call(MARKET + '/import-offline', { body: { pkg: v2, autoInstall: true }, headers: sandboxHeaders });
    assert.equal(staged.installed, false);
    const market = await b.call(MARKET, { headers: sandboxHeaders });
    const item = market.plugins.find((plugin) => plugin.pluginId === PLUGIN_ID);
    assert.equal(item.installedVersion, '1.0.0');
    assert.equal(item.latestVersion, '1.1.0');
    assert.equal(item.hasUpdate, true);
    assert.equal((await runRules(b.call, 3, sandboxHeaders)).results[0].executedCount, 1);
    assert.equal((await sandboxData()).students[0].zizai, 2);
    const upgrade = await b.call(MARKET + '/upgrade', { headers: sandboxHeaders, body: { pluginId: PLUGIN_ID, targetVersion: '1.1.0' } });
    assert.equal(upgrade.previousVersion, '1.0.0');
    assert.equal(upgrade.version, '1.1.0');
    assert.equal((await runRules(b.call, 3, sandboxHeaders)).results[0].alreadyRanToday, true);
    assert.equal((await runRules(b.call, 4, sandboxHeaders)).results[0].executedCount, 1);
    assert.equal((await sandboxData()).students[0].zizai, 5);
    assert.equal((await sandboxData()).history.filter((entry) => entry.reason === '早读完成').length, 3);
    await b.call(`/api/test-sessions/${sandbox.sessionId}`, { method: 'DELETE' });
    const formalUpgrade = await b.call(MARKET + '/upgrade', { body: { pluginId: PLUGIN_ID, targetVersion: '1.1.0' } });
    assert.equal(formalUpgrade.version, '1.1.0');
    assert.deepEqual(snapshot(personal, b.classId), beforeB);
});
