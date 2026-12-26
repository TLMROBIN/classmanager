// Optional, host-owned qiwu7 adaptations. No student data in the marketplace manifest.
const { STD_EVENTS } = require('./event-bus');
const { randomUUID, createHash } = require('node:crypto');
const packages = require('./qiwu-packages');
const { readPluginStorageRow, upsertPluginStorageValue, updateDomainFlag } = require('./v2-store');
const { getStudentLegacyRef, buildV1CompatibleMeta, bumpClassMetaUpdatedAt } = require('./ledger-service');
const { buildTreasureSnapshotForStudent, performTreasureRedeem } = require('./student-actions');
const { buildStudentGrowthArchive } = require('./stage2-growth');

const prefix = 'official.qiwu-';
const day = 86400000;
const settings = (ctx,key) => ctx.pkg?.settings || packages.defaults(key);
const dayStart = ms => Math.floor((ms + day / 3) / day) * day - day / 3;
const date = ms => new Date(ms + day / 3).toISOString().slice(0, 10);
const monday = ms => dayStart(ms) - ((Math.floor((ms + day / 3) / day) + 3) % 7) * day;
const requireValid = (ok, message, status = 400) => {
    if (!ok) throw Object.assign(new Error(message), { qiwuStatus: status });
};
function text(value, max) {
    requireValid(typeof value === 'string' && value.trim() && value.trim().length <= max, '请填写 1 至 ' + max + ' 个字符');
    return value.trim();
}
function points(n, max = 50) {
    requireValid(Number.isInteger(n) && n >= 0 && n <= max, '分值应为 0 至 ' + max + ' 的整数');
    return n;
}
function enabled(db, classId) {
    return Object.keys(packages.active(db, classId));
}
function read(ctx, key, storageKey = 'state', fallback = {}) {
    const row = readPluginStorageRow(ctx.db, ctx.classId, prefix + key, storageKey);
    return row ? JSON.parse(row.storage_value) : fallback;
}
function write(ctx, key, storageKey, data) {
    upsertPluginStorageValue(ctx.db, ctx.classId, prefix + key, storageKey, data);
}
function roster({ db, classId }) {
    return db.prepare(`SELECT ce.id, sa.name, ce.group_id AS team FROM class_enrollments ce
        JOIN student_accounts sa ON sa.id=ce.student_account_id
        WHERE ce.class_id=? AND ce.status='active' ORDER BY ce.rowid`).all(classId);
}
function member({ db, classId }, id) {
    const row = db.prepare(`SELECT ce.*, sa.name FROM class_enrollments ce JOIN student_accounts sa ON sa.id=ce.student_account_id
        WHERE ce.class_id=? AND ce.id=? AND ce.status='active'`).get(classId, text(id, 180));
    requireValid(row, '学生已不在本班', 409);
    return row;
}

// Weekly scores are an evaluation snapshot, never a second posting to the wallet.
function preview(ctx, cfg, start) {
    const { db, classId } = ctx;
    const {base, weight} = settings(ctx,'week');
    const totals = db.prepare(`SELECT enrollment_id, SUM(delta_zizai-delta_penalty) AS net FROM point_ledger
        WHERE class_id=? AND status='applied' AND event_ts_ms>=? AND event_ts_ms<? GROUP BY enrollment_id`)
        .all(classId, start, start + 7 * day);
    const net = new Map(totals.map(r => [r.enrollment_id, r.net]));
    const roles = db.prepare(`SELECT er.enrollment_id, cr.id FROM enrollment_roles er JOIN class_roles cr ON cr.id=er.role_id
        WHERE cr.class_id=?`).all(classId);
    const rows = roster(ctx).map(r => {
        const bonus = roles.filter(a => a.enrollment_id === r.id).reduce((sum, a) => sum + (cfg.roles?.[a.id] || 0), 0);
        const delta = net.get(r.id) || 0;
        return { ...r, bonus, delta, score: Number(((cfg.base ?? base) + bonus + delta * weight).toFixed(2)) };
    }).sort((a,b) => b.score - a.score);
    const groups = new Map();
    for (const r of rows) if (r.team) groups.set(r.team, (groups.get(r.team) || 0) + r.score);
    return { start: date(start), base: cfg.base ?? base, weight, rows,
        groups: Array.from(groups, ([name, score]) => ({ name, score: Number(score.toFixed(2)) })).sort((a,b) => b.score - a.score) };
}
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function weekView(ctx, state) {
    const { db, classId, me, now } = ctx;
    const current = preview(ctx, state, monday(now));
    const history = state.history || [];
    if (me) {
        const own = w => ({ start: w.start, base: w.base, row: w.rows.find(r => r.id === me), note: w.note });
        return { current: own(current), history: history.map(own).filter(w => w.row) };
    }
    const last = preview(ctx, state, monday(now) - 7 * day);
    return { ...state, current, history, last, check: digest(last),
        positions: db.prepare('SELECT id,name FROM class_roles WHERE class_id=?').all(classId) };
}
function trialWeek(ctx,active,candidate) {
    const state = read(ctx,'week');
    const score = pkg => preview({...ctx,pkg},state,monday(ctx.now)).rows;
    const existing = new Map(score(active).map(row=>[row.id,row.score]));
    const rows = score(candidate).map(row=>({name:row.name, before:existing.get(row.id), after:row.score}));
    return {ok:true, rows};
}
function closeWeek(ctx, state, body) {
    const last = preview(ctx, state, monday(ctx.now) - 7 * day);
    requireValid(body.check === digest(last) && last.rows.length, '上周数据已变化或没有学生，请刷新后核对', 409);
    state.history ||= [];
    requireValid(!state.history.some(w => w.start === last.start), '上周已结算', 409);
    state.history.unshift({ ...last, note: text(body.note, 500) });
}

