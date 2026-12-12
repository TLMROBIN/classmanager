(function () {
    const PERMISSION_LABELS = [
        { key: 'pointsWrite', label: '积分登记与加减分' },
        { key: 'attendanceWrite', label: '考勤打卡与修正' },
        { key: 'examsRead', label: '查看成绩档案' },
        { key: 'examsWrite', label: '录入/编辑成绩' },
        { key: 'treasureRedeem', label: '藏宝阁核销与管理' },
        { key: 'messagesModerate', label: '留言审核与悄悄话' },
        { key: 'growthRead', label: '查看/导出成长档案' },
        { key: 'rosterManage', label: '名册/班委/PIN管理' }
    ];

    const DEFAULT_COLLAB_PERMS = {
        pointsWrite: true,
        attendanceWrite: true,
        examsRead: false,
        examsWrite: false,
        treasureRedeem: false,
        messagesModerate: false,
        growthRead: true,
        rosterManage: false
    };

    const STANDARD_CATEGORIES = ['学业', '纪律', '卫生', '出勤', '班务', '兑奖', '待定'];
    const STANDARD_DIMENSIONS = ['思想品德', '学业水平', '身心健康', '艺术素养', '社会实践'];

    const CATEGORY_EXPLANATIONS = {
        学业: '课堂表现、作业完成、背诵过关、学科竞赛等学习维度的正向与规范记录。',
        纪律: '课堂纪律、两操集会、常规守纪、宿舍规范等行为习惯记录。',
        卫生: '教室保洁、值日检查、寝室卫生等环境与劳动习惯记录。',
        出勤: '早读、午练、晚自习及日常考勤准点/迟到/缺勤记录。',
        班务: '班委履职、班级值班、志愿服务与班级事务贡献记录。',
        兑奖: '藏宝阁积分兑换、消费及物品核销记录（不计入惩罚扣分）。',
        待定: '尚未归入上述标准分类的补充记录。'
    };

    window.createStage2TeacherPanels = function createStage2TeacherPanels(deps) {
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
            throw new Error('Stage 2 teacher panel dependencies are missing');
        }

        function CollabPanel({ testMode: tm, testSessionId: tsid }) {
            const activeTm = tm !== undefined ? tm : testMode;
            const activeTsid = tsid !== undefined ? tsid : testSessionId;
            const [busy, setBusy] = useState(false);
            const [classesInfo, setClassesInfo] = useState({ currentClassId: '', classes: [], schoolViewer: null });
            const [collabInfo, setCollabInfo] = useState(null);
            const [candidateQuery, setCandidateQuery] = useState('');
            const [candidates, setCandidates] = useState([]);
            const [inviteTargetId, setInviteTargetId] = useState('');
            const [invitePerms, setInvitePerms] = useState({ ...DEFAULT_COLLAB_PERMS });

            const [transferTargetId, setTransferTargetId] = useState('');
            const [transferPassword, setTransferPassword] = useState('');
            const [keepAsCollab, setKeepAsCollab] = useState(false);
            const [keepPerms, setKeepPerms] = useState({ ...DEFAULT_COLLAB_PERMS });

            const [nextGradeLabel, setNextGradeLabel] = useState('');
            const [nextTitle, setNextTitle] = useState('');
            const [nextCatalogCode, setNextCatalogCode] = useState('');
            const [termLabel, setTermLabel] = useState('');

            const [activeStudents, setActiveStudents] = useState([]);
            const [archivedStudents, setArchivedStudents] = useState([]);
            const [selectedEnrollmentId, setSelectedEnrollmentId] = useState('');
            const [transferMode, setTransferMode] = useState('archive');
            const [targetClassId, setTargetClassId] = useState('');
            const [transferReason, setTransferReason] = useState('');

            const loadCollabData = useCallback(async () => {
                setBusy(true);
                try {
                    const [clsRes, colRes, archRes] = await Promise.all([
                        apiRequest('/api/teacher/classes'),
                        apiRequest('/api/teacher/collaborators'),
                        apiRequest('/api/teacher/students/archived').catch(() => ({ students: [] }))
                    ]);
                    if (clsRes?.requestedClassRevoked && typeof window.__setActiveClassId__ === 'function') {
                        window.__setActiveClassId__(clsRes.currentClassId || '');
                    }
                    setClassesInfo({
                        currentClassId: clsRes.currentClassId || '',
                        classes: Array.isArray(clsRes.classes) ? clsRes.classes : [],
                        schoolViewer: clsRes.schoolViewer || null
                    });
                    setCollabInfo(colRes);
                    setArchivedStudents(Array.isArray(archRes.students) ? archRes.students : []);
                    if (colRes?.myRole === 'owner') {
                        const [pinsRes, candRes] = await Promise.all([
                            apiRequest('/api/teacher/students/pins').catch(() => ({ students: [] })),
                            apiRequest('/api/teacher/collaborators/candidates').catch(() => ({ candidates: [] }))
                        ]);
                        setActiveStudents(Array.isArray(pinsRes.students) ? pinsRes.students : []);
                        setCandidates(Array.isArray(candRes.candidates) ? candRes.candidates : []);
                    } else {
                        setActiveStudents([]);
                        setCandidates([]);
                    }
                } catch (err) {
                    showToast('error', err.message || '加载多班与协作信息失败');
                } finally {
                    setBusy(false);
                }
            }, []);

            useEffect(() => {
                void loadCollabData();
            }, [loadCollabData, activeTm, activeTsid]);

            const handleSwitchClass = async (classId) => {
                if (typeof window.__setActiveClassId__ === 'function') {
                    window.__setActiveClassId__(classId);
                }
                await refreshParentClassData();
                await loadCollabData();
                showToast('success', '已切换当前操作班级');
            };

            const handleSearchCandidates = async () => {
                try {
                    const res = await apiRequest(`/api/teacher/collaborators/candidates?q=${encodeURIComponent(candidateQuery.trim())}`);
                    setCandidates(Array.isArray(res.candidates) ? res.candidates : []);
                } catch (err) {
                    showToast('error', err.message || '搜索教师失败');
                }
            };

            const handleInviteCollaborator = async () => {
                if (!inviteTargetId) {
                    showToast('error', '请先选择要邀请的教师');
                    return;
                }
                setBusy(true);
                try {
                    await apiRequest('/api/teacher/collaborators', {
                        method: 'POST',
                        body: { teacherId: Number(inviteTargetId), permissions: invitePerms }
                    });
                    setInviteTargetId('');
                    await loadCollabData();
                    showToast('success', '已邀请协管教师');
                } catch (err) {
                    showToast('error', err.message || '邀请协管失败');
                } finally {
                    setBusy(false);
                }
            };

            const handleToggleMemberPerm = async (member, key) => {
                const nextPerms = { ...(member.permissions || {}), [key]: !member.permissions?.[key] };
                try {
                    await apiRequest(`/api/teacher/collaborators/${encodeURIComponent(member.teacherId)}`, {
                        method: 'PUT',
                        body: { permissions: nextPerms }
                    });
                    await loadCollabData();
                    showToast('success', `已更新 ${member.username} 的协管权限`);
                } catch (err) {
                    showToast('error', err.message || '更新协管权限失败');
                }
            };

            const handleRemoveCollaborator = async (member) => {
                try {
                    const res = await apiRequest(`/api/teacher/collaborators/${encodeURIComponent(member.teacherId)}`, {
                        method: 'DELETE'
                    });
                    if (res?.selfRemoved && typeof window.__setActiveClassId__ === 'function') {
                        window.__setActiveClassId__('');
                        await refreshParentClassData();
                    }
                    await loadCollabData();
                    showToast('success', res?.selfRemoved ? '已退出当前班级协作' : '已移除协管成员');
                } catch (err) {
                    showToast('error', err.message || '移除协管失败');
                }
            };

            const handleTransferOwner = async () => {
                if (!transferTargetId || !transferPassword) {
                    showToast('error', '请选择接任教师并输入当前账号密码');
                    return;
                }
                setBusy(true);
                try {
                    await apiRequest('/api/teacher/class/transfer-owner', {
                        method: 'POST',
                        body: {
                            targetTeacherId: Number(transferTargetId),
                            currentPassword: transferPassword,
                            keepAsCollaborator: keepAsCollab,
                            collaboratorPermissions: keepPerms
                        }
                    });
                    setTransferPassword('');
                    setTransferTargetId('');
                    if (!keepAsCollab && typeof window.__setActiveClassId__ === 'function') {
                        window.__setActiveClassId__('');
                    }
                    await refreshParentClassData();
                    await loadCollabData();
                    showToast('success', '班级主权移交完成');
                } catch (err) {
                    showToast('error', err.message || '主权移交失败');
                } finally {
                    setBusy(false);
                }
            };

            const handlePromoteClass = async () => {
                if (!nextGradeLabel.trim()) {
                    showToast('error', '请填写目标年级名称');
                    return;
                }
                setBusy(true);
                try {
                    await apiRequest('/api/teacher/class/promote', {
                        method: 'POST',
                        body: {
                            nextGradeLabel: nextGradeLabel.trim(),
                            nextTitle: nextTitle.trim() || undefined,
                            nextCatalogCode: nextCatalogCode.trim() || undefined,
                            termLabel: termLabel.trim() || undefined
                        }
                    });
                    setNextGradeLabel('');
                    setNextTitle('');
                    setNextCatalogCode('');
                    setTermLabel('');
                    await refreshParentClassData();
                    await loadCollabData();
                    showToast('success', '全班升年级完成，学生积分与历史账本已延续');
                } catch (err) {
                    showToast('error', err.message || '升班失败');
                } finally {
                    setBusy(false);
                }
            };

            const handleStudentTransfer = async () => {
                if (!selectedEnrollmentId) {
                    showToast('error', '请先选择要操作的学生');
                    return;
                }
                if (transferMode === 'transfer' && !targetClassId) {
                    showToast('error', '请选择转入目标班级');
                    return;
                }
                setBusy(true);
                try {
                    await apiRequest(`/api/teacher/students/${encodeURIComponent(selectedEnrollmentId)}/transfer`, {
                        method: 'POST',
                        body: {
                            mode: transferMode,
                            targetClassId: transferMode === 'transfer' ? targetClassId : undefined,
                            reason: transferReason.trim() || undefined
                        }
                    });
                    setSelectedEnrollmentId('');
                    setTransferReason('');
                    await refreshParentClassData();
                    await loadCollabData();
                    showToast('success', transferMode === 'transfer' ? '学生已完成转班' : '学生已归档离班');
                } catch (err) {
                    showToast('error', err.message || '学生归档/转班失败');
                } finally {
                    setBusy(false);
                }
            };

            const isOwner = collabInfo?.myRole === 'owner';
            const otherClasses = (classesInfo.classes || []).filter(c => c.classId !== classesInfo.currentClassId && (c.role === 'owner' || c.permissions?.rosterManage));

            return h('div', { className: 'space-y-6' },
                // 1. 多班列表与切换
                h('div', { className: 'bg-white rounded-xl border border-gray-200 p-6 space-y-4' },
                    h('div', { className: 'flex items-center justify-between' },
                        h('div', null,
                            h('h3', { className: 'text-base font-bold text-gray-800' }, '我的班级与多班切换'),
                            h('p', { className: 'text-xs text-gray-500 mt-0.5' }, '切换后顶部积分/考勤/藏宝阁将统一使用所选班级上下文 (X-Class-Id)')
                        ),
                        busy && h('span', { className: 'text-xs text-blue-600' }, '同步中...')
                    ),
                    h('div', { className: 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3' },
                        (classesInfo.classes || []).map(cls => h('div', {
                            key: cls.classId,
                            className: `p-4 rounded-xl border space-y-2 ${cls.classId === classesInfo.currentClassId ? 'border-blue-500 bg-blue-50' : 'border-gray-200 bg-white'}`
                        },
                            h('div', { className: 'flex items-center justify-between gap-2' },
                                h('span', { className: 'font-bold text-sm text-gray-800 truncate' }, cls.title),
                                h('span', { className: `px-2 py-0.5 rounded text-xs font-medium ${cls.role === 'owner' ? 'bg-indigo-100 text-indigo-700' : 'bg-amber-100 text-amber-800'}` }, cls.role === 'owner' ? '主班主任' : '协管')
                            ),
                            h('div', { className: 'text-xs text-gray-500' }, `${cls.gradeLabel || '未标年级'} · 在籍 ${cls.activeStudentCount} 人 · 班主任 ${cls.ownerUsername}`),
                            cls.classId !== classesInfo.currentClassId
                                ? h('button', {
                                    type: 'button',
                                    onClick: () => handleSwitchClass(cls.classId),
                                    className: 'w-full min-h-[38px] px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium'
                                }, '切换到此班')
                                : h('div', { className: 'text-xs font-semibold text-blue-700' }, '当前操作班级')
                        ))
                    )
                ),

                // 2. 协管团队与权限矩阵
                h('div', { className: 'bg-white rounded-xl border border-gray-200 p-6 space-y-4' },
                    h('h3', { className: 'text-base font-bold text-gray-800' }, `班级协作团队（主班主任：${collabInfo?.owner?.username || '-'}）`),
                    isOwner && h('div', { className: 'p-4 rounded-xl bg-gray-50 border border-gray-200 space-y-3' },
                        h('div', { className: 'text-sm font-semibold text-gray-800' }, '邀请协管老师'),
                        h('div', { className: 'flex flex-wrap gap-2' },
                            h('input', {
                                type: 'text',
                                value: candidateQuery,
                                onChange: (e) => setCandidateQuery(e.target.value),
                                placeholder: '按教师用户名模糊搜索...',
                                className: 'min-h-[40px] px-3 py-1.5 border border-gray-300 rounded-lg text-sm bg-white'
                            }),
                            h('button', {
                                type: 'button',
                                onClick: handleSearchCandidates,
                                className: 'min-h-[40px] px-3 py-1.5 rounded-lg bg-gray-200 hover:bg-gray-300 text-gray-800 text-xs font-medium'
                            }, '搜索候选教师'),
                            h('select', {
                                value: inviteTargetId,
                                onChange: (e) => setInviteTargetId(e.target.value),
                                className: 'min-h-[40px] px-3 py-1.5 border border-gray-300 rounded-lg text-sm bg-white flex-1'
                            },
                                h('option', { value: '' }, '-- 选择待邀请教师 --'),
                                candidates.map(c => h('option', { key: c.id, value: String(c.id) }, `${c.username} (#${c.id})`))
                            ),
                            h('button', {
                                type: 'button',
                                onClick: handleInviteCollaborator,
                                className: 'min-h-[40px] px-4 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium'
                            }, '确认邀请')
                        ),
                        h('div', { className: 'grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1' },
                            PERMISSION_LABELS.map(p => h('label', { key: p.key, className: 'flex items-center gap-1.5 text-xs text-gray-700 cursor-pointer' },
                                h('input', {
                                    type: 'checkbox',
                                    checked: Boolean(invitePerms[p.key]),
                                    onChange: () => setInvitePerms(prev => ({ ...prev, [p.key]: !prev[p.key] }))
                                }),
                                p.label
                            ))
                        )
                    ),

                    (collabInfo?.collaborators || []).length === 0
                        ? h('div', { className: 'text-sm text-gray-400 py-4 text-center' }, '本班暂无协管教师')
                        : h('div', { className: 'space-y-3' },
                            (collabInfo?.collaborators || []).map(member => h('div', { key: member.teacherId, className: 'p-4 rounded-xl border border-gray-200 space-y-2' },
                                h('div', { className: 'flex items-center justify-between' },
                                    h('span', { className: 'font-semibold text-sm text-gray-800' }, `${member.username}（协管）`),
                                    (isOwner || Number(member.teacherId) === Number(collabInfo?.myTeacherId)) && h('button', {
                                        type: 'button',
                                        onClick: () => handleRemoveCollaborator(member),
                                        className: 'px-3 py-1 rounded bg-red-50 hover:bg-red-100 text-red-600 text-xs font-medium'
                                    }, isOwner ? '移除协管' : '退出协作')
                                ),
                                h('div', { className: 'grid grid-cols-2 sm:grid-cols-4 gap-2' },
                                    PERMISSION_LABELS.map(p => h('label', { key: p.key, className: 'flex items-center gap-1.5 text-xs text-gray-700' },
                                        h('input', {
                                            type: 'checkbox',
                                            disabled: !isOwner,
                                            checked: Boolean(member.permissions?.[p.key]),
                                            onChange: () => handleToggleMemberPerm(member, p.key)
                                        }),
                                        p.label
                                    ))
                                )
                            ))
                        )
                ),

                // 3. 仅 owner 可见：主权移交 + 升班 + 转班/归档
                isOwner && h('div', { className: 'grid grid-cols-1 lg:grid-cols-2 gap-6' },
                    h('div', { className: 'bg-white rounded-xl border border-gray-200 p-6 space-y-3' },
                        h('h3', { className: 'text-base font-bold text-gray-800' }, '班级主权移交（仅主班主任）'),
                        h('p', { className: 'text-xs text-gray-500' }, '将本班主班主任权限移交给接任教师（需验证当前账号登录密码）'),
                        h('select', {
                            value: transferTargetId,
                            onChange: (e) => setTransferTargetId(e.target.value),
                            className: 'w-full min-h-[40px] px-3 py-1.5 border border-gray-300 rounded-lg text-sm bg-white'
                        },
                            h('option', { value: '' }, '-- 选择接任教师 --'),
                            (collabInfo?.collaborators || []).map(c => h('option', { key: `col_${c.teacherId}`, value: String(c.teacherId) }, `${c.username}（当前协管）`)),
                            candidates.map(c => h('option', { key: `cand_${c.id}`, value: String(c.id) }, `${c.username} (#${c.id})`))
                        ),
                        h('input', {
                            type: 'password',
                            value: transferPassword,
                            onChange: (e) => setTransferPassword(e.target.value),
                            placeholder: '输入当前登录密码确认移交',
                            className: 'w-full min-h-[40px] px-3 py-1.5 border border-gray-300 rounded-lg text-sm'
                        }),
                        h('label', { className: 'flex items-center gap-2 text-xs text-gray-700 cursor-pointer' },
                            h('input', {
                                type: 'checkbox',
                                checked: keepAsCollab,
                                onChange: (e) => setKeepAsCollab(e.target.checked)
                            }),
                            '移交后保留原班主任为本班协管'
                        ),
                        h('button', {
                            type: 'button',
                            onClick: handleTransferOwner,
                            className: 'w-full min-h-[42px] px-4 py-2 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-sm font-medium'
                        }, '确认移交班级主权')
                    ),

                    h('div', { className: 'bg-white rounded-xl border border-gray-200 p-6 space-y-3' },
                        h('h3', { className: 'text-base font-bold text-gray-800' }, '全班升年级（保留全部积分与历史）'),
                        h('p', { className: 'text-xs text-gray-500' }, '保持班级 ID 与学生积分支出账本连续，更新年级与学年记录'),
                        h('div', { className: 'grid grid-cols-1 sm:grid-cols-2 gap-2' },
                            h('input', {
                                type: 'text',
                                value: nextGradeLabel,
                                onChange: (e) => setNextGradeLabel(e.target.value),
                                placeholder: '新年级，如：八年级（必填）',
                                className: 'min-h-[40px] px-3 py-1.5 border border-gray-300 rounded-lg text-sm'
                            }),
                            h('input', {
                                type: 'text',
                                value: nextTitle,
                                onChange: (e) => setNextTitle(e.target.value),
                                placeholder: '新班名（可选）',
                                className: 'min-h-[40px] px-3 py-1.5 border border-gray-300 rounded-lg text-sm'
                            }),
                            h('input', {
                                type: 'text',
                                value: termLabel,
                                onChange: (e) => setTermLabel(e.target.value),
                                placeholder: '学期标记，如：2026秋',
                                className: 'min-h-[40px] px-3 py-1.5 border border-gray-300 rounded-lg text-sm'
                            }),
                            h('input', {
                                type: 'text',
                                value: nextCatalogCode,
                                onChange: (e) => setNextCatalogCode(e.target.value),
                                placeholder: '新目录编码（校园模式可选）',
                                className: 'min-h-[40px] px-3 py-1.5 border border-gray-300 rounded-lg text-sm'
                            })
                        ),
                        h('button', {
                            type: 'button',
                            onClick: handlePromoteClass,
                            className: 'w-full min-h-[42px] px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium'
                        }, '执行全班升年级')
                    )
                ),

                // 4. 个别学生归档/转班 + 历史归档学生列表
                h('div', { className: 'bg-white rounded-xl border border-gray-200 p-6 space-y-4' },
                    h('h3', { className: 'text-base font-bold text-gray-800' }, '学生离班归档与跨班转出'),
                    isOwner && h('div', { className: 'grid grid-cols-1 md:grid-cols-5 gap-2 items-center' },
                        h('select', {
                            value: selectedEnrollmentId,
                            onChange: (e) => setSelectedEnrollmentId(e.target.value),
                            className: 'min-h-[40px] px-3 py-1.5 border border-gray-300 rounded-lg text-sm bg-white'
                        },
                            h('option', { value: '' }, '-- 选择在籍学生 --'),
                            activeStudents.map(s => h('option', { key: s.enrollmentId, value: s.enrollmentId }, s.name))
                        ),
                        h('select', {
                            value: transferMode,
                            onChange: (e) => setTransferMode(e.target.value),
                            className: 'min-h-[40px] px-3 py-1.5 border border-gray-300 rounded-lg text-sm bg-white'
                        },
                            h('option', { value: 'archive' }, '离班归档 (archive)'),
                            h('option', { value: 'transfer' }, '转入其他班 (transfer)')
                        ),
                        transferMode === 'transfer'
                            ? h('select', {
                                value: targetClassId,
                                onChange: (e) => setTargetClassId(e.target.value),
                                className: 'min-h-[40px] px-3 py-1.5 border border-gray-300 rounded-lg text-sm bg-white'
                            },
                                h('option', { value: '' }, '-- 选择目标班级 --'),
                                otherClasses.map(c => h('option', { key: c.classId, value: c.classId }, c.title))
                            )
                            : h('div', { className: 'text-xs text-gray-400 px-2' }, '原班记录完整封存归档'),
                        h('input', {
                            type: 'text',
                            value: transferReason,
                            onChange: (e) => setTransferReason(e.target.value),
                            placeholder: '原因说明（可选）',
                            className: 'min-h-[40px] px-3 py-1.5 border border-gray-300 rounded-lg text-sm'
                        }),
                        h('button', {
                            type: 'button',
                            onClick: handleStudentTransfer,
                            className: 'min-h-[40px] px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium'
                        }, '确认执行')
                    ),

                    h('div', { className: 'border-t border-gray-100 pt-3' },
                        h('div', { className: 'text-xs font-semibold text-gray-600 mb-2' }, `本班历史已归档学生（${archivedStudents.length}）`),
                        archivedStudents.length === 0
                            ? h('div', { className: 'text-xs text-gray-400' }, '暂无已归档学生')
                            : h('div', { className: 'grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2' },
                                archivedStudents.map(st => h('div', { key: st.enrollmentId, className: 'p-3 rounded-lg bg-gray-50 border border-gray-200 text-xs space-y-1' },
                                    h('div', { className: 'font-semibold text-gray-800' }, `${st.name}${st.studentNo ? ` (${st.studentNo})` : ''}`),
                                    h('div', { className: 'text-gray-500' }, `自在 ${st.zizai} · 余额 ${st.balance} · 归档 ${st.archivedAt || '-'}`)
                                ))
                            )
                    )
                )
            );
        }

        function TaxonomyPanel({ testMode: tm, testSessionId: tsid }) {
            const activeTm = tm !== undefined ? tm : testMode;
            const activeTsid = tsid !== undefined ? tsid : testSessionId;
            const [taxData, setTaxData] = useState(null);
            const [mappingDraft, setMappingDraft] = useState({});
            const [subList, setSubList] = useState([]);
            const [newSubName, setNewSubName] = useState('');
            const [newSubCategory, setNewSubCategory] = useState('学业');
            const [newSubDimension, setNewSubDimension] = useState('');

            const loadTaxonomy = useCallback(async () => {
                try {
                    const res = await apiRequest('/api/teacher/taxonomy');
                    setTaxData(res);
                    setMappingDraft(res.compEvalMapping || {});
                    const subs = Object.entries(res.customSubCategories || {}).map(([name, cfg]) => ({
                        name,
                        category: cfg?.category || '待定',
                        compEvalDimension: cfg?.compEvalDimension || ''
                    }));
                    setSubList(subs);
                } catch (err) {
                    showToast('error', err.message || '加载口径配置失败');
                }
            }, []);

            useEffect(() => {
                void loadTaxonomy();
            }, [loadTaxonomy, activeTm, activeTsid]);

            const handleSaveMapping = async () => {
                try {
                    const customSubCategories = {};
                    subList.forEach(item => {
                        if (!item.name.trim()) return;
                        customSubCategories[item.name.trim()] = {
                            category: item.category,
                            compEvalDimension: item.compEvalDimension || null
                        };
                    });
                    await apiRequest('/api/teacher/taxonomy', {
                        method: 'PUT',
                        body: { compEvalMapping: mappingDraft, customSubCategories }
                    });
                    await loadTaxonomy();
                    showToast('success', '本班综评映射与子分类配置已保存');
                } catch (err) {
                    showToast('error', err.message || '保存口径配置失败');
                }
            };

            const handleResetToSchoolDefault = async () => {
                try {
                    await apiRequest('/api/teacher/taxonomy', {
                        method: 'PUT',
                        body: { resetToSchoolDefault: true }
                    });
                    await loadTaxonomy();
                    showToast('success', '已恢复为全校默认综评映射');
                } catch (err) {
                    showToast('error', err.message || '重置失败');
                }
            };

            const handleAddSubCategory = () => {
                const name = newSubName.trim();
                if (!name) return;
                setSubList(prev => [
                    ...prev.filter(item => item.name !== name),
                    { name, category: newSubCategory, compEvalDimension: newSubDimension }
                ]);
                setNewSubName('');
            };

            return h('div', { className: 'space-y-6' },
                h('div', { className: 'bg-white rounded-xl border border-gray-200 p-6 space-y-4' },
                    h('div', { className: 'flex flex-wrap items-center justify-between gap-2' },
                        h('div', null,
                            h('h3', { className: 'text-base font-bold text-gray-800' }, '七大标准分类与综评五维口径映射'),
                            h('p', { className: 'text-xs text-gray-500 mt-0.5' }, taxData?.hasClassOverride ? '当前使用：本班自定义覆盖映射' : '当前使用：全校默认映射')
                        ),
                        h('div', { className: 'flex gap-2' },
                            h('button', {
                                type: 'button',
                                onClick: handleResetToSchoolDefault,
                                className: 'min-h-[38px] px-3 py-1.5 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-700 text-xs font-medium'
                            }, '一键恢复校级默认'),
                            h('button', {
                                type: 'button',
                                onClick: handleSaveMapping,
                                className: 'min-h-[38px] px-4 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium'
                            }, '保存本班口径')
                        )
                    ),
                    h('div', { className: 'space-y-2' },
                        STANDARD_CATEGORIES.map(cat => h('div', { key: cat, className: 'grid grid-cols-1 md:grid-cols-4 gap-3 items-center p-3 rounded-lg bg-gray-50 border border-gray-200' },
                            h('div', { className: 'font-semibold text-sm text-gray-800' }, cat),
                            h('div', { className: 'md:col-span-2 text-xs text-gray-500' }, CATEGORY_EXPLANATIONS[cat]),
                            h('div', { className: 'flex items-center gap-2' },
                                h('select', {
                                    value: mappingDraft[cat] || taxData?.schoolDefaultMapping?.[cat] || '思想品德',
                                    onChange: (e) => setMappingDraft(prev => ({ ...prev, [cat]: e.target.value })),
                                    className: 'w-full min-h-[38px] px-2.5 py-1 border border-gray-300 rounded-lg text-xs bg-white'
                                }, STANDARD_DIMENSIONS.map(dim => h('option', { key: dim, value: dim }, dim)))
                            )
                        ))
                    )
                ),

                h('div', { className: 'bg-white rounded-xl border border-gray-200 p-6 space-y-4' },
                    h('h3', { className: 'text-base font-bold text-gray-800' }, '自定义子分类归属映射'),
                    h('div', { className: 'grid grid-cols-1 sm:grid-cols-4 gap-2' },
                        h('input', {
                            type: 'text',
                            value: newSubName,
                            onChange: (e) => setNewSubName(e.target.value),
                            placeholder: '子分类名称，如：古诗背诵',
                            className: 'min-h-[40px] px-3 py-1.5 border border-gray-300 rounded-lg text-sm'
                        }),
                        h('select', {
                            value: newSubCategory,
                            onChange: (e) => setNewSubCategory(e.target.value),
                            className: 'min-h-[40px] px-3 py-1.5 border border-gray-300 rounded-lg text-sm bg-white'
                        }, STANDARD_CATEGORIES.map(c => h('option', { key: c, value: c }, c))),
                        h('select', {
                            value: newSubDimension,
                            onChange: (e) => setNewSubDimension(e.target.value),
                            className: 'min-h-[40px] px-3 py-1.5 border border-gray-300 rounded-lg text-sm bg-white'
                        },
                            h('option', { value: '' }, '跟随标准分类映射'),
                            STANDARD_DIMENSIONS.map(d => h('option', { key: d, value: d }, d))
                        ),
                        h('button', {
                            type: 'button',
                            onClick: handleAddSubCategory,
                            className: 'min-h-[40px] px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium'
                        }, '添加子分类')
                    ),
                    subList.length === 0
                        ? h('div', { className: 'text-xs text-gray-400' }, '暂无自定义子分类，添加后请点击上方“保存本班口径”生效。')
                        : h('div', { className: 'space-y-2' },
                            subList.map(item => h('div', { key: item.name, className: 'flex items-center justify-between p-2.5 rounded-lg border border-gray-200 text-xs' },
                                h('span', null, `${item.name} → 标准分类「${item.category}」 / 综评「${item.compEvalDimension || '跟随分类'}」`),
                                h('button', {
                                    type: 'button',
                                    onClick: () => setSubList(prev => prev.filter(x => x.name !== item.name)),
                                    className: 'text-red-600 hover:underline'
                                }, '移除')
                            ))
                        )
                )
            );
        }

        function GrowthPanel({ testMode: tm, testSessionId: tsid }) {
            const activeTm = tm !== undefined ? tm : testMode;
            const activeTsid = tsid !== undefined ? tsid : testSessionId;
            const [startDate, setStartDate] = useState('');
            const [endDate, setEndDate] = useState('');
            const [includeArchived, setIncludeArchived] = useState(false);
            const [includeCrossClass, setIncludeCrossClass] = useState(true);
            const [summaryList, setSummaryList] = useState([]);
            const [selectedArchive, setSelectedArchive] = useState(null);

            const loadSummary = useCallback(async () => {
                try {
                    const qs = new URLSearchParams();
                    if (startDate) qs.set('startDate', startDate);
                    if (endDate) qs.set('endDate', endDate);
                    if (includeArchived) qs.set('includeArchived', '1');
                    if (includeCrossClass) qs.set('includeCrossClass', '1');
                    const res = await apiRequest(`/api/teacher/growth-archive/summary?${qs.toString()}`);
                    setSummaryList(Array.isArray(res.students) ? res.students : []);
                } catch (err) {
                    showToast('error', err.message || '加载成长档案列表失败');
                }
            }, [startDate, endDate, includeArchived, includeCrossClass]);

            useEffect(() => {
                void loadSummary();
            }, [loadSummary, activeTm, activeTsid]);

            const handleViewStudent = async (enrollmentId) => {
                try {
                    const qs = new URLSearchParams();
                    if (startDate) qs.set('startDate', startDate);
                    if (endDate) qs.set('endDate', endDate);
                    qs.set('includeCrossClass', includeCrossClass ? '1' : '0');
                    const res = await apiRequest(`/api/teacher/growth-archive/students/${encodeURIComponent(enrollmentId)}?${qs.toString()}`);
                    setSelectedArchive(res.archive || null);
                } catch (err) {
                    showToast('error', err.message || '加载个人成长档案失败');
                }
            };

            const handleExportHtml = async (enrollmentId, studentName) => {
                try {
                    const qs = new URLSearchParams({ format: 'html', includeCrossClass: includeCrossClass ? '1' : '0' });
                    if (startDate) qs.set('startDate', startDate);
                    if (endDate) qs.set('endDate', endDate);
                    const headers = typeof buildHeaders === 'function' ? buildHeaders() : {};
                    const res = await fetch(`/api/teacher/growth-archive/students/${encodeURIComponent(enrollmentId)}/export?${qs.toString()}`, {
                        headers,
                        cache: 'no-store'
                    });
                    if (!res.ok) {
                        const txt = await res.text();
                        throw new Error(txt || `导出失败 (${res.status})`);
                    }
                    const htmlText = await res.text();
                    const blob = new Blob([htmlText], { type: 'text/html;charset=utf-8' });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = `${studentName || 'student'}-growth-archive.html`;
                    document.body.appendChild(a);
                    a.click();
                    document.body.removeChild(a);
                    URL.revokeObjectURL(url);
                    showToast('success', '已导出可打印 HTML 成长报告');
                } catch (err) {
                    showToast('error', err.message || '导出成长报告失败');
                }
            };

            return h('div', { className: 'space-y-6' },
                h('div', { className: 'bg-white rounded-xl border border-gray-200 p-6 space-y-4' },
                    h('div', { className: 'flex flex-wrap items-center justify-between gap-3' },
                        h('div', null,
                            h('h3', { className: 'text-base font-bold text-gray-800' }, '学生成长档案与综评汇总'),
                            h('p', { className: 'text-xs text-gray-500 mt-0.5' }, '严格不含考试成绩明细与悄悄话，支持跨学期/跨班历程与可打印报告导出')
                        ),
                        h('div', { className: 'flex flex-wrap items-center gap-2 text-xs' },
                            h('input', { type: 'date', value: startDate, onChange: (e) => setStartDate(e.target.value), className: 'px-2.5 py-1.5 border border-gray-300 rounded-lg' }),
                            h('input', { type: 'date', value: endDate, onChange: (e) => setEndDate(e.target.value), className: 'px-2.5 py-1.5 border border-gray-300 rounded-lg' }),
                            h('label', { className: 'flex items-center gap-1 cursor-pointer' },
                                h('input', { type: 'checkbox', checked: includeArchived, onChange: (e) => setIncludeArchived(e.target.checked) }),
                                '含已归档'
                            ),
                            h('label', { className: 'flex items-center gap-1 cursor-pointer' },
                                h('input', { type: 'checkbox', checked: includeCrossClass, onChange: (e) => setIncludeCrossClass(e.target.checked) }),
                                '跨班聚合'
                            ),
                            h('button', { type: 'button', onClick: loadSummary, className: 'px-3 py-1.5 rounded-lg bg-blue-600 text-white font-medium' }, '刷新')
                        )
                    ),

                    summaryList.length === 0
                        ? h('div', { className: 'text-sm text-gray-400 py-6 text-center' }, '暂无学生档案数据')
                        : h('div', { className: 'overflow-x-auto' },
                            h('table', { className: 'w-full text-xs' },
                                h('thead', { className: 'bg-gray-50' },
                                    h('tr', null,
                                        h('th', { className: 'px-3 py-2 text-left text-gray-600' }, '姓名'),
                                        h('th', { className: 'px-3 py-2 text-left text-gray-600' }, '状态'),
                                        h('th', { className: 'px-3 py-2 text-left text-gray-600' }, '正向激励'),
                                        h('th', { className: 'px-3 py-2 text-left text-gray-600' }, '出勤/准点'),
                                        h('th', { className: 'px-3 py-2 text-left text-gray-600' }, '班委/任务'),
                                        h('th', { className: 'px-3 py-2 text-right text-gray-600' }, '操作')
                                    )
                                ),
                                h('tbody', { className: 'divide-y divide-gray-100' },
                                    summaryList.map(st => h('tr', { key: st.enrollmentId },
                                        h('td', { className: 'px-3 py-2 font-semibold text-gray-800' }, st.name),
                                        h('td', { className: 'px-3 py-2' }, st.status === 'active' ? '在籍' : '已归档'),
                                        h('td', { className: 'px-3 py-2 text-green-700 font-mono' }, `+${st.positivePoints} (${st.positiveEntries}次)`),
                                        h('td', { className: 'px-3 py-2 font-mono' }, `${st.attendanceRate}% / ${st.punctualRate}%`),
                                        h('td', { className: 'px-3 py-2' }, `${st.dutyCount} / ${st.completedTaskCount}`),
                                        h('td', { className: 'px-3 py-2 text-right space-x-2' },
                                            h('button', { type: 'button', onClick: () => handleViewStudent(st.enrollmentId), className: 'text-blue-600 hover:underline' }, '查看档案'),
                                            h('button', { type: 'button', onClick: () => handleExportHtml(st.enrollmentId, st.name), className: 'text-indigo-600 hover:underline' }, '导出HTML')
                                        )
                                    ))
                                )
                            )
                        )
                ),

                selectedArchive && h('div', { className: 'bg-white rounded-xl border border-blue-200 p-6 space-y-5' },
                    h('div', { className: 'flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 pb-3' },
                        h('div', null,
                            h('h4', { className: 'text-base font-bold text-gray-800' }, `${selectedArchive.student?.name || ''} · 综合素质成长档案`),
                            h('div', { className: 'text-xs text-gray-500 mt-0.5' }, `当前班级：${selectedArchive.student?.currentClassTitle || '-'} · 跨班记录 ${selectedArchive.classJourney?.length || 0} 段`)
                        ),
                        h('div', { className: 'flex gap-2' },
                            h('button', {
                                type: 'button',
                                onClick: () => handleExportHtml(selectedArchive.student?.enrollmentId, selectedArchive.student?.name),
                                className: 'px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-medium'
                            }, '导出打印报告 (HTML)'),
                            h('button', {
                                type: 'button',
                                onClick: () => setSelectedArchive(null),
                                className: 'px-3 py-1.5 rounded-lg bg-gray-100 text-gray-700 text-xs'
                            }, '关闭详情')
                        )
                    ),
                    h('div', { className: 'grid grid-cols-1 md:grid-cols-5 gap-3' },
                        (selectedArchive.dimensions || []).map(dim => h('div', { key: dim.dimension, className: 'p-3 rounded-lg bg-gray-50 border border-gray-200 space-y-1.5' },
                            h('div', { className: 'flex items-center justify-between text-xs font-bold text-gray-800' },
                                h('span', null, dim.dimension),
                                h('span', { className: 'text-blue-700 font-mono' }, `${dim.score}分`)
                            ),
                            h('div', { className: 'w-full h-2 bg-gray-200 rounded-full overflow-hidden' },
                                h('div', { className: 'h-full bg-blue-600', style: { width: `${Math.min(100, Math.max(0, dim.score))}%` } })
                            ),
                            h('div', { className: 'text-[11px] text-gray-500' }, `正向 +${dim.positivePoints} · 净分 ${dim.netPoints}`)
                        ))
                    ),
                    h('div', { className: 'grid grid-cols-1 lg:grid-cols-2 gap-4' },
                        h('div', { className: 'space-y-2' },
                            h('div', { className: 'text-xs font-bold text-gray-700' }, '跨学期 / 跨班成长历程'),
                            (selectedArchive.classJourney || []).map(j => h('div', { key: j.enrollmentId, className: 'p-2.5 rounded-lg border border-gray-200 text-xs flex justify-between' },
                                h('span', null, `${j.classTitle}（${j.gradeLabel || '未标年级'} · ${j.status === 'active' ? '在籍' : '已归档'}）`),
                                h('span', { className: 'font-mono text-green-700' }, `+${j.positivePoints} / ${j.ledgerCount}条`)
                            ))
                        ),
                        h('div', { className: 'space-y-2' },
                            h('div', { className: 'text-xs font-bold text-gray-700' }, '正向荣誉与高光事迹（最新 10 条）'),
                            (selectedArchive.honors || []).slice(0, 10).map(item => h('div', { key: item.id, className: 'p-2.5 rounded-lg border border-gray-200 text-xs flex justify-between' },
                                h('span', null, `[${item.dimension}] ${item.reason}`),
                                h('span', { className: 'font-mono text-green-600' }, `+${item.points}`)
                            ))
                        )
                    )
                )
            );
        }

        function SchoolDashboardPanel({ testMode: tm, testSessionId: tsid }) {
            const activeTm = tm !== undefined ? tm : testMode;
            const activeTsid = tsid !== undefined ? tsid : testSessionId;
            const [startDate, setStartDate] = useState('');
            const [endDate, setEndDate] = useState('');
            const [gradeFilter, setGradeFilter] = useState('');
            const [dashboard, setDashboard] = useState(null);
            const [blockedInfo, setBlockedInfo] = useState('');
            const [classDetail, setClassDetail] = useState(null);

            const loadDashboard = useCallback(async () => {
                setBlockedInfo('');
                try {
                    const qs = new URLSearchParams();
                    if (startDate) qs.set('startDate', startDate);
                    if (endDate) qs.set('endDate', endDate);
                    if (gradeFilter) qs.set('grade', gradeFilter);
                    const res = await apiRequest(`/api/school/dashboard?${qs.toString()}`);
                    setDashboard(res);
                } catch (err) {
                    setDashboard(null);
                    setBlockedInfo(err.message || '暂无法访问校级只读看板');
                }
            }, [startDate, endDate, gradeFilter]);

            useEffect(() => {
                void loadDashboard();
            }, [loadDashboard, activeTm, activeTsid]);

            const handleInspectClass = async (classId) => {
                try {
                    const qs = new URLSearchParams();
                    if (startDate) qs.set('startDate', startDate);
                    if (endDate) qs.set('endDate', endDate);
                    const res = await apiRequest(`/api/school/dashboard/classes/${encodeURIComponent(classId)}?${qs.toString()}`);
                    setClassDetail(res);
                } catch (err) {
                    showToast('error', err.message || '读取单班聚合详报失败');
                }
            };

            if (blockedInfo) {
                return h('div', { className: 'bg-white rounded-xl border border-amber-200 p-6 space-y-2' },
                    h('h3', { className: 'text-base font-bold text-amber-900' }, '校级只读看板暂不可用'),
                    h('p', { className: 'text-sm text-amber-800' }, blockedInfo),
                    h('p', { className: 'text-xs text-gray-500' }, '说明：校级看板仅在“校园模式 (school)”下对管理员授予了 school_viewer 或 school_admin 角色的教师开放，且绝不含成绩与悄悄话。')
                );
            }

            if (!dashboard) {
                return h('div', { className: 'bg-white rounded-xl border border-gray-200 p-6 text-sm text-gray-500' }, '正在加载校级只读看板...');
            }

            const ov = dashboard.overview || {};

            return h('div', { className: 'space-y-6' },
                h('div', { className: 'bg-white rounded-xl border border-gray-200 p-6 space-y-4' },
                    h('div', { className: 'flex flex-wrap items-center justify-between gap-3' },
                        h('div', null,
                            h('h3', { className: 'text-base font-bold text-gray-800' }, `${dashboard.schoolName || '校级只读看板'}（${dashboard.dateRange?.startDate || ''} ~ ${dashboard.dateRange?.endDate || ''}）`),
                            h('p', { className: 'text-xs text-gray-500 mt-0.5' }, '聚合统计出勤率、七类标准行为与综评五维分布（零个人成绩、零悄悄话）')
                        ),
                        h('div', { className: 'flex flex-wrap items-center gap-2 text-xs' },
                            h('select', { value: gradeFilter, onChange: (e) => setGradeFilter(e.target.value), className: 'px-2.5 py-1.5 border border-gray-300 rounded-lg bg-white' },
                                h('option', { value: '' }, '全部年级'),
                                (dashboard.availableGrades || []).map(g => h('option', { key: g, value: g }, g))
                            ),
                            h('input', { type: 'date', value: startDate, onChange: (e) => setStartDate(e.target.value), className: 'px-2.5 py-1.5 border border-gray-300 rounded-lg' }),
                            h('input', { type: 'date', value: endDate, onChange: (e) => setEndDate(e.target.value), className: 'px-2.5 py-1.5 border border-gray-300 rounded-lg' }),
                            h('button', { type: 'button', onClick: loadDashboard, className: 'px-3 py-1.5 rounded-lg bg-blue-600 text-white font-medium' }, '查询')
                        )
                    ),

                    h('div', { className: 'grid grid-cols-2 md:grid-cols-4 gap-3' },
                        h('div', { className: 'p-4 rounded-xl bg-blue-50 border border-blue-100' },
                            h('div', { className: 'text-xs text-blue-700' }, '授权可见班级 / 学生'),
                            h('div', { className: 'text-xl font-bold text-blue-900 mt-1' }, `${ov.classCount || 0} 班 / ${ov.activeStudentCount || 0} 人`)
                        ),
                        h('div', { className: 'p-4 rounded-xl bg-green-50 border border-green-100' },
                            h('div', { className: 'text-xs text-green-700' }, '出勤率 / 准点率'),
                            h('div', { className: 'text-xl font-bold text-green-900 mt-1' }, `${ov.attendanceRate || 0}% / ${ov.punctualRate || 0}%`)
                        ),
                        h('div', { className: 'p-4 rounded-xl bg-indigo-50 border border-indigo-100' },
                            h('div', { className: 'text-xs text-indigo-700' }, '正向激励占比'),
                            h('div', { className: 'text-xl font-bold text-indigo-900 mt-1' }, `${ov.positiveRatio || 0}%`)
                        ),
                        h('div', { className: 'p-4 rounded-xl bg-gray-50 border border-gray-200' },
                            h('div', { className: 'text-xs text-gray-600' }, '区间流水总条数'),
                            h('div', { className: 'text-xl font-bold text-gray-800 mt-1' }, String(ov.totalLedgerEntries || 0))
                        )
                    ),

                    h('div', { className: 'grid grid-cols-1 lg:grid-cols-2 gap-4' },
                        h('div', { className: 'p-4 rounded-xl border border-gray-200 space-y-2' },
                            h('div', { className: 'text-xs font-bold text-gray-700' }, '综评五维全校分布'),
                            (dashboard.compEvalBreakdown || []).map(item => h('div', { key: item.dimension, className: 'flex items-center justify-between text-xs py-1 border-b border-gray-100 last:border-b-0' },
                                h('span', { className: 'font-medium text-gray-800' }, item.dimension),
                                h('span', { className: 'font-mono text-gray-600' }, `${item.ratio}% · 净分 ${item.netPoints}`)
                            ))
                        ),
                        h('div', { className: 'p-4 rounded-xl border border-gray-200 space-y-2' },
                            h('div', { className: 'text-xs font-bold text-gray-700' }, '七类标准分类汇总'),
                            (dashboard.categoryBreakdown || []).map(item => h('div', { key: item.category, className: 'flex items-center justify-between text-xs py-1 border-b border-gray-100 last:border-b-0' },
                                h('span', { className: 'font-medium text-gray-800' }, item.category),
                                h('span', { className: 'font-mono text-gray-600' }, `${item.count}条 · +${item.positivePoints} / -${item.negativePoints}`)
                            ))
                        )
                    )
                ),

                h('div', { className: 'bg-white rounded-xl border border-gray-200 p-6 space-y-4' },
                    h('h4', { className: 'text-sm font-bold text-gray-800' }, '各班聚合卡片'),
                    h('div', { className: 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3' },
                        (dashboard.classes || []).map(cls => h('div', { key: cls.classId, className: 'p-4 rounded-xl border border-gray-200 space-y-2' },
                            h('div', { className: 'flex items-center justify-between' },
                                h('span', { className: 'font-bold text-sm text-gray-800' }, cls.title),
                                h('span', { className: 'text-xs text-gray-500' }, cls.gradeLabel || '')
                            ),
                            h('div', { className: 'text-xs text-gray-600' }, `在籍 ${cls.activeStudentCount} 人 · 出勤率 ${cls.attendanceRate}% · 正向占比 ${cls.positiveRatio}%`),
                            h('button', {
                                type: 'button',
                                onClick: () => handleInspectClass(cls.classId),
                                className: 'text-xs text-blue-600 hover:underline font-medium'
                            }, '查看单班聚合详情')
                        ))
                    )
                ),

                classDetail && h('div', { className: 'bg-white rounded-xl border border-blue-200 p-6 space-y-3' },
                    h('div', { className: 'flex items-center justify-between' },
                        h('h4', { className: 'text-sm font-bold text-gray-800' }, `${classDetail.classInfo?.title || ''} · 单班聚合详报`),
                        h('button', { type: 'button', onClick: () => setClassDetail(null), className: 'text-xs text-gray-500 hover:underline' }, '关闭')
                    ),
                    h('div', { className: 'text-xs text-gray-600' }, `活跃天数 ${classDetail.overview?.activeDays || 0} 天 · 正向 +${classDetail.overview?.positivePoints || 0} · 负向 -${classDetail.overview?.negativePoints || 0} · 准点率 ${classDetail.overview?.punctualRate || 0}%`)
                )
            );
        }

        return function Stage2Panels({ subTab, testMode: tm, testSessionId: tsid }) {
            if (subTab === 'collab') return h(CollabPanel, { testMode: tm, testSessionId: tsid });
            if (subTab === 'taxonomy') return h(TaxonomyPanel, { testMode: tm, testSessionId: tsid });
            if (subTab === 'growth') return h(GrowthPanel, { testMode: tm, testSessionId: tsid });
            if (subTab === 'school') return h(SchoolDashboardPanel, { testMode: tm, testSessionId: tsid });
            return null;
        };
    };
})();
