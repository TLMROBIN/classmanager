(function() {
    window.createTerminalsView = function createTerminalsView(deps) {
        const {
            h,
            useState,
            useEffect,
            useCallback,
            Icon,
            requireAdminAuth,
            getAdminAuthHeaders,
            getTestRequestHeaders,
            handleTestSessionApiError,
            parseApiResponse
        } = deps || {};

        if (!h || !useState || !useEffect || !useCallback || !Icon) {
            throw new Error('Terminals module dependencies are missing');
        }

        const SUBTABS = [
            { id: 'settings', label: '三端模式与播控' },
            { id: 'devices', label: '一体机配对' },
            { id: 'roles', label: '班委与权限' },
            { id: 'ledger', label: '审批与纠错' },
            { id: 'students', label: '学生账号/PIN' },
            { id: 'messages', label: '留言与悄悄话' },
            { id: 'collab', label: '多师协作与升转班' },
            { id: 'taxonomy', label: '口径与综评映射' },
            { id: 'growth', label: '学生成长档案' },
            { id: 'school', label: '校级只读看板' },
            { id: 'custom_register', label: '自定义登记与规则' },
            { id: 'ai_studio', label: 'AI 定制与草稿' },
            { id: 'agent_tokens', label: 'Agent 令牌与审计' },
            { id: 'market', label: '插件市场' },
            { id: 'updates', label: '更新中心' },
            { id: 'qiwu', label: '班务插件 · qiwu7' },
            { id: 'personal_migration', label: '个人向导与迁移' }
        ];

        const SLIDE_LABELS = {
            honor: '荣誉与成长榜（正向激励）',
            attendance: '今日出勤',
            feed: '班级动态（受公开播报开关控制）',
            board: '公告与留言墙'
        };

        const DEFAULT_CATEGORIES = ['学业', '纪律', '卫生', '出勤', '班务', '兑奖', '待定'];
        const DEFAULT_SCENES = ['宿舍', '班级', '校级', '其他'];

        const formatTime = (ms) => {
            const num = Number(ms);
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

        const buildHeaders = (extraHeaders) => ({
            ...(typeof window.__getAuthHeaders__ === 'function' ? window.__getAuthHeaders__() : {}),
            ...(typeof window.__getActiveClassHeaders__ === 'function' ? window.__getActiveClassHeaders__() : {}),
            ...(typeof getTestRequestHeaders === 'function' ? getTestRequestHeaders() : {}),
            ...(extraHeaders || {})
        });

        const safeParseResponse = async (res) => {
            if (typeof parseApiResponse === 'function') {
                return parseApiResponse(res);
            }
            const text = await res.text();
            if (!text) return { data: null, text: '' };
            try {
                return { data: JSON.parse(text), text };
            } catch (_) {
                return { data: null, text };
            }
        };

        const createEmptyRoleDraft = (categories, scenes) => ({
            id: '',
            name: '',
            ledgerMode: 'approval_required',
            canRecordAttendance: false,
            allowedCategories: categories.slice(),
            allowedScenes: scenes.slice(),
            minDelta: -5,
            maxDelta: 5,
            dailyLimit: 20
        });

        return function TerminalsView({ onRefreshClassData, testMode, testSessionId, pluginWorkflowOnly = false }) {
            const [subTab, setSubTab] = useState(pluginWorkflowOnly ? 'market' : 'settings');
            const [qiwuKey, setQiwuKey] = useState('week');
            const visibleTabs = pluginWorkflowOnly
                ? SUBTABS.filter(({ id }) => ['market', 'updates', 'qiwu', 'custom_register', 'personal_migration'].includes(id))
                : SUBTABS;
            const [notice, setNotice] = useState(null);
            const [loading, setLoading] = useState(false);

            const [terminalSettings, setTerminalSettings] = useState(null);
            const [catalog, setCatalog] = useState([]);
            const [selectedCatalogCode, setSelectedCatalogCode] = useState('');
            const [claimPassword, setClaimPassword] = useState('');
            const [claimNote, setClaimNote] = useState('');
            const [claimRequest, setClaimRequest] = useState(null);
            const [devices, setDevices] = useState([]);
            const [deviceNameInput, setDeviceNameInput] = useState('教室前屏一体机');
            const [latestPairing, setLatestPairing] = useState(null);

            const [roles, setRoles] = useState([]);
            const [standardCategories, setStandardCategories] = useState(DEFAULT_CATEGORIES);
            const [standardScenes, setStandardScenes] = useState(DEFAULT_SCENES);
            const [roleDraft, setRoleDraft] = useState(() => createEmptyRoleDraft(DEFAULT_CATEGORIES, DEFAULT_SCENES));
            const [editingRoleId, setEditingRoleId] = useState('');
            const [memberModalRole, setMemberModalRole] = useState(null);
            const [memberDraftIds, setMemberDraftIds] = useState([]);

            const [pendingLedger, setPendingLedger] = useState([]);
            const [selectedPendingIds, setSelectedPendingIds] = useState([]);
            const [rejectReason, setRejectReason] = useState('');
            const [officerLogs, setOfficerLogs] = useState([]);
            const [logOperatorFilter, setLogOperatorFilter] = useState('all');

            const [studentsPins, setStudentsPins] = useState([]);
            const [pinInputs, setPinInputs] = useState({});
            const [pinMustChangeMap, setPinMustChangeMap] = useState({});
            const [batchOnlyUnset, setBatchOnlyUnset] = useState(true);
            const [batchCredentials, setBatchCredentials] = useState([]);
            const [pendingEnrollments, setPendingEnrollments] = useState([]);

            const [publicMessages, setPublicMessages] = useState([]);
            const [whispers, setWhispers] = useState([]);
            const [whisperReplyInputs, setWhisperReplyInputs] = useState({});

            const showToast = useCallback((type, text) => {
                setNotice({ type, text, ts: Date.now() });
            }, []);

            const apiRequest = useCallback(async (url, options = {}) => {
                const headers = buildHeaders(options.headers);
                if (options.body !== undefined && !headers['Content-Type']) {
                    headers['Content-Type'] = 'application/json';
                }
                const res = await fetch(url, {
                    method: options.method || 'GET',
                    headers,
                    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
                    cache: 'no-store'
                });
                const { data, text } = await safeParseResponse(res);
                if (typeof window.__handleAuthError__ === 'function' && window.__handleAuthError__(res)) {
                    throw new Error('登录已失效，请重新登录');
                }
                if (typeof handleTestSessionApiError === 'function' && handleTestSessionApiError(res, data)) {
                    throw new Error(data?.error || '测试模式会话已失效');
                }
                if (!res.ok) {
                    throw new Error(data?.error || data?.message || text || `请求失败 (${res.status})`);
                }
                return data || {};
            }, []);

            const [updateCount,setUpdateCount] = useState(0);
            useEffect(() => {
                if (subTab === 'updates') return;
                let live = true;
                const check = () => apiRequest('/api/teacher/market/updates?count=1')
                    .then(r => { if (live) setUpdateCount(r.count); }).catch(() => {});
                check();
                const interval = setInterval(check, 120000);
                return () => { live = false; clearInterval(interval); };
            }, [apiRequest,testSessionId,subTab]);

            const refreshParentClassData = useCallback(async () => {
                if (typeof onRefreshClassData === 'function') {
                    try {
                        await onRefreshClassData();
                    } catch (err) {
                        console.warn('刷新主数据状态失败:', err);
                    }
                }
            }, [onRefreshClassData]);

            const loadSettingsAndCatalog = useCallback(async () => {
                const settings = await apiRequest('/api/teacher/terminal-settings');
                setTerminalSettings(settings);
                const cats = Array.isArray(settings.standardCategories) && settings.standardCategories.length > 0
                    ? settings.standardCategories
                    : DEFAULT_CATEGORIES;
                const scns = Array.isArray(settings.standardScenes) && settings.standardScenes.length > 0
                    ? settings.standardScenes
                    : DEFAULT_SCENES;
                setStandardCategories(cats);
                setStandardScenes(scns);
                if (settings.catalogCode) {
                    setSelectedCatalogCode(settings.catalogCode);
                }
                if (settings.deploymentMode === 'school') {
                    const catRes = await apiRequest('/api/teacher/catalog');
                    setCatalog(Array.isArray(catRes.catalog) ? catRes.catalog : []);
                    try {
                        const reqRes = await apiRequest('/api/teacher/class/claim-request');
                        setClaimRequest(reqRes.request || null);
                    } catch (_) {
                        setClaimRequest(null);
                    }
                } else {
                    setCatalog([]);
                    setClaimRequest(null);
                }
            }, [apiRequest]);

            const loadDevices = useCallback(async () => {
                const res = await apiRequest('/api/teacher/kiosk/devices');
                setDevices(Array.isArray(res.devices) ? res.devices : []);
            }, [apiRequest]);

            const loadRolesAndStudents = useCallback(async () => {
                const [rolesRes, pinsRes] = await Promise.all([
                    apiRequest('/api/teacher/roles'),
                    apiRequest('/api/teacher/students/pins')
                ]);
                const cats = Array.isArray(rolesRes.standardCategories) && rolesRes.standardCategories.length > 0
                    ? rolesRes.standardCategories
                    : DEFAULT_CATEGORIES;
                const scns = Array.isArray(rolesRes.standardScenes) && rolesRes.standardScenes.length > 0
                    ? rolesRes.standardScenes
                    : DEFAULT_SCENES;
                setStandardCategories(cats);
                setStandardScenes(scns);
                setRoles(Array.isArray(rolesRes.roles) ? rolesRes.roles : []);
                setStudentsPins(Array.isArray(pinsRes.students) ? pinsRes.students : []);
            }, [apiRequest]);

            const loadLedger = useCallback(async () => {
                const [pendingRes, recentRes] = await Promise.all([
                    apiRequest('/api/teacher/ledger/pending'),
                    apiRequest('/api/teacher/ledger/officer-recent?limit=120')
                ]);
                setPendingLedger(Array.isArray(pendingRes.entries) ? pendingRes.entries : []);
                setSelectedPendingIds([]);
                setOfficerLogs(Array.isArray(recentRes.entries) ? recentRes.entries : []);
            }, [apiRequest]);

            const loadStudentsSection = useCallback(async () => {
                const [pinsRes, pendingRes] = await Promise.all([
                    apiRequest('/api/teacher/students/pins'),
                    apiRequest('/api/teacher/enrollments/pending')
                ]);
                setStudentsPins(Array.isArray(pinsRes.students) ? pinsRes.students : []);
                setPendingEnrollments(Array.isArray(pendingRes.pending) ? pendingRes.pending : []);
            }, [apiRequest]);

            const loadMessagesSection = useCallback(async () => {
                const [msgRes, whisperRes] = await Promise.all([
                    apiRequest('/api/teacher/messages'),
                    apiRequest('/api/teacher/whispers')
                ]);
                setPublicMessages(Array.isArray(msgRes.messages) ? msgRes.messages : []);
                setWhispers(Array.isArray(whisperRes.whispers) ? whisperRes.whispers : []);
            }, [apiRequest]);

            const loadActiveSubTab = useCallback(async (tabId) => {
                setLoading(true);
                try {
                    if (tabId === 'settings') await loadSettingsAndCatalog();
                    else if (tabId === 'devices') await loadDevices();
                    else if (tabId === 'roles') await loadRolesAndStudents();
                    else if (tabId === 'ledger') await loadLedger();
                    else if (tabId === 'students') await loadStudentsSection();
                    else if (tabId === 'messages') await loadMessagesSection();
                } catch (err) {
                    showToast('error', err.message || '加载失败');
                } finally {
                    setLoading(false);
                }
            }, [loadSettingsAndCatalog, loadDevices, loadRolesAndStudents, loadLedger, loadStudentsSection, loadMessagesSection, showToast]);

            useEffect(() => {
                void loadActiveSubTab(subTab);
            }, [subTab, testMode, testSessionId]);

            const handleSaveTerminalSettings = async () => {
                if (!terminalSettings) return;
                setLoading(true);
                try {
                    const updated = await apiRequest('/api/teacher/terminal-settings', {
                        method: 'PUT',
                        body: {
                            terminalMode: terminalSettings.terminalMode,
                            publicPenaltyFeed: terminalSettings.publicPenaltyFeed,
                            allowKioskCheckin: terminalSettings.allowKioskCheckin,
                            allowKioskSelfService: terminalSettings.allowKioskSelfService,
                            requireMessageApproval: terminalSettings.requireMessageApproval,
                            tabletSessionMode: terminalSettings.tabletSessionMode,
                            gradeLabel: terminalSettings.gradeLabel,
                            kioskPlaylist: terminalSettings.kioskPlaylist
                        }
                    });
                    setTerminalSettings(prev => ({ ...(prev || {}), ...updated }));
                    await refreshParentClassData();
                    showToast('success', '三端配置已保存并实时同步至终端。');
                } catch (err) {
                    showToast('error', err.message || '保存失败');
                } finally {
                    setLoading(false);
                }
            };

            const handleMovePlaylistItem = (index, delta) => {
                if (!terminalSettings || !Array.isArray(terminalSettings.kioskPlaylist)) return;
                const next = terminalSettings.kioskPlaylist.slice();
                const targetIndex = index + delta;
                if (targetIndex < 0 || targetIndex >= next.length) return;
                const temp = next[index];
                next[index] = next[targetIndex];
                next[targetIndex] = temp;
                setTerminalSettings({ ...terminalSettings, kioskPlaylist: next });
            };

            const handleClaimCatalog = async () => {
                if (!selectedCatalogCode) {
                    showToast('error', '请先选择要认领的班级目录');
                    return;
                }
                if (!claimPassword) {
                    showToast('error', '请输入当前账号的登录密码以验证身份');
                    return;
                }
                setLoading(true);
                try {
                    const res = await apiRequest('/api/teacher/class/claim', {
                        method: 'POST',
                        body: { catalogCode: selectedCatalogCode, password: claimPassword, note: claimNote }
                    });
                    setClaimPassword('');
                    await loadSettingsAndCatalog();
                    if (res.status === 'pending_approval') {
                        showToast('success', `认领申请已提交，等待管理员审核：${res.displayName || selectedCatalogCode}`);
                    } else {
                        await refreshParentClassData();
                        showToast('success', `已认领并绑定班级：${res.title || selectedCatalogCode}`);
                    }
                } catch (err) {
                    showToast('error', err.message || '认领失败');
                } finally {
                    setLoading(false);
                }
            };

            const handleCancelClaimRequest = async () => {
                setLoading(true);
                try {
                    await apiRequest('/api/teacher/class/claim-request', { method: 'DELETE' });
                    await loadSettingsAndCatalog();
                    showToast('success', '已撤销认领申请');
                } catch (err) {
                    showToast('error', err.message || '撤销失败');
                } finally {
                    setLoading(false);
                }
            };

            const handleGeneratePairingCode = async () => {
                setLoading(true);
                try {
                    const res = await apiRequest('/api/teacher/kiosk/pairing-code', {
                        method: 'POST',
                        body: { deviceName: deviceNameInput }
                    });
                    setLatestPairing(res);
                    await loadDevices();
                    showToast('success', `配对码 ${res.code} 已生成，10 分钟内单次有效。`);
                } catch (err) {
                    showToast('error', err.message || '生成配对码失败');
                } finally {
                    setLoading(false);
                }
            };

            const handleRevokeDevice = async (device) => {
                if (!window.confirm(`确认吊销设备「${device.deviceName}」吗？吊销后该一体机将被强制断开。`)) return;
                setLoading(true);
                try {
                    await apiRequest(`/api/teacher/kiosk/devices/${encodeURIComponent(device.id)}`, {
                        method: 'DELETE'
                    });
                    await loadDevices();
                    showToast('success', `已吊销设备：${device.deviceName}`);
                } catch (err) {
                    showToast('error', err.message || '吊销设备失败');
                } finally {
                    setLoading(false);
                }
            };

            const handleStartEditRole = (role) => {
                const caps = role.capabilities || {};
                setEditingRoleId(role.id);
                setRoleDraft({
                    id: role.id,
                    name: role.name || '',
                    ledgerMode: role.approvalRequired ? 'approval_required' : 'instant',
                    canRecordAttendance: Boolean(caps.canRecordAttendance),
                    allowedCategories: Array.isArray(caps.allowedCategories) ? caps.allowedCategories.slice() : standardCategories.slice(),
                    allowedScenes: Array.isArray(caps.allowedScenes) ? caps.allowedScenes.slice() : standardScenes.slice(),
                    minDelta: Number(caps.minDelta ?? -5),
                    maxDelta: Number(caps.maxDelta ?? 5),
                    dailyLimit: Number(caps.dailyLimit ?? 20)
                });
            };

            const handleResetRoleDraft = () => {
                setEditingRoleId('');
                setRoleDraft(createEmptyRoleDraft(standardCategories, standardScenes));
            };

            const handleSaveRole = async () => {
                if (!roleDraft.name.trim()) {
                    showToast('error', '请填写职务名称');
                    return;
                }
                setLoading(true);
                try {
                    const url = editingRoleId
                        ? `/api/teacher/roles/${encodeURIComponent(editingRoleId)}`
                        : '/api/teacher/roles';
                    await apiRequest(url, {
                        method: editingRoleId ? 'PUT' : 'POST',
                        body: {
                            name: roleDraft.name.trim(),
                            approvalRequired: roleDraft.ledgerMode === 'approval_required',
                            capabilities: {
                                canAdjustPoints: true,
                                canRecordAttendance: Boolean(roleDraft.canRecordAttendance),
                                allowedCategories: roleDraft.allowedCategories,
                                allowedScenes: roleDraft.allowedScenes,
                                minDelta: Number(roleDraft.minDelta),
                                maxDelta: Number(roleDraft.maxDelta),
                                dailyLimit: Number(roleDraft.dailyLimit)
                            }
                        }
                    });
                    handleResetRoleDraft();
                    await loadRolesAndStudents();
                    showToast('success', editingRoleId ? '班委职务已更新' : '新班委职务已创建');
                } catch (err) {
                    showToast('error', err.message || '保存职务失败');
                } finally {
                    setLoading(false);
                }
            };

            const handleDeleteRole = async (role) => {
                if (!window.confirm(`确认删除职务「${role.name}」及成员关联吗？`)) return;
                setLoading(true);
                try {
                    await apiRequest(`/api/teacher/roles/${encodeURIComponent(role.id)}`, {
                        method: 'DELETE'
                    });
                    if (editingRoleId === role.id) handleResetRoleDraft();
                    await loadRolesAndStudents();
                    showToast('success', `已删除职务：${role.name}`);
                } catch (err) {
                    showToast('error', err.message || '删除职务失败');
                } finally {
                    setLoading(false);
                }
            };

            const handleOpenRoleMembers = (role) => {
                setMemberModalRole(role);
                setMemberDraftIds(Array.isArray(role.memberEnrollmentIds) ? role.memberEnrollmentIds.slice() : []);
            };

            const handleSaveRoleMembers = async () => {
                if (!memberModalRole) return;
                setLoading(true);
                try {
                    await apiRequest(`/api/teacher/roles/${encodeURIComponent(memberModalRole.id)}/members`, {
                        method: 'PUT',
                        body: { enrollmentIds: memberDraftIds }
                    });
                    setMemberModalRole(null);
                    await loadRolesAndStudents();
                    showToast('success', '班委成员分配已保存');
                } catch (err) {
                    showToast('error', err.message || '保存成员失败');
                } finally {
                    setLoading(false);
                }
            };

            const handleApproveLedger = async (ids) => {
                if (!ids || ids.length === 0) return;
                setLoading(true);
                try {
                    const res = await apiRequest('/api/teacher/ledger/approve', {
                        method: 'POST',
                        body: { ledgerIds: ids }
                    });
                    await loadLedger();
                    await refreshParentClassData();
                    showToast('success', `已确认入账 ${Array.isArray(res.approved) ? res.approved.length : ids.length} 条记录。`);
                } catch (err) {
                    showToast('error', err.message || '审批通过失败');
                } finally {
                    setLoading(false);
                }
            };

            const handleRejectLedger = async (ids) => {
                if (!ids || ids.length === 0) return;
                setLoading(true);
                try {
                    const res = await apiRequest('/api/teacher/ledger/reject', {
                        method: 'POST',
                        body: { ledgerIds: ids, reason: rejectReason.trim() }
                    });
                    setRejectReason('');
                    await loadLedger();
                    showToast('success', `已驳回 ${Array.isArray(res.rejectedIds) ? res.rejectedIds.length : ids.length} 条记录。`);
                } catch (err) {
                    showToast('error', err.message || '驳回失败');
                } finally {
                    setLoading(false);
                }
            };

            const handleRevertLedger = async (payload) => {
                const label = payload.batchId ? '该整批操作' : '该条加扣分记录';
                if (!window.confirm(`确认撤回${label}吗？将自动回滚学生三轨积分并生成冲正流水。`)) return;
                setLoading(true);
                try {
                    const res = await apiRequest('/api/teacher/ledger/revert', {
                        method: 'POST',
                        body: payload
                    });
                    await loadLedger();
                    await refreshParentClassData();
                    showToast('success', `已撤回并冲正 ${Array.isArray(res.reverted) ? res.reverted.length : 1} 条流水。`);
                } catch (err) {
                    showToast('error', err.message || '撤回失败');
                } finally {
                    setLoading(false);
                }
            };

            const handleSetStudentPin = async (student) => {
                const pin = String(pinInputs[student.enrollmentId] || '').trim();
                if (!/^\d{4,6}$/.test(pin)) {
                    showToast('error', 'PIN 必须为 4~6 位纯数字');
                    return;
                }
                const mustChangePin = pinMustChangeMap[student.enrollmentId] !== false;
                setLoading(true);
                try {
                    await apiRequest(`/api/teacher/students/${encodeURIComponent(student.enrollmentId)}/pin`, {
                        method: 'POST',
                        body: { pin, mustChangePin }
                    });
                    setPinInputs(prev => ({ ...prev, [student.enrollmentId]: '' }));
                    await loadStudentsSection();
                    showToast('success', `已为 ${student.name} 设置新 PIN${mustChangePin ? '（首次登录需修改）' : ''}`);
                } catch (err) {
                    showToast('error', err.message || '设置 PIN 失败');
                } finally {
                    setLoading(false);
                }
            };

            const handleBatchInitPins = async () => {
                setLoading(true);
                try {
                    const res = await apiRequest('/api/teacher/students/pins/batch', {
                        method: 'POST',
                        body: {
                            mode: 'random',
                            onlyUnset: batchOnlyUnset
                        }
                    });
                    setBatchCredentials(Array.isArray(res.credentials) ? res.credentials : []);
                    await loadStudentsSection();
                    showToast('success', `已逐人随机生成 ${Number(res.updatedCount) || 0} 名学生的独立初始 PIN。`);
                } catch (err) {
                    showToast('error', err.message || '批量初始化失败');
                } finally {
                    setLoading(false);
                }
            };

            const handleGenerateRandomStudentPin = async (student) => {
                setLoading(true);
                try {
                    const res = await apiRequest(`/api/teacher/students/${encodeURIComponent(student.enrollmentId)}/pin`, {
                        method: 'POST',
                        body: { random: true, mustChangePin: true }
                    });
                    if (res.pin) {
                        setBatchCredentials(prev => {
                            const others = prev.filter(item => item.enrollmentId !== student.enrollmentId);
                            return [{ enrollmentId: student.enrollmentId, name: student.name, pin: res.pin }, ...others];
                        });
                    }
                    await loadStudentsSection();
                    showToast('success', `已为 ${student.name} 生成独立随机激活 PIN${res.pin ? `：${res.pin}` : ''}（首次登录需修改）`);
                } catch (err) {
                    showToast('error', err.message || '生成随机 PIN 失败');
                } finally {
                    setLoading(false);
                }
            };

            const handleCopyBatchCredentials = async () => {
                if (batchCredentials.length === 0) return;
                const text = batchCredentials.map(item => `${item.name}\t${item.pin}`).join('\n');
                try {
                    await navigator.clipboard.writeText(text);
                    showToast('success', '初始 PIN 名单已复制到剪贴板');
                } catch (_) {
                    showToast('error', '无法写入剪贴板，请直接查看下方列表');
                }
            };

            const handleEnrollmentDecision = async (enrollment, decision) => {
                setLoading(true);
                try {
                    await apiRequest(`/api/teacher/enrollments/${encodeURIComponent(enrollment.enrollmentId)}/${decision}`, {
                        method: 'POST',
                        body: {}
                    });
                    await loadStudentsSection();
                    await refreshParentClassData();
                    showToast('success', decision === 'approve' ? `已同意 ${enrollment.name} 入班` : `已拒绝 ${enrollment.name} 的申请`);
                } catch (err) {
                    showToast('error', err.message || '审批失败');
                } finally {
                    setLoading(false);
                }
            };

            const handleModerateMessage = async (msg, action) => {
                setLoading(true);
                try {
                    await apiRequest(`/api/teacher/messages/${encodeURIComponent(msg.id)}/moderate`, {
                        method: 'POST',
                        body: { action }
                    });
                    await loadMessagesSection();
                    await refreshParentClassData();
                    showToast('success', action === 'approve' ? '留言已通过并上墙' : action === 'reject' ? '已拒绝该留言' : '已删除留言');
                } catch (err) {
                    showToast('error', err.message || '审核失败');
                } finally {
                    setLoading(false);
                }
            };

            const handleReplyWhisper = async (whisper) => {
                const reply = String(whisperReplyInputs[whisper.id] || '').trim();
                if (!reply) {
                    showToast('error', '请输入回复内容');
                    return;
                }
                setLoading(true);
                try {
                    await apiRequest(`/api/teacher/whispers/${encodeURIComponent(whisper.id)}/reply`, {
                        method: 'POST',
                        body: { reply }
                    });
                    setWhisperReplyInputs(prev => ({ ...prev, [whisper.id]: '' }));
                    await loadMessagesSection();
                    showToast('success', `已回复 ${whisper.studentName} 的悄悄话`);
                } catch (err) {
                    showToast('error', err.message || '回复失败');
                } finally {
                    setLoading(false);
                }
            };

            const handleCopyText = async (val, label) => {
                try {
                    await navigator.clipboard.writeText(val);
                    showToast('success', `${label}已复制`);
                } catch (_) {
                    showToast('error', '复制失败，请手动选中复制');
                }
            };

            const activeTestQuery = testMode && testSessionId
                ? `testSession=${encodeURIComponent(testSessionId)}`
                : '';
            const toUrl = (p) => (typeof window.__cmUrl__ === 'function' ? window.__cmUrl__(p) : p);
            const studentHref = (() => {
                const params = [];
                if (terminalSettings?.classId) params.push(`classId=${encodeURIComponent(terminalSettings.classId)}`);
                if (activeTestQuery) params.push(activeTestQuery);
                return toUrl(params.length > 0 ? `/student?${params.join('&')}` : '/student');
            })();
            const kioskHref = toUrl(activeTestQuery ? `/kiosk?${activeTestQuery}` : '/kiosk');
            const studentUrl = `${window.location.origin}${studentHref}`;
            const kioskUrl = `${window.location.origin}${kioskHref}`;

            const operatorOptions = Array.from(new Set(officerLogs.map(item => item.operatorLabel).filter(Boolean)));
            const filteredOfficerLogs = logOperatorFilter === 'all'
                ? officerLogs
                : officerLogs.filter(item => item.operatorLabel === logOperatorFilter);

            const batchCounts = {};
            const blockedBatchIds = new Set();
            filteredOfficerLogs.forEach(item => {
                if (!item.batchId) return;
                const isReverted = Boolean(item.revertedById) || item.status === 'reverted';
                if (!isReverted && item.status === 'applied') {
                    batchCounts[item.batchId] = (batchCounts[item.batchId] || 0) + 1;
                } else {
                    blockedBatchIds.add(item.batchId);
                }
            });
            blockedBatchIds.forEach((bid) => {
                delete batchCounts[bid];
            });

            const Stage2Panels = React.useMemo(() => {
                if (typeof window.createStage2TeacherPanels !== 'function') return null;
                return window.createStage2TeacherPanels({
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
                });
            }, [apiRequest, showToast, refreshParentClassData]);

            const Stage3Panels = React.useMemo(() => {
                if (typeof window.createStage3TeacherPanels !== 'function') return null;
                return window.createStage3TeacherPanels({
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
                });
            }, [apiRequest, showToast, refreshParentClassData, testMode, testSessionId]);

            const Stage4Panels = React.useMemo(() => {
                if (typeof window.createStage4TeacherPanels !== 'function') return null;
                return window.createStage4TeacherPanels({
                    openUpdates: () => setSubTab('updates'),
                    openQiwu: key => { setQiwuKey(key); setSubTab('qiwu'); },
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
                });
            }, [apiRequest, showToast, refreshParentClassData, testMode, testSessionId]);

            return h("div", { className: "space-y-6" },
                // 顶部概览与子标签导航
                h("div", { className: "bg-white rounded-xl border border-gray-200 p-5 shadow-sm" },
                    h("div", { className: "flex flex-col md:flex-row md:items-center md:justify-between gap-4" },
                        h("div", null,
                            h("div", { className: "flex items-center gap-2" },
                                h(Icon, { name: "monitor", size: 22, className: "text-blue-600" }),
                                h("h2", { className: "text-xl font-bold text-gray-800" }, "三端协同控制台")
                            ),
                            h("p", { className: "text-sm text-gray-500 mt-1" },
                                "统一管理教室一体机（/kiosk）、学生平板端（/student）、班委授权与审批纠错。"
                            )
                        ),
                        h("div", { className: "flex flex-wrap items-center gap-2" },
                            h("a", {
                                href: kioskHref,
                                target: "_blank",
                                rel: "noopener noreferrer",
                                className: "inline-flex items-center gap-1.5 min-h-[44px] px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium transition"
                            }, "打开教室一体机"),
                            h("a", {
                                href: studentHref,
                                target: "_blank",
                                rel: "noopener noreferrer",
                                className: "inline-flex items-center gap-1.5 min-h-[44px] px-4 py-2 rounded-lg border border-gray-300 bg-white hover:bg-gray-50 text-gray-700 text-sm font-medium transition"
                            }, "打开学生端")
                        )
                    ),
                    h("div", { className: "flex flex-wrap gap-2 mt-4 pt-4 border-t border-gray-100" },
                        visibleTabs.map(tab =>
                            h("button", {
                                key: tab.id,
                                type: "button",
                                onClick: () => setSubTab(tab.id),
                                className: `min-h-[44px] px-4 py-2 rounded-lg text-sm font-medium transition ${
                                    subTab === tab.id
                                        ? 'bg-blue-600 text-white'
                                        : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                                }`
                            }, tab.label, tab.id === 'updates' && updateCount > 0 ? ' · ' + updateCount : '')
                        ),
                        h("button", {
                            type: "button",
                            onClick: () => loadActiveSubTab(subTab),
                            disabled: loading,
                            className: "ml-auto min-h-[44px] px-3 py-2 rounded-lg border border-gray-200 bg-white hover:bg-gray-50 text-gray-600 text-sm inline-flex items-center gap-1.5"
                        }, h(Icon, { name: "refresh", size: 15 }), loading ? "同步中..." : "刷新")
                    )
                ),

                notice && h("div", {
                    className: `rounded-xl px-4 py-3 text-sm border flex items-center justify-between ${
                        notice.type === 'error'
                            ? 'bg-red-50 border-red-200 text-red-700'
                            : 'bg-green-50 border-green-200 text-green-700'
                    }`
                },
                    h("span", null, notice.text),
                    h("button", {
                        type: "button",
                        onClick: () => setNotice(null),
                        className: "text-xs underline ml-4"
                    }, "关闭")
                ),

                // 1. 三端模式与播控
                subTab === 'settings' && terminalSettings && h("div", { className: "space-y-6" },
                    h("div", { className: "bg-white rounded-xl border border-gray-200 p-6 space-y-5" },
                        h("div", null,
                            h("h3", { className: "text-base font-bold text-gray-800" }, "终端模式选择（terminal_mode）"),
                            h("p", { className: "text-xs text-gray-500 mt-1" }, "根据班级硬件配置，一键切换班委登记与学生查看的主要载体。")
                        ),
                        h("div", { className: "grid grid-cols-1 md:grid-cols-3 gap-4" },
                            [
                                { id: 'kiosk_only', title: '仅一体机模式', desc: '无学生平板时使用，打卡与班委登分全部在讲台一体机完成。' },
                                { id: 'tablet_first', title: '平板优先模式', desc: '一体机只做公共大屏播报与可选考勤，班委与个人查询走学生平板。' },
                                { id: 'hybrid', title: '双端混合模式（推荐）', desc: '一体机支持大屏轮播+快速登记，平板支持查分、藏宝阁与班级互动。' }
                            ].map(mode =>
                                h("button", {
                                    key: mode.id,
                                    type: "button",
                                    onClick: () => setTerminalSettings({ ...terminalSettings, terminalMode: mode.id }),
                                    className: `text-left p-4 rounded-xl border-2 transition min-h-[96px] ${
                                        terminalSettings.terminalMode === mode.id
                                            ? 'border-blue-600 bg-blue-50/70'
                                            : 'border-gray-200 hover:border-gray-300 bg-white'
                                    }`
                                },
                                    h("div", { className: "font-bold text-sm text-gray-800 flex items-center justify-between" },
                                        mode.title,
                                        terminalSettings.terminalMode === mode.id && h("span", { className: "text-xs text-blue-600 font-semibold" }, "已启用")
                                    ),
                                    h("p", { className: "text-xs text-gray-600 mt-1.5 leading-relaxed" }, mode.desc)
                                )
                            )
                        ),

                        h("div", { className: "grid grid-cols-1 md:grid-cols-2 gap-4 pt-2" },
                            [
                                { key: 'publicPenaltyFeed', label: '公开扣分动态（publicPenaltyFeed）', desc: '开启后，一体机与同学可见扣分明细；关闭后，公共视野仅显示正向加分与个人查看完整账本。' },
                                { key: 'allowKioskCheckin', label: '允许一体机免登录点击打卡', desc: '开启后学生点击一体机头像即可打卡，不需要先输 PIN。' },
                                { key: 'allowKioskSelfService', label: '允许一体机 30 秒学生自助', desc: '开启后，普通学生可在一体机凭 PIN 短期解锁兑换宝物与喂养宠物（30秒自动锁屏）。' },
                                { key: 'requireMessageApproval', label: '学生留言上墙前需教师审核', desc: '建议开启，防止未经审核的内容直接出现在教室大屏上。' }
                            ].map(toggle =>
                                h("label", {
                                    key: toggle.key,
                                    className: "flex items-start gap-3 p-4 rounded-xl border border-gray-200 cursor-pointer hover:bg-gray-50"
                                },
                                    h("input", {
                                        type: "checkbox",
                                        checked: Boolean(terminalSettings[toggle.key]),
                                        onChange: (e) => setTerminalSettings({ ...terminalSettings, [toggle.key]: e.target.checked }),
                                        className: "mt-1 h-4 w-4 text-blue-600 rounded border-gray-300"
                                    }),
                                    h("div", null,
                                        h("div", { className: "text-sm font-semibold text-gray-800" }, toggle.label),
                                        h("div", { className: "text-xs text-gray-500 mt-0.5" }, toggle.desc)
                                    )
                                )
                            )
                        ),

                        h("div", { className: "grid grid-cols-1 md:grid-cols-2 gap-4 pt-2" },
                            h("div", { className: "p-4 rounded-xl border border-gray-200" },
                                h("label", { className: "block text-sm font-semibold text-gray-800 mb-2" }, "学生平板会话模式"),
                                h("select", {
                                    value: terminalSettings.tabletSessionMode || 'personal',
                                    onChange: (e) => setTerminalSettings({ ...terminalSettings, tabletSessionMode: e.target.value }),
                                    className: "w-full min-h-[44px] px-3 py-2 border border-gray-300 rounded-lg text-sm bg-white"
                                },
                                    h("option", { value: 'personal' }, '个人设备模式（personal，7 天保持登录）'),
                                    h("option", { value: 'shared_5m' }, '公用平板模式（shared_5m，5 分钟无操作自动登出）')
                                )
                            ),
                            h("div", { className: "p-4 rounded-xl border border-gray-200" },
                                h("label", { className: "block text-sm font-semibold text-gray-800 mb-2" }, "年级/班级副标题标签"),
                                h("input", {
                                    type: "text",
                                    value: terminalSettings.gradeLabel || '',
                                    onChange: (e) => setTerminalSettings({ ...terminalSettings, gradeLabel: e.target.value }),
                                    placeholder: "例如：初二（3）班",
                                    className: "w-full min-h-[44px] px-3 py-2 border border-gray-300 rounded-lg text-sm"
                                })
                            )
                        )
                    ),

                    // 一体机 16:9 轮播编排
                    h("div", { className: "bg-white rounded-xl border border-gray-200 p-6 space-y-4" },
                        h("div", null,
                            h("h3", { className: "text-base font-bold text-gray-800" }, "教室一体机 16:9 轮播节目单"),
                            h("p", { className: "text-xs text-gray-500 mt-1" }, "设置一体机闲置时循环展示的板块顺序与单屏停留秒数。")
                        ),
                        h("div", { className: "space-y-2" },
                            (terminalSettings.kioskPlaylist || []).map((item, idx) =>
                                h("div", {
                                    key: item.id || idx,
                                    className: "flex flex-wrap items-center justify-between gap-3 p-3 rounded-lg border border-gray-200 bg-gray-50/70"
                                },
                                    h("label", { className: "flex items-center gap-2.5 cursor-pointer" },
                                        h("input", {
                                            type: "checkbox",
                                            checked: item.enabled !== false,
                                            onChange: (e) => {
                                                const next = terminalSettings.kioskPlaylist.slice();
                                                next[idx] = { ...item, enabled: e.target.checked };
                                                setTerminalSettings({ ...terminalSettings, kioskPlaylist: next });
                                            },
                                            className: "h-4 w-4 text-blue-600 rounded"
                                        }),
                                        h("span", { className: "text-sm font-medium text-gray-800" }, SLIDE_LABELS[item.id] || item.id)
                                    ),
                                    h("div", { className: "flex items-center gap-2" },
                                        h("span", { className: "text-xs text-gray-500" }, "停留秒数"),
                                        h("input", {
                                            type: "number",
                                            min: 5,
                                            max: 60,
                                            value: Number(item.durationSec) || 12,
                                            onChange: (e) => {
                                                const next = terminalSettings.kioskPlaylist.slice();
                                                next[idx] = { ...item, durationSec: Math.max(5, Math.min(60, Number(e.target.value) || 12)) };
                                                setTerminalSettings({ ...terminalSettings, kioskPlaylist: next });
                                            },
                                            className: "w-20 min-h-[38px] px-2 py-1 border border-gray-300 rounded text-sm text-center bg-white"
                                        }),
                                        h("button", {
                                            type: "button",
                                            onClick: () => handleMovePlaylistItem(idx, -1),
                                            disabled: idx === 0,
                                            className: "min-h-[38px] px-2.5 rounded border border-gray-300 bg-white text-xs text-gray-700 disabled:opacity-40"
                                        }, "上移"),
                                        h("button", {
                                            type: "button",
                                            onClick: () => handleMovePlaylistItem(idx, 1),
                                            disabled: idx === terminalSettings.kioskPlaylist.length - 1,
                                            className: "min-h-[38px] px-2.5 rounded border border-gray-300 bg-white text-xs text-gray-700 disabled:opacity-40"
                                        }, "下移")
                                    )
                                )
                            )
                        ),
                        h("div", { className: "pt-2 flex justify-end" },
                            h("button", {
                                type: "button",
                                onClick: handleSaveTerminalSettings,
                                disabled: loading,
                                className: "min-h-[44px] px-6 py-2.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-medium text-sm transition"
                            }, "保存三端与播控设置")
                        )
                    ),

                    // 终端入口地址 & 校园模式班级目录认领
                    h("div", { className: "grid grid-cols-1 md:grid-cols-2 gap-6" },
                        h("div", { className: "bg-white rounded-xl border border-gray-200 p-5 space-y-3" },
                            h("h3", { className: "text-base font-bold text-gray-800" }, "终端访问入口"),
                            h("div", { className: "p-3 rounded-lg bg-gray-50 border border-gray-200 text-xs space-y-1.5" },
                                h("div", { className: "font-semibold text-gray-700" }, "教室一体机地址"),
                                h("div", { className: "flex items-center justify-between gap-2" },
                                    h("code", { className: "text-blue-700 break-all" }, kioskUrl),
                                    h("button", {
                                        type: "button",
                                        onClick: () => handleCopyText(kioskUrl, '一体机地址'),
                                        className: "px-2.5 py-1 rounded bg-white border border-gray-300 text-gray-700 shrink-0"
                                    }, "复制")
                                )
                            ),
                            h("div", { className: "p-3 rounded-lg bg-gray-50 border border-gray-200 text-xs space-y-1.5" },
                                h("div", { className: "font-semibold text-gray-700" }, "本班学生平板快捷地址"),
                                h("div", { className: "flex items-center justify-between gap-2" },
                                    h("code", { className: "text-blue-700 break-all" }, studentUrl),
                                    h("button", {
                                        type: "button",
                                        onClick: () => handleCopyText(studentUrl, '学生端地址'),
                                        className: "px-2.5 py-1 rounded bg-white border border-gray-300 text-gray-700 shrink-0"
                                    }, "复制")
                                )
                            )
                        ),

                        h("div", { className: "bg-white rounded-xl border border-gray-200 p-5 space-y-3" },
                            h("h3", { className: "text-base font-bold text-gray-800" },
                                terminalSettings.deploymentMode === 'school'
                                    ? `校园统一认证模式 · ${terminalSettings.schoolName || '已开启'}`
                                    : '个人班主任模式（独立建班）'
                            ),
                            terminalSettings.deploymentMode === 'school'
                                ? h("div", { className: "space-y-3" },
                                    h("p", { className: "text-xs text-gray-600" },
                                        terminalSettings.catalogCode
                                            ? `当前已绑定全校班级目录编号：${terminalSettings.catalogCode}（${terminalSettings.title}）`
                                            : '请从学校管理员下发的全校班级目录中认领您的班级，以便学生通过统一认证自动匹配入班。'
                                    ),
                                    h("div", { className: "flex gap-2" },
                                        h("select", {
                                            value: selectedCatalogCode,
                                            onChange: (e) => setSelectedCatalogCode(e.target.value),
                                            className: "flex-1 min-h-[44px] px-3 py-2 border border-gray-300 rounded-lg text-sm bg-white"
                                        },
                                            h("option", { value: "" }, "-- 选择待认领班级 --"),
                                            catalog.map(item =>
                                                h("option", {
                                                    key: item.catalogCode,
                                                    value: item.catalogCode,
                                                disabled: Boolean(item.claimedByOther)
                                                }, `${item.displayName} (${item.catalogCode})${
                                                    item.claimedByOther
                                                        ? ' [已被其他老师认领]'
                                                        : item.claimedByMe
                                                        ? ' [当前班级]'
                                                        : item.canRequest
                                                        ? ' [需管理员审核]'
                                                        : ''
                                                }`)
                                            )
                                        ),
                                        h("button", {
                                            type: "button",
                                            onClick: handleClaimCatalog,
                                            disabled: loading || !selectedCatalogCode,
                                            className: "min-h-[44px] px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium disabled:opacity-50"
                                        }, "认领绑定")
                                    ),
                                    !terminalSettings.catalogCode && h("div", { className: "grid grid-cols-1 sm:grid-cols-2 gap-2" },
                                        h("input", {
                                            type: "password",
                                            value: claimPassword,
                                            autoComplete: "current-password",
                                            onChange: (e) => setClaimPassword(e.target.value),
                                            placeholder: "当前账号登录密码（验证身份）",
                                            className: "min-h-[44px] px-3 py-2 border border-gray-300 rounded-lg text-sm"
                                        }),
                                        h("input", {
                                            type: "text",
                                            value: claimNote,
                                            maxLength: 200,
                                            onChange: (e) => setClaimNote(e.target.value),
                                            placeholder: "备注（可选，如：任教班级说明）",
                                            className: "min-h-[44px] px-3 py-2 border border-gray-300 rounded-lg text-sm"
                                        })
                                    ),
                                    claimRequest && claimRequest.status === 'pending' && h("div", { className: "flex items-center justify-between bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 text-xs text-amber-800" },
                                        h("span", null, `认领申请「${claimRequest.displayName}」等待管理员审核中`),
                                        h("button", { type: "button", onClick: handleCancelClaimRequest, className: "text-amber-900 underline" }, "撤销申请")
                                    ),
                                    claimRequest && claimRequest.status === 'rejected' && h("div", { className: "bg-red-50 border border-red-200 rounded-lg px-3 py-2 text-xs text-red-700" },
                                        `认领申请「${claimRequest.displayName}」未通过${claimRequest.reviewNote ? `：${claimRequest.reviewNote}` : ''}`
                                    )
                                )
                                : h("p", { className: "text-xs text-gray-500 leading-relaxed" },
                                    "当前为单机/个人班主任模式。如需启用全校统一认证与年级班级目录认领，请管理员在「管理后台」切换为校园模式。"
                                )
                        )
                    )
                ),

                // 2. 一体机配对
                subTab === 'devices' && h("div", { className: "space-y-6" },
                    h("div", { className: "bg-white rounded-xl border border-gray-200 p-6 space-y-4" },
                        h("div", null,
                            h("h3", { className: "text-base font-bold text-gray-800" }, "生成 6 位配对码"),
                            h("p", { className: "text-xs text-gray-500 mt-1" }, "请在教室专用屏浏览器访问一体机地址输入配对码；完成配对后会自动清理该浏览器上的教师与学生登录凭据。")
                        ),
                        h("div", { className: "flex flex-col sm:flex-row gap-3" },
                            h("input", {
                                type: "text",
                                value: deviceNameInput,
                                onChange: (e) => setDeviceNameInput(e.target.value),
                                placeholder: "设备备注名（例如：教室前屏一体机）",
                                className: "flex-1 min-h-[44px] px-3 py-2 border border-gray-300 rounded-lg text-sm"
                            }),
                            h("button", {
                                type: "button",
                                onClick: handleGeneratePairingCode,
                                disabled: loading,
                                className: "min-h-[44px] px-5 py-2.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium shrink-0"
                            }, "生成配对码")
                        ),
                        latestPairing && h("div", { className: "p-5 rounded-xl bg-blue-50 border border-blue-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4" },
                            h("div", null,
                                h("div", { className: "text-xs font-semibold text-blue-700" }, `设备：${latestPairing.deviceName}（10 分钟内单次有效）`),
                                h("div", { className: "text-3xl font-mono font-bold tracking-[0.25em] text-blue-900 mt-1" }, latestPairing.code),
                                h("div", { className: "text-xs text-blue-600 mt-1" }, `有效期至 ${formatTime(latestPairing.expiresAtMs)}`)
                            ),
                            h("button", {
                                type: "button",
                                onClick: () => handleCopyText(latestPairing.code, '配对码'),
                                className: "min-h-[44px] px-4 py-2 rounded-lg bg-white border border-blue-300 text-blue-700 text-sm font-medium"
                            }, "复制配对码")
                        )
                    ),

                    h("div", { className: "bg-white rounded-xl border border-gray-200 overflow-hidden" },
                        h("div", { className: "px-6 py-4 border-b border-gray-100 flex items-center justify-between" },
                            h("h3", { className: "text-base font-bold text-gray-800" }, `已绑定一体机设备（${devices.length}）`),
                            h("span", { className: "text-xs text-gray-500" }, "物理丢失或更换设备时请及时吊销")
                        ),
                        devices.length === 0
                            ? h("div", { className: "p-8 text-center text-sm text-gray-500" }, "暂无已配对的一体机设备。生成配对码后在教室浏览器打开 /kiosk 输入即可绑定。")
                            : h("div", { className: "divide-y divide-gray-100" },
                                devices.map(dev =>
                                    h("div", { key: dev.id, className: "px-6 py-4 flex flex-wrap items-center justify-between gap-4" },
                                        h("div", null,
                                            h("div", { className: "flex items-center gap-2" },
                                                h("span", { className: "font-semibold text-gray-800 text-sm" }, dev.deviceName),
                                                h("span", {
                                                    className: `px-2 py-0.5 rounded-full text-xs font-medium ${
                                                        dev.active ? 'bg-green-100 text-green-700' : 'bg-gray-100 text-gray-500'
                                                    }`
                                                }, dev.active ? '已配对' : '已吊销')
                                            ),
                                            h("div", { className: "text-xs text-gray-500 mt-1" },
                                                `最近在线：${dev.lastSeenAt || '-'} · 配对时间：${dev.createdAt || '-'}`
                                            )
                                        ),
                                        dev.active && h("button", {
                                            type: "button",
                                            onClick: () => handleRevokeDevice(dev),
                                            className: "min-h-[44px] px-4 py-2 rounded-lg bg-red-50 hover:bg-red-100 text-red-600 text-sm font-medium"
                                        }, "吊销设备")
                                    )
                                )
                            )
                    )
                ),

                // 3. 班委与权限
                subTab === 'roles' && h("div", { className: "space-y-6" },
                    h("div", { className: "bg-white rounded-xl border border-gray-200 p-6 space-y-4" },
                        h("div", { className: "flex items-center justify-between" },
                            h("h3", { className: "text-base font-bold text-gray-800" }, editingRoleId ? '编辑班委职务' : '新建动态班委职务'),
                            editingRoleId && h("button", {
                                type: "button",
                                onClick: handleResetRoleDraft,
                                className: "text-xs text-gray-500 hover:text-gray-800 underline"
                            }, "取消编辑，切换新建")
                        ),
                        h("div", { className: "grid grid-cols-1 md:grid-cols-3 gap-4" },
                            h("div", null,
                                h("label", { className: "block text-xs font-medium text-gray-600 mb-1" }, "职务名称 *"),
                                h("input", {
                                    type: "text",
                                    value: roleDraft.name,
                                    onChange: (e) => setRoleDraft({ ...roleDraft, name: e.target.value }),
                                    placeholder: "例如：值日班长、纪律委员",
                                    className: "w-full min-h-[44px] px-3 py-2 border border-gray-300 rounded-lg text-sm"
                                })
                            ),
                            h("div", null,
                                h("label", { className: "block text-xs font-medium text-gray-600 mb-1" }, "入账审批模式"),
                                h("select", {
                                    value: roleDraft.ledgerMode,
                                    onChange: (e) => setRoleDraft({ ...roleDraft, ledgerMode: e.target.value }),
                                    className: "w-full min-h-[44px] px-3 py-2 border border-gray-300 rounded-lg text-sm bg-white"
                                },
                                    h("option", { value: 'approval_required' }, '需教师确认入账（pending_approval）'),
                                    h("option", { value: 'instant' }, '直接生效（instant，支持事后整批撤销）')
                                )
                            ),
                            h("div", { className: "flex items-end" },
                                h("label", { className: "flex items-center gap-2 min-h-[44px] px-3 py-2 rounded-lg border border-gray-200 w-full cursor-pointer" },
                                    h("input", {
                                        type: "checkbox",
                                        checked: roleDraft.canRecordAttendance,
                                        onChange: (e) => setRoleDraft({ ...roleDraft, canRecordAttendance: e.target.checked }),
                                        className: "h-4 w-4 text-blue-600 rounded"
                                    }),
                                    h("span", { className: "text-sm text-gray-700" }, "允许协助考勤打卡")
                                )
                            )
                        ),

                        h("div", { className: "grid grid-cols-1 md:grid-cols-3 gap-4" },
                            h("div", null,
                                h("label", { className: "block text-xs font-medium text-gray-600 mb-1" }, "单次最小分值（负数为扣分上限）"),
                                h("input", {
                                    type: "number",
                                    value: roleDraft.minDelta,
                                    onChange: (e) => setRoleDraft({ ...roleDraft, minDelta: Number(e.target.value) }),
                                    className: "w-full min-h-[44px] px-3 py-2 border border-gray-300 rounded-lg text-sm"
                                })
                            ),
                            h("div", null,
                                h("label", { className: "block text-xs font-medium text-gray-600 mb-1" }, "单次最大分值"),
                                h("input", {
                                    type: "number",
                                    value: roleDraft.maxDelta,
                                    onChange: (e) => setRoleDraft({ ...roleDraft, maxDelta: Number(e.target.value) }),
                                    className: "w-full min-h-[44px] px-3 py-2 border border-gray-300 rounded-lg text-sm"
                                })
                            ),
                            h("div", null,
                                h("label", { className: "block text-xs font-medium text-gray-600 mb-1" }, "每日最多登记条数（dailyLimit）"),
                                h("input", {
                                    type: "number",
                                    min: 1,
                                    max: 200,
                                    value: roleDraft.dailyLimit,
                                    onChange: (e) => setRoleDraft({ ...roleDraft, dailyLimit: Number(e.target.value) }),
                                    className: "w-full min-h-[44px] px-3 py-2 border border-gray-300 rounded-lg text-sm"
                                })
                            )
                        ),

                        h("div", { className: "grid grid-cols-1 md:grid-cols-2 gap-4" },
                            h("div", null,
                                h("div", { className: "text-xs font-medium text-gray-600 mb-2" }, "允许登记的类别"),
                                h("div", { className: "flex flex-wrap gap-2" },
                                    standardCategories.map(cat => {
                                        const active = roleDraft.allowedCategories.includes(cat);
                                        return h("button", {
                                            key: cat,
                                            type: "button",
                                            onClick: () => {
                                                const next = active
                                                    ? roleDraft.allowedCategories.filter(c => c !== cat)
                                                    : roleDraft.allowedCategories.concat(cat);
                                                setRoleDraft({ ...roleDraft, allowedCategories: next });
                                            },
                                            className: `px-3 py-1.5 rounded-lg text-xs font-medium border ${
                                                active ? 'bg-blue-600 text-white border-blue-600' : 'bg-white text-gray-600 border-gray-300'
                                            }`
                                        }, cat);
                                    })
                                )
                            ),
                            h("div", null,
                                h("div", { className: "text-xs font-medium text-gray-600 mb-2" }, "允许登记的场景"),
                                h("div", { className: "flex flex-wrap gap-2" },
                                    standardScenes.map(scene => {
                                        const active = roleDraft.allowedScenes.includes(scene);
                                        return h("button", {
                                            key: scene,
                                            type: "button",
                                            onClick: () => {
                                                const next = active
                                                    ? roleDraft.allowedScenes.filter(s => s !== scene)
                                                    : roleDraft.allowedScenes.concat(scene);
                                                setRoleDraft({ ...roleDraft, allowedScenes: next });
                                            },
                                            className: `px-3 py-1.5 rounded-lg text-xs font-medium border ${
                                                active ? 'bg-blue-600 text-white border-blue-600' : 'bg-white text-gray-600 border-gray-300'
                                            }`
                                        }, scene);
                                    })
                                )
                            )
                        ),

                        h("div", { className: "flex justify-end pt-2" },
                            h("button", {
                                type: "button",
                                onClick: handleSaveRole,
                                disabled: loading,
                                className: "min-h-[44px] px-5 py-2.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium"
                            }, editingRoleId ? '保存职务修改' : '创建职务')
                        )
                    ),

                    h("div", { className: "bg-white rounded-xl border border-gray-200 overflow-hidden" },
                        h("div", { className: "px-6 py-4 border-b border-gray-100" },
                            h("h3", { className: "text-base font-bold text-gray-800" }, `班级职务列表（${roles.length}）`)
                        ),
                        roles.length === 0
                            ? h("div", { className: "p-8 text-center text-sm text-gray-500" }, "尚未设置班委职务。可先创建「值日班长」或「纪律委员」，再勾选授权学生。")
                            : h("div", { className: "divide-y divide-gray-100" },
                                roles.map(role => {
                                    const caps = role.capabilities || {};
                                    const memberNames = studentsPins
                                        .filter(stu => (role.memberEnrollmentIds || []).includes(stu.enrollmentId))
                                        .map(stu => stu.name);
                                    return h("div", { key: role.id, className: "p-5 space-y-3" },
                                        h("div", { className: "flex flex-wrap items-center justify-between gap-3" },
                                            h("div", { className: "space-y-1" },
                                                h("div", { className: "flex items-center gap-2" },
                                                    h("span", { className: "font-bold text-gray-800" }, role.name),
                                                    h("span", {
                                                        className: `px-2 py-0.5 rounded text-xs font-medium ${
                                                            !role.approvalRequired
                                                                ? 'bg-amber-100 text-amber-800'
                                                                : 'bg-blue-100 text-blue-700'
                                                        }`
                                                    }, !role.approvalRequired ? '直接生效' : '需教师确认'),
                                                    caps.canRecordAttendance && h("span", { className: "px-2 py-0.5 rounded text-xs bg-green-100 text-green-700" }, "可辅助考勤")
                                                ),
                                                h("div", { className: "text-xs text-gray-500" },
                                                    `单次 [${caps.minDelta ?? -5}, +${caps.maxDelta ?? 5}] · 日限 ${caps.dailyLimit ?? 30} 条 · 类别：${(caps.allowedCategories || []).join('、')} · 场景：${(caps.allowedScenes || []).join('、')}`
                                                ),
                                                h("div", { className: "text-xs text-gray-700" },
                                                    `当前任职（${memberNames.length} 人）：${memberNames.length > 0 ? memberNames.join('、') : '暂未分配学生'}`
                                                )
                                            ),
                                            h("div", { className: "flex flex-wrap gap-2" },
                                                h("button", {
                                                    type: "button",
                                                    onClick: () => handleOpenRoleMembers(role),
                                                    className: "min-h-[44px] px-3 py-2 rounded-lg bg-blue-50 hover:bg-blue-100 text-blue-700 text-sm font-medium"
                                                }, "分配成员"),
                                                h("button", {
                                                    type: "button",
                                                    onClick: () => handleStartEditRole(role),
                                                    className: "min-h-[44px] px-3 py-2 rounded-lg border border-gray-300 bg-white hover:bg-gray-50 text-gray-700 text-sm"
                                                }, "编辑"),
                                                h("button", {
                                                    type: "button",
                                                    onClick: () => handleDeleteRole(role),
                                                    className: "min-h-[44px] px-3 py-2 rounded-lg bg-red-50 hover:bg-red-100 text-red-600 text-sm"
                                                }, "删除")
                                            )
                                        )
                                    );
                                })
                            )
                    ),

                    memberModalRole && h("div", { className: "fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" },
                        h("div", { className: "bg-white rounded-xl max-w-2xl w-full max-h-[85vh] flex flex-col shadow-xl" },
                            h("div", { className: "p-5 border-b border-gray-100 flex items-center justify-between" },
                                h("h4", { className: "font-bold text-gray-800" }, `为「${memberModalRole.name}」分配成员`),
                                h("button", {
                                    type: "button",
                                    onClick: () => setMemberModalRole(null),
                                    className: "text-sm text-gray-500 hover:text-gray-800"
                                }, "关闭")
                            ),
                            h("div", { className: "p-5 overflow-y-auto grid grid-cols-2 sm:grid-cols-3 gap-2.5" },
                                studentsPins.map(stu => {
                                    const checked = memberDraftIds.includes(stu.enrollmentId);
                                    return h("label", {
                                        key: stu.enrollmentId,
                                        className: `flex items-center gap-2 p-2.5 rounded-lg border cursor-pointer text-sm ${
                                            checked ? 'border-blue-500 bg-blue-50 text-blue-800' : 'border-gray-200 hover:bg-gray-50'
                                        }`
                                    },
                                        h("input", {
                                            type: "checkbox",
                                            checked,
                                            onChange: () => {
                                                setMemberDraftIds(prev => (
                                                    checked
                                                        ? prev.filter(id => id !== stu.enrollmentId)
                                                        : prev.concat(stu.enrollmentId)
                                                ));
                                            },
                                            className: "h-4 w-4 text-blue-600 rounded"
                                        }),
                                        h("span", { className: "truncate font-medium" }, stu.name)
                                    );
                                })
                            ),
                            h("div", { className: "p-4 border-t border-gray-100 flex justify-end gap-2" },
                                h("button", {
                                    type: "button",
                                    onClick: () => setMemberModalRole(null),
                                    className: "min-h-[44px] px-4 py-2 rounded-lg border border-gray-300 text-sm text-gray-700"
                                }, "取消"),
                                h("button", {
                                    type: "button",
                                    onClick: handleSaveRoleMembers,
                                    disabled: loading,
                                    className: "min-h-[44px] px-5 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium"
                                }, `保存成员（${memberDraftIds.length} 人）`)
                            )
                        )
                    )
                ),

                // 4. 审批与纠错
                subTab === 'ledger' && h("div", { className: "space-y-6" },
                    h("div", { className: "bg-white rounded-xl border border-gray-200 p-6 space-y-4" },
                        h("div", { className: "flex flex-wrap items-center justify-between gap-3" },
                            h("div", null,
                                h("h3", { className: "text-base font-bold text-gray-800" }, `待审批班委记录（${pendingLedger.length}）`),
                                h("p", { className: "text-xs text-gray-500 mt-0.5" }, "审批模式下班委提交的加扣分，确认后才正式入账并与传统历史对齐。")
                            ),
                            pendingLedger.length > 0 && h("div", { className: "flex flex-wrap items-center gap-2" },
                                h("button", {
                                    type: "button",
                                    onClick: () => {
                                        if (selectedPendingIds.length === pendingLedger.length) setSelectedPendingIds([]);
                                        else setSelectedPendingIds(pendingLedger.map(e => e.id));
                                    },
                                    className: "min-h-[44px] px-3 py-2 rounded-lg border border-gray-300 text-xs font-medium text-gray-700"
                                }, selectedPendingIds.length === pendingLedger.length ? '取消全选' : '全选'),
                                h("input", {
                                    type: "text",
                                    value: rejectReason,
                                    onChange: (e) => setRejectReason(e.target.value),
                                    placeholder: "驳回说明（可选）",
                                    className: "min-h-[44px] px-3 py-2 border border-gray-300 rounded-lg text-xs w-44"
                                }),
                                h("button", {
                                    type: "button",
                                    onClick: () => handleApproveLedger(selectedPendingIds),
                                    disabled: selectedPendingIds.length === 0 || loading,
                                    className: "min-h-[44px] px-4 py-2 rounded-lg bg-green-600 hover:bg-green-700 text-white text-xs font-medium disabled:opacity-50"
                                }, `批量通过 (${selectedPendingIds.length})`),
                                h("button", {
                                    type: "button",
                                    onClick: () => handleRejectLedger(selectedPendingIds),
                                    disabled: selectedPendingIds.length === 0 || loading,
                                    className: "min-h-[44px] px-4 py-2 rounded-lg bg-red-50 hover:bg-red-100 text-red-600 text-xs font-medium disabled:opacity-50"
                                }, "批量驳回")
                            )
                        ),
                        pendingLedger.length === 0
                            ? h("div", { className: "py-6 text-center text-sm text-gray-500 border border-dashed border-gray-200 rounded-lg" }, "当前没有待教师确认的班委流水。")
                            : h("div", { className: "divide-y divide-gray-100 border border-gray-200 rounded-lg" },
                                pendingLedger.map(entry => {
                                    const checked = selectedPendingIds.includes(entry.id);
                                    return h("div", { key: entry.id, className: "p-3.5 flex flex-wrap items-center justify-between gap-3 hover:bg-gray-50" },
                                        h("label", { className: "flex items-start gap-3 cursor-pointer flex-1 min-w-[220px]" },
                                            h("input", {
                                                type: "checkbox",
                                                checked,
                                                onChange: () => setSelectedPendingIds(prev => (
                                                    checked ? prev.filter(id => id !== entry.id) : prev.concat(entry.id)
                                                )),
                                                className: "mt-1 h-4 w-4 text-blue-600 rounded"
                                            }),
                                            h("div", { className: "space-y-1" },
                                                h("div", { className: "flex flex-wrap items-center gap-2" },
                                                    h("span", { className: "font-bold text-gray-800 text-sm" }, entry.studentName),
                                                    h("span", {
                                                        className: `px-2 py-0.5 rounded font-mono text-xs font-bold ${
                                                            entry.val >= 0 ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'
                                                        }`
                                                    }, `${entry.val >= 0 ? '+' : ''}${entry.val}`),
                                                    h("span", { className: "text-sm text-gray-700" }, entry.reason),
                                                    h("span", { className: "text-xs px-2 py-0.5 rounded bg-gray-100 text-gray-600" }, `${entry.category} · ${entry.scene}`)
                                                ),
                                                h("div", { className: "text-xs text-gray-500" },
                                                    `提交人：${entry.operatorLabel || '班委'} · 终端：${entry.terminalType || '-'} · ${formatTime(entry.eventTsMs)}`
                                                )
                                            )
                                        ),
                                        h("div", { className: "flex items-center gap-2" },
                                            h("button", {
                                                type: "button",
                                                onClick: () => handleApproveLedger([entry.id]),
                                                className: "min-h-[38px] px-3 py-1.5 rounded-lg bg-green-600 hover:bg-green-700 text-white text-xs font-medium"
                                            }, "确认入账"),
                                            h("button", {
                                                type: "button",
                                                onClick: () => handleRejectLedger([entry.id]),
                                                className: "min-h-[38px] px-3 py-1.5 rounded-lg bg-red-50 hover:bg-red-100 text-red-600 text-xs font-medium"
                                            }, "驳回")
                                        )
                                    );
                                })
                            )
                    ),

                    h("div", { className: "bg-white rounded-xl border border-gray-200 p-6 space-y-4" },
                        h("div", { className: "flex flex-wrap items-center justify-between gap-3" },
                            h("div", null,
                                h("h3", { className: "text-base font-bold text-gray-800" }, "近期班委操作流水与一键纠错"),
                                h("p", { className: "text-xs text-gray-500 mt-0.5" }, "支持按操作人筛选，并按单条或 batchId 整批撤销、自动生成冲正流水。")
                            ),
                            h("select", {
                                value: logOperatorFilter,
                                onChange: (e) => setLogOperatorFilter(e.target.value),
                                className: "min-h-[44px] px-3 py-2 border border-gray-300 rounded-lg text-sm bg-white"
                            },
                                h("option", { value: 'all' }, '全部操作班委'),
                                operatorOptions.map(op => h("option", { key: op, value: op }, op))
                            )
                        ),
                        filteredOfficerLogs.length === 0
                            ? h("div", { className: "py-6 text-center text-sm text-gray-500" }, "暂无班委积分操作流水。")
                            : h("div", { className: "divide-y divide-gray-100 border border-gray-200 rounded-lg" },
                                filteredOfficerLogs.map(entry => {
                                    const isReverted = Boolean(entry.revertedById) || entry.status === 'reverted';
                                    const canRevert = !isReverted && entry.status === 'applied';
                                    const hasMultiBatch = typeof entry.batchCanRevertAll === 'boolean'
                                        ? entry.batchCanRevertAll
                                        : Boolean(entry.batchId && batchCounts[entry.batchId] > 1);
                                    const batchCountDisplay = Number(entry.batchTotalCount) > 0
                                        ? Number(entry.batchTotalCount)
                                        : batchCounts[entry.batchId];
                                    return h("div", { key: entry.id, className: "p-3.5 flex flex-wrap items-center justify-between gap-3" },
                                        h("div", { className: "space-y-1" },
                                            h("div", { className: "flex flex-wrap items-center gap-2" },
                                                h("span", { className: "font-semibold text-sm text-gray-800" }, entry.studentName),
                                                h("span", {
                                                    className: `px-2 py-0.5 rounded font-mono text-xs font-bold ${
                                                        entry.val >= 0 ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'
                                                    }`
                                                }, `${entry.val >= 0 ? '+' : ''}${entry.val}`),
                                                h("span", { className: "text-sm text-gray-700" }, entry.reason),
                                                h("span", {
                                                    className: `px-2 py-0.5 rounded text-xs font-medium ${
                                                        isReverted
                                                            ? 'bg-gray-100 text-gray-500 line-through'
                                                            : entry.status === 'applied'
                                                            ? 'bg-blue-50 text-blue-700'
                                                            : entry.status === 'pending_approval'
                                                            ? 'bg-amber-50 text-amber-700'
                                                            : 'bg-red-50 text-red-600'
                                                    }`
                                                }, isReverted ? '已撤回' : entry.status === 'applied' ? '已入账' : entry.status === 'pending_approval' ? '待审核' : '已驳回'),
                                                entry.batchId && h("span", { className: "text-[11px] font-mono px-1.5 py-0.5 rounded bg-gray-100 text-gray-500" }, `批次 ${entry.batchId.slice(0, 8)}`)
                                            ),
                                            h("div", { className: "text-xs text-gray-500" },
                                                `操作人：${entry.operatorLabel || '-'} · 终端：${entry.terminalType || '-'} · ${formatTime(entry.eventTsMs)}`
                                            )
                                        ),
                                        canRevert && h("div", { className: "flex items-center gap-2" },
                                            h("button", {
                                                type: "button",
                                                onClick: () => handleRevertLedger({ ledgerIds: [entry.id] }),
                                                className: "min-h-[38px] px-3 py-1.5 rounded-lg border border-gray-300 bg-white hover:bg-gray-50 text-xs text-gray-700"
                                            }, "撤回该条"),
                                            hasMultiBatch && h("button", {
                                                type: "button",
                                                onClick: () => handleRevertLedger({ batchId: entry.batchId }),
                                                className: "min-h-[38px] px-3 py-1.5 rounded-lg bg-red-50 hover:bg-red-100 text-red-600 text-xs font-medium"
                                            }, `撤销整批 (${batchCountDisplay})`)
                                        )
                                    );
                                })
                            )
                    )
                ),

                // 5. 学生账号/PIN & 校园入班审核
                subTab === 'students' && h("div", { className: "space-y-6" },
                    pendingEnrollments.length > 0 && h("div", { className: "bg-amber-50 border border-amber-200 rounded-xl p-5 space-y-3" },
                        h("h3", { className: "text-base font-bold text-amber-900" }, `待审批入班学生（${pendingEnrollments.length}）`),
                        h("div", { className: "divide-y divide-amber-200 bg-white rounded-lg border border-amber-200" },
                            pendingEnrollments.map(item =>
                                h("div", { key: item.enrollmentId, className: "p-3.5 flex flex-wrap items-center justify-between gap-3" },
                                    h("div", null,
                                        h("div", { className: "font-semibold text-gray-800 text-sm" }, `${item.name}${item.studentNo ? `（学号 ${item.studentNo}）` : ''}`),
                                        h("div", { className: "text-xs text-gray-500 mt-0.5" }, `统一认证 UID：${item.ssoUid || '-'} · 班级目录：${item.catalogCode || '-'}`)
                                    ),
                                    h("div", { className: "flex gap-2" },
                                        h("button", {
                                            type: "button",
                                            onClick: () => handleEnrollmentDecision(item, 'approve'),
                                            className: "min-h-[40px] px-4 py-1.5 rounded-lg bg-green-600 hover:bg-green-700 text-white text-xs font-medium"
                                        }, "确认入班"),
                                        h("button", {
                                            type: "button",
                                            onClick: () => handleEnrollmentDecision(item, 'reject'),
                                            className: "min-h-[40px] px-4 py-1.5 rounded-lg bg-red-50 hover:bg-red-100 text-red-600 text-xs font-medium"
                                        }, "拒绝")
                                    )
                                )
                            )
                        )
                    ),

                    h("div", { className: "bg-white rounded-xl border border-gray-200 p-6 space-y-4" },
                        h("div", { className: "space-y-1" },
                            h("h3", { className: "text-base font-bold text-gray-800" }, "批量初始化学生独立激活 PIN"),
                            h("p", { className: "text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2" },
                                "为防止同班同学凭统一初始密码抢先认领他人账号，系统已停用全班共用的固定初始 PIN，将逐人生成 6 位独立随机激活码（学生首次登录改密后生效）。"
                            )
                        ),
                        h("div", { className: "flex flex-wrap items-center gap-3" },
                            h("label", { className: "flex items-center gap-2 text-sm text-gray-700 cursor-pointer" },
                                h("input", {
                                    type: "checkbox",
                                    checked: batchOnlyUnset,
                                    onChange: (e) => setBatchOnlyUnset(e.target.checked),
                                    className: "h-4 w-4 text-blue-600 rounded"
                                }),
                                "仅处理尚未设置 PIN 的学生"
                            ),
                            h("button", {
                                type: "button",
                                onClick: handleBatchInitPins,
                                disabled: loading,
                                className: "min-h-[44px] px-5 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium"
                            }, "逐人随机生成 6 位初始 PIN")
                        ),

                        batchCredentials.length > 0 && h("div", { className: "p-4 rounded-xl bg-blue-50 border border-blue-200 space-y-3" },
                            h("div", { className: "flex items-center justify-between" },
                                h("div", { className: "text-sm font-bold text-blue-900" }, `本次生成初始 PIN 凭条（${batchCredentials.length} 人，请及时分发给学生）`),
                                h("div", { className: "flex gap-2" },
                                    h("button", {
                                        type: "button",
                                        onClick: handleCopyBatchCredentials,
                                        className: "px-3 py-1.5 rounded bg-white border border-blue-300 text-blue-700 text-xs font-medium"
                                    }, "复制清单"),
                                    h("button", {
                                        type: "button",
                                        onClick: () => setBatchCredentials([]),
                                        className: "px-3 py-1.5 rounded bg-white border border-gray-300 text-gray-600 text-xs"
                                    }, "收起")
                                )
                            ),
                            h("div", { className: "grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 gap-2" },
                                batchCredentials.map(c =>
                                    h("div", { key: c.enrollmentId, className: "p-2 bg-white rounded border border-blue-100 text-center" },
                                        h("div", { className: "text-xs font-medium text-gray-700 truncate" }, c.name),
                                        h("div", { className: "font-mono text-base font-bold text-blue-700 mt-0.5" }, c.pin)
                                    )
                                )
                            )
                        )
                    ),

                    h("div", { className: "bg-white rounded-xl border border-gray-200 overflow-hidden" },
                        h("div", { className: "px-6 py-4 border-b border-gray-100" },
                            h("h3", { className: "text-base font-bold text-gray-800" }, `本班学生 PIN 与职务状态（${studentsPins.length} 人）`)
                        ),
                        h("div", { className: "divide-y divide-gray-100" },
                            studentsPins.map(stu =>
                                h("div", { key: stu.enrollmentId, className: "px-6 py-3.5 flex flex-wrap items-center justify-between gap-3" },
                                    h("div", { className: "flex flex-wrap items-center gap-2 min-w-[200px]" },
                                        h("span", { className: "font-semibold text-sm text-gray-800" }, stu.name),
                                        h("span", {
                                            className: `px-2 py-0.5 rounded text-xs font-medium ${
                                                !stu.hasPin
                                                    ? 'bg-gray-100 text-gray-500'
                                                    : stu.mustChangePin
                                                    ? 'bg-amber-100 text-amber-800'
                                                    : 'bg-green-100 text-green-700'
                                            }`
                                        }, !stu.hasPin ? '未设 PIN' : stu.mustChangePin ? '已设（待首次改密）' : '已激活'),
                                        (stu.roles || []).map(r =>
                                            h("span", { key: r.id, className: "px-2 py-0.5 rounded text-xs bg-blue-50 text-blue-700 border border-blue-100" }, r.name)
                                        )
                                    ),
                                    h("div", { className: "flex flex-wrap items-center gap-2" },
                                        h("input", {
                                            type: "password",
                                            inputMode: "numeric",
                                            maxLength: 6,
                                            value: pinInputs[stu.enrollmentId] || '',
                                            onChange: (e) => setPinInputs(prev => ({ ...prev, [stu.enrollmentId]: e.target.value })),
                                            placeholder: "输入 4~6 位 PIN",
                                            className: "w-32 min-h-[40px] px-2.5 py-1.5 border border-gray-300 rounded-lg text-xs font-mono"
                                        }),
                                        h("label", { className: "flex items-center gap-1 text-xs text-gray-600 cursor-pointer" },
                                            h("input", {
                                                type: "checkbox",
                                                checked: pinMustChangeMap[stu.enrollmentId] !== false,
                                                onChange: (e) => setPinMustChangeMap(prev => ({ ...prev, [stu.enrollmentId]: e.target.checked }))
                                            }),
                                            "首次必改"
                                        ),
                                        h("button", {
                                            type: "button",
                                            onClick: () => handleSetStudentPin(stu),
                                            className: "min-h-[40px] px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium"
                                        }, stu.hasPin ? '重置 PIN' : '设置 PIN'),
                                        h("button", {
                                            type: "button",
                                            onClick: () => handleGenerateRandomStudentPin(stu),
                                            className: "min-h-[40px] px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-medium border border-slate-200"
                                        }, '随机激活码')
                                    )
                                )
                            )
                        )
                    )
                ),

                // 6. 公共留言审核 & 私密悄悄话收件箱
                subTab === 'messages' && h("div", { className: "grid grid-cols-1 lg:grid-cols-2 gap-6" },
                    h("div", { className: "bg-white rounded-xl border border-gray-200 p-6 space-y-4" },
                        h("h3", { className: "text-base font-bold text-gray-800" }, `班级公共留言审核（${publicMessages.length}）`),
                        publicMessages.length === 0
                            ? h("div", { className: "py-6 text-center text-sm text-gray-500" }, "暂无公共留言。")
                            : h("div", { className: "space-y-3" },
                                publicMessages.map(msg =>
                                    h("div", { key: msg.id, className: "p-4 rounded-xl border border-gray-200 space-y-2" },
                                        h("div", { className: "flex items-center justify-between gap-2" },
                                            h("div", { className: "flex items-center gap-2" },
                                                h("span", { className: "font-semibold text-sm text-gray-800" }, msg.studentName || msg.author || '同学'),
                                                h("span", {
                                                    className: `px-2 py-0.5 rounded text-xs font-medium ${
                                                        msg.status === 'pending'
                                                            ? 'bg-amber-100 text-amber-800'
                                                            : msg.status === 'rejected'
                                                            ? 'bg-gray-100 text-gray-500'
                                                            : 'bg-green-100 text-green-700'
                                                    }`
                                                }, msg.status === 'pending' ? '待审核' : msg.status === 'rejected' ? '已拒绝' : '已上墙')
                                            ),
                                            h("span", { className: "text-xs text-gray-400" }, formatTime(msg.ts || msg.createdAtMs))
                                        ),
                                        h("p", { className: "text-sm text-gray-700 whitespace-pre-wrap" }, msg.content),
                                        h("div", { className: "flex flex-wrap gap-2 pt-1" },
                                            msg.status !== 'approved' && h("button", {
                                                type: "button",
                                                onClick: () => handleModerateMessage(msg, 'approve'),
                                                className: "min-h-[38px] px-3 py-1 rounded-lg bg-green-600 hover:bg-green-700 text-white text-xs font-medium"
                                            }, "通过上墙"),
                                            msg.status !== 'rejected' && h("button", {
                                                type: "button",
                                                onClick: () => handleModerateMessage(msg, 'reject'),
                                                className: "min-h-[38px] px-3 py-1 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-700 text-xs"
                                            }, "拒绝"),
                                            h("button", {
                                                type: "button",
                                                onClick: () => handleModerateMessage(msg, 'delete'),
                                                className: "min-h-[38px] px-3 py-1 rounded-lg bg-red-50 hover:bg-red-100 text-red-600 text-xs"
                                            }, "删除")
                                        )
                                    )
                                )
                            )
                    ),

                    h("div", { className: "bg-white rounded-xl border border-gray-200 p-6 space-y-4" },
                        h("h3", { className: "text-base font-bold text-gray-800" }, `班主任悄悄话收件箱（${whispers.length}）`),
                        whispers.length === 0
                            ? h("div", { className: "py-6 text-center text-sm text-gray-500" }, "暂无学生私信。")
                            : h("div", { className: "space-y-3" },
                                whispers.map(w =>
                                    h("div", { key: w.id, className: "p-4 rounded-xl border border-gray-200 space-y-2.5" },
                                        h("div", { className: "flex items-center justify-between" },
                                            h("span", { className: "font-semibold text-sm text-gray-800" }, w.studentName),
                                            h("span", { className: "text-xs text-gray-400" }, formatTime(w.createdAtMs))
                                        ),
                                        h("p", { className: "text-sm text-gray-700 whitespace-pre-wrap bg-gray-50 p-3 rounded-lg" }, w.content),
                                        w.teacherReply && h("div", { className: "text-xs bg-blue-50 border border-blue-100 text-blue-900 p-3 rounded-lg" },
                                            h("div", { className: "font-semibold mb-1" }, `我的回复（${formatTime(w.repliedAtMs)}）：`),
                                            w.teacherReply
                                        ),
                                        h("div", { className: "flex gap-2" },
                                            h("input", {
                                                type: "text",
                                                value: whisperReplyInputs[w.id] || '',
                                                onChange: (e) => setWhisperReplyInputs(prev => ({ ...prev, [w.id]: e.target.value })),
                                                placeholder: w.teacherReply ? "更新回复内容..." : "输入回复该同学的私信...",
                                                className: "flex-1 min-h-[40px] px-3 py-1.5 border border-gray-300 rounded-lg text-xs"
                                            }),
                                            h("button", {
                                                type: "button",
                                                onClick: () => handleReplyWhisper(w),
                                                className: "min-h-[40px] px-4 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium"
                                            }, "回复")
                                        )
                                    )
                                )
                            )
                    )
                ),

                Stage2Panels && h(Stage2Panels, { subTab, testMode, testSessionId }),

                Stage3Panels && h(Stage3Panels, { subTab, testMode, testSessionId }),

                subTab === 'updates' && h(window.PluginUpdates, {
                    key: testSessionId || 'formal', apiRequest, showToast, refreshParentClassData, onCount:setUpdateCount
                }),
                subTab === 'qiwu' && h(window.QiwuPanel, {
                    key: testSessionId || 'formal', initialKey: qiwuKey, apiRequest, getAdminAuthHeaders, requireAdminAuth, refreshParentClassData
                }),
                Stage4Panels && h(Stage4Panels, { subTab, testMode, testSessionId })
            );
        };
    };
})();
