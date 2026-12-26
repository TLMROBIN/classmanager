const qiwu = require('./qiwu-packages');
const crypto = require('crypto');
const market = require('./stage4-market');
const { getDeploymentSettings } = require('./auth-adapter');
const { project, versions, denied, canMaintain, activationConflict } = require('./plugin-policy');
const { toggleClassPlugin } = require('./stage3-plugin-engine');

const draftToken = json => crypto.createHash('sha256').update(json || '').digest('hex');
const day = 86400000;
function nextMonday(now) {
    const local = Math.floor((now + 8 * 3600000) / day);
    return (local + 7 - (local + 3) % 7) * day - 8 * 3600000;
}
const allowed = (ctx, row) => market.validateMarketInstallableRow({ ...ctx, row }).ok;
const newest = (ctx, id) => versions(ctx.db, id).filter(r => allowed(ctx, r))
    .sort((a,b) => market.compareSemver(b.version, a.version))[0];
const installed = ({db, classId}, id) => db.prepare('SELECT * FROM class_plugins WHERE class_id=? AND plugin_id=?').get(classId, id);
const state = ({db, classId}, id) => db.prepare('SELECT * FROM plugin_update_state WHERE class_id=? AND plugin_id=?').get(classId, id);
const packageRow = (db, id, v) => db.prepare('SELECT * FROM plugin_packages WHERE plugin_id=? AND version=?').get(id, v);
const source = market.reconstructPackageFromRow;
const fingerprint = (cp, row) => crypto.createHash('sha256').update(JSON.stringify([cp, row])).digest('hex');
const compareFields = (a, b) => {
    const changes = {};
    for (const k of ['requires','permissions','emits','subscribes','configSchema','rules','slots','serverCode','uiCode','kernelCompat']) {
        if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) changes[k] = [a[k] ?? null, b[k] ?? null];
    }
    if (a.apiVersion===qiwu.apiVersion && b.apiVersion===qiwu.apiVersion) {
        for (const [k,v] of Object.entries(a.settings)) {
            if (v!==b.settings[k]) changes['settings.'+k] = [v,b.settings[k]];
        }
        for (const k of ['name','description']) if (a[k]!==b[k]) changes[k]=[a[k],b[k]];
    }
    return changes;
};
function dashboard(ctx) {
    const {db, classId, teacherId} = ctx;
    const ids = db.prepare(`SELECT plugin_id FROM class_plugins WHERE class_id=? AND (plugin_id NOT LIKE 'official.%' OR plugin_id LIKE 'official.qiwu-%')
        UNION SELECT plugin_id FROM plugin_projects WHERE (owner_id=? OR delegate_id=?) AND (home_class IS NULL OR home_class=?)
        UNION SELECT plugin_id FROM plugin_packages WHERE author_teacher_id=? AND source<>'fork'`)
        .all(classId, teacherId, teacherId, classId, teacherId);
    const active = qiwu.active(db,classId);
    const pending = new Map(db.prepare(`SELECT plugin_id,version FROM plugin_market_submissions
        WHERE submitter_teacher_id=? AND status='pending' ORDER BY created_at_ms`).all(teacherId)
        .map(row=>[row.plugin_id,row.version]));
    const items = [];
    for (const {plugin_id:id} of ids) {
        if (!qiwu.isId(id) && !/^(custom|rules)\./.test(id)) continue;
        const p = project(db, id);
        const cp = installed(ctx, id);
        const manage = canMaintain(p, teacherId) && (!p.home_class || p.home_class === classId);
        if (!cp && !manage) continue;
        const owner = manage && p.owner_id === teacherId;
        const last = newest(ctx, id);
        const row = cp && packageRow(db, id, cp.version);
        const draft = manage && p.draft_json ? JSON.parse(p.draft_json) : null;
        const base = row || last || (manage && versions(db, id)[0]);
        if (!base && !draft) continue;
        const st = state(ctx, id);
        const target = cp && last && market.compareSemver(last.version, cp.version) > 0 ? last : null;
        const parent = p.parent_id && project(db, p.parent_id);
        const upstream = parent && newest(ctx, p.parent_id);
        const ancestor = parent && packageRow(db, p.parent_id, p.parent_version);
        const compared = p.compared_version ? packageRow(db, p.parent_id, p.compared_version) : ancestor;
        const upstreamNew = upstream && market.compareSemver(upstream.version, p.compared_version || p.parent_version)>0;
        const release = target && db.prepare(`SELECT validation_json FROM plugin_market_submissions
            WHERE plugin_id=? AND version=? AND status='approved' ORDER BY reviewed_at_ms DESC LIMIT 1`).get(id, target.version);
        const delegate = owner && p.delegate_id && db.prepare('SELECT username FROM users WHERE id=?').get(p.delegate_id);
        const feature = qiwu.root(p.root_id) && p.root_id.slice(qiwu.prefix.length);
        const running = feature && active[feature];
        items.push({
            feature:feature || null, fields:qiwu.fields[feature], settings:feature ? (base ? source(base) : draft).settings : undefined,
            running:running && {id:running.pluginId,version:running.version,name:running.name,settings:running.settings},
            id, pending:pending.get(id), name: base ? source(base).name : draft.name, author: base?.author_name,
            version: cp?.version, enabled: !!cp?.enabled, latest: last?.version,
            channel: qiwu.root(id) || last?.source === 'official_market' || ctx.deploymentMode !== 'school' ? 'official_market' : 'school_market',
            target: target?.version, note: release && JSON.parse(release.validation_json).releaseNote,
            changes: target && row ? compareFields(source(row), source(target)) : {},
            due: st?.due, planned: st?.target, warning: st?.warning,
            previous: st?.current_version === cp?.version ? st?.previous_version : null,
            owner, manage, policy:p.fork_policy, delegate:delegate?.username,
            canFork: !!(row && !parent && p.fork_policy !== 'closed' && allowed(ctx,row)),
            parent: p.parent_id, parentVersion:p.parent_version, parentAuthor:ancestor?.author_name,
            share: parent?.fork_policy === 'share',
            upstream: upstreamNew ? upstream.version : null,
            upstreamChanges: manage && upstreamNew && compared && parent.fork_policy !== 'closed'
                ? compareFields(source(compared), source(upstream)) : null
        });
    }
    const count = items.filter(item => item.enabled && (item.target || item.upstream || item.warning)).length;
    return {ok:true, items, count, nextMonday:nextMonday(ctx.nowMs), mode:ctx.deploymentMode};
}