function timerView(ctx, id, timer) {
    const days = { ...timer.days };
    requireValid(!timer.from || (Number.isSafeInteger(timer.from) && timer.from > 0 &&
        Number.isInteger(timer.limit / 60000) && timer.limit > 0 && timer.limit <= 240 * 60000 && Number.isSafeInteger(timer.elapsed) &&
        timer.elapsed >= 0 && timer.elapsed <= timer.limit), '计时记录格式错误');
    const stop = timer.from ? Math.min(ctx.now, timer.from + timer.limit - timer.elapsed) : 0;
    for (let t = timer.from; t && t < stop;) {
        const end = Math.min(stop, dayStart(t) + day);
        days[date(t)] = (days[date(t)] || 0) + end - t;
        t = end;
    }
    const elapsed = (timer.elapsed || 0) + Math.max(0, stop - (timer.from || 0));
    const recent = Array.from({ length: 7 }, (_, i) => ({ day: date(ctx.now - day*i), ms: days[date(ctx.now - day*i)] || 0 }));
    let streak = 0;
    for (let t = ctx.now; days[date(t)] >= 60000; t -= day) streak++;
    return { days, elapsed, recent, streak, id, limit: timer.limit, pomodoro: timer.pomodoro ?? (timer.limit === 1500000), running: !!timer.from && elapsed < timer.limit };
}
function changeTimer(ctx, state, body) {
    const current = timerView(ctx, ctx.me, state);
    requireValid(!state.from || state.from <= ctx.now, '时间异常，请稍后重试', 409);
    state.days = current.days;
    state.elapsed = current.elapsed;
    if (body.action === 'start') {
        requireValid(!state.limit || current.elapsed === state.limit, '请先结束上一次计时', 409);
        state.elapsed = 0;
        const rules = settings(ctx,'timer');
        state.pomodoro = body.pomodoro === true;
        state.limit = (state.pomodoro ? rules.minutes : rules.free) * 60000;
        state.from = ctx.now;
    } else if (body.action === 'pause' && current.running) state.from = null;
    else if (body.action === 'resume' && !state.from && current.elapsed < state.limit) state.from = ctx.now;
    else if (body.action === 'finish' && state.limit) {
        state.from = null;
        state.elapsed = 0;
        state.limit = null;
    } else requireValid(false, '计时状态已变化，请刷新', 409);
}

