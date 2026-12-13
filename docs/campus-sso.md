# ClassManager 学校中控平台统一登录与子路径挂载指南

本文档对齐校内统一入口的 **StudyAgent（SA）/ EduSimu（ES）/ HighSchoolPhysics（HSP）** 三项目适配规范，说明如何在 **子路径部署**（如 `http://10.50.159.62/classmanager/`）下接入 **学校中控平台（`getTokenInfo` + 独立开通名册）**。

---

## 1. 入口与角色自动分流效果

向学校中控平台提供唯一回调入口：

- `http://10.50.159.62/classmanager/sso`（同时兼容携带 `?token=...` 的 `/classmanager/login`）

运行机制与端分流结果如下：

1. **两步确认防伪造（与 SA / ES / HSP 完全一致）**：
   - 收到 `?token=...` 后，后端向中控平台 `token_url?cmd=API&mode=getTokenInfo&cfg=<token>` 校验凭据（禁止重定向、5s 超时、限 512KB），严格校验 `scid`、`projectID` 与 `userType`（`2` = 教师，`3` = 学生），并核对独立开通名册。
   - 随后将 120 秒一次性确认票据写入 `cm_campus_confirmation` Cookie（`HttpOnly; SameSite=Lax; Path=/classmanager/sso/confirm`），立即 `303` 重定向到干净的 `/classmanager/sso/confirm`。
   - 用户点击「确认并进入系统」提交表单后，一次性核销票据，按 `userType` 自动落位，**全程无需选角色、无需手动切端**：
     - **教师（`userType === 2`）**：清理可能残留的学生 Cookie，签发 `cm_access_token`（`authSource = 'campus_sso'`），自动跳转到 `/classmanager/`（教师端工作台）。
     - **学生（`userType === 3`）**：清理可能残留的教师 Cookie：
       - **老学生 / 已在本班花名册中**：自动复用原在籍档案并保留全部历史积分、考勤、宝物、宠物与成长档案，直接签发 `cm_student_token`（`authMethod = 'campus_sso'`，免输 6 位 PIN），跳转到 `/classmanager/student?classId=...`。后续直接访问 `/classmanager/` 也会自动 `302` 到 `/classmanager/student`。
       - **名册中通过校验但暂未在本班在籍的新学生**：自动写入该班 **班主任待审核池（`status = 'pending'`）** 并跳转 `/classmanager/student?sso_status=pending&classId=...`，待班主任在教师端「待审入班申请」确认后即可进入学生端。
       - **对应班级尚未被任何班主任建班**：拒绝自动建空壳班，返回友好提示并请学生联系班主任先建班/认领班级。

2. **教室一体机物理隔离**：
   - `/classmanager/kiosk` 保持通过 6 位配对码配对使用，`/sso` 与 `/sso/confirm` 已挂载 `deviceFirewallForStudentPrivacy`，严禁已配对的教室一体机触发中控个人登录。

---

## 2. 服务端环境变量与独立名册配置

### 环境变量（`.env.runtime`）

```env
CLASSMANAGER_BASE_PATH=/classmanager
CLASSMANAGER_CAMPUS_SSO_CONFIG_FILE=/home/yub/.cm-campus-sso/config.json
CLASSMANAGER_CAMPUS_SSO_ALLOW_HTTP=true
# 可选：屏蔽自动入班的学号列表
# CLASSMANAGER_CAMPUS_SSO_BLOCKED_STUDENT_NUMBERS=
```

> 说明：`token_url` 严格要求 `https://` 且不允许携带用户信息/查询参数/锚点（仅本地单元测试可通过 `CLASSMANAGER_CAMPUS_SSO_ALLOW_HTTP_TOKEN_URL=true` 放行 `127.0.0.1`/`localhost`）。

### 独立名册配置文件（`/home/yub/.cm-campus-sso/config.json`）

权限建议 `0700` 目录 + `0600` 文件（仅服务运行用户可读），结构直接复用 ES / HSP 规范：

```json
{
  "token_url": "https://campus.example.edu/api/token",
  "school_id": "SCH_001",
  "project_id": "PRJ_CM",
  "blocked_student_numbers": [],
  "roster": {
    "teacher": {
      "T202601": {
        "name": "张老师",
        "username": "teacher_zhang",
        "catalog_codes": ["2026-0801"]
      },
      "ext_staff_99": {
        "name": "李老师",
        "number": "T202602",
        "uses_staff_id": true
      }
    },
    "student": {
      "S202601": {
        "name": "林清雅",
        "grade_level": "八年级",
        "class_name": "1班",
        "catalog_code": "2026-0801",
        "unique_name_in_class": true
      }
    }
  }
}
```

- **班级匹配顺序**：学生记录优先按 `catalog_code` 精确匹配 `classes.catalog_code`；若未配置 `catalog_code`，则按 `(grade_level, class_name)` 归一化匹配（兼容全角/半角括号与年级前缀），仅当唯一命中 1 个班级时放行。

---

## 3. Nginx 子路径与日志脱敏配置片段

在 `/etc/nginx/conf.d/school-platform.conf` 中参考 ES / HSP 规则增加（关闭回调访问日志并用请求头透传 token，避免敏感 `token` 落盘）：

```nginx
location = /classmanager/sso {
    access_log off;
    error_log /dev/stderr crit;
    set $cm_campus_token "";
    if ($args ~ "^token=([A-Za-z0-9_-]+)$") {
        set $cm_campus_token $1;
    }
    set $args "";
    proxy_pass http://127.0.0.1:3002/classmanager/sso;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header X-CM-Campus-Token $cm_campus_token;
    proxy_redirect off;
}

location = /classmanager/login {
    access_log off;
    error_log /dev/stderr crit;
    set $cm_campus_token "";
    if ($args ~ "^token=([A-Za-z0-9_-]+)$") {
        set $cm_campus_token $1;
    }
    set $args "";
    proxy_pass http://127.0.0.1:3002/classmanager/login;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header X-CM-Campus-Token $cm_campus_token;
    proxy_redirect off;
}

location = /classmanager {
    return 302 /classmanager/;
}

location /classmanager/ {
    proxy_pass http://127.0.0.1:3002/classmanager/;
    proxy_http_version 1.1;
    proxy_buffering off;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Host $host;
    proxy_read_timeout 300s;
}
```
