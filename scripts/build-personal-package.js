#!/usr/bin/env node

const fs = require('fs');
const path = require('path');

const DEFAULT_ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_OUT_DIR = 'dist/classmanager-personal';

const EXCLUDED_SEGMENTS = new Set([
    '.git',
    '.env.runtime',
    'backups',
    '.test-sandboxes',
    'node_modules',
    '_workspace',
    '.writing',
    'tests',
    'dist'
]);

const EXCLUDED_BASENAMES = new Set([
    '.DS_Store',
    'Thumbs.db',
    '.env.runtime'
]);

const isDbArtifactName = (fileName) => {
    const lower = String(fileName || '').toLowerCase();
    return (
        lower.endsWith('.db') ||
        lower.endsWith('.db-wal') ||
        lower.endsWith('.db-shm') ||
        lower.endsWith('.db-journal')
    );
};

const shouldExcludeRelativePath = (relPath) => {
    const normalized = relPath.split(path.sep).join('/');
    const parts = normalized.split('/').filter(Boolean);
    if (parts.length === 0) return true;

    for (const part of parts) {
        if (EXCLUDED_SEGMENTS.has(part)) return true;
    }

    const base = parts[parts.length - 1];
    if (EXCLUDED_BASENAMES.has(base)) return true;
    if (parts[0] === 'database' && isDbArtifactName(base)) return true;
    if (isDbArtifactName(base)) return true;
    return false;
};

const walkDirectory = (rootDir, currentDir, results) => {
    if (!fs.existsSync(currentDir)) return;
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
        const absPath = path.join(currentDir, entry.name);
        const relPath = path.relative(rootDir, absPath);
        if (shouldExcludeRelativePath(relPath)) continue;

        if (entry.isDirectory()) {
            walkDirectory(rootDir, absPath, results);
        } else if (entry.isFile()) {
            results.push(relPath.split(path.sep).join('/'));
        }
    }
};

const collectScriptMatches = (rootDir, results) => {
    const scriptsDir = path.join(rootDir, 'scripts');
    if (!fs.existsSync(scriptsDir)) return;
    const exactScripts = new Set([
        'verify-backup.js',
        'prune-backups.js',
        'bootstrap-admin.js'
    ]);
    const entries = fs.readdirSync(scriptsDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
        if (!entry.isFile()) continue;
        const name = entry.name;
        const matched =
            exactScripts.has(name) ||
            (name.startsWith('backup-') && name.endsWith('.js')) ||
            (name.startsWith('restore-') && name.endsWith('.js'));
        if (!matched) continue;
        const relPath = `scripts/${name}`;
        if (!shouldExcludeRelativePath(relPath)) {
            results.push(relPath);
        }
    }
};

const collectPersonalPackageFiles = (rootDir = DEFAULT_ROOT_DIR) => {
    const resolvedRoot = path.resolve(rootDir);
    const files = [];

    const exactFiles = [
        'server.js',
        'package.json',
        'package-lock.json',
        'database/schema.js',
        'database/init.js',
        'docs/plugin-agent-guide.md',
        'docs/agent-api.md'
    ];

    for (const relPath of exactFiles) {
        const absPath = path.join(resolvedRoot, relPath);
        if (fs.existsSync(absPath) && fs.statSync(absPath).isFile() && !shouldExcludeRelativePath(relPath)) {
            files.push(relPath);
        }
    }

    const coreDirs = ['kernel', 'middleware', 'utils', 'public'];
    for (const dirName of coreDirs) {
        walkDirectory(resolvedRoot, path.join(resolvedRoot, dirName), files);
    }

    collectScriptMatches(resolvedRoot, files);

    const uniqueSorted = Array.from(new Set(files)).sort((a, b) => a.localeCompare(b));
    return uniqueSorted.map((relPath) => {
        const absPath = path.join(resolvedRoot, relPath);
        const stat = fs.statSync(absPath);
        return {
            relativePath: relPath,
            absolutePath: absPath,
            sizeBytes: stat.size
        };
    });
};

const buildEnvPersonalExample = () => [
    '# ClassManager 2.0 个人模式运行配置模板',
    '# 首次运行 start-personal.sh / start-personal.bat 会自动复制生成 .env.runtime 并写入随机 JWT_SECRET',
    '',
    'PORT=3002',
    'CLASSMANAGER_HOST=0.0.0.0',
    'AUTH_COOKIE_SECURE=auto',
    '',
    '# JWT 签名密钥（至少 32 位，请勿泄露给他人）',
    '# JWT_SECRET=请替换为随机生成的64位十六进制字符串',
    '',
    '# 可选：自定义 SQLite 数据库与备份目录',
    '# CLASSMANAGER_DB_PATH=./database/classmanager.db',
    '# CLASSMANAGER_BACKUP_DIR=./backups/sqlite',
    ''
].join('\n');

