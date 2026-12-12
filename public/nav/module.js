(function() {
    window.createNavView = function createNavView(deps) {
        const {
            h,
            Icon,
            getSystemConfig,
            getCurrentUser,
            getServerRuntime,
            logout
        } = deps || {};

        if (!h || !Icon || !getSystemConfig || !getCurrentUser || !logout) {
            throw new Error('Nav dependencies are missing');
        }

        return function Nav({ activeTab, setActiveTab, syncStatus, config }) {
            const systemConfig = getSystemConfig(config);
            const battleEnabled = systemConfig.enabledFeatures?.battle ?? true;
            const petEnabled = systemConfig.enabledFeatures?.pet === true;
            const currentUser = getCurrentUser();
            const serverRuntime = typeof getServerRuntime === 'function' ? getServerRuntime() : null;
            const tabs = [
                { id: 'dashboard', label: '仪表盘', icon: 'chart' },
                { id: 'operations', label: '积分', icon: 'star' },
                { id: 'attendance', label: '考勤', icon: 'clock' },
                { id: 'tasks', label: '任务', icon: 'tasks' },
                { id: 'battle', label: '双子星', icon: 'swords', requiresFeature: 'battle' },
                { id: 'pet', label: '宠物', icon: 'heart', requiresFeature: 'pet' },
                { id: 'treasure', label: '藏宝阁', icon: 'gift' },
                { id: 'profile', label: '头像', icon: 'smile' },
                // 阶段 1~3 上线前暂时隐藏「三端」入口（模块与接口保留，取消注释即可开启）
                // { id: 'terminals', label: '三端', icon: 'monitor' },
                { id: 'settings', label: '维护', icon: 'menu' }
            ].filter(item => {
                if (item.requiresFeature === 'battle') return battleEnabled;
                if (item.requiresFeature === 'pet') return petEnabled;
                return true;
            });

            const getSyncIcon = () => {
                if (syncStatus === 'success' || syncStatus === 'saved') {
                    return h(Icon, { name: "cloud", className: "text-green-500", size: 16 });
                }
                if (syncStatus === 'unsaved' || syncStatus === 'error') {
                    return h(Icon, { name: "wifiOff", className: "text-red-500", size: 16 });
                }
                return h(Icon, { name: "wifi", className: "text-gray-400", size: 16 });
            };

            return h("nav", { className: "bg-white border-b sticky top-0 z-30 px-4" },
                h("div", { className: "max-w-7xl mx-auto flex justify-between items-center gap-3" },
                    h("div", { className: "flex gap-3 lg:gap-4 overflow-x-auto scrollbar-hide flex-1" },
                        tabs.map(item =>
                            h("button", {
                                key: item.id,
                                onClick: () => setActiveTab(item.id),
                                className: `flex items-center gap-1.5 py-3.5 px-1.5 border-b-2 text-sm font-medium transition whitespace-nowrap ${activeTab === item.id ? 'border-blue-500 text-blue-600' : 'border-transparent text-gray-500 hover:text-gray-700'}`
                            }, h(Icon, { name: item.icon, size: 17 }), item.label)
                        )
                    ),
                    h("div", { className: "ml-2 flex items-center gap-2.5 text-xs shrink-0" },
                        h("div", { className: "flex items-center gap-2", title: "数据同步状态" },
                            getSyncIcon(),
                            h("span", { className: syncStatus === 'error' || syncStatus === 'unsaved' ? 'text-red-500' : 'text-gray-500' },
                                syncStatus === 'success' ? '已同步' :
                                syncStatus === 'saved' ? '已保存' :
                                syncStatus === 'unsaved' ? '未同步' : '连接异常'
                            )
                        ),
                        serverRuntime && serverRuntime.version && h("span", {
                            className: "hidden md:inline-flex items-center px-2 py-1 rounded-full bg-gray-100 text-gray-500 font-mono text-xs border border-gray-200",
                            title: `系统内核 ${serverRuntime.version}${serverRuntime.deploymentLabel ? ` · ${serverRuntime.deploymentLabel}` : ''}`
                        }, serverRuntime.version),
                        currentUser && h("div", { className: "flex items-center gap-2 border-l pl-3 ml-1" },
                            h("span", { className: "font-medium text-gray-700" }, currentUser.username),
                            currentUser.role === 'admin' && h("a", {
                                href: "/admin.html",
                                className: "px-2 py-1 bg-purple-100 hover:bg-purple-200 text-purple-700 rounded text-xs font-medium transition"
                            }, "管理后台"),
                            h("button", {
                                onClick: () => logout(),
                                className: "px-2 py-1 text-gray-500 hover:text-red-600 hover:bg-red-50 rounded transition"
                            }, "退出")
                        )
                    )
                )
            );
        };
    };
})();