function editProject(ctx, id, body) {
    const {db, teacherId, classId} = ctx;
    const p = project(db,id);
    const cp = installed(ctx,id);
    const row = cp && packageRow(db,id,cp.version);
    if (body.action === 'fork') {
        if (!row || p.parent_id || p.fork_policy === 'closed' || !allowed(ctx,row)) return denied('该版本未授权改编',403);
        const forkId = (qiwu.root(id) ? 'qiwu' : id.split('.')[0]) + '.fork-' + crypto.randomBytes(10).toString('hex');
        const draft = { ...source(row), pluginId:forkId, version:'1.0.0' };
        for (const field of ['author','authorName','maintainer','maintainerName']) delete draft[field];
        draft.name = (draft.name + ' · 我的版本').slice(0,40);
        delete draft.signature;
        delete draft.submitterNote;
        db.prepare(`INSERT INTO plugin_projects(plugin_id,owner_id,parent_id,parent_version,root_id,home_class,draft_json)
            VALUES(?,?,?,?,?,?,?)`).run(forkId,teacherId,id,row.version,p.root_id,classId,JSON.stringify(draft));
        return {ok:true, draft, token:draftToken(JSON.stringify(draft))};
    }
    if (!canMaintain(p,teacherId) || (p.home_class && p.home_class !== classId)) return denied('没有维护权限',403);
    if (body.action === 'policy') {
        if (p.owner_id !== teacherId || p.parent_id || !['closed','private','share'].includes(body.policy)) return denied('仅原作者可设置授权',403);
        const user = String(body.delegate || '').trim();
        const account = user && db.prepare("SELECT id FROM users WHERE username=? AND role='user'").get(user);
        if (user && (!account || account.id === teacherId)) return denied('请填写其他教师的登录名，留空即撤销授权',400);
        db.prepare(`INSERT INTO plugin_projects(plugin_id,root_id,owner_id,delegate_id,fork_policy) VALUES(?,?,?,?,?)
            ON CONFLICT(plugin_id) DO UPDATE SET delegate_id=excluded.delegate_id, fork_policy=excluded.fork_policy`)
            .run(id,id,teacherId,account?.id || null,body.policy);
        return {ok:true};
    }
    const last = newest(ctx,id);
    if (body.action === 'edit') {
        const base = last || row || versions(db,id)[0];
        const saved = p.draft_json && JSON.parse(p.draft_json);
        const draft = saved || source(base);
        if (!saved) {
            const v = (last || base).version.split('.');
            v[2] = Number(v[2]) + 1;
            draft.version = v.join('.');
        }
        delete draft.signature;
        delete draft.submitterNote;
        return {ok:true, draft, token:draftToken(p.draft_json)};
    }
    if (body.action === 'save' && body.draft?.pluginId === id && market.isValidSemver(body.draft.version)
        && typeof body.draft.name === 'string' && body.draft.name.trim()) {
        if (body.token !== draftToken(p.draft_json)) return denied('草稿已被其他维护者更新，请保留当前内容并重新打开');
        if (qiwu.isId(id)) {
            const validation=qiwu.validate(body.draft);
            if (!validation.valid || p.root_id!==qiwu.prefix+body.draft.feature) return denied(validation.errors.join('，') || '不可更换插件功能',400);
        }
        const json = JSON.stringify(body.draft);
        if (Buffer.byteLength(json) > 512000) return denied('草稿超过 500 KB',400);
        const parent = p.parent_id && newest(ctx,p.parent_id);
        let upstreamVersion = p.compared_version || null;
        if (body.merged) {
            if (!parent || body.merged !== parent.version || project(db,p.parent_id).fork_policy === 'closed') return denied('来源版本或授权已变化');
            upstreamVersion = parent.version;
        }
        db.prepare(`INSERT INTO plugin_projects(plugin_id,root_id,owner_id,draft_json) VALUES(?,?,?,?)
            ON CONFLICT(plugin_id) DO UPDATE SET draft_json=excluded.draft_json,compared_version=?`)
            .run(id,p.root_id,p.owner_id,json,upstreamVersion);
        return {ok:true,token:draftToken(json)};
    }
    return denied('请检查操作、插件 ID 和版本号',400);
}