const categories = ['考勤说明','学生自荐','匿名表扬'];
function publicWall(state, count) {
    return (state.list || []).filter(r => r.kind === '匿名表扬' && r.status === '已通过')
        .slice(0, count).map(r => ({ text: r.content, time: r.time }));
}
function board(db, classId) {
    const active = packages.active(db,classId);
    const keys = Object.keys(active);
    const state = keys.includes('requests') ? read({ db, classId }, 'requests') : {};
    const rule = keys.includes('rules') && read({ db, classId }, 'rules').versions?.[0];
    return { wall: state.kinds && !state.kinds.includes('匿名表扬') ? [] : publicWall(state, active.requests?.settings.wall || 0),
        rule: rule && active.rules.settings.preview ? { title: rule.title, body: rule.body.slice(0, active.rules.settings.preview) } : null };
}
function inbox(ctx) {
    const {count,threshold} = settings(ctx,'inbox');
    return ctx.db.prepare(`SELECT id, event_ts_ms AS time, reason, delta_balance AS delta
        FROM point_ledger WHERE class_id=? AND enrollment_id=? AND status='applied'
        AND abs(delta_balance)>=? ORDER BY event_ts_ms DESC, seq DESC, rowid DESC LIMIT ?`).all(ctx.classId, ctx.me,threshold,count);
}
function snapshot(ctx, key) {
    const { me } = ctx;
    const state = read(ctx, key, key === 'timer' || key === 'inbox' ? me || 'summary' : 'state');
    const revision = state.revision || 0;
    switch (key) {
        case 'week': return { revision, ...weekView(ctx, state) };
        case 'timer': {
            if (me) {
                const { days, ...view } = timerView(ctx, me, state);
                return { revision, ...view };
            }
            return { rows: roster(ctx).map(r => {
                const { streak, recent } = timerView(ctx, r.id, read(ctx, key, r.id));
                return { ...r, streak, recent };
            }) };
        }
        case 'inbox': return me ? { revision, entries: inbox(ctx).map(r => ({ ...r, read: !!state.read?.includes(r.id) })) } : {};
        case 'reports': return me ? { list: (state.list || []).filter(r => r.id === me && !r.withdrawn) }
            : { revision, list: state.list || [], roster: roster(ctx) };
        case 'rules': return { revision, versions: me ? (state.versions || []).slice(0, 1) : state.versions || [] };
        case 'requests':
        case 'orders': {
            const list = state.list || [];
            const kinds = state.kinds || categories;
            const visible = me ? list.filter(r => r.owner === me) : list;
            return { revision, kinds, wall: kinds.includes('匿名表扬') ? publicWall(state, settings(ctx,key).wall) : [],
                list: key === 'orders' ? visible.map(({ token, ...order }) => order) : visible };
        }
    }
}

function credit(ctx, row, amount, item, refund) {
    const { db, now, classId, teacher } = ctx;
    const plugin = prefix + (refund ? 'orders' : 'requests');
    const { historyStudentId } = getStudentLegacyRef(row);
    const category = refund ? '兑奖' : '班务';
    const reason = refund ? '撤销兑换 · ' + item.name : '学生自荐通过';
    const ledgerId = 'pl_' + randomUUID();
    const meta = buildV1CompatibleMeta({
        historyId: ledgerId, studentId: historyStudentId, studentName: row.name, val: amount,
        snapshot: { zizai: row.zizai, balance: row.balance, penalty: row.penalty },
        type: refund ? 'spending' : 'bonus', scene: '班级', category,
        extra: { source: plugin, extraFields: { requestId: item.id } }
    });
    db.prepare('UPDATE class_enrollments SET balance=balance+?, zizai=zizai+? WHERE id=? AND class_id=?')
        .run(amount, refund ? 0 : amount, row.id, classId);
    db.prepare(`INSERT INTO point_ledger (id,class_id,enrollment_id,delta_balance,delta_zizai,scene,category,
        reason,operator_type,operator_id,operator_label,source_plugin_id,idempotency_key,event_ts_ms,seq,meta_json)
        VALUES (?,?,?,?,?,'班级',?,?,'teacher',?,'班主任',?,?,?,(SELECT COALESCE(MAX(seq),0)+1 FROM point_ledger WHERE class_id=?),?)`)
        .run(ledgerId, classId, row.id, amount, refund ? 0 : amount, category, reason, teacher, plugin,
            classId + ':' + plugin + ':' + item.id, now, classId, meta);
    ctx.pendingEvent = {
        eventName: STD_EVENTS.POINTS_CHANGED, sourcePluginId: plugin,
        payload: { enrollmentId: row.id, studentName: row.name, operatorLabel: '班主任', isUndoLog: refund,
            entryType: refund ? 'spending' : 'bonus', suppressPopup: refund, delta: amount,
            deltaZizai: refund ? 0 : amount, deltaPenalty: 0, deltaBalance: amount,
            scene: '班级', category, reason, sourcePluginId: plugin }
    };
    updateDomainFlag(db, classId, 'hasHistory', true);
    bumpClassMetaUpdatedAt(db, classId, now);
}

