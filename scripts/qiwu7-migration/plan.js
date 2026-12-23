const { createHash } = require('node:crypto');

const DAY = 86_400_000;
const ZONE_OFFSET = 8 * 3_600_000;
const DATE_FORMAT = /^\d{4}-\d{2}-\d{2}$/;
const TIME_FORMAT = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);
const PRIVATE_FIELD = /^(?:token|secret|password|password_?hash|hash|salt|pin|pin_?hash|csrf|cookie|tls(?:Key|Cert)|sessionToken)$/i;
const RAW_SCORE_COLUMNS = {
    语文: 'chineseScore', 数学: 'mathScore', 英语: 'englishScore', 物理: 'physicsScore',
    化学: 'chemistryRaw', 生物: 'biologyRaw', 地理: 'geographyRaw'
};
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const identifier = (value) => typeof value === 'string' && /^[a-zA-Z0-9._:-]{1,120}$/.test(value) && !RESERVED.has(value);
const json = (value) => JSON.stringify(value, (key, child) => isObject(child)
    ? Object.fromEntries(Object.keys(child).sort().map((name) => [name, child[name]]))
    : child);
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const digest = (value) => sha256(json(value));

function safeState(value) {
    if (Array.isArray(value)) return value.map(safeState);
    if (typeof value === 'number' && !Number.isFinite(value)) {
        throw Object.assign(new Error(), { code: 'INVALID_JSON_NUMBER' });
    }
    if (!isObject(value)) return value;
    return Object.fromEntries(Object.entries(value).flatMap(([key, child]) => {
        if (RESERVED.has(key)) throw Object.assign(new Error(), { code: 'UNSAFE_JSON_KEY' });
        return PRIVATE_FIELD.test(key) ? [] : [[key, safeState(child)]];
    }));
}

function dayNumber(text) {
    if (!DATE_FORMAT.test(text || '')) return NaN;
    const millis = Date.parse(text + 'T00:00:00Z');
    return Number.isFinite(millis) && new Date(millis).toISOString().slice(0, 10) === text ? millis / DAY : NaN;
}

function dateKey(day) {
    return new Date(day * DAY).toISOString().slice(0, 10);
}

function asOfMillis(value) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?\+08:00$/.test(value || '')
        || !Number.isFinite(dayNumber(value.slice(0, 10)))
        || !TIME_FORMAT.test(value.slice(11, 16))) return NaN;
    return Date.parse(value);
}

function monday(day) {
    return day - ((day + 3) % 7 + 7) % 7;
}

function weekKey(weekMonday) {
    const year = dateKey(weekMonday + 3).slice(0, 4);
    const first = monday(dayNumber(year + '-01-04'));
    return year + '-W' + String(1 + (weekMonday - first) / 7).padStart(2, '0');
}

function validWeek(key) {
    if (!/^\d{4}-W(?:0[1-9]|[1-4]\d|5[0-3])$/.test(key || '')) return false;
    const first = monday(dayNumber(key.slice(0, 4) + '-01-04'));
    return weekKey(first + 7 * (Number(key.slice(6)) - 1)) === key;
}

function countedWeeks(today, scoreStart) {
    const [year, month, day] = dateKey(today).split('-').map(Number);
    const monthIndex = month === 10 ? 0 : month === 11 && day <= 29 ? 1
        : month === 12 || (month === 1 && day <= 3) ? 2 : month === 1 ? 3 : -1;
    const autumn = month === 1 ? year - 1 : year;
    const ranges = [
        [autumn + '-10-01', autumn + '-10-31'],
        [autumn + '-11-01', autumn + '-11-29'],
        [autumn + '-12-01', (autumn + 1) + '-01-03'],
        [(autumn + 1) + '-01-04', (autumn + 1) + '-01-31']
    ];
    // The source sums each teaching month separately, including a shared ISO week in both months.
    return ranges.slice(0, monthIndex + 1).flatMap(([start, end], index) => {
        const weeks = [];
        for (let week = monday(dayNumber(start)); week <= dayNumber(end); week += 7) {
            if (week + 6 < today && week + 6 >= scoreStart) {
                weeks.push({ month: index, week: weekKey(week), sunday: week + 6 });
            }
        }
        return weeks;
    });
}

