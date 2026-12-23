const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const Database = require('better-sqlite3');
const { ensureSchema } = require('../database/schema');
const { createV2CompatStore, ensureClassForUser } = require('../kernel/v2-store');
const { ensureOfficialPluginCatalog } = require('../kernel/plugins');
const { hashPassword } = require('../utils/password');
const { digest } = require('../scripts/qiwu7-migration/plan');

const ROOT = path.resolve(__dirname, '..');
const AS_OF = '2024-12-10T12:00:00+08:00';
const ms = (date, time = '08:00') => Date.parse(date + 'T' + time + ':00+08:00');
const TEACHER = 'SynthesisLocalTeacher99!';
const EXISTING = 'SynthesisExistingTeacher99!';
const sid = (i) => 's-syn-' + String(i).padStart(2, '0');
const name = (i) => '合成生' + String(i).padStart(2, '0');
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX1sAAAAASUVORK5CYII=';

function largePng() {
    const text = Buffer.from('tEXtDescription\0' + 'x'.repeat(90_000));
    let crc = 0xffffffff;
    for (const byte of text) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    const size = Buffer.alloc(4);
    size.writeUInt32BE(text.length - 4);
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    const original = Buffer.from(PNG, 'base64');
    return Buffer.concat([original.subarray(0, -12), size, text, checksum, original.subarray(-12)]).toString('base64');
}

