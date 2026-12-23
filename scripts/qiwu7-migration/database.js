const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomBytes, randomInt } = require('node:crypto');
const Database = require('better-sqlite3');
const { createV2CompatStore, ensureClassForUser, updateDomainFlag, upsertPluginStorageValue } = require('../../kernel/v2-store');
const { buildV1CompatibleMeta } = require('../../kernel/ledger-service');
const { normalizeStandardCategory } = require('../../kernel/taxonomy');
const { stripDerivedAttendanceRecords } = require('../../utils/attendance-records');
const { hashPassword } = require('../../utils/password');
const { digest, isObject, json, sha256 } = require('./plan');

const ARCHIVE = 'qiwu7.archive';
const CHUNK_BYTES = 42 * 1024;
const IMPORT_SCHEMA = `
    CREATE TABLE IF NOT EXISTS import_batches (
        batch_id TEXT PRIMARY KEY,
        source_instance TEXT NOT NULL,
        epoch TEXT NOT NULL,
        rev INTEGER NOT NULL,
        payload_digest TEXT NOT NULL,
        target_class_id TEXT NOT NULL UNIQUE REFERENCES classes(id),
        as_of_ms INTEGER NOT NULL,
        UNIQUE (source_instance, epoch)
    );
    CREATE TABLE IF NOT EXISTS import_refs (
        batch_id TEXT NOT NULL REFERENCES import_batches(batch_id),
        entity_type TEXT NOT NULL,
        source_id TEXT NOT NULL,
        payload_digest TEXT NOT NULL,
        target_ref TEXT NOT NULL,
        PRIMARY KEY (batch_id, entity_type, source_id)
    );
`;

function stop(code) {
    throw Object.assign(new Error(), { code });
}

const hasTable = (db, table) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table));

function assertDatabase(db) {
    const integrity = db.prepare('PRAGMA integrity_check').pluck().all();
    if (integrity.length !== 1 || integrity[0] !== 'ok') stop('INTEGRITY_CHECK_FAILED');
    if (db.pragma('foreign_key_check').length) stop('FOREIGN_KEY_CHECK_FAILED');
}

function nonempty(file) {
    try {
        return fs.statSync(file).size !== 0;
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return false;
    }
}

function databaseImage(file) {
    const hasPendingPages = () => nonempty(file + '-wal') || nonempty(file + '-journal');
    if (hasPendingPages()) stop('TARGET_REQUIRES_CLOSED_SNAPSHOT');
    const before = fs.statSync(file, { bigint: true });
    const bytes = fs.readFileSync(file);
    const after = fs.statSync(file, { bigint: true });
    if (hasPendingPages() || before.ino !== after.ino || before.mtimeNs !== after.mtimeNs
        || before.size !== after.size || BigInt(bytes.length) !== after.size) stop('TARGET_CHANGED');
    if (!bytes.subarray(0, 16).equals(Buffer.from('SQLite format 3\0'))) stop('TARGET_NOT_SQLITE');
    return bytes;
}

function readSnapshot(file, handler) {
    const bytes = databaseImage(file);
    const fingerprint = sha256(bytes);
    // Deserialized SQLite opens in memory. An offline WAL-mode image with no pending pages is complete.
    bytes[18] = 1;
    bytes[19] = 1;
    const db = new Database(bytes, { readonly: true });
    return Promise.resolve().then(() => handler(db, fingerprint)).finally(() => db.close());
}

function resolveTarget(input) {
    const file = fs.realpathSync(input);
    const stat = fs.statSync(file);
    const within = (base) => {
        if (!base) return false;
        let root;
        try { root = fs.realpathSync(base); } catch { root = path.resolve(base); }
        return file === root || file.startsWith(root + path.sep);
    };
    if (!stat.isFile() || stat.nlink !== 1 || within(path.join(os.homedir(), 'Projects', 'qiwu7'))
        || within(path.join(os.homedir(), 'Projects', 'classmanager'))
        || within(path.join(__dirname, '..', '..', 'database')) || within(process.env.CLASSMANAGER_DB_PATH)
        || within(process.env.CLASSMANAGER_STATE_ROOT)) stop('UNSAFE_TARGET_PATH');
    return file;
}

function requirePrivateScratch(file) {
    const parent = path.dirname(file);
    const scratchRoots = [...new Set([os.tmpdir(), '/tmp'].filter(fs.existsSync).map((root) => fs.realpathSync(root)))];
    if (!scratchRoots.some((root) => parent.startsWith(root + path.sep))
        || (fs.statSync(parent).mode & 0o077) !== 0) stop('APPLY_REQUIRES_PRIVATE_TEMP_DIRECTORY');
}

