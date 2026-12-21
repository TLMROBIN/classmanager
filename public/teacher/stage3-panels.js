(function () {
    const STANDARD_CATEGORIES = ['学业', '纪律', '卫生', '出勤', '班务', '兑奖', '待定'];
    const STANDARD_SCENES = ['班级', '宿舍', '校级', '其他'];
    const PERIOD_LABELS = {
        daily: '每日重置',
        weekly: '每周重置',
        long_term: '长期累计'
    };

    const OPERATOR_SCOPES = [
        { key: 'students:read', label: '读取学生与积分概览 (students:read)', desc: '查看本班在籍学生名单与三轨积分，不含成绩明细与私密信息' },
        { key: 'points:adjust', label: '积分加减记账 (points:adjust)', desc: '按单次分值上限执行加减分，记账打标 AI助手' },
        { key: 'points:set', label: '直接设定积分 (points:set)', desc: '按受限规则重置或校准目标分值' },
        { key: 'custom-register:write', label: '自定义登记记账 (custom-register:write)', desc: '代班主任触发自定义登记项并自动记账' },
        { key: 'growth:read', label: '读取成长档案 (growth:read)', desc: '读取本班学生综合素质成长汇总（零成绩隐私）' }
    ];

    const STD_EVENT_SUGGESTIONS = [
        'std.points.changed@1',
        'std.attendance.recorded@1',
        'std.group.updated@1',
        'std.task.completed@1'
    ];

    const formatTime = (val) => {
        if (!val) return '-';
        if (typeof val === 'string' && Number.isNaN(Number(val))) {
            const parsed = Date.parse(val);
            if (!Number.isFinite(parsed)) return val;
            val = parsed;
        }
        const num = Number(val);
        if (!Number.isFinite(num) || num <= 0) return '-';
        try {
            return new Date(num).toLocaleString('zh-CN', {
                month: '2-digit',
                day: '2-digit',
                hour: '2-digit',
                minute: '2-digit'
            });
        } catch (_) {
            return '-';
        }
    };

    const downloadTextFile = (filename, content, mimeType) => {
        const blob = new Blob([content], { type: mimeType || 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    };

    const createEmptyRegisterOption = () => ({
        name: '通过',
        zizai: 1,
        penalty: 0,
        balance: 1,
        category: '学业',
        subCategory: '',
        scene: '班级'
    });

    const createEmptyRegisterDraft = () => ({
        originalKey: '',
        key: '',
        label: '',
        description: '',
        enabled: true,
        teacherCanRecord: true,
        officerRole: '',
        period: 'long_term',
        kioskEnabled: true,
        kioskTitle: '',
        emits: '',
        options: [
            createEmptyRegisterOption(),
            { name: '未通过', zizai: 0, penalty: 0, balance: 0, category: '学业', subCategory: '', scene: '班级' }
        ]
    });

    const createEmptyRuleAction = () => ({
        action: 'ledger.adjust',
        zizai: 1,
        penalty: 0,
        balance: 1,
        category: '学业',
        subCategory: '',
        scene: '班级',
        reason: '',
        title: '',
        subtitle: '',
        tone: 'honor',
        event: '',
        exp: 10,
        happiness: 5,
        energy: 5
    });

    const createEmptyRuleDraft = () => ({
        editingIndex: -1,
        id: '',
        name: '',
        enabled: true,
        whenType: 'event',
        whenEvent: 'custom.poem.passed',
        whenSchedule: 'daily@21:00',
        useCountInPeriod: false,
        countEvent: '',
        countPeriod: 'long_term',
        countGte: 5,
        countOnce: true,
        useStreakDays: false,
        streakEvent: 'std.attendance.recorded@1',
        streakStatus: 'ok',
        streakGte: 5,
        streakOnce: true,
        hasOfficerRole: '',
        matchJson: '',
        actions: [createEmptyRuleAction()]
    });

    const normalizeRegisterToDraft = (reg) => {
        const opts = Array.isArray(reg?.options) && reg.options.length > 0 ? reg.options : ['通过'];
        const pointsMap = reg?.points && typeof reg.points === 'object' ? reg.points : {};
        return {
            originalKey: reg?.key || '',
            key: reg?.key || '',
            label: reg?.label || '',
            description: reg?.description || '',
            enabled: reg?.enabled !== false,
            teacherCanRecord: reg?.recorder?.teacher !== false,
            officerRole: reg?.recorder?.officerRole || '',
            period: reg?.period || 'long_term',
            kioskEnabled: Boolean(reg?.kioskCard?.enabled),
            kioskTitle: reg?.kioskCard?.title || '',
            emits: reg?.emits || '',
            options: opts.map((optName) => {
                const pt = pointsMap[optName] || {};
                const delta = pt.delta !== undefined ? Number(pt.delta) : undefined;
                return {
                    name: String(optName),
                    zizai: Number(pt.zizai ?? delta ?? 0),
                    penalty: Number(pt.penalty ?? 0),
                    balance: Number(pt.balance ?? delta ?? 0),
                    category: STANDARD_CATEGORIES.includes(pt.category) ? pt.category : '学业',
                    subCategory: pt.subCategory || '',
                    scene: STANDARD_SCENES.includes(pt.scene) ? pt.scene : '班级'
                };
            })
        };
    };

    const normalizeRuleToDraft = (rule, idx) => {
        const when = rule?.when || {};
        const cond = rule?.if || {};
        const whenType = when.schedule ? 'schedule' : 'event';
        const actionsRaw = Array.isArray(rule?.then) ? rule.then : [];
        return {
            editingIndex: idx,
            id: rule?.id || '',
            name: rule?.name || '',
            enabled: rule?.enabled !== false,
            whenType,
            whenEvent: when.event || '',
            whenSchedule: when.schedule || 'daily@21:00',
            useCountInPeriod: Boolean(cond.countInPeriod),
            countEvent: cond.countInPeriod?.event || when.event || '',
            countPeriod: cond.countInPeriod?.period || 'long_term',
            countGte: Number(cond.countInPeriod?.gte ?? 5),
            countOnce: cond.countInPeriod?.once !== false,
            useStreakDays: Boolean(cond.streakDays),
            streakEvent: cond.streakDays?.event || 'std.attendance.recorded@1',
            streakStatus: cond.streakDays?.status || '',
            streakGte: Number(cond.streakDays?.gte ?? 5),
            streakOnce: cond.streakDays?.once !== false,
            hasOfficerRole: typeof cond.hasOfficerRole === 'string' ? cond.hasOfficerRole : '',
            matchJson: cond.match && typeof cond.match === 'object' ? JSON.stringify(cond.match) : '',
            actions: actionsRaw.length > 0
                ? actionsRaw.map((act) => ({
                    action: act?.action || 'ledger.adjust',
                    zizai: Number(act?.zizai ?? act?.delta ?? 0),
                    penalty: Number(act?.penalty ?? 0),
                    balance: Number(act?.balance ?? act?.delta ?? 0),
                    category: STANDARD_CATEGORIES.includes(act?.category) ? act.category : '学业',
                    subCategory: act?.subCategory || '',
                    scene: STANDARD_SCENES.includes(act?.scene) ? act.scene : '班级',
                    reason: act?.reason || '',
                    title: act?.title || '',
                    subtitle: act?.subtitle || '',
                    tone: act?.tone === 'info' ? 'info' : 'honor',
                    event: act?.event || '',
                    exp: Number(act?.exp ?? 10),
                    happiness: Number(act?.happiness ?? 5),
                    energy: Number(act?.energy ?? 5)
                }))
                : [createEmptyRuleAction()]
        };
    };

    const formatIssueList = (items) => {
        if (!Array.isArray(items)) return [];
        return items.map((item) => {
            if (typeof item === 'string') return item;
            if (!item || typeof item !== 'object') return String(item || '');
            const prefix = item.path || item.field || item.code ? `[${item.path || item.field || item.code}] ` : '';
            return `${prefix}${item.message || item.error || item.reason || JSON.stringify(item)}`;
        });
    };

    window.createStage3TeacherPanels = function createStage3TeacherPanels(deps) {
        const {
            h,
            useState,
            useEffect,
            useCallback,
            apiRequest,
            showToast,
            refreshParentClassData,
            testMode,
            testSessionId
        } = deps || {};

        if (!h || !useState || !useEffect || !useCallback || !apiRequest) {
            throw new Error('Stage 3 teacher panel dependencies are missing');
        }

        const copyToClipboard = async (text, successMsg) => {
            if (!text) {
                showToast('error', '暂无可复制的内容');
                return false;
            }
            if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                try {
                    await navigator.clipboard.writeText(text);
                    showToast('success', successMsg || '已复制到剪贴板');
                    return true;
                } catch (_) {
                    // Fall through to manual guidance below
                }
            }
            showToast('error', '当前浏览器环境不支持一键写入剪贴板（如非 HTTPS 局域网），请在下方文本框中全选手动复制 (Ctrl/Cmd+C)');
            return false;
        };

        // ==================== 子面板 1：自定义登记、积分规则与插件兼容 ====================
        function CustomRegisterAndRulesPanel({ testMode: tm, testSessionId: tsid }) {
            const activeTm = tm !== undefined ? tm : testMode;
            const activeTsid = tsid !== undefined ? tsid : testSessionId;

            const [busy, setBusy] = useState(false);
            const [registers, setRegisters] = useState([]);
            const [students, setStudents] = useState([]);
            const [roles, setRoles] = useState([]);
            const [regDraft, setRegDraft] = useState(createEmptyRegisterDraft);
            const [showRegForm, setShowRegForm] = useState(false);

            // 快捷登记状态
            const [recordKey, setRecordKey] = useState('');
            const [recordOption, setRecordOption] = useState('');
            const [recordNote, setRecordNote] = useState('');
            const [selectedStudentIds, setSelectedStudentIds] = useState([]);
            const [studentFilter, setStudentFilter] = useState('');
            const [recordStats, setRecordStats] = useState(null);

            // 积分规则与 .cmrule.json 状态
            const [rules, setRules] = useState([]);
            const [ruleLogs, setRuleLogs] = useState([]);
            const [ruleDraft, setRuleDraft] = useState(createEmptyRuleDraft);
            const [showRuleForm, setShowRuleForm] = useState(false);
            const [cmruleText, setCmruleText] = useState('');
            const [schedulePreview, setSchedulePreview] = useState(null);

            // 已装插件与兼容检查
            const [plugins, setPlugins] = useState([]);
            const [kernelVersion, setKernelVersion] = useState('');

            const loadAll = useCallback(async () => {
                setBusy(true);
                try {
                    const [regRes, pinRes, roleRes, ruleRes, logRes, pluginRes] = await Promise.all([
                        apiRequest('/api/teacher/custom-registers').catch(() => ({ registers: [] })),
                        apiRequest('/api/teacher/students/pins').catch(() => ({ students: [] })),
                        apiRequest('/api/teacher/roles').catch(() => ({ roles: [] })),
                        apiRequest('/api/teacher/rules').catch(() => ({ rules: [] })),
                        apiRequest('/api/teacher/rules/logs').catch(() => ({ logs: [] })),
                        apiRequest('/api/teacher/plugins').catch(() => ({ plugins: [] }))
                    ]);

                    const nextRegs = Array.isArray(regRes.registers)
                        ? regRes.registers
                        : (Array.isArray(regRes.definitions) ? regRes.definitions : []);
                    setRegisters(nextRegs);
                    setStudents(Array.isArray(pinRes.students) ? pinRes.students : []);
                    setRoles(Array.isArray(roleRes.roles) ? roleRes.roles : []);
                    setRules(Array.isArray(ruleRes.rules) ? ruleRes.rules : []);
                    setRuleLogs(Array.isArray(logRes.logs) ? logRes.logs : []);
                    setPlugins(Array.isArray(pluginRes.plugins) ? pluginRes.plugins : []);
                    if (pluginRes.kernelVersion) setKernelVersion(String(pluginRes.kernelVersion));

                    if (nextRegs.length > 0) {
                        setRecordKey((prev) => {
                            const exists = nextRegs.some((r) => r.key === prev);
                            const chosen = exists ? prev : nextRegs[0].key;
                            const chosenReg = nextRegs.find((r) => r.key === chosen);
                            const firstOpt = Array.isArray(chosenReg?.options) && chosenReg.options.length > 0 ? chosenReg.options[0] : '';
                            setRecordOption((prevOpt) => (chosenReg?.options || []).includes(prevOpt) ? prevOpt : firstOpt);
                            return chosen;
                        });
                    } else {
                        setRecordKey('');
                        setRecordOption('');
                    }
                } catch (err) {
                    showToast('error', err.message || '加载自定义登记与规则数据失败');
                } finally {
                    setBusy(false);
                }
            }, [apiRequest, showToast]);

            useEffect(() => {
                void loadAll();
            }, [loadAll, activeTm, activeTsid]);

            const loadSelectedRegisterStats = useCallback(async (key) => {
                if (!key) {
                    setRecordStats(null);
                    return;
                }
                try {
                    const res = await apiRequest(`/api/teacher/custom-registers/${encodeURIComponent(key)}/stats`);
                    setRecordStats(res);
                } catch (_) {
                    setRecordStats(null);
                }
            }, [apiRequest]);

            useEffect(() => {
                void loadSelectedRegisterStats(recordKey);
            }, [recordKey, loadSelectedRegisterStats]);

            const persistRegisters = async (nextList, successMsg) => {
                setBusy(true);
                try {
                    const res = await apiRequest('/api/teacher/custom-registers', {
                        method: 'PUT',
                        body: { registers: nextList }
                    });
                    const saved = Array.isArray(res.registers)
                        ? res.registers
                        : (Array.isArray(res.definitions) ? res.definitions : nextList);
                    setRegisters(saved);
                    await refreshParentClassData();
                    showToast('success', successMsg || '自定义登记配置已保存');
                    return true;
                } catch (err) {
                    showToast('error', err.message || '保存自定义登记配置失败');
                    return false;
                } finally {
                    setBusy(false);
                }
            };

            const handleSaveRegisterDraft = async () => {
                const key = regDraft.key.trim().toLowerCase();
                const label = regDraft.label.trim();
                if (!/^[a-z0-9][a-z0-9_-]*$/.test(key)) {
                    showToast('error', '登记项标识 key 只能包含小写字母、数字、连字符或下划线');
                    return;
                }
                if (!label) {
                    showToast('error', '请填写登记项名称');
                    return;
                }
                const cleanOptions = [];
                const pointsObj = {};
                for (const opt of regDraft.options) {
                    const optName = String(opt.name || '').trim();
                    if (!optName) continue;
                    if (!STANDARD_CATEGORIES.includes(opt.category)) {
                        showToast('error', `选项「${optName}」的分类必须属于 7 大标准分类`);
                        return;
                    }
                    const zizai = Number(opt.zizai || 0);
                    const penalty = Number(opt.penalty || 0);
                    const balance = Number(opt.balance || 0);
                    if (Math.abs(zizai) > 50 || Math.abs(penalty) > 50 || Math.abs(balance) > 50) {
                        showToast('error', `选项「${optName}」单次分值绝对值不得超过 50`);
                        return;
                    }
                    cleanOptions.push(optName);
                    if (zizai !== 0 || penalty !== 0 || balance !== 0) {
                        pointsObj[optName] = {
                            zizai,
                            penalty,
                            balance,
                            category: opt.category,
                            ...(opt.subCategory?.trim() ? { subCategory: opt.subCategory.trim() } : {}),
                            scene: opt.scene || '班级'
                        };
                    }
                }
                if (cleanOptions.length === 0) {
                    showToast('error', '至少需要配置一个登记选项');
                    return;
                }
                const emits = regDraft.emits.trim();
                if (emits && !/^(std\.[a-z0-9.-]+(@\d+)?|custom\.[a-z0-9-]+\.[a-z0-9_-]+)$/.test(emits)) {
                    showToast('error', '事件名需符合 custom.<插件简称>.<动作> 或 std.* 规范');
                    return;
                }

                const duplicateOther = registers.some((r) => r.key === key && r.key !== regDraft.originalKey);
                if (duplicateOther) {
                    showToast('error', `已存在标识为 ${key} 的登记项`);
                    return;
                }

                const newItem = {
                    key,
                    label,
                    description: regDraft.description.trim(),
                    enabled: Boolean(regDraft.enabled),
                    recorder: {
                        teacher: Boolean(regDraft.teacherCanRecord),
                        ...(regDraft.officerRole.trim() ? { officerRole: regDraft.officerRole.trim() } : {})
                    },
                    options: cleanOptions,
                    points: pointsObj,
                    period: regDraft.period || 'long_term',
                    kioskCard: {
                        enabled: Boolean(regDraft.kioskEnabled),
                        title: regDraft.kioskTitle.trim() || `${label}进度榜`,
                        show: 'top_progress'
                    },
                    ...(emits ? { emits } : {})
                };

                const nextList = regDraft.originalKey
                    ? registers.map((r) => (r.key === regDraft.originalKey ? newItem : r))
                    : [...registers, newItem];

                const ok = await persistRegisters(nextList, regDraft.originalKey ? '登记项已更新' : '新登记项已保存');
                if (ok) {
                    setShowRegForm(false);
                    setRegDraft(createEmptyRegisterDraft());
                    setRecordKey(key);
                    setRecordOption(cleanOptions[0]);
                }
            };

            const handleToggleRegisterEnabled = async (reg) => {
                const nextList = registers.map((r) => (r.key === reg.key ? { ...r, enabled: r.enabled === false } : r));
                await persistRegisters(nextList, `${reg.label} 已${reg.enabled === false ? '启用' : '停用'}`);
            };

            const handleDeleteRegister = async (reg) => {
                if (!window.confirm(`确认删除自定义登记项「${reg.label} (${reg.key})」吗？`)) return;
                const nextList = registers.filter((r) => r.key !== reg.key);
                await persistRegisters(nextList, `已删除登记项：${reg.label}`);
            };

            const handleBatchRecord = async () => {
                if (!recordKey) {
                    showToast('error', '请先选择自定义登记项');
                    return;
                }
                if (selectedStudentIds.length === 0) {
                    showToast('error', '请至少勾选一名在籍学生');
                    return;
                }
                if (!recordOption) {
                    showToast('error', '请选择登记选项');
                    return;
                }
                setBusy(true);
                try {
                    const res = await apiRequest(`/api/teacher/custom-registers/${encodeURIComponent(recordKey)}/record`, {
                        method: 'POST',
                        body: {
                            enrollmentIds: selectedStudentIds,
                            option: recordOption,
                            note: recordNote.trim() || undefined
                        }
                    });
                    setRecordNote('');
                    setSelectedStudentIds([]);
                    await refreshParentClassData();
                    await loadSelectedRegisterStats(recordKey);
                    const count = res.recordedCount ?? res.count ?? selectedStudentIds.length;
                    showToast('success', `已完成 ${count} 名学生的「${recordOption}」登记并写入账本`);
                } catch (err) {
                    showToast('error', err.message || '快捷登记失败');
                } finally {
                    setBusy(false);
                }
            };

            const persistRules = async (nextRules, successMsg) => {
                setBusy(true);
                try {
                    const res = await apiRequest('/api/teacher/rules', {
                        method: 'PUT',
                        body: { rules: nextRules }
                    });
                    setRules(Array.isArray(res.rules) ? res.rules : nextRules);
                    showToast('success', successMsg || '积分规则列表已保存');
                    return true;
                } catch (err) {
                    showToast('error', err.message || '保存积分规则失败');
                    return false;
                } finally {
                    setBusy(false);
                }
            };

            const handleSaveRuleDraft = async () => {
                const name = ruleDraft.name.trim();
                if (!name) {
                    showToast('error', '请填写规则名称');
                    return;
                }
                const when = ruleDraft.whenType === 'schedule'
                    ? { schedule: ruleDraft.whenSchedule.trim() }
                    : { event: ruleDraft.whenEvent.trim() };
                if (ruleDraft.whenType === 'schedule' && !when.schedule) {
                    showToast('error', '请填写定时触发表达式（如 daily@21:00）');
                    return;
                }
                if (ruleDraft.whenType === 'event' && !when.event) {
                    showToast('error', '请填写触发事件名（如 custom.poem.passed）');
                    return;
                }

                const cond = {};
                if (ruleDraft.useCountInPeriod) {
                    cond.countInPeriod = {
                        event: (ruleDraft.countEvent || when.event || '').trim(),
                        period: ruleDraft.countPeriod || 'long_term',
                        gte: Number(ruleDraft.countGte || 1),
                        once: Boolean(ruleDraft.countOnce)
                    };
                }
                if (ruleDraft.useStreakDays) {
                    cond.streakDays = {
                        event: (ruleDraft.streakEvent || 'std.attendance.recorded@1').trim(),
                        ...(ruleDraft.streakStatus.trim() ? { status: ruleDraft.streakStatus.trim() } : {}),
                        gte: Number(ruleDraft.streakGte || 1),
                        once: Boolean(ruleDraft.streakOnce)
                    };
                }
                if (ruleDraft.hasOfficerRole.trim()) {
                    cond.hasOfficerRole = ruleDraft.hasOfficerRole.trim();
                }
                if (ruleDraft.matchJson.trim()) {
                    try {
                        const parsedMatch = JSON.parse(ruleDraft.matchJson);
                        if (!parsedMatch || typeof parsedMatch !== 'object' || Array.isArray(parsedMatch)) {
                            throw new Error('需为 JSON 对象');
                        }
                        cond.match = parsedMatch;
                    } catch (err) {
                        showToast('error', `载荷匹配 match JSON 格式有误：${err.message}`);
                        return;
                    }
                }

                const builtActions = [];
                for (const act of ruleDraft.actions) {
                    if (act.action === 'ledger.adjust') {
                        if (!STANDARD_CATEGORIES.includes(act.category)) {
                            showToast('error', '加减分动作必须选择标准分类');
                            return;
                        }
                        const zizai = Number(act.zizai || 0);
                        const penalty = Number(act.penalty || 0);
                        const balance = Number(act.balance || 0);
                        if (Math.abs(zizai) > 50 || Math.abs(penalty) > 50 || Math.abs(balance) > 50) {
                            showToast('error', '规则动作单次分值绝对值不得超过 50');
                            return;
                        }
                        builtActions.push({
                            action: 'ledger.adjust',
                            zizai,
                            penalty,
                            balance,
                            category: act.category,
                            ...(act.subCategory.trim() ? { subCategory: act.subCategory.trim() } : {}),
                            scene: act.scene || '班级',
                            reason: act.reason.trim() || name
                        });
                    } else if (act.action === 'kiosk.announce') {
                        if (!act.title.trim()) {
                            showToast('error', '大屏荣誉弹窗标题不能为空');
                            return;
                        }
                        builtActions.push({
                            action: 'kiosk.announce',
                            title: act.title.trim(),
                            ...(act.subtitle.trim() ? { subtitle: act.subtitle.trim() } : {}),
                            tone: act.tone === 'info' ? 'info' : 'honor'
                        });
                    } else if (act.action === 'event.emit') {
                        if (!act.event.trim().startsWith('custom.')) {
                            showToast('error', '规则联动触发事件需以 custom. 开头');
                            return;
                        }
                        builtActions.push({
                            action: 'event.emit',
                            event: act.event.trim()
                        });
                    } else if (act.action === 'pet.boost') {
                        builtActions.push({
                            action: 'pet.boost',
                            exp: Number(act.exp || 0),
                            happiness: Number(act.happiness || 0),
                            energy: Number(act.energy || 0)
                        });
                    }
                }

                if (builtActions.length === 0) {
                    showToast('error', '规则至少需要一个执行动作 (then)');
                    return;
                }

                const newRule = {
                    ...(ruleDraft.id ? { id: ruleDraft.id } : {}),
                    name,
                    enabled: Boolean(ruleDraft.enabled),
                    when,
                    ...(Object.keys(cond).length > 0 ? { if: cond } : {}),
                    then: builtActions
                };

                const nextRules = ruleDraft.editingIndex >= 0
                    ? rules.map((r, idx) => (idx === ruleDraft.editingIndex ? newRule : r))
                    : [...rules, newRule];

                const ok = await persistRules(nextRules, ruleDraft.editingIndex >= 0 ? '积分规则已更新' : '新积分规则已添加');
                if (ok) {
                    setShowRuleForm(false);
                    setRuleDraft(createEmptyRuleDraft());
                }
            };

            const handleToggleRule = async (idx) => {
                const nextRules = rules.map((r, i) => (i === idx ? { ...r, enabled: r.enabled === false } : r));
                await persistRules(nextRules, '规则启用状态已更新');
            };

            const handleDeleteRule = async (idx, rule) => {
                if (!window.confirm(`确认删除积分规则「${rule.name || idx + 1}」吗？`)) return;
                const nextRules = rules.filter((_, i) => i !== idx);
                await persistRules(nextRules, '积分规则已删除');
            };

            const handleExportCmrule = async () => {
                setBusy(true);
                try {
                    const res = await apiRequest('/api/teacher/rules/export-cmrule');
                    const payload = res.cmrule || res.package || (() => {
                        const copy = { ...res };
                        delete copy.success;
                        return copy;
                    })();
                    const formatted = JSON.stringify(payload, null, 2);
                    setCmruleText(formatted);
                    downloadTextFile('classmanager-rules.cmrule.json', formatted, 'application/json;charset=utf-8');
                    showToast('success', '已导出本班 .cmrule.json 配置');
                } catch (err) {
                    showToast('error', err.message || '导出 .cmrule.json 失败');
                } finally {
                    setBusy(false);
                }
            };

            const handleImportCmrule = async () => {
                const raw = cmruleText.trim();
                if (!raw) {
                    showToast('error', '请先粘贴或导入 .cmrule.json 内容');
                    return;
                }
                let parsed;
                try {
                    parsed = JSON.parse(raw);
                } catch (err) {
                    showToast('error', `JSON 解析失败：${err.message}`);
                    return;
                }
                setBusy(true);
                try {
                    await apiRequest('/api/teacher/rules/import-cmrule', {
                        method: 'POST',
                        body: parsed
                    });
                    await loadAll();
                    await refreshParentClassData();
                    showToast('success', '已成功导入 .cmrule.json 并合并登记项与规则');
                } catch (err) {
                    showToast('error', err.message || '导入 .cmrule.json 失败');
                } finally {
                    setBusy(false);
                }
            };

            const handleRunScheduledRules = async (dryRun) => {
                if (!dryRun && !window.confirm('确认在当前班级和时间执行到期规则，并记入积分账本？')) return;
                setBusy(true);
                try {
                    const res = await apiRequest('/api/teacher/rules/run-scheduled', {
                        method: 'POST',
                        body: { dryRun: Boolean(dryRun) }
                    });
                    setSchedulePreview(res);
                    if (!dryRun) {
                        await loadAll();
                        await refreshParentClassData();
                        showToast('success', '定时规则执行完成，请查看结果与积分流水');
                    } else {
                        showToast('success', '已完成定时规则演练预览 (dryRun)');
                    }
                } catch (err) {
                    showToast('error', err.message || '执行定时规则失败');
                } finally {
                    setBusy(false);
                }
            };

            const handleCheckCompat = async () => {
                setBusy(true);
                try {
                    const res = await apiRequest('/api/teacher/plugins/check-compat', { method: 'POST' });
                    if (Array.isArray(res.plugins)) {
                        setPlugins(res.plugins);
                    } else {
                        const pluginRes = await apiRequest('/api/teacher/plugins');
                        setPlugins(Array.isArray(pluginRes.plugins) ? pluginRes.plugins : []);
                    }
                    showToast('success', '已完成已装插件版本兼容性检查');
                } catch (err) {
                    showToast('error', err.message || '兼容检查失败');
                } finally {
                    setBusy(false);
                }
            };

            const handleTogglePlugin = async (plugin) => {
                setBusy(true);
                try {
                    await apiRequest(`/api/teacher/plugins/${encodeURIComponent(plugin.pluginId)}/toggle`, {
                        method: 'PUT',
                        body: { enabled: !plugin.enabled }
                    });
                    const pluginRes = await apiRequest('/api/teacher/plugins');
                    setPlugins(Array.isArray(pluginRes.plugins) ? pluginRes.plugins : []);
                    await refreshParentClassData();
                    showToast('success', `插件 ${plugin.name || plugin.pluginId} 已${!plugin.enabled ? '启用' : '停用'}`);
                } catch (err) {
                    showToast('error', err.message || '切换插件状态失败');
                } finally {
                    setBusy(false);
                }
            };

            const activeRegister = registers.find((r) => r.key === recordKey) || null;
            const filteredStudents = students.filter((s) => {
                const q = studentFilter.trim().toLowerCase();
                if (!q) return true;
                return String(s.name || '').toLowerCase().includes(q) || String(s.studentNo || '').toLowerCase().includes(q);
            });
            const eventSuggestions = [
                ...STD_EVENT_SUGGESTIONS,
                ...registers.map((r) => r.emits).filter(Boolean)
            ];

            return h('div', { className: 'space-y-6' },
                // 1. 自定义登记项管理与快捷登记
                h('div', { className: 'bg-white rounded-xl border border-gray-200 p-6 space-y-5' },
                    h('div', { className: 'flex flex-wrap items-center justify-between gap-3' },
                        h('div', null,
                            h('h3', { className: 'text-base font-bold text-gray-800' }, '通用自定义登记项 (official.custom-register)'),
                            h('p', { className: 'text-xs text-gray-500 mt-0.5' }, '配置后无需写代码即可自动投射到班委平板工作台与一体机 PIN 抽屉，并可在大屏展示正向进度卡')
                        ),
                        h('div', { className: 'flex items-center gap-2' },
                            busy && h('span', { className: 'text-xs text-blue-600' }, '处理中...'),
                            h('button', {
                                type: 'button',
                                onClick: () => {
                                    setRegDraft(createEmptyRegisterDraft());
                                    setShowRegForm((v) => !v);
                                },
                                className: 'min-h-[38px] px-3.5 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium'
                            }, showRegForm ? '收起编辑区' : '+ 新增自定义登记项')
                        )
                    ),

                    showRegForm && h('div', { className: 'p-4 rounded-xl bg-gray-50 border border-gray-200 space-y-4' },
                        h('div', { className: 'text-sm font-bold text-gray-800' }, regDraft.originalKey ? `编辑登记项：${regDraft.originalKey}` : '新建自定义登记项'),
                        h('div', { className: 'grid grid-cols-1 md:grid-cols-3 gap-3' },
                            h('div', { className: 'space-y-1' },
                                h('label', { className: 'block text-xs font-medium text-gray-600' }, '唯一标识 (key)'),
                                h('input', {
                                    type: 'text',
                                    value: regDraft.key,
                                    disabled: Boolean(regDraft.originalKey),
                                    onChange: (e) => setRegDraft((p) => ({ ...p, key: e.target.value })),
                                    placeholder: '如：poem、morning-read',
                                    className: 'w-full min-h-[38px] px-3 py-1.5 border border-gray-300 rounded-lg text-xs bg-white disabled:bg-gray-100'
                                })
                            ),
                            h('div', { className: 'space-y-1' },
                                h('label', { className: 'block text-xs font-medium text-gray-600' }, '显示名称 (label)'),
                                h('input', {
                                    type: 'text',
                                    value: regDraft.label,
                                    onChange: (e) => setRegDraft((p) => ({ ...p, label: e.target.value })),
                                    placeholder: '如：古诗背诵',
                                    className: 'w-full min-h-[38px] px-3 py-1.5 border border-gray-300 rounded-lg text-xs bg-white'
                                })
                            ),
                            h('div', { className: 'space-y-1' },
                                h('label', { className: 'block text-xs font-medium text-gray-600' }, '授权班委角色 (recorder.officerRole)'),
                                h('input', {
                                    type: 'text',
                                    list: 'cm-stage3-role-suggestions',
                                    value: regDraft.officerRole,
                                    onChange: (e) => setRegDraft((p) => ({ ...p, officerRole: e.target.value })),
                                    placeholder: '如：语文课代表（留空则仅教师）',
                                    className: 'w-full min-h-[38px] px-3 py-1.5 border border-gray-300 rounded-lg text-xs bg-white'
                                }),
                                h('datalist', { id: 'cm-stage3-role-suggestions' },
                                    roles.map((r) => h('option', { key: r.id, value: r.name }))
                                )
                            ),
                            h('div', { className: 'space-y-1' },
                                h('label', { className: 'block text-xs font-medium text-gray-600' }, '统计周期 (period)'),
                                h('select', {
                                    value: regDraft.period,
                                    onChange: (e) => setRegDraft((p) => ({ ...p, period: e.target.value })),
                                    className: 'w-full min-h-[38px] px-3 py-1.5 border border-gray-300 rounded-lg text-xs bg-white'
                                },
                                    h('option', { value: 'daily' }, '每日重置 (daily)'),
                                    h('option', { value: 'weekly' }, '每周重置 (weekly)'),
                                    h('option', { value: 'long_term' }, '长期累计 (long_term)')
                                )
                            ),
                            h('div', { className: 'space-y-1' },
                                h('label', { className: 'block text-xs font-medium text-gray-600' }, '触发自定义事件 (emits)'),
                                h('input', {
                                    type: 'text',
                                    value: regDraft.emits,
                                    onChange: (e) => setRegDraft((p) => ({ ...p, emits: e.target.value })),
                                    placeholder: '如：custom.poem.passed',
                                    className: 'w-full min-h-[38px] px-3 py-1.5 border border-gray-300 rounded-lg text-xs bg-white'
                                })
                            ),
                            h('div', { className: 'space-y-1' },
                                h('label', { className: 'block text-xs font-medium text-gray-600' }, '说明 (description)'),
                                h('input', {
                                    type: 'text',
                                    value: regDraft.description,
                                    onChange: (e) => setRegDraft((p) => ({ ...p, description: e.target.value })),
                                    placeholder: '登记用途说明（可选）',
                                    className: 'w-full min-h-[38px] px-3 py-1.5 border border-gray-300 rounded-lg text-xs bg-white'
                                })
                            )
                        ),

                        h('div', { className: 'flex flex-wrap items-center gap-4 text-xs text-gray-700' },
                            h('label', { className: 'flex items-center gap-1.5 cursor-pointer' },
                                h('input', {
                                    type: 'checkbox',
                                    checked: regDraft.enabled,
                                    onChange: (e) => setRegDraft((p) => ({ ...p, enabled: e.target.checked }))
                                }),
                                '启用此登记项'
                            ),
                            h('label', { className: 'flex items-center gap-1.5 cursor-pointer' },
                                h('input', {
                                    type: 'checkbox',
                                    checked: regDraft.teacherCanRecord,
                                    onChange: (e) => setRegDraft((p) => ({ ...p, teacherCanRecord: e.target.checked }))
                                }),
                                '教师端可快捷登记'
                            ),
                            h('label', { className: 'flex items-center gap-1.5 cursor-pointer' },
                                h('input', {
                                    type: 'checkbox',
                                    checked: regDraft.kioskEnabled,
                                    onChange: (e) => setRegDraft((p) => ({ ...p, kioskEnabled: e.target.checked }))
                                }),
                                '大屏展示正向进度卡'
                            ),
                            regDraft.kioskEnabled && h('input', {
                                type: 'text',
                                value: regDraft.kioskTitle,
                                onChange: (e) => setRegDraft((p) => ({ ...p, kioskTitle: e.target.value })),
                                placeholder: '大屏卡标题（如：古诗背诵闯关榜，禁含成绩）',
                                className: 'flex-1 min-w-[220px] min-h-[36px] px-3 py-1 border border-gray-300 rounded-lg text-xs bg-white'
                            })
                        ),

                        h('div', { className: 'space-y-2' },
                            h('div', { className: 'flex items-center justify-between' },
                                h('span', { className: 'text-xs font-semibold text-gray-700' }, '选项与积分映射（category 限 7 大标准分类，分值上限 ±50）'),
                                h('button', {
                                    type: 'button',
                                    onClick: () => setRegDraft((p) => ({ ...p, options: [...p.options, createEmptyRegisterOption()] })),
                                    className: 'px-2.5 py-1 rounded bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-xs font-medium'
                                }, '+ 添加选项')
                            ),
                            regDraft.options.map((opt, idx) => h('div', { key: idx, className: 'grid grid-cols-2 sm:grid-cols-8 gap-2 items-center p-2.5 rounded-lg bg-white border border-gray-200' },
                                h('input', {
                                    type: 'text',
                                    value: opt.name,
                                    onChange: (e) => setRegDraft((p) => ({
                                        ...p,
                                        options: p.options.map((o, i) => (i === idx ? { ...o, name: e.target.value } : o))
                                    })),
                                    placeholder: '选项名',
                                    className: 'min-h-[34px] px-2 py-1 border border-gray-300 rounded text-xs'
                                }),
                                h('select', {
                                    value: opt.category,
                                    onChange: (e) => setRegDraft((p) => ({
                                        ...p,
                                        options: p.options.map((o, i) => (i === idx ? { ...o, category: e.target.value } : o))
                                    })),
                                    className: 'min-h-[34px] px-2 py-1 border border-gray-300 rounded text-xs bg-white'
                                }, STANDARD_CATEGORIES.map((c) => h('option', { key: c, value: c }, c))),
                                h('select', {
                                    value: opt.scene,
                                    onChange: (e) => setRegDraft((p) => ({
                                        ...p,
                                        options: p.options.map((o, i) => (i === idx ? { ...o, scene: e.target.value } : o))
                                    })),
                                    className: 'min-h-[34px] px-2 py-1 border border-gray-300 rounded text-xs bg-white'
                                }, STANDARD_SCENES.map((s) => h('option', { key: s, value: s }, s))),
                                h('input', {
                                    type: 'number',
                                    min: -50,
                                    max: 50,
                                    value: opt.zizai,
                                    onChange: (e) => setRegDraft((p) => ({
                                        ...p,
                                        options: p.options.map((o, i) => (i === idx ? { ...o, zizai: Number(e.target.value) } : o))
                                    })),
                                    placeholder: '自在',
                                    title: '自在分变化 (-50~50)',
                                    className: 'min-h-[34px] px-2 py-1 border border-gray-300 rounded text-xs'
                                }),
                                h('input', {
                                    type: 'number',
                                    min: -50,
                                    max: 50,
                                    value: opt.penalty,
                                    onChange: (e) => setRegDraft((p) => ({
                                        ...p,
                                        options: p.options.map((o, i) => (i === idx ? { ...o, penalty: Number(e.target.value) } : o))
                                    })),
                                    placeholder: '扣分',
                                    title: '不自在分变化 (-50~50)',
                                    className: 'min-h-[34px] px-2 py-1 border border-gray-300 rounded text-xs'
                                }),
                                h('input', {
                                    type: 'number',
                                    min: -50,
                                    max: 50,
                                    value: opt.balance,
                                    onChange: (e) => setRegDraft((p) => ({
                                        ...p,
                                        options: p.options.map((o, i) => (i === idx ? { ...o, balance: Number(e.target.value) } : o))
                                    })),
                                    placeholder: '余额',
                                    title: '可消费余额变化 (-50~50)',
                                    className: 'min-h-[34px] px-2 py-1 border border-gray-300 rounded text-xs'
                                }),
                                h('input', {
                                    type: 'text',
                                    value: opt.subCategory,
                                    onChange: (e) => setRegDraft((p) => ({
                                        ...p,
                                        options: p.options.map((o, i) => (i === idx ? { ...o, subCategory: e.target.value } : o))
                                    })),
                                    placeholder: '子分类(可选)',
                                    className: 'min-h-[34px] px-2 py-1 border border-gray-300 rounded text-xs'
                                }),
                                h('button', {
                                    type: 'button',
                                    disabled: regDraft.options.length <= 1,
                                    onClick: () => setRegDraft((p) => ({
                                        ...p,
                                        options: p.options.filter((_, i) => i !== idx)
                                    })),
                                    className: 'min-h-[34px] px-2 py-1 rounded bg-red-50 hover:bg-red-100 text-red-600 text-xs disabled:opacity-40'
                                }, '移除')
                            ))
                        ),

                        h('div', { className: 'flex justify-end gap-2 pt-2' },
                            h('button', {
                                type: 'button',
                                onClick: () => {
                                    setShowRegForm(false);
                                    setRegDraft(createEmptyRegisterDraft());
                                },
                                className: 'min-h-[38px] px-4 py-1.5 rounded-lg bg-gray-200 hover:bg-gray-300 text-gray-700 text-xs font-medium'
                            }, '取消'),
                            h('button', {
                                type: 'button',
                                disabled: busy,
                                onClick: handleSaveRegisterDraft,
                                className: 'min-h-[38px] px-4 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium disabled:opacity-50'
                            }, '保存登记项配置')
                        )
                    ),

                    registers.length === 0
                        ? h('div', { className: 'py-6 text-center text-sm text-gray-400 border border-dashed border-gray-200 rounded-xl' }, '暂无自定义登记项，可点击右上角新增或下方导入 .cmrule.json')
                        : h('div', { className: 'grid grid-cols-1 md:grid-cols-2 gap-3' },
                            registers.map((reg) => h('div', {
                                key: reg.key,
                                className: `p-4 rounded-xl border space-y-2 ${reg.key === recordKey ? 'border-blue-400 bg-blue-50/40' : 'border-gray-200 bg-white'}`
                            },
                                h('div', { className: 'flex items-start justify-between gap-2' },
                                    h('div', null,
                                        h('div', { className: 'flex items-center gap-2 flex-wrap' },
                                            h('span', { className: 'font-bold text-sm text-gray-800' }, reg.label),
                                            h('span', { className: 'px-1.5 py-0.5 rounded bg-gray-100 text-gray-600 font-mono text-[11px]' }, reg.key),
                                            h('span', {
                                                className: `px-2 py-0.5 rounded text-[11px] font-medium ${reg.enabled !== false ? 'bg-green-100 text-green-700' : 'bg-gray-100 text-gray-500'}`
                                            }, reg.enabled !== false ? '已启用' : '已停用')
                                        ),
                                        reg.description && h('p', { className: 'text-xs text-gray-500 mt-1' }, reg.description)
                                    ),
                                    h('div', { className: 'flex items-center gap-1.5 shrink-0' },
                                        h('button', {
                                            type: 'button',
                                            onClick: () => {
                                                setRecordKey(reg.key);
                                                setRecordOption((reg.options && reg.options[0]) || '');
                                            },
                                            className: 'px-2.5 py-1 rounded bg-blue-50 hover:bg-blue-100 text-blue-700 text-xs font-medium'
                                        }, '快捷登记'),
                                        h('button', {
                                            type: 'button',
                                            onClick: () => {
                                                setRegDraft(normalizeRegisterToDraft(reg));
                                                setShowRegForm(true);
                                            },
                                            className: 'px-2.5 py-1 rounded bg-gray-100 hover:bg-gray-200 text-gray-700 text-xs'
                                        }, '编辑'),
                                        h('button', {
                                            type: 'button',
                                            onClick: () => handleToggleRegisterEnabled(reg),
                                            className: 'px-2.5 py-1 rounded bg-gray-100 hover:bg-gray-200 text-gray-700 text-xs'
                                        }, reg.enabled !== false ? '停用' : '启用'),
                                        h('button', {
                                            type: 'button',
                                            onClick: () => handleDeleteRegister(reg),
                                            className: 'px-2.5 py-1 rounded bg-red-50 hover:bg-red-100 text-red-600 text-xs'
                                        }, '删除')
                                    )
                                ),
                                h('div', { className: 'flex flex-wrap gap-2 text-[11px] text-gray-600' },
                                    h('span', null, `周期：${PERIOD_LABELS[reg.period] || reg.period || '长期'}`),
                                    h('span', null, `班委投射：${reg.recorder?.officerRole || '仅教师'}`),
                                    reg.emits && h('span', { className: 'font-mono text-indigo-600' }, `事件：${reg.emits}`),
                                    reg.kioskCard?.enabled && h('span', { className: 'text-emerald-700' }, `大屏卡：${reg.kioskCard.title || reg.label}`)
                                )
                            ))
                        ),

                    // 快捷批量登记台
                    activeRegister && h('div', { className: 'p-4 rounded-xl border border-indigo-200 bg-indigo-50/30 space-y-3' },
                        h('div', { className: 'flex flex-wrap items-center justify-between gap-2' },
                            h('div', null,
                                h('h4', { className: 'text-sm font-bold text-gray-800' }, `教师快捷批量登记：${activeRegister.label}`),
                                h('p', { className: 'text-xs text-gray-500' }, `已选 ${selectedStudentIds.length} 人${recordStats?.totalEntries !== undefined ? ` · 本周期累计记录 ${recordStats.totalEntries} 条` : ''}`)
                            ),
                            h('div', { className: 'flex flex-wrap items-center gap-2' },
                                h('select', {
                                    value: recordKey,
                                    onChange: (e) => {
                                        const k = e.target.value;
                                        setRecordKey(k);
                                        const found = registers.find((r) => r.key === k);
                                        setRecordOption((found?.options && found.options[0]) || '');
                                    },
                                    className: 'min-h-[38px] px-3 py-1 border border-gray-300 rounded-lg text-xs bg-white'
                                }, registers.map((r) => h('option', { key: r.key, value: r.key }, r.label))),
                                h('select', {
                                    value: recordOption,
                                    onChange: (e) => setRecordOption(e.target.value),
                                    className: 'min-h-[38px] px-3 py-1 border border-gray-300 rounded-lg text-xs bg-white'
                                }, (activeRegister.options || []).map((opt) => h('option', { key: opt, value: opt }, opt))),
                                h('input', {
                                    type: 'text',
                                    value: recordNote,
                                    onChange: (e) => setRecordNote(e.target.value),
                                    placeholder: '备注说明（可选）',
                                    className: 'min-h-[38px] px-3 py-1 border border-gray-300 rounded-lg text-xs bg-white'
                                }),
                                h('button', {
                                    type: 'button',
                                    disabled: busy || selectedStudentIds.length === 0,
                                    onClick: handleBatchRecord,
                                    className: 'min-h-[38px] px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium disabled:opacity-50'
                                }, '一键登记并记账')
                            )
                        ),
                        h('div', { className: 'flex flex-wrap items-center justify-between gap-2 text-xs' },
                            h('input', {
                                type: 'text',
                                value: studentFilter,
                                onChange: (e) => setStudentFilter(e.target.value),
                                placeholder: '按姓名或学号筛选在籍学生...',
                                className: 'min-h-[34px] px-2.5 py-1 border border-gray-300 rounded-lg bg-white w-56'
                            }),
                            h('div', { className: 'flex gap-2' },
                                h('button', {
                                    type: 'button',
                                    onClick: () => setSelectedStudentIds(filteredStudents.map((s) => s.enrollmentId)),
                                    className: 'px-2.5 py-1 rounded bg-white border border-gray-300 hover:bg-gray-50 text-gray-700'
                                }, '全选当前'),
                                h('button', {
                                    type: 'button',
                                    onClick: () => setSelectedStudentIds([]),
                                    className: 'px-2.5 py-1 rounded bg-white border border-gray-300 hover:bg-gray-50 text-gray-700'
                                }, '清空选择')
                            )
                        ),
                        students.length === 0
                            ? h('div', { className: 'text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg p-3' }, '未能获取在籍学生列表（需名册管理权限或本班尚未录入在籍学生）。')
                            : h('div', { className: 'grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 gap-2 max-h-56 overflow-y-auto p-1' },
                                filteredStudents.map((stu) => {
                                    const checked = selectedStudentIds.includes(stu.enrollmentId);
                                    return h('label', {
                                        key: stu.enrollmentId,
                                        className: `flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs cursor-pointer ${checked ? 'border-indigo-500 bg-indigo-50 text-indigo-900 font-medium' : 'border-gray-200 bg-white text-gray-700'}`
                                    },
                                        h('input', {
                                            type: 'checkbox',
                                            checked,
                                            onChange: () => setSelectedStudentIds((prev) => (
                                                prev.includes(stu.enrollmentId)
                                                    ? prev.filter((id) => id !== stu.enrollmentId)
                                                    : [...prev, stu.enrollmentId]
                                            ))
                                        }),
                                        h('span', { className: 'truncate' }, stu.name)
                                    );
                                })
                            )
                    )
                ),

                // 2. 积分规则模板与 .cmrule.json 导入/导出
                h('div', { className: 'bg-white rounded-xl border border-gray-200 p-6 space-y-5' },
                    h('div', { className: 'flex flex-wrap items-center justify-between gap-3' },
                        h('div', null,
                            h('h3', { className: 'text-base font-bold text-gray-800' }, '积分规则引擎与 .cmrule.json 导入导出 (official.rules)'),
                            h('p', { className: 'text-xs text-gray-500 mt-0.5' }, '支持事件联动（计次/连击/载荷匹配）、防死循环深度护栏与定时规则演练')
                        ),
                        h('div', { className: 'flex flex-wrap gap-2' },
                            h('button', {
                                type: 'button',
                                onClick: handleExportCmrule,
                                className: 'min-h-[38px] px-3 py-1.5 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-800 text-xs font-medium'
                            }, '导出 .cmrule.json'),
                            h('button', {
                                type: 'button',
                                onClick: () => handleRunScheduledRules(true),
                                className: 'min-h-[38px] px-3 py-1.5 rounded-lg bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 text-xs font-medium'
                            }, '定时规则演练 (dryRun)'),
                            h('button', {
                                type: 'button',
                                onClick: () => handleRunScheduledRules(false),
                                className: 'min-h-[38px] px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-medium'
                            }, '立即执行定时规则'),
                            h('button', {
                                type: 'button',
                                onClick: () => {
                                    setRuleDraft(createEmptyRuleDraft());
                                    setShowRuleForm((v) => !v);
                                },
                                className: 'min-h-[38px] px-3.5 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium'
                            }, showRuleForm ? '收起规则表单' : '+ 添加规则')
                        )
                    ),

                    showRuleForm && h('div', { className: 'p-4 rounded-xl bg-gray-50 border border-gray-200 space-y-4' },
                        h('div', { className: 'text-sm font-bold text-gray-800' }, ruleDraft.editingIndex >= 0 ? '编辑积分规则' : '新建积分规则'),
                        h('div', { className: 'grid grid-cols-1 md:grid-cols-3 gap-3' },
                            h('div', { className: 'space-y-1' },
                                h('label', { className: 'block text-xs font-medium text-gray-600' }, '规则名称'),
                                h('input', {
                                    type: 'text',
                                    value: ruleDraft.name,
                                    onChange: (e) => setRuleDraft((p) => ({ ...p, name: e.target.value })),
                                    placeholder: '如：累计 10 首奖励',
                                    className: 'w-full min-h-[38px] px-3 py-1.5 border border-gray-300 rounded-lg text-xs bg-white'
                                })
                            ),
                            h('div', { className: 'space-y-1' },
                                h('label', { className: 'block text-xs font-medium text-gray-600' }, '触发方式 (when)'),
                                h('select', {
                                    value: ruleDraft.whenType,
                                    onChange: (e) => setRuleDraft((p) => ({ ...p, whenType: e.target.value })),
                                    className: 'w-full min-h-[38px] px-3 py-1.5 border border-gray-300 rounded-lg text-xs bg-white'
                                },
                                    h('option', { value: 'event' }, '事件触发 (when.event)'),
                                    h('option', { value: 'schedule' }, '定时触发 (when.schedule)')
                                )
                            ),
                            ruleDraft.whenType === 'event'
                                ? h('div', { className: 'space-y-1' },
                                    h('label', { className: 'block text-xs font-medium text-gray-600' }, '订阅事件名'),
                                    h('input', {
                                        type: 'text',
                                        list: 'cm-stage3-event-suggestions',
                                        value: ruleDraft.whenEvent,
                                        onChange: (e) => setRuleDraft((p) => ({ ...p, whenEvent: e.target.value })),
                                        placeholder: '如：custom.poem.passed',
                                        className: 'w-full min-h-[38px] px-3 py-1.5 border border-gray-300 rounded-lg text-xs bg-white'
                                    }),
                                    h('datalist', { id: 'cm-stage3-event-suggestions' },
                                        eventSuggestions.map((ev) => h('option', { key: ev, value: ev }))
                                    )
                                )
                                : h('div', { className: 'space-y-1' },
                                    h('label', { className: 'block text-xs font-medium text-gray-600' }, '定时表达式'),
                                    h('input', {
                                        type: 'text',
                                        value: ruleDraft.whenSchedule,
                                        onChange: (e) => setRuleDraft((p) => ({ ...p, whenSchedule: e.target.value })),
                                        placeholder: '如：daily@21:00',
                                        className: 'w-full min-h-[38px] px-3 py-1.5 border border-gray-300 rounded-lg text-xs bg-white'
                                    })
                                )
                        ),

                        // 条件配置 (if)
                        h('div', { className: 'p-3 rounded-lg bg-white border border-gray-200 space-y-3' },
                            h('div', { className: 'text-xs font-semibold text-gray-700' }, '前置条件 (if，均为可选)'),
                            h('div', { className: 'space-y-2 text-xs' },
                                h('label', { className: 'flex items-center gap-2 font-medium text-gray-700 cursor-pointer' },
                                    h('input', {
                                        type: 'checkbox',
                                        checked: ruleDraft.useCountInPeriod,
                                        onChange: (e) => setRuleDraft((p) => ({ ...p, useCountInPeriod: e.target.checked }))
                                    }),
                                    '周期累计次数达标 (countInPeriod)'
                                ),
                                ruleDraft.useCountInPeriod && h('div', { className: 'grid grid-cols-1 sm:grid-cols-4 gap-2 pl-5' },
                                    h('input', {
                                        type: 'text',
                                        value: ruleDraft.countEvent,
                                        onChange: (e) => setRuleDraft((p) => ({ ...p, countEvent: e.target.value })),
                                        placeholder: '计数事件名（默认同 when.event）',
                                        className: 'min-h-[34px] px-2.5 py-1 border border-gray-300 rounded'
                                    }),
                                    h('select', {
                                        value: ruleDraft.countPeriod,
                                        onChange: (e) => setRuleDraft((p) => ({ ...p, countPeriod: e.target.value })),
                                        className: 'min-h-[34px] px-2.5 py-1 border border-gray-300 rounded bg-white'
                                    },
                                        h('option', { value: 'daily' }, 'daily (当日)'),
                                        h('option', { value: 'weekly' }, 'weekly (本周)'),
                                        h('option', { value: 'long_term' }, 'long_term (长期)')
                                    ),
                                    h('input', {
                                        type: 'number',
                                        min: 1,
                                        value: ruleDraft.countGte,
                                        onChange: (e) => setRuleDraft((p) => ({ ...p, countGte: Number(e.target.value) })),
                                        placeholder: '次数 >=',
                                        className: 'min-h-[34px] px-2.5 py-1 border border-gray-300 rounded'
                                    }),
                                    h('label', { className: 'flex items-center gap-1.5 cursor-pointer' },
                                        h('input', {
                                            type: 'checkbox',
                                            checked: ruleDraft.countOnce,
                                            onChange: (e) => setRuleDraft((p) => ({ ...p, countOnce: e.target.checked }))
                                        }),
                                        '同周期仅触发一次 (once)'
                                    )
                                ),

                                h('label', { className: 'flex items-center gap-2 font-medium text-gray-700 cursor-pointer' },
                                    h('input', {
                                        type: 'checkbox',
                                        checked: ruleDraft.useStreakDays,
                                        onChange: (e) => setRuleDraft((p) => ({ ...p, useStreakDays: e.target.checked }))
                                    }),
                                    '连续达标天数 (streakDays)'
                                ),
                                ruleDraft.useStreakDays && h('div', { className: 'grid grid-cols-1 sm:grid-cols-4 gap-2 pl-5' },
                                    h('input', {
                                        type: 'text',
                                        value: ruleDraft.streakEvent,
                                        onChange: (e) => setRuleDraft((p) => ({ ...p, streakEvent: e.target.value })),
                                        placeholder: '如：std.attendance.recorded@1',
                                        className: 'min-h-[34px] px-2.5 py-1 border border-gray-300 rounded'
                                    }),
                                    h('input', {
                                        type: 'text',
                                        value: ruleDraft.streakStatus,
                                        onChange: (e) => setRuleDraft((p) => ({ ...p, streakStatus: e.target.value })),
                                        placeholder: '状态过滤（如 ok，可空）',
                                        className: 'min-h-[34px] px-2.5 py-1 border border-gray-300 rounded'
                                    }),
                                    h('input', {
                                        type: 'number',
                                        min: 1,
                                        value: ruleDraft.streakGte,
                                        onChange: (e) => setRuleDraft((p) => ({ ...p, streakGte: Number(e.target.value) })),
                                        placeholder: '连续天数 >=',
                                        className: 'min-h-[34px] px-2.5 py-1 border border-gray-300 rounded'
                                    }),
                                    h('label', { className: 'flex items-center gap-1.5 cursor-pointer' },
                                        h('input', {
                                            type: 'checkbox',
                                            checked: ruleDraft.streakOnce,
                                            onChange: (e) => setRuleDraft((p) => ({ ...p, streakOnce: e.target.checked }))
                                        }),
                                        '防重触发 (once)'
                                    )
                                ),

                                h('div', { className: 'grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1' },
                                    h('input', {
                                        type: 'text',
                                        value: ruleDraft.hasOfficerRole,
                                        onChange: (e) => setRuleDraft((p) => ({ ...p, hasOfficerRole: e.target.value })),
                                        placeholder: '限定班委角色 (hasOfficerRole，可选)',
                                        className: 'min-h-[34px] px-2.5 py-1 border border-gray-300 rounded'
                                    }),
                                    h('input', {
                                        type: 'text',
                                        value: ruleDraft.matchJson,
                                        onChange: (e) => setRuleDraft((p) => ({ ...p, matchJson: e.target.value })),
                                        placeholder: '事件载荷匹配 JSON（如 {"status":"ok"}，可选）',
                                        className: 'min-h-[34px] px-2.5 py-1 border border-gray-300 rounded font-mono'
                                    })
                                )
                            )
                        ),

                        // 执行动作 (then)
                        h('div', { className: 'space-y-2' },
                            h('div', { className: 'flex items-center justify-between' },
                                h('span', { className: 'text-xs font-semibold text-gray-700' }, '执行动作 (then)'),
                                h('button', {
                                    type: 'button',
                                    onClick: () => setRuleDraft((p) => ({ ...p, actions: [...p.actions, createEmptyRuleAction()] })),
                                    className: 'px-2.5 py-1 rounded bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-xs font-medium'
                                }, '+ 添加动作')
                            ),
                            ruleDraft.actions.map((act, idx) => h('div', { key: idx, className: 'p-3 rounded-lg bg-white border border-gray-200 space-y-2' },
                                h('div', { className: 'flex flex-wrap items-center justify-between gap-2' },
                                    h('select', {
                                        value: act.action,
                                        onChange: (e) => setRuleDraft((p) => ({
                                            ...p,
                                            actions: p.actions.map((a, i) => (i === idx ? { ...a, action: e.target.value } : a))
                                        })),
                                        className: 'min-h-[34px] px-2.5 py-1 border border-gray-300 rounded text-xs bg-white font-medium'
                                    },
                                        h('option', { value: 'ledger.adjust' }, '加减积分 (ledger.adjust)'),
                                        h('option', { value: 'kiosk.announce' }, '大屏荣誉弹窗 (kiosk.announce)'),
                                        h('option', { value: 'event.emit' }, '触发联动事件 (event.emit)'),
                                        h('option', { value: 'pet.boost' }, '班级宠物加成 (pet.boost)')
                                    ),
                                    h('button', {
                                        type: 'button',
                                        disabled: ruleDraft.actions.length <= 1,
                                        onClick: () => setRuleDraft((p) => ({
                                            ...p,
                                            actions: p.actions.filter((_, i) => i !== idx)
                                        })),
                                        className: 'px-2.5 py-1 rounded bg-red-50 text-red-600 text-xs disabled:opacity-40'
                                    }, '删除动作')
                                ),
                                act.action === 'ledger.adjust' && h('div', { className: 'grid grid-cols-2 sm:grid-cols-6 gap-2' },
                                    h('select', {
                                        value: act.category,
                                        onChange: (e) => setRuleDraft((p) => ({
                                            ...p,
                                            actions: p.actions.map((a, i) => (i === idx ? { ...a, category: e.target.value } : a))
                                        })),
                                        className: 'min-h-[34px] px-2 py-1 border border-gray-300 rounded text-xs bg-white'
                                    }, STANDARD_CATEGORIES.map((c) => h('option', { key: c, value: c }, c))),
                                    h('input', {
                                        type: 'number',
                                        min: -50,
                                        max: 50,
                                        value: act.zizai,
                                        onChange: (e) => setRuleDraft((p) => ({
                                            ...p,
                                            actions: p.actions.map((a, i) => (i === idx ? { ...a, zizai: Number(e.target.value) } : a))
                                        })),
                                        placeholder: '自在',
                                        title: '自在分 (-50~50)',
                                        className: 'min-h-[34px] px-2 py-1 border border-gray-300 rounded text-xs'
                                    }),
                                    h('input', {
                                        type: 'number',
                                        min: -50,
                                        max: 50,
                                        value: act.penalty,
                                        onChange: (e) => setRuleDraft((p) => ({
                                            ...p,
                                            actions: p.actions.map((a, i) => (i === idx ? { ...a, penalty: Number(e.target.value) } : a))
                                        })),
                                        placeholder: '扣分',
                                        title: '扣分 (-50~50)',
                                        className: 'min-h-[34px] px-2 py-1 border border-gray-300 rounded text-xs'
                                    }),
                                    h('input', {
                                        type: 'number',
                                        min: -50,
                                        max: 50,
                                        value: act.balance,
                                        onChange: (e) => setRuleDraft((p) => ({
                                            ...p,
                                            actions: p.actions.map((a, i) => (i === idx ? { ...a, balance: Number(e.target.value) } : a))
                                        })),
                                        placeholder: '余额',
                                        title: '余额 (-50~50)',
                                        className: 'min-h-[34px] px-2 py-1 border border-gray-300 rounded text-xs'
                                    }),
                                    h('input', {
                                        type: 'text',
                                        value: act.reason,
                                        onChange: (e) => setRuleDraft((p) => ({
                                            ...p,
                                            actions: p.actions.map((a, i) => (i === idx ? { ...a, reason: e.target.value } : a))
                                        })),
                                        placeholder: '理由（支持 {name}）',
                                        className: 'col-span-2 min-h-[34px] px-2 py-1 border border-gray-300 rounded text-xs'
                                    })
                                ),
                                act.action === 'kiosk.announce' && h('div', { className: 'grid grid-cols-1 sm:grid-cols-3 gap-2' },
                                    h('input', {
                                        type: 'text',
                                        value: act.title,
                                        onChange: (e) => setRuleDraft((p) => ({
                                            ...p,
                                            actions: p.actions.map((a, i) => (i === idx ? { ...a, title: e.target.value } : a))
                                        })),
                                        placeholder: '大屏标题（如：{name} 连续全勤达标！）',
                                        className: 'min-h-[34px] px-2.5 py-1 border border-gray-300 rounded text-xs'
                                    }),
                                    h('input', {
                                        type: 'text',
                                        value: act.subtitle,
                                        onChange: (e) => setRuleDraft((p) => ({
                                            ...p,
                                            actions: p.actions.map((a, i) => (i === idx ? { ...a, subtitle: e.target.value } : a))
                                        })),
                                        placeholder: '副标题（可选，严禁含成绩）',
                                        className: 'min-h-[34px] px-2.5 py-1 border border-gray-300 rounded text-xs'
                                    }),
                                    h('select', {
                                        value: act.tone,
                                        onChange: (e) => setRuleDraft((p) => ({
                                            ...p,
                                            actions: p.actions.map((a, i) => (i === idx ? { ...a, tone: e.target.value } : a))
                                        })),
                                        className: 'min-h-[34px] px-2.5 py-1 border border-gray-300 rounded text-xs bg-white'
                                    },
                                        h('option', { value: 'honor' }, 'honor (荣誉喜报)'),
                                        h('option', { value: 'info' }, 'info (温馨通知)')
                                    )
                                ),
                                act.action === 'event.emit' && h('input', {
                                    type: 'text',
                                    value: act.event,
                                    onChange: (e) => setRuleDraft((p) => ({
                                        ...p,
                                        actions: p.actions.map((a, i) => (i === idx ? { ...a, event: e.target.value } : a))
                                    })),
                                    placeholder: '自定义事件名，如：custom.poem.milestone',
                                    className: 'w-full min-h-[34px] px-2.5 py-1 border border-gray-300 rounded text-xs font-mono'
                                }),
                                act.action === 'pet.boost' && h('div', { className: 'grid grid-cols-3 gap-2' },
                                    h('input', {
                                        type: 'number',
                                        value: act.exp,
                                        onChange: (e) => setRuleDraft((p) => ({
                                            ...p,
                                            actions: p.actions.map((a, i) => (i === idx ? { ...a, exp: Number(e.target.value) } : a))
                                        })),
                                        placeholder: '经验值 exp',
                                        className: 'min-h-[34px] px-2.5 py-1 border border-gray-300 rounded text-xs'
                                    }),
                                    h('input', {
                                        type: 'number',
                                        value: act.happiness,
                                        onChange: (e) => setRuleDraft((p) => ({
                                            ...p,
                                            actions: p.actions.map((a, i) => (i === idx ? { ...a, happiness: Number(e.target.value) } : a))
                                        })),
                                        placeholder: '心情 happiness',
                                        className: 'min-h-[34px] px-2.5 py-1 border border-gray-300 rounded text-xs'
                                    }),
                                    h('input', {
                                        type: 'number',
                                        value: act.energy,
                                        onChange: (e) => setRuleDraft((p) => ({
                                            ...p,
                                            actions: p.actions.map((a, i) => (i === idx ? { ...a, energy: Number(e.target.value) } : a))
                                        })),
                                        placeholder: '活力 energy',
                                        className: 'min-h-[34px] px-2.5 py-1 border border-gray-300 rounded text-xs'
                                    })
                                )
                            ))
                        ),

                        h('div', { className: 'flex items-center justify-between pt-1' },
                            h('label', { className: 'flex items-center gap-1.5 text-xs text-gray-700 cursor-pointer' },
                                h('input', {
                                    type: 'checkbox',
                                    checked: ruleDraft.enabled,
                                    onChange: (e) => setRuleDraft((p) => ({ ...p, enabled: e.target.checked }))
                                }),
                                '保存后立即启用'
                            ),
                            h('div', { className: 'flex gap-2' },
                                h('button', {
                                    type: 'button',
                                    onClick: () => {
                                        setShowRuleForm(false);
                                        setRuleDraft(createEmptyRuleDraft());
                                    },
                                    className: 'min-h-[38px] px-4 py-1.5 rounded-lg bg-gray-200 hover:bg-gray-300 text-gray-700 text-xs font-medium'
                                }, '取消'),
                                h('button', {
                                    type: 'button',
                                    disabled: busy,
                                    onClick: handleSaveRuleDraft,
                                    className: 'min-h-[38px] px-4 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium disabled:opacity-50'
                                }, '保存积分规则')
                            )
                        )
                    ),

                    // 规则列表
                    rules.length === 0
                        ? h('div', { className: 'py-5 text-center text-sm text-gray-400 border border-dashed border-gray-200 rounded-xl' }, '暂无积分联动规则')
                        : h('div', { className: 'space-y-2.5' },
                            rules.map((rule, idx) => h('div', { key: rule.id || `${rule.name}_${idx}`, className: 'p-4 rounded-xl border border-gray-200 flex flex-wrap items-center justify-between gap-3' },
                                h('div', { className: 'space-y-1' },
                                    h('div', { className: 'flex items-center gap-2 flex-wrap' },
                                        h('span', { className: 'font-bold text-sm text-gray-800' }, rule.name || `规则 #${idx + 1}`),
                                        h('span', {
                                            className: `px-2 py-0.5 rounded text-[11px] font-medium ${rule.enabled !== false ? 'bg-green-100 text-green-700' : 'bg-gray-100 text-gray-500'}`
                                        }, rule.enabled !== false ? '启用中' : '已暂停')
                                    ),
                                    h('div', { className: 'text-xs text-gray-500 flex flex-wrap gap-3' },
                                        h('span', null, `触发：${rule.when?.schedule ? `定时 ${rule.when.schedule}` : `事件 ${rule.when?.event || '-'}`}`),
                                        rule.if?.countInPeriod && h('span', null, `计数 ≥ ${rule.if.countInPeriod.gte} (${rule.if.countInPeriod.period})`),
                                        rule.if?.streakDays && h('span', null, `连击 ≥ ${rule.if.streakDays.gte} 天`),
                                        h('span', null, `动作：${(rule.then || []).map((a) => a.action).join(' + ') || '-'}`)
                                    )
                                ),
                                h('div', { className: 'flex items-center gap-1.5' },
                                    h('button', {
                                        type: 'button',
                                        onClick: () => {
                                            setRuleDraft(normalizeRuleToDraft(rule, idx));
                                            setShowRuleForm(true);
                                        },
                                        className: 'px-2.5 py-1 rounded bg-gray-100 hover:bg-gray-200 text-gray-700 text-xs'
                                    }, '编辑'),
                                    h('button', {
                                        type: 'button',
                                        onClick: () => handleToggleRule(idx),
                                        className: 'px-2.5 py-1 rounded bg-gray-100 hover:bg-gray-200 text-gray-700 text-xs'
                                    }, rule.enabled !== false ? '暂停' : '启用'),
                                    h('button', {
                                        type: 'button',
                                        onClick: () => handleDeleteRule(idx, rule),
                                        className: 'px-2.5 py-1 rounded bg-red-50 hover:bg-red-100 text-red-600 text-xs'
                                    }, '删除')
                                )
                            ))
                        ),

                    schedulePreview && h('div', { className: 'p-4 rounded-xl bg-amber-50 border border-amber-200 space-y-2' },
                        h('div', { className: 'flex items-center justify-between' },
                            h('span', { className: 'text-xs font-bold text-amber-900' }, schedulePreview.dryRun ? '定时规则演练预览结果 (dryRun)' : '定时规则执行结果'),
                            h('button', { type: 'button', onClick: () => setSchedulePreview(null), className: 'text-xs text-amber-700 hover:underline' }, '收起')
                        ),
                        h('pre', { className: 'text-xs text-amber-950 bg-white/80 p-3 rounded-lg border border-amber-100 overflow-x-auto max-h-48' }, JSON.stringify(schedulePreview, null, 2))
                    ),

                    // .cmrule.json 导入区
                    h('div', { className: 'p-4 rounded-xl bg-gray-50 border border-gray-200 space-y-3' },
                        h('div', { className: 'flex flex-wrap items-center justify-between gap-2' },
                            h('span', { className: 'text-xs font-bold text-gray-700' }, '粘贴或上传 .cmrule.json 一步合并导入登记项与规则'),
                            h('input', {
                                type: 'file',
                                accept: '.json,.cmrule.json',
                                onChange: async (e) => {
                                    const file = e.target.files?.[0];
                                    if (!file) return;
                                    try {
                                        const text = await file.text();
                                        setCmruleText(text);
                                    } catch (err) {
                                        showToast('error', err.message || '读取文件失败');
                                    }
                                },
                                className: 'text-xs text-gray-600'
                            })
                        ),
                        h('textarea', {
                            rows: 4,
                            value: cmruleText,
                            onChange: (e) => setCmruleText(e.target.value),
                            placeholder: '{"apiVersion":"cm-rule/v1","name":"...","registers":[...],"rules":[...]}',
                            className: 'w-full p-3 border border-gray-300 rounded-lg text-xs font-mono bg-white'
                        }),
                        h('div', { className: 'flex justify-end' },
                            h('button', {
                                type: 'button',
                                disabled: busy,
                                onClick: handleImportCmrule,
                                className: 'min-h-[38px] px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium disabled:opacity-50'
                            }, '导入并合并 .cmrule.json')
                        )
                    ),

                    // 最近规则触发日志
                    h('div', { className: 'space-y-2' },
                        h('div', { className: 'flex items-center justify-between' },
                            h('span', { className: 'text-xs font-bold text-gray-700' }, `最近规则触发日志（${ruleLogs.length}）`),
                            h('button', {
                                type: 'button',
                                onClick: loadAll,
                                className: 'text-xs text-blue-600 hover:underline'
                            }, '刷新日志')
                        ),
                        ruleLogs.length === 0
                            ? h('div', { className: 'text-xs text-gray-400 py-2' }, '暂无规则触发记录')
                            : h('div', { className: 'max-h-56 overflow-y-auto border border-gray-200 rounded-xl divide-y divide-gray-100' },
                                ruleLogs.slice(0, 30).map((log, i) => {
                                    const isProblem = log.status === 'circuit_broken' || log.status === 'blocked' || log.status === 'error' || Boolean(log.error);
                                    const statusText = log.status === 'circuit_broken'
                                        ? '熔断拦截'
                                        : log.status === 'error' || log.error
                                            ? '异常'
                                            : log.status === 'executed'
                                                ? '已触发'
                                                : (log.status || '已触发');
                                    const detailText = log.error || log.reason || log.message || '';
                                    return h('div', { key: log.id || i, className: 'px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2' },
                                        h('div', { className: 'space-x-2' },
                                            h('span', { className: 'font-semibold text-gray-800' }, log.ruleName || log.ruleId || '规则'),
                                            h('span', { className: 'font-mono text-indigo-600' }, log.event || log.eventName || ''),
                                            log.studentName && h('span', { className: 'text-gray-700' }, `学生：${log.studentName}`),
                                            detailText && h('span', { className: isProblem ? 'text-red-600' : 'text-gray-500' }, detailText)
                                        ),
                                        h('div', { className: 'flex items-center gap-2 text-gray-400' },
                                            h('span', {
                                                className: `px-1.5 py-0.5 rounded text-[11px] ${isProblem ? 'bg-red-100 text-red-700' : 'bg-green-50 text-green-700'}`
                                            }, statusText),
                                            h('span', null, formatTime(log.ts || log.timestamp || log.createdAtMs || log.atMs))
                                        )
                                    );
                                })
                            )
                    )
                ),

                // 3. 已装插件与版本兼容检查
                h('div', { className: 'bg-white rounded-xl border border-gray-200 p-6 space-y-4' },
                    h('div', { className: 'flex flex-wrap items-center justify-between gap-2' },
                        h('div', null,
                            h('h3', { className: 'text-base font-bold text-gray-800' }, '已装插件与底座版本兼容状态'),
                            h('p', { className: 'text-xs text-gray-500 mt-0.5' }, `当前底座版本：${kernelVersion || '2.0.0'} · 不兼容插件会自动安全停用并标记原因，绝不拖垮班级数据`)
                        ),
                        h('button', {
                            type: 'button',
                            disabled: busy,
                            onClick: handleCheckCompat,
                            className: 'min-h-[38px] px-3.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-900 text-white text-xs font-medium disabled:opacity-50'
                        }, '运行版本兼容检查')
                    ),
                    plugins.length === 0
                        ? h('div', { className: 'text-xs text-gray-400 py-4 text-center' }, '暂无已安装插件记录')
                        : h('div', { className: 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3' },
                            plugins.map((pl) => {
                                const isIncompat = pl.disabledReason === 'incompatible_kernel' || pl.compatible === false;
                                return h('div', {
                                    key: pl.pluginId,
                                    className: `p-4 rounded-xl border space-y-2 ${isIncompat ? 'border-red-300 bg-red-50/40' : 'border-gray-200 bg-white'}`
                                },
                                    h('div', { className: 'flex items-start justify-between gap-2' },
                                        h('div', null,
                                            h('div', { className: 'font-bold text-sm text-gray-800' }, pl.name || pl.pluginId),
                                            h('div', { className: 'text-[11px] text-gray-500 font-mono' }, `${pl.pluginId} @ ${pl.version || '1.0.0'}`)
                                        ),
                                        h('span', {
                                            className: `px-2 py-0.5 rounded text-[11px] font-medium shrink-0 ${
                                                isIncompat
                                                    ? 'bg-red-100 text-red-700'
                                                    : (pl.enabled ? 'bg-green-100 text-green-700' : 'bg-gray-100 text-gray-600')
                                            }`
                                        }, isIncompat ? '版本不兼容' : (pl.enabled ? '已启用' : '已停用'))
                                    ),
                                    h('div', { className: 'text-xs text-gray-500' }, `兼容声明：${pl.kernelCompat || 'cm-plugin/v1'}`),
                                    pl.disabledReason && h('div', { className: 'text-xs text-red-700 bg-red-50 border border-red-200 rounded px-2 py-1' }, `停用原因 (disabledReason)：${pl.disabledReason}`),
                                    h('div', { className: 'pt-1 flex justify-end' },
                                        h('button', {
                                            type: 'button',
                                            disabled: busy || isIncompat,
                                            onClick: () => handleTogglePlugin(pl),
                                            className: 'px-3 py-1 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-800 text-xs font-medium disabled:opacity-40'
                                        }, pl.enabled ? '停用插件' : '启用插件')
                                    )
                                );
                            })
                        )
                )
            );
        }

        // ==================== 子面板 2：三级定制引导、动态 AI 引导包与沙盒草稿转正 ====================
        function AiStudioPanel({ testMode: tm, testSessionId: tsid }) {
            const activeTm = tm !== undefined ? tm : testMode;
            const activeTsid = tsid !== undefined ? tsid : testSessionId;

            const [busy, setBusy] = useState(false);
            const [guideText, setGuideText] = useState('');
            const [guideSummary, setGuideSummary] = useState(null);
            const [pasteText, setPasteText] = useState('');
            const [validationResult, setValidationResult] = useState(null);
            const [drafts, setDrafts] = useState([]);
            const [expandedDraftId, setExpandedDraftId] = useState('');

            const loadStudioData = useCallback(async () => {
                setBusy(true);
                try {
                    const [guideRes, draftRes] = await Promise.all([
                        apiRequest('/api/teacher/ai-guide-pack').catch((err) => ({ __error: err.message })),
                        apiRequest('/api/teacher/plugin-drafts').catch(() => ({ drafts: [] }))
                    ]);
                    if (guideRes.__error) {
                        showToast('error', guideRes.__error || '加载 AI 引导包失败');
                    } else {
                        setGuideText(guideRes.markdown || guideRes.guidePack || guideRes.content || guideRes.text || '');
                        setGuideSummary(guideRes.context || guideRes.classContext || null);
                    }
                    setDrafts(Array.isArray(draftRes.drafts) ? draftRes.drafts : []);
                } finally {
                    setBusy(false);
                }
            }, [apiRequest, showToast]);

            useEffect(() => {
                void loadStudioData();
            }, [loadStudioData, activeTm, activeTsid]);

            const handleValidatePackage = async () => {
                const raw = pasteText.trim();
                if (!raw) {
                    showToast('error', '请先粘贴 .cmrule.json 或 .cmplugin.json 内容');
                    return;
                }
                let parsed;
                try {
                    parsed = JSON.parse(raw);
                } catch (err) {
                    setValidationResult({
                        valid: false,
                        kind: 'unknown',
                        errors: [`JSON 语法解析失败：${err.message}`],
                        warnings: []
                    });
                    showToast('error', 'JSON 解析失败，请检查括号与逗号');
                    return;
                }
                setBusy(true);
                try {
                    const res = await apiRequest('/api/agent/plugins/validate', {
                        method: 'POST',
                        body: parsed
                    });
                    setValidationResult({
                        valid: Boolean(res.valid),
                        kind: res.kind || (parsed.apiVersion === 'cm-rule/v1' ? 'rule' : 'plugin'),
                        errors: formatIssueList(res.errors),
                        warnings: formatIssueList(res.warnings)
                    });
                    if (res.valid) {
                        showToast('success', '准入校验与沙盒干跑通过！可推入本班沙盒草稿箱');
                    } else {
                        showToast('error', '校验未通过，请查看下方错误明细并修复');
                    }
                } catch (err) {
                    setValidationResult({
                        valid: false,
                        kind: parsed.apiVersion === 'cm-rule/v1' ? 'rule' : 'plugin',
                        errors: [err.message || '准入校验失败'],
                        warnings: []
                    });
                    showToast('error', err.message || '准入校验失败');
                } finally {
                    setBusy(false);
                }
            };

            const handlePushSandbox = async () => {
                if (!validationResult?.valid) {
                    showToast('error', '请先执行准入校验并确保通过');
                    return;
                }
                let parsed;
                try {
                    parsed = JSON.parse(pasteText.trim());
                } catch (err) {
                    showToast('error', `JSON 解析失败：${err.message}`);
                    return;
                }
                setBusy(true);
                try {
                    await apiRequest('/api/agent/plugins/push-sandbox', {
                        method: 'POST',
                        body: parsed
                    });
                    await loadStudioData();
                    showToast('success', '已推入本班沙盒草稿箱！请在下方草稿箱核验后亲自点击转正');
                } catch (err) {
                    showToast('error', err.message || '推入沙盒草稿箱失败');
                } finally {
                    setBusy(false);
                }
            };

            const handlePromoteDraft = async (draft) => {
                if (!window.confirm(`确认将草稿「${draft.name} (${draft.packageId})」转正到本班正式环境吗？`)) return;
                setBusy(true);
                try {
                    await apiRequest(`/api/teacher/plugin-drafts/${encodeURIComponent(draft.id)}/promote`, {
                        method: 'POST'
                    });
                    await loadStudioData();
                    await refreshParentClassData();
                    showToast('success', `草稿「${draft.name}」已由主班主任确认转正启用`);
                } catch (err) {
                    showToast('error', err.message || '草稿转正失败');
                } finally {
                    setBusy(false);
                }
            };

            const handleDeleteDraft = async (draft) => {
                if (!window.confirm(`确认删除草稿「${draft.name}」吗？`)) return;
                setBusy(true);
                try {
                    await apiRequest(`/api/teacher/plugin-drafts/${encodeURIComponent(draft.id)}`, {
                        method: 'DELETE'
                    });
                    await loadStudioData();
                    showToast('success', `已删除草稿：${draft.name}`);
                } catch (err) {
                    showToast('error', err.message || '删除草稿失败');
                } finally {
                    setBusy(false);
                }
            };

            return h('div', { className: 'space-y-6' },
                // 1. 三级定制阶梯引导卡片
                h('div', { className: 'bg-white rounded-xl border border-gray-200 p-6 space-y-4' },
                    h('div', null,
                        h('h3', { className: 'text-base font-bold text-gray-800' }, '班级功能三级定制阶梯（优先使用更轻的方案）'),
                        h('p', { className: 'text-xs text-gray-500 mt-0.5' }, 'AI 只是助手，不替老师做决定：所有生成内容须通过 Gatekeeper 安全检查并由主班主任亲自确认转正')
                    ),
                    h('div', { className: 'grid grid-cols-1 md:grid-cols-3 gap-4' },
                        h('div', { className: 'p-4 rounded-xl border border-gray-200 bg-gray-50 space-y-1.5' },
                            h('div', { className: 'text-xs font-bold text-gray-700' }, 'L1 · 参数设置（零代码）'),
                            h('p', { className: 'text-xs text-gray-600' }, '直接在官方插件设置页与「三端模式与播控」调整分值、时段、公开开关与积分别名。')
                        ),
                        h('div', { className: 'p-4 rounded-xl border-2 border-blue-400 bg-blue-50/50 space-y-1.5' },
                            h('div', { className: 'flex items-center justify-between' },
                                h('span', { className: 'text-xs font-bold text-blue-900' }, 'L2 · 自定义登记与规则模板'),
                                h('span', { className: 'px-2 py-0.5 rounded bg-blue-600 text-white text-[10px] font-medium' }, '推荐 80% 场景')
                            ),
                            h('p', { className: 'text-xs text-blue-900/80' }, '在「自定义登记与规则」页可视化配置，或让 AI 输出单个 .cmrule.json，不含代码且自动跨平板/一体机投射。')
                        ),
                        h('div', { className: 'p-4 rounded-xl border border-indigo-200 bg-indigo-50/40 space-y-1.5' },
                            h('div', { className: 'text-xs font-bold text-indigo-900' }, 'L3 · AI 自制插件包 (.cmplugin.json)'),
                            h('p', { className: 'text-xs text-indigo-900/80' }, '仅在需要全新界面与复杂计算时使用，在无网络 vm 沙盒中隔离运行，支持网页 AI 粘贴或 Workbuddy 推送草稿。')
                        )
                    )
                ),

                // 2. 本班动态 AI 引导词一键复制
                h('div', { className: 'bg-white rounded-xl border border-gray-200 p-6 space-y-4' },
                    h('div', { className: 'flex flex-wrap items-center justify-between gap-2' },
                        h('div', null,
                            h('h3', { className: 'text-base font-bold text-gray-800' }, '本班动态 AI 定制引导包'),
                            h('p', { className: 'text-xs text-gray-500 mt-0.5' }, '已自动拼接本班部署模式、终端模式、7 大标准分类、班委角色与已装插件可用事件（零学生隐私）')
                        ),
                        h('div', { className: 'flex flex-wrap gap-2' },
                            h('button', {
                                type: 'button',
                                onClick: () => copyToClipboard(guideText, '本班 AI 引导词已复制到剪贴板，可直接发给 DeepSeek / 豆包'),
                                className: 'min-h-[38px] px-4 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium'
                            }, '一键复制本班 AI 引导词'),
                            h('button', {
                                type: 'button',
                                onClick: () => {
                                    if (!guideText) {
                                        showToast('error', '引导包内容为空');
                                        return;
                                    }
                                    downloadTextFile('classmanager-ai-guide-pack.md', guideText, 'text/markdown;charset=utf-8');
                                    showToast('success', '已下载本班 AI 引导包 (.md)');
                                },
                                className: 'min-h-[38px] px-3.5 py-1.5 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-800 text-xs font-medium'
                            }, '下载 .md 文件')
                        )
                    ),
                    guideSummary && h('div', { className: 'flex flex-wrap gap-2 text-[11px] text-gray-600' },
                        guideSummary.deploymentMode && h('span', { className: 'px-2 py-0.5 rounded bg-gray-100' }, `部署模式：${guideSummary.deploymentMode}`),
                        guideSummary.terminalMode && h('span', { className: 'px-2 py-0.5 rounded bg-gray-100' }, `终端模式：${guideSummary.terminalMode}`),
                        Array.isArray(guideSummary.events) && h('span', { className: 'px-2 py-0.5 rounded bg-gray-100' }, `可用事件：${guideSummary.events.length} 个`)
                    ),
                    h('textarea', {
                        readOnly: true,
                        rows: 8,
                        value: guideText || (busy ? '正在生成本班动态 AI 引导包...' : '暂无引导包内容'),
                        onFocus: (e) => e.target.select(),
                        className: 'w-full p-3 border border-gray-200 rounded-xl text-xs font-mono bg-gray-50 text-gray-700'
                    })
                ),

                // 3. 手动粘贴校验与入草稿箱
                h('div', { className: 'bg-white rounded-xl border border-gray-200 p-6 space-y-4' },
                    h('div', { className: 'flex flex-wrap items-center justify-between gap-2' },
                        h('div', null,
                            h('h3', { className: 'text-base font-bold text-gray-800' }, '手动粘贴校验与推入沙盒草稿箱'),
                            h('p', { className: 'text-xs text-gray-500 mt-0.5' }, '粘贴 DeepSeek / 豆包生成的 .cmrule.json 或 .cmplugin.json，执行静态扫描与 50ms vm 沙盒干跑')
                        ),
                        h('input', {
                            type: 'file',
                            accept: '.json,.cmrule.json,.cmplugin.json',
                            onChange: async (e) => {
                                const file = e.target.files?.[0];
                                if (!file) return;
                                try {
                                    setPasteText(await file.text());
                                    setValidationResult(null);
                                } catch (err) {
                                    showToast('error', err.message || '读取文件失败');
                                }
                            },
                            className: 'text-xs text-gray-600'
                        })
                    ),
                    h('textarea', {
                        rows: 8,
                        value: pasteText,
                        onChange: (e) => {
                            setPasteText(e.target.value);
                            setValidationResult(null);
                        },
                        placeholder: '在此粘贴 AI 生成的完整 .cmrule.json 或 .cmplugin.json ...',
                        className: 'w-full p-3 border border-gray-300 rounded-xl text-xs font-mono bg-white'
                    }),
                    h('div', { className: 'flex flex-wrap justify-end gap-2' },
                        h('button', {
                            type: 'button',
                            disabled: busy,
                            onClick: handleValidatePackage,
                            className: 'min-h-[38px] px-4 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-900 text-white text-xs font-medium disabled:opacity-50'
                        }, '1. Gatekeeper 准入校验'),
                        h('button', {
                            type: 'button',
                            disabled: busy || !validationResult?.valid,
                            onClick: handlePushSandbox,
                            className: 'min-h-[38px] px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium disabled:opacity-40'
                        }, '2. 推入本班沙盒草稿箱')
                    ),

                    validationResult && h('div', {
                        className: `p-4 rounded-xl border space-y-2 ${validationResult.valid ? 'border-green-300 bg-green-50' : 'border-red-300 bg-red-50'}`
                    },
                        h('div', { className: 'flex items-center justify-between text-xs font-bold' },
                            h('span', { className: validationResult.valid ? 'text-green-800' : 'text-red-800' },
                                validationResult.valid ? `校验通过 (类型：${validationResult.kind || '未知'})` : `校验未通过 (类型：${validationResult.kind || '未知'})`
                            ),
                            h('span', { className: 'text-gray-600' }, `错误 ${validationResult.errors.length} 条 · 警告 ${validationResult.warnings.length} 条`)
                        ),
                        validationResult.errors.length > 0 && h('ul', { className: 'list-disc pl-5 text-xs text-red-700 space-y-1' },
                            validationResult.errors.map((errMsg, idx) => h('li', { key: idx }, errMsg))
                        ),
                        validationResult.warnings.length > 0 && h('ul', { className: 'list-disc pl-5 text-xs text-amber-700 space-y-1' },
                            validationResult.warnings.map((warnMsg, idx) => h('li', { key: idx }, warnMsg))
                        )
                    )
                ),

                // 4. 沙盒草稿箱与主班主任转正确认
                h('div', { className: 'bg-white rounded-xl border border-gray-200 p-6 space-y-4' },
                    h('div', { className: 'flex flex-wrap items-center justify-between gap-2' },
                        h('div', null,
                            h('h3', { className: 'text-base font-bold text-gray-800' }, `本班沙盒草稿箱（${drafts.length}）`),
                            h('p', { className: 'text-xs text-amber-700 font-medium mt-0.5' }, '安全红线：AI 草稿必须由主班主任在此亲自点击转正，绝不自动启用到正式环境。')
                        ),
                        h('button', {
                            type: 'button',
                            onClick: loadStudioData,
                            className: 'min-h-[36px] px-3 py-1 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-700 text-xs font-medium'
                        }, '刷新草稿箱')
                    ),

                    drafts.length === 0
                        ? h('div', { className: 'py-6 text-center text-sm text-gray-400 border border-dashed border-gray-200 rounded-xl' }, '沙盒草稿箱暂无待审草稿')
                        : h('div', { className: 'space-y-3' },
                            drafts.map((d) => {
                                const isDraft = d.status === 'draft';
                                const isExpanded = expandedDraftId === d.id;
                                return h('div', { key: d.id, className: 'p-4 rounded-xl border border-gray-200 space-y-2.5' },
                                    h('div', { className: 'flex flex-wrap items-start justify-between gap-2' },
                                        h('div', { className: 'space-y-1' },
                                            h('div', { className: 'flex items-center gap-2 flex-wrap' },
                                                h('span', { className: 'font-bold text-sm text-gray-800' }, d.name || d.packageId),
                                                h('span', { className: 'px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 text-[11px] font-medium' }, d.kind === 'rule' ? 'L2 规则配置' : 'L3 插件包'),
                                                h('span', { className: 'px-2 py-0.5 rounded bg-gray-100 text-gray-600 font-mono text-[11px]' }, `${d.packageId} v${d.version || '1.0.0'}`),
                                                h('span', {
                                                    className: `px-2 py-0.5 rounded text-[11px] font-medium ${
                                                        d.status === 'promoted'
                                                            ? 'bg-green-100 text-green-700'
                                                            : d.status === 'discarded'
                                                            ? 'bg-gray-100 text-gray-500'
                                                            : 'bg-amber-100 text-amber-800'
                                                    }`
                                                }, d.status === 'promoted' ? '已转正' : d.status === 'discarded' ? '已丢弃' : '待主班主任确认')
                                            ),
                                            h('div', { className: 'text-xs text-gray-500 flex flex-wrap gap-3' },
                                                h('span', null, `来源：${d.source === 'agent_push' ? 'Agent 推送' : '手动粘贴'}`),
                                                h('span', null, `提交者：${d.createdByLabel || '-'}`),
                                                h('span', null, `创建于：${formatTime(d.createdAtMs)}`),
                                                d.promotedAtMs && h('span', null, `转正于：${formatTime(d.promotedAtMs)}`)
                                            )
                                        ),
                                        h('div', { className: 'flex flex-wrap items-center gap-2' },
                                            h('button', {
                                                type: 'button',
                                                onClick: () => setExpandedDraftId(isExpanded ? '' : d.id),
                                                className: 'px-3 py-1 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-700 text-xs'
                                            }, isExpanded ? '收起源码' : '预览 JSON'),
                                            isDraft && h('button', {
                                                type: 'button',
                                                disabled: busy,
                                                onClick: () => handlePromoteDraft(d),
                                                className: 'px-3.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-medium disabled:opacity-50'
                                            }, '主班主任确认转正'),
                                            isDraft && h('button', {
                                                type: 'button',
                                                disabled: busy,
                                                onClick: () => handleDeleteDraft(d),
                                                className: 'px-3 py-1 rounded-lg bg-red-50 hover:bg-red-100 text-red-600 text-xs'
                                            }, '删除草稿')
                                        )
                                    ),
                                    isExpanded && h('pre', { className: 'p-3 rounded-lg bg-gray-50 border border-gray-200 text-[11px] font-mono overflow-x-auto max-h-64' },
                                        typeof d.payloadJson === 'string'
                                            ? d.payloadJson
                                            : JSON.stringify(d.payload || d.payloadJson || {}, null, 2)
                                    )
                                );
                            })
                        )
                )
            );
        }

        // ==================== 子面板 3：Agent 受限能力令牌与 AI 操作留痕撤回 ====================
        function AgentTokensPanel({ testMode: tm, testSessionId: tsid }) {
            const activeTm = tm !== undefined ? tm : testMode;
            const activeTsid = tsid !== undefined ? tsid : testSessionId;

            const [busy, setBusy] = useState(false);
            const [tokens, setTokens] = useState([]);
            const [auditEntries, setAuditEntries] = useState([]);

            const [tokenName, setTokenName] = useState('');
            const [tokenType, setTokenType] = useState('operator');
            const [selectedScopes, setSelectedScopes] = useState(['students:read', 'points:adjust']);
            const [maxDelta, setMaxDelta] = useState(10);
            const [operatorHours, setOperatorHours] = useState('');
            const [devHours, setDevHours] = useState(2);
            const [newTokenReveal, setNewTokenReveal] = useState(null);

            const loadTokensAndAudit = useCallback(async () => {
                setBusy(true);
                try {
                    const [tokRes, auditRes] = await Promise.all([
                        apiRequest('/api/teacher/agent-tokens').catch((err) => ({ __error: err.message, tokens: [] })),
                        apiRequest('/api/teacher/agent-tokens/audit').catch(() => ({ entries: [] }))
                    ]);
                    if (tokRes.__error) {
                        showToast('error', tokRes.__error || '加载 Agent 令牌失败');
                    }
                    setTokens(Array.isArray(tokRes.tokens) ? tokRes.tokens : []);
                    setAuditEntries(Array.isArray(auditRes.entries) ? auditRes.entries : (Array.isArray(auditRes.logs) ? auditRes.logs : []));
                } finally {
                    setBusy(false);
                }
            }, [apiRequest, showToast]);

            useEffect(() => {
                void loadTokensAndAudit();
            }, [loadTokensAndAudit, activeTm, activeTsid]);

            const handleCreateToken = async () => {
                const name = tokenName.trim();
                if (!name) {
                    showToast('error', '请填写令牌名称（如：桌面 AI 助手）');
                    return;
                }
                if (tokenType === 'operator') {
                    if (selectedScopes.length === 0) {
                        showToast('error', '请至少勾选一项操作员受限能力');
                        return;
                    }
                    const deltaNum = Number(maxDelta);
                    if (!Number.isFinite(deltaNum) || deltaNum < 1 || deltaNum > 50) {
                        showToast('error', '单次最大分值必须为 1~50 之间');
                        return;
                    }
                } else {
                    const hoursNum = Number(devHours);
                    if (!Number.isFinite(hoursNum) || hoursNum < 1 || hoursNum > 24) {
                        showToast('error', '限时插件开发令牌有效期必须为 1~24 小时');
                        return;
                    }
                }

                setBusy(true);
                try {
                    const body = tokenType === 'operator'
                        ? {
                            name,
                            tokenType: 'operator',
                            scopes: selectedScopes,
                            maxDelta: Number(maxDelta),
                            ...(operatorHours !== '' && Number(operatorHours) > 0 ? { expiresInHours: Number(operatorHours) } : {})
                        }
                        : {
                            name,
                            tokenType: 'plugin_dev',
                            scopes: ['plugin:dev'],
                            expiresInHours: Number(devHours)
                        };

                    const res = await apiRequest('/api/teacher/agent-tokens', {
                        method: 'POST',
                        body
                    });
                    const plainToken = res.token || res.plaintextToken || res.secret || '';
                    setNewTokenReveal({
                        name,
                        tokenType,
                        token: plainToken,
                        expiresAtMs: res.tokenRecord?.expiresAtMs || res.expiresAtMs || null
                    });
                    setTokenName('');
                    await loadTokensAndAudit();
                    showToast('success', '受限令牌已签发，请立即复制明文保存');
                } catch (err) {
                    showToast('error', err.message || '签发令牌失败');
                } finally {
                    setBusy(false);
                }
            };

            const handleRevokeToken = async (tok) => {
                if (!window.confirm(`确认立即吊销令牌「${tok.name}」吗？吊销后使用该令牌的 Agent 请求将立刻返回 401。`)) return;
                setBusy(true);
                try {
                    await apiRequest(`/api/teacher/agent-tokens/${encodeURIComponent(tok.id)}`, {
                        method: 'DELETE'
                    });
                    await loadTokensAndAudit();
                    showToast('success', `已吊销令牌：${tok.name}`);
                } catch (err) {
                    showToast('error', err.message || '吊销令牌失败');
                } finally {
                    setBusy(false);
                }
            };

            const handleRevertAuditEntry = async (entry) => {
                if (!window.confirm('确认撤回该条 AI 操作记账流水吗？将自动回滚学生三轨积分并生成冲正记录。')) return;
                setBusy(true);
                try {
                    const res = await apiRequest('/api/teacher/ledger/revert', {
                        method: 'POST',
                        body: { ledgerIds: [entry.id] }
                    });
                    await loadTokensAndAudit();
                    await refreshParentClassData();
                    showToast('success', `已撤回并冲正 ${Array.isArray(res.reverted) ? res.reverted.length : 1} 条 AI 操作流水`);
                } catch (err) {
                    showToast('error', err.message || '撤回失败');
                } finally {
                    setBusy(false);
                }
            };

            return h('div', { className: 'space-y-6' },
                // 1. 一次性明文令牌揭示卡
                newTokenReveal && h('div', { className: 'p-5 rounded-xl border-2 border-emerald-400 bg-emerald-50 space-y-3' },
                    h('div', { className: 'flex flex-wrap items-center justify-between gap-2' },
                        h('div', null,
                            h('div', { className: 'text-sm font-bold text-emerald-900' }, `令牌「${newTokenReveal.name}」已签发（仅展示这一次）`),
                            h('div', { className: 'text-xs text-emerald-800 mt-0.5' }, '服务端仅存储 SHA-256 哈希，关闭此提示后将无法再查看明文，请立即复制妥善保存。')
                        ),
                        h('button', {
                            type: 'button',
                            onClick: () => setNewTokenReveal(null),
                            className: 'px-3 py-1 rounded-lg bg-white border border-emerald-300 text-emerald-800 text-xs font-medium'
                        }, '我已保存，关闭提示')
                    ),
                    h('div', { className: 'flex flex-wrap items-center gap-2' },
                        h('input', {
                            type: 'text',
                            readOnly: true,
                            value: newTokenReveal.token,
                            onFocus: (e) => e.target.select(),
                            className: 'flex-1 min-w-[240px] min-h-[40px] px-3 py-1.5 rounded-lg border border-emerald-300 bg-white font-mono text-xs text-gray-900'
                        }),
                        h('button', {
                            type: 'button',
                            onClick: () => copyToClipboard(newTokenReveal.token, '已复制令牌明文'),
                            className: 'min-h-[40px] px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-medium'
                        }, '一键复制明文')
                    )
                ),

                // 2. 签发令牌表单
                h('div', { className: 'bg-white rounded-xl border border-gray-200 p-6 space-y-4' },
                    h('div', null,
                        h('h3', { className: 'text-base font-bold text-gray-800' }, '签发 Agent 受限能力令牌（仅主班主任）'),
                        h('p', { className: 'text-xs text-gray-500 mt-0.5' }, '支持「日常操作员令牌」与「限时插件开发令牌」两种互斥角色，最小权限隔离')
                    ),
                    h('div', { className: 'grid grid-cols-1 md:grid-cols-2 gap-3' },
                        h('div', { className: 'space-y-1' },
                            h('label', { className: 'block text-xs font-medium text-gray-600' }, '令牌名称'),
                            h('input', {
                                type: 'text',
                                value: tokenName,
                                onChange: (e) => setTokenName(e.target.value),
                                placeholder: tokenType === 'operator' ? '如：班主任日常 AI 助手' : '如：Workbuddy 临时开发令牌',
                                className: 'w-full min-h-[40px] px-3 py-1.5 border border-gray-300 rounded-lg text-sm'
                            })
                        ),
                        h('div', { className: 'space-y-1' },
                            h('label', { className: 'block text-xs font-medium text-gray-600' }, '令牌类型'),
                            h('select', {
                                value: tokenType,
                                onChange: (e) => setTokenType(e.target.value),
                                className: 'w-full min-h-[40px] px-3 py-1.5 border border-gray-300 rounded-lg text-sm bg-white'
                            },
                                h('option', { value: 'operator' }, '日常操作员令牌 (operator · cm_agt_)'),
                                h('option', { value: 'plugin_dev' }, '限时插件开发令牌 (plugin_dev · cm_dev_)')
                            )
                        )
                    ),

                    tokenType === 'operator'
                        ? h('div', { className: 'p-4 rounded-xl bg-gray-50 border border-gray-200 space-y-3' },
                            h('div', { className: 'text-xs font-semibold text-gray-700' }, '勾选授予的受限能力（不含插件开发与成绩修改权限）'),
                            h('div', { className: 'space-y-2' },
                                OPERATOR_SCOPES.map((sc) => h('label', { key: sc.key, className: 'flex items-start gap-2 text-xs cursor-pointer' },
                                    h('input', {
                                        type: 'checkbox',
                                        className: 'mt-0.5',
                                        checked: selectedScopes.includes(sc.key),
                                        onChange: () => setSelectedScopes((prev) => (
                                            prev.includes(sc.key)
                                                ? prev.filter((k) => k !== sc.key)
                                                : [...prev, sc.key]
                                        ))
                                    }),
                                    h('div', null,
                                        h('div', { className: 'font-semibold text-gray-800' }, sc.label),
                                        h('div', { className: 'text-gray-500' }, sc.desc)
                                    )
                                ))
                            ),
                            h('div', { className: 'grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1' },
                                h('div', { className: 'space-y-1' },
                                    h('label', { className: 'block text-xs font-medium text-gray-600' }, '单次最大分值绝对值上限 (1~50)'),
                                    h('input', {
                                        type: 'number',
                                        min: 1,
                                        max: 50,
                                        value: maxDelta,
                                        onChange: (e) => setMaxDelta(e.target.value),
                                        className: 'w-full min-h-[38px] px-3 py-1 border border-gray-300 rounded-lg text-xs bg-white'
                                    })
                                ),
                                h('div', { className: 'space-y-1' },
                                    h('label', { className: 'block text-xs font-medium text-gray-600' }, '可选过期小时数（留空则长期有效直到手动吊销）'),
                                    h('input', {
                                        type: 'number',
                                        min: 1,
                                        value: operatorHours,
                                        onChange: (e) => setOperatorHours(e.target.value),
                                        placeholder: '留空 = 不过期',
                                        className: 'w-full min-h-[38px] px-3 py-1 border border-gray-300 rounded-lg text-xs bg-white'
                                    })
                                )
                            )
                        )
                        : h('div', { className: 'p-4 rounded-xl bg-indigo-50/50 border border-indigo-200 space-y-3' },
                            h('div', { className: 'flex items-center gap-2 text-xs' },
                                h('span', { className: 'px-2 py-0.5 rounded bg-indigo-100 text-indigo-800 font-mono font-semibold' }, '固定能力：plugin:dev'),
                                h('span', { className: 'text-indigo-900' }, '仅可读取脱敏开发上下文、校验插件、推入沙盒草稿箱，严禁读写正式学生数据或直接转正')
                            ),
                            h('div', { className: 'max-w-xs space-y-1' },
                                h('label', { className: 'block text-xs font-medium text-gray-700' }, '有效期（1~24 小时，默认 2 小时）'),
                                h('input', {
                                    type: 'number',
                                    min: 1,
                                    max: 24,
                                    value: devHours,
                                    onChange: (e) => setDevHours(e.target.value),
                                    className: 'w-full min-h-[38px] px-3 py-1 border border-gray-300 rounded-lg text-xs bg-white'
                                })
                            )
                        ),

                    h('div', { className: 'flex justify-end' },
                        h('button', {
                            type: 'button',
                            disabled: busy,
                            onClick: handleCreateToken,
                            className: 'min-h-[40px] px-5 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium disabled:opacity-50'
                        }, '生成受限令牌')
                    ),

                    // 已有令牌列表
                    h('div', { className: 'border-t border-gray-100 pt-4 space-y-2' },
                        h('div', { className: 'text-xs font-bold text-gray-700' }, `已签发令牌列表（${tokens.length}）`),
                        tokens.length === 0
                            ? h('div', { className: 'text-xs text-gray-400 py-3' }, '尚未签发任何 Agent 令牌')
                            : h('div', { className: 'space-y-2' },
                                tokens.map((tok) => {
                                    const isRevoked = Boolean(tok.revokedAtMs);
                                    return h('div', { key: tok.id, className: 'p-3.5 rounded-xl border border-gray-200 flex flex-wrap items-center justify-between gap-2 text-xs' },
                                        h('div', { className: 'space-y-1' },
                                            h('div', { className: 'flex items-center gap-2 flex-wrap' },
                                                h('span', { className: 'font-bold text-sm text-gray-800' }, tok.name),
                                                h('span', {
                                                    className: `px-2 py-0.5 rounded font-medium ${tok.tokenType === 'plugin_dev' ? 'bg-indigo-100 text-indigo-700' : 'bg-blue-100 text-blue-700'}`
                                                }, tok.tokenType === 'plugin_dev' ? '插件开发 (plugin_dev)' : '日常操作员 (operator)'),
                                                h('span', {
                                                    className: `px-2 py-0.5 rounded font-medium ${isRevoked ? 'bg-gray-100 text-gray-500' : 'bg-green-100 text-green-700'}`
                                                }, isRevoked ? '已吊销' : '有效')
                                            ),
                                            h('div', { className: 'text-gray-500 flex flex-wrap gap-3' },
                                                h('span', { className: 'font-mono' }, `能力：${Array.isArray(tok.scopes) ? tok.scopes.join(', ') : '-'}`),
                                                tok.tokenType === 'operator' && h('span', null, `上限：±${tok.maxDelta ?? 50} 分`),
                                                h('span', null, `过期：${tok.expiresAtMs ? formatTime(tok.expiresAtMs) : '长期有效'}`),
                                                h('span', null, `最近使用：${tok.lastUsedAtMs ? formatTime(tok.lastUsedAtMs) : '未使用'}`)
                                            )
                                        ),
                                        !isRevoked && h('button', {
                                            type: 'button',
                                            disabled: busy,
                                            onClick: () => handleRevokeToken(tok),
                                            className: 'px-3 py-1.5 rounded-lg bg-red-50 hover:bg-red-100 text-red-600 font-medium'
                                        }, '立即吊销')
                                    );
                                })
                            )
                    )
                ),

                // 3. AI 操作审计留痕与一键撤回
                h('div', { className: 'bg-white rounded-xl border border-gray-200 p-6 space-y-4' },
                    h('div', { className: 'flex flex-wrap items-center justify-between gap-2' },
                        h('div', null,
                            h('h3', { className: 'text-base font-bold text-gray-800' }, `AI 操作审计留痕与一键撤回（${auditEntries.length}）`),
                            h('p', { className: 'text-xs text-gray-500 mt-0.5' }, '列出所有 operator_type = agent 的记账流水，支持直接撤回冲正')
                        ),
                        h('button', {
                            type: 'button',
                            onClick: loadTokensAndAudit,
                            className: 'min-h-[36px] px-3 py-1 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-700 text-xs font-medium'
                        }, '刷新留痕')
                    ),
                    auditEntries.length === 0
                        ? h('div', { className: 'py-6 text-center text-sm text-gray-400 border border-dashed border-gray-200 rounded-xl' }, '暂无 AI 操作员记账留痕')
                        : h('div', { className: 'overflow-x-auto' },
                            h('table', { className: 'w-full text-xs' },
                                h('thead', { className: 'bg-gray-50' },
                                    h('tr', null,
                                        h('th', { className: 'px-3 py-2 text-left text-gray-600' }, '时间'),
                                        h('th', { className: 'px-3 py-2 text-left text-gray-600' }, '操作 AI'),
                                        h('th', { className: 'px-3 py-2 text-left text-gray-600' }, '学生'),
                                        h('th', { className: 'px-3 py-2 text-left text-gray-600' }, '分类/理由'),
                                        h('th', { className: 'px-3 py-2 text-left text-gray-600' }, '分值变动'),
                                        h('th', { className: 'px-3 py-2 text-left text-gray-600' }, '状态'),
                                        h('th', { className: 'px-3 py-2 text-right text-gray-600' }, '操作')
                                    )
                                ),
                                h('tbody', { className: 'divide-y divide-gray-100' },
                                    auditEntries.map((entry) => {
                                        const isReverted = Boolean(entry.revertedById) || entry.status === 'reverted';
                                        const zizai = Number(entry.deltaZizai ?? entry.delta_zizai ?? 0);
                                        const penalty = Number(entry.deltaPenalty ?? entry.delta_penalty ?? 0);
                                        const balance = Number(entry.deltaBalance ?? entry.delta_balance ?? 0);
                                        return h('tr', { key: entry.id },
                                            h('td', { className: 'px-3 py-2 text-gray-500 whitespace-nowrap' }, formatTime(entry.eventTsMs || entry.createdAtMs || entry.createdAt)),
                                            h('td', { className: 'px-3 py-2 font-medium text-indigo-700' }, entry.operatorLabel || entry.operator_label || 'AI助手'),
                                            h('td', { className: 'px-3 py-2 font-semibold text-gray-800' }, entry.studentName || entry.enrollmentId),
                                            h('td', { className: 'px-3 py-2 text-gray-700' }, `[${entry.category || '待定'}${entry.scene ? `/${entry.scene}` : ''}] ${entry.reason || ''}`),
                                            h('td', { className: 'px-3 py-2 font-mono whitespace-nowrap' }, `自在 ${zizai >= 0 ? `+${zizai}` : zizai} / 扣 ${penalty} / 余额 ${balance >= 0 ? `+${balance}` : balance}`),
                                            h('td', { className: 'px-3 py-2' },
                                                h('span', {
                                                    className: `px-2 py-0.5 rounded font-medium ${isReverted ? 'bg-gray-100 text-gray-500' : 'bg-green-100 text-green-700'}`
                                                }, isReverted ? '已撤回' : '已生效')
                                            ),
                                            h('td', { className: 'px-3 py-2 text-right' },
                                                !isReverted && (entry.canRevert !== false && entry.sourcePluginId !== 'official.custom-register' && entry.entryType !== 'points-set'
                                                    ? h('button', {
                                                        type: 'button',
                                                        disabled: busy,
                                                        onClick: () => handleRevertAuditEntry(entry),
                                                        className: 'px-2.5 py-1 rounded bg-red-50 hover:bg-red-100 text-red-600 font-medium disabled:opacity-50'
                                                    }, '一键撤回')
                                                    : h('span', {
                                                        className: 'text-[11px] text-gray-400',
                                                        title: '直接校准或插件流水不支持单条撤回，请通过调整分值冲正'
                                                    }, entry.entryType === 'points-set' ? '直接校准不可撤回' : '插件流水不可单撤'))
                                            )
                                        );
                                    })
                                )
                            )
                        )
                )
            );
        }

        return function Stage3Panels({ subTab, testMode: tm, testSessionId: tsid }) {
            if (subTab === 'custom_register') return h(CustomRegisterAndRulesPanel, { testMode: tm, testSessionId: tsid });
            if (subTab === 'ai_studio') return h(AiStudioPanel, { testMode: tm, testSessionId: tsid });
            if (subTab === 'agent_tokens') return h(AgentTokensPanel, { testMode: tm, testSessionId: tsid });
            return null;
        };
    };
})();
