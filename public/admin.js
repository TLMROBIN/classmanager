(function () {
    const MAINTENANCE_PASSWORD_MIN_LENGTH = 6;

    const parseJsonResponse = async (res) => {
        const text = await res.text();
        if (!text) return null;
        try {
            return JSON.parse(text);
        } catch (_) {
            return null;
        }
    };

    const createCell = (text, className) => {
        const cell = document.createElement('td');
        cell.className = className;
        cell.textContent = text;
        return cell;
    };

    const createUserRow = (user) => {
        const row = document.createElement('tr');
        row.className = 'hover:bg-gray-50';

        row.appendChild(createCell(String(user.id ?? '-'), 'px-4 py-3 text-sm text-gray-600'));

        const nameCell = document.createElement('td');
        nameCell.className = 'px-4 py-3 text-sm font-medium text-gray-800';
        const nameSpan = document.createElement('span');
        nameSpan.textContent = user.username || '-';
        nameCell.appendChild(nameSpan);
        if (user.sso_uid) {
            const ssoBadge = document.createElement('span');
            ssoBadge.className = 'ml-2 px-1.5 py-0.5 rounded text-[11px] font-mono bg-indigo-50 text-indigo-700';
            ssoBadge.textContent = `SSO: ${user.sso_uid}`;
            nameCell.appendChild(ssoBadge);
        }
        row.appendChild(nameCell);

        row.appendChild(createCell(user.email || '-', 'px-4 py-3 text-sm text-gray-500'));

        const roleCell = document.createElement('td');
        roleCell.className = 'px-4 py-3 text-sm';
        const roleBadge = document.createElement('span');
        roleBadge.className = user.role === 'admin'
            ? 'px-2 py-1 rounded text-xs font-medium bg-purple-100 text-purple-700'
            : 'px-2 py-1 rounded text-xs font-medium bg-gray-100 text-gray-600';
        roleBadge.textContent = user.role === 'admin' ? '管理员' : '用户';
        roleCell.appendChild(roleBadge);
        row.appendChild(roleCell);

        row.appendChild(createCell(String(user.data_count ?? 0), 'px-4 py-3 text-sm text-gray-600'));
        row.appendChild(createCell(
            user.created_at ? new Date(user.created_at).toLocaleDateString() : '-',
            'px-4 py-3 text-sm text-gray-500'
        ));

        const actionCell = document.createElement('td');
        actionCell.className = 'px-4 py-3 text-sm';

        const roleButton = document.createElement('button');
        roleButton.type = 'button';
        roleButton.className = 'text-blue-600 hover:text-blue-800 mr-3';
        roleButton.textContent = user.role === 'admin' ? '设为用户' : '设为管理员';
        roleButton.addEventListener('click', () => {
            void toggleRole(user.id, user.role);
        });
        actionCell.appendChild(roleButton);

        const deleteButton = document.createElement('button');
        deleteButton.type = 'button';
        deleteButton.className = 'text-red-600 hover:text-red-800';
        deleteButton.textContent = '删除';
        deleteButton.addEventListener('click', () => {
            void deleteUser(user.id);
        });
        actionCell.appendChild(deleteButton);

        if (user.role !== 'admin') {
            const bindSsoButton = document.createElement('button');
            bindSsoButton.type = 'button';
            bindSsoButton.className = 'text-indigo-600 hover:text-indigo-800 mr-3';
            bindSsoButton.textContent = '绑定 SSO';
            bindSsoButton.addEventListener('click', () => {
                void bindUserSsoUid(user);
            });
            actionCell.insertBefore(bindSsoButton, deleteButton);

            const resetPasswordButton = document.createElement('button');
            resetPasswordButton.type = 'button';
            resetPasswordButton.className = 'text-orange-600 hover:text-orange-800 mr-3';
            resetPasswordButton.textContent = '重置密码';
            resetPasswordButton.addEventListener('click', () => {
                showResetModal(user.id, user.username, 'password');
            });
            actionCell.insertBefore(resetPasswordButton, deleteButton);

            const resetMaintButton = document.createElement('button');
            resetMaintButton.type = 'button';
            resetMaintButton.className = 'text-amber-600 hover:text-amber-800 mr-3';
            resetMaintButton.textContent = '重置维护密码';
            resetMaintButton.addEventListener('click', () => {
                showResetModal(user.id, user.username, 'maintenance');
            });
            actionCell.insertBefore(resetMaintButton, deleteButton);
        }

        row.appendChild(actionCell);
        return row;
    };

    const fetchWithAuth = async (url, options) => {
        const res = await fetch(url, options || {});

        if (res.status === 401) {
            window.__clearAuthAndRedirect__();
            return null;
        }

        if (res.status === 403) {
            alert('当前账户没有管理员权限');
            window.location.replace(typeof window.__cmUrl__ === 'function' ? window.__cmUrl__('/') : '/');
            return null;
        }

        return res;
    };

    const loadStats = async () => {
        const res = await fetchWithAuth('/api/admin/stats');
        if (!res) return;

        const data = await parseJsonResponse(res);
        if (!data || !data.success) {
            alert((data && data.error) || '获取统计失败');
            return;
        }

        document.getElementById('totalUsers').textContent = data.stats.totalUsers;
        document.getElementById('totalData').textContent = data.stats.totalDataRecords;
    };

    const loadUsers = async () => {
        const res = await fetchWithAuth('/api/admin/users');
        if (!res) return;

        const data = await parseJsonResponse(res);
        if (!data || !data.success) {
            alert((data && data.error) || '获取用户列表失败');
            return;
        }

        const adminCount = data.users.filter((user) => user.role === 'admin').length;
        document.getElementById('adminCount').textContent = adminCount;

        const tbody = document.getElementById('userList');
        tbody.replaceChildren(...data.users.map(createUserRow));

        const teacherSelect = document.getElementById('staffRoleTeacherSelect');
        if (teacherSelect) {
            const prev = teacherSelect.value;
            teacherSelect.textContent = '';
            const defaultOpt = document.createElement('option');
            defaultOpt.value = '';
            defaultOpt.textContent = '-- 选择教师账号 --';
            teacherSelect.appendChild(defaultOpt);
            data.users.filter((u) => u.role === 'user').forEach((u) => {
                const opt = document.createElement('option');
                opt.value = String(u.id);
                opt.textContent = `${u.username} (#${u.id})`;
                teacherSelect.appendChild(opt);
            });
            if (prev) teacherSelect.value = prev;
        }
    };

    const toggleRole = async (userId, currentRole) => {
        const newRole = currentRole === 'admin' ? 'user' : 'admin';
        const nextRoleLabel = newRole === 'admin' ? '管理员' : '普通用户';

        if (!window.confirm(`确定要将该用户角色改为"${nextRoleLabel}"吗？`)) {
            return;
        }

        const res = await fetchWithAuth(`/api/admin/users/${userId}/role`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ role: newRole })
        });
        if (!res) return;

        const data = await parseJsonResponse(res);
        if (!data || !data.success) {
            alert((data && data.error) || '操作失败');
            return;
        }

        await loadUsers();
    };

    const deleteUser = async (userId) => {
        if (!window.confirm('确定要删除该用户及其所有数据吗？此操作不可恢复！')) {
            return;
        }

        const res = await fetchWithAuth(`/api/admin/users/${userId}`, { method: 'DELETE' });
        if (!res) return;

        const data = await parseJsonResponse(res);
        if (!data || !data.success) {
            alert((data && data.error) || '删除失败');
            return;
        }

        await Promise.all([loadUsers(), loadStats()]);
    };

    const bindUserSsoUid = async (user) => {
        const nextVal = window.prompt(
            `请输入用户「${user.username}」的校园统一认证标识 (sso_uid)，留空确定则解除绑定：`,
            user.sso_uid || ''
        );
        if (nextVal === null) return;
        const res = await fetchWithAuth(`/api/admin/users/${user.id}/sso-binding`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ssoUid: nextVal.trim() })
        });
        if (!res) return;
        const data = await parseJsonResponse(res);
        if (!data || !data.success) {
            alert((data && data.error) || '绑定 SSO 失败');
            return;
        }
        await loadUsers();
    };

    const resetModal = document.getElementById('resetPasswordModal');
    const resetModalTitle = document.getElementById('resetModalTitle');
    const resetModalUser = document.getElementById('resetModalUser');
    const resetNewPassword = document.getElementById('resetNewPassword');
    const resetNewPasswordConfirm = document.getElementById('resetNewPasswordConfirm');
    const resetModalError = document.getElementById('resetModalError');
    const resetModalCancel = document.getElementById('resetModalCancel');
    const resetModalConfirm = document.getElementById('resetModalConfirm');

    let currentResetTarget = null;

    const showResetModal = (userId, username, type) => {
        currentResetTarget = { userId, username, type };
        resetModalTitle.textContent = type === 'password' ? '重置登录密码' : '重置维护密码';
        resetModalUser.textContent = '用户: ' + username;
        resetNewPassword.value = '';
        resetNewPasswordConfirm.value = '';
        resetModalError.classList.add('hidden');
        resetModalError.textContent = '';
        resetModal.classList.remove('hidden');
        resetModal.classList.add('flex');
        resetNewPassword.focus();
    };

    const hideResetModal = () => {
        currentResetTarget = null;
        resetModal.classList.add('hidden');
        resetModal.classList.remove('flex');
    };

    const handleResetConfirm = async () => {
        if (!currentResetTarget) return;

        const { userId, type } = currentResetTarget;
        const newPasswordVal = resetNewPassword.value;
        const confirmPasswordVal = resetNewPasswordConfirm.value;

        if (!newPasswordVal) {
            resetModalError.textContent = '请输入新密码';
            resetModalError.classList.remove('hidden');
            return;
        }

        if (newPasswordVal.length < MAINTENANCE_PASSWORD_MIN_LENGTH) {
            resetModalError.textContent = '密码长度至少' + MAINTENANCE_PASSWORD_MIN_LENGTH + '个字符';
            resetModalError.classList.remove('hidden');
            return;
        }

        if (newPasswordVal !== confirmPasswordVal) {
            resetModalError.textContent = '两次输入的密码不一致';
            resetModalError.classList.remove('hidden');
            return;
        }

        const endpoint = type === 'password'
            ? '/api/admin/users/' + userId + '/password'
            : '/api/admin/users/' + userId + '/maintenance-password';

        const res = await fetchWithAuth(endpoint, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ newPassword: newPasswordVal })
        });
        if (!res) { hideResetModal(); return; }

        const data = await parseJsonResponse(res);
        if (!data || !data.success) {
            resetModalError.textContent = (data && data.error) || '重置失败';
            resetModalError.classList.remove('hidden');
            return;
        }

        hideResetModal();
        alert((type === 'password' ? '登录密码' : '维护密码') + '已重置');
    };

    resetModalCancel.addEventListener('click', hideResetModal);
    resetModalConfirm.addEventListener('click', () => { void handleResetConfirm(); });
    resetModal.addEventListener('click', (e) => {
        if (e.target === resetModal) hideResetModal();
    });
    resetNewPassword.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') resetNewPasswordConfirm.focus();
    });
    resetNewPasswordConfirm.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') void handleResetConfirm();
    });

    const loadDeploymentSettings = async () => {
        const res = await fetchWithAuth('/api/admin/deployment');
        if (!res) return;
        const data = await parseJsonResponse(res);
        if (!data || !data.success) return;

        const modeEl = document.getElementById('deployModeSelect');
        const schoolEl = document.getElementById('deploySchoolName');
        const tagEl = document.getElementById('deploymentStatusTag');
        const ssoEnabledEl = document.getElementById('ssoEnabledCheckbox');
        const ssoLabelEl = document.getElementById('ssoLabelInput');
        const ssoProtocolEl = document.getElementById('ssoProtocolSelect');
        const ssoAuthorizeEl = document.getElementById('ssoAuthorizeUrlInput');
        const ssoCallbackEl = document.getElementById('ssoCallbackUrlInput');
        const ssoIssuerEl = document.getElementById('ssoIssuerInput');
        const ssoAudienceEl = document.getElementById('ssoAudienceInput');
        const ssoAutoProvEl = document.getElementById('ssoAutoProvisionTeachers');
        const secretStatusEl = document.getElementById('ssoSecretStatusText');

        if (modeEl) modeEl.value = data.mode || 'personal';
        if (schoolEl) schoolEl.value = data.schoolName || '';
        if (tagEl) {
            tagEl.textContent = data.mode === 'school' ? '校园模式' : '个人模式';
            tagEl.className = data.mode === 'school'
                ? 'px-2.5 py-1 rounded-full text-xs font-medium bg-indigo-100 text-indigo-700'
                : 'px-2.5 py-1 rounded-full text-xs font-medium bg-gray-100 text-gray-600';
        }
        const sso = data.sso || {};
        if (ssoEnabledEl) ssoEnabledEl.checked = sso.enabled === true;
        if (ssoLabelEl) ssoLabelEl.value = sso.label || '校园统一认证';
        if (ssoProtocolEl) ssoProtocolEl.value = sso.protocol || 'signed_token';
        if (ssoAuthorizeEl) ssoAuthorizeEl.value = sso.authorizeUrl || '';
        if (ssoCallbackEl) ssoCallbackEl.value = sso.callbackUrl || '';
        if (ssoIssuerEl) ssoIssuerEl.value = sso.issuer || '';
        if (ssoAudienceEl) ssoAudienceEl.value = sso.audience || '';
        if (ssoAutoProvEl) ssoAutoProvEl.checked = sso.autoProvisionTeachers === true;
        if (secretStatusEl) {
            secretStatusEl.textContent = sso.hasSharedSecret ? '验签密钥状态：已配置（留空不改）' : '验签密钥状态：未配置';
        }
    };

    const saveDeploymentSettings = async () => {
        const mode = document.getElementById('deployModeSelect')?.value || 'personal';
        const schoolName = document.getElementById('deploySchoolName')?.value || '';
        const ssoEnabled = Boolean(document.getElementById('ssoEnabledCheckbox')?.checked);
        const ssoLabel = document.getElementById('ssoLabelInput')?.value || '校园统一认证';
        const ssoProtocol = document.getElementById('ssoProtocolSelect')?.value || 'signed_token';
        const authorizeUrl = document.getElementById('ssoAuthorizeUrlInput')?.value || '';
        const callbackUrl = document.getElementById('ssoCallbackUrlInput')?.value || '';
        const issuer = document.getElementById('ssoIssuerInput')?.value || '';
        const audience = document.getElementById('ssoAudienceInput')?.value || '';
        const sharedSecret = document.getElementById('ssoSharedSecretInput')?.value || '';
        const autoProvisionTeachers = Boolean(document.getElementById('ssoAutoProvisionTeachers')?.checked);

        const res = await fetchWithAuth('/api/admin/deployment', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                mode,
                schoolName,
                sso: {
                    enabled: ssoEnabled,
                    label: ssoLabel,
                    protocol: ssoProtocol,
                    authorizeUrl,
                    callbackUrl,
                    issuer,
                    audience,
                    autoProvisionTeachers,
                    ...(sharedSecret.trim() ? { sharedSecret: sharedSecret.trim() } : {})
                }
            })
        });
        if (!res) return;
        const data = await parseJsonResponse(res);
        if (!res.ok || !data?.success) {
            alert((data && data.error) || '保存部署配置失败');
            return;
        }
        const secretInput = document.getElementById('ssoSharedSecretInput');
        if (secretInput) secretInput.value = '';
        await loadDeploymentSettings();
        alert('部署模式与 SSO 配置已保存');
    };

    const loadCatalogList = async () => {
        const res = await fetchWithAuth('/api/admin/catalog');
        if (!res) return;
        const data = await parseJsonResponse(res);
        const tbody = document.getElementById('catalogList');
        if (!tbody) return;
        tbody.textContent = '';

        const rows = Array.isArray(data?.catalog) ? data.catalog : [];
        if (rows.length === 0) {
            const tr = document.createElement('tr');
            const td = document.createElement('td');
            td.colSpan = 4;
            td.className = 'px-3 py-4 text-center text-gray-400';
            td.textContent = '暂无全校班级目录';
            tr.appendChild(td);
            tbody.appendChild(tr);
            return;
        }

        rows.forEach((item) => {
            const tr = document.createElement('tr');
            tr.appendChild(createCell(item.catalogCode, 'px-3 py-2 font-mono text-gray-700'));
            tr.appendChild(createCell(item.displayName, 'px-3 py-2 text-gray-800 font-medium'));
            tr.appendChild(createCell(
                item.claimedClassId
                    ? `已认领 (${item.ownerUsername || item.claimedClassId})`
                    : item.assignedUsername
                        ? `未认领（授权: ${item.assignedUsername}）`
                        : '未认领（未指定教师）',
                item.claimedClassId ? 'px-3 py-2 text-green-700' : 'px-3 py-2 text-gray-500'
            ));
            const actionTd = document.createElement('td');
            actionTd.className = 'px-3 py-2 text-right';
            if (!item.claimedClassId) {
                const delBtn = document.createElement('button');
                delBtn.type = 'button';
                delBtn.className = 'text-red-600 hover:text-red-800';
                delBtn.textContent = '删除';
                delBtn.addEventListener('click', () => {
                    void deleteCatalogItem(item.catalogCode);
                });
                actionTd.appendChild(delBtn);
            }
            tr.appendChild(actionTd);
            tbody.appendChild(tr);
        });
    };

    const addCatalogItem = async () => {
        const catalogCode = document.getElementById('catalogCodeInput')?.value.trim() || '';
        const gradeName = document.getElementById('catalogGradeInput')?.value.trim() || '';
        const className = document.getElementById('catalogClassInput')?.value.trim() || '';
        const assignedUsername = document.getElementById('catalogAssignedTeacherInput')?.value.trim() || '';
        if (!catalogCode || !gradeName || !className) {
            alert('目录编号、年级名称、班级名称均不能为空');
            return;
        }
        const res = await fetchWithAuth('/api/admin/catalog', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                catalogCode,
                gradeName,
                className,
                displayName: `${gradeName}${className}`,
                ...(assignedUsername ? { assignedUsername } : {})
            })
        });
        if (!res) return;
        const data = await parseJsonResponse(res);
        if (!res.ok || !data?.success) {
            alert((data && data.error) || '保存班级目录失败');
            return;
        }
        document.getElementById('catalogCodeInput').value = '';
        document.getElementById('catalogGradeInput').value = '';
        document.getElementById('catalogClassInput').value = '';
        const assignEl = document.getElementById('catalogAssignedTeacherInput');
        if (assignEl) assignEl.value = '';
        await loadCatalogList();
    };

    const deleteCatalogItem = async (code) => {
        const res = await fetchWithAuth('/api/admin/catalog/' + encodeURIComponent(code), {
            method: 'DELETE'
        });
        if (!res) return;
        const data = await parseJsonResponse(res);
        if (!res.ok || !data?.success) {
            alert((data && data.error) || '删除目录失败');
            return;
        }
        await loadCatalogList();
    };

    const loadClaimRequests = async () => {
        const res = await fetchWithAuth('/api/admin/claim-requests?status=pending');
        if (!res) return;
        const data = await parseJsonResponse(res);
        const tbody = document.getElementById('claimRequestList');
        if (!tbody) return;
        tbody.textContent = '';
        const rows = Array.isArray(data?.requests) ? data.requests : [];
        if (rows.length === 0) {
            const tr = document.createElement('tr');
            const td = document.createElement('td');
            td.colSpan = 4;
            td.className = 'px-3 py-4 text-center text-gray-400';
            td.textContent = '暂无待审核的认领申请';
            tr.appendChild(td);
            tbody.appendChild(tr);
            return;
        }
        rows.forEach((item) => {
            const tr = document.createElement('tr');
            tr.appendChild(createCell(item.username, 'px-3 py-2 text-gray-800 font-medium'));
            tr.appendChild(createCell(`${item.catalogDisplayName}（${item.catalogCode}）`, 'px-3 py-2 text-gray-700'));
            tr.appendChild(createCell(item.note || '-', 'px-3 py-2 text-gray-500'));
            const actionTd = document.createElement('td');
            actionTd.className = 'px-3 py-2 text-right space-x-2';
            const approveBtn = document.createElement('button');
            approveBtn.type = 'button';
            approveBtn.className = 'text-green-700 hover:text-green-900';
            approveBtn.textContent = '通过';
            approveBtn.addEventListener('click', () => { void reviewClaimRequest(item, 'approve'); });
            const rejectBtn = document.createElement('button');
            rejectBtn.type = 'button';
            rejectBtn.className = 'text-red-600 hover:text-red-800';
            rejectBtn.textContent = '拒绝';
            rejectBtn.addEventListener('click', () => { void reviewClaimRequest(item, 'reject'); });
            actionTd.appendChild(approveBtn);
            actionTd.appendChild(rejectBtn);
            tr.appendChild(actionTd);
            tbody.appendChild(tr);
        });
    };

    const reviewClaimRequest = async (item, action) => {
        let note = '';
        if (action === 'reject') {
            const input = prompt(`拒绝「${item.username}」认领 ${item.catalogDisplayName} 的申请，请填写原因（可留空）：`, '');
            if (input === null) return;
            note = input;
        } else if (!confirm(`确认通过「${item.username}」认领 ${item.catalogDisplayName}？通过后该班级目录将绑定到该教师的现有班级。`)) {
            return;
        }
        const res = await fetchWithAuth(`/api/admin/claim-requests/${encodeURIComponent(item.id)}/${action}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ note })
        });
        if (!res) return;
        const data = await parseJsonResponse(res);
        if (!res.ok || !data?.success) {
            alert((data && data.error) || '处理申请失败');
        }
        await Promise.all([loadClaimRequests(), loadCatalogList()]);
    };

    const formatStaffScopeText = (scope) => {
        if (!scope || typeof scope !== 'object') return '-';
        if (scope.all) return '全校全部班级';
        const parts = [];
        if (Array.isArray(scope.gradeNames) && scope.gradeNames.length > 0) {
            parts.push('年级: ' + scope.gradeNames.join(', '));
        }
        if (Array.isArray(scope.catalogCodes) && scope.catalogCodes.length > 0) {
            parts.push('目录: ' + scope.catalogCodes.join(', '));
        }
        if (Array.isArray(scope.classIds) && scope.classIds.length > 0) {
            parts.push('班级ID: ' + scope.classIds.join(', '));
        }
        return parts.length > 0 ? parts.join(' | ') : '未指定范围';
    };

    const loadStaffRoles = async () => {
        const res = await fetchWithAuth('/api/admin/staff-roles');
        if (!res) return;
        const data = await parseJsonResponse(res);
        const tbody = document.getElementById('staffRoleList');
        if (!tbody) return;
        tbody.textContent = '';

        const rows = Array.isArray(data?.staffRoles) ? data.staffRoles : [];
        if (rows.length === 0) {
            const tr = document.createElement('tr');
            const td = document.createElement('td');
            td.colSpan = 4;
            td.className = 'px-3 py-4 text-center text-gray-400';
            td.textContent = '暂无校级视角授权';
            tr.appendChild(td);
            tbody.appendChild(tr);
            return;
        }

        rows.forEach((item) => {
            const tr = document.createElement('tr');
            tr.appendChild(createCell(item.username, 'px-3 py-2 text-gray-800 font-medium'));
            tr.appendChild(createCell(item.role, 'px-3 py-2 font-mono text-indigo-700'));
            tr.appendChild(createCell(formatStaffScopeText(item.scope), 'px-3 py-2 text-gray-600'));
            const actionTd = document.createElement('td');
            actionTd.className = 'px-3 py-2 text-right';
            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'text-red-600 hover:text-red-800';
            delBtn.textContent = '撤销';
            delBtn.addEventListener('click', () => {
                void deleteStaffRole(item.teacherId, item.role);
            });
            actionTd.appendChild(delBtn);
            tr.appendChild(actionTd);
            tbody.appendChild(tr);
        });
    };

    const saveStaffRole = async () => {
        const teacherId = document.getElementById('staffRoleTeacherSelect')?.value || '';
        const role = document.getElementById('staffRoleSelect')?.value || 'school_viewer';
        const all = Boolean(document.getElementById('staffScopeAllCheckbox')?.checked);
        const gradeRaw = document.getElementById('staffScopeGradesInput')?.value || '';
        const catalogRaw = document.getElementById('staffScopeCatalogsInput')?.value || '';
        if (!teacherId) {
            alert('请先选择教师账号');
            return;
        }
        const splitCsv = (val) => val.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
        const res = await fetchWithAuth(`/api/admin/staff-roles/${encodeURIComponent(teacherId)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                role,
                scope: {
                    all,
                    gradeNames: splitCsv(gradeRaw),
                    catalogCodes: splitCsv(catalogRaw),
                    classIds: []
                }
            })
        });
        if (!res) return;
        const data = await parseJsonResponse(res);
        if (!res.ok || !data?.success) {
            alert((data && data.error) || '保存校级视角失败');
            return;
        }
        await loadStaffRoles();
        alert('校级视角授权已保存');
    };

    const deleteStaffRole = async (teacherId, role) => {
        const res = await fetchWithAuth(`/api/admin/staff-roles/${encodeURIComponent(teacherId)}/${encodeURIComponent(role)}`, {
            method: 'DELETE'
        });
        if (!res) return;
        const data = await parseJsonResponse(res);
        if (!res.ok || !data?.success) {
            alert((data && data.error) || '撤销授权失败');
            return;
        }
        await loadStaffRoles();
    };

    let adminTaxonomyDraft = {};

    const loadAdminTaxonomy = async () => {
        const res = await fetchWithAuth('/api/admin/taxonomy');
        if (!res) return;
        const data = await parseJsonResponse(res);
        if (!data || !data.success) return;

        const grid = document.getElementById('adminTaxonomyGrid');
        if (!grid) return;
        grid.textContent = '';

        const cats = Array.isArray(data.standardCategories) ? data.standardCategories : [];
        const dims = Array.isArray(data.standardDimensions) ? data.standardDimensions : [];
        adminTaxonomyDraft = { ...(data.compEvalMapping || {}) };

        cats.forEach((cat) => {
            const box = document.createElement('div');
            box.className = 'p-3 rounded-lg border border-gray-200 bg-gray-50 space-y-1.5';
            const label = document.createElement('label');
            label.className = 'block text-xs font-bold text-gray-700';
            label.textContent = cat;
            const select = document.createElement('select');
            select.className = 'w-full px-2.5 py-1.5 border border-gray-300 rounded-lg text-xs bg-white';
            dims.forEach((dim) => {
                const opt = document.createElement('option');
                opt.value = dim;
                opt.textContent = dim;
                select.appendChild(opt);
            });
            select.value = adminTaxonomyDraft[cat] || dims[0] || '思想品德';
            select.addEventListener('change', () => {
                adminTaxonomyDraft[cat] = select.value;
            });
            box.appendChild(label);
            box.appendChild(select);
            grid.appendChild(box);
        });
    };

    const saveAdminTaxonomy = async () => {
        const res = await fetchWithAuth('/api/admin/taxonomy', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ compEvalMapping: adminTaxonomyDraft })
        });
        if (!res) return;
        const data = await parseJsonResponse(res);
        if (!res.ok || !data?.success) {
            alert((data && data.error) || '保存全校默认映射失败');
            return;
        }
        await loadAdminTaxonomy();
        alert('全校综评五维默认映射已保存');
    };

    const loadAdminMarket = async () => {
        const res = await fetchWithAuth('/api/admin/market?channel=all');
        if (!res) return;
        const data = await parseJsonResponse(res);
        const urlInput = document.getElementById('officialMarketUrlInput');
        if (urlInput) {
            urlInput.value = data?.officialMarketUrl || '';
        }

        const tbody = document.getElementById('adminMarketPluginList');
        if (!tbody) return;
        tbody.textContent = '';

        const plugins = Array.isArray(data?.plugins) ? data.plugins : [];
        if (plugins.length === 0) {
            const tr = document.createElement('tr');
            const td = document.createElement('td');
            td.colSpan = 4;
            td.className = 'px-3 py-4 text-center text-gray-400';
            td.textContent = '暂无市场插件记录';
            tr.appendChild(td);
            tbody.appendChild(tr);
            return;
        }

        plugins.forEach((item) => {
            const tr = document.createElement('tr');
            tr.className = 'hover:bg-gray-50';

            const nameTd = document.createElement('td');
            nameTd.className = 'px-3 py-2';
            const titleDiv = document.createElement('div');
            titleDiv.className = 'font-semibold text-gray-800';
            titleDiv.textContent = item.name || item.pluginId;
            const idDiv = document.createElement('div');
            idDiv.className = 'font-mono text-[11px] text-gray-500';
            idDiv.textContent = `${item.pluginId} · v${item.version}`;
            nameTd.appendChild(titleDiv);
            nameTd.appendChild(idDiv);
            tr.appendChild(nameTd);

            const channelTd = document.createElement('td');
            channelTd.className = 'px-3 py-2 text-gray-700';
            const chDiv = document.createElement('div');
            chDiv.textContent = item.channel === 'school_market' ? '本校市场 (school_market)' : '官方市场 (official_market)';
            const maintDiv = document.createElement('div');
            maintDiv.className = 'text-[11px] text-gray-500';
            maintDiv.textContent = item.authorizedMaintainer !== undefined
                ? '授权维护教师　'+(item.authorizedMaintainer || '未指定') : `维护人：${item.maintainerName || item.authorName || '未指定'}`;
            channelTd.appendChild(chDiv);
            channelTd.appendChild(maintDiv);
            tr.appendChild(channelTd);

            const statusTd = document.createElement('td');
            statusTd.className = 'px-3 py-2 space-x-1';
            if (item.featured) {
                const featSpan = document.createElement('span');
                featSpan.className = 'inline-block px-2 py-0.5 rounded bg-amber-100 text-amber-800 font-medium';
                featSpan.textContent = '★ 加精';
                statusTd.appendChild(featSpan);
            }
            const statusSpan = document.createElement('span');
            if (item.maintenanceStatus === 'withdrawn') {
                statusSpan.className = 'inline-block px-2 py-0.5 rounded bg-red-100 text-red-700 font-medium';
                statusSpan.textContent = '已下架';
            } else if (item.maintenanceStatus === 'unmaintained') {
                statusSpan.className = 'inline-block px-2 py-0.5 rounded bg-amber-100 text-amber-800 font-medium';
                statusSpan.textContent = '无人维护';
            } else {
                statusSpan.className = 'inline-block px-2 py-0.5 rounded bg-green-100 text-green-700 font-medium';
                statusSpan.textContent = '正常维护';
            }
            statusTd.appendChild(statusSpan);

            const sigSpan = document.createElement('span');
            sigSpan.className = item.signatureValid
                ? 'inline-block px-2 py-0.5 rounded bg-emerald-100 text-emerald-700'
                : 'inline-block px-2 py-0.5 rounded bg-gray-100 text-gray-600';
            sigSpan.textContent = item.signatureValid ? '已官方签名' : '未签名';
            statusTd.appendChild(sigSpan);
            tr.appendChild(statusTd);

            const actionTd = document.createElement('td');
            actionTd.className = 'px-3 py-2 text-right space-x-2 whitespace-nowrap';

            const featBtn = document.createElement('button');
            featBtn.type = 'button';
            featBtn.className = 'text-amber-700 hover:text-amber-900 font-medium';
            featBtn.textContent = item.featured ? '取消加精' : '加精';
            featBtn.addEventListener('click', () => {
                void updateAdminMarketGovernance(item, { featured: !item.featured });
            });
            actionTd.appendChild(featBtn);

            const transferBtn = document.createElement('button');
            transferBtn.type = 'button';
            transferBtn.className = 'text-blue-600 hover:text-blue-800';
            const qiwuRoot = item.pluginId.startsWith('official.qiwu-');
            transferBtn.textContent = qiwuRoot ? '授权维护教师' : '转移维护人';
            transferBtn.addEventListener('click', async () => {
                if (qiwuRoot) {
                    const username = window.prompt('填写「'+item.name+'」维护教师的登录名，留空撤销现有授权。新版仍需管理员审核。',item.authorizedMaintainer || '');
                    if (username===null) return;
                    const res=await fetchWithAuth('/api/admin/market/'+item.pluginId+'/qiwu-maintainer',{
                        method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({username})
                    });
                    if (res?.ok) await loadAdminMarket();
                    if (res) alert(res.ok ? (username.trim()?'已授权 '+username.trim():'已撤销授权') : (await parseJsonResponse(res)).error);
                    return;
                }
                const nextMaintainer = window.prompt(
                    `请输入插件「${item.name || item.pluginId}」的新维护人名称：`,
                    item.maintainerName || item.authorName || ''
                );
                if (nextMaintainer === null || !nextMaintainer.trim()) return;
                void updateAdminMarketGovernance(item, {
                    maintainerName: nextMaintainer.trim(),
                    maintenanceStatus: 'active'
                });
            });
            actionTd.appendChild(transferBtn);

            const unmaintBtn = document.createElement('button');
            unmaintBtn.type = 'button';
            unmaintBtn.className = 'text-orange-600 hover:text-orange-800';
            unmaintBtn.textContent = item.maintenanceStatus === 'unmaintained' ? '恢复维护' : '标无人维护';
            unmaintBtn.addEventListener('click', () => {
                const nextStatus = item.maintenanceStatus === 'unmaintained' ? 'active' : 'unmaintained';
                void updateAdminMarketGovernance(item, { maintenanceStatus: nextStatus });
            });
            actionTd.appendChild(unmaintBtn);

            const withdrawBtn = document.createElement('button');
            withdrawBtn.type = 'button';
            withdrawBtn.className = item.maintenanceStatus === 'withdrawn'
                ? 'text-green-700 hover:text-green-900'
                : 'text-red-600 hover:text-red-800';
            withdrawBtn.textContent = item.maintenanceStatus === 'withdrawn' ? '恢复上架' : '下架';
            withdrawBtn.addEventListener('click', () => {
                const nextStatus = item.maintenanceStatus === 'withdrawn' ? 'active' : 'withdrawn';
                void updateAdminMarketGovernance(item, { maintenanceStatus: nextStatus });
            });
            actionTd.appendChild(withdrawBtn);

            tr.appendChild(actionTd);
            tbody.appendChild(tr);
        });
    };

    const updateAdminMarketGovernance = async (item, patch) => {
        const res = await fetchWithAuth(`/api/admin/market/${encodeURIComponent(item.pluginId)}/governance`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                version: item.version,
                ...patch
            })
        });
        if (!res) return;
        const data = await parseJsonResponse(res);
        if (!res.ok || !data?.success) {
            alert((data && data.error) || '更新市场插件治理状态失败');
            return;
        }
        await loadAdminMarket();
    };

    const saveOfficialMarketUrl = async () => {
        const urlVal = document.getElementById('officialMarketUrlInput')?.value || '';
        const res = await fetchWithAuth('/api/admin/market/url', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ officialMarketUrl: urlVal.trim() })
        });
        if (!res) return;
        const data = await parseJsonResponse(res);
        if (!res.ok || !data?.success) {
            alert((data && data.error) || '保存官方市场源 URL 失败');
            return;
        }
        await loadAdminMarket();
        alert(data.officialMarketUrl ? `官方市场源 URL 已更新：${data.officialMarketUrl}` : '已清空官方市场源 URL（纯离线模式）');
    };

    const loadAdminMarketSubmissions = async () => {
        const res = await fetchWithAuth('/api/admin/market/submissions');
        if (!res) return;
        const data = await parseJsonResponse(res);
        const tbody = document.getElementById('adminMarketSubmissionList');
        if (!tbody) return;
        tbody.textContent = '';

        const submissions = Array.isArray(data?.submissions) ? data.submissions : [];
        if (submissions.length === 0) {
            const tr = document.createElement('tr');
            const td = document.createElement('td');
            td.colSpan = 4;
            td.className = 'px-3 py-4 text-center text-gray-400';
            td.textContent = '暂无社区投稿审核记录';
            tr.appendChild(td);
            tbody.appendChild(tr);
            return;
        }

        submissions.forEach((sub) => {
            const tr = document.createElement('tr');
            tr.className = 'hover:bg-gray-50';

            const nameTd = document.createElement('td');
            nameTd.className = 'px-3 py-2';
            const titleDiv = document.createElement('div');
            titleDiv.className = 'font-semibold text-gray-800';
            titleDiv.textContent = sub.name || sub.pluginId;
            const idDiv = document.createElement('div');
            idDiv.className = 'font-mono text-[11px] text-gray-500';
            idDiv.textContent = `${sub.pluginId} · v${sub.version}`;
            nameTd.appendChild(titleDiv);
            nameTd.appendChild(idDiv);
            if (sub.package) {
                const details = document.createElement('details');
                const summary = document.createElement('summary');
                summary.textContent = sub.package.apiVersion === 'cm-rule/v1' ? '查看待签发规则' : '查看插件内容与权限';
                const content = document.createElement('pre');
                content.className = 'mt-1 whitespace-pre-wrap break-all text-xs';
                content.textContent = JSON.stringify(sub.package, null, 2);
                details.append(summary, content);
                nameTd.appendChild(details);
            }
            tr.appendChild(nameTd);

            const metaTd = document.createElement('td');
            metaTd.className = 'px-3 py-2 text-gray-700';
            const chDiv = document.createElement('div');
            chDiv.textContent = sub.validation?.privateCopy ? '仅改编班级可用' : sub.targetChannel === 'school_market' ? '本校市场 (school_market)' : '官方市场 (official_market)';
            const subDiv = document.createElement('div');
            subDiv.className = 'text-[11px] text-gray-500';
            subDiv.textContent = `投稿教师：${sub.submitterName || `#${sub.submitterTeacherId}`}`;
            metaTd.appendChild(chDiv);
            metaTd.appendChild(subDiv);
            tr.appendChild(metaTd);

            const statusTd = document.createElement('td');
            statusTd.className = 'px-3 py-2';
            const stBadge = document.createElement('span');
            if (sub.status === 'approved') {
                stBadge.className = 'inline-block px-2 py-0.5 rounded bg-green-100 text-green-700 font-medium';
                stBadge.textContent = '已批准';
            } else if (sub.status === 'rejected') {
                stBadge.className = 'inline-block px-2 py-0.5 rounded bg-red-100 text-red-700 font-medium';
                stBadge.textContent = '已驳回';
            } else {
                stBadge.className = 'inline-block px-2 py-0.5 rounded bg-amber-100 text-amber-800 font-medium';
                stBadge.textContent = '待审核';
            }
            statusTd.appendChild(stBadge);
            if (sub.reviewNote) {
                const noteDiv = document.createElement('div');
                noteDiv.className = 'text-[11px] text-gray-500 mt-1';
                noteDiv.textContent = sub.reviewNote;
                statusTd.appendChild(noteDiv);
            }
            tr.appendChild(statusTd);

            const actionTd = document.createElement('td');
            actionTd.className = 'px-3 py-2 text-right space-x-2 whitespace-nowrap';
            if (sub.status === 'pending') {
                const approveBtn = document.createElement('button');
                approveBtn.type = 'button';
                approveBtn.className = 'text-green-700 hover:text-green-900 font-medium';
                approveBtn.textContent = '批准发布';
                approveBtn.addEventListener('click', () => {
                    void reviewAdminMarketSubmission(sub, 'approve');
                });

                const rejectBtn = document.createElement('button');
                rejectBtn.type = 'button';
                rejectBtn.className = 'text-red-600 hover:text-red-800';
                rejectBtn.textContent = '驳回';
                rejectBtn.addEventListener('click', () => {
                    void reviewAdminMarketSubmission(sub, 'reject');
                });

                actionTd.appendChild(approveBtn);
                actionTd.appendChild(rejectBtn);
            } else {
                const doneSpan = document.createElement('span');
                doneSpan.className = 'text-gray-400';
                doneSpan.textContent = '已归档';
                actionTd.appendChild(doneSpan);
            }
            tr.appendChild(actionTd);
            tbody.appendChild(tr);
        });
    };

    const reviewAdminMarketSubmission = async (sub, decision) => {
        let reviewNote = '';
        if (decision === 'reject') {
            const input = window.prompt(`驳回「${sub.name || sub.pluginId} v${sub.version}」的投稿，请输入原因（可留空）：`, '');
            if (input === null) return;
            reviewNote = input;
        } else if (!window.confirm(`确认批准「${sub.name || sub.pluginId} v${sub.version}」发布到 ${sub.targetChannel} 并自动加签？`)) {
            return;
        }

        const res = await fetchWithAuth(`/api/admin/market/submissions/${encodeURIComponent(sub.id)}/review`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ decision, reviewNote })
        });
        if (!res) return;
        const data = await parseJsonResponse(res);
        if (!res.ok || !data?.success) {
            alert((data && data.error) || '审核投稿失败');
            return;
        }
        await Promise.all([loadAdminMarket(), loadAdminMarketSubmissions()]);
    };

    const saveDeploymentBtn = document.getElementById('saveDeploymentBtn');
    if (saveDeploymentBtn) {
        saveDeploymentBtn.addEventListener('click', () => { void saveDeploymentSettings(); });
    }
    const addCatalogBtn = document.getElementById('addCatalogBtn');
    if (addCatalogBtn) {
        addCatalogBtn.addEventListener('click', () => { void addCatalogItem(); });
    }
    const saveStaffRoleBtn = document.getElementById('saveStaffRoleBtn');
    if (saveStaffRoleBtn) {
        saveStaffRoleBtn.addEventListener('click', () => { void saveStaffRole(); });
    }
    const saveAdminTaxonomyBtn = document.getElementById('saveAdminTaxonomyBtn');
    if (saveAdminTaxonomyBtn) {
        saveAdminTaxonomyBtn.addEventListener('click', () => { void saveAdminTaxonomy(); });
    }
    const saveMarketUrlBtn = document.getElementById('saveMarketUrlBtn');
    if (saveMarketUrlBtn) {
        saveMarketUrlBtn.addEventListener('click', () => { void saveOfficialMarketUrl(); });
    }
    const refreshAdminMarketBtn = document.getElementById('refreshAdminMarketBtn');
    if (refreshAdminMarketBtn) {
        refreshAdminMarketBtn.addEventListener('click', () => {
            void Promise.all([loadAdminMarket(), loadAdminMarketSubmissions()]);
        });
    }

    document.getElementById('logoutBtn').addEventListener('click', () => {
        void window.__logout__();
    });

    void (async () => {
        try {
            const user = await window.__verifySession__();
            if (!user) {
                window.location.replace(typeof window.__cmUrl__ === 'function' ? window.__cmUrl__('/login.html') : '/login.html');
                return;
            }

            if (user.role !== 'admin') {
                alert('当前账户没有管理员权限');
                window.location.replace(typeof window.__cmUrl__ === 'function' ? window.__cmUrl__('/') : '/');
                return;
            }

            const runtime = typeof window.__getServerRuntime__ === 'function' ? window.__getServerRuntime__() : null;
            const badge = document.getElementById('adminVersionBadge');
            if (badge && runtime && runtime.version) {
                badge.textContent = `${runtime.version}${runtime.deploymentLabel ? ` · ${runtime.deploymentLabel}` : ''}`;
                badge.classList.remove('hidden');
            }

            await Promise.all([
                loadStats(),
                loadUsers(),
                loadDeploymentSettings(),
                loadCatalogList(),
                loadClaimRequests(),
                loadStaffRoles(),
                loadAdminTaxonomy(),
                loadAdminMarket(),
                loadAdminMarketSubmissions()
            ]);
        } catch (error) {
            console.error('初始化管理员后台失败:', error);
            alert(error.message || '无法验证登录状态，请刷新重试');
        }
    })();
})();
