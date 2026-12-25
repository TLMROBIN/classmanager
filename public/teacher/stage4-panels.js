(function () {
    const OFFICIAL_PLUGIN_TEMPLATES = [
        { pluginId: 'official.attendance', label: '双模考勤', desc: '一体机免密打卡 + 班委平板点名 + 迟到缺勤统计', defaultEnabled: true },
        { pluginId: 'official.treasure', label: '藏宝阁积分商城', desc: '积分兑换、祈愿抽卡、教师核销与破产清算保护', defaultEnabled: true },
        { pluginId: 'official.tasks', label: '班级悬赏任务', desc: '日常任务发布、接单打卡与自动积分结算', defaultEnabled: true },
        { pluginId: 'official.battle', label: '双子星对抗赛制', desc: '组队竞技 PK 与阶段成绩激励', defaultEnabled: true },
        { pluginId: 'official.pet', label: '班级电子宠物', desc: '出勤与正向积分驱动班级宠物升级成长', defaultEnabled: false },
        { pluginId: 'official.custom-register', label: '通用自定义登记 (L2)', desc: '零代码配置背诵/早读/值日等跨端登记项', defaultEnabled: true },
        { pluginId: 'official.rules', label: '积分规则模板引擎 (L2)', desc: '订阅 std.*/custom.* 事件自动奖惩与荣誉弹窗', defaultEnabled: true },
        { pluginId: 'official.growth-archive', label: '学生成长档案与综评', desc: '按综评五维汇总跨学期成长记录与报告导出', defaultEnabled: true },
        { pluginId: 'official.message-board', label: '班级留言板与悄悄话', desc: '公开墙审核上墙 + 学生私密悄悄话信箱', defaultEnabled: true },
        { pluginId: 'official.officer-registers', label: '专员日常登记', desc: '噪音/书桌/平板/卫生专员日常登记与补贴', defaultEnabled: true },
        { pluginId: 'official.daily-wage-decay', label: '每日工资与扣分衰减', desc: '班委每日补贴发放与惩罚分按周期衰减', defaultEnabled: true },
        { pluginId: 'official.grouping', label: '智能人员分组', desc: '成绩均衡蛇形分组、宿舍分配与随机抽签', defaultEnabled: true },
        { pluginId: 'official.weekly-report', label: '班级周报生成器', desc: '按周汇总出勤、积分趋势与正向激励情况', defaultEnabled: true }
    ];

    const TERMINAL_MODE_OPTIONS = [
        { value: 'hybrid', label: '双端混合兜底 (hybrid，推荐)', desc: '平板全功能开放 + 一体机保留班委刷 PIN 应急抽屉' },
        { value: 'kiosk_only', label: '纯一体机模式 (kiosk_only)', desc: '无学生平板班级专用，班委全部在一体机刷 PIN 登记' },
        { value: 'tablet_first', label: '平板协同模式 (tablet_first)', desc: '班委工作台与学生功能全部在个人平板，一体机仅纯展示' }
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
        const blob = new Blob([content], { type: mimeType || 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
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

    const parseMultilineStudents = (rawText) => {
        const lines = String(rawText || '').split(/\r?\n/);
        const result = [];
        for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line) continue;
            const parts = line.split(/[,，\t]+/).map((p) => p.trim()).filter(Boolean);
            if (parts.length === 0) continue;
            const entry = { name: parts[0] };
            if (parts[1]) entry.studentNo = parts[1];
            result.push(entry);
        }
        return result;
    };

    const resolveSignatureBadge = (item) => {
        if (!item || typeof item !== 'object') {
            return { text: '未签名', cls: 'bg-gray-100 text-gray-600' };
        }
        if (item.signatureValid === false || item.signatureStatus === 'invalid') {
            return { text: '官方验签失败', cls: 'bg-red-100 text-red-700' };
        }
        if (item.signatureValid === true || item.signatureStatus === 'verified' || item.officialSigned === true || item.signed === true) {
            return { text: '官方验签通过', cls: 'bg-emerald-100 text-emerald-700' };
        }
        if (item.signature) {
            return { text: '含签名元数据', cls: 'bg-blue-100 text-blue-700' };
        }
        return { text: '未签名（社区/本地）', cls: 'bg-gray-100 text-gray-600' };
    };

    const resolveChannelBadge = (source) => {
        if (source === 'official_market') return { text: '官方市场', cls: 'bg-blue-100 text-blue-700' };
        if (source === 'school_market') return { text: '本校市场', cls: 'bg-indigo-100 text-indigo-700' };
        if (source === 'imported') return { text: '离线导入', cls: 'bg-purple-100 text-purple-700' };
        return { text: source || '本地包', cls: 'bg-slate-100 text-slate-700' };
    };

    const buildConfigDraftFromSchema = (schemaList, currentConfig) => {
        const draft = currentConfig && typeof currentConfig === 'object' ? { ...currentConfig } : {};
        if (Array.isArray(schemaList)) {
            for (const field of schemaList) {
                if (!field || !field.key) continue;
                if (draft[field.key] === undefined && field.default !== undefined) {
                    draft[field.key] = field.default;
                }
            }
        }
        return draft;
    };

    window.createStage4TeacherPanels = function createStage4TeacherPanels(deps) {
        const {
            h,
            useState,
            useEffect,
            useCallback,
            apiRequest,
            buildHeaders,
            showToast,
            refreshParentClassData,
            testMode,
            testSessionId
        } = deps || {};

        if (!h || !useState || !useEffect || !useCallback || !apiRequest) {
            throw new Error('Stage 4 teacher panel dependencies are missing');
        }

        const requestDetailed = async (url, options = {}) => {
            const headers = typeof buildHeaders === 'function' ? buildHeaders(options.headers) : { ...(options.headers || {}) };
            if (options.body !== undefined && !headers['Content-Type']) {
                headers['Content-Type'] = 'application/json';
            }
            const res = await fetch(url, {
                method: options.method || 'GET',
                headers,
                body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
                cache: 'no-store'
            });
            if (typeof window.__handleAuthError__ === 'function' && window.__handleAuthError__(res)) {
                throw new Error('登录已失效，请重新登录');
            }
            const text = await res.text();
            let data = {};
            if (text) {
                try {
                    data = JSON.parse(text);
                } catch (_) {
                    data = { rawText: text };
                }
            }
            return { ok: res.ok, status: res.status, data };
        };

        // ==================== 子面板 1：三层插件市场、离线流转、社区投稿与 L3 运行预览 ====================
        function MarketAndL3PreviewPanel({ testMode: tm, testSessionId: tsid }) {
            const activeTm = tm !== undefined ? tm : testMode;
            const activeTsid = tsid !== undefined ? tsid : testSessionId;

            const [busy, setBusy] = useState(false);
            const [channel, setChannel] = useState('all');
            const [searchQuery, setSearchQuery] = useState('');
            const [onlyCompatible, setOnlyCompatible] = useState(false);

            const [deploymentMode, setDeploymentMode] = useState('personal');
            const [kernelVersion, setKernelVersion] = useState('2.0.0');
            const [officialMarketUrl, setOfficialMarketUrl] = useState('');
            const [marketPlugins, setMarketPlugins] = useState([]);
            const [submissions, setSubmissions] = useState([]);

            // 离线包导入
            const [offlineText, setOfflineText] = useState('');
            const [offlineAutoInstall, setOfflineAutoInstall] = useState(false);
            const [offlineImportResult, setOfflineImportResult] = useState(null);

            // 社区投稿表单
            const [submitPluginId, setSubmitPluginId] = useState('');
            const [submitVersion, setSubmitVersion] = useState('');
            const [submitChannel, setSubmitChannel] = useState('official_market');
            const [submitNote, setSubmitNote] = useState('');

            // 已装 L3 插件受控运行预览
            const [runnableL3, setRunnableL3] = useState([]);
            const [selectedL3Id, setSelectedL3Id] = useState('');
            const [l3ViewPayload, setL3ViewPayload] = useState(null);
            const [l3ConfigDraft, setL3ConfigDraft] = useState({});
            const [l3RawConfigMode, setL3RawConfigMode] = useState(false);
            const [l3RawConfigText, setL3RawConfigText] = useState('{}');
            const [showRawViewData, setShowRawViewData] = useState(false);
            const [lastActionResult, setLastActionResult] = useState(null);

            const loadL3View = useCallback(async (pluginId) => {
                if (!pluginId) {
                    setL3ViewPayload(null);
                    setL3ConfigDraft({});
                    setL3RawConfigText('{}');
                    return;
                }
                try {
                    const res = await apiRequest(`/api/teacher/plugins/${encodeURIComponent(pluginId)}/view`);
                    const pluginObj = res.plugin || {};
                    const manifest = res.manifest || pluginObj.manifest || {};
                    const schemaList = manifest.configSchema || pluginObj.configSchema || [];
                    const currentCfg = res.config || pluginObj.config || {};
                    const draft = buildConfigDraftFromSchema(schemaList, currentCfg);
                    setL3ViewPayload(res);
                    setL3ConfigDraft(draft);
                    setL3RawConfigText(JSON.stringify(draft, null, 2));
                } catch (err) {
                    showToast('error', err.message || `加载 L3 插件 ${pluginId} 视图失败`);
                }
            }, [apiRequest, showToast]);

            const loadMarketAndRunnable = useCallback(async (targetChannel) => {
                const activeChannel = targetChannel || channel;
                setBusy(true);
                try {
                    const [mktRes, l3Res, subRes] = await Promise.all([
                        apiRequest(`/api/teacher/market?channel=${encodeURIComponent(activeChannel)}`),
                        apiRequest('/api/teacher/plugins/l3/runnable').catch(() => ({ plugins: [] })),
                        apiRequest('/api/teacher/market/submissions').catch(() => ({ submissions: [] }))
                    ]);

                    setDeploymentMode(mktRes.deploymentMode || 'personal');
                    if (mktRes.kernelVersion) setKernelVersion(String(mktRes.kernelVersion));
                    setOfficialMarketUrl(mktRes.officialMarketUrl || '');

                    const list = Array.isArray(mktRes.plugins)
                        ? mktRes.plugins
                        : (Array.isArray(mktRes.items) ? mktRes.items : []);
                    setMarketPlugins(list);

                    const subList = Array.isArray(subRes.submissions) ? subRes.submissions : [];
                    setSubmissions(subList);

                    const l3List = Array.isArray(l3Res.plugins)
                        ? l3Res.plugins
                        : (Array.isArray(l3Res.items) ? l3Res.items : []);
                    setRunnableL3(l3List);

                    if (l3List.length > 0) {
                        const chosen = l3List.some((p) => p.pluginId === selectedL3Id)
                            ? selectedL3Id
                            : l3List[0].pluginId;
                        setSelectedL3Id(chosen);
                        await loadL3View(chosen);
                    } else {
                        setSelectedL3Id('');
                        setL3ViewPayload(null);
                    }
                } catch (err) {
                    showToast('error', err.message || '加载插件市场与 L3 运行清单失败');
                } finally {
                    setBusy(false);
                }
            }, [channel, selectedL3Id, apiRequest, showToast, loadL3View]);

            useEffect(() => {
                void loadMarketAndRunnable(channel);
            }, [channel, activeTm, activeTsid]);

            const handleInstallPlugin = async (item) => {
                const pluginId = item.pluginId || item.id;
                const version = item.version;
                setBusy(true);
                try {
                    await apiRequest('/api/teacher/market/install', {
                        method: 'POST',
                        body: { pluginId, version }
                    });
                    await loadMarketAndRunnable(channel);
                    if (typeof refreshParentClassData === 'function') await refreshParentClassData();
                    showToast('success', `已锁定安装 ${item.name || pluginId} v${version}`);
                } catch (err) {
                    showToast('error', err.message || '安装插件失败');
                } finally {
                    setBusy(false);
                }
            };

            const handleUpgradePlugin = async (item) => {
                const pluginId = item.pluginId || item.id;
                const targetVersion = item.latestVersion || item.upgradableVersion || item.targetVersion || item.version;
                if (!window.confirm(`当前插件已锁定在 v${item.installedVersion}，确认手动升级到 v${targetVersion} 吗？`)) return;
                setBusy(true);
                try {
                    await apiRequest('/api/teacher/market/upgrade', {
                        method: 'POST',
                        body: { pluginId, targetVersion }
                    });
                    await loadMarketAndRunnable(channel);
                    if (typeof refreshParentClassData === 'function') await refreshParentClassData();
                    showToast('success', `已手动升级 ${item.name || pluginId} 至 v${targetVersion}`);
                } catch (err) {
                    showToast('error', err.message || '手动升级插件失败');
                } finally {
                    setBusy(false);
                }
            };

            const handlePublishToSchool = async (item) => {
                const pluginId = item.pluginId || item.id;
                const version = item.installedVersion || item.version;
                setBusy(true);
                try {
                    await apiRequest('/api/teacher/market/publish-school', {
                        method: 'POST',
                        body: { pluginId, version }
                    });
                    await loadMarketAndRunnable(channel);
                    showToast('success', `已发布 ${item.name || pluginId} v${version} 至本校插件市场`);
                } catch (err) {
                    showToast('error', err.message || '发布至本校市场失败');
                } finally {
                    setBusy(false);
                }
            };

            const handleExportPlugin = async (item) => {
                const pluginId = item.pluginId || item.id;
                const version = item.installedVersion || item.version || '';
                setBusy(true);
                try {
                    const qs = version ? `?version=${encodeURIComponent(version)}` : '';
                    const res = await requestDetailed(`/api/teacher/market/export/${encodeURIComponent(pluginId)}${qs}`);
                    if (!res.ok) {
                        throw new Error(res.data?.error || res.data?.message || `导出失败 (${res.status})`);
                    }
                    const payload = res.data?.pkg || res.data?.package || res.data;
                    const formatted = JSON.stringify(payload, null, 2);
                    const filename = res.data?.filename || `${pluginId}.cmplugin.json`;
                    downloadTextFile(filename, formatted, 'application/json;charset=utf-8');
                    showToast('success', `已导出 ${filename}`);
                } catch (err) {
                    showToast('error', err.message || '导出离线包失败');
                } finally {
                    setBusy(false);
                }
            };

            const handleImportOffline = async () => {
                const raw = offlineText.trim();
                if (!raw) {
                    showToast('error', '请先上传或粘贴 .cmplugin.json 内容');
                    return;
                }
                let parsed;
                try {
                    parsed = JSON.parse(raw);
                } catch (err) {
                    setOfflineImportResult({
                        valid: false,
                        errors: [`JSON 解析失败：${err.message}`],
                        warnings: [],
                        signatureStatus: 'unknown'
                    });
                    showToast('error', `JSON 解析失败：${err.message}`);
                    return;
                }
                setBusy(true);
                try {
                    const res = await requestDetailed('/api/teacher/market/import-offline', {
                        method: 'POST',
                        body: { pkg: parsed, autoInstall: Boolean(offlineAutoInstall) }
                    });
                    const d = res.data || {};
                    const validation = d.validation || {};
                    const errors = formatIssueList(d.errors || validation.errors || (!res.ok ? [d.error || d.message || '导入校验未通过'] : []));
                    const warnings = formatIssueList(d.warnings || validation.warnings || []);
                    const valid = res.ok && d.valid !== false && validation.valid !== false;

                    setOfflineImportResult({
                        valid,
                        errors,
                        warnings,
                        signed: Boolean(d.signed),
                        signatureValid: d.signatureValid,
                        signatureStatus: d.signatureStatus || (d.signatureValid ? 'verified' : (d.signed ? 'invalid' : 'unsigned')),
                        installed: Boolean(d.installed || d.autoInstalled),
                        pluginId: d.pluginId || parsed.pluginId,
                        version: d.version || parsed.version
                    });

                    if (valid) {
                        await loadMarketAndRunnable(channel);
                        if (typeof refreshParentClassData === 'function') await refreshParentClassData();
                        showToast('success', d.installed ? '离线插件包校验通过并已锁定安装' : '已导入，请在全部渠道查看并选择安装或手动升级');
                    } else {
                        showToast('error', d.error || '离线包 Gatekeeper 校验未通过');
                    }
                } catch (err) {
                    setOfflineImportResult({
                        valid: false,
                        errors: [err.message || '导入离线包请求失败'],
                        warnings: [],
                        signatureStatus: 'unknown'
                    });
                    showToast('error', err.message || '导入离线包失败');
                } finally {
                    setBusy(false);
                }
            };

            const handlePrefillSubmission = (item) => {
                setSubmitPluginId(item.pluginId || item.id || '');
                setSubmitVersion(item.installedVersion || item.version || '1.0.0');
                setSubmitChannel(deploymentMode === 'school' ? 'official_market' : 'official_market');
                showToast('success', `已填充投稿信息：${item.name || item.pluginId}，请在下方补充说明并提交`);
            };

            const handleSubmitToMarket = async (submitRuleFile = false) => {
                if (!submitRuleFile && (!submitPluginId.trim() || !submitVersion.trim())) {
                    showToast('error', '请填写要投稿的插件 ID 与版本号');
                    return;
                }
                setBusy(true);
                try {
                    const metadata = { note: submitNote.trim() };
                    const body = submitRuleFile
                        ? { ...metadata, targetChannel: 'school_market', pkg: JSON.parse(offlineText) }
                        : { ...metadata, targetChannel: submitChannel, pluginId: submitPluginId.trim(), version: submitVersion.trim() };
                    if (submitRuleFile && body.pkg?.apiVersion !== 'cm-rule/v1') throw new Error('请选择版本化 .cmrule.json 文件');
                    await apiRequest('/api/teacher/market/submissions', { method: 'POST', body });
                    setSubmitNote('');
                    await loadMarketAndRunnable(channel);
                    showToast('success', '已提交市场审核');
                } catch (err) {
                    showToast('error', err.message || '提交市场投稿失败');
                } finally {
                    setBusy(false);
                }
            };

            const handleSaveL3Config = async () => {
                if (!selectedL3Id) return;
                let configPayload = l3ConfigDraft;
                if (l3RawConfigMode) {
                    try {
                        configPayload = JSON.parse(l3RawConfigText || '{}');
                        if (!configPayload || typeof configPayload !== 'object' || Array.isArray(configPayload)) {
                            throw new Error('配置必须为 JSON 对象');
                        }
                    } catch (err) {
                        showToast('error', `配置 JSON 解析失败：${err.message}`);
                        return;
                    }
                }
                setBusy(true);
                try {
                    await apiRequest(`/api/teacher/plugins/${encodeURIComponent(selectedL3Id)}/config`, {
                        method: 'PUT',
                        body: { config: configPayload }
                    });
                    await loadL3View(selectedL3Id);
                    if (typeof refreshParentClassData === 'function') await refreshParentClassData();
                    showToast('success', `插件 ${selectedL3Id} 参数配置已保存`);
                } catch (err) {
                    showToast('error', err.message || '保存插件参数失败');
                } finally {
                    setBusy(false);
                }
            };

            const handleCallL3Action = async (actionName, payload) => {
                if (!selectedL3Id) return null;
                setBusy(true);
                try {
                    const res = await apiRequest(`/api/teacher/plugins/${encodeURIComponent(selectedL3Id)}/actions/${encodeURIComponent(actionName)}`, {
                        method: 'POST',
                        body: { payload: payload !== undefined ? payload : {} }
                    });
                    setLastActionResult({ actionName, res, ts: Date.now() });
                    await loadL3View(selectedL3Id);
                    if (typeof refreshParentClassData === 'function') await refreshParentClassData();
                    showToast('success', res.message || `动作 ${actionName} 执行成功`);
                    return res;
                } catch (err) {
                    showToast('error', err.message || `执行动作 ${actionName} 失败`);
                    throw err;
                } finally {
                    setBusy(false);
                }
            };

            const filteredMarketPlugins = marketPlugins.filter((item) => {
                if (onlyCompatible && (item.compatible === false || item.requiresSatisfied === false || item.maintenanceStatus === 'withdrawn')) {
                    return false;
                }
                const q = searchQuery.trim().toLowerCase();
                if (!q) return true;
                return (
                    String(item.name || '').toLowerCase().includes(q) ||
                    String(item.pluginId || '').toLowerCase().includes(q) ||
                    String(item.description || '').toLowerCase().includes(q) ||
                    String(item.maintainerName || '').toLowerCase().includes(q)
                );
            });

            const activeL3PluginMeta = runnableL3.find((p) => p.pluginId === selectedL3Id) || null;
            const activeL3PluginObj = l3ViewPayload?.plugin || activeL3PluginMeta || null;
            const activeL3Manifest = l3ViewPayload?.manifest || activeL3PluginObj?.manifest || {};
            const activeL3Schema = Array.isArray(activeL3Manifest?.configSchema)
                ? activeL3Manifest.configSchema
                : (Array.isArray(activeL3PluginObj?.configSchema) ? activeL3PluginObj.configSchema : []);
            const activeL3ViewData = l3ViewPayload?.data !== undefined ? l3ViewPayload.data : (l3ViewPayload?.viewData ?? null);
            const activeL3Config = l3ViewPayload?.config || activeL3PluginObj?.config || {};
            const activeL3Viewer = l3ViewPayload?.viewer || {
                terminalType: 'teacher',
                actorType: 'teacher',
                clientType: 'teacher',
                isPublicView: false
            };

            const renderedTeacherSlot = (() => {
                if (!activeL3PluginObj || !l3ViewPayload) return null;
                const runtime = window.ClassManagerPluginUiRuntime;
                if (!runtime || typeof runtime.renderSlot !== 'function') {
                    return h('div', { className: 'p-4 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-800' },
                        '前端插件安全沙盒运行器 (ClassManagerPluginUiRuntime) 尚未加载，请先检查 /core/plugin-ui-runtime.js 引入状态。'
                    );
                }
                try {
                    return runtime.renderSlot({
                        plugin: {
                            ...activeL3PluginObj,
                            manifest: activeL3Manifest,
                            uiCode: activeL3PluginObj.uiCode || l3ViewPayload.uiCode || ''
                        },
                        slotName: 'teacherTab',
                        data: activeL3ViewData,
                        config: activeL3Config,
                        viewer: activeL3Viewer,
                        callAction: handleCallL3Action,
                        h
                    });
                } catch (err) {
                    return h('div', { className: 'p-4 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700' },
                        `L3 插件视图渲染异常已隔离：${err.message}`
                    );
                }
            })();

            return h('div', { className: 'space-y-6' },
                // 1. 三层插件市场浏览与筛选
                h('div', { className: 'bg-white rounded-xl border border-gray-200 p-6 space-y-4' },
                    h('div', { className: 'flex flex-wrap items-center justify-between gap-3' },
                        h('div', null,
                            h('h3', { className: 'text-base font-bold text-gray-800' }, '三层插件市场（官方市场 / 本校市场 / 离线流转）'),
                            h('p', { className: 'text-xs text-gray-500 mt-0.5' },
                                `部署模式：${deploymentMode === 'school' ? '校园模式 (school)' : '个人模式 (personal)'} · 底座版本：${kernelVersion} · 已安装插件严格锁定版本，绝不自动升级`
                            ),
                            officialMarketUrl && h('p', { className: 'text-[11px] text-blue-600 mt-0.5 font-mono' }, `官方市场源：${officialMarketUrl}`)
                        ),
                        h('div', { className: 'flex items-center gap-2' },
                            busy && h('span', { className: 'text-xs text-blue-600' }, '同步中...'),
                            h('button', {
                                type: 'button',
                                disabled: busy,
                                onClick: () => loadMarketAndRunnable(channel),
                                className: 'min-h-[36px] px-3 py-1.5 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-700 text-xs font-medium'
                            }, '刷新市场')
                        )
                    ),

                    // 渠道切换与搜索栏
                    h('div', { className: 'flex flex-wrap items-center justify-between gap-3 pt-1' },
                        h('div', { className: 'flex flex-wrap gap-2' },
                            [
                                { id: 'all', label: '全部渠道' },
                                { id: 'official_market', label: '官方插件市场' },
                                { id: 'school_market', label: '本校插件市场' }
                            ].map((tab) => h('button', {
                                key: tab.id,
                                type: 'button',
                                onClick: () => setChannel(tab.id),
                                className: `min-h-[36px] px-3.5 py-1.5 rounded-lg text-xs font-medium border ${
                                    channel === tab.id
                                        ? 'bg-blue-600 text-white border-blue-600'
                                        : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                                }`
                            }, tab.label))
                        ),
                        h('div', { className: 'flex flex-wrap items-center gap-2' },
                            h('input', {
                                type: 'text',
                                value: searchQuery,
                                onChange: (e) => setSearchQuery(e.target.value),
                                placeholder: '搜索插件名称 / ID / 维护人...',
                                className: 'min-h-[36px] px-3 py-1 border border-gray-300 rounded-lg text-xs w-56 bg-white'
                            }),
                            h('label', { className: 'flex items-center gap-1.5 text-xs text-gray-700 cursor-pointer' },
                                h('input', {
                                    type: 'checkbox',
                                    checked: onlyCompatible,
                                    onChange: (e) => setOnlyCompatible(e.target.checked)
                                }),
                                '仅看可安装兼容插件'
                            )
                        )
                    ),

                    channel === 'school_market' && deploymentMode === 'personal' && h('div', { className: 'p-3 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-800' },
                        '当前处于个人模式（personal），不提供校内统一市场；请切换至「官方插件市场」或使用下方「离线插件包导入」。'
                    ),

                    // 插件卡片列表
                    filteredMarketPlugins.length === 0
                        ? h('div', { className: 'py-8 text-center text-sm text-gray-400 border border-dashed border-gray-200 rounded-xl' }, '当前筛选条件下暂无插件包')
                        : h('div', { className: 'grid grid-cols-1 md:grid-cols-2 gap-4' },
                            filteredMarketPlugins.map((item) => {
                                const pluginId = item.pluginId || item.id;
                                const version = item.version || '1.0.0';
                                const source = item.source || item.channel || 'official_market';
                                const channelBadge = resolveChannelBadge(source);
                                const sigBadge = resolveSignatureBadge(item);
                                const maintenanceStatus = item.maintenanceStatus || 'active';
                                const isWithdrawn = maintenanceStatus === 'withdrawn';
                                const isUnmaintained = maintenanceStatus === 'unmaintained';
                                const requiresList = Array.isArray(item.requires)
                                    ? item.requires
                                    : (Array.isArray(item.manifest?.requires) ? item.manifest.requires : []);
                                const missingRequires = item.missingRequires || item.unmetRequires || [];
                                const requiresSatisfied = item.requiresSatisfied !== false && missingRequires.length === 0;
                                const compatible = item.compatible !== false;
                                const installedVersion = item.installedVersion || null;
                                const isSameInstalled = Boolean(installedVersion && installedVersion === version);
                                const upgradeTarget = item.latestVersion || item.upgradableVersion || item.targetVersion || (installedVersion && installedVersion !== version ? version : '');
                                const hasUpdate = Boolean(item.hasUpdate || (installedVersion && upgradeTarget && upgradeTarget !== installedVersion));
                                const maintainerName = item.maintainerName || item.maintainer?.name || item.authorName || '未标注';

                                return h('div', {
                                    key: `${pluginId}@${version}`,
                                    className: `p-4 rounded-xl border space-y-3 flex flex-col justify-between ${
                                        isWithdrawn || !compatible || !requiresSatisfied
                                            ? 'border-gray-200 bg-gray-50/80'
                                            : (installedVersion ? 'border-blue-200 bg-blue-50/20' : 'border-gray-200 bg-white')
                                    }`
                                },
                                    h('div', { className: 'space-y-2' },
                                        h('div', { className: 'flex items-start justify-between gap-2' },
                                            h('div', { className: 'space-y-0.5' },
                                                h('div', { className: 'flex flex-wrap items-center gap-1.5' },
                                                    h('span', { className: 'font-bold text-sm text-gray-800' }, item.name || pluginId),
                                                    item.featured && h('span', { className: 'px-2 py-0.5 rounded bg-amber-100 text-amber-800 text-[11px] font-semibold' }, '★ 加精推荐')
                                                ),
                                                h('div', { className: 'text-[11px] font-mono text-gray-500' }, `${pluginId} · v${version}`)
                                            ),
                                            h('div', { className: 'flex flex-wrap gap-1 justify-end shrink-0' },
                                                h('span', { className: `px-2 py-0.5 rounded text-[11px] font-medium ${channelBadge.cls}` }, channelBadge.text),
                                                h('span', { className: `px-2 py-0.5 rounded text-[11px] font-medium ${sigBadge.cls}` }, sigBadge.text)
                                            )
                                        ),

                                        item.description && h('p', { className: 'text-xs text-gray-600 leading-relaxed' }, item.description),

                                        h('div', { className: 'flex flex-wrap gap-2 text-[11px] text-gray-500' },
                                            h('span', null, `维护人：${maintainerName}`),
                                            h('span', null, `兼容范围：${item.kernelCompat || 'cm-plugin/v1'}`),
                                            requiresList.length > 0 && h('span', null, `依赖前提：${requiresList.join(', ')}`)
                                        ),

                                        installedVersion && h('div', { className: 'flex flex-wrap items-center gap-2 text-[11px]' },
                                            h('span', { className: 'px-2 py-0.5 rounded bg-blue-100 text-blue-800 font-medium' }, `已装锁定：v${installedVersion}（绝不自动升级）`),
                                            hasUpdate && h('span', { className: 'px-2 py-0.5 rounded bg-amber-100 text-amber-800 font-medium' }, `有新兼容版 v${upgradeTarget}`)
                                        ),

                                        isUnmaintained && h('div', { className: 'p-2 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-800' },
                                            '风险警示：该插件当前标记为「无人维护」(unmaintained)，仍可使用但不再推荐新装。'
                                        ),
                                        isWithdrawn && h('div', { className: 'p-2 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700' },
                                            '已下架 (withdrawn)：不可新安装，已装班级继续锁定运行不受影响。'
                                        ),
                                        !requiresSatisfied && h('div', { className: 'p-2 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-800' },
                                            item.requiresReason || `前置条件未满足：${missingRequires.length > 0 ? missingRequires.join(', ') : requiresList.join(', ')}（如仅限校园模式或缺少前置插件）`
                                        ),
                                        !compatible && h('div', { className: 'p-2 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700' },
                                            `版本不兼容：${item.compatReason || `需满足 ${item.kernelCompat || 'cm-plugin/v1'}`}`
                                        )
                                    ),

                                    h('div', { className: 'flex flex-wrap items-center gap-2 pt-2 border-t border-gray-100' },
                                        String(pluginId).startsWith('official.qiwu-') && h('button', {
                                            type: 'button', className: 'px-3 py-2 rounded-lg bg-blue-50 text-sm text-blue-700',
                                            onClick: () => deps.openQiwu(pluginId.slice('official.qiwu-'.length))
                                        }, (item.installedEnabled ? '已启用' : '未启用') + ' · 管理本班插件'),
                                        !isSameInstalled && !(item.kind === 'rule' && installedVersion) && h('button', {
                                            type: 'button',
                                            disabled: busy || isWithdrawn || !compatible || !requiresSatisfied,
                                            onClick: () => handleInstallPlugin(item),
                                            className: 'min-h-[34px] px-3 py-1 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium disabled:opacity-40'
                                        }, installedVersion ? `安装 v${version}` : '锁定安装'),

                                        hasUpdate && h('button', {
                                            type: 'button',
                                            disabled: busy || isWithdrawn || !compatible || !requiresSatisfied,
                                            onClick: () => handleUpgradePlugin(item),
                                            className: 'min-h-[34px] px-3 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-medium disabled:opacity-40'
                                        }, `手动升级至 v${upgradeTarget}`),

                                        deploymentMode === 'school' && item.kind !== 'rule' && source !== 'official_market' && (installedVersion || source === 'local' || source === 'imported') && h('button', {
                                            type: 'button',
                                            disabled: busy,
                                            onClick: () => handlePublishToSchool(item),
                                            className: 'min-h-[34px] px-3 py-1 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-xs font-medium'
                                        }, '发布到本校市场'),

                                        !item.isBuiltinOfficial && !String(pluginId).startsWith('official.') && h('button', {
                                            type: 'button',
                                            disabled: busy,
                                            onClick: () => handleExportPlugin(item),
                                            className: 'min-h-[34px] px-3 py-1 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-700 text-xs font-medium'
                                        }, item.kind === 'rule' ? '导出 .cmrule.json' : '导出 .cmplugin.json'),

                                        item.kind !== 'rule' && h('button', {
                                            type: 'button',
                                            disabled: busy,
                                            onClick: () => handlePrefillSubmission(item),
                                            className: 'min-h-[34px] px-3 py-1 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-700 text-xs font-medium'
                                        }, '推荐/投稿')
                                    )
                                );
                            })
                        )
                ),

                // 2. 离线插件包导入与社区投稿
                h('div', { className: 'grid grid-cols-1 lg:grid-cols-2 gap-6' },
                    // 离线导入区
                    h('div', { className: 'bg-white rounded-xl border border-gray-200 p-6 space-y-4' },
                        h('div', { className: 'flex flex-wrap items-center justify-between gap-2' },
                            h('div', null,
                                h('h3', { className: 'text-base font-bold text-gray-800' }, '离线包导入'),
                                h('p', { className: 'text-xs text-gray-500 mt-0.5' }, '支持 .cmrule.json 与 .cmplugin.json。已安装的规则包只会在教师手动升级后切换。')
                            ),
                            h('input', {
                                type: 'file',
                                accept: '.json,.cmrule.json,.cmplugin.json',
                                onChange: async (e) => {
                                    const file = e.target.files?.[0];
                                    if (!file) return;
                                    try {
                                        setOfflineText(await file.text());
                                        setOfflineImportResult(null);
                                    } catch (err) {
                                        showToast('error', err.message || '读取文件失败');
                                    }
                                },
                                className: 'text-xs text-gray-600'
                            })
                        ),
                        h('textarea', {
                            rows: 6,
                            value: offlineText,
                            onChange: (e) => {
                                setOfflineText(e.target.value);
                                setOfflineImportResult(null);
                            },
                            placeholder: '上传或粘贴离线包 JSON',
                            className: 'w-full p-3 border border-gray-300 rounded-xl text-xs font-mono bg-white'
                        }),
                        h('div', { className: 'flex flex-wrap items-center justify-between gap-3' },
                            h('label', { className: 'flex items-center gap-2 text-xs text-gray-700 cursor-pointer' },
                                h('input', {
                                    type: 'checkbox',
                                    checked: offlineAutoInstall,
                                    onChange: (e) => setOfflineAutoInstall(e.target.checked)
                                }),
                                '导入通过校验后立即锁定安装到本班'
                            ),
                            h('button', {
                                type: 'button',
                                disabled: busy,
                                onClick: handleImportOffline,
                                className: 'min-h-[38px] px-4 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-900 text-white text-xs font-medium disabled:opacity-50'
                            }, '校验并导入离线包'),
                            deploymentMode === 'school' && h('button', {
                                type: 'button',
                                disabled: busy || !offlineText.trim() || testMode,
                                onClick: () => handleSubmitToMarket(true),
                                className: 'min-h-[38px] rounded-lg bg-emerald-600 px-4 text-sm text-white disabled:opacity-50'
                            }, '提交规则包校内审核')
                        ),
                        offlineImportResult && h('div', {
                            className: `p-4 rounded-xl border space-y-2 ${offlineImportResult.valid ? 'border-green-300 bg-green-50' : 'border-red-300 bg-red-50'}`
                        },
                            h('div', { className: 'flex flex-wrap items-center justify-between gap-2 text-xs font-bold' },
                                h('span', { className: offlineImportResult.valid ? 'text-green-800' : 'text-red-800' },
                                    offlineImportResult.valid
                                        ? `Gatekeeper 校验通过${offlineImportResult.installed ? '并已锁定安装' : ''}`
                                        : 'Gatekeeper 校验未通过'
                                ),
                                h('span', { className: 'px-2 py-0.5 rounded bg-white/80 text-gray-700 font-medium' },
                                    offlineImportResult.signatureValid === true || offlineImportResult.signatureStatus === 'verified'
                                        ? '签名状态：受信任签发方验签通过'
                                        : (offlineImportResult.signatureStatus === 'invalid' ? '签名状态：签名无效' : '签名状态：社区未签名离线包')
                                )
                            ),
                            offlineImportResult.errors?.length > 0 && h('ul', { className: 'list-disc pl-5 text-xs text-red-700 space-y-1' },
                                offlineImportResult.errors.map((errMsg, idx) => h('li', { key: idx }, errMsg))
                            ),
                            offlineImportResult.warnings?.length > 0 && h('ul', { className: 'list-disc pl-5 text-xs text-amber-700 space-y-1' },
                                offlineImportResult.warnings.map((wMsg, idx) => h('li', { key: idx }, wMsg))
                            )
                        )
                    ),

                    // 社区投稿与推荐至官方市场
                    h('div', { className: 'bg-white rounded-xl border border-gray-200 p-6 space-y-4' },
                        h('div', null,
                            h('h3', { className: 'text-base font-bold text-gray-800' }, '社区投稿 / 推荐至官方市场'),
                            h('p', { className: 'text-xs text-gray-500 mt-0.5' }, '将本班验证好用的自制插件推荐至官方市场或本校市场，经管理员审核与官方签名后跨部署共享')
                        ),
                        h('div', { className: 'grid grid-cols-1 sm:grid-cols-3 gap-2' },
                            h('input', {
                                type: 'text',
                                value: submitPluginId,
                                onChange: (e) => setSubmitPluginId(e.target.value),
                                placeholder: '插件 ID，如 custom.my-plugin',
                                className: 'min-h-[38px] px-3 py-1.5 border border-gray-300 rounded-lg text-xs font-mono'
                            }),
                            h('input', {
                                type: 'text',
                                value: submitVersion,
                                onChange: (e) => setSubmitVersion(e.target.value),
                                placeholder: '版本号，如 1.0.0',
                                className: 'min-h-[38px] px-3 py-1.5 border border-gray-300 rounded-lg text-xs font-mono'
                            }),
                            h('select', {
                                value: submitChannel,
                                onChange: (e) => setSubmitChannel(e.target.value),
                                className: 'min-h-[38px] px-3 py-1.5 border border-gray-300 rounded-lg text-xs bg-white'
                            },
                                h('option', { value: 'official_market' }, '官方插件市场 (official_market)'),
                                h('option', { value: 'school_market' }, '本校插件市场 (school_market)')
                            )
                        ),
                        h('textarea', {
                            rows: 3,
                            value: submitNote,
                            onChange: (e) => setSubmitNote(e.target.value),
                            placeholder: '填写推荐说明 / 教学适用场景 / 注意事项...',
                            className: 'w-full p-3 border border-gray-300 rounded-lg text-xs bg-white'
                        }),
                        h('div', { className: 'flex justify-end' },
                            h('button', {
                                type: 'button',
                                disabled: busy,
                                onClick: () => handleSubmitToMarket(),
                                className: 'min-h-[38px] px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-medium disabled:opacity-50'
                            }, '提交市场投稿审核')
                        ),

                        submissions.length > 0 && h('div', { className: 'border-t border-gray-100 pt-3 space-y-2' },
                            h('div', { className: 'text-xs font-bold text-gray-700' }, `我的投稿记录（${submissions.length}）`),
                            h('div', { className: 'max-h-40 overflow-y-auto space-y-1.5' },
                                submissions.map((sub) => h('div', { key: sub.id, className: 'p-2.5 rounded-lg bg-gray-50 border border-gray-200 text-xs flex flex-wrap items-center justify-between gap-2' },
                                    h('div', null,
                                        h('span', { className: 'font-mono font-semibold text-gray-800' }, `${sub.pluginId || sub.plugin_id} v${sub.version}`),
                                        h('span', { className: 'text-gray-500 ml-2' }, `→ ${sub.targetChannel || sub.target_channel}`)
                                    ),
                                    h('span', {
                                        className: `px-2 py-0.5 rounded text-[11px] font-medium ${
                                            sub.status === 'approved'
                                                ? 'bg-green-100 text-green-700'
                                                : sub.status === 'rejected'
                                                    ? 'bg-red-100 text-red-700'
                                                    : 'bg-amber-100 text-amber-800'
                                        }`
                                    }, sub.status === 'approved' ? '已批准签名发布' : sub.status === 'rejected' ? '已驳回' : '待审核')
                                ))
                            )
                        )
                    )
                ),

                // 3. 已装 L3 插件受控运行预览区（teacherTab + actions + config）
                h('div', { className: 'bg-white rounded-xl border border-gray-200 p-6 space-y-5' },
                    h('div', { className: 'flex flex-wrap items-center justify-between gap-3' },
                        h('div', null,
                            h('h3', { className: 'text-base font-bold text-gray-800' }, '已装 L3 自制插件受控运行预览与参数配置'),
                            h('p', { className: 'text-xs text-gray-500 mt-0.5' }, '采用预快照 + 50ms 隔离 vm + 意图校验提交运行；前端通过 ClassManagerPluginUiRuntime 安全沙盒渲染 teacherTab 插槽')
                        ),
                        h('button', {
                            type: 'button',
                            disabled: busy,
                            onClick: () => loadMarketAndRunnable(channel),
                            className: 'min-h-[36px] px-3 py-1 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-700 text-xs font-medium'
                        }, '刷新 L3 插件列表')
                    ),

                    runnableL3.length === 0
                        ? h('div', { className: 'py-8 text-center text-sm text-gray-400 border border-dashed border-gray-200 rounded-xl' },
                            '本班暂无可运行的已安装 L3 插件。可从上方官方/本校市场安装，或导入离线 .cmplugin.json 插件包。'
                        )
                        : h('div', { className: 'space-y-5' },
                            // 插件选择标签栏
                            h('div', { className: 'flex flex-wrap gap-2' },
                                runnableL3.map((pl) => h('button', {
                                    key: pl.pluginId,
                                    type: 'button',
                                    onClick: () => {
                                        setSelectedL3Id(pl.pluginId);
                                        setLastActionResult(null);
                                        void loadL3View(pl.pluginId);
                                    },
                                    className: `min-h-[38px] px-3.5 py-1.5 rounded-xl border text-xs font-medium flex items-center gap-2 ${
                                        selectedL3Id === pl.pluginId
                                            ? 'border-blue-600 bg-blue-50 text-blue-800'
                                            : 'border-gray-200 bg-white text-gray-700 hover:bg-gray-50'
                                    }`
                                },
                                    h('span', null, pl.name || pl.pluginId),
                                    h('span', { className: 'font-mono text-[11px] opacity-75' }, `v${pl.version || '1.0.0'}`)
                                ))
                            ),

                            activeL3PluginObj && h('div', { className: 'grid grid-cols-1 lg:grid-cols-3 gap-5' },
                                // 左侧：teacherTab 沙盒运行预览
                                h('div', { className: 'lg:col-span-2 p-4 rounded-xl border border-gray-200 bg-slate-50/50 space-y-4' },
                                    h('div', { className: 'flex flex-wrap items-center justify-between gap-2 border-b border-gray-200 pb-3' },
                                        h('div', null,
                                            h('div', { className: 'font-bold text-sm text-gray-800' },
                                                `${activeL3PluginObj.name || selectedL3Id} · 教师端插槽预览 (teacherTab)`
                                            ),
                                            h('div', { className: 'text-[11px] text-gray-500 font-mono mt-0.5' },
                                                `权限：${Array.isArray(activeL3Manifest.permissions) ? activeL3Manifest.permissions.join(', ') : '无'}`
                                            )
                                        ),
                                        h('div', { className: 'flex gap-2' },
                                            h('button', {
                                                type: 'button',
                                                onClick: () => setShowRawViewData((v) => !v),
                                                className: 'px-2.5 py-1 rounded bg-white border border-gray-300 text-gray-700 text-xs'
                                            }, showRawViewData ? '隐藏视图快照' : '查看视图快照 JSON'),
                                            h('button', {
                                                type: 'button',
                                                onClick: () => loadL3View(selectedL3Id),
                                                className: 'px-2.5 py-1 rounded bg-blue-600 text-white text-xs'
                                            }, '重新执行 getViewData')
                                        )
                                    ),

                                    h('div', { className: 'p-4 rounded-xl bg-white border border-gray-200 min-h-[140px]' },
                                        renderedTeacherSlot || h('div', { className: 'text-xs text-gray-400 text-center py-6' }, '该插件未定义 teacherTab 渲染内容，可切换查看视图快照 JSON')
                                    ),

                                    lastActionResult && h('div', { className: 'p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-xs space-y-1' },
                                        h('div', { className: 'font-semibold text-emerald-800' }, `最近动作回调：${lastActionResult.actionName}（${formatTime(lastActionResult.ts)}）`),
                                        h('pre', { className: 'text-[11px] font-mono text-emerald-950 overflow-x-auto max-h-32' }, JSON.stringify(lastActionResult.res, null, 2))
                                    ),

                                    showRawViewData && h('pre', { className: 'p-3 rounded-lg bg-white border border-gray-200 text-[11px] font-mono overflow-x-auto max-h-64' },
                                        JSON.stringify({ data: activeL3ViewData, config: activeL3Config, viewer: activeL3Viewer }, null, 2)
                                    )
                                ),

                                // 右侧：L1 参数配置 (PUT /api/teacher/plugins/:pluginId/config)
                                h('div', { className: 'p-4 rounded-xl border border-gray-200 bg-white space-y-3' },
                                    h('div', { className: 'flex items-center justify-between gap-2' },
                                        h('h4', { className: 'text-sm font-bold text-gray-800' }, '插件运行参数 (L1 Config)'),
                                        h('button', {
                                            type: 'button',
                                            onClick: () => {
                                                setL3RawConfigText(JSON.stringify(l3ConfigDraft, null, 2));
                                                setL3RawConfigMode((v) => !v);
                                            },
                                            className: 'text-[11px] text-blue-600 hover:underline'
                                        }, l3RawConfigMode ? '切回表单视图' : '编辑原始 JSON')
                                    ),

                                    l3RawConfigMode
                                        ? h('textarea', {
                                            rows: 8,
                                            value: l3RawConfigText,
                                            onChange: (e) => setL3RawConfigText(e.target.value),
                                            className: 'w-full p-2.5 border border-gray-300 rounded-lg text-xs font-mono'
                                        })
                                        : (activeL3Schema.length === 0
                                            ? h('div', { className: 'text-xs text-gray-400 py-3' }, '该插件未声明 configSchema 字段，可点击右上角“编辑原始 JSON”调整参数。')
                                            : h('div', { className: 'space-y-3' },
                                                activeL3Schema.map((field) => {
                                                    const val = l3ConfigDraft[field.key];
                                                    if (field.type === 'boolean') {
                                                        return h('label', { key: field.key, className: 'flex items-center gap-2 text-xs text-gray-700 cursor-pointer' },
                                                            h('input', {
                                                                type: 'checkbox',
                                                                checked: Boolean(val),
                                                                onChange: (e) => setL3ConfigDraft((prev) => ({ ...prev, [field.key]: e.target.checked }))
                                                            }),
                                                            h('span', null, field.label || field.key)
                                                        );
                                                    }
                                                    if (Array.isArray(field.options) && field.options.length > 0) {
                                                        return h('div', { key: field.key, className: 'space-y-1' },
                                                            h('label', { className: 'block text-xs font-medium text-gray-700' }, field.label || field.key),
                                                            h('select', {
                                                                value: val ?? '',
                                                                onChange: (e) => setL3ConfigDraft((prev) => ({ ...prev, [field.key]: e.target.value })),
                                                                className: 'w-full min-h-[36px] px-2.5 py-1 border border-gray-300 rounded-lg text-xs bg-white'
                                                            },
                                                                field.options.map((opt) => {
                                                                    const optVal = typeof opt === 'object' ? opt.value : opt;
                                                                    const optLabel = typeof opt === 'object' ? (opt.label || opt.value) : opt;
                                                                    return h('option', { key: String(optVal), value: String(optVal) }, String(optLabel));
                                                                })
                                                            )
                                                        );
                                                    }
                                                    if (field.type === 'number') {
                                                        return h('div', { key: field.key, className: 'space-y-1' },
                                                            h('label', { className: 'block text-xs font-medium text-gray-700' }, field.label || field.key),
                                                            h('input', {
                                                                type: 'number',
                                                                min: field.min,
                                                                max: field.max,
                                                                value: val ?? 0,
                                                                onChange: (e) => setL3ConfigDraft((prev) => ({ ...prev, [field.key]: Number(e.target.value) })),
                                                                className: 'w-full min-h-[36px] px-2.5 py-1 border border-gray-300 rounded-lg text-xs'
                                                            })
                                                        );
                                                    }
                                                    return h('div', { key: field.key, className: 'space-y-1' },
                                                        h('label', { className: 'block text-xs font-medium text-gray-700' }, field.label || field.key),
                                                        h('input', {
                                                            type: 'text',
                                                            value: val ?? '',
                                                            onChange: (e) => setL3ConfigDraft((prev) => ({ ...prev, [field.key]: e.target.value })),
                                                            className: 'w-full min-h-[36px] px-2.5 py-1 border border-gray-300 rounded-lg text-xs'
                                                        })
                                                    );
                                                })
                                            )
                                        ),

                                    h('button', {
                                        type: 'button',
                                        disabled: busy,
                                        onClick: handleSaveL3Config,
                                        className: 'w-full min-h-[38px] px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium disabled:opacity-50'
                                    }, '保存并应用参数配置')
                                )
                            )
                        )
                )
            );
        }

        // ==================== 子面板 2：个人模式一键建班向导 & 班级迁移包导出/导入 ====================
        function PersonalMigrationPanel({ testMode: tm, testSessionId: tsid }) {
            const activeTm = tm !== undefined ? tm : testMode;
            const activeTsid = tsid !== undefined ? tsid : testSessionId;

            const [busy, setBusy] = useState(false);
            const [deploymentMode, setDeploymentMode] = useState('personal');
            const [catalog, setCatalog] = useState([]);

            // 个人快速建班向导
            const [setupTitle, setSetupTitle] = useState('');
            const [setupGradeLabel, setSetupGradeLabel] = useState('');
            const [setupTerminalMode, setSetupTerminalMode] = useState('hybrid');
            const [selectedPlugins, setSelectedPlugins] = useState(() => (
                OFFICIAL_PLUGIN_TEMPLATES.filter((p) => p.defaultEnabled).map((p) => p.pluginId)
            ));
            const [studentsText, setStudentsText] = useState('');
            const [quickSetupResult, setQuickSetupResult] = useState(null);

            // 班级迁移包导出
            const [includeExams, setIncludeExams] = useState(false);
            const [exportSummary, setExportSummary] = useState(null);

            // 班级迁移包导入
            const [importText, setImportText] = useState('');
            const [targetCatalogCode, setTargetCatalogCode] = useState('');
            const [mergeMode, setMergeMode] = useState('create_or_replace');
            const [switchAfterImport, setSwitchAfterImport] = useState(true);
            const [importResult, setImportResult] = useState(null);

            const loadEnvironment = useCallback(async () => {
                try {
                    const settings = await apiRequest('/api/teacher/terminal-settings').catch(() => ({}));
                    const mode = settings.deploymentMode || 'personal';
                    setDeploymentMode(mode);
                    if (settings.title && !setupTitle) {
                        setSetupTitle(settings.title);
                    }
                    if (settings.gradeLabel && !setupGradeLabel) {
                        setSetupGradeLabel(settings.gradeLabel);
                    }
                    if (settings.terminalMode) {
                        setSetupTerminalMode(settings.terminalMode);
                    }
                    if (mode === 'school') {
                        const catRes = await apiRequest('/api/teacher/catalog').catch(() => ({ catalog: [] }));
                        setCatalog(Array.isArray(catRes.catalog) ? catRes.catalog : []);
                    } else {
                        setCatalog([]);
                    }
                } catch (_) {
                    // Ignore non-critical prefill errors
                }
            }, [apiRequest]);

            useEffect(() => {
                void loadEnvironment();
            }, [loadEnvironment, activeTm, activeTsid]);

            const parsedStudents = parseMultilineStudents(studentsText);

            const togglePluginTemplate = (pluginId) => {
                setSelectedPlugins((prev) => (
                    prev.includes(pluginId)
                        ? prev.filter((id) => id !== pluginId)
                        : [...prev, pluginId]
                ));
            };

            const handleQuickSetup = async () => {
                if (!setupTitle.trim()) {
                    showToast('error', '请填写班级名称');
                    return;
                }
                setBusy(true);
                try {
                    const res = await apiRequest('/api/teacher/personal/quick-setup', {
                        method: 'POST',
                        body: {
                            title: setupTitle.trim(),
                            gradeLabel: setupGradeLabel.trim(),
                            terminalMode: setupTerminalMode,
                            enabledPlugins: selectedPlugins,
                            initialStudents: parsedStudents
                        }
                    });
                    setQuickSetupResult(res);
                    if (res.classId && typeof window.__setActiveClassId__ === 'function') {
                        window.__setActiveClassId__(res.classId);
                    }
                    if (typeof refreshParentClassData === 'function') {
                        await refreshParentClassData();
                    }
                    showToast('success', '快速建班与插件模板初始化完成！');
                } catch (err) {
                    showToast('error', err.message || '个人快速建班失败');
                } finally {
                    setBusy(false);
                }
            };

            const handleExportBundle = async () => {
                setBusy(true);
                try {
                    const res = await requestDetailed(`/api/teacher/class/export-bundle?includeExams=${includeExams ? '1' : '0'}`);
                    if (!res.ok) {
                        throw new Error(res.data?.error || res.data?.message || `导出失败 (${res.status})`);
                    }
                    const bundle = res.data?.bundle || res.data;
                    const formatted = JSON.stringify(bundle, null, 2);
                    const clsTitle = bundle?.classMeta?.title || bundle?.classInfo?.title || bundle?.class?.title || 'class';
                    const safeName = String(clsTitle).replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]/g, '_');
                    downloadTextFile(`${safeName}-migration.cmclass.json`, formatted, 'application/json;charset=utf-8');

                    setExportSummary({
                        schema: bundle?.apiVersion || bundle?.schema || bundle?.format || 'cm-class-export/v1',
                        classTitle: clsTitle,
                        studentCount: Array.isArray(bundle?.students) ? bundle.students.length : (Array.isArray(bundle?.enrollments) ? bundle.enrollments.length : 0),
                        ledgerCount: Array.isArray(bundle?.ledger) ? bundle.ledger.length : (Array.isArray(bundle?.pointLedger) ? bundle.pointLedger.length : 0),
                        includeExams: Boolean(includeExams),
                        exportedAt: Date.now()
                    });
                    showToast('success', '已导出完整班级迁移包 (.cmclass.json)');
                } catch (err) {
                    showToast('error', err.message || '导出班级迁移包失败');
                } finally {
                    setBusy(false);
                }
            };

            const handleSwitchToImportedClass = async (classId) => {
                if (!classId) return;
                if (typeof window.__setActiveClassId__ === 'function') {
                    window.__setActiveClassId__(classId);
                }
                if (typeof refreshParentClassData === 'function') {
                    await refreshParentClassData();
                }
                showToast('success', `已切换当前操作班级至 ${classId}`);
            };

            const handleImportBundle = async () => {
                const raw = importText.trim();
                if (!raw) {
                    showToast('error', '请先上传或粘贴班级迁移包 JSON');
                    return;
                }
                let parsedBundle;
                try {
                    parsedBundle = JSON.parse(raw);
                } catch (err) {
                    showToast('error', `迁移包 JSON 解析失败：${err.message}`);
                    return;
                }
                setBusy(true);
                try {
                    const res = await apiRequest('/api/teacher/class/import-bundle', {
                        method: 'POST',
                        body: {
                            bundle: parsedBundle,
                            targetCatalogCode: targetCatalogCode.trim() || undefined,
                            mergeMode,
                            mode: mergeMode
                        }
                    });
                    setImportResult(res);
                    const importedClassId = res.classId || res.importedClassId || res.class?.id || '';
                    if (switchAfterImport && importedClassId) {
                        if (typeof window.__setActiveClassId__ === 'function') {
                            window.__setActiveClassId__(importedClassId);
                        }
                    }
                    if (typeof refreshParentClassData === 'function') {
                        await refreshParentClassData();
                    }
                    showToast('success', '班级迁移包无损导入完成！');
                } catch (err) {
                    showToast('error', err.message || '导入班级迁移包失败');
                } finally {
                    setBusy(false);
                }
            };

            const parsedBundlePreview = (() => {
                if (!importText.trim()) return null;
                try {
                    const obj = JSON.parse(importText);
                    if (!obj || typeof obj !== 'object') return null;
                    const bundle = obj.bundle || obj;
                    return {
                        schema: bundle.apiVersion || bundle.schema || bundle.format || 'unknown',
                        title: bundle.classMeta?.title || bundle.classInfo?.title || bundle.class?.title || '-',
                        gradeLabel: bundle.classMeta?.gradeLabel || bundle.classInfo?.gradeLabel || bundle.class?.gradeLabel || '-',
                        studentsCount: Array.isArray(bundle.students) ? bundle.students.length : (Array.isArray(bundle.enrollments) ? bundle.enrollments.length : 0),
                        ledgerCount: Array.isArray(bundle.ledger) ? bundle.ledger.length : (Array.isArray(bundle.pointLedger) ? bundle.pointLedger.length : 0),
                        hasExams: Boolean(bundle.examArchives || (bundle.exams && (Array.isArray(bundle.exams) ? bundle.exams.length > 0 : Object.keys(bundle.exams).length > 0)))
                    };
                } catch (_) {
                    return null;
                }
            })();

            return h('div', { className: 'space-y-6' },
                // 1. 个人模式快速建班与插件模板勾选向导
                h('div', { className: 'bg-white rounded-xl border border-gray-200 p-6 space-y-5' },
                    h('div', { className: 'flex flex-wrap items-center justify-between gap-2' },
                        h('div', null,
                            h('h3', { className: 'text-base font-bold text-gray-800' }, '个人模式快速建班与插件模板向导'),
                            h('p', { className: 'text-xs text-gray-500 mt-0.5' }, '一步配置班级信息、终端运行模式、官方插件启停模板与首批学生名单，下载即用')
                        ),
                        h('span', { className: 'px-2.5 py-1 rounded-lg bg-slate-100 text-slate-700 text-xs font-medium' },
                            deploymentMode === 'school' ? '当前部署：校园模式' : '当前部署：个人模式'
                        )
                    ),

                    h('div', { className: 'grid grid-cols-1 md:grid-cols-3 gap-4' },
                        h('div', { className: 'space-y-1' },
                            h('label', { className: 'block text-xs font-semibold text-gray-700' }, '班级名称（必填）'),
                            h('input', {
                                type: 'text',
                                value: setupTitle,
                                onChange: (e) => setSetupTitle(e.target.value),
                                placeholder: '如：七年级(1)班',
                                className: 'w-full min-h-[40px] px-3 py-1.5 border border-gray-300 rounded-lg text-sm bg-white'
                            })
                        ),
                        h('div', { className: 'space-y-1' },
                            h('label', { className: 'block text-xs font-semibold text-gray-700' }, '年级标签'),
                            h('input', {
                                type: 'text',
                                value: setupGradeLabel,
                                onChange: (e) => setSetupGradeLabel(e.target.value),
                                placeholder: '如：七年级 / 高一',
                                className: 'w-full min-h-[40px] px-3 py-1.5 border border-gray-300 rounded-lg text-sm bg-white'
                            })
                        ),
                        h('div', { className: 'space-y-1' },
                            h('label', { className: 'block text-xs font-semibold text-gray-700' }, '终端运行模式 (terminalMode)'),
                            h('select', {
                                value: setupTerminalMode,
                                onChange: (e) => setSetupTerminalMode(e.target.value),
                                className: 'w-full min-h-[40px] px-3 py-1.5 border border-gray-300 rounded-lg text-sm bg-white'
                            }, TERMINAL_MODE_OPTIONS.map((opt) => h('option', { key: opt.value, value: opt.value }, opt.label)))
                        )
                    ),

                    // 官方插件模板勾选区
                    h('div', { className: 'space-y-3' },
                        h('div', { className: 'flex flex-wrap items-center justify-between gap-2' },
                            h('span', { className: 'text-xs font-bold text-gray-700' }, `勾选启用的官方插件模板（已选 ${selectedPlugins.length} / ${OFFICIAL_PLUGIN_TEMPLATES.length}）`),
                            h('div', { className: 'flex gap-2 text-xs' },
                                h('button', {
                                    type: 'button',
                                    onClick: () => setSelectedPlugins(OFFICIAL_PLUGIN_TEMPLATES.map((p) => p.pluginId)),
                                    className: 'px-2.5 py-1 rounded bg-gray-100 hover:bg-gray-200 text-gray-700'
                                }, '全选'),
                                h('button', {
                                    type: 'button',
                                    onClick: () => setSelectedPlugins(OFFICIAL_PLUGIN_TEMPLATES.filter((p) => p.defaultEnabled).map((p) => p.pluginId)),
                                    className: 'px-2.5 py-1 rounded bg-blue-50 hover:bg-blue-100 text-blue-700'
                                }, '恢复默认推荐'),
                                h('button', {
                                    type: 'button',
                                    onClick: () => setSelectedPlugins([]),
                                    className: 'px-2.5 py-1 rounded bg-gray-100 hover:bg-gray-200 text-gray-600'
                                }, '清空')
                            )
                        ),
                        h('div', { className: 'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5' },
                            OFFICIAL_PLUGIN_TEMPLATES.map((tpl) => {
                                const checked = selectedPlugins.includes(tpl.pluginId);
                                return h('label', {
                                    key: tpl.pluginId,
                                    className: `p-3 rounded-xl border cursor-pointer flex items-start gap-2.5 text-xs ${
                                        checked ? 'border-blue-400 bg-blue-50/50' : 'border-gray-200 bg-white'
                                    }`
                                },
                                    h('input', {
                                        type: 'checkbox',
                                        checked,
                                        onChange: () => togglePluginTemplate(tpl.pluginId),
                                        className: 'mt-0.5'
                                    }),
                                    h('div', { className: 'space-y-0.5' },
                                        h('div', { className: 'font-semibold text-gray-800' }, tpl.label),
                                        h('div', { className: 'text-[11px] text-gray-500' }, tpl.desc)
                                    )
                                );
                            })
                        )
                    ),

                    // 首批学生名单（可选）
                    h('div', { className: 'space-y-2' },
                        h('div', { className: 'flex items-center justify-between' },
                            h('label', { className: 'text-xs font-bold text-gray-700' }, '首批学生名单（可选，每行一位，支持「姓名」或「姓名,学号」）'),
                            h('span', { className: 'text-xs text-blue-700 font-medium' }, `当前已识别 ${parsedStudents.length} 名学生`)
                        ),
                        h('textarea', {
                            rows: 4,
                            value: studentsText,
                            onChange: (e) => setStudentsText(e.target.value),
                            placeholder: '张三,20260101\n李四,20260102\n王五',
                            className: 'w-full p-3 border border-gray-300 rounded-xl text-xs font-mono bg-white'
                        })
                    ),

                    h('div', { className: 'flex justify-end' },
                        h('button', {
                            type: 'button',
                            disabled: busy,
                            onClick: handleQuickSetup,
                            className: 'min-h-[42px] px-5 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium disabled:opacity-50'
                        }, '一键完成建班与模板初始化')
                    ),

                    quickSetupResult && h('div', { className: 'p-4 rounded-xl bg-green-50 border border-green-200 text-xs text-green-900 space-y-1' },
                        h('div', { className: 'font-bold' }, '快速建班初始化已完成！'),
                        h('div', null,
                            `班级：${quickSetupResult.class?.title || setupTitle} (${quickSetupResult.classId || quickSetupResult.class?.id || '-'}) · 启用插件 ${Array.isArray(quickSetupResult.enabledPlugins) ? quickSetupResult.enabledPlugins.length : selectedPlugins.length} 个 · 新增学生 ${quickSetupResult.createdStudentsCount ?? quickSetupResult.addedStudentsCount ?? parsedStudents.length} 人`
                        )
                    )
                ),

                // 2. 个人→校园迁移：导出与导入双栏
                h('div', { className: 'grid grid-cols-1 lg:grid-cols-2 gap-6' },
                    // 导出迁移包
                    h('div', { className: 'bg-white rounded-xl border border-gray-200 p-6 space-y-4' },
                        h('div', null,
                            h('h3', { className: 'text-base font-bold text-gray-800' }, '班级数据完整导出（个人 → 校园迁移）'),
                            h('p', { className: 'text-xs text-gray-500 mt-0.5' }, '导出标准 cm-class-export/v1 迁移包，可在校园统一部署或新设备无损恢复全班数据')
                        ),
                        h('div', { className: 'p-3.5 rounded-xl bg-blue-50 border border-blue-100 text-xs text-blue-900 space-y-1' },
                            h('div', { className: 'font-semibold' }, '隐私与安全剥离承诺：'),
                            h('p', null, '导出包包含班级配置、学生双层身份与三轨积分、积分账本、考勤、班委与全部插件存储；绝不含教师密码哈希、设备令牌、Agent 令牌、学生 PIN 哈希及测试沙盒数据。')
                        ),
                        h('label', { className: 'flex items-center gap-2 text-xs text-gray-700 cursor-pointer' },
                            h('input', {
                                type: 'checkbox',
                                checked: includeExams,
                                onChange: (e) => setIncludeExams(e.target.checked)
                            }),
                            '同时导出考试成绩档案 (includeExams=1)'
                        ),
                        h('button', {
                            type: 'button',
                            disabled: busy,
                            onClick: handleExportBundle,
                            className: 'w-full min-h-[42px] px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-900 text-white text-sm font-medium disabled:opacity-50'
                        }, '导出 cm-class-export/v1 迁移包'),

                        exportSummary && h('div', { className: 'p-3 rounded-lg bg-gray-50 border border-gray-200 text-xs text-gray-700 space-y-1' },
                            h('div', { className: 'font-semibold' }, `最近导出：${exportSummary.classTitle} (${exportSummary.schema})`),
                            h('div', null, `学生 ${exportSummary.studentCount} 人 · 积分流水 ${exportSummary.ledgerCount} 条 · 含成绩：${exportSummary.includeExams ? '是' : '否'}`)
                        )
                    ),

                    // 导入迁移包
                    h('div', { className: 'bg-white rounded-xl border border-gray-200 p-6 space-y-4' },
                        h('div', { className: 'flex flex-wrap items-center justify-between gap-2' },
                            h('div', null,
                                h('h3', { className: 'text-base font-bold text-gray-800' }, '导入班级迁移包（支持校园绑定目录）'),
                                h('p', { className: 'text-xs text-gray-500 mt-0.5' }, '无损导入学生、三轨积分、流水账本与插件数据，按学号自动合并成长档案连续性')
                            ),
                            h('input', {
                                type: 'file',
                                accept: '.json,.cmclass.json',
                                onChange: async (e) => {
                                    const file = e.target.files?.[0];
                                    if (!file) return;
                                    try {
                                        setImportText(await file.text());
                                        setImportResult(null);
                                    } catch (err) {
                                        showToast('error', err.message || '读取迁移包失败');
                                    }
                                },
                                className: 'text-xs text-gray-600'
                            })
                        ),

                        h('textarea', {
                            rows: 5,
                            value: importText,
                            onChange: (e) => {
                                setImportText(e.target.value);
                                setImportResult(null);
                            },
                            placeholder: '在此粘贴 cm-class-export/v1 JSON 内容，或点击右上角选择 .cmclass.json 文件...',
                            className: 'w-full p-3 border border-gray-300 rounded-xl text-xs font-mono bg-white'
                        }),

                        parsedBundlePreview && h('div', { className: 'p-3 rounded-lg bg-indigo-50 border border-indigo-200 text-xs text-indigo-900' },
                            `已识别迁移包：${parsedBundlePreview.title} (${parsedBundlePreview.gradeLabel}) · 格式 ${parsedBundlePreview.schema} · 学生 ${parsedBundlePreview.studentsCount} 人 · 流水 ${parsedBundlePreview.ledgerCount} 条 · 含成绩：${parsedBundlePreview.hasExams ? '是' : '否'}`
                        ),

                        deploymentMode === 'school' && h('div', { className: 'space-y-2 p-3 rounded-xl bg-gray-50 border border-gray-200' },
                            h('label', { className: 'block text-xs font-semibold text-gray-700' }, '校园模式绑定全校班级目录编码 (targetCatalogCode，可选)'),
                            catalog.length > 0 && h('select', {
                                value: targetCatalogCode,
                                onChange: (e) => setTargetCatalogCode(e.target.value),
                                className: 'w-full min-h-[38px] px-3 py-1 border border-gray-300 rounded-lg text-xs bg-white'
                            },
                                h('option', { value: '' }, '-- 从全校班级目录选择或留空不绑定 --'),
                                catalog.map((c) => {
                                    const code = c.catalogCode || c.catalog_code;
                                    const label = c.displayName || c.display_name || `${c.gradeName || c.grade_name || ''} ${c.className || c.class_name || code}`;
                                    return h('option', { key: code, value: code }, `${label} (${code})`);
                                })
                            ),
                            h('input', {
                                type: 'text',
                                value: targetCatalogCode,
                                onChange: (e) => setTargetCatalogCode(e.target.value),
                                placeholder: '或直接输入目录编码，如 G7-C1',
                                className: 'w-full min-h-[38px] px-3 py-1 border border-gray-300 rounded-lg text-xs font-mono bg-white'
                            })
                        ),

                        h('div', { className: 'flex flex-wrap items-center justify-between gap-3' },
                            h('select', {
                                value: mergeMode,
                                onChange: (e) => setMergeMode(e.target.value),
                                className: 'min-h-[38px] px-3 py-1 border border-gray-300 rounded-lg text-xs bg-white'
                            },
                                h('option', { value: 'create_or_replace' }, '新建班级或覆写当前空班 (create_or_replace)'),
                                h('option', { value: 'create_new' }, '总是创建新班级 (create_new)')
                            ),
                            h('label', { className: 'flex items-center gap-1.5 text-xs text-gray-700 cursor-pointer' },
                                h('input', {
                                    type: 'checkbox',
                                    checked: switchAfterImport,
                                    onChange: (e) => setSwitchAfterImport(e.target.checked)
                                }),
                                '导入后立即切换到新班级'
                            )
                        ),

                        h('button', {
                            type: 'button',
                            disabled: busy,
                            onClick: handleImportBundle,
                            className: 'w-full min-h-[42px] px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium disabled:opacity-50'
                        }, '执行无损导入班级迁移包'),

                        importResult && h('div', { className: 'p-3.5 rounded-xl bg-green-50 border border-green-200 text-xs text-green-900 space-y-2' },
                            h('div', { className: 'font-bold' }, `导入成功：${importResult.title || importResult.class?.title || '新导入班级'}`),
                            h('div', null,
                                `班级 ID：${importResult.classId || importResult.importedClassId || importResult.class?.id || '-'}${importResult.catalogCode ? ` · 目录编码：${importResult.catalogCode}` : ''} · 学生 ${importResult.importedStudentsCount ?? importResult.studentCount ?? '-'} 人`
                            ),
                            (importResult.classId || importResult.importedClassId || importResult.class?.id) && h('button', {
                                type: 'button',
                                onClick: () => handleSwitchToImportedClass(importResult.classId || importResult.importedClassId || importResult.class?.id),
                                className: 'px-3 py-1.5 rounded-lg bg-green-700 hover:bg-green-800 text-white text-xs font-medium'
                            }, '切换到此新导入班级')
                        )
                    )
                )
            );
        }

        return function Stage4Panels({ subTab, testMode: tm, testSessionId: tsid }) {
            if (subTab === 'market') return h(MarketAndL3PreviewPanel, { testMode: tm, testSessionId: tsid });
            if (subTab === 'personal_migration') return h(PersonalMigrationPanel, { testMode: tm, testSessionId: tsid });
            return null;
        };
    };
})();