function act(ctx, body) {
    const {db, classId, teacherId, nowMs} = ctx;
    const id = String(body.pluginId || '').trim();
    if (!qiwu.isId(id) && !/^(custom|rules)\.[a-z0-9-]{2,48}$/.test(id)) return denied('仅适用于教师插件或规则包',400);
    if (['edit','save','policy','fork'].includes(body.action)) return editProject(ctx,id,body);
    const cp = installed(ctx,id);
    if (body.action === 'collect' && qiwu.isId(id) && !qiwu.root(id)) {
        return market.installMarketPlugin(db,{classId,teacherId,nowMs,pluginId:id,version:body.target,inactive:true});
    }
    if (body.action === 'trial' && cp && qiwu.isId(id) && project(db,id).root_id==='official.qiwu-week') {
        const active = qiwu.active(db,classId).week;
        const row = packageRow(db,id,cp.version);
        if (!active || !allowed(ctx,row)) return denied('请先启用一个可用的周评版本');
        return require('./qiwu').trialWeek({db,classId,now:nowMs},active,source(row));
    }
    if (body.action === 'install') return market.installMarketPlugin(db,{classId,teacherId,nowMs,pluginId:id,version:body.target});
    if (!cp || cp.version !== body.version) return denied('当前版本已经变化，请刷新后再试');
    if (body.action === 'switch' && qiwu.isId(id) && !cp.enabled) {
        const feature = project(db,id).root_id.slice(qiwu.prefix.length);
        const current = qiwu.active(db,classId)[feature];
        if (!current || body.from!==current.pluginId+'@'+current.version ||
            !allowed(ctx,packageRow(db,id,cp.version))) return denied('使用中的版本已变化或目标不可用，请刷新');
        // Never expose a gap in approval enforcement between disabling and enabling.
        try {
            return db.transaction(()=>{
                const off = toggleClassPlugin(db,classId,current.pluginId,false,nowMs);
                if (!off.ok) throw off;
                const on = toggleClassPlugin(db,classId,id,true,nowMs);
                if (!on.ok) throw on;
                return on;
            })();
        } catch (e) { if (e.ok===false) return e; throw e; }
    }
    if (body.action === 'toggle') {
        const row = packageRow(db,id,cp.version);
        if (!cp.enabled && (!row || row.maintenance_status === 'withdrawn')) return denied('该版本不可启用');
        return toggleClassPlugin(db,classId,id,!cp.enabled,nowMs);
    }
    if (body.action === 'cancel') {
        db.prepare('UPDATE plugin_update_state SET due=NULL,target=NULL,warning=NULL WHERE class_id=? AND plugin_id=?').run(classId,id);
        return {ok:true};
    }
    const st = state(ctx,id);
    if (body.action === 'rollback') {
        if (!st?.previous_version || st.current_version !== cp.version || st.previous_version !== body.target) return denied('已无对应回退点');
        const prior = packageRow(db,id,st.previous_version);
        // A private package may have been installed before its first market release.
        if (!market.validateMarketInstallableRow({...ctx,row:prior,restoring:true}).ok) return denied('上一版本已下架、未获授权或不兼容');
        db.prepare('UPDATE class_plugins SET version=?,config_json=? WHERE class_id=? AND plugin_id=?')
            .run(st.previous_version,st.previous_config,classId,id);
        db.prepare('DELETE FROM plugin_update_state WHERE class_id=? AND plugin_id=?').run(classId,id);
        market.bumpClassMetaUpdatedAt(db,classId,nowMs);
        return {ok:true};
    }
    const target = newest(ctx,id);
    if (!target || target.version !== body.target || market.compareSemver(target.version,cp.version)<=0) return denied('可用版本已变化，请刷新');
    if (body.action === 'upgrade') return market.upgradeInstalledPlugin(db,{classId,teacherId,nowMs,pluginId:id,targetVersion:target.version});
    if (body.action !== 'schedule' || !cp.enabled) return denied('仅已启用的插件可预约升级');
    const due = nextMonday(nowMs);
    db.prepare(`INSERT INTO plugin_update_state(class_id,plugin_id,due,target,approved_by,fingerprint)
        VALUES(?,?,?,?,?,?) ON CONFLICT(class_id,plugin_id) DO UPDATE SET due=excluded.due,
        target=excluded.target,approved_by=excluded.approved_by,fingerprint=excluded.fingerprint,warning=NULL`)
        .run(classId,id,due,target.version,teacherId,fingerprint(cp,target));
    return {ok:true,due};
}