function batchFor(db, plan) {
    if (hasTable(db, 'import_batches') !== hasTable(db, 'import_refs')) stop('INCOMPLETE_IMPORT_SCHEMA');
    if (!hasTable(db, 'import_batches')) return null;
    const row = db.prepare('SELECT * FROM import_batches WHERE source_instance = ? AND epoch = ?')
        .get(plan.sourceInstance, plan.epoch);
    if (row && (row.rev !== plan.rev || row.payload_digest !== plan.payloadDigest || row.as_of_ms !== plan.asOf)) {
        stop('SOURCE_PAYLOAD_CONFLICT');
    }
    return row || null;
}

function targetConflicts(db, plan) {
    const conflicts = {};
    if (db.prepare('SELECT 1 FROM users WHERE lower(username) = lower(?)').get(plan.teacherUsername)) {
        conflicts.teacher_username_taken = 1;
    }
    const checkNo = db.prepare('SELECT 1 FROM student_accounts WHERE student_no = ?');
    const collisions = plan.students.filter((student) => student.studentNo && checkNo.get(student.studentNo)).length;
    if (collisions) conflicts.target_student_number_taken = collisions;
    return conflicts;
}

function archiveParts(domain, value) {
    const bytes = Buffer.from(json(value));
    const key = sha256(domain);
    const parts = [];
    for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
        parts.push(bytes.subarray(offset, offset + CHUNK_BYTES).toString('base64'));
    }
    const count = Array.isArray(value) ? value.length : isObject(value) ? Object.keys(value).length : Number(value != null);
    return { key, parts, sha: sha256(bytes), count };
}

function addArchive(db, classId, plan, putRef) {
    const index = {};
    for (const [domain, value] of Object.entries(plan.archive)) {
        const { key, parts, sha, count } = archiveParts(domain, value);
        parts.forEach((value, i) => upsertPluginStorageValue(db, classId, ARCHIVE, key + '/' + i, value));
        Object.defineProperty(index, domain, { value: { key, parts: parts.length, sha256: sha, count }, enumerable: true });
        putRef('archive', domain, sha, key);
    }
    if (Buffer.byteLength(JSON.stringify(index)) > 64 * 1024) stop('ARCHIVE_INDEX_TOO_LARGE');
    upsertPluginStorageValue(db, classId, ARCHIVE, 'index', index);
}

function ledgerRecord(batchId, point, enrollments, names, seq) {
    const id = 'qled_' + digest([batchId, point.kind, point.sourceId]).slice(0, 32);
    const { category, subCategory } = normalizeStandardCategory(point.category);
    const amount = point.delta / 100;
    const meta = buildV1CompatibleMeta({
        historyId: id, studentId: point.sid, studentName: names.get(point.sid), val: amount,
        snapshot: {}, type: point.delta < 0 ? 'deduct' : 'bonus', scene: '班级', category,
        extra: { source: 'qiwu7-import', extraFields: { sourcePluginId: ARCHIVE } }
    });
    return {
        id, enrollment_id: enrollments.get(point.sid), delta_zizai: point.positive / 100, delta_penalty: 0,
        delta_balance: amount, category, sub_category: subCategory ?? null, reason: point.reason,
        idempotency_key: 'qiwu7:' + id, event_ts_ms: point.ts, seq, meta_json: meta
    };
}

function orderedPoints(plan) {
    return [...plan.pointRows].sort((a, b) => a.ts - b.ts || a.kind.localeCompare(b.kind) || a.sourceId.localeCompare(b.sourceId));
}

