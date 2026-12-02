# email-timetable-tasks

邮件检查 + 船期表(timetable)推送定时任务。用于电脑迁移：在新电脑上运行 `install.js` 即可恢复 4 个定时任务。

## 定时任务一览

| 任务 | 时间 (Asia/Shanghai) | 内容 |
|---|---|---|
| morning-email-check | 每天 10:00 | 检查上一工作日 17:00 以来的邮件，汇总推送钉钉 |
| timetable-analysis-morning | 每天 10:20 | 解析船期表邮件，OCR 后逐船推送 |
| afternoon-email-check | 每天 17:00 | 检查当天 10:00–17:00 邮件，汇总推送钉钉 |
| timetable-analysis-afternoon | 每天 17:20 | 解析船期表邮件，OCR 后逐船推送 |

## 文件说明

```
scripts/
  check-email.js               邮件检查 v7（IMAP 两轮抓取，附件下载，输出 JSON）
  parse-timetable-preprocess.js 船期表邮件解析预处理（输出 tmp-timetable-parsed.json）
  calc-morning-since.js        计算早间检查的时间窗口（分钟数）
  send-dingtalk.js             钉钉消息/文件发送
```

## 依赖与密钥（不入库）

- Node.js，`npm install imapflow`（脚本同目录的 package.json 见原机器 `~/.openclaw-autoclaw/workspace/`）
- 密钥放在 `~/.openclaw-autoclaw/secrets/` 下，**不要提交到仓库**：
  - `email-auth.env` —— 邮箱 IMAP 账号（`EMAIL_USER1/EMAIL_PASS1/...`，IMAP 默认 imap.qiye.163.com:993）
  - `dingtalk-auth.env` —— 钉钉应用（`DINGTALK_APP_KEY` / `DINGTALK_APP_SECRET`）

## 在新电脑上恢复

1. `git clone` 本仓库
2. 把 `scripts/` 放到 `~/.openclaw-autoclaw/workspace/scripts/`
3. 配置上述两个密钥文件
4. 按上表在 Agent 客户端中重建 4 个 cron 任务（cron 表达式见任务一览，prompt 为对应脚本调用 + 钉钉推送）
