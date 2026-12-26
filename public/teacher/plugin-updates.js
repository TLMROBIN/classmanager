(function () {
    const {createElement:h, useState, useEffect} = React;
    const path = '/api/teacher/market/updates';
    const flex = 'flex flex-wrap gap-2 items-center';
    const box = 'rounded-xl border border-gray-200 bg-white p-4 space-y-3 break-words';
    const field = 'rounded-lg border border-gray-300 bg-white p-2 text-sm max-w-full';
    const hint = text => h('p',{className:'text-sm text-gray-600'},text);
    const button = (text,onClick,primary=false) => h('button',{onClick,type:'button',
        className:'rounded-lg px-3 py-2 min-h-[40px] text-sm font-medium ' +
            (primary ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-800')},text);
    const labels = {permissions:'权限',requires:'依赖',rules:'计分条件、奖励与审批',configSchema:'配置和默认分值',
        subscribes:'监听事件',emits:'发出事件',serverCode:'执行逻辑（请核对计分与审批）',uiCode:'界面',slots:'入口',kernelCompat:'兼容范围'};
    const date = ms => new Date(ms).toLocaleDateString('zh-CN',{timeZone:'Asia/Shanghai'});
    function diff(changes,choose,fields) {
        return Object.entries(changes || {}).map(([key,[before,after]]) =>
            h('details',{key,className:'text-sm break-all bg-gray-50 rounded-lg p-2'},
                h('summary',{className:'cursor-pointer font-medium'},(fields?.[key.slice(9)]?.[0] || ({name:'名称',description:'说明'})[key] || labels[key]) + '有调整'),
                ...[before,after].map((v,i)=>h('div',{key:i,className:'mt-2'},i?'新版':'旧版',
                    h('pre',{className:'whitespace-pre-wrap text-xs overflow-auto max-h-64'},typeof v==='string'?v:JSON.stringify(v,null,2)))),
                choose && button('将新版此项放入草稿',()=>choose(key,after))));
    }
    function Access({item,run}) {
        const [policy,setPolicy] = useState(item.policy);
        const [delegate,setDelegate] = useState(item.delegate || '');
        return h('details',null,h('summary',{className:'cursor-pointer text-sm text-blue-700'},'维护者与改编授权'),
            h('div',{className:flex + ' mt-2'},
                h('input',{className:field,placeholder:'维护教师登录名，留空撤销','aria-label':'维护教师登录名',value:delegate,onChange:e=>setDelegate(e.target.value)}),
                h('select',{className:field,value:policy,'aria-label':'改编权限',onChange:e=>setPolicy(e.target.value)},
                    h('option',{value:'closed'},'不允许改编'),h('option',{value:'private'},'可改编，仅本班使用'),
                    h('option',{value:'share'},'可改编并经审核分享')),
                button('保存授权',()=>run(item,'policy',{policy,delegate}))),
            hint('维护者可以编辑、投稿，不能再次授权。撤销授权不会删除已有副本。'));
    }
    window.PluginUpdates = function PluginUpdates({apiRequest,showToast,refreshParentClassData,onCount}) {
        const [data,setData] = useState(null);
        const [busy,setBusy] = useState(false);
        const [trial,setTrial] = useState(null);
        const [editor,setEditor] = useState('');
        const [token,setToken] = useState('');
        const [raw,setRaw] = useState('');
        const [note,setNote] = useState('');
        const [merged,setMerged] = useState(false);
        const [error,setError] = useState('');
        const load = async () => {
            const res = await apiRequest(path);
            setData(res);
            onCount(res.count);
        };
        useEffect(()=>{ load().catch(e=>setError(e.message)); },[]);
        useEffect(()=>{
            if (editor || busy) return;
            const timer = setInterval(()=>load().catch(e=>setError(e.message)),120000);
            return ()=>clearInterval(timer);
        },[editor,busy]);
        useEffect(()=>{
            if (editor && data) document.getElementById('edit-'+editor)?.scrollIntoView({block:'start'});
        },[editor,data?.items.length]);
        const open = draft => {
            setRaw(JSON.stringify(draft,null,2)); setNote(''); setMerged(false); setEditor(draft.pluginId);
        };
        const run = async (item,action,options={}) => {
            if (busy) return;
            setBusy(true); setError('');
            try {
                setTrial(null);
                const body = {action,pluginId:item.id,version:item.version,target:item.target,...options};
                if (action==='save' || action==='submit') {
                    const pkg = JSON.parse(raw);
                    if (pkg.pluginId!==item.id) throw new Error('请保留当前插件 ID');
                    if (action==='submit' && item.pending===pkg.version) throw new Error('此版本已提交，请等待管理员审核');
                    if (action==='submit' && !note.trim()) throw new Error('请填写更新说明');
                    const saved = await apiRequest(path,{method:'POST',body:{...body,action:'save',draft:pkg,token,merged:merged && item.upstream}});
                    setToken(saved.token);
                    if (action==='submit') {
                        await apiRequest('/api/teacher/market/submissions',{method:'POST',body:{
                            pkg,note,targetChannel:item.parent?'school_market':item.channel,privateCopy:options.privateCopy
                        }});
                        setEditor('');
                    }
                } else {
                    const result = await apiRequest(path,{method:'POST',body});
                    if (action==='trial') { setTrial({id:item.id,rows:result.rows}); return; }
                    if (result.draft) { setToken(result.token); open(result.draft); }
                }
                await load();
                if (['upgrade','rollback','install','toggle','switch','collect'].includes(action)) await refreshParentClassData();
                if (action!=='edit') showToast('success',action==='submit'?'已提交管理员审核，未切换本班版本':action==='fork'?'已保存本班私有草稿':'操作成功');
            } catch(e) { setError(e.message); showToast('error',e.message); }
            finally { setBusy(false); }
        };
        function edit(item) {
            const choose = (key,value) => {
                if (!window.confirm('用原作新版替换草稿的这一项？其他内容保持不变。')) return;
                try {
                    const pkg = JSON.parse(raw);
                    if (key.startsWith('settings.')) pkg.settings[key.slice(9)] = value;
                    else if (value === null) delete pkg[key]; else pkg[key] = value;
                    setRaw(JSON.stringify(pkg,null,2));
                } catch { setError('请先修正草稿 JSON'); }
            };
            const draft = item.feature && JSON.parse(raw);
            const input = (k,title,bounds) => h('label',{key:k,className:'block text-sm space-y-1'},
                h('span',null,title+(bounds?'（'+bounds[2]+'–'+bounds[3]+'）':'')),
                h('input',{className:field+' block w-full',value:bounds ? draft.settings[k] : draft[k],
                    type:bounds?'number':'text', min:bounds?.[2], max:bounds?.[3],
                    onChange:e=>{
                        if (bounds) draft.settings[k] = e.target.value==='' ? '' : Number(e.target.value);
                        else draft[k]=e.target.value;
                        setRaw(JSON.stringify(draft));
                    }}));
            return h('div',{id:'edit-'+item.id,style:{scrollMarginTop:'80px'},className:'space-y-2'},
                hint('新版本号应高于已发布版本。草稿不执行，审核通过后由各班选择升级。'),
                item.upstreamChanges && h('div',null,h('strong',null,'对照原作变化'),diff(item.upstreamChanges,choose,item.fields),
                    h('label',null,h('input',{type:'checkbox',checked:merged,onChange:e=>setMerged(e.target.checked)}),' 保存时标记已比对原作 v'+item.upstream)),
                draft ? h('div',{className:'grid gap-3 sm:grid-cols-2'},
                    input('name','插件名称'),input('version','版本号'),input('description','插件说明'),
                    Object.entries(item.fields).map(([k,bounds])=>input(k,bounds[0],bounds))) :
                h('textarea',{className:field+' block w-full font-mono',rows:15,'aria-label':'版本草稿',spellCheck:false,value:raw,onChange:e=>setRaw(e.target.value)}),
                h('input',{className:field+' w-full',maxLength:500,placeholder:'更新说明，请写明分值、审批和权限的变化',value:note,onChange:e=>setNote(e.target.value)}),
                h('div',{className:flex},button('保存草稿',()=>run(item,'save')),
                    item.parent && button('提交本班使用审核',()=>run(item,'submit',{privateCopy:true}),true),
                    (!item.parent || item.share) && button(item.channel==='official_market'?'提交官方市场审核':'提交本校市场审核',
                        ()=>window.confirm('审核通过后将向市场公开此版本，确定提交？') && run(item,'submit',{privateCopy:false}),true),
                    button('关闭编辑',()=>setEditor(''))));
        }
        function card(item) {
            const other = item.running && item.running.id!==item.id ? item.running : null;
            return h('section',{key:item.id,className:box},
                h('div',{className:flex},h('strong',null,item.name),hint(item.version?'本班 v'+item.version+(item.enabled?' · 已启用':' · 已停用'):'本班未安装'),
                    item.target && h('strong',{className:'text-blue-700'},'可升级至 v'+item.target)),
                hint(item.id+(item.author?' · '+item.author:'')),
                item.parent && hint('改编自 '+item.parent+' v'+item.parentVersion+' · '+(item.parentAuthor || '原作者')+
                    (item.upstream?'，原作已更新至 v'+item.upstream+'，可在编辑时比对。':'')),
                item.feature && h('div',{className:'rounded-lg bg-gray-50 p-3 text-sm space-y-1'},
                    other && hint('对照使用中版本 · '+other.name+' v'+other.version),
                    Object.entries(item.fields).map(([k,[title]])=>h('p',{key:k},title+'　',
                        other && other.settings[k]!==item.settings[k] ? other.settings[k]+' → ' : '',h('strong',null,item.settings[k])))),
                item.feature==='week' && other && item.version && button('对比试算本周分数',()=>run(item,'trial')),
                trial?.id===item.id && h('div',{className:'max-h-64 overflow-auto text-sm'},
                    hint('本周试算 · 使用中 → 此版本，不写入积分或周档'),
                    trial.rows.map((r,i)=>h('p',{key:i},r.name+'　'+r.before+' → '+r.after))),
                item.pending && hint('v'+item.pending+' 正在等待管理员审核'),
                item.warning && h('p',{role:'alert',className:'text-amber-700'},item.warning),
                item.due && hint(date(item.due)+' 零点升级至 v'+item.planned+'（北京时间）'),
                item.target && h('div',{className:'space-y-2'},hint(item.note || '请核对下列版本差异，原配置会保留。'),
                    diff(item.changes,null,item.fields),h('div',{className:flex},
                        button('立即升级',()=>window.confirm('已核对版本差异，确认升级并保留本班配置？') && run(item,'upgrade'),true),
                        item.enabled && !item.due && button('下周一升级 · '+date(data.nextMonday),()=>run(item,'schedule')),
                        !item.due && hint('不操作即保留当前版本'))),
                h('div',{className:flex},
                    item.due && button('取消预约',()=>run(item,'cancel')),
                    item.previous && button('回退到 v'+item.previous,()=>window.confirm('同时恢复升级时的配置，之后的配置修改会丢失。历史记录保留，确认回退？') &&
                        run(item,'rollback',{target:item.previous})),
                    item.version && other && button('切换到此版本',()=>window.confirm('停用「'+other.name+'」并切换到「'+item.name+'」？沿用历史记录和待审申请。') &&
                        run(item,'switch',{from:other.id+'@'+other.version}),true),
                    item.version && !other && button(item.enabled?'停用本班版本':'启用本班版本',()=>run(item,'toggle')),
                    !item.version && item.latest && item.feature && button('收藏 v'+item.latest+'（暂不启用）',()=>run(item,'collect',{target:item.latest}),true),
                    !item.version && item.latest && !item.feature && button('安装并启用 v'+item.latest,()=>run(item,'install',{target:item.latest}),true),
                    item.canFork && !editor && button('另存为我的版本',()=>run(item,'fork')),
                    item.manage && !editor && button('编辑与发布新版',()=>run(item,'edit'))),
                item.owner && !item.parent && h(Access,{item,run}),
                editor===item.id && edit(item));
        }
        return h('fieldset',{className:'space-y-4 w-full min-w-0',disabled:busy},
            h('div',{className:box},h('div',{className:flex},h('strong',null,'插件更新中心'),button('检查更新',()=>load().catch(e=>setError(e.message)))),
                hint('教师插件和规则包按班锁定版本。只改本班设置可直接使用插件市场的配置功能。'),
                hint('班务插件可逐项改编、审核和升级。同一功能仅启用一个版本，切换沿用本班记录，不重算历史积分。')),
            error && h('p',{role:'alert',className:'text-red-700'},error),
            data && !data.items.length && hint('暂无可独立更新的插件。可先到插件市场安装教师作品。'),
            data?.items.slice().sort((a,b)=>Number(b.id===editor)-Number(a.id===editor) || Number(!!b.target)-Number(!!a.target)).map(card));
    };
})();
