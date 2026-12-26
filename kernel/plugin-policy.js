// Trust account IDs, never author / maintainer labels embedded in an upload.
const qiwu = require('./qiwu-packages');
const denied = (error, status = 409) => ({ ok: false, status, error, code: 'PLUGIN_RELEASE_CONFLICT' });
const versions = (db, id) => db.prepare('SELECT * FROM plugin_packages WHERE plugin_id=? ORDER BY rowid').all(id);
const project = (db, id) => {
    const saved = db.prepare('SELECT * FROM plugin_projects WHERE plugin_id=?').get(id);
    if (saved) return saved;
    if (qiwu.root(id)) return { plugin_id:id,root_id:id,owner_id:0,fork_policy:'share' };
    const first = db.prepare('SELECT author_teacher_id FROM plugin_packages WHERE plugin_id=? ORDER BY rowid LIMIT 1').get(id);
    return { plugin_id: id, root_id: id, owner_id: first?.author_teacher_id, fork_policy: 'closed' };
};
const canMaintain = (p, uid) => !!uid && (p.owner_id === uid || p.delegate_id === uid);
const activationConflict = (db, classId, id) => {
    if (!qiwu.isId(id) && !/^(custom|rules)\./.test(id)) return null;
    const other = db.prepare(`SELECT c.plugin_id FROM class_plugins c LEFT JOIN plugin_projects p ON p.plugin_id=c.plugin_id
        WHERE c.class_id=? AND c.enabled=1 AND c.plugin_id<>? AND COALESCE(p.root_id,c.plugin_id)=?`)
        .get(classId, id, project(db, id).root_id);
    return other ? denied('请先停用同源版本 ' + other.plugin_id + '，以免重复执行') : null;
};
const published = r => ['official_market', 'school_market', 'fork'].includes(r.source)
    || ['official', 'school_market'].includes(r.visibility);
const releaseGuard = (db, pkg, userId, channel, privateCopy, classId, compare) => {
    const id = pkg.pluginId.trim();
    const p = project(db, id);
    const rows = versions(db, id);
    if (qiwu.isId(id) || pkg.apiVersion === qiwu.apiVersion) {
        if (pkg.apiVersion !== qiwu.apiVersion || p.root_id !== qiwu.prefix+pkg.feature ||
            !canMaintain(p,userId) || (!p.parent_id && channel!=='official_market')) {
            return denied('班务包须由指定维护教师或改编作者按原功能投稿',403);
        }
    }
    if ((rows.length || p.owner_id) && !canMaintain(p, userId)) return denied('仅作者或授权维护者可提交新版本', 403);
    if (p.parent_id) {
        if (classId !== p.home_class || channel !== 'school_market') return denied('请由改编班级提交校内审核', 403);
        if (!privateCopy && project(db, p.parent_id).fork_policy !== 'share') return denied('原作者未允许再分享', 403);
    } else if (privateCopy) return denied('仅改编版可提交本班审核');
    if (id.startsWith('rules.')) {
        const prior = rows.filter(published).at(-1) || (p.parent_id && versions(db,p.parent_id).find(r=>r.version===p.parent_version));
        const oldRules = prior && JSON.parse(prior.manifest_json).rules;
        if (oldRules?.some(rule => !pkg.rules?.some(candidate=>candidate.id===rule.id))) {
            return denied('请沿用原规则 ID，停用规则请设置 enabled 为 false，以免重复计分');
        }
    }
    for (const r of rows.filter(published)) {
        if (compare(pkg.version, r.version) <= 0) return denied('已发布版本不可替换，请提高版本号');
        if (r.source !== 'fork' && r.source !== channel) return denied('请沿用原发布渠道');
    }
    return null;
};

module.exports = { denied, versions, project, canMaintain, activationConflict, releaseGuard, published };