function quote(ctx, row, itemId) {
    const item = buildTreasureSnapshotForStudent(ctx.db, ctx.classId, row).treasures.find(t => String(t.id) === itemId);
    requireValid(item && item.stock > 0 && Number.isFinite(item.currentPrice), '商品不存在或已售罄', 409);
    requireValid(item.currentPrice >= 0 ? row.balance >= item.currentPrice :
        row.balance < 0 && row.balance - item.currentPrice <= 0, '当前余额不符合兑换条件', 409);
    return item;
}
// Both new terminals pass through this gate. V1 keeps its own workflow.
function redeemOrQueue(options) {
    const { db, classId, enrollmentId, itemId, idempotencyKey, nowMs } = options;
    const pkg = packages.active(db,classId).orders;
    if (!pkg) return performTreasureRedeem(options);
    try {
        return db.transaction(() => {
            const ctx = { db, classId };
            const row = member(ctx, enrollmentId);
            const id = text(String(itemId ?? ''), 140);
            const state = read(ctx, 'orders');
            state.list ||= [];
            const token = idempotencyKey && text(idempotencyKey, 96);
            const old = token && state.list.find(o => o.owner === row.id && o.token === token);
            if (old) {
                requireValid(old.itemId === id, '重复请求的商品不一致', 409);
                return { ok: true, pending: old.status === '待审', replayed: true, itemName: old.name, orderStatus: old.status };
            }
            requireValid(state.list.filter(o => o.owner === row.id && o.time >= dayStart(nowMs)).length < pkg.settings.daily, '当日兑换申请已达上限', 429);
            requireValid(!state.list.some(o => o.owner === row.id && o.itemId === id && o.status === '待审'), '已有该商品的待审申请', 409);
            requireValid(state.list.filter(o=>o.owner===row.id && o.status==='待审').length < pkg.settings.pending, '待审申请已达上限',429);
            const item = quote(ctx, row, id);
            state.list.unshift({ id: randomUUID(), itemId: id, token, owner: row.id, student: row.name, name: item.name,
                cost: item.currentPrice, status: '待审', time: nowMs });
            state.revision = (state.revision || 0) + 1;
            write(ctx, 'orders', 'state', state);
            return { ok: true, pending: true, itemName: item.name, orderStatus: '待审' };
        }).immediate();
    } catch (e) {
        if (!e.qiwuStatus) throw e;
        return { ok: false, status: e.qiwuStatus, error: e.message };
    }
}

function refundOrder(ctx, order) {
    requireValid(!order.archived, '迁移历史仅供查阅', 409);
    requireValid(ctx.maintenance, '请先解锁维护权限再退回库存', 403);
    const row = member(ctx, order.owner);
    const { storageKey } = getStudentLegacyRef(row);
    const get = k => JSON.parse(readPluginStorageRow(ctx.db, ctx.classId, 'official.treasure', k)?.storage_value || 'null');
    const storage = get('storage');
    const treasures = get('treasures');
    const logs = get('logs') || [];
    const item = treasures?.find(t => String(t.id) === order.itemId);
    requireValid(item && item.name === order.name && storage?.[storageKey]?.[order.itemId] >= 1, '商品已使用或已变更，无法退回', 409);
    requireValid(order.cost >= 0, '负价兑换不可自动退回', 409);
    storage[storageKey][order.itemId]--;
    item.stock = Number(item.stock) + 1;
    logs.unshift({ id: randomUUID(), ts: ctx.now, studentName: row.name, action: '退款', itemName: order.name,
        cost: -order.cost, note: '退回未核销商品 ' + order.id });
    for (const [k,v] of Object.entries({ storage, treasures, logs })) {
        upsertPluginStorageValue(ctx.db, ctx.classId, 'official.treasure', k, v);
    }
    credit(ctx, row, order.cost, order, true);
}

function review(ctx, key, state, body) {
    const { me, now } = ctx;
    const orders = key === 'orders';
    const entry = state.list?.find(r => r.id === body.id && (!me || r.owner === me));
    requireValid(entry, '记录不存在', 404);
    if (!me && orders && body.action === 'refund' && entry.status === '已通过') {
        refundOrder(ctx, entry);
        entry.status = '已退款';
    } else {
        requireValid(entry.status === '待审', '该记录已处理', 409);
        if (me && body.action === 'withdraw') entry.status = '已撤回';
        else if (!me && body.action === 'reject') entry.status = '已驳回';
        else if (!me && body.action === 'approve') {
            const row = member(ctx, entry.owner);
            if (orders) {
                const item = quote(ctx, row, entry.itemId);
                requireValid(item.currentPrice === entry.cost && item.name === entry.name, '商品或价格变化，请驳回后重新申请', 409);
                const result = performTreasureRedeem({ db: ctx.db, classId: ctx.classId, enrollmentId: entry.owner,
                    eventBus: { emit: event => { ctx.pendingEvent = event; } },
                    itemId: entry.itemId, operatorLabel: '班主任批准兑换', nowMs: now, idempotencyKey: entry.id });
                requireValid(result.ok && !result.replayed, result.error || '该笔兑换已执行', 409);
            } else if (entry.kind === '学生自荐') {
                entry.points = points(body.points ?? 0,settings(ctx,key).reward);
                if (entry.points) credit(ctx, row, entry.points, entry, false);
            }
            entry.status = '已通过';
        } else requireValid(false, '无权处理该申请', 403);
    }
    entry.reviewed = now;
}

