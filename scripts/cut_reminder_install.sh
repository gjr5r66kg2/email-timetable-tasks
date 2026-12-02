#!/bin/bash
# Deploy cut-reminder: script -> ~/.cut_reminder, register launchd agents.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
DEST="$HOME/.cut_reminder"

mkdir -p "$DEST"
cp "$SCRIPT_DIR/cut_reminder.py" "$DEST/cut_reminder.py"

if [ ! -f "$DEST/webhook.env" ]; then
  printf '# 钉钉机器人 webhook 完整 URL（含 access_token），此文件不入库\n' > "$DEST/webhook.env"
  chmod 600 "$DEST/webhook.env"
  echo "请在 $DEST/webhook.env 填入 webhook URL 后重新运行本脚本"
  exit 1
fi

/usr/bin/python3 "$DEST/cut_reminder.py" schedule

echo "--- registered launchd agents ---"
launchctl list | grep com.sunjie.cutreminder || true
