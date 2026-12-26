// Packages describe rules for a fixed capability. They never supply executable code.
const { QIWU_PLUGINS } = require('./plugins');
const prefix = 'official.qiwu-';
const apiVersion = 'cm-qiwu/v1';
const fields = {
    week: { base:['默认周基础分',5,0,1000], weight:['周净积分折算倍数',1,0,5] },
    requests: { daily:['每日申请上限',10,1,10], reward:['自荐最高奖励分',50,0,50], wall:['表扬墙条数',12,0,12] },
    timer: { minutes:['番茄钟分钟数',25,1,90], free:['自由计时上限（分钟）',240,1,240] },
    rules: { preview:['一体机摘要字数（0 隐藏）',160,0,160], length:['班规正文字数上限',4000,100,4000] },
    orders: { daily:['每日申请上限',20,1,20], pending:['每人同时待审上限',20,1,20] },
    reports: { exams:['附最近考试次数（0 不附）',6,0,6], length:['寄语字数上限',500,10,500] },
    inbox: { count:['最近通知条数',80,1,80], threshold:['最低余额变动绝对值',0,0,100] }
};
const root = id => QIWU_PLUGINS.find(p => p.pluginId === id);
const isId = id => !!root(id) || /^qiwu\.fork-[a-f0-9]{20}$/.test(id);
const defaults = key => Object.fromEntries(Object.entries(fields[key]).map(([k,v])=>[k,v[1]]));
function source(row) {
    const m = JSON.parse(row.manifest_json);
    const key = row.plugin_id.slice(prefix.length);
    // Original immutable 1.0.0 catalog rows predate independently published rules.
    if (root(row.plugin_id) && row.version === '1.0.0') return {
        apiVersion, pluginId:row.plugin_id, name:m.name, description:m.description, version:row.version,
        kernelCompat:'cm-plugin/v1', feature:key, settings:defaults(key)
    };
    const {pluginId, name, description, version, kernelCompat, feature, settings} = m;
    return {apiVersion:m.apiVersion,pluginId,name,description,version,kernelCompat,feature,settings};
}
function validate(pkg) {
    const errors = [];
    const schema = typeof pkg.feature==='string' && Object.hasOwn(fields,pkg.feature) && fields[pkg.feature];
    if (!schema || !isId(pkg.pluginId) || pkg.apiVersion!==apiVersion || pkg.kernelCompat!=='cm-plugin/v1'
        || typeof pkg.version!=='string' || !/^(0|[1-9]\d{0,6})(\.(0|[1-9]\d{0,6})){2}$/.test(pkg.version)
        || typeof pkg.name!=='string' || !pkg.name.trim() || pkg.name.length>60
        || typeof pkg.description!=='string' || pkg.description.length>300
        || Object.keys(pkg).some(k=>!['apiVersion','pluginId','name','description','version','kernelCompat','feature','settings'].includes(k))
        || !pkg.settings || typeof pkg.settings!=='object' || Array.isArray(pkg.settings)
        || Object.keys(pkg.settings).some(k=>!Object.hasOwn(schema,k))) {
        errors.push('班务包只能包含指定插件的版本、名称、说明与受支持的规则');
    } else for (const [k,[label,,min,max]] of Object.entries(schema)) {
        const value = pkg.settings[k];
        if (!Number.isInteger(value) || value<min || value>max) errors.push(label+'应为 '+min+' 至 '+max+' 的整数');
    }
    return { valid:!errors.length,errors,warnings:[] };
}
function active(db,classId) {
    const rows = db.prepare(`SELECT pp.*,COALESCE(p.root_id,c.plugin_id) AS root_id FROM class_plugins c
        JOIN plugin_packages pp ON pp.plugin_id=c.plugin_id AND pp.version=c.version
        LEFT JOIN plugin_projects p ON p.plugin_id=c.plugin_id
        WHERE c.class_id=? AND c.enabled=1 AND (c.plugin_id LIKE 'official.qiwu-%' OR c.plugin_id LIKE 'qiwu.fork-%')`).all(classId);
    const result = {};
    for (const row of rows) {
        const pkg = source(row);
        if (!validate(pkg).valid || prefix+pkg.feature!==row.root_id || result[pkg.feature]) throw new Error('班务插件版本异常');
        result[pkg.feature] = pkg;
    }
    return result;
}
module.exports = { fields, prefix, apiVersion, root, isId, defaults, source, validate, active };