function mutate(ctx, key, body) {
    const { now, me, classId, db } = ctx;
    const storageKey = ['timer','inbox'].includes(key) ? me : 'state';
    requireValid(storageKey, '仅限学生本人', 403);
    const state = read(ctx, key, storageKey);
    const op = body.action;
    if (key === 'orders' || (key === 'requests' && !['submit','configure'].includes(op))) {
        review(ctx, key, state, body);
    } else if (key === 'requests' && me && op === 'submit') {
        requireValid((state.kinds || categories).includes(body.kind), '该申请类型未启用');
        const row = member(ctx, me);
        const content = text(body.content, 300);
        state.list ||= [];
        const today = state.list.filter(r => r.owner === me && r.time >= dayStart(now));
        requireValid(today.length < settings(ctx,key).daily && !today.some(r => r.kind === body.kind && r.content === content && r.status === '待审'), '重复申请或已达每日上限', 409);
        state.list.unshift({ id: randomUUID(), owner: me, student: row.name, kind: body.kind, content, status: '待审', time: now });
    } else if (key === 'timer' && me) {
        requireValid(body.revision === (state.revision || 0), '计时已在其他设备变化，请刷新', 409);
        changeTimer(ctx, state, body);
    } else if (key === 'inbox' && me && op === 'read') {
        const ids = inbox(ctx).map(r => r.id);
        requireValid(Array.isArray(body.ids), '缺少消息编号');
        state.read = [...new Set([...(state.read || []),...ids.filter(id=>body.ids.includes(id))])].slice(-160);
    } else {
        requireValid(!me, '仅限班主任', 403);
        requireValid(body.revision === (state.revision || 0), '数据有变化，请刷新后重试', 409);
        if (key === 'requests' && op === 'configure') {
            requireValid(Array.isArray(body.kinds), '请选择申请类型');
            state.kinds = categories.filter(k => body.kinds.includes(k));
        } else if (key === 'week' && op === 'configure') {
            state.base = points(body.base, 1000);
            const roles = db.prepare('SELECT id FROM class_roles WHERE class_id=?').all(classId);
            state.roles = Object.fromEntries(roles.map(r => [r.id, points(body.roles?.[r.id] ?? 0)]));
        } else if (key === 'week' && op === 'close') closeWeek(ctx, state, body);
        else if (key === 'rules' && op === 'publish') {
            const image = body.image || '';
            requireValid(typeof image === 'string' && (!image || (image.length <= 280000 && /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/]+=*$/.test(image))), '请选用 200 KB 以下的 PNG 或 JPEG');
            state.versions ||= [];
            state.versions.unshift({ title: text(body.title, 48), body: text(body.content, settings(ctx,key).length), image, time: now });
        } else if (key === 'reports' && op === 'publish') {
            const row = member(ctx, body.id);
            const info = buildStudentGrowthArchive(db, {
                currentClassId: classId, enrollmentId: row.id, nowMs: now, includeCrossClass: false
            });
            requireValid(info.ok, '生成成长档案失败');
            const exams = db.prepare(`SELECT a.title, a.exam_date AS date, e.scores_json AS scores FROM exam_archives a
                JOIN exam_scores e ON a.id=e.exam_archive_id AND a.class_id=e.class_id
                WHERE a.class_id=? AND e.enrollment_id=? ORDER BY a.exam_date DESC, a.sort_order LIMIT ?`).all(classId, row.id, settings(ctx,key).exams)
                .map(e => ({ title: e.title, date: e.date, scores: Object.fromEntries(Object.entries(JSON.parse(e.scores || '{}') || {})
                    .filter(([k,v]) => !k.startsWith('_') && typeof v === 'number')) }));
            state.list ||= [];
            state.list.unshift({ reportId: randomUUID(), id: row.id, name: row.name, time: now, note: text(body.note, settings(ctx,key).length),
                net: info.overview.netPoints, attendance: info.attendance.attendanceRate, tasks: info.tasksAndDuties.completedTasks.length, exams });
        } else if (key === 'reports' && op === 'withdraw') {
            const report = state.list?.find(r => r.reportId === body.reportId && !r.withdrawn);
            requireValid(report, '报告已撤回或不存在', 409);
            report.withdrawn = now;
        } else requireValid(false, '不支持的操作');
    }
    state.revision = (state.revision || 0) + 1;
    write(ctx, key, storageKey, state);
}

module.exports = { trialWeek, enabled, board, redeemOrQueue, snapshot, mutate };
