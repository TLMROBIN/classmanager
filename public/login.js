(function () {
    const loginForm = document.getElementById('loginForm');
    const registerForm = document.getElementById('registerForm');
    const changePasswordForm = document.getElementById('changePasswordForm');
    const loading = document.getElementById('loading');
    const loginButton = document.getElementById('loginButton');
    const registerButton = document.getElementById('registerButton');
    const changePasswordButton = document.getElementById('changePasswordButton');
    const showRegisterButton = document.getElementById('showRegisterButton');
    const showLoginButton = document.getElementById('showLoginButton');
    const showChangePasswordButton = document.getElementById('showChangePasswordButton');
    const showLoginFromChangeButton = document.getElementById('showLoginFromChangeButton');
    const attendanceResumeNotice = document.getElementById('attendanceResumeNotice');
    let activeView = 'login';
    let registrationAllowed = true;

    try {
        const sp = new URLSearchParams(window.location.search || '');
        const hasCampusLogout = sp.get('campus_logout') === '1';
        const hasPendingAttendance = Boolean(sessionStorage.getItem('classmanager:pending-attendance'));
        const hasExpiredSession = Boolean(sessionStorage.getItem('classmanager:auth-expired'));
        if (attendanceResumeNotice && (hasCampusLogout || hasPendingAttendance || hasExpiredSession)) {
            if (hasCampusLogout) {
                attendanceResumeNotice.textContent = '已退出当前校园中台会话，如需重新进入请从学校中控平台打开班级管理系统。';
            } else {
                attendanceResumeNotice.textContent = hasPendingAttendance
                    ? '登录状态已失效。重新登录后，系统会保留刚才的考勤对象，供你确认后重试。'
                    : '登录状态已失效，请重新登录。此前未完成的操作没有写入。';
            }
            attendanceResumeNotice.classList.remove('hidden');
        }
    } catch (_) {
        // Storage may be unavailable in locked-down browser contexts.
    }

    const showOnly = (target) => {
        activeView = target;
        loginForm.classList.toggle('hidden', target !== 'login');
        registerForm.classList.toggle('hidden', target !== 'register');
        changePasswordForm.classList.toggle('hidden', target !== 'changePassword');
    };

    const showRegister = () => {
        if (!registrationAllowed) return;
        showOnly('register');
    };

    const showLogin = () => {
        showOnly('login');
    };

    const showChangePassword = () => {
        const loginUsername = document.getElementById('username').value.trim();
        const changeUsername = document.getElementById('changeUsername');
        if (loginUsername && changeUsername && !changeUsername.value.trim()) {
            changeUsername.value = loginUsername;
        }
        showOnly('changePassword');
    };

    const showLoading = (show) => {
        if (show) {
            loginForm.classList.add('hidden');
            registerForm.classList.add('hidden');
            changePasswordForm.classList.add('hidden');
        } else {
            showOnly(activeView);
        }
        loading.classList.toggle('hidden', !show);
    };

    const parseJsonResponse = async (res) => {
        const text = await res.text();
        if (!text) return null;
        try {
            return JSON.parse(text);
        } catch (_) {
            return null;
        }
    };

    const handleAuthSuccess = (user) => {
        try {
            sessionStorage.removeItem('classmanager:auth-expired');
        } catch (_) {
            // Ignore storage errors after successful login.
        }
        window.__resetUserPrivateCaches__();
        window.__setCurrentUser__(user);
        window.__redirectByRole__(user);
    };

    const handleLogin = async () => {
        const username = document.getElementById('username').value.trim();
        const password = document.getElementById('password').value;

        if (!username || !password) {
            alert('请输入用户名和密码');
            return;
        }

        showLoading(true);

        try {
            const res = await fetch('/api/auth/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username, password })
            });
            const data = await parseJsonResponse(res);

            if (res.ok && data && data.success && data.user) {
                handleAuthSuccess(data.user);
                return;
            }

            alert((data && data.error) || '登录失败');
        } catch (error) {
            console.error('登录失败:', error);
            alert('网络错误，请重试');
        }

        showLoading(false);
    };

    const handleRegister = async () => {
        const username = document.getElementById('regUsername').value.trim();
        const email = document.getElementById('regEmail').value.trim();
        const password = document.getElementById('regPassword').value;
        const confirmPassword = document.getElementById('regConfirmPassword').value;

        if (!username || !password) {
            alert('请填写用户名和密码');
            return;
        }

        if (username.length < 3 || username.length > 20) {
            alert('用户名长度需在3-20个字符之间');
            return;
        }

        if (password.length < 6) {
            alert('密码长度至少6个字符');
            return;
        }

        if (password !== confirmPassword) {
            alert('两次输入的密码不一致');
            return;
        }

        showLoading(true);

        try {
            const res = await fetch('/api/auth/register', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username, password, email })
            });
            const data = await parseJsonResponse(res);

            if (res.ok && data && data.success && data.user) {
                handleAuthSuccess(data.user);
                return;
            }

            alert((data && data.error) || '注册失败');
        } catch (error) {
            console.error('注册失败:', error);
            alert('网络错误，请重试');
        }

        showLoading(false);
    };

    const handleChangePassword = async () => {
        const username = document.getElementById('changeUsername').value.trim() || document.getElementById('username').value.trim();
        const currentPassword = document.getElementById('changeCurrentPassword').value;
        const newPassword = document.getElementById('changeNewPassword').value;
        const confirmPassword = document.getElementById('changeConfirmPassword').value;

        if (!username || !currentPassword || !newPassword) {
            alert('请填写用户名、当前密码和新密码');
            return;
        }

        if (newPassword.length < 6) {
            alert('新密码长度至少6个字符');
            return;
        }

        if (newPassword !== confirmPassword) {
            alert('两次输入的新密码不一致');
            return;
        }

        showLoading(true);

        try {
            const res = await fetch('/api/auth/change-password', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username, currentPassword, newPassword })
            });
            const data = await parseJsonResponse(res);

            if (res.ok && data && data.success) {
                alert(data.message || '密码修改成功');
                document.getElementById('username').value = username;
                document.getElementById('password').value = '';
                document.getElementById('changeCurrentPassword').value = '';
                document.getElementById('changeNewPassword').value = '';
                document.getElementById('changeConfirmPassword').value = '';
                showLoading(false);
                showLogin();
                return;
            }

            alert((data && data.error) || '修改密码失败');
        } catch (error) {
            console.error('修改密码失败:', error);
            alert('网络错误，请重试');
        }

        showLoading(false);
    };

    loginButton.addEventListener('click', handleLogin);
    registerButton.addEventListener('click', handleRegister);
    changePasswordButton.addEventListener('click', handleChangePassword);
    showRegisterButton.addEventListener('click', showRegister);
    showLoginButton.addEventListener('click', showLogin);
    showChangePasswordButton.addEventListener('click', showChangePassword);
    showLoginFromChangeButton.addEventListener('click', showLogin);

    document.addEventListener('keypress', (event) => {
        if (event.key !== 'Enter') return;

        if (!loginForm.classList.contains('hidden')) {
            void handleLogin();
            return;
        }

        if (!registerForm.classList.contains('hidden')) {
            void handleRegister();
            return;
        }

        if (!changePasswordForm.classList.contains('hidden')) {
            void handleChangePassword();
        }
    });

    const ssoTokenSubmitButton = document.getElementById('ssoTokenSubmitButton');
    const handleTeacherSsoToken = async () => {
        const input = document.getElementById('ssoTeacherTokenInput');
        const token = input ? input.value.trim() : '';
        if (!token) {
            alert('请输入校园统一认证签发的 SSO Token');
            return;
        }
        showLoading(true);
        try {
            const res = await fetch('/api/auth/sso/teacher', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ token })
            });
            const data = await parseJsonResponse(res);
            if (res.ok && data && data.user) {
                handleAuthSuccess(data.user);
                return;
            }
            if (data && data.code === 'SSO_TEACHER_NOT_BOUND' && data.bindTicket) {
                showSsoBindPanel(data.bindTicket);
                showLoading(false);
                return;
            }
            alert((data && data.error) || '统一认证登录失败');
        } catch (error) {
            console.error('SSO 登录失败:', error);
            alert('网络错误，请重试');
        }
        showLoading(false);
    };
    if (ssoTokenSubmitButton) {
        ssoTokenSubmitButton.addEventListener('click', handleTeacherSsoToken);
    }

    let ssoBindTicket = '';
    const showSsoBindPanel = (ticket) => {
        ssoBindTicket = ticket;
        const panel = document.getElementById('ssoBindPanel');
        if (panel) panel.classList.remove('hidden');
        const input = document.getElementById('ssoBindUsername');
        if (input) input.focus();
    };
    const handleSsoBindSubmit = async () => {
        const username = document.getElementById('ssoBindUsername')?.value.trim() || '';
        const password = document.getElementById('ssoBindPassword')?.value || '';
        if (!ssoBindTicket) {
            alert('绑定凭据已失效，请重新使用统一认证登录');
            return;
        }
        if (!username || !password) {
            alert('请输入原系统账号的用户名和密码');
            return;
        }
        showLoading(true);
        try {
            const res = await fetch('/api/auth/sso/teacher/bind', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ticket: ssoBindTicket, username, password })
            });
            const data = await parseJsonResponse(res);
            if (res.ok && data && data.user) {
                ssoBindTicket = '';
                handleAuthSuccess(data.user);
                return;
            }
            alert((data && data.error) || '绑定失败');
        } catch (error) {
            console.error('SSO 绑定失败:', error);
            alert('网络错误，请重试');
        }
        showLoading(false);
    };
    const ssoBindSubmitButton = document.getElementById('ssoBindSubmitButton');
    if (ssoBindSubmitButton) {
        ssoBindSubmitButton.addEventListener('click', handleSsoBindSubmit);
    }
    try {
        const hashMatch = /^#ssoBind=(.+)$/.exec(window.location.hash || '');
        if (hashMatch) {
            const ticket = decodeURIComponent(hashMatch[1]);
            window.history.replaceState(null, '', window.location.pathname + window.location.search);
            showSsoBindPanel(ticket);
        }
    } catch (_) {
        // ignore malformed hash
    }

    void (async () => {
        try {
            const res = await fetch('/api/auth/providers', {
                cache: 'no-store',
                headers: { Accept: 'application/json' }
            });
            const data = res.ok ? await parseJsonResponse(res) : null;
            const badge = document.getElementById('loginVersionBadge');
            if (badge && data && data.runtime && data.runtime.version) {
                badge.textContent = `内核版本 ${data.runtime.version}${data.runtime.deploymentLabel ? ` · ${data.runtime.deploymentLabel}` : ''}`;
                badge.classList.remove('hidden');
            }
            if (data && data.allowRegistration === false) {
                registrationAllowed = false;
                if (showRegisterButton && showRegisterButton.parentElement) {
                    showRegisterButton.parentElement.classList.add('hidden');
                    const parent = showRegisterButton.parentElement.parentElement;
                    if (parent && !document.getElementById('schoolRegistrationHint')) {
                        const hint = document.createElement('p');
                        hint.id = 'schoolRegistrationHint';
                        hint.className = 'text-xs text-gray-400';
                        hint.textContent = '校园模式已关闭自主注册，请使用管理员分配的账号或校园统一认证登录';
                        parent.insertBefore(hint, showRegisterButton.parentElement);
                    }
                }
            }
            const ssoSection = document.getElementById('ssoLoginSection');
            const ssoExternalButton = document.getElementById('ssoExternalButton');
            const ssoTokenPanel = document.getElementById('ssoTokenPanel');
            const ssoHeading = document.getElementById('ssoSectionHeading');
            if (ssoSection && data && data.ssoEnabled) {
                const label = data.ssoLabel || '校园统一认证';
                ssoSection.classList.remove('hidden');
                if (ssoHeading) ssoHeading.textContent = `${data.schoolName ? `${data.schoolName} · ` : ''}${label}`;
                if (data.ssoHasExternalUrl && ssoExternalButton) {
                    ssoExternalButton.textContent = `前往 ${label} 登录`;
                    if (typeof window.__cmUrl__ === 'function') {
                        ssoExternalButton.setAttribute('href', window.__cmUrl__('/api/auth/sso/start?role=teacher'));
                    }
                    ssoExternalButton.classList.remove('hidden');
                }
                if (ssoTokenPanel) {
                    ssoTokenPanel.classList.remove('hidden');
                }
            }
        } catch (_) {
            // Version badge and SSO discovery are informational; ignore network errors on login screen.
        }
    })();

    void (async () => {
        try {
            const user = await window.__verifySession__();
            if (user) {
                window.__redirectByRole__(user);
            }
        } catch (error) {
            console.error('验证现有登录态失败:', error);
        }
    })();
})();