const buildStartPersonalSh = () => [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    '',
    'cd "$(dirname "$0")"',
    '',
    'echo "=========================================="',
    'echo "  ClassManager 2.0 个人版一键启动"',
    'echo "=========================================="',
    '',
    'if ! command -v node >/dev/null 2>&1; then',
    '    echo "错误: 未检测到 Node.js，请先安装 Node.js 20 或以上版本。"',
    '    exit 1',
    'fi',
    '',
    'if ! node -e "const m = Number(process.versions.node.split(\'.\')[0]); if (!Number.isFinite(m) || m < 20) { console.error(\'当前 Node.js 版本过低:\', process.versions.node, \'需要 >= 20\'); process.exit(1); }"; then',
    '    exit 1',
    'fi',
    '',
    'if [ ! -f ".env.runtime" ]; then',
    '    echo "首次启动：正在自动生成 .env.runtime 与安全 JWT_SECRET..."',
    '    SECRET=$(node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))")',
    '    {',
    '        echo "PORT=3002"',
    '        echo "CLASSMANAGER_HOST=0.0.0.0"',
    '        echo "AUTH_COOKIE_SECURE=auto"',
    '        echo "JWT_SECRET=$SECRET"',
    '    } > .env.runtime',
    '    chmod 600 .env.runtime || true',
    'fi',
    '',
    'set -a',
    '. ./.env.runtime',
    'set +a',
    '',
    'if [ -z "${JWT_SECRET:-}" ]; then',
    '    SECRET=$(node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))")',
    '    echo "JWT_SECRET=$SECRET" >> .env.runtime',
    '    export JWT_SECRET="$SECRET"',
    'fi',
    '',
    'if [ ! -d "node_modules" ]; then',
    '    echo "正在安装运行依赖 (npm ci --omit=dev)..."',
    '    if [ -f "package-lock.json" ]; then',
    '        npm ci --omit=dev',
    '    else',
    '        npm install --omit=dev',
    '    fi',
    'fi',
    '',
    'mkdir -p database backups/sqlite',
    'if [ ! -f "${CLASSMANAGER_DB_PATH:-database/classmanager.db}" ]; then',
    '    echo "正在初始化本地数据库..."',
    '    node database/init.js',
    'fi',
    '',
    'PORT="${PORT:-3002}"',
    'echo "启动完成！请在浏览器打开: http://localhost:${PORT}"',
    'echo "按 Ctrl+C 可停止服务。"',
    'exec node server.js',
    ''
].join('\n');

const buildStartPersonalBat = () => [
    '@echo off',
    'chcp 65001 >nul',
    'setlocal EnableDelayedExpansion',
    'cd /d "%~dp0"',
    '',
    'echo ==========================================',
    'echo   ClassManager 2.0 个人版一键启动',
    'echo ==========================================',
    '',
    'where node >nul 2>nul',
    'if %errorlevel% neq 0 (',
    '    echo 错误: 未检测到 Node.js，请先安装 Node.js 20 或以上版本。',
    '    pause',
    '    exit /b 1',
    ')',
    '',
    'node -e "const m = Number(process.versions.node.split(\'.\')[0]); if (!Number.isFinite(m) || m < 20) { console.error(\'当前 Node.js 版本过低:\', process.versions.node, \'需要 >= 20\'); process.exit(1); }"',
    'if %errorlevel% neq 0 (',
    '    pause',
    '    exit /b 1',
    ')',
    '',
    'if not exist ".env.runtime" (',
    '    echo 首次启动：正在自动生成 .env.runtime 与安全 JWT_SECRET...',
    '    node -e "const fs = require(\'fs\'); const crypto = require(\'crypto\'); const lines = [\'PORT=3002\', \'CLASSMANAGER_HOST=0.0.0.0\', \'AUTH_COOKIE_SECURE=auto\', \'JWT_SECRET=\' + crypto.randomBytes(32).toString(\'hex\')]; fs.writeFileSync(\'.env.runtime\', lines.join(\'\\r\\n\') + \'\\r\\n\', \'utf8\');"',
    ')',
    '',
    'for /f "usebackq eol=# tokens=1,* delims==" %%A in (".env.runtime") do (',
    '    if not "%%A"=="" set "%%A=%%B"',
    ')',
    '',
    'if "%PORT%"=="" set "PORT=3002"',
    '',
    'if not exist "node_modules" (',
    '    echo 正在安装运行依赖...',
    '    if exist "package-lock.json" (',
    '        call npm ci --omit=dev',
    '    ) else (',
    '        call npm install --omit=dev',
    '    )',
    '    if %errorlevel% neq 0 (',
    '        echo 依赖安装失败，请检查网络或 Node 环境。',
    '        pause',
    '        exit /b 1',
    '    )',
    ')',
    '',
    'if not exist "database" mkdir "database"',
    'if not exist "backups\\sqlite" mkdir "backups\\sqlite"',
    'if not exist "database\\classmanager.db" (',
    '    echo 正在初始化本地数据库...',
    '    node database\\init.js',
    ')',
    '',
    'echo 启动完成！请在浏览器打开: http://localhost:%PORT%',
    'echo 关闭此窗口或按 Ctrl+C 可停止服务。',
    'node server.js',
    'pause',
    ''
].join('\r\n');

