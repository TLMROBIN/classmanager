(function () {
    const { createElement: h, useState, useEffect } = React;
    const labels = {
        week: '班级量化与周档', requests: '班级申请与表扬', timer: '学习计时', rules: '图文班规',
        orders: '藏宝阁兑换审批', reports: '成长报告发布', inbox: '积分通知'
    };
    const field = 'border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white max-w-full';
    const card = 'bg-white border border-gray-200 rounded-xl p-4 space-y-3 break-words';
    const row = 'flex flex-wrap gap-2 items-center';
    const hint = text => h('p', { className: 'text-sm text-gray-600' }, text);
    const when = ms => new Date(ms).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
    const button = (label, click, primary = false) => h('button', {
        type: click ? 'button' : 'submit', onClick: click,
        className: 'min-h-[44px] px-4 py-2 rounded-lg text-sm font-medium ' +
            (primary ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700')
    }, label);
    const input = (name, label, props = {}) => h('label', { className: 'flex flex-col gap-1 text-sm' }, label,
        h('input', { className: field, name, required: true, ...props }));
    const area = (max, placeholder, initial = '') => h('textarea', {
        name: 'content', required: true, className: field + ' w-full', rows: 4, maxLength: max,
        defaultValue: initial, placeholder, 'aria-label': placeholder
    });
    const form = (submit, ...children) => h('form', { className: 'space-y-3', onSubmit: e => {
        e.preventDefault();
        submit(new FormData(e.currentTarget));
    } }, ...children);
    const empty = list => !list.length && hint('暂时没有记录');
    const choices = (name, title, opts) => h('label', { className: row }, title,
        h('select', { name, className: field, required: true },
            opts.map(([value, label]) => h('option', { key: value, value }, label))));
    const kinds = ['考勤说明','学生自荐','匿名表扬'];
    function Requests({ data, send, student, orders }) {
        return h('div', { className: 'space-y-3' },
            orders ? hint('学生端和新一体机从藏宝阁申请，审批通过才扣分。待审可撤回。退还未使用商品需解锁维护权限。') :
                student ? data.kinds.length > 0 && form(f => send('submit', { kind: f.get('kind'), content: f.get('content') }),
                    choices('kind', '申请类别', data.kinds.map(k => [k,k])),
                    area(300, '写下具体情况。匿名表扬通过后将展示正文，请勿填写私人信息。'),
                    hint('班主任可见提交人。考勤说明仅供核实，不自动补卡。'), button('提交审核', null, true)) :
                    form(f => send('configure', { kinds: f.getAll('kind') }),
                        h('div', { className: row }, kinds.map(k => h('label', { key: k },
                            h('input', { type: 'checkbox', name: 'kind', value: k, defaultChecked: data.kinds.includes(k) }), ' ' + k))),
                        button('保存开放类别')),
            !orders && data.wall.length > 0 && h('section', { className: card }, h('strong', null, '匿名表扬墙'),
                data.wall.map((p,i) => h('p', { key: i }, p.text))),
            h('strong', null, student ? '我的记录' : '审核记录'), empty(data.list),
            data.list.map(r => h('article', { key: r.id, className: card },
                h('strong', null, [student ? '' : r.student, orders ? r.name + ' · ' + r.cost + ' 分' : r.kind, r.status].filter(Boolean).join(' · ')),
                hint(when(r.time) + (r.points ? ' · +' + r.points + ' 分' : '')), r.content && h('p', null, r.content),
                r.status === '待审' && (student ? button('撤回申请', () => send('withdraw', { id: r.id })) :
                    form(f => {
                        if (confirm(r.kind === '匿名表扬' ? '确认将正文公开到本班和教室大屏？' : '确认通过本条申请？')) {
                            send('approve', { id: r.id, points: Number(f.get('points')) });
                        }
                    }, r.kind === '学生自荐' && input('points', '奖励分值', { type: 'number', min: 0, max: data.settings.reward, defaultValue: 0 }),
                    h('div', { className: row }, button('通过', null, true), button('驳回', () => send('reject', { id: r.id }))))),
                orders && !student && !r.archived && r.cost >= 0 && r.status === '已通过' && button('退货退款', () => {
                    if (confirm('确认退回一件未使用商品并按原价退款？')) send('refund', { id: r.id });
                }))));
    }

    function Timer({ student, data, send }) {
        const [seconds, setSeconds] = useState(Math.floor(data.elapsed / 1000));
        useEffect(() => {
            if (!data.running) return;
            const start = Date.now();
            const interval = setInterval(() => setSeconds(Math.min(data.limit / 1000, Math.floor((data.elapsed + Date.now() - start) / 1000))), 1000);
            return () => clearInterval(interval);
        }, [data]);
        if (!student) return h('div', { className: 'space-y-3' }, hint('学生近七日学习时长 · 仅供班主任查看'),
            data.rows.map(r => h('details', { key: r.id, className: card },
                h('summary', null, r.name + ' · 今日 ' + Math.floor(r.recent[0].ms / 60000) + ' 分钟 · 连续 ' + r.streak + ' 天'),
                r.recent.map(d => h('p', { key: d.day }, d.day + ' · ' + Math.floor(d.ms / 60000) + ' 分钟')))));
        const done = data.limit && seconds >= data.limit / 1000;
        const clock = data.pomodoro && data.limit ? data.limit/1000 - seconds : seconds;
        return h('div', { className: 'space-y-3' },
            h('div', { className: 'font-mono text-3xl font-bold' }, Math.floor(clock / 60) + ':' + String(clock % 60).padStart(2, '0')),
            hint(done ? '本次计时已完成' : data.limit ? (data.running ? '计时中' : '已暂停') : `自由计时单次最长 ${data.settings.free} 分钟，番茄钟倒计时 ${data.settings.minutes} 分钟。`),
            h('div', { className: row }, !data.limit || done ? [
                h('span', { key: 1 }, button('自由计时', () => send('start'), true)),
                h('span', { key: 2 }, button('开始番茄钟', () => send('start', { pomodoro: true })))
            ] : h(React.Fragment, null, button(data.running ? '暂停' : '继续', () => send(data.running ? 'pause' : 'resume'), true),
                button('结束并记录', () => send('finish')))),
            hint('连续学习 ' + data.streak + ' 天 · 刷新查看最新统计'),
            data.recent.map(r => h('p', { key: r.day }, r.day + ' · ' + Math.floor(r.ms / 60000) + ' 分钟')));
    }

    function WeekTotals({ history, student }) {
        const [from, setFrom] = useState(history[history.length - 1]?.start || '');
        const [through, setThrough] = useState(history[0]?.start || '');
        const selected = history.filter(w => w.start >= from && w.start <= through);
        const students = new Map(), groups = new Map();
        for (const w of selected) {
            for (const r of student ? [w.row] : w.rows) {
                if (!r.id) continue;
                const prev = students.get(r.id);
                students.set(r.id, { name: prev?.name || r.name, value: (prev?.value || 0) + r.score });
            }
            for (const g of w.groups || []) groups.set(g.name, (groups.get(g.name) || 0) + g.score);
        }
        const picker = (label, value, set) => h('label', null, label, ' ', h('select', {
            className: field, value, onChange: e => set(e.target.value)
        }, history.map(w => h('option', { key:w.start, value:w.start }, w.start))));
        return h('details', { className: card },
            h('summary', null, '教学月 / 学期汇总 · 选择起止周'),
            h('div', { className: row }, picker('从',from,setFrom), picker('到',through,setThrough)),
            hint('共 ' + selected.length + ' 个已归档周，按各周原分组统计。'),
            groups.size > 0 && hint([...groups].map(([name,value]) => name + ' ' + Number(value.toFixed(2))).join(' / ')),
            [...students].sort((a,b) => b[1].value - a[1].value).map(([id,r]) =>
                h('p', { key:id }, r.name + ' · ' + Number(r.value.toFixed(2)) + ' 分')));
    }

    function Week({ student, data, send }) {
        const summary = w => h('details', { key: w.start, className: card },
            h('summary', null, w.start + ' 起 · 基础分 ' + w.base + (w.row ? ' · 本人 ' + w.row.score + ' 分' : '')),
            w.note && h('p', null, w.note),
            w.groups?.length > 0 && hint(w.groups.map(g => g.name + ' ' + g.score + ' 分').join(' / ')),
            (student ? [w.row] : w.rows).filter(Boolean).map((r, i) => h('p', { key: r.id },
                (student ? '' : (i+1) + '. ') + r.name + ' · ' + (r.team || '未分组') + ' · 岗位 ' + r.bonus + ' · 净变化 ' + r.delta + ' · 合计 ' + r.score)));
        return h('div', { className: 'space-y-3' },
            hint('按周一至周日汇总。净积分按 '+data.settings.weight+' 倍计入周评，不改变可兑换余额。'),
            !student && form(f => send('configure', { base: Number(f.get('base')), roles: Object.fromEntries(data.positions.map(r => [r.id,Number(f.get(r.id))])) }),
                h('div', { className: row }, input('base','周基础分',{ type: 'number', min: 0, max: 1000, defaultValue: data.current.base }),
                    data.positions.map(p => h('div', { key: p.id }, input(p.id, p.name + '岗位分', { type: 'number', min: 0, max: 50, defaultValue: data.roles?.[p.id] || 0 })))),
                button('保存分值')),
            h('strong', null, '本周试算'), summary(data.current),
            !student && !data.history.some(w => w.start === data.last.start) && h('div', { className: 'space-y-3' },
                h('strong', null, '上周待结算'), summary(data.last),
                hint('请核对上周名单、当前分组及岗位。结周后记录固定，不随改组变化。'),
                form(f => confirm('确认归档上周数据并向学生发送本人周档和班级总结？') && send('close', { check: data.check, note: f.get('content') }),
                    area(500, '全班可见的周总结'), button('确认结周', null, true))),
            data.history.length > 0 && h(WeekTotals, { history: data.history, student }),
            h('strong', null, '已归档'), empty(data.history), data.history.map(summary));
    }

    function Rules({ student, data, send, setError }) {
        const last = data.versions[0];
        return h('div', { className: 'space-y-3' },
            !student && form(f => {
                const publish = image => send('publish', { title: f.get('title'), content: f.get('content'), image });
                const file = f.get('image');
                if (!file?.size) return publish(f.has('remove') ? '' : last?.image || '');
                if (file.size > 204800) return setError('请选择 200 KB 以内的班规配图');
                const reader = new FileReader();
                reader.onload = () => publish(reader.result);
                reader.onerror = () => setError('无法读取配图');
                reader.readAsDataURL(file);
            }, input('title','班规标题',{ maxLength: 48, defaultValue: last?.title }),
            area(data.settings.length,'班规正文',last?.body), input('image','选填配图 · PNG 或 JPEG，最多 200 KB',{ type: 'file', required: false, accept: 'image/png,image/jpeg' }),
            last?.image && h('label', null, h('input', { type:'checkbox', name:'remove' }), ' 移除旧图'),
            hint('新一体机显示标题及前 160 字。学生端显示最新全文。'), button('发布班规', null, true)),
            empty(data.versions),
            data.versions.map((v,i) => h('article', { key: i, className: card },
                h('strong', null, (i ? '历史 · ' : '') + v.title), hint(when(v.time)),
                h('p', { className: 'whitespace-pre-wrap' }, v.body),
                /^data:image\/(png|jpeg);base64,/.test(v.image) && h('img', { className: 'max-w-full', alt: v.title + '配图', src: v.image }))));
    }

    function Reports({ student, data, send }) {
        return h('div', { className: 'space-y-3 qiwu-reports' },
            !student && form(f => confirm('将把成长摘要和个人成绩发给所选学生，确认发送？') && send('publish', { id: f.get('person'), note: f.get('content') }),
                choices('person','接收学生', [['','请选择学生'], ...data.roster.map(r => [r.id, r.name + ' · ' + (r.team || '未分组') + ' · ' + r.id.slice(-5)])]),
                area(data.settings.length, '写给该学生的寄语'), hint('仅本人可见，附成长摘要'+(data.settings.exams?'和最近 '+data.settings.exams+' 次考试的个人分数。':'。')),
                h('div', { className: row }, button('发送给该生', null, true), data.list.some(r => !r.withdrawn) && button('打印已发布报告', () => window.print()))),
            empty(data.list), data.list.map(r => h('article', { key: r.reportId, className: card + (r.withdrawn ? ' qiwu-withdrawn' : ' qiwu-print') },
                h('strong', null, r.name + ' · ' + when(r.time) + (r.withdrawn ? ' · 已撤回' : '')),
                h('p', null, r.note), hint('净积分 ' + r.net + ' · 出勤率 ' + r.attendance + '% · 已完成任务 ' + r.tasks),
                r.exams.map((e,i) => h('p', { key: i }, [e.date, e.title, ...Object.entries(e.scores).map(([k,v]) => k + ' ' + v)].filter(Boolean).join(' · '))),
                !student && !r.withdrawn && button('撤回报告', () => send('withdraw', { reportId: r.reportId })))));
    }

    function Inbox({ student, data, send }) {
        if (!student) return hint('学生可在班务插件查看本人最近 80 条积分变化，并标为已读。');
        return h('div', { className:'space-y-3' }, empty(data.entries),
            data.entries.some(r => !r.read) && button('全部标为已读', () => send('read', { ids: data.entries.map(r => r.id) })),
            data.entries.map(r => h('article', { key:r.id, className: card },
                h('strong', null, (r.read ? '' : '未读 · ') + r.reason + ' · 余额变化 ' + r.delta),
                hint(when(r.time)))));
    }
    const panels = { requests: Requests, orders: Requests, rules: Rules, week: Week, reports: Reports, timer: Timer, inbox: Inbox };

    window.QiwuPanel = function QiwuPanel({ initialKey, studentKeys, apiJson, apiRequest, getAdminAuthHeaders, requireAdminAuth, refreshParentClassData }) {
        const student = !!studentKeys;
        const [keys, setKeys] = useState(studentKeys || []);
        const [key, choose] = useState(studentKeys?.[0] || initialKey || 'week');
        const [data, setData] = useState(null);
        const [busy, setBusy] = useState(true);
        const [error, setError] = useState('');
        const [notice, setNotice] = useState('');
        const requestNo = React.useRef(0);
        const active = keys.includes(key);
        const [activeIds,setActiveIds] = useState({});
        async function run(action, fields = {}) {
            const n = ++requestNo.current;
            setBusy(true);
            setError('');
            setNotice('');
            try {
                let allowed = studentKeys;
                if (!student) {
                    if (action === 'toggle') await apiRequest('/api/teacher/plugins/' + (activeIds[key] || 'official.qiwu-'+key) + '/toggle',
                        { method:'PUT', body: { enabled: !active } });
                    const res = await apiRequest('/api/teacher/plugins');
                    const ids = Object.fromEntries(res.plugins.filter(p=>p.enabled && p.qiwuKey).map(p=>[p.qiwuKey,p.pluginId]));
                    if (n === requestNo.current) setActiveIds(ids);
                    allowed = Object.keys(ids);
                }
                if (n !== requestNo.current) return;
                setKeys(allowed);
                if (!allowed.includes(key)) return setData(null);
                const opts = action && action !== 'toggle' ? { method: 'POST', body: { action, release:data.release, revision: data.revision || 0, ...fields } } : {};
                let next;
                if (student) {
                    const res = await apiJson('/api/student/qiwu/' + key, opts);
                    if (!res.ok) throw new Error(res.data?.error || '请重新登录或刷新');
                    next = res.data;
                } else {
                    if (action === 'refund') {
                        if (!await requireAdminAuth('退回库存需要验证维护密码')) return;
                        opts.headers = getAdminAuthHeaders();
                    }
                    next = await apiRequest('/api/teacher/qiwu/' + key, opts);
                }
                if (n !== requestNo.current) return;
                setData({ ...next, generation: n });
                if (action) setNotice('操作成功');
                if (!student && ['approve','refund'].includes(action)) await refreshParentClassData();
            } catch (e) {
                if (n === requestNo.current) {
                    setError(e.message);
                    if (!action) setData(null);
                }
            } finally { if (n === requestNo.current) setBusy(false); }
        }
        useEffect(() => {
            setData(null);
            run();
            return () => { requestNo.current++; };
        }, [key, studentKeys?.join()]);
        return h('fieldset', { disabled: busy, className: card + ' qiwu-panel', style: { minWidth: 0 } },
            h('div', { className: row }, (student ? studentKeys : Object.keys(labels)).map(k => h('button', {
                type: 'button', key: k, 'aria-pressed': key === k, onClick: () => { if (key !== k) { setData(null); choose(k); } },
                className: 'rounded-lg px-3 py-2 text-sm min-h-[44px] ' + (key === k ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700')
            }, labels[k], !student && keys.includes(k) ? ' ✓' : ''))),
            h('div', { className: row }, h('h3', { className: 'text-lg font-bold' }, labels[key]),
                !student && button(active ? '本班停用' : '本班启用', () => run('toggle'), !active),
                button('刷新', () => run())),
            active && data && hint(data.name+' · v'+data.release.split('@')[1]),
            !student && !active && hint('本班尚未启用。启用后学生重新进入学生端即可使用，停用保留历史。'),
            error && h('p', { role:'alert', className: 'text-red-600' }, error),
            h('div', { role:'status', className: 'text-sm text-green-700' }, busy ? '加载中…' : notice),
            active && data && h(panels[key], { key: key + ':' + data.generation, student, data, send:run, orders: key === 'orders', setError }));
    };
})();