const toMinor = (value) => {
    if (typeof value !== 'number' && !(typeof value === 'string' && /^-?\d+(?:\.\d{1,2})?$/.test(value))) return NaN;
    const numeric = Number(value);
    const minor = Math.round(numeric * 100);
    return Number.isSafeInteger(minor) && Math.abs(minor) <= 100_000_000 && minor / 100 === numeric ? minor : NaN;
};

function makePlan({ rawState, study, users, resolutions, asOf, className, teacherUsername }) {
    const conflicts = {};
    let resolved = 0;
    const conflict = (code) => { conflicts[code] = (conflicts[code] || 0) + 1; };
    const resolutionKinds = ['studentNames', 'studentNumbers', 'orphanStudents', 'amounts', 'timestamps', 'dates', 'times', 'examStudents'];
    const usedResolutions = new Set();
    function replace(kind, key, value) {
        const overrides = resolutions[kind];
        if (!isObject(overrides) || !Object.hasOwn(overrides, key)) return value;
        usedResolutions.add(json([kind, key]));
        resolved += 1;
        return overrides[key];
    }
    const timestamp = (key, value, { optional = false, zero = false } = {}) => {
        const stamp = replace('timestamps', key, value);
        if (stamp == null && optional) return null;
        if (!Number.isSafeInteger(stamp) || stamp < (zero ? 0 : 1) || stamp > asOf) {
            conflict('invalid_timestamp');
            return null;
        }
        return stamp;
    };
    const sourceDate = (key, value) => {
        const date = replace('dates', key, value);
        if (!Number.isFinite(dayNumber(date))) conflict('invalid_date');
        return date;
    };
    const amount = (key, value, minimum = 1) => {
        const fixed = replace('amounts', key, value);
        const minor = toMinor(fixed);
        if (Number.isFinite(minor) && minor >= minimum) return minor;
        conflict('invalid_amount_or_precision');
        return 0;
    };

    const state = safeState(rawState);
    if (!isObject(state) || state.format !== 2 || !identifier(state.epoch)
        || !Number.isSafeInteger(state.rev) || state.rev < 0 || !isObject(state.master) || !isObject(state.shared)) {
        throw Object.assign(new Error(), { code: 'INVALID_SOURCE_STATE' });
    }
    const sourceInstance = state.sourceInstance ?? 'qiwu7';
    if (!identifier(sourceInstance)) throw Object.assign(new Error(), { code: 'INVALID_SOURCE_INSTANCE' });
    timestamp('state', state.ts, { optional: true });
    const { master, shared } = state;
    for (const [section, keys] of [
        [shared, ['tomb', 'attTomb', 'prizeTomb', 'orderTomb', 'praiseTomb']],
        [master, ['pushedReportTomb', 'pushedGrowthTomb']]
    ]) {
        for (const key of keys) {
            if (section[key] == null) continue;
            if (!isObject(section[key])) {
                conflict('invalid_tombstones');
                continue;
            }
            for (const [id, stamp] of Object.entries(section[key])) timestamp(key + '/' + id, stamp);
        }
    }
    const settings = isObject(master.settings) ? master.settings : {};
    const today = Math.floor((asOf + ZONE_OFFSET) / DAY);
    const start = settings.scoreStartDate ? dayNumber(sourceDate('settings/scoreStartDate', settings.scoreStartDate)) : -Infinity;
    const settlements = countedWeeks(today, start);
    const base = amount('settings/baseScore', settings.baseScore ?? 0, 0);
    const weeks = new Set(settlements.map(({ week }) => week));
    const studentBySid = new Map();
    const sourceNames = new Map();
    const names = new Set();
    const numbers = new Set();
    if (!Array.isArray(master.students) || !master.students.length || master.students.length > 200) conflict('invalid_roster');
    for (const student of Array.isArray(master.students) ? master.students : []) {
        const sid = student?.id;
        if (!identifier(sid) || studentBySid.has(sid)) {
            conflict('invalid_or_duplicate_sid');
            continue;
        }
        const renamed = replace('studentNames', sid, student.name);
        const name = typeof renamed === 'string' ? renamed.normalize('NFC').trim() : '';
        if (!name || name.length > 40 || RESERVED.has(name)) conflict('invalid_name');
        if (names.has(name)) conflict('duplicate_name');
        names.add(name);
        const studentNo = replace('studentNumbers', sid, student.studentNo ?? student.student_no ?? null);
        const number = studentNo == null ? null : typeof studentNo === 'string' ? studentNo.trim() : '';
        if (studentNo != null && (!number || number.length > 64)) conflict('invalid_student_number');
        if (number && numbers.has(number)) conflict('duplicate_student_number');
        if (number) numbers.add(number);
        const originalName = student.name;
        if (!sourceNames.has(originalName)) sourceNames.set(originalName, []);
        sourceNames.get(originalName).push(sid);
        studentBySid.set(sid, {
            id: sid, name, studentNo: number, group: student.group == null ? null : String(student.group),
            role: typeof student.role === 'string' ? student.role : '',
            balance: 0, zizai: 0, penalty: 0
        });
    }

    function resolveSid(sid) {
        if (studentBySid.has(sid)) return sid;
        const mapped = replace('orphanStudents', sid, undefined);
        if (mapped === null) return null; // Explicit archive-only disposition.
        if (studentBySid.has(mapped)) return mapped;
        conflict('orphan_sid');
        return null;
    }

    function rows(section, key) {
        if (section[key] == null) return [];
        if (!Array.isArray(section[key])) {
            conflict('invalid_collection');
            return [];
        }
        const seen = new Set();
        return section[key].filter((row) => {
            if (!identifier(row?.id) || seen.has(row.id)) {
                conflict('invalid_or_duplicate_entity_id');
                return false;
            }
            seen.add(row.id);
            return true;
        });
    }

    const orderCosts = new Map();
    const pointRows = [];
    const addPoint = (kind, sourceId, sid, delta, ts, reason, category, positive = 0) => {
        pointRows.push({ kind, sourceId, sid, delta, ts, reason, category, positive });
    };
    const details = new Map();
    for (const row of rows(shared, 'records')) {
        const ref = 'records/' + row.id;
        const sid = resolveSid(row.studentId);
        if (row.actorSid) resolveSid(row.actorSid);
        const ts = timestamp(ref, row.ts);
        const minor = amount(ref, row.amount);
        if (!['bonus', 'deduct'].includes(row.type) || !validWeek(row.weekKey)) conflict('invalid_point_record');
        if (!sid || shared.tomb?.[row.id] != null || !weeks.has(row.weekKey)) continue;
        const delta = row.type === 'bonus' ? minor : -minor;
        addPoint('record', row.id, sid, delta, ts, String(row.reason || '迁移积分记录'), String(row.cat || '其他'), Math.max(0, delta));
        const key = json([sid, row.weekKey]);
        const list = details.get(key) || [];
        list.push({ delta, ts, id: row.id });
        details.set(key, list);
    }

    const prizes = [];
    for (const row of rows(shared, 'prizes')) {
        const price = amount('prizes/' + row.id, row.cost);
        timestamp('prizes/' + row.id, row.ts, { optional: true });
        if (typeof row.name !== 'string' || !row.name.trim()
            || (row.stock != null && (!Number.isSafeInteger(row.stock) || row.stock < -1))) {
            conflict('invalid_prize');
        }
        if (shared.prizeTomb?.[row.id] != null) continue;
        prizes.push({
            id: row.id, name: row.name, price: price / 100, stock: row.active === false ? 0 : Math.max(0, row.stock ?? 0),
            desc: String(row.desc || ''), rarity: 'N'
        });
    }
    let approvedOrders = 0;
    for (const row of rows(shared, 'prizeOrders')) {
        const ref = 'prizeOrders/' + row.id;
        const sid = resolveSid(row.sid);
        const ts = timestamp(ref, row.ts);
        const statusTs = timestamp(ref + '/statusTs', row.statusTs, { optional: true, zero: true });
        const cost = amount(ref, row.cost);
        if (!['pending', 'approved', 'rejected'].includes(row.status)) conflict('invalid_order_status');
        if (!sid || row.status !== 'approved' || shared.orderTomb?.[row.id] != null) continue;
        approvedOrders += 1;
        orderCosts.set(sid, (orderCosts.get(sid) || 0) + cost);
        addPoint('order', row.id, sid, -cost, statusTs || ts, '源订单审批扣款', '兑奖');
    }

    const totals = new Map();
    for (const sid of studentBySid.keys()) {
        const visited = new Set();
        let minor = 0;
        let roundedSource = 0;
        for (const { month, week, sunday } of settlements) {
            const matching = details.get(json([sid, week])) || [];
            const delta = matching.reduce((total, row) => total + row.delta, 0);
            minor += base + delta;
            roundedSource += Number((base / 100 + matching.reduce((total, row) => total + row.delta / 100, 0)).toFixed(2));
            if (base) addPoint('week_base', sid + '/' + month + '/' + week, sid, base,
                (sunday + 1) * DAY - ZONE_OFFSET, '已结周基础分', '班务', base);
            if (visited.has(week)) {
                for (const row of matching) addPoint('week_overlap', row.id + '/' + month, sid, row.delta, row.ts,
                    '跨教学月周分结转', '班务', Math.max(0, row.delta));
            }
            visited.add(week);
        }
        const redeemed = orderCosts.get(sid) || 0;
        const expected = Math.round(Number((roundedSource - redeemed / 100).toFixed(2)) * 100);
        const correction = expected - (minor - redeemed);
        if (correction) addPoint('rounding', sid, sid, correction, asOf, '源学期积分舍入差额', '其他');
        totals.set(sid, expected);
    }
    const positiveTotals = new Map();
    for (const row of pointRows) positiveTotals.set(row.sid, (positiveTotals.get(row.sid) || 0) + row.positive);
    for (const student of studentBySid.values()) {
        student.balance = totals.get(student.id) / 100;
        student.zizai = (positiveTotals.get(student.id) || 0) / 100;
    }

    const attendance = Object.create(null);
    let sourceAttendance = 0;
    let importedAttendance = 0;
    for (const [rawDate, day] of Object.entries(shared.attendance || {})) {
        const date = sourceDate('attendance/' + rawDate, rawDate);
        for (const [session, entries] of Object.entries(day || {})) {
            if (!identifier(session) || !isObject(entries)) {
                conflict('invalid_attendance_structure');
                continue;
            }
            for (const [rawSid, row] of Object.entries(entries)) {
                sourceAttendance += 1;
                const key = rawDate + '|' + session + '|' + rawSid;
                const sid = resolveSid(rawSid);
                const stamp = timestamp('attendance/' + key, row?.ts, { optional: true });
                if (!sid || shared.attTomb?.[key] != null || row?.isDerived === true || !['ok', 'late'].includes(row?.status)) continue;
                const time = replace('times', 'attendance/' + key, row.time);
                const clockStamp = Date.parse(date + 'T' + time + ':00+08:00');
                if (!TIME_FORMAT.test(time || '') || clockStamp > asOf) {
                    conflict('invalid_attendance_time');
                    continue;
                }
                const studentName = studentBySid.get(sid).name;
                const person = ((attendance[date] ??= Object.create(null))[studentName] ??= Object.create(null));
                if (person[session]) conflict('duplicate_attendance_projection');
                person[session] = { status: row.status, checkTime: time,
                    timestamp: stamp ?? clockStamp, source: 'qiwu7-import' };
                importedAttendance += 1;
            }
        }
    }

    const exams = [];
    for (const exam of rows(master, 'exams')) {
        const records = {};
        const date = sourceDate('exams/' + exam.id, exam.date);
        for (const [name, scores] of Object.entries(exam.scores || {})) {
            const key = exam.id + '/' + name;
            const sourceIds = sourceNames.get(name) || [];
            const sid = replace('examStudents', key, sourceIds.length === 1 ? sourceIds[0] : undefined);
            if (sid === null) continue;
            if (!studentBySid.has(sid)) {
                conflict(sourceIds.length > 1 ? 'ambiguous_exam_student' : 'orphan_exam_student');
                continue;
            }
            if (!isObject(scores) || Object.hasOwn(records, sid)
                || Object.values(scores).some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
                conflict('invalid_exam_scores');
                continue;
            }
            const columns = Object.entries(scores).flatMap(([subject, value]) => Object.hasOwn(RAW_SCORE_COLUMNS, subject)
                ? [[RAW_SCORE_COLUMNS[subject], value]] : []);
            records[sid] = { subjectScores: scores, ...Object.fromEntries(columns) };
        }
        exams.push({ id: exam.id, name: String(exam.name || ''), date, subjects: exam.subjects || [], records });
    }

    const whispers = rows(shared, 'studentFeedbacks').flatMap((row) => {
        const sid = resolveSid(row.sid ?? row.studentId);
        const ts = timestamp('studentFeedbacks/' + row.id, row.ts);
        if (typeof row.text !== 'string' || !row.text) conflict('invalid_feedback');
        return sid ? [{ id: row.id, sid, ts, content: row.text }] : [];
    });

    for (const [key, identityFields] of [
        ['attendanceRemarks', ['studentId']], ['nominations', ['sid']],
        ['praises', ['toSid', 'fromSid']], ['studyLog', ['sid']]
    ]) {
        for (const row of rows(shared, key)) {
            for (const field of identityFields) {
                if (row[field] || field !== 'fromSid') resolveSid(row[field]);
            }
            timestamp(key + '/' + row.id, row.ts, { optional: true });
            for (const field of ['statusTs', 'startTs', 'endTs']) {
                timestamp(key + '/' + row.id + '/' + field, row[field], { optional: true, zero: field === 'statusTs' });
            }
            if (row.date != null) sourceDate(key + '/' + row.id, row.date);
            if (key === 'nominations') {
                amount(key + '/' + row.id, row.amount);
                if (row.approvedAmount != null) amount(key + '/' + row.id + '/approvedAmount', row.approvedAmount, 0);
            }
        }
    }
    for (const identity of Object.values(users)) {
        if (identity.role === 'personal') resolveSid(identity.sid);
    }
    for (const [sid, run] of Object.entries(study || {})) {
        resolveSid(sid);
        timestamp('study/' + sid + '/startTs', run?.startTs);
        timestamp('study/' + sid + '/pausedAt', run?.pausedAt, { optional: true, zero: true });
        for (const [i, segment] of (Array.isArray(run?.segments) ? run.segments : []).entries()) {
            timestamp('study/' + sid + '/segments/' + i + '/start', segment?.[0]);
            timestamp('study/' + sid + '/segments/' + i + '/end', segment?.[1]);
        }
    }

    const sessions = (Array.isArray(settings.sessions) ? settings.sessions : []).map((session) => {
        if (!identifier(session?.id) || !TIME_FORMAT.test(session.start || '') || !TIME_FORMAT.test(session.deadline || '')
            || session.start > session.deadline) conflict('invalid_attendance_session');
        return { id: session?.id, name: session?.name || session?.id, start: session?.start,
            lateTime: session?.deadline, end: session?.deadline };
    });
    if (new Set(sessions.map(({ id }) => id)).size !== sessions.length) conflict('invalid_attendance_session');
    const config = {
        systemConfig: {
            className, enabledFeatures: { pet: false, battle: false },
            organization: { groups: [...new Set([...studentBySid.values()].map(({ group }) => group).filter(Boolean))] },
            attendance: { schedule: sessions, penaltyRules: { punctual: 0, late: 0, absent: 0, perfectAttendance: 0 } }
        }
    };

    const archive = {
        ...Object.fromEntries(Object.entries(master).map(([key, value]) => ['master/' + key, value])),
        ...Object.fromEntries(Object.entries(shared).map(([key, value]) => ['shared/' + key, value])),
        'source/state': Object.fromEntries(Object.entries(state).filter(([key]) => !['master', 'shared'].includes(key))),
        'source/study': safeState(study),
        'source/identities': users
    };
    const media = (Array.isArray(master.rulesBlocks) ? master.rulesBlocks : []).flatMap((block, index) => {
        if (block?.type !== 'image' || typeof block.src !== 'string') return [];
        const match = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(block.src);
        if (!match) {
            if (block.src.startsWith('data:')) conflict('invalid_embedded_media');
            return [{ index, kind: 'reference', sha256: sha256(block.src) }];
        }
        const bytes = Buffer.from(match[2], 'base64');
        if (!bytes.length || bytes.toString('base64') !== match[2]) conflict('invalid_embedded_media');
        return [{ index, kind: 'embedded', mime: match[1], bytes: bytes.length, sha256: sha256(bytes) }];
    });
    const praiseProjection = (Array.isArray(shared.praises) ? shared.praises : [])
        .filter((row) => row?.id && shared.praiseTomb?.[row.id] == null)
        .map((row) => {
            const view = { id: row.id, toSid: row.toSid, reason: row.reason, ts: row.ts, anon: row.anon === true };
            return row.anon ? view : { ...view, fromSid: row.fromSid, fromName: row.fromName };
        });
    archive['projection/praises'] = praiseProjection;
    archive['projection/media'] = media;
    archive['projection/settledWeeks'] = settlements;
    archive['source/resolutions'] = safeState(resolutions);

    for (const [kind, overrides] of Object.entries(resolutions)) {
        if (!resolutionKinds.includes(kind) || !isObject(overrides)) {
            conflict('invalid_resolution');
            continue;
        }
        for (const key of Object.keys(overrides)) {
            if (!usedResolutions.has(json([kind, key]))) conflict('unused_resolution');
        }
    }
    const students = [...studentBySid.values()];
    return {
        sourceInstance, epoch: state.epoch, rev: state.rev, asOf, config, className, teacherUsername,
        payloadDigest: digest({ archive, asOf, className, teacherUsername }),
        students, pointRows, attendance, prizes, exams, whispers, archive, conflicts, resolved,
        counts: {
            students: students.length, sourceRecords: shared.records?.length ?? 0, ledgerRows: pointRows.length,
            settledTeachingWeeks: settlements.length, approvedOrders, sourceAttendance, attendance: importedAttendance,
            prizes: prizes.length, exams: exams.length, examScores: exams.reduce((n, exam) => n + Object.keys(exam.records).length, 0),
            whispers: whispers.length, embeddedMedia: media.filter((row) => row.kind === 'embedded').length,
            mediaReferences: media.filter((row) => row.kind === 'reference').length,
            archiveOnlyAttendance: sourceAttendance - importedAttendance,
            archiveDomains: Object.keys(archive).length, balanceMinor: [...totals.values()].reduce((a, b) => a + b, 0)
        }
    };
}

module.exports = { makePlan, asOfMillis, safeState, json, digest, sha256, isObject };