const buildReadmePersonal = () => [
    '# ClassManager 2.0 个人版（3 步零技术启动指南）',
    '',
    '本压缩包是面向班主任个人电脑、教室一体机主机或个人私有设备的 **ClassManager 2.0 个人模式** 完整运行包。所有数据默认保存在本地 SQLite 数据库中，无需公网服务器即可独立运行。',
    '',
    '## 第 1 步：确认运行环境',
    '- 安装 **Node.js 20 或以上版本**（推荐 Node.js 22 LTS）。',
    '- 将本目录解压到任意固定文件夹（建议路径不含特殊符号）。',
    '',
    '## 第 2 步：一键启动系统',
    '- **macOS / Linux**：在终端进入本目录并执行 `./start-personal.sh`',
    '- **Windows**：直接双击运行 `start-personal.bat`',
    '',
    '首次启动会自动完成以下准备：',
    '1. 使用加密随机数自动生成 `.env.runtime` 与安全的 `JWT_SECRET`（无需手动改配置文件）。',
    '2. 若尚未安装运行依赖，自动执行 `npm ci --omit=dev`。',
    '3. 自动初始化本地数据库 `database/classmanager.db` 并启动服务（默认端口 `3002`）。',
    '',
    '启动后用浏览器访问 `http://localhost:3002`，注册您的班主任账号并登录即可开始使用。',
    '',
    '## 第 3 步：快速建班、插件与未来迁入校园部署',
    '1. **快速建班与模板勾选**：登录后打开隐藏控制台中的「个人建班与迁移」标签页（或通过设置向导），填写班级名称、年级、终端模式（推荐 `hybrid` 双端混合或无平板班 `kiosk_only`），勾选需要的官方插件模板（考勤、藏宝阁、悬赏任务、双子星、电子宠物、自定义登记、规则引擎、成长档案等）并粘贴首批学生名单，一键完成初始化。',
    '2. **离线插件与官方市场**：个人模式同样可安装官方插件市场插件，并支持导入微信群/教研群分享的 `.cmplugin.json` 离线包。',
    '3. **无损迁入校园统一部署**：若日后学校部署了统一校园版，只需在原个人版「个人建班与迁移」页面点击 **导出班级迁移包（`cm-class-export/v1`）**，再到校园版登录教师账号导入该 JSON 文件并选择对应的全校班级目录编码（`catalogCode`），学生名单、三轨积分、积分流水、考勤、班委授权与插件数据将无损延续。',
    '',
    '## 常用维护命令',
    '- 本地热备份：`npm run backup:sqlite`',
    '- 校验最新备份：`npm run backup:verify`',
    '- 从备份恢复（演练）：`npm run restore:sqlite:dry-run`',
    '- 创建本机管理员（如需维护后台）：`npm run bootstrap-admin`',
    ''
].join('\n');

const buildGeneratedArtifacts = () => ([
    {
        relativePath: '.env.personal.example',
        content: buildEnvPersonalExample(),
        mode: 0o644
    },
    {
        relativePath: 'start-personal.sh',
        content: buildStartPersonalSh(),
        mode: 0o755
    },
    {
        relativePath: 'start-personal.bat',
        content: buildStartPersonalBat(),
        mode: 0o644
    },
    {
        relativePath: 'README-PERSONAL.md',
        content: buildReadmePersonal(),
        mode: 0o644
    }
]);