function runDue(db,nowMs,notify) {
    const due = db.prepare('SELECT class_id,plugin_id FROM plugin_update_state WHERE due<=?').all(nowMs);
    for (const {class_id:classId,plugin_id:id} of due) {
        const updated = db.transaction(() => {
            const st = state({db,classId},id);
            if (!st?.due || st.due > nowMs) return false;
            const teacherId = st.approved_by;
            const cp = installed({db,classId},id);
            const row = packageRow(db,id,st.target);
            const owner = db.prepare('SELECT owner_teacher_id FROM classes WHERE id=?').get(classId);
            let result;
            if (owner?.owner_teacher_id === teacherId && cp?.enabled && row && fingerprint(cp,row) === st.fingerprint
                && !activationConflict(db,classId,id)) {
                result = market.upgradeInstalledPlugin(db,{classId,teacherId,pluginId:id,targetVersion:st.target,nowMs});
            }
            if (result?.ok) return true;
            db.prepare('UPDATE plugin_update_state SET warning=?,due=NULL,target=NULL WHERE class_id=? AND plugin_id=?')
                .run(result?.error || '授权、配置或版本已变化，请重新确认升级',classId,id);
            return false;
        }).immediate();
        if (updated) notify?.(classId,id);
    }
}

function register({app, db, teacherAuthChain, requireClassPermission, getRequestDataStore, getRequestNow, sseHub}) {
    const notify = (classId,pluginId) => sseHub?.broadcastStateUpdate?.(classId,'plugin',{pluginId,action:'upgrade'});
    const timer = setInterval(() => {
        if (!db.open) return clearInterval(timer);
        try { runDue(db,Date.now(),notify); }
        catch { console.warn('插件预约升级检查失败'); }
    },60000);
    timer.unref();
    const path = '/api/teacher/market/updates';
    const endpoint = (req,res) => {
        if (!requireClassPermission(req,res,'owner')) return;
        const store = getRequestDataStore(req);
        const ctx = {db:store.db, classId:store.ensureClassId(), teacherId:req.user.id,
            deploymentMode:getDeploymentSettings(store.db).mode, nowMs:getRequestNow(req).getTime()};
        if (req.method === 'GET') {
            const result = dashboard(ctx);
            return res.json(req.query.count === '1' ? {count:result.count} : result);
        }
        const result = store.db.transaction(() => act(ctx,req.body || {})).immediate();
        if (!result.ok) return res.status(result.status || 400).json(result);
        if (['install','upgrade','toggle','rollback','switch','collect'].includes(req.body.action)) {
            sseHub?.broadcastStateUpdate?.(ctx.classId,'plugin',{pluginId:req.body.pluginId,action:req.body.action},req.testSession?.id || null);
        }
        return res.json(result);
    };
    app.get(path,...teacherAuthChain,endpoint);
    app.post(path,...teacherAuthChain,endpoint);
}
module.exports = { register, nextMonday, runDue, act, dashboard };