function fixtures() {
    const record = (id, studentId, weekKey, type, amount, date) => ({
        id, studentId, weekKey, type, amount, ts: ms(date), cat: '学业', reason: '合成历史记分'
    });
    const order = (id, status, cost) => ({
        id, sid: sid(1), prizeId: 'item-syn-1', cost, ts: ms('2024-12-03'), status,
        statusTs: status === 'pending' ? 0 : ms('2024-12-04')
    });
    return {
        state: {
            format: 2, sourceInstance: 'synthetic-instance', epoch: 'synthetic-epoch', rev: 17,
            ts: ms('2024-12-10', '11:59'),
            master: {
                students: Array.from({ length: 12 }, (_, i) => ({
                    id: sid(i + 1), name: name(i + 1), group: i < 6 ? '1' : '2', role: i === 0 ? '作业登记员' : '',
                    studentNo: 'SYN-' + (i + 1)
                })),
                settings: {
                    className: '合成迁移班', baseScore: 5, scoreStartDate: '2024-10-28',
                    sessions: [{ id: 'morning', name: '合成早读', start: '06:00', deadline: '07:15' }],
                    holidays: ['2024-11-29'], makeupDays: ['2024-11-30'], lateDeduct: 2, absentDeduct: 3
                },
                exams: [{ id: 'exam-syn', name: '合成考试', date: '2024-11-22', subjects: ['语文'],
                    scores: { [name(1)]: { 语文: 70.5 } }, rich: { [name(1)]: { t: 70.5, tr: 1, sg: { 语文: 8 } } } }],
                reportComments: { [name(1)]: '合成寄语' },
                growthEdits: { [sid(1)]: '合成报告' },
                pushedReport: { [sid(1)]: ms('2024-11-25') },
                pushedReportTomb: { [sid(1)]: ms('2024-11-26') },
                weekly: { '2024-W44': { archivedAt: ms('2024-11-04'), groups: [{ group: '1', total: 31.25 }] } },
                weeklyNotes: { '2024-W44': '合成周记' },
                positionPoints: { 作业登记员: 1 },
                rulesBlocks: [
                    { type: 'p', text: '合成班级条例' },
                    { type: 'image', src: 'data:image/png;base64,' + PNG, caption: '合成小图' },
                    { type: 'image', src: 'data:image/png;base64,' + largePng(), caption: '合成超限图' }
                ]
            },
            shared: {
                records: [
                    record('rec-p1', sid(1), '2024-W44', 'bonus', 1.25, '2024-11-01'),
                    record('rec-d1', sid(1), '2024-W49', 'deduct', 0.75, '2024-12-03'),
                    record('rec-open', sid(1), '2024-W50', 'bonus', 8, '2024-12-10'),
                    record('rec-deleted', sid(1), '2024-W49', 'deduct', 3, '2024-12-04'),
                    record('rec-leap', sid(2), '2024-W09', 'bonus', 2, '2024-02-29')
                ],
                tomb: { 'rec-deleted': ms('2024-12-05') },
                attendance: {
                    '2024-02-29': { morning: { [sid(1)]: { time: '07:11', status: 'ok', ts: ms('2024-02-29', '07:11') } } },
                    '2024-12-09': { morning: {
                        [sid(1)]: { time: '07:20', status: 'late', ts: ms('2024-12-09', '07:20') },
                        [sid(2)]: { time: '', status: 'leave' },
                        [sid(3)]: { time: '07:00', status: 'ok', isDerived: true },
                        [sid(4)]: { time: '07:01', status: 'ok' }
                    } }
                },
                attTomb: { ['2024-12-09|morning|' + sid(4)]: ms('2024-12-09') },
                attendanceRemarks: [{ id: 'rem-syn', studentId: sid(2), date: '2024-12-09', text: '合成请假说明',
                    session: 'morning', status: 'resolved', ts: ms('2024-12-09') }],
                prizes: [
                    { id: 'item-syn-1', name: '合成奖品', cost: 5, stock: 7, active: true },
                    { id: 'item-syn-2', name: '合成停用奖品', cost: 2, stock: 4, active: false },
                    { id: 'item-syn-3', name: '合成不限奖品', cost: 2, stock: -1, active: true }
                ],
                prizeTomb: { 'old-item-syn': ms('2024-12-03') },
                prizeOrders: [order('ord-yes', 'approved', 5), order('ord-no', 'rejected', 2),
                    order('ord-wait', 'pending', 3), order('ord-gone', 'approved', 7)],
                orderTomb: { 'ord-gone': ms('2024-12-06') },
                studentFeedbacks: [{ id: 'feedback-syn', sid: sid(1), text: '合成私密反馈', read: true, ts: ms('2024-12-04') }],
                nominations: [{ id: 'nom-syn', sid: sid(1), amount: 1.25, status: 'approved', approvedAmount: 1.25,
                    recordId: 'rec-p1', ts: ms('2024-11-01') }],
                praises: [{ id: 'praise-syn', fromSid: sid(1), fromName: name(1), toSid: sid(2),
                    anon: true, reason: '合成匿名表扬', ts: ms('2024-12-04') }],
                praiseTomb: { 'unavailable-syn': ms('2024-12-09') },
                studyLog: ['2024-12-01', '2024-12-02'].map((date, index) => ({
                    id: 'timer-syn-' + index, sid: sid(1), date, mode: 'pomo', dur: 10,
                    startTs: ms(date, index ? '00:00' : '23:50'),
                    endTs: ms('2024-12-02', index ? '00:10' : '00:00'), ts: ms('2024-12-02', '00:10'),
                    verified: 'server-elapsed'
                }))
            }
        },
        study: { [sid(2)]: {
            id: 'running-syn', mode: 'free', startTs: ms('2024-12-10', '10:00'),
            accMs: 180_000, pausedAt: ms('2024-12-10', '10:03'), segments: [[ms('2024-12-10', '10:00'), ms('2024-12-10', '10:03')]]
        } },
        users: { users: { 'synthetic-student': { role: 'personal', sid: sid(1), hash: 'synthetic-discarded-hash',
            salt: 'synthetic-discarded-salt' }, 'synthetic-teacher': { role: 'teacher' },
        'synthetic-kiosk': { role: 'classroom' } } }
    };
}

function withDb(file, handler) {
    const db = new Database(file);
    try { return handler(db); } finally { db.close(); }
}

