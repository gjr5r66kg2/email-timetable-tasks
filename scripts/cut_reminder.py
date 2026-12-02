#!/usr/bin/env python3
"""SI CUT / BKG CUT scheduled reminders via DingTalk robot webhook."""

import datetime as dt
import json
import os
import re
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import openpyxl

NODE_ID = "jb9Y4gmKWrQ5Ex2YIeXxYreg8GXn6lpz"
DWS = "/Users/sunjie/.npm-global/bin/dws"
BASE_DIR = Path.home() / ".cut_reminder"
XLSX = BASE_DIR / "BKG SI ARRANGEMENT-2026 NEW.xlsx"
STATE_FILE = BASE_DIR / ".bkg_cut_notified.json"
LOG_FILE = BASE_DIR / ".cut_reminder.log"
SCHEDULE_BEGIN = "# BEGIN cut-reminder:auto"
SCHEDULE_END = "# END cut-reminder:auto"
LAUNCH_AGENTS = Path.home() / "Library" / "LaunchAgents"
LABEL_PREFIX = "com.sunjie.cutreminder"
BRIEF_DAYS = 7
BRIEF_TIMES = [{"Hour": 9, "Minute": 20}, {"Hour": 14, "Minute": 10}]


def log(message):
    line = f"{dt.datetime.now():%Y-%m-%d %H:%M:%S} {message}"
    with LOG_FILE.open("a", encoding="utf-8") as handle:
        handle.write(line + "\n")


def load_webhook():
    env_url = os.environ.get("DINGTALK_CUT_WEBHOOK")
    if env_url:
        return env_url.strip()
    config = BASE_DIR / "webhook.env"
    if config.exists():
        for line in config.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line and not line.startswith("#"):
                return line
    raise RuntimeError(
        f"missing webhook url: set DINGTALK_CUT_WEBHOOK or create {config}"
    )


def download_latest():
    env = {
        "PATH": (
            "/Users/sunjie/.npm-global/bin:/Users/sunjie/.openclaw-bin:"
            "/usr/local/bin:/usr/bin:/bin"
        ),
        "HOME": str(Path.home()),
    }
    command = [
        DWS, "drive", "download",
        "--node", NODE_ID,
        "--output", str(XLSX),
        "--overwrite",
        "--format", "json",
    ]
    last_error = None
    for attempt in range(3):
        result = subprocess.run(
            command, capture_output=True, text=True, timeout=120, env=env
        )
        if result.returncode == 0:
            log("downloaded latest xlsx")
            return
        last_error = result.stderr or result.stdout
        if attempt < 2:
            time.sleep(5 * (attempt + 1))
    log(f"download failed, falling back to cached xlsx: {last_error}")


def write_launchd_plist(label, calendar_intervals, mode):
    entries = []
    for interval in calendar_intervals:
        pairs = "".join(
            f"<key>{key}</key><integer>{value}</integer>"
            for key, value in interval.items()
        )
        entries.append(f"<dict>{pairs}</dict>")
    plist = f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key><string>{label}</string>
    <key>ProgramArguments</key>
    <array>
        <string>/usr/bin/python3</string>
        <string>{BASE_DIR / 'cut_reminder.py'}</string>
        <string>{mode}</string>
    </array>
    <key>StartCalendarInterval</key>
    <array>{''.join(entries)}</array>
    <key>StandardOutPath</key><string>{LOG_FILE}</string>
    <key>StandardErrorPath</key><string>{LOG_FILE}</string>
