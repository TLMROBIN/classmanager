(function () {
    const h = React.createElement;
    const { useState, useEffect, useRef, useMemo, useCallback } = React;

    const TERMINAL_MODE_LABELS = {
        kiosk_only: '纯一体机模式',
        tablet_first: '平板协同模式',
        hybrid: '双端混合模式'
    };

    const parseTestSessionParam = () => {
        try {
            return new URLSearchParams(window.location.search).get('testSession') || '';
        } catch (_) {
            return '';
        }
    };

    const formatClock = (ms) => {
        const d = new Date(ms || Date.now());
        const pad = (n) => String(n).padStart(2, '0');
        return {
            time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
            seconds: pad(d.getSeconds()),
            date: `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 周${['日', '一', '二', '三', '四', '五', '六'][d.getDay()]}`
        };
    };

    const formatEventTime = (ms) => {
        if (!ms) return '';
        const d = new Date(ms);
        const pad = (n) => String(n).padStart(2, '0');
        return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    };

    const createIdempotencyKey = (prefix) => (
        `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
    );

    const buildHeaders = (extra = {}) => {
        const testSession = parseTestSessionParam();
        return {
            ...(testSession ? { 'X-Test-Session': testSession } : {}),
            ...extra
        };
    };

    const apiJson = async (url, options = {}) => {
        const headers = buildHeaders(options.headers || {});
        let body = options.body;
        if (body !== undefined && typeof body !== 'string') {
            headers['Content-Type'] = 'application/json';
            body = JSON.stringify(body);
        }
        const res = await fetch(url, {
            method: options.method || 'GET',
            headers,
            body,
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
    };

    const PinKeypad = ({ value, onChange, onSubmit, submitLabel = '确认解锁', disabled = false }) => {
        const digits = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '清空', '0', '退格'];
        const handleKey = (key) => {
            if (disabled) return;
            if (key === '清空') {
                onChange('');
                return;
            }
            if (key === '退格') {
                onChange(value.slice(0, -1));
                return;
            }
            if (value.length < 6) {
                onChange(value + key);
            }
        };

        return h('div', { className: 'space-y-3' },
            h('div', { className: 'flex items-center justify-between border border-gray-200 rounded-lg px-4 py-3 bg-gray-50' },
                h('span', { className: 'text-sm text-gray-500' }, '个人 PIN 码'),
                h('span', { className: 'font-mono text-xl tracking-widest text-gray-800' }, value ? '●'.repeat(value.length) : '未输入')
            ),
            h('div', { className: 'grid grid-cols-3 gap-2' },
                digits.map((d) => h('button', {
                    key: d,
                    type: 'button',
                    onClick: () => handleKey(d),
                    className: 'min-h-[48px] rounded-lg border border-gray-200 bg-white hover:bg-gray-50 active:bg-gray-100 text-base font-medium text-gray-800 transition'
                }, d))
            ),
            h('button', {
                type: 'button',
                disabled: disabled || value.length < 4,
                onClick: onSubmit,
                className: 'w-full min-h-[48px] rounded-lg bg-blue-600 hover:bg-blue-700 disabled:bg-gray-300 text-white font-semibold text-base transition'
            }, submitLabel)
        );
    };

    function KioskApp() {
        const [loading, setLoading] = useState(true);
        const [paired, setPaired] = useState(false);
        const [state, setState] = useState(null);
        const [pairCode, setPairCode] = useState('');
        const [pairDeviceName, setPairDeviceName] = useState('教室一体机');
        const [pairError, setPairError] = useState('');
        const [pairBusy, setPairBusy] = useState(false);

        const [nowMs, setNowMs] = useState(Date.now());
        const [activeSlideIdx, setActiveSlideIdx] = useState(0);
        const [paused, setPaused] = useState(false);
        const [sseStatus, setSseStatus] = useState('connecting');
        const [honorPopup, setHonorPopup] = useState(null);

        // Drawers: null | 'checkin' | 'officer' | 'self_service'
        const [activeDrawer, setActiveDrawer] = useState(null);
        const [checkInSearch, setCheckInSearch] = useState('');
        const [checkInReceipt, setCheckInReceipt] = useState(null);
        const [checkInError, setCheckInError] = useState('');
        const [checkInBusy, setCheckInBusy] = useState('');

        // In-memory actor session (never persisted to cookie/storage)
        const actorTokenRef = useRef(null);
        const [actorSession, setActorSession] = useState(null);
        const [actorIdleSecLeft, setActorIdleSecLeft] = useState(0);
        const [unlockEnrollmentId, setUnlockEnrollmentId] = useState('');
        const [unlockPin, setUnlockPin] = useState('');
        const [unlockError, setUnlockError] = useState('');
        const [unlockBusy, setUnlockBusy] = useState(false);
        const [pinRotateRequired, setPinRotateRequired] = useState(false);
        const [rotateNewPin, setRotateNewPin] = useState('');
        const [rotateConfirmPin, setRotateConfirmPin] = useState('');
        const [rotateBusy, setRotateBusy] = useState(false);
        const [rotateError, setRotateError] = useState('');

        // Officer workspace state
        const [officerTab, setOfficerTab] = useState('points');
        const [selectedRoleId, setSelectedRoleId] = useState('');
        const [officerSearch, setOfficerSearch] = useState('');
        const [officerGroupFilter, setOfficerGroupFilter] = useState('all');
        const [selectedStudentIds, setSelectedStudentIds] = useState([]);
        const [pointDelta, setPointDelta] = useState(1);
        const [pointCategory, setPointCategory] = useState('');
        const [pointScene, setPointScene] = useState('班级');
        const [pointReason, setPointReason] = useState('');
        const [officerFeedback, setOfficerFeedback] = useState(null);
        const [officerBusy, setOfficerBusy] = useState(false);
        const [officerLogs, setOfficerLogs] = useState([]);
        const [rollCallStatuses, setRollCallStatuses] = useState({});
        const [officerCustomRegisters, setOfficerCustomRegisters] = useState([]);
        const [customRegisterKey, setCustomRegisterKey] = useState('');
        const [customRegisterOption, setCustomRegisterOption] = useState('');
        const [customRegisterNote, setCustomRegisterNote] = useState('');

        // Self-service state
        const [selfData, setSelfData] = useState(null);
        const [selfFeedback, setSelfFeedback] = useState(null);
        const [selfBusy, setSelfBusy] = useState(false);

        const popupTimerRef = useRef(null);

        const fetchKioskState = useCallback(async () => {
            const res = await apiJson('/api/kiosk/state');
            if (res.status === 401) {
                setPaired(false);
                setState(null);
                setLoading(false);
                return;
            }
            if (res.ok && res.data?.success) {
                setPaired(true);
                setState(res.data);
                setLoading(false);
            } else {
                setLoading(false);
            }
        }, []);

        useEffect(() => {
            fetchKioskState();
            const clockTimer = setInterval(() => setNowMs(Date.now()), 1000);
            const fallbackSync = setInterval(() => {
                if (paired) fetchKioskState();
            }, 60000);
            return () => {
                clearInterval(clockTimer);
                clearInterval(fallbackSync);
            };
        }, [fetchKioskState, paired]);

        // SSE connection
        useEffect(() => {
            if (!paired) return undefined;
            const testSession = parseTestSessionParam();
            const url = testSession
                ? `/api/kiosk/events?testSession=${encodeURIComponent(testSession)}`
                : '/api/kiosk/events';
            const source = new EventSource(url);

            source.addEventListener('connected', () => setSseStatus('connected'));
            source.addEventListener('open', () => setSseStatus('connected'));
            source.addEventListener('error', () => setSseStatus('reconnecting'));
            source.addEventListener('state_update', () => {
                fetchKioskState();
            });
            source.addEventListener('honor_popup', (ev) => {
                try {
                    const popup = JSON.parse(ev.data || '{}');
                    setHonorPopup(popup);
                    if (popupTimerRef.current) clearTimeout(popupTimerRef.current);
                    popupTimerRef.current = setTimeout(() => {
                        setHonorPopup(null);
                    }, Number(popup.durationMs) || 5000);
                } catch (_) {}
                fetchKioskState();
            });

            return () => {
                source.close();
                if (popupTimerRef.current) clearTimeout(popupTimerRef.current);
            };
        }, [paired, fetchKioskState]);

        const enabledSlides = useMemo(() => {
            const list = Array.isArray(state?.class?.playlist) ? state.class.playlist : [];
            const enabled = list.filter((s) => s.enabled !== false);
            return enabled.length > 0 ? enabled : [{ id: 'honor', title: '荣誉与成长榜', durationSec: 12 }];
        }, [state]);

        const currentSlide = enabledSlides[activeSlideIdx % enabledSlides.length] || enabledSlides[0];

        // Auto-rotate carousel
        useEffect(() => {
            if (!paired || paused || activeDrawer || enabledSlides.length <= 1) return undefined;
            const durationMs = Math.max(5, Number(currentSlide?.durationSec) || 12) * 1000;
            const timer = setTimeout(() => {
                setActiveSlideIdx((prev) => (prev + 1) % enabledSlides.length);
            }, durationMs);
            return () => clearTimeout(timer);
        }, [paired, paused, activeDrawer, activeSlideIdx, enabledSlides, currentSlide]);

        const lockActorSession = useCallback((useKeepalive = false) => {
            const tok = actorTokenRef.current;
            actorTokenRef.current = null;
            setActorSession(null);
            setActorIdleSecLeft(0);
            setUnlockPin('');
            setUnlockError('');
            setPinRotateRequired(false);
            setRotateNewPin('');
            setRotateConfirmPin('');
            setRotateError('');
            setSelfData(null);
            setOfficerFeedback(null);
            setSelfFeedback(null);
            setOfficerCustomRegisters([]);
            setCustomRegisterKey('');
            setCustomRegisterOption('');
            setCustomRegisterNote('');
            if (!tok) return;
            try {
                fetch('/api/kiosk/actor/lock', {
                    method: 'POST',
                    keepalive: useKeepalive,
                    headers: buildHeaders({
                        'Content-Type': 'application/json',
                        'X-Kiosk-Actor-Token': tok
                    }),
                    body: JSON.stringify({ actorToken: tok })
                }).catch(() => {});
            } catch (_) {}
        }, []);

        const touchOfficerTimer = useCallback(() => {
            setActorSession((prev) => {
                if (!prev || prev.scope !== 'officer') return prev;
                setActorIdleSecLeft(Math.ceil((prev.idleTimeoutMs || 90000) / 1000));
                return prev;
            });
        }, []);

        // Countdown & auto-lock on timeout / tab hide / unload
        useEffect(() => {
            if (!actorSession) return undefined;
            const timer = setInterval(() => {
                setActorIdleSecLeft((prev) => {
                    if (prev <= 1) {
                        lockActorSession(false);
                        return 0;
                    }
                    return prev - 1;
                });
            }, 1000);

            const handleVisibility = () => {
                if (document.visibilityState === 'hidden') {
                    lockActorSession(true);
                }
            };
            const handleUnload = () => lockActorSession(true);

            document.addEventListener('visibilitychange', handleVisibility);
            window.addEventListener('beforeunload', handleUnload);
            return () => {
                clearInterval(timer);
                document.removeEventListener('visibilitychange', handleVisibility);
                window.removeEventListener('beforeunload', handleUnload);
            };
        }, [actorSession, lockActorSession]);

        const closeDrawer = () => {
            if (actorSession) lockActorSession(false);
            setActiveDrawer(null);
            setCheckInReceipt(null);
            setCheckInError('');
            setUnlockEnrollmentId('');
            setUnlockPin('');
            setUnlockError('');
            setPinRotateRequired(false);
            setRotateNewPin('');
            setRotateConfirmPin('');
            setRotateError('');
        };

        const handlePair = async (e) => {
            if (e) e.preventDefault();
            setPairError('');
            setPairBusy(true);
            try {
                const res = await apiJson('/api/kiosk/pair', {
                    method: 'POST',
                    body: { code: pairCode.trim(), deviceName: pairDeviceName.trim() }
                });
                if (!res.ok) {
                    setPairError(res.data?.error || '配对失败，请核对 6 位配对码');
                } else {
                    setPairCode('');
                    await fetchKioskState();
                }
            } catch (_) {
                setPairError('网络异常，请重试');
            } finally {
                setPairBusy(false);
            }
        };

        const handleCheckIn = async (studentName) => {
            setCheckInBusy(studentName);
            setCheckInError('');
            setCheckInReceipt(null);
            try {
                const res = await apiJson('/api/kiosk/attendance/check-in', {
                    method: 'POST',
                    body: { studentName }
                });
                if (!res.ok) {
                    setCheckInError(res.data?.error || '打卡失败');
                } else {
                    setCheckInReceipt(res.data.checkIn);
                    await fetchKioskState();
                }
            } catch (_) {
                setCheckInError('网络请求失败');
            } finally {
                setCheckInBusy('');
            }
        };

        const loadOfficerLogs = async (tok) => {
            const res = await apiJson('/api/kiosk/officer/my-logs', {
                headers: { 'X-Kiosk-Actor-Token': tok }
            });
            if (res.status === 401) {
                lockActorSession(false);
                return;
            }
            if (res.ok && res.data?.success) {
                setOfficerLogs(res.data.entries || []);
            }
        };

        const loadOfficerCustomRegisters = async (tok) => {
            const res = await apiJson('/api/kiosk/officer/custom-registers', {
                headers: { 'X-Kiosk-Actor-Token': tok }
            });
            if (res.status === 401) {
                lockActorSession(false);
                return;
            }
            if (res.ok && res.data?.success) {
                const regs = Array.isArray(res.data.registers) ? res.data.registers : [];
                setOfficerCustomRegisters(regs);
                if (regs.length > 0) {
                    setCustomRegisterKey((prevKey) => {
                        const matched = regs.find((r) => r.key === prevKey) || regs[0];
                        setCustomRegisterOption((prevOpt) => (
                            (matched.options || []).includes(prevOpt) ? prevOpt : (matched.options?.[0] || '')
                        ));
                        return matched.key;
                    });
                } else {
                    setCustomRegisterKey('');
                    setCustomRegisterOption('');
                }
            } else {
                setOfficerCustomRegisters([]);
            }
        };

        const loadSelfServiceData = async (tok) => {
            const res = await apiJson('/api/kiosk/self-service/me', {
                headers: { 'X-Kiosk-Actor-Token': tok }
            });
            if (res.status === 401) {
                lockActorSession(false);
                return;
            }
            if (res.ok && res.data?.success) {
                setSelfData(res.data);
            }
        };

        const handleUnlockActor = async (overridePin = null) => {
            const effectivePin = typeof overridePin === 'string' ? overridePin : unlockPin;
            if (!unlockEnrollmentId || effectivePin.length < 4) return;
            setUnlockBusy(true);
            setUnlockError('');
            const scope = activeDrawer === 'self_service' ? 'self_service' : 'officer';
            try {
                const res = await apiJson('/api/kiosk/actor/unlock', {
                    method: 'POST',
                    body: {
                        enrollmentId: unlockEnrollmentId,
                        pin: effectivePin,
                        scope
                    }
                });
                if (!res.ok || !res.data?.actorToken) {
                    if (res.status === 403 && res.data?.code === 'PIN_CHANGE_REQUIRED') {
                        setPinRotateRequired(true);
                        setRotateNewPin('');
                        setRotateConfirmPin('');
                        setRotateError('');
                        setUnlockError('');
                        return;
                    }
                    setUnlockError(res.data?.error || 'PIN 码验证失败');
                    setUnlockPin('');
                    return;
                }
                actorTokenRef.current = res.data.actorToken;
                setPinRotateRequired(false);
                setRotateNewPin('');
                setRotateConfirmPin('');
                setRotateError('');
                const sessionInfo = {
                    scope,
                    student: res.data.student,
                    roles: res.data.roles || [],
                    idleTimeoutMs: res.data.idleTimeoutMs
                };
                setActorSession(sessionInfo);
                setActorIdleSecLeft(Math.ceil((res.data.idleTimeoutMs || 30000) / 1000));
                setUnlockPin('');

                if (scope === 'officer') {
                    const firstRole = sessionInfo.roles[0];
                    setSelectedRoleId(firstRole?.id || '');
                    setPointCategory(firstRole?.capabilities?.allowedCategories?.[0] || '纪律');
                    setPointScene(firstRole?.capabilities?.allowedScenes?.[0] || '班级');
                    setSelectedStudentIds([]);
                    setOfficerTab('points');
                    await Promise.all([
                        loadOfficerLogs(res.data.actorToken),
                        loadOfficerCustomRegisters(res.data.actorToken)
                    ]);
                } else {
                    await loadSelfServiceData(res.data.actorToken);
                }
            } catch (_) {
                setUnlockError('解锁失败，请重试');
            } finally {
                setUnlockBusy(false);
            }
        };

        const handleKioskRotatePin = async (e) => {
            if (e) e.preventDefault();
            if (!unlockEnrollmentId || !unlockPin) return;
            setRotateError('');
            if (!/^\d{4,6}$/.test(rotateNewPin)) {
                setRotateError('新 PIN 码必须为 4~6 位数字');
                return;
            }
            if (rotateNewPin !== rotateConfirmPin) {
                setRotateError('两次输入的新 PIN 码不一致');
                return;
            }
            setRotateBusy(true);
            try {
                const changeRes = await apiJson('/api/kiosk/actor/change-pin', {
                    method: 'POST',
                    body: {
                        enrollmentId: unlockEnrollmentId,
                        currentPin: unlockPin,
                        newPin: rotateNewPin
                    }
                });
                if (!changeRes.ok) {
                    setRotateError(changeRes.data?.error || '修改 PIN 码失败');
                    return;
                }
                const nextPin = rotateNewPin;
                setPinRotateRequired(false);
                setRotateNewPin('');
                setRotateConfirmPin('');
                setUnlockPin(nextPin);
                await handleUnlockActor(nextPin);
            } catch (_) {
                setRotateError('修改 PIN 码失败，请重试');
            } finally {
                setRotateBusy(false);
            }
        };

        const activeRole = useMemo(() => {
            if (!actorSession || actorSession.scope !== 'officer') return null;
            return (actorSession.roles || []).find((r) => r.id === selectedRoleId) || actorSession.roles?.[0] || null;
        }, [actorSession, selectedRoleId]);

        const handleOfficerPointsSubmit = async (e) => {
            e.preventDefault();
            if (!actorTokenRef.current || !activeRole) return;
            touchOfficerTimer();
            setOfficerBusy(true);
            setOfficerFeedback(null);
            try {
                const res = await apiJson('/api/kiosk/officer/points/adjust', {
                    method: 'POST',
                    headers: {
                        'X-Kiosk-Actor-Token': actorTokenRef.current,
                        'Idempotency-Key': createIdempotencyKey('kk_off')
                    },
                    body: {
                        roleId: activeRole.id,
                        targetEnrollmentIds: selectedStudentIds,
                        delta: Number(pointDelta),
                        category: pointCategory || activeRole.capabilities?.allowedCategories?.[0] || '纪律',
                        scene: pointScene || activeRole.capabilities?.allowedScenes?.[0] || '班级',
                        reason: pointReason.trim()
                    }
                });
                if (res.status === 401) {
                    lockActorSession(false);
                    setUnlockError('超时已自动锁屏，请重新输入 PIN');
                    return;
                }
                if (!res.ok) {
                    setOfficerFeedback({ ok: false, text: res.data?.error || '登记失败' });
                    return;
                }
                setOfficerFeedback({
                    ok: true,
                    text: res.data.queuedForApproval
                        ? `已提交 ${selectedStudentIds.length} 条记录进入教师待审池`
                        : `已生效！共登记 ${selectedStudentIds.length} 位同学`
                });
                setSelectedStudentIds([]);
                setPointReason('');
                await Promise.all([loadOfficerLogs(actorTokenRef.current), fetchKioskState()]);
            } catch (_) {
                setOfficerFeedback({ ok: false, text: '提交失败，请重试' });
            } finally {
                setOfficerBusy(false);
            }
        };

        const activeCustomRegister = useMemo(() => (
            officerCustomRegisters.find((r) => r.key === customRegisterKey) || officerCustomRegisters[0] || null
        ), [officerCustomRegisters, customRegisterKey]);

        const handleOfficerCustomRegisterSubmit = async (e) => {
            e.preventDefault();
            if (!actorTokenRef.current || !activeCustomRegister || !customRegisterOption || selectedStudentIds.length === 0) return;
            touchOfficerTimer();
            setOfficerBusy(true);
            setOfficerFeedback(null);
            try {
                const res = await apiJson(`/api/kiosk/officer/custom-registers/${encodeURIComponent(activeCustomRegister.key)}/record`, {
                    method: 'POST',
                    headers: {
                        'X-Kiosk-Actor-Token': actorTokenRef.current,
                        'Idempotency-Key': createIdempotencyKey('kk_cr')
                    },
                    body: {
                        enrollmentIds: selectedStudentIds,
                        option: customRegisterOption,
                        note: customRegisterNote.trim() || undefined
                    }
                });
                if (res.status === 401) {
                    lockActorSession(false);
                    setUnlockError('超时已自动锁屏，请重新输入 PIN');
                    return;
                }
                if (!res.ok) {
                    setOfficerFeedback({ ok: false, text: res.data?.error || '自定义登记失败' });
                    return;
                }
                setOfficerFeedback({
                    ok: true,
                    text: res.data.queuedForApproval
                        ? `已提交 ${selectedStudentIds.length} 条「${activeCustomRegister.label}」至教师待审池`
                        : `已完成 ${selectedStudentIds.length} 位同学「${activeCustomRegister.label} · ${customRegisterOption}」登记（一体机登记）`
                });
                setSelectedStudentIds([]);
                setCustomRegisterNote('');
                await Promise.all([loadOfficerLogs(actorTokenRef.current), fetchKioskState()]);
            } catch (_) {
                setOfficerFeedback({ ok: false, text: '提交失败，请重试' });
            } finally {
                setOfficerBusy(false);
            }
        };

        const handleOfficerAttendanceSubmit = async () => {
            if (!actorTokenRef.current) return;
            touchOfficerTimer();
            const items = Object.entries(rollCallStatuses)
                .filter(([, status]) => status)
                .map(([enrollmentId, status]) => ({ enrollmentId, status }));
            if (items.length === 0) {
                setOfficerFeedback({ ok: false, text: '请先标记需要登记的同学出勤状态' });
                return;
            }
            setOfficerBusy(true);
            setOfficerFeedback(null);
            try {
                const res = await apiJson('/api/kiosk/officer/attendance/record', {
                    method: 'POST',
                    headers: { 'X-Kiosk-Actor-Token': actorTokenRef.current },
                    body: { items }
                });
                if (res.status === 401) {
                    lockActorSession(false);
                    return;
                }
                if (!res.ok) {
                    setOfficerFeedback({ ok: false, text: res.data?.error || '点名失败' });
                } else {
                    setOfficerFeedback({ ok: true, text: `已登记 ${res.data.recordedCount} 人出勤（${res.data.sessionName}）` });
                    setRollCallStatuses({});
                    await fetchKioskState();
                }
            } finally {
                setOfficerBusy(false);
            }
        };

        const handleSelfRedeem = async (itemId) => {
            if (!actorTokenRef.current) return;
            setSelfBusy(true);
            setSelfFeedback(null);
            try {
                const res = await apiJson('/api/kiosk/self-service/treasures/redeem', {
                    method: 'POST',
                    headers: {
                        'X-Kiosk-Actor-Token': actorTokenRef.current,
                        'Idempotency-Key': createIdempotencyKey('kk_redeem')
                    },
                    body: { itemId }
                });
                if (res.status === 401) {
                    lockActorSession(false);
                    return;
                }
                if (!res.ok) {
                    setSelfFeedback({ ok: false, text: res.data?.error || '兑换失败' });
                } else {
                    setSelfFeedback({ ok: true, text: res.data.orderStatus ? `兑换申请 · ${res.data.orderStatus}` : `兑换成功：${res.data.itemName}（剩余 ${res.data.balance} 分）` });
                    await Promise.all([loadSelfServiceData(actorTokenRef.current), fetchKioskState()]);
                }
            } finally {
                setSelfBusy(false);
            }
        };

        const handleSelfPetCare = async (action, itemId = null) => {
            if (!actorTokenRef.current) return;
            setSelfBusy(true);
            setSelfFeedback(null);
            try {
                const res = await apiJson('/api/kiosk/self-service/pet/care', {
                    method: 'POST',
                    headers: {
                        'X-Kiosk-Actor-Token': actorTokenRef.current,
                        'Idempotency-Key': createIdempotencyKey('kk_pet')
                    },
                    body: { action, itemId }
                });
                if (res.status === 401) {
                    lockActorSession(false);
                    return;
                }
                if (!res.ok) {
                    setSelfFeedback({ ok: false, text: res.data?.error || '操作失败' });
                } else {
                    setSelfFeedback({ ok: true, text: action === 'hatch' ? '宠物孵化成功！' : '喂养完成！' });
                    await Promise.all([loadSelfServiceData(actorTokenRef.current), fetchKioskState()]);
                }
            } finally {
                setSelfBusy(false);
            }
        };

        if (loading) {
            return h('div', { className: 'h-screen w-screen flex items-center justify-center bg-gray-100 text-gray-600 text-lg' }, '正在连接教室一体机服务...');
        }

        // Unpaired screen
        if (!paired || !state) {
            return h('div', { className: 'h-screen w-screen flex items-center justify-center bg-gray-100 p-6' },
                h('div', { className: 'bg-white border border-gray-200 rounded-xl p-8 w-full max-w-md space-y-6 shadow-sm' },
                    h('div', { className: 'text-center space-y-1' },
                        h('div', { className: 'inline-flex items-center px-3 py-1 rounded-full bg-blue-50 text-blue-600 text-xs font-medium mb-2' }, '教室一体机配对'),
                        h('h1', { className: 'text-2xl font-bold text-gray-800' }, '绑定班级大屏'),
                        h('p', { className: 'text-sm text-gray-500' }, '请在教师端「三端」控制台生成 6 位配对码')
                    ),
                    pairError && h('div', { className: 'p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm' }, pairError),
                    h('form', { onSubmit: handlePair, className: 'space-y-4' },
                        h('div', null,
                            h('label', { className: 'block text-sm font-medium text-gray-700 mb-1' }, '设备名称'),
                            h('input', {
                                type: 'text',
                                value: pairDeviceName,
                                onChange: (e) => setPairDeviceName(e.target.value),
                                maxLength: 40,
                                className: 'w-full min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-base focus:outline-none focus:ring-2 focus:ring-blue-500'
                            })
                        ),
                        h('div', null,
                            h('label', { className: 'block text-sm font-medium text-gray-700 mb-1' }, '6 位配对码'),
                            h('input', {
                                type: 'text',
                                inputMode: 'numeric',
                                maxLength: 6,
                                value: pairCode,
                                onChange: (e) => setPairCode(e.target.value.replace(/\D/g, '').slice(0, 6)),
                                placeholder: '输入 6 位数字配对码',
                                className: 'w-full min-h-[52px] border border-gray-300 rounded-lg px-4 py-2 text-center font-mono text-2xl tracking-[0.4em] focus:outline-none focus:ring-2 focus:ring-blue-500'
                            })
                        ),
                        h('button', {
                            type: 'submit',
                            disabled: pairBusy || pairCode.length !== 6,
                            className: 'w-full min-h-[48px] rounded-lg bg-blue-600 hover:bg-blue-700 disabled:bg-gray-300 text-white font-semibold text-base transition'
                        }, pairBusy ? '正在绑定...' : '确认绑定本机')
                    ),
                    h('div', { className: 'pt-2 border-t border-gray-100 flex justify-between text-xs text-gray-400' },
                        h('a', { href: typeof window.__cmUrl__ === 'function' ? window.__cmUrl__('/login.html') : '/login.html', className: 'hover:text-blue-600' }, '教师端登录'),
                        h('a', { href: typeof window.__cmUrl__ === 'function' ? window.__cmUrl__('/student') : '/student', className: 'hover:text-blue-600' }, '学生平板端')
                    ),
                    window.ClassManagerGitHubEntry && window.ClassManagerGitHubEntry.renderSystemFooter(h, {
                        compact: true,
                        className: 'pt-1'
                    })
                )
            );
        }

        const clock = formatClock(nowMs);
        const cls = state.class;
        const groupsMap = new Map((cls.groups || []).map((g) => [g.id, g.name]));
        const officersOnly = (state.roster || []).filter((s) => s.isOfficer);
        const filteredCheckInStudents = (state.roster || []).filter((s) => (
            !checkInSearch.trim() || s.name.includes(checkInSearch.trim())
        ));
        const filteredOfficerStudents = (state.roster || []).filter((s) => {
            if (officerGroupFilter !== 'all' && s.groupId !== officerGroupFilter) return false;
            if (officerSearch.trim() && !s.name.includes(officerSearch.trim())) return false;
            return true;
        });

        const renderSlideContent = () => {
            if (currentSlide?.id === 'honor') {
                return h('div', { className: 'h-full grid grid-cols-1 lg:grid-cols-3 gap-5 min-h-0' },
                    h('div', { className: 'lg:col-span-2 kiosk-slide-card p-6 flex flex-col min-h-0' },
                        h('div', { className: 'flex items-center justify-between mb-4' },
                            h('div', null,
                                h('h2', { className: 'text-2xl font-bold text-gray-800' }, `荣誉与成长榜（${cls.scoreNames?.bonus || '自在值'}）`),
                                h('p', { className: 'text-sm text-gray-500 mt-0.5' }, '大屏默认展示正向成长与荣誉激励，不展示末位排行')
                            ),
                            h('span', { className: 'px-3 py-1 rounded-full bg-blue-50 text-blue-600 text-sm font-medium' }, `共 ${state.roster.length} 位同学`)
                        ),
                        h('div', { className: 'grid grid-cols-2 gap-3 flex-1 min-h-0' },
                            (state.honorBoard || []).slice(0, 10).map((item) => h('div', {
                                key: item.enrollmentId,
                                className: `flex items-center justify-between px-4 py-3 rounded-lg border ${item.rank <= 3 ? 'bg-blue-50/70 border-blue-200' : 'bg-gray-50 border-gray-200'}`
                            },
                                h('div', { className: 'flex items-center gap-3 min-w-0' },
                                    h('span', { className: `w-8 h-8 rounded-full flex items-center justify-center font-bold text-sm shrink-0 ${item.rank === 1 ? 'bg-blue-600 text-white' : item.rank <= 3 ? 'bg-blue-100 text-blue-700' : 'bg-white border border-gray-200 text-gray-600'}` }, String(item.rank)),
                                    h('div', { className: 'min-w-0' },
                                        h('div', { className: 'text-lg font-bold text-gray-800 truncate' }, item.name),
                                        item.groupId && h('div', { className: 'text-xs text-gray-500 truncate' }, groupsMap.get(item.groupId) || item.groupId)
                                    )
                                ),
                                h('div', { className: 'text-xl font-bold font-mono text-blue-600 shrink-0' }, `${item.zizai}`)
                            ))
                        )
                    ),
                    h('div', { className: 'kiosk-slide-card p-6 flex flex-col justify-between bg-white' },
                        h('div', { className: 'space-y-4' },
                            h('div', { className: 'text-sm font-semibold text-blue-600' }, '每日一句'),
                            h('blockquote', { className: 'text-xl font-semibold text-gray-800 leading-relaxed bg-blue-50 border border-blue-100 rounded-xl p-5' }, state.board?.quoteOfToday || ''),
                            (state.board?.countdownEvents || []).length > 0 && h('div', { className: 'space-y-2 pt-2' },
                                h('div', { className: 'text-sm font-semibold text-gray-700' }, '重要倒数日'),
                                (state.board.countdownEvents || []).slice(0, 3).map((ev, idx) => {
                                    const diffDays = Math.ceil((new Date(ev.date).setHours(0, 0, 0, 0) - new Date(nowMs).setHours(0, 0, 0, 0)) / 86400000);
                                    return h('div', { key: ev.id || idx, className: 'flex items-center justify-between px-4 py-3 rounded-lg bg-gray-50 border border-gray-200' },
                                        h('span', { className: 'text-base font-medium text-gray-800' }, ev.name),
                                        h('span', { className: 'font-mono text-lg font-bold text-blue-600' }, diffDays >= 0 ? `还剩 ${diffDays} 天` : `已过 ${Math.abs(diffDays)} 天`)
                                    );
                                })
                            ),
                            Array.isArray(state.customRegisterCards) && state.customRegisterCards.length > 0 && h('div', { className: 'space-y-2 pt-2' },
                                h('div', { className: 'text-sm font-semibold text-indigo-700' }, '班级闯关荣誉进度卡'),
                                state.customRegisterCards.slice(0, 2).map((card) => h('div', {
                                    key: card.key,
                                    className: 'p-3.5 rounded-xl bg-indigo-50/70 border border-indigo-200 space-y-2'
                                },
                                    h('div', { className: 'flex items-center justify-between gap-2' },
                                        h('span', { className: 'text-sm font-bold text-indigo-900 truncate' }, card.title || card.label),
                                        h('span', { className: 'text-xs font-mono font-semibold text-indigo-700 shrink-0' }, `今日达标 ${card.todayPassedCount || 0} 人`)
                                    ),
                                    Array.isArray(card.topStudents) && card.topStudents.length > 0 && h('div', { className: 'flex flex-wrap gap-1.5' },
                                        card.topStudents.slice(0, 4).map((stu) => h('span', {
                                            key: stu.enrollmentId,
                                            className: 'px-2 py-0.5 rounded-full bg-white border border-indigo-200 text-xs text-indigo-800 font-medium'
                                        }, `${stu.name} · ${stu.passedCount}次`))
                                    )
                                ))
                            )
                        ),
                        h('div', { className: 'pt-4 border-t border-gray-100 text-xs text-gray-400 flex items-center justify-between' },
                            h('span', null, '物理终端防火墙已启用'),
                            h('span', null, '成绩绝不上大屏')
                        )
                    )
                );
            }

            if (currentSlide?.id === 'attendance') {
                const att = state.attendance || {};
                const pct = att.totalCount > 0 ? Math.round((att.checkedInCount / att.totalCount) * 100) : 0;
                return h('div', { className: 'h-full kiosk-slide-card p-6 flex flex-col gap-5 min-h-0' },
                    h('div', { className: 'flex flex-wrap items-center justify-between gap-4' },
                        h('div', null,
                            h('h2', { className: 'text-2xl font-bold text-gray-800' },
                                att.currentSession ? `今日考勤 · ${att.currentSession.name}` : '今日考勤概览'
                            ),
                            h('p', { className: 'text-sm text-gray-500 mt-1' },
                                att.currentSession
                                    ? `打卡时段 ${att.currentSession.start} - ${att.currentSession.end}（迟到线 ${att.currentSession.lateTime}）`
                                    : '当前不在自动打卡时段'
                            )
                        ),
                        h('div', { className: 'flex items-center gap-4' },
                            h('div', { className: 'px-4 py-2 rounded-lg bg-green-50 border border-green-200 text-green-700 font-semibold text-base' }, `准点 ${att.okCount || 0} 人`),
                            h('div', { className: 'px-4 py-2 rounded-lg bg-amber-50 border border-amber-200 text-amber-700 font-semibold text-base' }, `迟到 ${att.lateCount || 0} 人`),
                            h('div', { className: 'px-4 py-2 rounded-lg bg-blue-50 border border-blue-200 text-blue-700 font-semibold text-base font-mono' }, `${att.checkedInCount || 0} / ${att.totalCount || 0} (${pct}%)`)
                        )
                    ),
                    h('div', { className: 'w-full h-3 bg-gray-100 rounded-full overflow-hidden' },
                        h('div', { className: 'h-full bg-blue-600 transition-all', style: { width: `${pct}%` } })
                    ),
                    h('div', { className: 'grid grid-cols-4 sm:grid-cols-6 lg:grid-cols-8 gap-2.5 flex-1 content-start overflow-hidden' },
                        (state.roster || []).slice(0, 48).map((s) => {
                            const rec = att.checkedInByName?.[s.name];
                            const badgeCls = !rec
                                ? 'bg-gray-50 border-gray-200 text-gray-500'
                                : rec.status === 'late'
                                    ? 'bg-amber-50 border-amber-200 text-amber-800'
                                    : 'bg-green-50 border-green-200 text-green-800';
                            const statusLabel = !rec ? '未打卡' : rec.status === 'late' ? `迟到 ${rec.checkTime}` : `准点 ${rec.checkTime}`;
                            return h('div', { key: s.enrollmentId, className: `rounded-lg border px-3 py-2 flex flex-col justify-between ${badgeCls}` },
                                h('div', { className: 'text-base font-bold truncate' }, s.name),
                                h('div', { className: 'text-xs mt-1 truncate' }, statusLabel)
                            );
                        })
                    )
                );
            }

            if (currentSlide?.id === 'feed') {
                return h('div', { className: 'h-full kiosk-slide-card p-6 flex flex-col gap-4 min-h-0' },
                    h('div', { className: 'flex items-center justify-between' },
                        h('div', null,
                            h('h2', { className: 'text-2xl font-bold text-gray-800' }, '班级公开动态'),
                            h('p', { className: 'text-sm text-gray-500 mt-1' },
                                cls.publicPenaltyFeed
                                    ? '班委实名登记流水向全班公开公示'
                                    : '扣分公示已关闭：大屏仅展示加分与荣誉动态'
                            )
                        ),
                        h('span', { className: `px-3 py-1 rounded-full text-sm font-medium ${cls.publicPenaltyFeed ? 'bg-blue-50 text-blue-600' : 'bg-amber-50 text-amber-700'}` },
                            cls.publicPenaltyFeed ? '公开流水模式' : '仅正向激励模式'
                        )
                    ),
                    (state.feed || []).length === 0
                        ? h('div', { className: 'flex-1 flex items-center justify-center text-gray-400 text-lg' }, '暂无可展示的动态流水')
                        : h('div', { className: 'grid grid-cols-1 md:grid-cols-2 gap-3 flex-1 content-start overflow-hidden' },
                            (state.feed || []).slice(0, 10).map((entry) => {
                                const isPositive = entry.val >= 0;
                                return h('div', { key: entry.id, className: 'flex items-center justify-between gap-3 px-4 py-3 rounded-lg border border-gray-200 bg-gray-50' },
                                    h('div', { className: 'min-w-0' },
                                        h('div', { className: 'flex items-center gap-2' },
                                            h('span', { className: 'text-base font-bold text-gray-800' }, entry.studentName),
                                            h('span', { className: 'px-2 py-0.5 rounded bg-white border border-gray-200 text-xs text-gray-600' }, entry.category),
                                            h('span', { className: 'text-xs text-gray-400' }, formatEventTime(entry.eventTsMs))
                                        ),
                                        h('div', { className: 'text-sm text-gray-600 truncate mt-1' }, `${entry.reason} · ${entry.operatorLabel}`)
                                    ),
                                    h('span', { className: `font-mono text-xl font-bold shrink-0 ${isPositive ? 'text-green-600' : 'text-red-600'}` },
                                        isPositive ? `+${entry.val}` : String(entry.val)
                                    )
                                );
                            })
                        )
                );
            }

            return h('div', { className: 'h-full grid grid-cols-1 md:grid-cols-2 gap-5 min-h-0' },
                h('div', { className: 'kiosk-slide-card p-6 flex flex-col gap-3 min-h-0' },
                    h('h2', { className: 'text-2xl font-bold text-gray-800' }, '班主任通知'),
                    state.board?.qiwu?.rule && h('div', { className: 'p-3 rounded-lg bg-blue-50 text-lg break-words' },
                        h('strong', null, state.board.qiwu.rule.title), h('p', null, state.board.qiwu.rule.body)),
                    (state.board?.qiwu?.wall || []).slice(0, 2).map((p, i) => h('p', {
                        key: i, className: 'p-3 rounded-lg bg-green-50 text-lg break-words'
                    }, '匿名表扬 · ' + p.text.slice(0, 90))),
                    (state.board?.teacherMessages || []).length === 0
                        ? h('div', { className: 'flex-1 flex items-center justify-center text-gray-400 text-base' }, '暂无通知')
                        : h('div', { className: 'space-y-3 overflow-hidden' },
                            (state.board.teacherMessages || []).slice(0, 5).map((msg, idx) => h('div', { key: msg.id || idx, className: 'p-4 rounded-lg bg-blue-50/70 border border-blue-100' },
                                h('div', { className: 'text-lg font-medium text-gray-800' }, msg.content),
                                h('div', { className: 'text-xs text-gray-500 mt-1 text-right' }, `${msg.date || ''} ${msg.time || ''}`)
                            ))
                        )
                ),
                h('div', { className: 'kiosk-slide-card p-6 flex flex-col gap-3 min-h-0' },
                    h('h2', { className: 'text-2xl font-bold text-gray-800' }, '班级公开留言墙'),
                    (state.board?.publicMessages || []).length === 0
                        ? h('div', { className: 'flex-1 flex items-center justify-center text-gray-400 text-base' }, '暂无已上墙留言')
                        : h('div', { className: 'space-y-2.5 overflow-hidden' },
                            (state.board.publicMessages || []).slice(0, 6).map((msg, idx) => h('div', { key: msg.id || idx, className: 'p-3.5 rounded-lg bg-gray-50 border border-gray-200' },
                                h('div', { className: 'text-base text-gray-800' }, msg.content),
                                h('div', { className: 'text-xs text-gray-500 mt-1 flex justify-between' },
                                    h('span', null, `— ${msg.studentName || '同学'}`),
                                    h('span', null, `${msg.date || ''} ${msg.time || ''}`)
                                )
                            ))
                        )
                )
            );
        };

        return h('div', { className: 'kiosk-screen' },
            // Top bar
            h('header', { className: 'bg-white border-b border-gray-200 px-6 py-3 flex items-center justify-between gap-4 shrink-0' },
                h('div', { className: 'flex items-center gap-3 min-w-0' },
                    h('h1', { className: 'text-xl font-bold text-gray-800 truncate' }, cls.title),
                    h('span', { className: 'px-2.5 py-1 rounded-full bg-blue-50 text-blue-600 text-xs font-medium shrink-0' },
                        TERMINAL_MODE_LABELS[cls.terminalMode] || cls.terminalMode
                    ),
                    state.runtime?.version && h('span', { className: 'hidden sm:inline-flex px-2 py-0.5 rounded bg-gray-100 text-gray-500 font-mono text-xs' }, state.runtime.version)
                ),
                h('div', { className: 'flex items-center gap-2 overflow-x-auto' },
                    enabledSlides.map((slide, idx) => h('button', {
                        key: slide.id,
                        type: 'button',
                        onClick: () => setActiveSlideIdx(idx),
                        className: `min-h-[40px] px-3 py-1.5 rounded-lg text-sm font-medium transition whitespace-nowrap ${(activeSlideIdx % enabledSlides.length) === idx ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'}`
                    }, slide.title)),
                    h('button', {
                        type: 'button',
                        onClick: () => setPaused((p) => !p),
                        className: 'min-h-[40px] px-3 py-1.5 rounded-lg border border-gray-200 bg-white hover:bg-gray-50 text-sm text-gray-700 whitespace-nowrap'
                    }, paused ? '继续轮播' : '暂停轮播')
                ),
                h('div', { className: 'flex items-center gap-4 shrink-0' },
                    h('div', { className: 'flex items-center gap-1.5 text-xs font-medium' },
                        h('span', { className: `inline-block w-2 h-2 rounded-full ${sseStatus === 'connected' ? 'bg-green-600' : 'bg-amber-500'}` }),
                        h('span', { className: sseStatus === 'connected' ? 'text-green-700' : 'text-amber-700' },
                            sseStatus === 'connected' ? '实时连接' : '重连中'
                        )
                    ),
                    h('div', { className: 'text-right' },
                        h('div', { className: 'font-mono text-xl font-bold text-gray-800 leading-none' }, `${clock.time}:${clock.seconds}`),
                        h('div', { className: 'text-xs text-gray-500 mt-1' }, clock.date)
                    )
                )
            ),

            // Honor SSE Popup
            honorPopup && h('div', {
                role: 'status',
                'aria-live': 'polite',
                className: 'kiosk-honor-banner fixed top-20 left-1/2 z-40 bg-white border-2 border-blue-500 rounded-xl shadow-xl px-6 py-4 flex items-center gap-4 max-w-xl w-[90vw]'
            },
                h('div', { className: 'w-11 h-11 rounded-full bg-blue-600 text-white flex items-center justify-center text-lg font-bold shrink-0' }, '★'),
                h('div', { className: 'min-w-0' },
                    h('div', { className: 'text-lg font-bold text-gray-800 truncate' }, honorPopup.title),
                    honorPopup.subtitle && h('div', { className: 'text-sm text-gray-600 truncate' }, honorPopup.subtitle)
                )
            ),

            // Main carousel workspace
            h('main', { className: 'flex-1 min-h-0 p-5 pb-3 overflow-hidden' },
                renderSlideContent()
            ),

            window.ClassManagerGitHubEntry && window.ClassManagerGitHubEntry.renderSystemFooter(h, {
                runtime: state.runtime || null,
                kiosk: true
            }),

            // Bottom-right floating action bar (班务登记)
            h('div', { className: 'fixed bottom-5 right-5 z-30 flex items-center gap-2 bg-white/95 border border-gray-200 rounded-xl shadow-lg p-2' },
                cls.allowKioskCheckin && h('button', {
                    type: 'button',
                    onClick: () => { setActiveDrawer('checkin'); setCheckInReceipt(null); setCheckInError(''); },
                    className: 'min-h-[48px] px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-semibold text-sm transition'
                }, '考勤打卡'),
                cls.terminalMode !== 'tablet_first' && h('button', {
                    type: 'button',
                    onClick: () => { setActiveDrawer('officer'); setUnlockError(''); },
                    className: 'min-h-[48px] px-4 py-2 rounded-lg bg-white border border-gray-300 hover:bg-gray-50 text-gray-800 font-semibold text-sm transition'
                }, '班委登记'),
                cls.terminalMode !== 'tablet_first' && cls.allowKioskSelfService && h('button', {
                    type: 'button',
                    onClick: () => { setActiveDrawer('self_service'); setUnlockError(''); },
                    className: 'min-h-[48px] px-4 py-2 rounded-lg bg-white border border-gray-300 hover:bg-gray-50 text-gray-800 font-semibold text-sm transition'
                }, '学生自助')
            ),

            // Modal / Drawer Overlay
            activeDrawer && h('div', { className: 'fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4' },
                h('div', {
                    className: 'bg-white rounded-xl shadow-2xl w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden',
                    onMouseDown: touchOfficerTimer,
                    onKeyDown: touchOfficerTimer
                },
                    h('div', { className: 'px-6 py-4 border-b border-gray-200 flex items-center justify-between gap-3 bg-gray-50' },
                        h('div', { className: 'flex items-center gap-3' },
                            h('h3', { className: 'text-lg font-bold text-gray-800' },
                                activeDrawer === 'checkin'
                                    ? '免密考勤打卡'
                                    : activeDrawer === 'officer'
                                        ? (actorSession?.scope === 'officer' ? `班委登记台 · ${actorSession.student.name}` : '班委刷 PIN 解锁')
                                        : (actorSession?.scope === 'self_service' ? `学生自助窗口 · ${actorSession.student.name}` : '学生刷 PIN 自助窗口')
                            ),
                            actorSession && h('span', { className: 'px-2.5 py-1 rounded-full bg-amber-50 border border-amber-200 text-amber-800 font-mono text-xs font-semibold' },
                                `${actorIdleSecLeft}s 后自动锁屏`
                            )
                        ),
                        h('div', { className: 'flex items-center gap-2' },
                            actorSession && h('button', {
                                type: 'button',
                                onClick: () => lockActorSession(false),
                                className: 'min-h-[44px] px-3 py-2 rounded-lg bg-red-50 hover:bg-red-100 text-red-700 text-sm font-medium'
                            }, '退出并锁屏'),
                            h('button', {
                                type: 'button',
                                onClick: closeDrawer,
                                className: 'min-h-[44px] px-4 py-2 rounded-lg border border-gray-300 bg-white hover:bg-gray-100 text-sm font-medium text-gray-700'
                            }, '关闭')
                        )
                    ),

                    h('div', { className: 'p-6 overflow-y-auto flex-1 space-y-4' },
                        // 1. Public Attendance Check-in
                        activeDrawer === 'checkin' && h('div', { className: 'space-y-4' },
                            checkInReceipt && h('div', { className: 'p-4 rounded-lg bg-green-50 border border-green-200 text-green-800 text-sm font-medium' },
                                `${checkInReceipt.studentName} ${checkInReceipt.sessionName}打卡成功（${checkInReceipt.status === 'late' ? '迟到' : '准点'} · ${checkInReceipt.record?.checkTime || ''}，当前余额 ${checkInReceipt.newBalance} 分）`
                            ),
                            checkInError && h('div', { className: 'p-4 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm font-medium' }, checkInError),
                            h('input', {
                                type: 'text',
                                value: checkInSearch,
                                onChange: (e) => setCheckInSearch(e.target.value),
                                placeholder: '输入姓名搜索...',
                                className: 'w-full min-h-[44px] border border-gray-300 rounded-lg px-4 py-2 text-base'
                            }),
                            h('div', { className: 'grid grid-cols-3 sm:grid-cols-5 gap-2.5' },
                                filteredCheckInStudents.map((s) => {
                                    const checked = state.attendance?.checkedInByName?.[s.name];
                                    return h('button', {
                                        key: s.enrollmentId,
                                        type: 'button',
                                        disabled: Boolean(checked) || checkInBusy === s.name,
                                        onClick: () => handleCheckIn(s.name),
                                        className: `min-h-[52px] rounded-lg border px-3 py-2 text-center font-medium transition ${checked ? 'bg-green-50 border-green-200 text-green-700' : 'bg-white border-gray-200 hover:border-blue-400 hover:bg-blue-50 text-gray-800'}`
                                    },
                                        h('div', { className: 'text-base font-bold' }, s.name),
                                        checked && h('div', { className: 'text-xs mt-0.5' }, checked.status === 'late' ? '已迟到打卡' : '已准点')
                                    );
                                })
                            )
                        ),

                        // 2. PIN unlock / initial PIN rotation screen (for officer or self_service)
                        (activeDrawer === 'officer' || activeDrawer === 'self_service') && !actorSession && (
                            pinRotateRequired
                                ? h('form', { onSubmit: handleKioskRotatePin, className: 'max-w-md mx-auto space-y-4 py-2' },
                                    h('div', { className: 'p-4 rounded-lg bg-amber-50 border border-amber-200 text-sm text-amber-900' },
                                        '当前为初始 PIN 码，请先设置本人新 PIN 码（4~6 位数字）后再解锁使用。'
                                    ),
                                    rotateError && h('div', { className: 'p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm' }, rotateError),
                                    h('div', null,
                                        h('label', { className: 'block text-xs font-medium text-gray-600 mb-1' }, '新 PIN 码（4~6 位数字）'),
                                        h('input', {
                                            type: 'password',
                                            inputMode: 'numeric',
                                            maxLength: 6,
                                            value: rotateNewPin,
                                            onChange: (e) => setRotateNewPin(e.target.value.replace(/\D/g, '').slice(0, 6)),
                                            placeholder: '输入 4~6 位新 PIN',
                                            className: 'w-full min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-base font-mono tracking-widest'
                                        })
                                    ),
                                    h('div', null,
                                        h('label', { className: 'block text-xs font-medium text-gray-600 mb-1' }, '确认新 PIN 码'),
                                        h('input', {
                                            type: 'password',
                                            inputMode: 'numeric',
                                            maxLength: 6,
                                            value: rotateConfirmPin,
                                            onChange: (e) => setRotateConfirmPin(e.target.value.replace(/\D/g, '').slice(0, 6)),
                                            placeholder: '再次输入新 PIN',
                                            className: 'w-full min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-base font-mono tracking-widest'
                                        })
                                    ),
                                    h('div', { className: 'flex gap-2' },
                                        h('button', {
                                            type: 'button',
                                            onClick: () => {
                                                setPinRotateRequired(false);
                                                setRotateError('');
                                                setRotateNewPin('');
                                                setRotateConfirmPin('');
                                                setUnlockPin('');
                                            },
                                            className: 'min-h-[48px] px-4 py-2 rounded-lg border border-gray-300 bg-white text-gray-700 text-sm font-medium'
                                        }, '返回'),
                                        h('button', {
                                            type: 'submit',
                                            disabled: rotateBusy || rotateNewPin.length < 4 || rotateConfirmPin.length < 4,
                                            className: 'flex-1 min-h-[48px] rounded-lg bg-blue-600 hover:bg-blue-700 disabled:bg-gray-300 text-white font-semibold text-base'
                                        }, rotateBusy ? '保存并解锁中...' : '修改 PIN 并立即解锁')
                                    )
                                )
                                : h('div', { className: 'grid grid-cols-1 md:grid-cols-2 gap-6' },
                                    h('div', { className: 'space-y-3' },
                                        h('div', { className: 'text-sm font-semibold text-gray-700' },
                                            activeDrawer === 'officer' ? '第一步：选择已授权班委姓名' : '第一步：选择学生姓名'
                                        ),
                                        unlockError && h('div', { className: 'p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm' }, unlockError),
                                        (activeDrawer === 'officer' ? officersOnly : state.roster).length === 0
                                            ? h('div', { className: 'p-6 rounded-lg bg-gray-50 border border-gray-200 text-sm text-gray-500 text-center' },
                                                activeDrawer === 'officer' ? '暂无已授权的班委岗位，请班主任在教师端「三端」控制台配置' : '暂无学生名单'
                                            )
                                            : h('div', { className: 'grid grid-cols-2 sm:grid-cols-3 gap-2 max-h-80 overflow-y-auto pr-1' },
                                                (activeDrawer === 'officer' ? officersOnly : state.roster).map((s) => h('button', {
                                                    key: s.enrollmentId,
                                                    type: 'button',
                                                    onClick: () => { setUnlockEnrollmentId(s.enrollmentId); setUnlockError(''); setPinRotateRequired(false); },
                                                    className: `min-h-[48px] rounded-lg border px-3 py-2 text-left transition ${unlockEnrollmentId === s.enrollmentId ? 'bg-blue-600 border-blue-600 text-white' : 'bg-white border-gray-200 hover:bg-gray-50 text-gray-800'}`
                                                },
                                                    h('div', { className: 'font-semibold text-sm truncate' }, s.name),
                                                    activeDrawer === 'officer' && s.roles?.length > 0 && h('div', {
                                                        className: `text-xs truncate ${unlockEnrollmentId === s.enrollmentId ? 'text-blue-100' : 'text-gray-500'}`
                                                    }, s.roles.map((r) => r.name).join('/'))
                                                ))
                                            )
                                    ),
                                    h('div', { className: 'space-y-3' },
                                        h('div', { className: 'text-sm font-semibold text-gray-700' }, '第二步：输入本人个人 PIN 码（仅驻留内存，不落盘）'),
                                        h(PinKeypad, {
                                            value: unlockPin,
                                            onChange: setUnlockPin,
                                            onSubmit: () => handleUnlockActor(),
                                            disabled: unlockBusy || !unlockEnrollmentId,
                                            submitLabel: unlockBusy ? '验证中...' : '解锁进入'
                                        })
                                    )
                                )
                        ),

                        // 3. Officer Drawer (Unlocked)
                        activeDrawer === 'officer' && actorSession?.scope === 'officer' && h('div', { className: 'space-y-4' },
                            h('div', { className: 'flex flex-wrap items-center justify-between gap-3 bg-blue-50 border border-blue-100 rounded-lg px-4 py-2.5 text-xs text-blue-800' },
                                h('span', null, '物理终端防火墙生效：一体机班委抽屉严禁读取成绩、私密档案与悄悄话'),
                                activeRole && h('span', { className: 'font-mono font-semibold' }, `今日剩余额度 ${activeRole.remainingToday} / ${activeRole.capabilities?.dailyLimit}`)
                            ),
                            h('div', { className: 'flex gap-2 border-b border-gray-200 pb-2' },
                                h('button', {
                                    type: 'button',
                                    onClick: () => setOfficerTab('points'),
                                    className: `min-h-[44px] px-4 py-2 rounded-lg text-sm font-medium ${officerTab === 'points' ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700'}`
                                }, '积分登记'),
                                officerCustomRegisters.length > 0 && h('button', {
                                    type: 'button',
                                    onClick: () => {
                                        setOfficerTab('custom');
                                        loadOfficerCustomRegisters(actorTokenRef.current);
                                    },
                                    className: `min-h-[44px] px-4 py-2 rounded-lg text-sm font-medium ${officerTab === 'custom' ? 'bg-indigo-600 text-white' : 'bg-gray-100 text-gray-700'}`
                                }, '自定义登记'),
                                activeRole?.capabilities?.canRecordAttendance && h('button', {
                                    type: 'button',
                                    onClick: () => setOfficerTab('attendance'),
                                    className: `min-h-[44px] px-4 py-2 rounded-lg text-sm font-medium ${officerTab === 'attendance' ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700'}`
                                }, '考勤点名'),
                                h('button', {
                                    type: 'button',
                                    onClick: () => { setOfficerTab('logs'); loadOfficerLogs(actorTokenRef.current); },
                                    className: `min-h-[44px] px-4 py-2 rounded-lg text-sm font-medium ${officerTab === 'logs' ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700'}`
                                }, '我的今日记录')
                            ),
                            officerFeedback && h('div', {
                                className: `p-3 rounded-lg border text-sm font-medium ${officerFeedback.ok ? 'bg-green-50 border-green-200 text-green-800' : 'bg-red-50 border-red-200 text-red-700'}`
                            }, officerFeedback.text),

                            officerTab === 'points' && h('form', { onSubmit: handleOfficerPointsSubmit, className: 'space-y-4' },
                                actorSession.roles.length > 1 && h('div', { className: 'flex flex-wrap gap-2' },
                                    actorSession.roles.map((r) => h('button', {
                                        key: r.id,
                                        type: 'button',
                                        onClick: () => {
                                            setSelectedRoleId(r.id);
                                            setPointCategory(r.capabilities?.allowedCategories?.[0] || '纪律');
                                            setPointScene(r.capabilities?.allowedScenes?.[0] || '班级');
                                        },
                                        className: `min-h-[44px] px-3 py-2 rounded-lg border text-sm font-medium ${activeRole?.id === r.id ? 'bg-blue-50 border-blue-500 text-blue-700' : 'bg-white border-gray-200 text-gray-700'}`
                                    }, `${r.name}${r.approvalRequired ? '（需审核）' : ''}`))
                                ),
                                h('div', { className: 'flex flex-wrap gap-2 items-center' },
                                    h('input', {
                                        type: 'text',
                                        value: officerSearch,
                                        onChange: (e) => setOfficerSearch(e.target.value),
                                        placeholder: '搜索学生姓名...',
                                        className: 'flex-1 min-w-[160px] min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-sm'
                                    }),
                                    h('select', {
                                        value: officerGroupFilter,
                                        onChange: (e) => setOfficerGroupFilter(e.target.value),
                                        className: 'min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white'
                                    },
                                        h('option', { value: 'all' }, '全班小组'),
                                        (cls.groups || []).map((g) => h('option', { key: g.id, value: g.id }, g.name))
                                    ),
                                    h('span', { className: 'text-xs text-gray-500 font-medium' }, `已选 ${selectedStudentIds.length} 人`)
                                ),
                                h('div', { className: 'grid grid-cols-3 sm:grid-cols-6 gap-2 max-h-48 overflow-y-auto p-1' },
                                    filteredOfficerStudents.map((s) => {
                                        const isSelf = s.enrollmentId === actorSession.student.enrollmentId && !activeRole?.capabilities?.allowSelfAdjust;
                                        const selected = selectedStudentIds.includes(s.enrollmentId);
                                        return h('button', {
                                            key: s.enrollmentId,
                                            type: 'button',
                                            disabled: isSelf,
                                            onClick: () => setSelectedStudentIds((prev) => prev.includes(s.enrollmentId) ? prev.filter((id) => id !== s.enrollmentId) : [...prev, s.enrollmentId]),
                                            className: `min-h-[44px] rounded-lg border px-2.5 py-2 text-sm font-medium transition ${isSelf ? 'bg-gray-100 border-gray-200 text-gray-400 cursor-not-allowed' : selected ? 'bg-blue-600 border-blue-600 text-white' : 'bg-white border-gray-200 hover:bg-gray-50 text-gray-800'}`
                                        }, isSelf ? `${s.name}(本人)` : s.name);
                                    })
                                ),
                                h('div', { className: 'grid grid-cols-2 sm:grid-cols-4 gap-3' },
                                    h('div', null,
                                        h('label', { className: 'block text-xs font-medium text-gray-600 mb-1' }, `分值（${activeRole?.capabilities?.minDelta} ~ ${activeRole?.capabilities?.maxDelta}）`),
                                        h('input', {
                                            type: 'number',
                                            step: '0.5',
                                            min: activeRole?.capabilities?.minDelta,
                                            max: activeRole?.capabilities?.maxDelta,
                                            value: pointDelta,
                                            onChange: (e) => setPointDelta(e.target.value),
                                            className: 'w-full min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-sm'
                                        })
                                    ),
                                    h('div', null,
                                        h('label', { className: 'block text-xs font-medium text-gray-600 mb-1' }, '标准分类'),
                                        h('select', {
                                            value: pointCategory,
                                            onChange: (e) => setPointCategory(e.target.value),
                                            className: 'w-full min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white'
                                        }, (activeRole?.capabilities?.allowedCategories || []).map((c) => h('option', { key: c, value: c }, c)))
                                    ),
                                    h('div', null,
                                        h('label', { className: 'block text-xs font-medium text-gray-600 mb-1' }, '场景'),
                                        h('select', {
                                            value: pointScene,
                                            onChange: (e) => setPointScene(e.target.value),
                                            className: 'w-full min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white'
                                        }, (activeRole?.capabilities?.allowedScenes || []).map((sc) => h('option', { key: sc, value: sc }, sc)))
                                    ),
                                    h('div', null,
                                        h('label', { className: 'block text-xs font-medium text-gray-600 mb-1' }, '原因说明'),
                                        h('input', {
                                            type: 'text',
                                            value: pointReason,
                                            onChange: (e) => setPointReason(e.target.value),
                                            placeholder: '如：早读纪律良好',
                                            maxLength: 120,
                                            className: 'w-full min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-sm'
                                        })
                                    )
                                ),
                                h('button', {
                                    type: 'submit',
                                    disabled: officerBusy || selectedStudentIds.length === 0 || !pointReason.trim(),
                                    className: 'w-full min-h-[48px] rounded-lg bg-blue-600 hover:bg-blue-700 disabled:bg-gray-300 text-white font-semibold text-base'
                                }, officerBusy ? '提交中...' : activeRole?.approvalRequired ? '提交至教师待审池' : '确认立即记分（一体机登记）')
                            ),

                            officerTab === 'custom' && activeCustomRegister && h('form', { onSubmit: handleOfficerCustomRegisterSubmit, className: 'space-y-4' },
                                h('div', { className: 'grid grid-cols-1 sm:grid-cols-3 gap-3' },
                                    h('select', {
                                        value: activeCustomRegister.key,
                                        onChange: (e) => {
                                            const nextKey = e.target.value;
                                            setCustomRegisterKey(nextKey);
                                            const nextDef = officerCustomRegisters.find((r) => r.key === nextKey);
                                            setCustomRegisterOption(nextDef?.options?.[0] || '');
                                        },
                                        className: 'min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white'
                                    }, officerCustomRegisters.map((reg) => h('option', { key: reg.key, value: reg.key }, `${reg.label} (${reg.recorder?.officerRole || '班委'})`))),
                                    h('select', {
                                        value: customRegisterOption,
                                        onChange: (e) => setCustomRegisterOption(e.target.value),
                                        className: 'min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white'
                                    }, (activeCustomRegister.options || []).map((opt) => h('option', { key: opt, value: opt }, opt))),
                                    h('input', {
                                        type: 'text',
                                        value: customRegisterNote,
                                        onChange: (e) => setCustomRegisterNote(e.target.value),
                                        placeholder: '备注（可选）',
                                        maxLength: 100,
                                        className: 'min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-sm'
                                    })
                                ),
                                h('div', { className: 'flex flex-wrap gap-2 items-center' },
                                    h('input', {
                                        type: 'text',
                                        value: officerSearch,
                                        onChange: (e) => setOfficerSearch(e.target.value),
                                        placeholder: '搜索学生姓名...',
                                        className: 'flex-1 min-w-[160px] min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-sm'
                                    }),
                                    h('select', {
                                        value: officerGroupFilter,
                                        onChange: (e) => setOfficerGroupFilter(e.target.value),
                                        className: 'min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white'
                                    },
                                        h('option', { value: 'all' }, '全班小组'),
                                        (cls.groups || []).map((g) => h('option', { key: g.id, value: g.id }, g.name))
                                    ),
                                    h('span', { className: 'text-xs text-gray-500 font-medium' }, `已选 ${selectedStudentIds.length} 人`)
                                ),
                                h('div', { className: 'grid grid-cols-3 sm:grid-cols-6 gap-2 max-h-48 overflow-y-auto p-1' },
                                    filteredOfficerStudents.map((s) => {
                                        const selected = selectedStudentIds.includes(s.enrollmentId);
                                        return h('button', {
                                            key: s.enrollmentId,
                                            type: 'button',
                                            onClick: () => setSelectedStudentIds((prev) => prev.includes(s.enrollmentId) ? prev.filter((id) => id !== s.enrollmentId) : [...prev, s.enrollmentId]),
                                            className: `min-h-[44px] rounded-lg border px-2.5 py-2 text-sm font-medium transition ${selected ? 'bg-indigo-600 border-indigo-600 text-white' : 'bg-white border-gray-200 hover:bg-gray-50 text-gray-800'}`
                                        }, s.name);
                                    })
                                ),
                                h('button', {
                                    type: 'submit',
                                    disabled: officerBusy || selectedStudentIds.length === 0 || !customRegisterOption,
                                    className: 'w-full min-h-[48px] rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:bg-gray-300 text-white font-semibold text-base'
                                }, officerBusy ? '提交中...' : `确认「${activeCustomRegister.label}」登记（一体机登记）`)
                            ),

                            officerTab === 'attendance' && h('div', { className: 'space-y-4' },
                                h('div', { className: 'grid grid-cols-1 sm:grid-cols-2 gap-2.5 max-h-64 overflow-y-auto' },
                                    (state.roster || []).map((s) => h('div', { key: s.enrollmentId, className: 'flex items-center justify-between gap-2 px-3 py-2 rounded-lg border border-gray-200 bg-gray-50' },
                                        h('span', { className: 'font-medium text-sm text-gray-800' }, s.name),
                                        h('div', { className: 'flex gap-1.5' },
                                            [['ok', '准点'], ['late', '迟到'], ['leave', '请假']].map(([code, label]) => h('button', {
                                                key: code,
                                                type: 'button',
                                                onClick: () => setRollCallStatuses((prev) => ({
                                                    ...prev,
                                                    [s.enrollmentId]: prev[s.enrollmentId] === code ? '' : code
                                                })),
                                                className: `min-h-[38px] px-2.5 py-1 rounded text-xs font-medium border ${rollCallStatuses[s.enrollmentId] === code ? 'bg-blue-600 border-blue-600 text-white' : 'bg-white border-gray-300 text-gray-700'}`
                                            }, label))
                                        )
                                    ))
                                ),
                                h('button', {
                                    type: 'button',
                                    disabled: officerBusy,
                                    onClick: handleOfficerAttendanceSubmit,
                                    className: 'w-full min-h-[48px] rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-semibold text-base'
                                }, officerBusy ? '提交中...' : '提交点名结果')
                            ),

                            officerTab === 'logs' && h('div', { className: 'space-y-2 max-h-72 overflow-y-auto' },
                                officerLogs.length === 0
                                    ? h('div', { className: 'text-sm text-gray-500 text-center py-6' }, '今日暂无登记记录')
                                    : officerLogs.map((log) => h('div', { key: log.id, className: 'flex items-center justify-between px-3 py-2.5 rounded-lg border border-gray-200 bg-gray-50 text-sm' },
                                        h('div', null,
                                            h('span', { className: 'font-bold text-gray-800 mr-2' }, log.studentName),
                                            h('span', { className: 'text-gray-600' }, `${log.reason}（${log.category}）`),
                                            h('span', { className: 'ml-2 text-xs text-gray-400' }, log.status === 'pending_approval' ? '待审核' : log.status === 'reverted' ? '已撤回' : '已生效')
                                        ),
                                        h('span', { className: `font-mono font-bold ${log.val >= 0 ? 'text-green-600' : 'text-red-600'}` }, log.val >= 0 ? `+${log.val}` : String(log.val))
                                    ))
                            )
                        ),

                        // 4. Student Self-Service (Unlocked 30s)
                        activeDrawer === 'self_service' && actorSession?.scope === 'self_service' && selfData && h('div', { className: 'space-y-4' },
                            h('div', { className: 'grid grid-cols-3 gap-3' },
                                h('div', { className: 'p-3 rounded-lg bg-blue-50 border border-blue-100' },
                                    h('div', { className: 'text-xs text-blue-600' }, cls.scoreNames?.bonus || '自在值'),
                                    h('div', { className: 'font-mono text-2xl font-bold text-blue-700' }, String(selfData.student.zizai))
                                ),
                                h('div', { className: 'p-3 rounded-lg bg-green-50 border border-green-100' },
                                    h('div', { className: 'text-xs text-green-700' }, '可用余额'),
                                    h('div', { className: 'font-mono text-2xl font-bold text-green-700' }, String(selfData.student.balance))
                                ),
                                h('div', { className: 'p-3 rounded-lg bg-gray-50 border border-gray-200' },
                                    h('div', { className: 'text-xs text-gray-500' }, cls.scoreNames?.penalty || '不自在值'),
                                    h('div', { className: 'font-mono text-2xl font-bold text-gray-700' }, String(selfData.student.penalty))
                                )
                            ),
                            selfFeedback && h('div', {
                                className: `p-3 rounded-lg border text-sm font-medium ${selfFeedback.ok ? 'bg-green-50 border-green-200 text-green-800' : 'bg-red-50 border-red-200 text-red-700'}`
                            }, selfFeedback.text),
                            h('div', { className: 'space-y-2' },
                                h('h4', { className: 'text-sm font-bold text-gray-800' }, '藏宝阁自助兑奖'),
                                h('div', { className: 'grid grid-cols-1 sm:grid-cols-2 gap-2.5 max-h-48 overflow-y-auto' },
                                    (selfData.treasures || []).map((item) => h('div', { key: item.id, className: 'flex items-center justify-between p-3 rounded-lg border border-gray-200 bg-white' },
                                        h('div', null,
                                            h('div', { className: 'font-semibold text-sm text-gray-800' }, `${item.name}（库存 ${item.stock}）`),
                                            h('div', { className: 'text-xs text-gray-500' }, `${item.currentPrice} 分 · 已拥有 ${item.ownedCount}`)
                                        ),
                                        h('button', {
                                            type: 'button',
                                            disabled: selfBusy || item.stock <= 0,
                                            onClick: () => handleSelfRedeem(item.id),
                                            className: 'min-h-[44px] px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:bg-gray-300 text-white text-sm font-medium'
                                        }, selfData.approvalRequired ? '申请兑换' : '兑换')
                                    ))
                                )
                            ),
                            selfData.petEnabled && selfData.pet && h('div', { className: 'space-y-2 pt-2 border-t border-gray-100' },
                                h('div', { className: 'flex items-center justify-between' },
                                    h('h4', { className: 'text-sm font-bold text-gray-800' }, `我的宠物 · ${selfData.pet.nickname} (Lv.${selfData.pet.level})`),
                                    !selfData.pet.hatchedAt && h('button', {
                                        type: 'button',
                                        disabled: selfBusy,
                                        onClick: () => handleSelfPetCare('hatch'),
                                        className: 'min-h-[44px] px-4 py-1.5 rounded-lg bg-blue-600 text-white text-sm font-medium'
                                    }, '立即孵化')
                                ),
                                selfData.pet.hatchedAt > 0 && h('div', { className: 'flex flex-wrap gap-2' },
                                    (selfData.pet.shopItems || []).map((it) => h('button', {
                                        key: it.id,
                                        type: 'button',
                                        disabled: selfBusy,
                                        onClick: () => handleSelfPetCare('buy', it.id),
                                        className: 'min-h-[44px] px-3 py-1.5 rounded-lg border border-gray-200 bg-gray-50 hover:bg-blue-50 text-sm font-medium text-gray-800'
                                    }, `${it.name} (${it.price}分)`))
                                )
                            )
                        )
                    )
                )
            )
        );
    }

    const root = ReactDOM.createRoot(document.getElementById('root'));
    root.render(h(KioskApp));
})();