function initialize(file, anchor) {
    withDb(file, (db) => {
        db.pragma('foreign_keys = ON');
        ensureSchema(db);
        ensureOfficialPluginCatalog(db);
        db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, ?, 'admin')")
            .run('synthetic_admin', hashPassword('SyntheticAdminOnly123!'));
        const teacher = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, ?, 'user')")
            .run('synthetic_existing', hashPassword(EXISTING)).lastInsertRowid);
        const { id } = ensureClassForUser(db, teacher, { title: '既有合成班' });
        const store = createV2CompatStore({ db, userId: teacher, classId: id });
        store.upsertDataKey('config', { systemConfig: { className: '既有合成班', points: {
            penaltyDecayDays: 1, penaltyDecayAmount: 2
        } } });
        store.upsertDataKey('students', [{ id: 'syn-existing', name: '既有合成生', zizai: 11,
            balance: 5, penalty: 6, lastPenaltyAt: anchor }]);
        store.upsertDataKey('history', [{ id: 'hist-existing', studentId: 'syn-existing', studentName: '既有合成生',
            type: 'penalty', val: -6, ts: anchor, scene: '班级', category: '纪律', reason: '合成原有罚分' }]);
        store.upsertDataKey('__meta', { updatedAt: anchor });
        store.upsertDataKey('treasures', [{ id: 'old-reward', name: '既有合成奖品', price: 2, stock: 4 }]);
        store.upsertDataKey('logs', [{ id: 'old-log', action: '兑换', itemName: '既有合成奖品' }]);
        store.upsertDataKey('dailyUsageCounts', { '2024-12-01': { 'syn-existing': 1 } });
    });
}

function runCli(dir, database, ...flags) {
    const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'migrate-qiwu7.js'),
        '--source-dir', dir, '--target-db', database, '--as-of', AS_OF, '--mode', 'new-class',
        '--teacher-username', 'synthetic_imported', ...flags], {
        encoding: 'utf8', env: { ...process.env, CLASSMANAGER_IMPORT_TEACHER_PASSWORD: TEACHER, CLASSMANAGER_DB_PATH: '' }
    });
    assert.ifError(result.error);
    assert.equal(result.stderr, '');
    const output = JSON.parse(result.stdout);
    assert.doesNotMatch(result.stdout, /合成生|s-syn|synthetic-discarded|合成寄语|合成私密反馈/);
    return { status: result.status, ...output };
}

function viewBytes(file) {
    const { mtimeNs, size } = fs.statSync(file, { bigint: true });
    return { data: fs.readFileSync(file), mtimeNs, size, siblings: fs.readdirSync(path.dirname(file)).sort() };
}

function putSource(file, value) {
    fs.writeFileSync(file, JSON.stringify(value));
}

function formalClassDigest(file, classId) {
    return withDb(file, (db) => digest(Object.fromEntries([
        'class_enrollments', 'point_ledger', 'plugin_storage', 'class_whispers', 'exam_scores', 'student_sessions'
    ].map((table) => [table, db.prepare(`SELECT * FROM ${table} WHERE class_id = ? ORDER BY rowid`).all(classId)]))));
}

async function startServer(t, database, temp) {
    const listener = net.createServer();
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const { port } = listener.address();
    await new Promise((resolve) => listener.close(resolve));
    const processHandle = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
        cwd: ROOT, stdio: 'ignore', env: {
            ...process.env, TZ: 'Asia/Shanghai', PORT: String(port), CLASSMANAGER_HOST: '127.0.0.1',
            CLASSMANAGER_DB_PATH: database, CLASSMANAGER_BACKUP_DIR: path.join(temp, 'backup-health'),
            CLASSMANAGER_STATE_ROOT: temp, JWT_SECRET: 'synth-local-only-secret-01234567890123456789',
            AUTH_COOKIE_SECURE: 'false', NODE_ENV: 'test'
        }
    });
    const exited = once(processHandle, 'exit');
    t.after(async () => {
        if (processHandle.exitCode === null && processHandle.signalCode === null) processHandle.kill('SIGTERM');
        await exited;
    });
    const base = 'http://127.0.0.1:' + port;
    for (let i = 0; i < 120; i += 1) {
        if (processHandle.exitCode !== null) assert.fail('isolated server exited');
        try {
            const response = await fetch(base + '/', { redirect: 'manual' });
            await response.text();
            if (response.status === 200) break;
        } catch { /* Wait for the loopback listener. */ }
        if (i === 119) assert.fail('isolated server did not start');
        await delay(50);
    }
    return async (url, { method = 'GET', headers = {}, body } = {}) => {
        const response = await fetch(base + url, {
            method, headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
            body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual'
        });
        const content = await response.text();
        return {
            status: response.status,
            body: response.headers.get('content-type')?.includes('application/json') ? JSON.parse(content) : content,
            cookie: Object.fromEntries(response.headers.getSetCookie().map((entry) => {
                const first = entry.split(';')[0];
                const index = first.indexOf('=');
                return [first.slice(0, index), first];
            }))
        };
    };
}