const buildPersonalPackage = ({
    rootDir = DEFAULT_ROOT_DIR,
    outDir = DEFAULT_OUT_DIR,
    dryRun = false
} = {}) => {
    const resolvedRoot = path.resolve(rootDir);
    const resolvedOut = path.isAbsolute(outDir)
        ? outDir
        : path.resolve(resolvedRoot, outDir);

    const collectedFiles = collectPersonalPackageFiles(resolvedRoot);
    const generatedArtifacts = buildGeneratedArtifacts();

    const totalCopiedBytes = collectedFiles.reduce((sum, item) => sum + item.sizeBytes, 0);
    const totalGeneratedBytes = generatedArtifacts.reduce(
        (sum, item) => sum + Buffer.byteLength(item.content, 'utf8'),
        0
    );

    if (!dryRun) {
        fs.mkdirSync(resolvedOut, { recursive: true });

        for (const item of collectedFiles) {
            const targetPath = path.join(resolvedOut, item.relativePath);
            fs.mkdirSync(path.dirname(targetPath), { recursive: true });
            fs.copyFileSync(item.absolutePath, targetPath);
        }

        for (const artifact of generatedArtifacts) {
            const targetPath = path.join(resolvedOut, artifact.relativePath);
            fs.mkdirSync(path.dirname(targetPath), { recursive: true });
            fs.writeFileSync(targetPath, artifact.content, 'utf8');
            if (artifact.mode) {
                try {
                    fs.chmodSync(targetPath, artifact.mode);
                } catch (_) {
                    // Ignore chmod issues on filesystems that do not support POSIX permissions
                }
            }
        }
    }

    return {
        dryRun: Boolean(dryRun),
        rootDir: resolvedRoot,
        outDir: resolvedOut,
        files: collectedFiles.map((item) => item.relativePath),
        generatedFiles: generatedArtifacts.map((item) => item.relativePath),
        copiedCount: collectedFiles.length,
        generatedCount: generatedArtifacts.length,
        totalFiles: collectedFiles.length + generatedArtifacts.length,
        totalCopiedBytes,
        totalGeneratedBytes,
        totalBytes: totalCopiedBytes + totalGeneratedBytes
    };
};

const parseCliArgs = (argv = process.argv.slice(2)) => {
    let outDir = DEFAULT_OUT_DIR;
    let dryRun = false;
    let help = false;

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--dry-run') {
            dryRun = true;
        } else if (arg === '--help' || arg === '-h') {
            help = true;
        } else if (arg === '--out') {
            if (i + 1 >= argv.length) {
                throw new Error('参数 --out 缺少目标目录值');
            }
            outDir = argv[i + 1];
            i += 1;
        } else if (arg.startsWith('--out=')) {
            outDir = arg.slice('--out='.length);
            if (!outDir) {
                throw new Error('参数 --out 不能为空');
            }
        } else {
            throw new Error(`未知参数: ${arg}`);
        }
    }

    return { outDir, dryRun, help };
};

const formatSizeKB = (bytes) => `${(bytes / 1024).toFixed(1)} KB`;

const main = () => {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
        console.log([
            '用法: node scripts/build-personal-package.js [--out <dir>] [--dry-run]',
            '',
            '选项:',
            '  --out <dir>   指定输出目录（默认 dist/classmanager-personal）',
            '  --dry-run     仅打印将打包的文件清单与统计，不写入磁盘',
            '  -h, --help    显示帮助信息'
        ].join('\n'));
        return;
    }

    const result = buildPersonalPackage({
        rootDir: DEFAULT_ROOT_DIR,
        outDir: opts.outDir,
        dryRun: opts.dryRun
    });

    console.log(result.dryRun
        ? '=== ClassManager 2.0 个人版打包预演 (--dry-run) ==='
        : '=== ClassManager 2.0 个人版打包完成 ===');
    console.log(`源目录: ${result.rootDir}`);
    console.log(`输出目录: ${result.outDir}`);
    console.log(`核心文件: ${result.copiedCount} 个 (${formatSizeKB(result.totalCopiedBytes)})`);
    console.log(`自动生成文件: ${result.generatedCount} 个 (${formatSizeKB(result.totalGeneratedBytes)})`);
    console.log(`合计: ${result.totalFiles} 个文件 (${formatSizeKB(result.totalBytes)})`);
    console.log('');
    console.log('--- 核心文件清单 ---');
    for (const relPath of result.files) {
        console.log(`  [COPY] ${relPath}`);
    }
    console.log('--- 自动生成开箱文件 ---');
    for (const relPath of result.generatedFiles) {
        console.log(`  [GEN]  ${relPath}`);
    }
};

if (require.main === module) {
    try {
        main();
    } catch (err) {
        console.error(`❌ 个人版打包失败: ${err.message}`);
        process.exit(1);
    }
}

module.exports = {
    buildPersonalPackage,
    collectPersonalPackageFiles,
    parseCliArgs,
    shouldExcludeRelativePath,
    EXCLUDED_SEGMENTS
};