function insertBatch(db, plan, teacherPassword) {
    const batchId = 'qiwu7_' + digest([plan.sourceInstance, plan.epoch]).slice(0, 28);
    const classId = 'cls_' + batchId;
    const teacherId = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, ?, 'user')")
        .run(plan.teacherUsername, hashPassword(teacherPassword)).lastInsertRowid);
    ensureClassForUser(db, teacherId, { classId, title: plan.className, config: plan.config });
    const store = createV2CompatStore({ db, userId: teacherId, classId });
    const write = (key, value) => store.upsertDataKey(key, value, { emitEvents: false });
    write('config', plan.config);
    write('students', plan.students);
    const enrollmentRows = db.prepare('SELECT id, profile_json FROM class_enrollments WHERE class_id = ?').all(classId);
    const enrollments = new Map(enrollmentRows.map((row) => [JSON.parse(row.profile_json).legacyId, row.id]));
    const names = new Map(plan.students.map(({ id, name }) => [id, name]));
    const setPin = db.prepare('UPDATE class_enrollments SET pin_hash = ?, must_change_pin = 1 WHERE id = ?');
    for (const id of enrollments.values()) setPin.run(hashPassword(String(randomInt(100000, 1000000))), id);
    write('attendanceRecords', stripDerivedAttendanceRecords(plan.attendance));
    write('treasures', plan.prizes);
    write('examArchives', { version: 1, exams: plan.exams });
    // The existing review binding lets V1 reconstruct scores while all student exam readers require a real enrollment ID.
    db.prepare("UPDATE exam_scores SET enrollment_id = 'review:' || enrollment_id WHERE class_id = ?").run(classId);
    write('__meta', { updatedAt: plan.asOf });
    db.prepare('INSERT INTO import_batches VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(batchId, plan.sourceInstance, plan.epoch, plan.rev, plan.payloadDigest, classId, plan.asOf);
    const insertRef = db.prepare('INSERT INTO import_refs VALUES (?, ?, ?, ?, ?)');
    const putRef = (kind, sourceId, sha, target) => insertRef.run(batchId, kind, sourceId, sha, target);
    for (const student of plan.students) putRef('student', student.id, digest(student), enrollments.get(student.id));
    const insertLedger = db.prepare(`
        INSERT INTO point_ledger (id, class_id, enrollment_id, delta_zizai, delta_penalty, delta_balance,
            scene, category, sub_category, reason, status, operator_type, operator_id, operator_label,
            source_plugin_id, idempotency_key, event_ts_ms, seq, meta_json)
        VALUES (@id, @classId, @enrollment_id, @delta_zizai, @delta_penalty, @delta_balance,
            '班级', @category, @sub_category, @reason, 'applied', 'system', 'qiwu7-import', '离线迁移',
            @archive, @idempotency_key, @event_ts_ms, @seq, @meta_json)
    `);
    orderedPoints(plan).forEach((point, index) => {
        const row = ledgerRecord(batchId, point, enrollments, names, index + 1);
        insertLedger.run({ ...row, classId, archive: ARCHIVE });
        putRef(point.kind, point.sourceId, digest(point), row.id);
    });
    updateDomainFlag(db, classId, 'hasHistory', true);
    const insertWhisper = db.prepare(`
        INSERT INTO class_whispers (id, class_id, enrollment_id, student_name, content, created_at_ms)
        VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const row of plan.whispers) {
        const id = 'qwh_' + digest([batchId, row.id]).slice(0, 32);
        insertWhisper.run(id, classId, enrollments.get(row.sid), names.get(row.sid), row.content, row.ts);
        putRef('feedback', row.id, digest(row), id);
    }
    addArchive(db, classId, plan, putRef);
    return batchFor(db, plan);
}

function verifyBatch(db, batch, plan) {
    assertDatabase(db);
    const classId = batch.target_class_id;
    const check = (found, expected, code) => {
        if (json(found) !== json(expected)) stop(code);
    };
    const owner = db.prepare(`
        SELECT c.owner_teacher_id, c.title, u.username, u.role, ct.role AS class_role FROM classes c
        JOIN users u ON u.id = c.owner_teacher_id
        JOIN class_teachers ct ON ct.class_id = c.id AND ct.teacher_id = u.id WHERE c.id = ?
    `).get(classId);
    if (!owner || owner.title !== plan.className || owner.username !== plan.teacherUsername
        || owner.role !== 'user' || owner.class_role !== 'owner') stop('OWNER_MISMATCH');
    const refs = new Map(db.prepare('SELECT * FROM import_refs WHERE batch_id = ?').all(batch.batch_id)
        .map((row) => [json([row.entity_type, row.source_id]), row]));
    function checkRef(kind, id, hash, target) {
        const key = json([kind, id]);
        const ref = refs.get(key);
        if (!ref || ref.payload_digest !== hash || ref.target_ref !== target) stop('REFERENCE_MISMATCH');
        refs.delete(key);
    }
    const enrolled = db.prepare(`
        SELECT e.id, e.zizai, e.penalty, e.balance, e.group_id, e.profile_json, e.pin_hash,
            e.must_change_pin, e.status, a.name, a.student_no FROM class_enrollments e
        JOIN student_accounts a ON a.id = e.student_account_id WHERE e.class_id = ?
    `).all(classId);
    const bySid = new Map(enrolled.map((row) => [JSON.parse(row.profile_json).legacyId, row]));
    if (enrolled.length !== plan.students.length || bySid.size !== enrolled.length) stop('ROSTER_MISMATCH');
    const enrollments = new Map();
    const names = new Map();
    for (const student of plan.students) {
        const row = bySid.get(student.id);
        if (!row || row.status !== 'active' || !row.pin_hash || row.must_change_pin !== 1) stop('ROSTER_MISMATCH');
        check([row.name, row.student_no, row.group_id, row.balance, row.zizai, row.penalty],
            [student.name, student.studentNo || null, student.group || null, student.balance, student.zizai, 0],
            'STUDENT_BALANCE_OR_PROFILE_MISMATCH');
        checkRef('student', student.id, digest(student), row.id);
        enrollments.set(student.id, row.id);
        names.set(student.id, student.name);
    }

    const actualLedger = db.prepare(`
        SELECT id, enrollment_id, delta_zizai, delta_penalty, delta_balance, category, sub_category, reason,
            idempotency_key, event_ts_ms, seq, meta_json, scene, operator_type, source_plugin_id, status
        FROM point_ledger WHERE class_id = ? ORDER BY seq
    `).all(classId);
    const ledgerTotals = new Map(enrolled.map(({ id }) => [id, [0, 0, 0]]));
    const points = orderedPoints(plan);
    if (actualLedger.length !== points.length) stop('LEDGER_COUNT_MISMATCH');
    points.forEach((point, index) => {
        const row = ledgerRecord(batch.batch_id, point, enrollments, names, index + 1);
        check(actualLedger[index], { ...row, scene: '班级', operator_type: 'system', source_plugin_id: ARCHIVE, status: 'applied' }, 'LEDGER_ROW_MISMATCH');
        checkRef(point.kind, point.sourceId, digest(point), row.id);
        const sums = ledgerTotals.get(row.enrollment_id);
        sums[0] += Math.round(actualLedger[index].delta_zizai * 100);
        sums[1] += Math.round(actualLedger[index].delta_penalty * 100);
        sums[2] += Math.round(actualLedger[index].delta_balance * 100);
    });
    for (const row of enrolled) check(ledgerTotals.get(row.id),
        [row.zizai, row.penalty, row.balance].map((value) => Math.round(value * 100)), 'THREE_AXIS_TOTAL_MISMATCH');

    const store = createV2CompatStore({ db, userId: owner.owner_teacher_id, classId });
    const v1 = store.readAllData();
    // Keep imported data round-trippable through the pinned V1 POST domain limits in server.js.
    for (const [key, limitKiB] of Object.entries({
        config: 512, students: 1024, history: 2048, attendanceRecords: 2048, treasures: 512, examArchives: 2048
    })) {
        if (Buffer.byteLength(json(v1[key] ?? null)) > limitKiB * 1024) stop('V1_DOMAIN_TOO_LARGE');
    }
    check(v1.config, plan.config, 'V1_CONFIG_MISMATCH');
    check(v1.__meta, { updatedAt: plan.asOf }, 'V1_META_MISMATCH');
    check(v1.attendanceRecords, stripDerivedAttendanceRecords(plan.attendance), 'ATTENDANCE_MISMATCH');
    check(v1.treasures, plan.prizes, 'TREASURE_MISMATCH');
    for (const key of ['storage', 'logs', 'redemptionHistory', 'dailyUsageCounts', 'dailyRedemptionCounts']) {
        if (v1[key] != null && Object.keys(v1[key]).length) stop('UNSUPPORTED_TREASURE_ACTIVITY');
    }
    check(v1.examArchives, { version: 1, exams: plan.exams }, 'EXAM_MISMATCH');
    if (db.prepare("SELECT 1 FROM exam_scores WHERE class_id = ? AND enrollment_id NOT LIKE 'review:%'").get(classId)) {
        stop('EXAM_PRIVACY_MISMATCH');
    }
    if (v1.history?.length !== points.length || v1.students?.length !== enrolled.length) stop('V1_PROJECTION_MISMATCH');

    const feedback = new Map(db.prepare('SELECT * FROM class_whispers WHERE class_id = ?').all(classId)
        .map((row) => [row.id, row]));
    for (const row of plan.whispers) {
        const id = 'qwh_' + digest([batch.batch_id, row.id]).slice(0, 32);
        const whisper = feedback.get(id);
        check(whisper && [whisper.enrollment_id, whisper.student_name, whisper.content, whisper.created_at_ms,
            whisper.read_at_ms, whisper.teacher_reply],
        [enrollments.get(row.sid), names.get(row.sid), row.content, row.ts, null, null], 'FEEDBACK_MISMATCH');
        checkRef('feedback', row.id, digest(row), id);
    }
    if (feedback.size !== plan.whispers.length) stop('FEEDBACK_COUNT_MISMATCH');

    const values = new Map(db.prepare('SELECT storage_key, storage_value FROM plugin_storage WHERE class_id = ? AND plugin_id = ?')
        .all(classId, ARCHIVE).map((row) => [row.storage_key, JSON.parse(row.storage_value)]));
    const index = values.get('index');
    if (!index || Object.keys(index).length !== Object.keys(plan.archive).length) stop('ARCHIVE_INDEX_MISMATCH');
    values.delete('index');
    let chunks = 0;
    for (const [domain, value] of Object.entries(plan.archive)) {
        const { key, parts, sha, count } = archiveParts(domain, value);
        check(index[domain], { key, parts: parts.length, sha256: sha, count }, 'ARCHIVE_INDEX_MISMATCH');
        const read = parts.map((_, i) => {
            const storageKey = key + '/' + i;
            const encoded = values.get(storageKey);
            values.delete(storageKey);
            if (typeof encoded !== 'string' || Buffer.byteLength(JSON.stringify(encoded)) > 64 * 1024) stop('ARCHIVE_CHUNK_MISMATCH');
            return Buffer.from(encoded, 'base64');
        });
        if (sha256(Buffer.concat(read)) !== sha) stop('ARCHIVE_DIGEST_MISMATCH');
        checkRef('archive', domain, sha, key);
        chunks += parts.length;
    }
    if (values.size || refs.size) stop('UNEXPECTED_IMPORT_ROWS');
    return { reconciledStudents: enrolled.length, reconciledLedger: actualLedger.length, reconciledArchiveChunks: chunks };
}

async function migrate({ target, mode, plan, teacherPassword }) {
    return readSnapshot(target, async (snapshot, fingerprint) => {
        if (!['users', 'classes', 'class_enrollments', 'plugin_storage', 'point_ledger', 'exam_scores', 'class_whispers']
            .every((name) => hasTable(snapshot, name))) stop('TARGET_SCHEMA_REQUIRED');
        const existing = batchFor(snapshot, plan);
        const conflicts = { ...plan.conflicts, ...(existing ? {} : targetConflicts(snapshot, plan)) };
        const summary = { counts: plan.counts, conflicts, resolved: plan.resolved };
        if (Object.keys(conflicts).length) return { ...summary, outcome: 'blocked' };
        if (existing) return { ...summary, ...verifyBatch(snapshot, existing, plan),
            outcome: mode === 'apply' ? 'unchanged' : mode === 'verify-only' ? 'verified' : 'already_imported' };
        if (mode === 'dry-run') return { ...summary, outcome: 'preview' };
        if (mode === 'verify-only') stop('IMPORT_NOT_FOUND');
        requirePrivateScratch(target);
        assertDatabase(snapshot);
        const backupDir = fs.mkdtempSync(path.join(path.dirname(target), 'before-qiwu7-'));
        const backup = path.join(backupDir, 'before.sqlite');
        await snapshot.backup(backup);
        await readSnapshot(backup, assertDatabase);

        const writable = new Database(target, { fileMustExist: true });
        try {
            writable.pragma('foreign_keys = ON');
            writable.transaction(() => {
                if (sha256(databaseImage(target)) !== fingerprint) stop('TARGET_CHANGED');
                if (Object.keys(targetConflicts(writable, plan)).length) stop('TARGET_CHANGED');
                writable.exec(IMPORT_SCHEMA);
                const batch = insertBatch(writable, plan, teacherPassword || randomBytes(24).toString('base64url'));
                verifyBatch(writable, batch, plan);
            }).immediate();
        } finally {
            writable.close();
        }
        const checked = await readSnapshot(target, (db) => verifyBatch(db, batchFor(db, plan), plan));
        return { ...summary, ...checked, outcome: 'applied', backupVerified: true };
    });
}

module.exports = { migrate, resolveTarget };