test('qiwu7 synthetic offline migration and live V1/P0 reconciliation', async (t) => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-qiwu7-test-'));
    const dbPath = path.join(temp, 'target.sqlite');
    const statePath = path.join(temp, 'state.json');
    const { state, study, users } = fixtures();
    const anchor = Date.now();
    const source = () => putSource(statePath, state);
    source();
    putSource(path.join(temp, 'users.json'), users);
    putSource(path.join(temp, 'study.json'), study);
    initialize(dbPath, anchor);

    try {
        await t.test('dry-run byte/time unchanged, gates and explicit resolutions', () => {
            const before = viewBytes(dbPath);
            const dry = runCli(temp, dbPath);
            assert.equal(dry.status, 0, JSON.stringify(dry));
            assert.equal(dry.outcome, 'preview');
            assert.equal(dry.counts.students, 12);
            assert.equal(dry.counts.settledTeachingWeeks, 8);
            assert.equal(dry.counts.sourceRecords, 5);
            assert.equal(dry.counts.sourceAttendance, 5);
            assert.equal(dry.counts.attendance, 2);
            assert.equal(dry.counts.archiveOnlyAttendance, 3);
            assert.equal(dry.counts.approvedOrders, 1);
            assert.equal(dry.counts.embeddedMedia, 2);
            assert.equal(dry.counts.balanceMinor, 47675);
            assert.deepEqual(viewBytes(dbPath), before);
            withDb(dbPath, (db) => {
                db.pragma('journal_mode = WAL');
                db.prepare('UPDATE classes SET title = title || ?').run('合成临时尾缀');
                const walBefore = viewBytes(dbPath + '-wal');
                const mainBefore = viewBytes(dbPath);
                assert.equal(runCli(temp, dbPath).code, 'TARGET_REQUIRES_CLOSED_SNAPSHOT');
                assert.deepEqual(viewBytes(dbPath + '-wal'), walBefore);
                assert.deepEqual(viewBytes(dbPath), mainBefore);
                db.exec("UPDATE classes SET title = '既有合成班'");
            });

            const bad = structuredClone(state);
            bad.master.students[2].name = name(2);
            bad.shared.records[0].studentId = 's-syn-orphan';
            bad.shared.records[0].amount = 1.255;
            bad.shared.records[0].ts = 'bad';
            putSource(statePath, bad);
            const badPreview = runCli(temp, dbPath, '--apply');
            assert.equal(badPreview.status, 2);
            assert.deepEqual(badPreview.conflicts, {
                duplicate_name: 1, orphan_sid: 1, invalid_timestamp: 1, invalid_amount_or_precision: 1
            });
            assert.equal(fs.readdirSync(temp).filter((entry) => entry.startsWith('before-qiwu7-')).length, 0);
            const resolutions = path.join(temp, 'resolutions.json');
            putSource(resolutions, {
                studentNames: { [sid(3)]: '合成生03' }, orphanStudents: { 's-syn-orphan': sid(1) },
                amounts: { 'records/rec-p1': 1.25 }, timestamps: { 'records/rec-p1': ms('2024-11-01') }
            });
            const fixed = runCli(temp, dbPath, '--resolutions', resolutions);
            assert.equal(fixed.outcome, 'preview', JSON.stringify(fixed));
            assert.equal(fixed.resolved, 4);
            source();
        });

        await t.test('late insert failure rolls back, apply and exact verification are idempotent', () => {
            withDb(dbPath, (db) => db.exec(`
                CREATE TRIGGER synthetic_abort_migration BEFORE INSERT ON class_whispers
                BEGIN SELECT RAISE(ABORT, 'synthetic fault'); END
            `));
            const beforeRollback = viewBytes(dbPath);
            const failed = runCli(temp, dbPath, '--apply');
            assert.equal(failed.code, 'SQLITE_CONSTRAINT_TRIGGER', JSON.stringify(failed));
            assert.deepEqual(viewBytes(dbPath).data, beforeRollback.data);
            withDb(dbPath, (db) => {
                assert.equal(db.prepare('SELECT COUNT(*) AS n FROM classes').get().n, 1);
                assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name LIKE 'import_%'").get().n, 0);
                assert.equal(db.prepare('SELECT COUNT(*) AS n FROM point_ledger').get().n, 1);
                db.exec('DROP TRIGGER synthetic_abort_migration');
            });
            const applied = runCli(temp, dbPath, '--apply');
            assert.equal(applied.outcome, 'applied', JSON.stringify(applied));
            assert.equal(applied.backupVerified, true);
            assert.equal(applied.reconciledStudents, 12);
            assert.equal(applied.reconciledLedger, 100);
            assert.equal(applied.counts.archiveDomains, 32);
            assert.equal(applied.reconciledArchiveChunks, 34);
            for (const dir of fs.readdirSync(temp).filter((entry) => entry.startsWith('before-qiwu7-'))) {
                withDb(path.join(temp, dir, 'before.sqlite'), (db) => {
                    assert.deepEqual(db.pragma('integrity_check'), [{ integrity_check: 'ok' }]);
                    assert.deepEqual(db.pragma('foreign_key_check'), []);
                    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name LIKE 'import_%'").get().n, 0);
                });
            }
            const before = viewBytes(dbPath);
            assert.equal(runCli(temp, dbPath, '--verify-only').outcome, 'verified');
            assert.equal(runCli(temp, dbPath, '--apply').outcome, 'unchanged');
            assert.deepEqual(viewBytes(dbPath), before);
            const damaged = path.join(temp, 'archive-digest-negative-test.sqlite');
            fs.copyFileSync(dbPath, damaged);
            withDb(damaged, (db) => {
                const index = JSON.parse(db.prepare(
                    "SELECT storage_value FROM plugin_storage WHERE plugin_id = 'qiwu7.archive' AND storage_key = 'index'"
                ).pluck().get());
                const key = index['master/rulesBlocks'].key + '/1';
                db.prepare("UPDATE plugin_storage SET storage_value = '\"eA==\"' WHERE plugin_id = 'qiwu7.archive' AND storage_key = ?")
                    .run(key);
            });
            const badArchive = viewBytes(damaged);
            assert.equal(runCli(temp, damaged, '--verify-only').code, 'ARCHIVE_DIGEST_MISMATCH');
            assert.deepEqual(viewBytes(damaged), badArchive);
            const modified = structuredClone(state);
            modified.master.weeklyNotes['2024-W44'] = '另一条合成值';
            putSource(statePath, modified);
            assert.equal(runCli(temp, dbPath, '--apply').code, 'SOURCE_PAYLOAD_CONFLICT');
            assert.deepEqual(viewBytes(dbPath).data, before.data);
            assert.equal(viewBytes(dbPath).mtimeNs, before.mtimeNs);
            source();
            withDb(dbPath, (db) => {
                const { target_class_id: classId } = db.prepare('SELECT target_class_id FROM import_batches').get();
                const negatives = db.prepare('SELECT delta_balance, delta_penalty FROM point_ledger WHERE class_id = ? AND delta_balance < 0')
                    .all(classId);
                assert.deepEqual(negatives.map((row) => row.delta_balance).sort((a, b) => a - b), [-5, -0.75]);
                assert.ok(negatives.every((row) => row.delta_penalty === 0));
                assert.equal(db.prepare("SELECT COUNT(*) FROM plugin_storage WHERE storage_value LIKE '%synthetic-discarded%'")
                    .pluck().get(), 0);
                const map = new Map(db.prepare("SELECT storage_key, storage_value FROM plugin_storage WHERE plugin_id='qiwu7.archive'")
                    .all().map((row) => [row.storage_key, JSON.parse(row.storage_value)]));
                const projected = map.get('index')['projection/praises'];
                const data = JSON.parse(Buffer.from(map.get(projected.key + '/0'), 'base64').toString());
                assert.equal(data.length, 1);
                assert.equal(Object.hasOwn(data[0], 'fromSid'), false);
                assert.equal(Object.hasOwn(data[0], 'fromName'), false);
                assert.deepEqual(db.prepare("SELECT read_at_ms, teacher_reply FROM class_whispers").get(),
                    { read_at_ms: null, teacher_reply: null });
                assert.equal(db.prepare("SELECT COUNT(*) FROM exam_scores WHERE enrollment_id LIKE 'review:%'").pluck().get(), 1);
            });
        });

        await t.test('loopback V1 and P0 preserve boundaries across virtual time', async (live) => {
            const request = await startServer(live, dbPath, temp);
            assert.equal((await request('/')).status, 200);
            assert.equal((await request('/index.html')).status, 200);
            const send = (url, headers, body, method = 'POST') => request(url, { method, headers, body });
            async function login(username, password) {
                const response = await send('/api/auth/login', {}, { username, password });
                assert.equal(response.status, 200);
                assert.ok(response.cookie.cm_access_token);
                return { Cookie: response.cookie.cm_access_token };
            }
            const migrated = await login('synthetic_imported', TEACHER);
            const original = await login('synthetic_existing', EXISTING);
            const data = async (headers) => {
                const response = await request('/api/data', { headers });
                assert.equal(response.status, 200);
                return response.body;
            };
            const old = await data(original);
            assert.equal(old.students[0].penalty, 6);
            assert.equal(old.logs.length, 1);
            assert.equal(old.dailyUsageCounts['2024-12-01']['syn-existing'], 1);
            const initial = await data(migrated);
            assert.equal(initial.students.find((student) => student.id === sid(1)).balance, 36.75);
            assert.equal(initial.students.length, 12);
            assert.equal(initial.history.length, 100);
            assert.equal(initial.attendanceRecords, undefined);
            const attendance = await request('/api/attendance', { headers: migrated });
            assert.equal(attendance.status, 200);
            assert.equal(attendance.body.attendanceRecords['2024-12-09'][name(1)].morning.status, 'late');
            assert.deepEqual(initial.treasures.map((item) => item.stock), [7, 0, 0]);
            assert.equal(initial.examArchives.exams[0].records[sid(1)].subjectScores.语文, 70.5);
            assert.equal(initial.config.systemConfig.attendance.penaltyRules.late, 0);
            assert.equal(initial.config.systemConfig.attendance.penaltyRules.absent, 0);
            const base = initial.__meta.updatedAt;
            const ok = await send('/api/data', migrated, {
                ...initial, quotes: ['合成兼容写入'], __meta: { baseUpdatedAt: base }
            });
            assert.equal(ok.status, 200);
            assert.deepEqual((await data(migrated)).history, initial.history);
            const stale = await send('/api/data', migrated, { quotes: [], __meta: { baseUpdatedAt: base } });
            assert.equal(stale.status, 409);
            assert.equal(stale.body.code, 'DATA_CONFLICT');
            const maintenance = await send('/api/data', migrated, {
                students: initial.students.slice(1), __meta: { baseUpdatedAt: (await data(migrated)).__meta.updatedAt }
            });
            assert.equal(maintenance.status, 403);
            assert.equal(maintenance.body.code, 'MAINTENANCE_AUTH_REQUIRED');

            const classId = withDb(dbPath, (db) => db.prepare('SELECT target_class_id FROM import_batches').pluck().get());
            const registerTemplate = require('../scripts/qiwu7-migration/templates/class-registers.cmrule.json');
            const optionTemplate = require('../scripts/qiwu7-migration/templates/optional-punctual.cmrule.json');
            const importUrl = '/api/teacher/rules/import-cmrule';
            const imported = await send(importUrl, migrated, registerTemplate);
            assert.equal(imported.status, 200, JSON.stringify(imported.body));
            assert.equal(imported.body.importedRegistersCount, 3);
            assert.equal(imported.body.importedRulesCount, 0);
            const pins = await request('/api/teacher/students/pins', { headers: migrated });
            assert.equal(pins.status, 200);
            const enrollment = (index) => pins.body.students.find((row) => row.name === name(index)).enrollmentId;
            for (const [label, category, minDelta, maxDelta, student] of [
                ['作业登记员', '学业', 0, 1, 1],
                ['课堂登记员', '学业', 0, 3, 2],
                ['卫生委员', '卫生', -1, 0, 4]
            ]) {
                const role = await send('/api/teacher/roles', migrated, {
                    name: label, approvalRequired: false, capabilities: {
                        allowedCategories: [category], allowedScenes: ['班级'], minDelta, maxDelta,
                        dailyLimit: 5, allowSelfAdjust: false
                    }
                });
                assert.equal(role.status, 200);
                const assigned = await send('/api/teacher/roles/' + role.body.role.id + '/members', migrated,
                    { enrollmentIds: [enrollment(student)] }, 'PUT');
                assert.equal(assigned.status, 200);
            }
            const session = await send('/api/test-sessions', migrated, { simTimeMs: ms('2024-12-10', '06:30') });
            assert.equal(session.status, 200);
            const sandbox = { ...migrated, 'X-Test-Session': session.body.sessionId };
            const formalSnapshot = formalClassDigest(dbPath, classId);
            const temporaryStudent = async (i) => {
                const reset = await send('/api/teacher/students/' + enrollment(i) + '/pin', sandbox, { random: true });
                assert.equal(reset.status, 200);
                assert.equal(reset.body.mustChangePin, true);
                const localHeaders = { 'X-Test-Session': session.body.sessionId };
                const login = await send('/api/student/auth/login', localHeaders, {
                    classId, enrollmentId: enrollment(i), pin: reset.body.pin
                });
                assert.equal(login.status, 200);
                const cookie = (response) => Object.entries(response.cookie)
                    .find(([key]) => key.startsWith('cm_sb_student_'))?.[1];
                assert.ok(cookie(login));
                const changed = await send('/api/student/auth/change-pin',
                    { ...localHeaders, Cookie: cookie(login) },
                    { currentPin: reset.body.pin, newPin: reset.body.pin === '171717' ? '191919' : '171717' });
                assert.equal(changed.status, 200);
                assert.ok(cookie(changed));
                return { ...localHeaders, Cookie: cookie(changed) };
            };
            const officer = await temporaryStudent(1);
            const classroomOfficer = await temporaryStudent(2);
            const hygieneOfficer = await temporaryStudent(4);
            const examView = await request('/api/student/exams', { headers: officer });
            assert.equal(examView.status, 200);
            assert.deepEqual(examView.body.exams, []);
            const allowedPath = '/api/student/officer/custom-registers/qiwu_homework/record';
            const attempt = { enrollmentIds: [enrollment(3)], option: '作业表现奖励' };
            const wrongRole = await send(allowedPath, classroomOfficer, attempt);
            assert.equal(wrongRole.status, 403);
            assert.equal(wrongRole.body.code, 'OFFICER_ROLE_MISMATCH');
            const ownForbidden = await send(allowedPath, officer, { ...attempt, enrollmentIds: [enrollment(1)] });
            assert.equal(ownForbidden.status, 403);
            assert.equal(ownForbidden.body.code, 'SELF_ADJUSTMENT_FORBIDDEN');
            const allowed = await send(allowedPath, { ...officer, 'Idempotency-Key': 'synth-homework' }, attempt);
            assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
            const replay = await send(allowedPath, { ...officer, 'Idempotency-Key': 'synth-homework' }, attempt);
            assert.equal(replay.body.replayed, true);
            for (const [key, headers, target, option] of [
                ['qiwu_class_participation', classroomOfficer, 3, '优秀表现'],
                ['qiwu_hygiene', hygieneOfficer, 5, '待改进']
            ]) {
                const result = await send('/api/student/officer/custom-registers/' + key + '/record',
                    headers, { enrollmentIds: [enrollment(target)], option });
                assert.equal(result.status, 200, JSON.stringify(result.body));
            }
            const marked = (await data(sandbox)).students.find((s) => s.id === sid(5));
            assert.equal(marked.balance, 39);
            assert.equal(marked.penalty, 1);
            const optional = await send(importUrl, sandbox, optionTemplate);
            assert.equal(optional.status, 200, JSON.stringify(optional.body));
            assert.equal(optional.body.rules[0].enabled, false);
            const sandboxAt = async (day, time = '06:30') => ({ ...sandbox, 'X-Test-Now': String(ms(day, time)) });
            for (const day of ['2024-12-10', '2024-12-11', '2024-12-12']) {
                const checked = await send('/api/attendance/check-in', await sandboxAt(day), { studentName: name(1) });
                assert.equal(checked.status, 200, JSON.stringify(checked.body));
            }
            assert.equal((await data(await sandboxAt('2024-12-12'))).students.find((s) => s.id === sid(1)).balance, 36.75);
            const enabled = structuredClone(optionTemplate);
            enabled.rules[0].enabled = true;
            assert.equal((await send(importUrl, sandbox, enabled)).status, 200);
            assert.equal((await send('/api/attendance/check-in', await sandboxAt('2024-12-13'), { studentName: name(1) })).status, 200);
            const scheduled = await data(await sandboxAt('2024-12-16'));
            assert.equal(scheduled.students.find((s) => s.id === sid(1)).balance, 37.75);
            assert.equal(scheduled.students.find((s) => s.id === sid(1)).penalty, 0);
            assert.equal(scheduled.students.find((s) => s.id === sid(3)).balance, 44);
            assert.equal((await send('/api/test-sessions/' + session.body.sessionId, migrated, undefined, 'DELETE')).status, 200);
            assert.equal(formalClassDigest(dbPath, classId), formalSnapshot);
            assert.deepEqual((await request('/api/teacher/rules', { headers: migrated })).body.rules, []);

            const originalClassId = withDb(dbPath, (db) => db.prepare(
                "SELECT c.id FROM classes c JOIN users u ON u.id = c.owner_teacher_id WHERE u.username = 'synthetic_existing'"
            ).pluck().get());
            const originalSnapshot = formalClassDigest(dbPath, originalClassId);
            const originalSandbox = await send('/api/test-sessions', original, { simTimeMs: anchor });
            assert.equal(originalSandbox.status, 200);
            const oldTestHeaders = { ...original, 'X-Test-Session': originalSandbox.body.sessionId, 'X-Test-Now': String(anchor) };
            const setup = await send('/api/maintenance/setup', oldTestHeaders, { password: 'LocalSynthesisMaintenance99' });
            assert.equal(setup.status, 200);
            const protect = await send('/api/data', oldTestHeaders, {
                logs: [], dailyUsageCounts: {}, __meta: { baseUpdatedAt: (await data(oldTestHeaders)).__meta.updatedAt }
            });
            assert.equal(protect.status, 403);
            assert.equal(protect.body.code, 'MAINTENANCE_AUTH_REQUIRED');
            const attemptedEmpty = await send('/api/data', { ...oldTestHeaders, 'X-Maintenance-Token': setup.body.token }, {
                treasures: [], storage: {}, logs: [],
                __meta: { baseUpdatedAt: (await data(oldTestHeaders)).__meta.updatedAt }
            });
            assert.equal(attemptedEmpty.status, 200);
            const retained = await data(oldTestHeaders);
            assert.deepEqual(retained.treasures, old.treasures);
            assert.deepEqual(retained.logs, old.logs);
            assert.deepEqual(retained.dailyUsageCounts, old.dailyUsageCounts);
            for (const [days, penalty] of [[1, 4], [2, 2], [4, 0]]) {
                const view = await data({ ...original, 'X-Test-Session': originalSandbox.body.sessionId,
                    'X-Test-Now': String(anchor + days * 86_400_000 + 1000) });
                assert.equal(view.students[0].penalty, penalty);
                assert.equal(view.students[0].balance, 5);
            }
            assert.equal((await send('/api/test-sessions/' + originalSandbox.body.sessionId, original, undefined, 'DELETE')).status, 200);
            assert.equal(formalClassDigest(dbPath, originalClassId), originalSnapshot);
        });
    } finally {
        fs.rmSync(temp, { recursive: true, force: true });
    }
});
