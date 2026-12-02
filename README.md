# email-timetable-tasks

邮件检查 + 船期表(timetable)推送 + 截关(SI/BKG CUT)提醒定时任务。用于电脑迁移恢复定时任务。

## 定时任务一览

| 任务 | 时间 (Asia/Shanghai) | 内容 |
|---|---|---|
| morning-email-check | 每天 10:00 | 检查上一工作日 17:00 以来的邮件，汇总推送钉钉 |
| timetable-analysis-morning | 每天 10:20 | 解析船期表邮件，OCR 后逐船推送 |
| afternoon-email-check | 每天 17:00 | 检查当天 10:00–17:00 邮件，汇总推送钉钉 |
| timetable-analysis-afternoon | 每天 17:20 | 解析船期表邮件，OCR 后逐船推送 |
| cut-reminder-brief | 每天 09:20 / 14:10 | 下载钉钉 BKG SI ARRANGEMENT 表格，推送今日+未来7天 SI CUT / BKG CUT 两张卡片简报 |
| cut-reminder-match | 按表格内 BKG CUT 时间动态注册 | 到点重新下载最新表格校验，确认真截关后推送"请拉报告"卡片 |

## 文件说明

```
scripts/
  check-email.js               邮件检查 v7（IMAP 两轮抓取，附件下载，输出 JSON）
  parse-timetable-preprocess.js 船期表邮件解析预处理（输出 tmp-timetable-parsed.json）
  calc-morning-since.js        计算早间检查的时间窗口（分钟数）
  send-dingtalk.js             钉钉消息/文件发送
  cut_reminder.py              截关提醒（下载钉盘 xlsx + 解析 SI/BKG CUT + 钉钉卡片推送 + launchd 动态注册）
  cut_reminder_install.sh      截关提醒安装脚本（部署到 ~/.cut_reminder 并注册 launchd）
```

## 依赖与密钥（不入库）

- Node.js，`npm install imapflow`（脚本同目录的 package.json 见原机器 `~/.openclaw-autoclaw/workspace/`）
- 密钥放在 `~/.openclaw-autoclaw/secrets/` 下，**不要提交到仓库**：
  - `email-auth.env` —— 邮箱 IMAP 账号（`EMAIL_USER1/EMAIL_PASS1/...`，IMAP 默认 imap.qiye.163.com:993）
  - `dingtalk-auth.env` —— 钉钉应用（`DINGTALK_APP_KEY` / `DINGTALK_APP_SECRET`）
- cut-reminder 依赖：
  - `/usr/bin/python3` + `openpyxl`（`pip3 install openpyxl`）
  - `dws` CLI 并已登录钉钉（用于下载钉盘表格）
  - `~/.cut_reminder/webhook.env` —— 钉钉机器人 webhook 完整 URL（**不要提交到仓库**）

## 在新电脑上恢复

1. `git clone` 本仓库
2. 把 `scripts/` 放到 `~/.openclaw-autoclaw/workspace/scripts/`
3. 配置上述两个密钥文件
4. 按上表在 Agent 客户端中重建 4 个 cron 任务（cron 表达式见任务一览，prompt 为对应脚本调用 + 钉钉推送）

## cut-reminder 恢复（launchd 版）

1. `git clone` 本仓库
2. 确保依赖就绪（python3 + openpyxl、dws 已登录、webhook.env 已填）
3. 运行 `bash scripts/cut_reminder_install.sh`
4. 简报每天 09:20 / 14:10 由 launchd 触发（睡眠错过会在唤醒后补跑）；BKG CUT 精准提醒由脚本按表格时间动态注册
