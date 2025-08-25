# Aivis · 艾智 —— 记账与统计机器人

支持绑定用户、自然语言记账、按币种分类统计、图表生成（饼图/柱状图）、CSV 导出。基于 **Telegram + Telegraf + SQLite + Chart.js**。

## 功能
- 绑定用户：`/bind kkk` 或 `绑定用户 kkk`（全局唯一昵称）
- 记账：`支出 5000p 购物`、`收入 1200 php 工资`、`支出 35¥ 早餐`、`支出 12.5$ coffee`
- 查询统计（按币种分类展示）：`/today` `/week` `/month`
- 列表/撤销/删除：`/list` `/undo` `/delete <id>`
- 导出 CSV：`/export [today|week|month]`
- 设置时区：`/tz Asia/Manila`
- 图表：`/chart [today|week|month] [in|out] [CURRENCY] [pie|bar]`

> 币种识别：`p/php/₱ → PHP`，`¥/￥/cny → CNY`，`$/usd → USD`；未写币种默认 `.env` 中的 `DEFAULT_CURRENCY`。

## 本地运行
```bash
cp .env.example .env   # 填入 TELEGRAM_BOT_TOKEN
npm i
npm run start

## Docker 运行
···bash
docker compose up --build -d
# 查看日志
docker logs -f aivis-bookkeeper


## 群账本与统一口径

### 绑定
- 群内昵称唯一：`/bind kkk` 或 `绑定用户 kkk`
- 查看：`/whoami`；解除：`/unbind`

### 作用域（Scope）
- 默认：私聊=me，群聊=group
- 命令里可加 `me|group` 切换：`/month group`、`/chart week in me USD bar`

### 汇率与统一口径
- 设置汇率（1 CCY = ? USD）：`/fx set PHP 0.0178`、`/fx set CNY 0.137`、`/fx set USD 1`
- 查看汇率：`/fx get PHP`、`/fx list`
- 设置聊天默认目标币：`/fx base PHP`
- 统一口径统计：`/sumfx month group PHP`
- 统一口径图表：`/chartfx month out group PHP pie`

### 示例
- 群里记账：`支出 5000p 购物`（自动归档到该群账本）
- 当前群月度统计：`/month`（默认 group）
- 以 PHP 为统一口径查看支出分类图：`/chartfx month out group PHP pie`

## 日志
- 依赖：pino
- 环境变量：
  - `LOG_LEVEL`：fatal|error|warn|info|debug|trace（默认 info）
  - `LOG_PRETTY=1`：开发易读输出；生产建议关闭（JSON 便于采集）
  - `LOG_FILE`：可选，写入文件路径（如 `logs/aivis.log`），建议配合 logrotate
- 采集内容：启动/停止、指令调用、记账新增/删除/撤销、统计与图表请求、汇率维护、未捕获错误。
- 隐私：仅记录元数据（chat_id、user_id、金额、币种、分类等），不落完整对话正文。