</dict>
</plist>
"""
    LAUNCH_AGENTS.mkdir(parents=True, exist_ok=True)
    plist_path = LAUNCH_AGENTS / f"{label}.plist"
    plist_path.write_text(plist, encoding="utf-8")
    return plist_path


def launchd_uid():
    return subprocess.run(["id", "-u"], capture_output=True, text=True).stdout.strip()


def launchd_job_exists(label):
    result = subprocess.run(
        ["launchctl", "print", f"gui/{launchd_uid()}/{label}"], capture_output=True
    )
    return result.returncode == 0


def launchd_reload(label, plist_path):
    subprocess.run(
        ["launchctl", "bootout", f"gui/{launchd_uid()}/{label}"],
        capture_output=True,
        text=True,
    )
    result = subprocess.run(
        ["launchctl", "bootstrap", f"gui/{launchd_uid()}", str(plist_path)],
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        raise RuntimeError(f"launchctl bootstrap failed: {result.stderr or result.stdout}")


def remove_legacy_crontab():
    result = subprocess.run(["crontab", "-l"], capture_output=True, text=True)
    kept = [
        line
        for line in (result.stdout or "").splitlines()
        if "cut_reminder" not in line and "cut-reminder" not in line
    ]
    new_crontab = "\n".join(kept)
    if new_crontab.strip():
        subprocess.run(
            ["crontab", "-"], input=new_crontab + "\n", text=True, capture_output=True
        )
    elif result.stdout:
        subprocess.run(["crontab", "-r"], capture_output=True)


def refresh_schedule():
    now = dt.datetime.now()
    times = sorted(
        {entry["bkg_cut"] for entry in parse_entries() if entry["bkg_cut"] and entry["bkg_cut"] >= now}
    )
    brief_label = f"{LABEL_PREFIX}.brief"
    if not launchd_job_exists(brief_label):
        brief_path = write_launchd_plist(
            brief_label, BRIEF_TIMES, "brief"
        )
        launchd_reload(brief_label, brief_path)
    match_label = f"{LABEL_PREFIX}.match"
    match_path = write_launchd_plist(
        match_label,
        [
            {"Hour": when.hour, "Minute": when.minute, "Day": when.day, "Month": when.month}
            for when in times
        ],
        "match",
    )
    launchd_reload(match_label, match_path)
    remove_legacy_crontab()
    log(f"launchd schedule refreshed: {len(times)} upcoming cuts")


def parse_entries():
    workbook = openpyxl.load_workbook(XLSX, data_only=True)
    sheet = workbook[workbook.sheetnames[0]]
    year_match = re.search(r"(20\d{2})", XLSX.name)
    year = int(year_match.group(1)) if year_match else dt.date.today().year
    entries = []
    for row_no, row in enumerate(sheet.iter_rows(min_row=2, values_only=True), start=2):
        si_cut = None
        if isinstance(row[9], dt.datetime):
            si_cut = row[9]
        elif isinstance(row[9], dt.date):
            si_cut = dt.datetime.combine(row[9], dt.time())
        bkg_cut = None
        match = re.match(r"\s*(\d{1,2})/(\d{1,2})\s+(\d{1,2}):?(\d{2})", str(row[17] or ""))
        if match:
            month, day, hour, minute = (int(group) for group in match.groups())
            try:
                bkg_cut = dt.datetime(year, month, day, hour, minute)
            except ValueError:
                pass
        if si_cut or bkg_cut:
            entries.append(
                {
                    "row": row_no,
                    "carrier": str(row[1] or ""),
                    "vv": str(row[2] or ""),
                    "pol": str(row[3] or ""),
                    "si_cut": si_cut,
                    "bkg_cut": bkg_cut,
                }
            )
    return entries


def send_markdown(title, text, dry_run=False):
    if dry_run:
        print(f"[dry-run] would send: {title}\n{text}")
        return
    payload = json.dumps(
        {"msgtype": "markdown", "markdown": {"title": title, "text": text}}
    ).encode("utf-8")
    request = urllib.request.Request(
        load_webhook(), data=payload, headers={"Content-Type": "application/json"}
    )
    with urllib.request.urlopen(request, timeout=15) as response:
        body = json.loads(response.read().decode("utf-8"))
    log(f"webhook response: {body}")
    if not body.get("errcode") == 0:
        raise RuntimeError(f"webhook rejected: {body}")


def cutoff_table(kind, items):
    if kind == "SI CUT":
        header = "| 船司 | 船名/航次 | 港口 | 截关日期 |"
    else:
        header = "| 船司 | 船名/航次 | 港口 | 截止时间 |"
    rows = []
    for when, entry in items:
        when_text = f"{when:%m-%d %a}" if kind == "SI CUT" else f"{when:%m-%d %a %H:%M}"
        rows.append(f"| {entry['carrier']} | {entry['vv']} | {entry['pol']} | {when_text} |")
    return "\n".join([header, "| :--- | :--- | :--- | :--- |"] + rows)


def run_brief(dry_run=False):
    now = dt.datetime.now()
    today_start = now.replace(hour=0, minute=0, second=0, microsecond=0)
    horizon = now + dt.timedelta(days=BRIEF_DAYS)
    entries = parse_entries()
    for kind, key, icon in (("SI CUT", "si_cut", "📋"), ("BKG CUT", "bkg_cut", "🚢")):
        today_items, upcoming = [], []
        for entry in entries:
            when = entry[key]
            if not when or when < today_start or when > horizon:
                continue
            (today_items if when.date() == now.date() else upcoming).append((when, entry))
        today_items.sort(key=lambda item: item[0])
        upcoming.sort(key=lambda item: item[0])
        sections = []
        if today_items:
            sections.append("**今日**\n\n" + cutoff_table(kind, today_items))
        if upcoming:
            sections.append(f"**未来{BRIEF_DAYS}天**\n\n" + cutoff_table(kind, upcoming))
        if not sections:
            sections.append(f"今日及未来{BRIEF_DAYS}天无 {kind}")
        send_markdown(
            f"{kind} 截关提醒",
            f"### {icon} {kind} 截关提醒\n\n" + "\n\n".join(sections),
            dry_run,
        )


def run_match(dry_run=False):
    now = dt.datetime.now()
    fresh = []
    for entry in parse_entries():
        bkg_cut = entry["bkg_cut"]
        if (
            bkg_cut
            and bkg_cut.date() == now.date()
            and bkg_cut.hour == now.hour
            and bkg_cut.minute == now.minute
        ):
            fresh.append((bkg_cut, entry))
    if not fresh:
        return
    fresh.sort(key=lambda item: item[0])
    send_markdown(
        "BKG CUT 已到，请拉报告",
        "### 🚨 BKG CUT 提醒：时间已到，请拉报告\n\n" + cutoff_table("BKG CUT", fresh),
        dry_run,
    )


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else "brief"
    dry_run = "--dry-run" in sys.argv
    try:
        if not dry_run:
            download_latest()
        if mode == "brief":
            run_brief(dry_run)
            if not dry_run:
                refresh_schedule()
        elif mode == "match":
            run_match(dry_run)
        elif mode == "test":
            send_markdown("截关提醒", "截关提醒｜cron 链路测试消息", dry_run)
        elif mode == "schedule":
            refresh_schedule()
        else:
            print(f"unknown mode: {mode}")
            return 2
    except Exception as exc:
        log(f"ERROR {mode}: {exc}")
        raise
    return 0


if __name__ == "__main__":
    sys.exit(main())
