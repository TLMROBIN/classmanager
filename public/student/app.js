(function () {
    const h = React.createElement;
    const { useState, useEffect, useCallback, useMemo, useRef } = React;

    const getQueryParams = () => {
        try {
            const sp = new URLSearchParams(window.location.search);
            return {
                classId: sp.get('classId') || '',
                testSession: sp.get('testSession') || '',
                ssoStatus: sp.get('sso_status') || ''
            };
        } catch (_) {
            return { classId: '', testSession: '', ssoStatus: '' };
        }
    };

    const createIdempotencyKey = (prefix) => (
        `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
    );

    const apiJson = async (url, options = {}) => {
        const qp = getQueryParams();
        const headers = {
            ...(qp.testSession ? { 'X-Test-Session': qp.testSession } : {}),
            ...(options.headers || {})
        };
        let body = options.body;
        if (body !== undefined && typeof body !== 'string') {
            headers['Content-Type'] = 'application/json';
            body = JSON.stringify(body);
        }
        try {
            const res = await fetch(url, {
                method: options.method || 'GET',
                headers,
                body,
                signal: options.signal,
                cache: 'no-store'
            });
            const text = await res.text();
            let data = null;
            try {
                data = text ? JSON.parse(text) : null;
            } catch (_) {
                data = null;
            }
            return { ok: res.ok, status: res.status, data };
        } catch (err) {
            if (err && err.name === 'AbortError') {
                return { ok: false, status: 0, aborted: true, data: null };
            }
            throw err;
        }
    };

    const formatDateTime = (ms) => {
        if (!ms) return '';
        const d = new Date(ms);
        const pad = (n) => String(n).padStart(2, '0');
        return `${d.getMonth() + 1}-${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    };

    function StudentApp() {
        const qp = useMemo(getQueryParams, []);
        const [booting, setBooting] = useState(true);
        const [me, setMe] = useState(null);

        // Login state
        const [classesInfo, setClassesInfo] = useState({ mode: 'personal', ssoEnabled: false, ssoLabel: '校园统一认证', classes: [] });
        const [selectedClassId, setSelectedClassId] = useState(qp.classId || '');
        const [roster, setRoster] = useState([]);
        const [searchName, setSearchName] = useState('');
        const [selectedEnrollmentId, setSelectedEnrollmentId] = useState('');
        const [loginPin, setLoginPin] = useState('');
        const [loginError, setLoginError] = useState('');
        const [loginNotice, setLoginNotice] = useState(
            qp.ssoStatus === 'pending' ? '你的入班申请已提交，请联系班主任在教师端确认入班后再进入。' : ''
        );
        const [loginBusy, setLoginBusy] = useState(false);

        // Main workspace tabs
        const [activeTab, setActiveTab] = useState('feed');
        const [feedData, setFeedData] = useState(null);
        const [myLedger, setMyLedger] = useState([]);
        const [ledgerCategoryFilter, setLedgerCategoryFilter] = useState('all');
        const [examData, setExamData] = useState({ exams: [], blockedError: '' });
        const [growthData, setGrowthData] = useState({ archive: null, blockedError: '', error: '' });
        const [treasureData, setTreasureData] = useState({ treasures: [], balance: 0 });
        const [messagesData, setMessagesData] = useState([]);
        const [whispersData, setWhispersData] = useState({ whispers: [], blockedError: '' });
        const [petData, setPetData] = useState({ enabled: false, pet: null });
        const [sharedSecLeft, setSharedSecLeft] = useState(0);

        // Interactive inputs
        const [newMessageText, setNewMessageText] = useState('');
        const [newWhisperText, setNewWhisperText] = useState('');
        const [interactFeedback, setInteractFeedback] = useState(null);
        const [interactBusy, setInteractBusy] = useState(false);

        // Change PIN form
        const [currentPin, setCurrentPin] = useState('');
        const [newPin, setNewPin] = useState('');
        const [confirmPin, setConfirmPin] = useState('');
        const [pinFeedback, setPinFeedback] = useState(null);

        // Officer workbench state
        const [selectedRoleId, setSelectedRoleId] = useState('');
        const [officerSearch, setOfficerSearch] = useState('');
        const [officerSelectedIds, setOfficerSelectedIds] = useState([]);
        const [officerDelta, setOfficerDelta] = useState(1);
        const [officerCategory, setOfficerCategory] = useState('');
        const [officerScene, setOfficerScene] = useState('班级');
        const [officerReason, setOfficerReason] = useState('');
        const [officerLogs, setOfficerLogs] = useState([]);
        const [officerFeedback, setOfficerFeedback] = useState(null);
        const [officerBusy, setOfficerBusy] = useState(false);
        const [officerCustomRegisters, setOfficerCustomRegisters] = useState([]);
        const [officerCustomKey, setOfficerCustomKey] = useState('');
        const [officerCustomOption, setOfficerCustomOption] = useState('');
        const [officerCustomNote, setOfficerCustomNote] = useState('');
        const [officerCustomSelectedIds, setOfficerCustomSelectedIds] = useState([]);
        const [officerCustomBusy, setOfficerCustomBusy] = useState(false);

        const lastActivityRef = useRef(Date.now());
        const sessionEpochRef = useRef(0);
        const lastSessionIdRef = useRef(null);
        const tabAbortRef = useRef(null);

        const clearPrivateTabFields = useCallback(() => {
            setActiveTab('feed');
            setFeedData(null);
            setMyLedger([]);
            setLedgerCategoryFilter('all');
            setExamData({ exams: [], blockedError: '' });
            setGrowthData({ archive: null, blockedError: '', error: '' });
            setTreasureData({ treasures: [], balance: 0 });
            setMessagesData([]);
            setWhispersData({ whispers: [], blockedError: '' });
            setPetData({ enabled: false, pet: null });
            setSharedSecLeft(0);
            setNewMessageText('');
            setNewWhisperText('');
            setInteractFeedback(null);
            setInteractBusy(false);
            setCurrentPin('');
            setNewPin('');
            setConfirmPin('');
            setPinFeedback(null);
            setSelectedRoleId('');
            setOfficerSearch('');
            setOfficerSelectedIds([]);
            setOfficerDelta(1);
            setOfficerCategory('');
            setOfficerScene('班级');
            setOfficerReason('');
            setOfficerLogs([]);
            setOfficerFeedback(null);
            setOfficerBusy(false);
            setOfficerCustomRegisters([]);
            setOfficerCustomKey('');
            setOfficerCustomOption('');
            setOfficerCustomNote('');
            setOfficerCustomSelectedIds([]);
            setOfficerCustomBusy(false);
        }, []);

        const resetPrivateWorkspaceState = useCallback(() => {
            sessionEpochRef.current += 1;
            lastSessionIdRef.current = null;
            if (tabAbortRef.current) {
                try { tabAbortRef.current.abort(); } catch (_) {}
                tabAbortRef.current = null;
            }
            clearPrivateTabFields();
        }, [clearPrivateTabFields]);

        const loadStudentMe = useCallback(async () => {
            const reqEpoch = ++sessionEpochRef.current;
            const res = await apiJson('/api/student/me');
            if (reqEpoch !== sessionEpochRef.current) return null;
            if (!res.ok || !res.data?.success) {
                resetPrivateWorkspaceState();
                setMe(null);
                return null;
            }
            const nextSessionId = res.data.session?.id || res.data.student?.enrollmentId || null;
            if (lastSessionIdRef.current !== nextSessionId) {
                clearPrivateTabFields();
                lastSessionIdRef.current = nextSessionId;
            }
            setMe(res.data);
            if (res.data.class?.tabletSessionMode === 'shared_5m') {
                setSharedSecLeft(300);
                lastActivityRef.current = Date.now();
            }
            const firstRole = res.data.roles?.[0];
            if (firstRole) {
                setSelectedRoleId((prev) => (res.data.roles || []).some((r) => r.id === prev) ? prev : firstRole.id);
                setOfficerCategory(firstRole.capabilities?.allowedCategories?.[0] || '纪律');
                setOfficerScene(firstRole.capabilities?.allowedScenes?.[0] || '班级');
            } else {
                setSelectedRoleId('');
            }
            if (res.data.student?.mustChangePin && res.data.session?.authMethod === 'pin') {
                setActiveTab('account');
            }
            return res.data;
        }, [clearPrivateTabFields, resetPrivateWorkspaceState]);

        const loadLoginClasses = useCallback(async () => {
            const res = await apiJson('/api/student/classes');
            if (res.ok && res.data?.success) {
                setClassesInfo(res.data);
                const list = res.data.classes || [];
                setSelectedClassId((prev) => {
                    if (prev && list.some((c) => c.id === prev)) return prev;
                    return list[0]?.id || '';
                });
            }
        }, []);

        useEffect(() => {
            (async () => {
                const profile = await loadStudentMe();
                if (!profile) {
                    await loadLoginClasses();
                }
                setBooting(false);
            })();
        }, [loadStudentMe, loadLoginClasses]);

        useEffect(() => {
            if (me || !selectedClassId) return;
            apiJson(`/api/student/classes/${encodeURIComponent(selectedClassId)}/roster`).then((res) => {
                if (res.ok && res.data?.success) {
                    setRoster(res.data.students || []);
                    setSelectedEnrollmentId('');
                }
            });
        }, [me, selectedClassId]);

        const handleLogout = useCallback(async () => {
            resetPrivateWorkspaceState();
            setMe(null);
            setLoginPin('');
            await apiJson('/api/student/auth/logout', { method: 'POST' });
            await loadLoginClasses();
        }, [loadLoginClasses, resetPrivateWorkspaceState]);

        // Shared 5-minute idle auto-logout
        useEffect(() => {
            if (!me || me.class?.tabletSessionMode !== 'shared_5m') return undefined;
            const markActive = () => {
                lastActivityRef.current = Date.now();
                setSharedSecLeft(300);
            };
            const timer = setInterval(() => {
                const elapsed = Math.floor((Date.now() - lastActivityRef.current) / 1000);
                const left = Math.max(0, 300 - elapsed);
                setSharedSecLeft(left);
                if (left === 0) {
                    handleLogout();
                }
            }, 1000);
            window.addEventListener('pointerdown', markActive);
            window.addEventListener('keydown', markActive);
            return () => {
                clearInterval(timer);
                window.removeEventListener('pointerdown', markActive);
                window.removeEventListener('keydown', markActive);
            };
        }, [me, handleLogout]);

        const loadTabData = useCallback(async (tab) => {
            if (!me) return;
            if (me.student?.mustChangePin && me.session?.authMethod === 'pin' && tab !== 'account') {
                return;
            }
            if (tabAbortRef.current) {
                try { tabAbortRef.current.abort(); } catch (_) {}
            }
            const controller = new AbortController();
            tabAbortRef.current = controller;
            const epoch = sessionEpochRef.current;
            const isStale = () => epoch !== sessionEpochRef.current || controller.signal.aborted;
            const handleSessionFailure = (res) => {
                if (!res || res.aborted || isStale()) return true;
                if (res.status === 401) {
                    resetPrivateWorkspaceState();
                    setMe(null);
                    loadLoginClasses();
                    return true;
                }
                if (res.status === 403 && res.data?.code === 'PIN_CHANGE_REQUIRED') {
                    setActiveTab('account');
                    return true;
                }
                return false;
            };

            if (tab === 'feed') {
                const res = await apiJson('/api/student/feed', { signal: controller.signal });
                if (handleSessionFailure(res)) return;
                if (res.ok) setFeedData(res.data);
            } else if (tab === 'ledger') {
                const res = await apiJson('/api/student/me/ledger', { signal: controller.signal });
                if (handleSessionFailure(res)) return;
                if (res.ok) setMyLedger(res.data?.entries || []);
            } else if (tab === 'exams') {
                const res = await apiJson('/api/student/exams', { signal: controller.signal });
                if (handleSessionFailure(res)) return;
                if (res.status === 403 && res.data?.code === 'KIOSK_PRIVACY_BLOCKED') {
                    setExamData({ exams: [], blockedError: res.data.error });
                    return;
                }
                if (res.ok) setExamData({ exams: res.data?.exams || [], blockedError: '' });
            } else if (tab === 'growth') {
                const res = await apiJson('/api/student/growth-archive', { signal: controller.signal });
                if (handleSessionFailure(res)) return;
                if (res.status === 403 && res.data?.code === 'KIOSK_PRIVACY_BLOCKED') {
                    setGrowthData({ archive: null, blockedError: res.data.error, error: '' });
                    return;
                }
                if (res.ok) {
                    setGrowthData({ archive: res.data?.archive || null, blockedError: '', error: '' });
                } else {
                    setGrowthData({ archive: null, blockedError: '', error: res.data?.error || '加载成长档案失败' });
                }
            } else if (tab === 'interact') {
                const [tRes, mRes, wRes, pRes] = await Promise.all([
                    apiJson('/api/student/treasures', { signal: controller.signal }),
                    apiJson('/api/student/messages', { signal: controller.signal }),
                    apiJson('/api/student/whispers', { signal: controller.signal }),
                    apiJson('/api/student/pet', { signal: controller.signal })
                ]);
                if (isStale()) return;
                if ([tRes, mRes, wRes, pRes].some((r) => !r.aborted && r.status === 401)) {
                    resetPrivateWorkspaceState();
                    setMe(null);
                    loadLoginClasses();
                    return;
                }
                if (tRes.ok) setTreasureData(tRes.data);
                if (mRes.ok) setMessagesData(mRes.data?.messages || []);
                if (wRes.status === 403 && wRes.data?.code === 'KIOSK_PRIVACY_BLOCKED') {
                    setWhispersData({ whispers: [], blockedError: wRes.data.error });
                } else if (wRes.status === 403 && wRes.data?.code === 'PIN_CHANGE_REQUIRED') {
                    setActiveTab('account');
                } else if (wRes.ok) {
                    setWhispersData({ whispers: wRes.data?.whispers || [], blockedError: '' });
                }
                if (pRes.ok) setPetData({ enabled: Boolean(pRes.data?.enabled), pet: pRes.data?.pet || null });
            } else if (tab === 'officer') {
                const [res, customRes] = await Promise.all([
                    apiJson('/api/student/officer/my-logs', { signal: controller.signal }),
                    apiJson('/api/student/officer/custom-registers', { signal: controller.signal })
                ]);
                if (handleSessionFailure(res) || handleSessionFailure(customRes)) return;
                if (res.ok) setOfficerLogs(res.data?.entries || []);
                if (customRes.ok) {
                    const regs = Array.isArray(customRes.data?.registers) ? customRes.data.registers : [];
                    setOfficerCustomRegisters(regs);
                    if (regs.length > 0) {
                        setOfficerCustomKey((prevKey) => {
                            const matched = regs.find((r) => r.key === prevKey) || regs[0];
                            setOfficerCustomOption((prevOpt) => (
                                (matched.options || []).includes(prevOpt) ? prevOpt : (matched.options?.[0] || '')
                            ));
                            return matched.key;
                        });
                    } else {
                        setOfficerCustomKey('');
                        setOfficerCustomOption('');
                    }
                } else {
                    setOfficerCustomRegisters([]);
                }
            }
        }, [me, loadLoginClasses, resetPrivateWorkspaceState]);

        useEffect(() => {
            if (me) loadTabData(activeTab);
        }, [me, activeTab, loadTabData]);

        const handlePinLogin = async (e) => {
            e.preventDefault();
            if (!selectedClassId || !selectedEnrollmentId || loginPin.length < 4) return;
            setLoginBusy(true);
            setLoginError('');
            setLoginNotice('');
            try {
                const res = await apiJson('/api/student/auth/login', {
                    method: 'POST',
                    body: { classId: selectedClassId, enrollmentId: selectedEnrollmentId, pin: loginPin }
                });
                if (!res.ok) {
                    setLoginError(res.data?.error || '登录失败');
                    setLoginPin('');
                } else {
                    resetPrivateWorkspaceState();
                    setLoginPin('');
                    await loadStudentMe();
                }
            } finally {
                setLoginBusy(false);
            }
        };

        const handleChangePin = async (e) => {
            e.preventDefault();
            setPinFeedback(null);
            if (newPin !== confirmPin) {
                setPinFeedback({ ok: false, text: '两次输入的新 PIN 码不一致' });
                return;
            }
            const epoch = sessionEpochRef.current;
            const res = await apiJson('/api/student/auth/change-pin', {
                method: 'POST',
                body: { currentPin, newPin }
            });
            if (epoch !== sessionEpochRef.current) return;
            if (res.status === 401) {
                resetPrivateWorkspaceState();
                setMe(null);
                loadLoginClasses();
                return;
            }
            if (!res.ok) {
                setPinFeedback({ ok: false, text: res.data?.error || '修改 PIN 码失败' });
                return;
            }
            setCurrentPin('');
            setNewPin('');
            setConfirmPin('');
            setPinFeedback({ ok: true, text: '个人 PIN 码已更新，其他终端的旧登录已失效' });
            const nextProfile = await loadStudentMe();
            if (nextProfile && !nextProfile.student?.mustChangePin) {
                setActiveTab('feed');
            }
        };

        const handlePostPublicMessage = async (e) => {
            e.preventDefault();
            if (!newMessageText.trim()) return;
            const epoch = sessionEpochRef.current;
            setInteractBusy(true);
            setInteractFeedback(null);
            try {
                const res = await apiJson('/api/student/messages', {
                    method: 'POST',
                    body: { content: newMessageText.trim() }
                });
                if (epoch !== sessionEpochRef.current) return;
                if (res.status === 401) {
                    resetPrivateWorkspaceState();
                    setMe(null);
                    loadLoginClasses();
                    return;
                }
                if (!res.ok) {
                    setInteractFeedback({ ok: false, text: res.data?.error || '留言失败' });
                } else {
                    setNewMessageText('');
                    setInteractFeedback({
                        ok: true,
                        text: res.data.requiresApproval ? '留言已提交，等待班主任审核后上墙' : '留言已发布到班级墙'
                    });
                    await loadTabData('interact');
                }
            } finally {
                if (epoch === sessionEpochRef.current) setInteractBusy(false);
            }
        };

        const handlePostWhisper = async (e) => {
            e.preventDefault();
            if (!newWhisperText.trim()) return;
            const epoch = sessionEpochRef.current;
            setInteractBusy(true);
            setInteractFeedback(null);
            try {
                const res = await apiJson('/api/student/whispers', {
                    method: 'POST',
                    body: { content: newWhisperText.trim() }
                });
                if (epoch !== sessionEpochRef.current) return;
                if (res.status === 401) {
                    resetPrivateWorkspaceState();
                    setMe(null);
                    loadLoginClasses();
                    return;
                }
                if (!res.ok) {
                    setInteractFeedback({ ok: false, text: res.data?.error || '发送悄悄话失败' });
                } else {
                    setNewWhisperText('');
                    setInteractFeedback({ ok: true, text: '悄悄话已私密发送给班主任（仅你和班主任可见）' });
                    await loadTabData('interact');
                }
            } finally {
                if (epoch === sessionEpochRef.current) setInteractBusy(false);
            }
        };

        const handleRedeem = async (itemId) => {
            const epoch = sessionEpochRef.current;
            setInteractBusy(true);
            setInteractFeedback(null);
            try {
                const res = await apiJson('/api/student/treasures/redeem', {
                    method: 'POST',
                    headers: { 'Idempotency-Key': createIdempotencyKey('st_redeem') },
                    body: { itemId }
                });
                if (epoch !== sessionEpochRef.current) return;
                if (res.status === 401) {
                    resetPrivateWorkspaceState();
                    setMe(null);
                    loadLoginClasses();
                    return;
                }
                if (!res.ok) {
                    setInteractFeedback({ ok: false, text: res.data?.error || '兑换失败' });
                } else {
                    setInteractFeedback({ ok: true, text: res.data.orderStatus ? `兑换申请 · ${res.data.orderStatus}` : `已兑换「${res.data.itemName}」` });
                    await Promise.all([loadStudentMe(), loadTabData('interact')]);
                }
            } finally {
                if (epoch === sessionEpochRef.current) setInteractBusy(false);
            }
        };

        const handlePetCare = async (action, itemId = null) => {
            const epoch = sessionEpochRef.current;
            setInteractBusy(true);
            setInteractFeedback(null);
            try {
                const res = await apiJson('/api/student/pet/care', {
                    method: 'POST',
                    headers: { 'Idempotency-Key': createIdempotencyKey('st_pet') },
                    body: { action, itemId }
                });
                if (epoch !== sessionEpochRef.current) return;
                if (res.status === 401) {
                    resetPrivateWorkspaceState();
                    setMe(null);
                    loadLoginClasses();
                    return;
                }
                if (!res.ok) {
                    setInteractFeedback({ ok: false, text: res.data?.error || '宠物互动失败' });
                } else {
                    setInteractFeedback({ ok: true, text: action === 'hatch' ? '孵化成功！' : '喂养完成！' });
                    await Promise.all([loadStudentMe(), loadTabData('interact')]);
                }
            } finally {
                if (epoch === sessionEpochRef.current) setInteractBusy(false);
            }
        };

        const activeRole = useMemo(() => {
            const roles = me?.roles || [];
            return roles.find((r) => r.id === selectedRoleId) || roles[0] || null;
        }, [me, selectedRoleId]);

        const handleOfficerPointsSubmit = async (e) => {
            e.preventDefault();
            if (!activeRole) return;
            const epoch = sessionEpochRef.current;
            setOfficerBusy(true);
            setOfficerFeedback(null);
            try {
                const res = await apiJson('/api/student/officer/points/adjust', {
                    method: 'POST',
                    headers: { 'Idempotency-Key': createIdempotencyKey('st_off') },
                    body: {
                        roleId: activeRole.id,
                        targetEnrollmentIds: officerSelectedIds,
                        delta: Number(officerDelta),
                        category: officerCategory || activeRole.capabilities?.allowedCategories?.[0] || '纪律',
                        scene: officerScene || activeRole.capabilities?.allowedScenes?.[0] || '班级',
                        reason: officerReason.trim()
                    }
                });
                if (epoch !== sessionEpochRef.current) return;
                if (res.status === 401) {
                    resetPrivateWorkspaceState();
                    setMe(null);
                    loadLoginClasses();
                    return;
                }
                if (!res.ok) {
                    setOfficerFeedback({ ok: false, text: res.data?.error || '登记失败' });
                } else {
                    setOfficerFeedback({
                        ok: true,
                        text: res.data.queuedForApproval
                            ? `已提交 ${officerSelectedIds.length} 条至待审池`
                            : `已生效！共登记 ${officerSelectedIds.length} 人（平板登记）`
                    });
                    setOfficerSelectedIds([]);
                    setOfficerReason('');
                    await Promise.all([loadStudentMe(), loadTabData('officer')]);
                }
            } finally {
                if (epoch === sessionEpochRef.current) setOfficerBusy(false);
            }
        };

        const activeCustomRegister = useMemo(() => (
            officerCustomRegisters.find((r) => r.key === officerCustomKey) || officerCustomRegisters[0] || null
        ), [officerCustomRegisters, officerCustomKey]);

        const handleOfficerCustomRegisterSubmit = async (e) => {
            e.preventDefault();
            if (!activeCustomRegister || !officerCustomOption || officerCustomSelectedIds.length === 0) return;
            const epoch = sessionEpochRef.current;
            setOfficerCustomBusy(true);
            setOfficerFeedback(null);
            try {
                const res = await apiJson(`/api/student/officer/custom-registers/${encodeURIComponent(activeCustomRegister.key)}/record`, {
                    method: 'POST',
                    headers: { 'Idempotency-Key': createIdempotencyKey('st_cr') },
                    body: {
                        enrollmentIds: officerCustomSelectedIds,
                        option: officerCustomOption,
                        note: officerCustomNote.trim() || undefined
                    }
                });
                if (epoch !== sessionEpochRef.current) return;
                if (res.status === 401) {
                    resetPrivateWorkspaceState();
                    setMe(null);
                    loadLoginClasses();
                    return;
                }
                if (!res.ok) {
                    setOfficerFeedback({ ok: false, text: res.data?.error || '自定义登记提交失败' });
                } else {
                    setOfficerFeedback({
                        ok: true,
                        text: res.data.queuedForApproval
                            ? `已提交 ${officerCustomSelectedIds.length} 条「${activeCustomRegister.label}」至教师待审池`
                            : `已完成 ${officerCustomSelectedIds.length} 人「${activeCustomRegister.label} · ${officerCustomOption}」登记（平板登记）`
                    });
                    setOfficerCustomSelectedIds([]);
                    setOfficerCustomNote('');
                    await Promise.all([loadStudentMe(), loadTabData('officer')]);
                }
            } finally {
                if (epoch === sessionEpochRef.current) setOfficerCustomBusy(false);
            }
        };

        if (booting) {
            return h('div', { className: 'min-h-screen flex items-center justify-center text-gray-500' }, '正在加载...');
        }

        if (!me) {
            const filteredRoster = roster.filter((s) => !searchName.trim() || s.name.includes(searchName.trim()));
            return h('div', { className: 'min-h-screen bg-gray-100 flex items-center justify-center p-4' },
                h('div', { className: 'bg-white border border-gray-200 rounded-xl shadow-sm w-full max-w-2xl p-6 md:p-8 space-y-6' },
                    h('div', { className: 'flex items-center justify-between gap-4 border-b border-gray-100 pb-4' },
                        h('div', null,
                            h('h1', { className: 'text-2xl font-bold text-gray-800' }, '学生平板端'),
                            h('p', { className: 'text-sm text-gray-500 mt-0.5' }, classesInfo.schoolName ? `${classesInfo.schoolName} · 个人成长与班委工作台` : '个人成长账单与班级空间')
                        ),
                        h('a', { href: typeof window.__cmUrl__ === 'function' ? window.__cmUrl__('/login.html') : '/login.html', className: 'text-sm text-blue-600 hover:underline' }, '教师登录')
                    ),
                    loginNotice && h('div', { className: 'p-4 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-sm' }, loginNotice),
                    loginError && h('div', { className: 'p-4 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm' }, loginError),
                    classesInfo.ssoEnabled && h('div', { className: 'p-4 rounded-lg bg-blue-50 border border-blue-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3' },
                        h('div', null,
                            h('div', { className: 'font-semibold text-blue-900 text-sm' }, `${classesInfo.ssoLabel || '校园统一认证'}免密直进`),
                            h('div', { className: 'text-xs text-blue-700 mt-0.5' }, '已认证校园账号可直接识别班级并进入')
                        ),
                        h('a', {
                            href: typeof window.__cmUrl__ === 'function' ? window.__cmUrl__('/api/auth/sso/start?role=student') : '/api/auth/sso/start?role=student',
                            className: 'min-h-[44px] inline-flex items-center justify-center px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold'
                        }, '统一认证登录')
                    ),
                    h('div', { className: 'space-y-4' },
                        (classesInfo.classes || []).length === 0
                            ? h('div', { className: 'p-6 text-center text-gray-500 bg-gray-50 rounded-lg border border-gray-200' }, '暂无已开通的班级，请联系班主任先建班')
                            : h('div', { className: 'space-y-4' },
                                h('div', null,
                                    h('label', { className: 'block text-sm font-medium text-gray-700 mb-1' }, '选择班级'),
                                    h('select', {
                                        value: selectedClassId,
                                        onChange: (e) => setSelectedClassId(e.target.value),
                                        className: 'w-full min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-base bg-white'
                                    }, (classesInfo.classes || []).map((c) => h('option', { key: c.id, value: c.id }, `${c.title}（${c.studentCount} 人）`)))
                                ),
                                h('div', null,
                                    h('div', { className: 'flex items-center justify-between mb-2' },
                                        h('label', { className: 'text-sm font-medium text-gray-700' }, '点击你的姓名卡片'),
                                        h('input', {
                                            type: 'text',
                                            value: searchName,
                                            onChange: (e) => setSearchName(e.target.value),
                                            placeholder: '搜索姓名...',
                                            className: 'min-h-[40px] border border-gray-300 rounded-lg px-3 py-1 text-sm w-44'
                                        })
                                    ),
                                    h('div', { className: 'grid grid-cols-3 sm:grid-cols-4 gap-2 max-h-56 overflow-y-auto' },
                                        filteredRoster.map((s) => h('button', {
                                            key: s.enrollmentId,
                                            type: 'button',
                                            onClick: () => { setSelectedEnrollmentId(s.enrollmentId); setLoginError(''); },
                                            className: `min-h-[48px] rounded-lg border px-3 py-2 text-left transition ${selectedEnrollmentId === s.enrollmentId ? 'bg-blue-600 border-blue-600 text-white' : 'bg-white border-gray-200 hover:bg-gray-50 text-gray-800'}`
                                        },
                                            h('div', { className: 'font-semibold text-sm truncate' }, s.name),
                                            h('div', { className: `text-[11px] mt-0.5 ${selectedEnrollmentId === s.enrollmentId ? 'text-blue-100' : 'text-gray-400'}` },
                                                !s.hasPin ? '未设 PIN' : s.isOfficer ? '班委' : '同学'
                                            )
                                        ))
                                    )
                                ),
                                h('form', { onSubmit: handlePinLogin, className: 'flex flex-col sm:flex-row gap-3 pt-2' },
                                    h('input', {
                                        type: 'password',
                                        inputMode: 'numeric',
                                        maxLength: 6,
                                        value: loginPin,
                                        onChange: (e) => setLoginPin(e.target.value.replace(/\D/g, '').slice(0, 6)),
                                        placeholder: '输入 4~6 位个人 PIN 码',
                                        className: 'flex-1 min-h-[48px] border border-gray-300 rounded-lg px-4 py-2 text-base font-mono tracking-widest'
                                    }),
                                    h('button', {
                                        type: 'submit',
                                        disabled: loginBusy || !selectedEnrollmentId || loginPin.length < 4,
                                        className: 'min-h-[48px] px-6 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:bg-gray-300 text-white font-semibold text-base'
                                    }, loginBusy ? '登录中...' : '进入我的空间')
                                )
                            )
                    ),
                    window.ClassManagerGitHubEntry && window.ClassManagerGitHubEntry.renderSystemFooter(h, {
                        runtime: classesInfo?.runtime || null,
                        compact: true,
                        className: 'pt-4 border-t border-gray-100'
                    })
                )
            );
        }

        const student = me.student;
        const cls = me.class;
        const tabs = [
            { id: 'feed', label: '动态' },
            { id: 'ledger', label: '账单' },
            { id: 'exams', label: '成绩' },
            { id: 'growth', label: '成长档案' },
            { id: 'interact', label: '互动' },
            ...(cls.qiwu?.length ? [{ id: 'qiwu', label: '班务插件' }] : []),
            ...(me.roles?.length > 0 && cls.tabletOfficerEnabled !== false ? [{ id: 'officer', label: '班委工作台' }] : []),
            { id: 'account', label: '我的' }
        ];

        const mustRotatePin = Boolean(student.mustChangePin && me.session?.authMethod === 'pin');
        const visibleTab = mustRotatePin ? 'account' : activeTab;
        const filteredLedger = myLedger.filter((entry) => ledgerCategoryFilter === 'all' || entry.category === ledgerCategoryFilter);

        return h('div', { key: `${student.enrollmentId}:${me.session?.id || 's'}`, className: 'min-h-screen bg-gray-100 pb-16' },
            h('header', { className: 'bg-white border-b border-gray-200 sticky top-0 z-30 px-4' },
                h('div', { className: 'max-w-5xl mx-auto flex flex-wrap items-center justify-between gap-3 py-2' },
                    h('div', { className: 'flex items-center gap-2.5' },
                        h('span', { className: 'text-lg font-bold text-gray-800' }, student.name),
                        h('span', { className: 'text-sm text-gray-500' }, cls.title),
                        me.session?.authMethod === 'campus_sso' && h('span', {
                            className: 'px-2 py-0.5 rounded-full bg-indigo-50 border border-indigo-200 text-indigo-700 text-xs font-medium'
                        }, '校园中台'),
                        cls.tabletSessionMode === 'shared_5m' && h('span', { className: 'px-2.5 py-1 rounded-full bg-amber-50 border border-amber-200 text-amber-800 font-mono text-xs' },
                            `公用平板 ${Math.floor(sharedSecLeft / 60)}:${String(sharedSecLeft % 60).padStart(2, '0')} 后自动退出`
                        )
                    ),
                    h('div', { className: 'flex items-center gap-1.5 overflow-x-auto' + (cls.qiwu?.length ? ' qiwu-nav' : '') },
                        tabs.map((t) => {
                            const tabLocked = mustRotatePin && t.id !== 'account';
                            return h('button', {
                                key: t.id,
                                type: 'button',
                                disabled: tabLocked,
                                onClick: () => setActiveTab(t.id),
                                className: `min-h-[44px] px-3.5 py-2 rounded-lg text-sm font-medium whitespace-nowrap transition ${tabLocked ? 'text-gray-300 cursor-not-allowed' : visibleTab === t.id ? 'bg-blue-600 text-white' : 'text-gray-600 hover:bg-gray-100'}`
                            }, t.label);
                        }),
                        h('button', {
                            type: 'button',
                            onClick: handleLogout,
                            className: 'min-h-[44px] px-3 py-2 text-sm text-red-600 hover:bg-red-50 rounded-lg ml-1'
                        }, '退出')
                    )
                )
            ),

            // Must-change-PIN alert banner
            mustRotatePin && h('div', { className: 'max-w-5xl mx-auto px-4 mt-4' },
                h('div', { className: 'p-4 rounded-xl bg-amber-50 border border-amber-200 flex flex-wrap items-center justify-between gap-3' },
                    h('span', { className: 'text-sm text-amber-900 font-medium' }, mustRotatePin
                        ? '首次使用初始 PIN 码登录，请先修改个人 PIN 后再查看成绩、悄悄话、藏宝阁或进行班委操作。'
                        : '当前仍在使用初始 PIN 码，为了保护你的成绩与悄悄话隐私，请及时修改个人 PIN 码。'),
                    !mustRotatePin && h('button', {
                        type: 'button',
                        onClick: () => setActiveTab('account'),
                        className: 'min-h-[44px] px-4 py-2 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-sm font-medium'
                    }, '去修改 PIN 码')
                )
            ),

            h('main', { className: 'max-w-5xl mx-auto px-4 mt-4 space-y-4' },
                // Score cards
                h('div', { className: 'grid grid-cols-3 gap-3' },
                    h('div', { className: 'bg-white border border-gray-200 rounded-xl p-4' },
                        h('div', { className: 'text-xs text-gray-500' }, cls.scoreNames?.bonus || '自在值'),
                        h('div', { className: 'font-mono text-2xl font-bold text-blue-600 mt-1' }, String(student.zizai))
                    ),
                    h('div', { className: 'bg-white border border-gray-200 rounded-xl p-4' },
                        h('div', { className: 'text-xs text-gray-500' }, '可用余额'),
                        h('div', { className: 'font-mono text-2xl font-bold text-green-600 mt-1' }, String(student.balance))
                    ),
                    h('div', { className: 'bg-white border border-gray-200 rounded-xl p-4' },
                        h('div', { className: 'text-xs text-gray-500' }, cls.scoreNames?.penalty || '不自在值'),
                        h('div', { className: 'font-mono text-2xl font-bold text-gray-700 mt-1' }, String(student.penalty))
                    )
                ),

                // 1. Feed
                visibleTab === 'feed' && feedData && h('div', { className: 'grid grid-cols-1 lg:grid-cols-3 gap-4' },
                    h('div', { className: 'lg:col-span-2 bg-white border border-gray-200 rounded-xl p-5 space-y-3' },
                        h('div', { className: 'flex items-center justify-between' },
                            h('h2', { className: 'text-lg font-bold text-gray-800' }, '本班公开动态'),
                            !feedData.publicPenaltyFeed && h('span', { className: 'text-xs px-2.5 py-1 rounded-full bg-amber-50 text-amber-700' }, '扣分公示已关闭（仅本人可见扣分）')
                        ),
                        (feedData.entries || []).length === 0
                            ? h('div', { className: 'text-sm text-gray-400 py-8 text-center' }, '暂无公开动态')
                            : h('div', { className: 'space-y-2' },
                                (feedData.entries || []).map((entry) => h('div', { key: entry.id, className: 'flex items-center justify-between p-3 rounded-lg border border-gray-200 bg-gray-50' },
                                    h('div', null,
                                        h('div', { className: 'text-sm font-semibold text-gray-800' }, `${entry.studentName} · ${entry.reason}`),
                                        h('div', { className: 'text-xs text-gray-500 mt-0.5' }, `${entry.category} · ${entry.operatorLabel} · ${formatDateTime(entry.eventTsMs)}`)
                                    ),
                                    h('span', { className: `font-mono font-bold text-base ${entry.val >= 0 ? 'text-green-600' : 'text-red-600'}` },
                                        entry.val >= 0 ? `+${entry.val}` : String(entry.val)
                                    )
                                ))
                            )
                    ),
                    h('div', { className: 'space-y-4' },
                        h('div', { className: 'bg-white border border-gray-200 rounded-xl p-4 space-y-2' },
                            h('h3', { className: 'font-bold text-gray-800 text-sm' }, '班主任通知'),
                            (feedData.teacherMessages || []).length === 0
                                ? h('div', { className: 'text-xs text-gray-400' }, '暂无通知')
                                : (feedData.teacherMessages || []).map((m, idx) => h('div', { key: m.id || idx, className: 'p-3 rounded-lg bg-blue-50 text-sm text-gray-800' }, m.content))
                        ),
                        h('div', { className: 'bg-white border border-gray-200 rounded-xl p-4 space-y-2' },
                            h('h3', { className: 'font-bold text-gray-800 text-sm' }, '每日格言'),
                            h('p', { className: 'text-sm text-gray-700 leading-relaxed' }, feedData.quoteOfToday)
                        )
                    )
                ),

                // 2. Personal Ledger
                visibleTab === 'ledger' && h('div', { className: 'bg-white border border-gray-200 rounded-xl p-5 space-y-4' },
                    h('div', { className: 'flex flex-wrap items-center justify-between gap-2' },
                        h('h2', { className: 'text-lg font-bold text-gray-800' }, '我的个人积分账单'),
                        h('select', {
                            value: ledgerCategoryFilter,
                            onChange: (e) => setLedgerCategoryFilter(e.target.value),
                            className: 'min-h-[44px] border border-gray-300 rounded-lg px-3 py-1.5 text-sm bg-white'
                        },
                            h('option', { value: 'all' }, '全部分类'),
                            (me.standardCategories || []).map((c) => h('option', { key: c, value: c }, c))
                        )
                    ),
                    filteredLedger.length === 0
                        ? h('div', { className: 'text-sm text-gray-400 py-8 text-center' }, '暂无积分记录')
                        : h('div', { className: 'space-y-2' },
                            filteredLedger.map((entry) => h('div', { key: entry.id, className: 'flex items-center justify-between p-3 rounded-lg border border-gray-200 bg-gray-50' },
                                h('div', null,
                                    h('div', { className: 'text-sm font-semibold text-gray-800' }, entry.reason),
                                    h('div', { className: 'text-xs text-gray-500 mt-0.5' }, `${entry.category} · ${entry.scene} · ${entry.operatorLabel} · ${formatDateTime(entry.eventTsMs)}`)
                                ),
                                h('div', { className: 'text-right' },
                                    h('div', { className: `font-mono font-bold text-base ${entry.val >= 0 ? 'text-green-600' : 'text-red-600'}` },
                                        entry.val >= 0 ? `+${entry.val}` : String(entry.val)
                                    ),
                                    entry.status !== 'applied' && h('div', { className: 'text-xs text-gray-400' }, entry.status)
                                )
                            ))
                        )
                ),

                // 3. Personal Exams (strictly own scores, protected by Device Data Firewall)
                visibleTab === 'exams' && h('div', { className: 'bg-white border border-gray-200 rounded-xl p-5 space-y-4' },
                    h('div', { className: 'flex items-center justify-between' },
                        h('h2', { className: 'text-lg font-bold text-gray-800' }, '我的考试成绩（仅本人平板可见）'),
                        h('span', { className: 'text-xs px-2.5 py-1 rounded-full bg-blue-50 text-blue-600' }, '成绩绝不上大屏')
                    ),
                    examData.blockedError
                        ? h('div', { className: 'p-4 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm' }, examData.blockedError)
                        : examData.exams.length === 0
                            ? h('div', { className: 'text-sm text-gray-400 py-8 text-center' }, '暂无个人考试成绩档案')
                            : h('div', { className: 'space-y-3' },
                                examData.exams.map((exam) => h('div', { key: exam.id, className: 'p-4 rounded-lg border border-gray-200 bg-gray-50 space-y-2' },
                                    h('div', { className: 'flex items-center justify-between' },
                                        h('div', { className: 'font-bold text-gray-800' }, exam.name),
                                        exam.examDate && h('div', { className: 'text-xs text-gray-500' }, exam.examDate)
                                    ),
                                    h('div', { className: 'grid grid-cols-2 sm:grid-cols-4 gap-2 text-sm' },
                                        Object.entries(exam.record || {}).filter(([, v]) => v != null && v !== '').map(([k, v]) =>
                                            h('div', { key: k, className: 'bg-white border border-gray-200 rounded px-3 py-2' },
                                                h('div', { className: 'text-xs text-gray-500' }, k),
                                                h('div', { className: 'font-mono font-bold text-gray-800' }, String(v))
                                            )
                                        )
                                    )
                                ))
                            )
                ),

                // 3.5 Growth Archive (Cross-semester/class, strictly no exam scores or whispers)
                visibleTab === 'growth' && h('div', { className: 'bg-white border border-gray-200 rounded-xl p-5 space-y-5' },
                    h('div', { className: 'flex flex-wrap items-center justify-between gap-2' },
                        h('h2', { className: 'text-lg font-bold text-gray-800' }, '我的综合素质成长档案'),
                        h('span', { className: 'text-xs px-2.5 py-1 rounded-full bg-blue-50 text-blue-700' }, '跨学期连续记录 · 不含考试成绩')
                    ),
                    growthData.blockedError
                        ? h('div', { className: 'p-4 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm' }, growthData.blockedError)
                        : growthData.error
                            ? h('div', { className: 'p-4 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-sm' }, growthData.error)
                            : !growthData.archive
                                ? h('div', { className: 'text-sm text-gray-400 py-8 text-center' }, '正在加载个人成长档案...')
                                : h('div', { className: 'space-y-5' },
                                    h('div', { className: 'grid grid-cols-2 sm:grid-cols-4 gap-3' },
                                        h('div', { className: 'p-3 rounded-lg bg-blue-50 border border-blue-100' },
                                            h('div', { className: 'text-xs text-blue-700' }, '正向激励累计'),
                                            h('div', { className: 'font-mono text-xl font-bold text-blue-900 mt-0.5' }, `+${growthData.archive.overview?.totalPositivePoints ?? 0}`)
                                        ),
                                        h('div', { className: 'p-3 rounded-lg bg-green-50 border border-green-100' },
                                            h('div', { className: 'text-xs text-green-700' }, '出勤率 / 准点率'),
                                            h('div', { className: 'font-mono text-xl font-bold text-green-900 mt-0.5' }, `${growthData.archive.attendance?.attendanceRate ?? 0}% / ${growthData.archive.attendance?.punctualRate ?? 0}%`)
                                        ),
                                        h('div', { className: 'p-3 rounded-lg bg-indigo-50 border border-indigo-100' },
                                            h('div', { className: 'text-xs text-indigo-700' }, '班委任职 / 悬赏任务'),
                                            h('div', { className: 'font-mono text-xl font-bold text-indigo-900 mt-0.5' }, `${growthData.archive.overview?.dutyCount ?? 0} / ${growthData.archive.overview?.completedTaskCount ?? 0}`)
                                        ),
                                        h('div', { className: 'p-3 rounded-lg bg-gray-50 border border-gray-200' },
                                            h('div', { className: 'text-xs text-gray-600' }, '跨班历程数'),
                                            h('div', { className: 'font-mono text-xl font-bold text-gray-800 mt-0.5' }, String(growthData.archive.classJourney?.length ?? 0))
                                        )
                                    ),
                                    h('div', { className: 'space-y-2' },
                                        h('h3', { className: 'text-sm font-bold text-gray-800' }, '综评五维成长指数'),
                                        h('div', { className: 'grid grid-cols-1 sm:grid-cols-5 gap-2.5' },
                                            (growthData.archive.dimensions || []).map((dim) => h('div', { key: dim.dimension, className: 'p-3 rounded-lg border border-gray-200 bg-gray-50 space-y-1.5' },
                                                h('div', { className: 'flex items-center justify-between text-xs font-bold text-gray-800' },
                                                    h('span', null, dim.dimension),
                                                    h('span', { className: 'font-mono text-blue-700' }, `${dim.score}分`)
                                                ),
                                                h('div', { className: 'w-full h-2 bg-gray-200 rounded-full overflow-hidden' },
                                                    h('div', { className: 'h-full bg-blue-600', style: { width: `${Math.min(100, Math.max(0, dim.score))}%` } })
                                                ),
                                                h('div', { className: 'text-[11px] text-gray-500' }, `正向 +${dim.positivePoints} · 净分 ${dim.netPoints}`)
                                            ))
                                        )
                                    ),
                                    h('div', { className: 'grid grid-cols-1 lg:grid-cols-2 gap-4' },
                                        h('div', { className: 'space-y-2' },
                                            h('h3', { className: 'text-sm font-bold text-gray-800' }, '七类成长分布与班务'),
                                            h('div', { className: 'grid grid-cols-2 gap-2' },
                                                (growthData.archive.categories || []).map((cat) => h('div', { key: cat.category, className: 'p-2.5 rounded-lg border border-gray-200 text-xs flex justify-between' },
                                                    h('span', { className: 'font-medium text-gray-800' }, cat.category),
                                                    h('span', { className: 'font-mono text-gray-600' }, `+${cat.positivePoints} / -${cat.negativePoints}`)
                                                ))
                                            ),
                                            (growthData.archive.tasksAndDuties?.duties || []).length > 0 && h('div', { className: 'p-3 rounded-lg bg-blue-50 text-xs text-blue-900' },
                                                '曾任/现任班委：',
                                                growthData.archive.tasksAndDuties.duties.map((d) => `${d.classTitle}·${d.roleName}`).join('、')
                                            )
                                        ),
                                        h('div', { className: 'space-y-2' },
                                            h('h3', { className: 'text-sm font-bold text-gray-800' }, '跨学期/跨班历程与荣誉高光'),
                                            (growthData.archive.classJourney || []).map((j) => h('div', { key: j.enrollmentId, className: 'p-2.5 rounded-lg border border-gray-200 text-xs flex justify-between' },
                                                h('span', null, `${j.classTitle}（${j.gradeLabel || '未标年级'} · ${j.status === 'active' ? '在籍' : '已归档'}）`),
                                                h('span', { className: 'font-mono text-green-700' }, `+${j.positivePoints} · ${j.ledgerCount}条`)
                                            )),
                                            (growthData.archive.honors || []).slice(0, 8).map((item) => h('div', { key: item.id, className: 'p-2.5 rounded-lg bg-gray-50 border border-gray-200 text-xs flex justify-between' },
                                                h('span', null, `[${item.dimension}] ${item.reason}`),
                                                h('span', { className: 'font-mono font-semibold text-green-600' }, `+${item.points}`)
                                            ))
                                        )
                                    )
                                )
                ),

                // 4. Interact (Treasure + Public Wall + Whispers + Pet)
                visibleTab === 'qiwu' && cls.qiwu?.length > 0 && h(window.QiwuPanel, {
                    key: student.enrollmentId, studentKeys: cls.qiwu, apiJson
                }),
                visibleTab === 'interact' && h('div', { className: 'space-y-4' },
                    interactFeedback && h('div', {
                        className: `p-3 rounded-lg border text-sm font-medium ${interactFeedback.ok ? 'bg-green-50 border-green-200 text-green-800' : 'bg-red-50 border-red-200 text-red-700'}`
                    }, interactFeedback.text),
                    h('div', { className: 'grid grid-cols-1 lg:grid-cols-2 gap-4' },
                        h('div', { className: 'bg-white border border-gray-200 rounded-xl p-5 space-y-3' },
                            h('h3', { className: 'font-bold text-gray-800' }, `藏宝阁（余额 ${treasureData.balance ?? student.balance} 分）`),
                            (treasureData.treasures || []).length === 0
                                ? h('div', { className: 'text-sm text-gray-400' }, '暂无上架宝物')
                                : h('div', { className: 'space-y-2 max-h-72 overflow-y-auto' },
                                    (treasureData.treasures || []).map((item) => h('div', { key: item.id, className: 'flex items-center justify-between p-3 rounded-lg border border-gray-200 bg-gray-50' },
                                        h('div', null,
                                            h('div', { className: 'font-semibold text-sm text-gray-800' }, `${item.name}（库存 ${item.stock}）`),
                                            h('div', { className: 'text-xs text-gray-500' }, `${item.currentPrice} 分 · 我的背包 ${item.ownedCount}`)
                                        ),
                                        h('button', {
                                            type: 'button',
                                            disabled: interactBusy || item.stock <= 0,
                                            onClick: () => handleRedeem(item.id),
                                            className: 'min-h-[44px] px-4 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:bg-gray-300 text-white text-sm font-medium'
                                        }, cls.qiwu?.includes('orders') ? '申请兑换' : '兑换')
                                    ))
                                )
                        ),
                        h('div', { className: 'bg-white border border-gray-200 rounded-xl p-5 space-y-3' },
                            h('h3', { className: 'font-bold text-gray-800' }, '班级公开留言墙（每日最多 3 条）'),
                            h('form', { onSubmit: handlePostPublicMessage, className: 'flex gap-2' },
                                h('input', {
                                    type: 'text',
                                    value: newMessageText,
                                    onChange: (e) => setNewMessageText(e.target.value),
                                    placeholder: '写一条正能量班级留言...',
                                    maxLength: 200,
                                    className: 'flex-1 min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-sm'
                                }),
                                h('button', {
                                    type: 'submit',
                                    disabled: interactBusy || !newMessageText.trim(),
                                    className: 'min-h-[44px] px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:bg-gray-300 text-white text-sm font-medium'
                                }, '发送')
                            ),
                            h('div', { className: 'space-y-2 max-h-56 overflow-y-auto' },
                                messagesData.map((m) => h('div', { key: m.id, className: 'p-3 rounded-lg bg-gray-50 border border-gray-200 text-sm' },
                                    h('div', { className: 'text-gray-800' }, m.content),
                                    h('div', { className: 'text-xs text-gray-500 mt-1 flex justify-between' },
                                        h('span', null, `${m.studentName || '同学'}${m.status === 'pending' ? '（待审核）' : m.status === 'rejected' ? '（未通过）' : ''}`),
                                        h('span', null, `${m.date || ''} ${m.time || ''}`)
                                    )
                                ))
                            )
                        ),
                        h('div', { className: 'bg-white border border-gray-200 rounded-xl p-5 space-y-3' },
                            h('h3', { className: 'font-bold text-gray-800' }, '给班主任的悄悄话（绝不上大屏）'),
                            whispersData.blockedError
                                ? h('div', { className: 'p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm' }, whispersData.blockedError)
                                : h('div', { className: 'space-y-3' },
                                    h('form', { onSubmit: handlePostWhisper, className: 'flex gap-2' },
                                        h('input', {
                                            type: 'text',
                                            value: newWhisperText,
                                            onChange: (e) => setNewWhisperText(e.target.value),
                                            placeholder: '写给班主任的私密留言...',
                                            maxLength: 500,
                                            className: 'flex-1 min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-sm'
                                        }),
                                        h('button', {
                                            type: 'submit',
                                            disabled: interactBusy || !newWhisperText.trim(),
                                            className: 'min-h-[44px] px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:bg-gray-300 text-white text-sm font-medium'
                                        }, '私密发送')
                                    ),
                                    h('div', { className: 'space-y-2 max-h-56 overflow-y-auto' },
                                        whispersData.whispers.map((w) => h('div', { key: w.id, className: 'p-3 rounded-lg bg-gray-50 border border-gray-200 text-sm space-y-1.5' },
                                            h('div', { className: 'text-gray-800' }, w.content),
                                            w.teacherReply && h('div', { className: 'p-2 rounded bg-blue-50 text-blue-800 text-xs' }, `班主任回复：${w.teacherReply}`)
                                        ))
                                    )
                                )
                        ),
                        petData.enabled && petData.pet && h('div', { className: 'bg-white border border-gray-200 rounded-xl p-5 space-y-3' },
                            h('h3', { className: 'font-bold text-gray-800' }, `我的班级宠物 · ${petData.pet.nickname} (Lv.${petData.pet.level})`),
                            h('div', { className: 'grid grid-cols-3 gap-2 text-xs text-center' },
                                h('div', { className: 'p-2 rounded bg-gray-50 border border-gray-200' }, `快乐 ${petData.pet.happiness}`),
                                h('div', { className: 'p-2 rounded bg-gray-50 border border-gray-200' }, `健康 ${petData.pet.health}`),
                                h('div', { className: 'p-2 rounded bg-gray-50 border border-gray-200' }, `精力 ${petData.pet.energy}`)
                            ),
                            !petData.pet.hatchedAt
                                ? h('button', {
                                    type: 'button',
                                    disabled: interactBusy,
                                    onClick: () => handlePetCare('hatch'),
                                    className: 'min-h-[44px] w-full rounded-lg bg-blue-600 text-white text-sm font-semibold'
                                }, '孵化宠物蛋')
                                : h('div', { className: 'flex flex-wrap gap-2' },
                                    (petData.pet.shopItems || []).map((it) => h('button', {
                                        key: it.id,
                                        type: 'button',
                                        disabled: interactBusy,
                                        onClick: () => handlePetCare('buy', it.id),
                                        className: 'min-h-[44px] px-3 py-1.5 rounded-lg border border-gray-200 bg-gray-50 hover:bg-blue-50 text-sm font-medium'
                                    }, `${it.name} (${it.price}分)`))
                                )
                        )
                    )
                ),

                // 5. Officer Workbench
                visibleTab === 'officer' && activeRole && cls.tabletOfficerEnabled !== false && h('div', { className: 'bg-white border border-gray-200 rounded-xl p-5 space-y-4' },
                    h('div', { className: 'flex flex-wrap items-center justify-between gap-2' },
                        h('h2', { className: 'text-lg font-bold text-gray-800' }, '班委工作台（平板登记）'),
                        h('span', { className: 'text-xs font-mono text-gray-500' }, `今日剩余额度 ${activeRole.remainingToday} / ${activeRole.capabilities?.dailyLimit}`)
                    ),
                    officerFeedback && h('div', {
                        className: `p-3 rounded-lg border text-sm font-medium ${officerFeedback.ok ? 'bg-green-50 border-green-200 text-green-800' : 'bg-red-50 border-red-200 text-red-700'}`
                    }, officerFeedback.text),
                    h('form', { onSubmit: handleOfficerPointsSubmit, className: 'space-y-4' },
                        me.roles.length > 1 && h('div', { className: 'flex flex-wrap gap-2' },
                            me.roles.map((r) => h('button', {
                                key: r.id,
                                type: 'button',
                                onClick: () => {
                                    setSelectedRoleId(r.id);
                                    setOfficerCategory(r.capabilities?.allowedCategories?.[0] || '纪律');
                                    setOfficerScene(r.capabilities?.allowedScenes?.[0] || '班级');
                                },
                                className: `min-h-[44px] px-3 py-2 rounded-lg border text-sm font-medium ${activeRole.id === r.id ? 'bg-blue-50 border-blue-500 text-blue-700' : 'bg-white border-gray-200 text-gray-700'}`
                            }, `${r.name}${r.approvalRequired ? '（需审核）' : ''}`))
                        ),
                        h('input', {
                            type: 'text',
                            value: officerSearch,
                            onChange: (e) => setOfficerSearch(e.target.value),
                            placeholder: '搜索同学姓名...',
                            className: 'w-full min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-sm'
                        }),
                        h('div', { className: 'grid grid-cols-3 sm:grid-cols-6 gap-2 max-h-48 overflow-y-auto' },
                            (me.roster || [])
                                .filter((s) => !officerSearch.trim() || s.name.includes(officerSearch.trim()))
                                .map((s) => {
                                    const isSelf = s.enrollmentId === student.enrollmentId && !activeRole.capabilities?.allowSelfAdjust;
                                    const selected = officerSelectedIds.includes(s.enrollmentId);
                                    return h('button', {
                                        key: s.enrollmentId,
                                        type: 'button',
                                        disabled: isSelf,
                                        onClick: () => setOfficerSelectedIds((prev) => prev.includes(s.enrollmentId) ? prev.filter((id) => id !== s.enrollmentId) : [...prev, s.enrollmentId]),
                                        className: `min-h-[44px] rounded-lg border px-2.5 py-2 text-sm font-medium ${isSelf ? 'bg-gray-100 text-gray-400 cursor-not-allowed' : selected ? 'bg-blue-600 border-blue-600 text-white' : 'bg-white border-gray-200 text-gray-800'}`
                                    }, isSelf ? `${s.name}(本人)` : s.name);
                                })
                        ),
                        h('div', { className: 'grid grid-cols-2 sm:grid-cols-4 gap-3' },
                            h('input', {
                                type: 'number',
                                step: '0.5',
                                min: activeRole.capabilities?.minDelta,
                                max: activeRole.capabilities?.maxDelta,
                                value: officerDelta,
                                onChange: (e) => setOfficerDelta(e.target.value),
                                className: 'min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-sm'
                            }),
                            h('select', {
                                value: officerCategory,
                                onChange: (e) => setOfficerCategory(e.target.value),
                                className: 'min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white'
                            }, (activeRole.capabilities?.allowedCategories || []).map((c) => h('option', { key: c, value: c }, c))),
                            h('select', {
                                value: officerScene,
                                onChange: (e) => setOfficerScene(e.target.value),
                                className: 'min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white'
                            }, (activeRole.capabilities?.allowedScenes || []).map((sc) => h('option', { key: sc, value: sc }, sc))),
                            h('input', {
                                type: 'text',
                                value: officerReason,
                                onChange: (e) => setOfficerReason(e.target.value),
                                placeholder: '原因说明',
                                maxLength: 120,
                                className: 'min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-sm'
                            })
                        ),
                        h('button', {
                            type: 'submit',
                            disabled: officerBusy || officerSelectedIds.length === 0 || !officerReason.trim(),
                            className: 'w-full min-h-[48px] rounded-lg bg-blue-600 hover:bg-blue-700 disabled:bg-gray-300 text-white font-semibold'
                        }, officerBusy ? '提交中...' : activeRole.approvalRequired ? '提交至教师待审池' : '确认登记（平板登记）')
                    ),
                    officerCustomRegisters.length > 0 && activeCustomRegister && h('form', {
                        onSubmit: handleOfficerCustomRegisterSubmit,
                        className: 'pt-4 border-t border-gray-100 space-y-3'
                    },
                        h('div', { className: 'flex flex-wrap items-center justify-between gap-2' },
                            h('h3', { className: 'text-sm font-bold text-indigo-800' }, '自定义登记快捷工作台（授权投射）'),
                            h('span', { className: 'text-xs text-gray-500' }, `已选 ${officerCustomSelectedIds.length} 人`)
                        ),
                        h('div', { className: 'grid grid-cols-1 sm:grid-cols-3 gap-2.5' },
                            h('select', {
                                value: activeCustomRegister.key,
                                onChange: (e) => {
                                    const nextKey = e.target.value;
                                    setOfficerCustomKey(nextKey);
                                    const nextDef = officerCustomRegisters.find((r) => r.key === nextKey);
                                    setOfficerCustomOption(nextDef?.options?.[0] || '');
                                },
                                className: 'min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white'
                            }, officerCustomRegisters.map((reg) => h('option', { key: reg.key, value: reg.key }, `${reg.label} (${reg.recorder?.officerRole || '班委'})`))),
                            h('select', {
                                value: officerCustomOption,
                                onChange: (e) => setOfficerCustomOption(e.target.value),
                                className: 'min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white'
                            }, (activeCustomRegister.options || []).map((opt) => h('option', { key: opt, value: opt }, opt))),
                            h('input', {
                                type: 'text',
                                value: officerCustomNote,
                                onChange: (e) => setOfficerCustomNote(e.target.value),
                                placeholder: '备注（可选）',
                                maxLength: 100,
                                className: 'min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-sm'
                            })
                        ),
                        h('div', { className: 'grid grid-cols-3 sm:grid-cols-6 gap-2 max-h-40 overflow-y-auto' },
                            (me.roster || [])
                                .filter((s) => !officerSearch.trim() || s.name.includes(officerSearch.trim()))
                                .map((s) => {
                                    const selected = officerCustomSelectedIds.includes(s.enrollmentId);
                                    return h('button', {
                                        key: s.enrollmentId,
                                        type: 'button',
                                        onClick: () => setOfficerCustomSelectedIds((prev) => (
                                            prev.includes(s.enrollmentId)
                                                ? prev.filter((id) => id !== s.enrollmentId)
                                                : [...prev, s.enrollmentId]
                                        )),
                                        className: `min-h-[42px] rounded-lg border px-2.5 py-1.5 text-sm font-medium ${selected ? 'bg-indigo-600 border-indigo-600 text-white' : 'bg-white border-gray-200 text-gray-800'}`
                                    }, s.name);
                                })
                        ),
                        h('button', {
                            type: 'submit',
                            disabled: officerCustomBusy || officerCustomSelectedIds.length === 0 || !officerCustomOption,
                            className: 'w-full min-h-[44px] rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:bg-gray-300 text-white font-semibold text-sm'
                        }, officerCustomBusy ? '提交中...' : `提交「${activeCustomRegister.label}」登记（平板登记）`)
                    ),
                    h('div', { className: 'pt-3 border-t border-gray-100 space-y-2' },
                        h('h3', { className: 'text-sm font-bold text-gray-700' }, '我提交的登记记录'),
                        officerLogs.map((log) => h('div', { key: log.id, className: 'flex items-center justify-between px-3 py-2 rounded-lg bg-gray-50 border border-gray-200 text-sm' },
                            h('span', null, `${log.studentName} · ${log.reason}（${log.status === 'pending_approval' ? '待审核' : log.status === 'rejected' ? '已驳回' : log.status === 'reverted' ? '已撤回' : '已生效'}）`),
                            h('span', { className: 'font-mono font-bold' }, log.val >= 0 ? `+${log.val}` : String(log.val))
                        ))
                    )
                ),

                // 6. Account & Change PIN
                visibleTab === 'account' && h('div', { className: 'bg-white border border-gray-200 rounded-xl p-5 max-w-md space-y-4' },
                    h('h2', { className: 'text-lg font-bold text-gray-800' }, '修改个人 PIN 码'),
                    pinFeedback && h('div', {
                        className: `p-3 rounded-lg border text-sm ${pinFeedback.ok ? 'bg-green-50 border-green-200 text-green-800' : 'bg-red-50 border-red-200 text-red-700'}`
                    }, pinFeedback.text),
                    h('form', { onSubmit: handleChangePin, className: 'space-y-3' },
                        student.hasPin && h('input', {
                            type: 'password',
                            inputMode: 'numeric',
                            maxLength: 6,
                            value: currentPin,
                            onChange: (e) => setCurrentPin(e.target.value.replace(/\D/g, '').slice(0, 6)),
                            placeholder: '当前 PIN 码',
                            className: 'w-full min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-sm'
                        }),
                        h('input', {
                            type: 'password',
                            inputMode: 'numeric',
                            maxLength: 6,
                            value: newPin,
                            onChange: (e) => setNewPin(e.target.value.replace(/\D/g, '').slice(0, 6)),
                            placeholder: '新 PIN 码（4~6 位数字）',
                            className: 'w-full min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-sm'
                        }),
                        h('input', {
                            type: 'password',
                            inputMode: 'numeric',
                            maxLength: 6,
                            value: confirmPin,
                            onChange: (e) => setConfirmPin(e.target.value.replace(/\D/g, '').slice(0, 6)),
                            placeholder: '确认新 PIN 码',
                            className: 'w-full min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-sm'
                        }),
                        h('button', {
                            type: 'submit',
                            className: 'w-full min-h-[44px] rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-semibold text-sm'
                        }, '保存新 PIN 码')
                    )
                )
            ),
            window.ClassManagerGitHubEntry && window.ClassManagerGitHubEntry.renderSystemFooter(h, {
                runtime: me.runtime || classesInfo?.runtime || null,
                className: 'max-w-5xl mx-auto px-4 mt-8'
            })
        );
    }

    const root = ReactDOM.createRoot(document.getElementById('root'));
    root.render(h(StudentApp));
})();
