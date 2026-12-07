/**
 * Email check orchestration (GitHub Actions / any headless machine).
 * 1. Determine time window (morning: since last working day 17:00; afternoon: fixed 7h)
 * 2. Run check-email.js → parse __JSON_OUTPUT__ block
 * 3. Summarize threads via GLM → send to DingTalk
 *
 * Usage: node scripts/run-email-check.js --mode morning|afternoon
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const SCRIPTS = __dirname;
const WS = path.join(os.homedir(), '.openclaw-autoclaw', 'workspace');
fs.mkdirSync(WS, { recursive: true });
fs.mkdirSync(path.join(WS, 'email-attachments'), { recursive: true });

function getArg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const mode = getArg('mode', 'afternoon');

function nodeRun(script, args, opts = {}) {
  return execFileSync(process.execPath, [path.join(SCRIPTS, script), ...args], {
    encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024, timeout: opts.timeout || 300000,
  });
}

function writeFile(name, content) {
  const p = path.join(WS, name);
  fs.writeFileSync(p, content, 'utf-8');
  return p;
}

function fail(msg) {
  console.error(msg);
  try {
    nodeRun('send-dingtalk.js', ['--input-file', writeFile('tmp-dt-fail.txt',
      `❌ 邮件检查任务失败（${mode}）\n${String(msg).substring(0, 500)}\n请检查 GitHub Actions 运行日志。`)]);
  } catch (e) { console.error('发送失败通知也失败:', e.message); }
  process.exit(1);
}

async function main() {
  // --- Step 1: window ---
  let sinceArgs;
  if (mode === 'morning') {
    const out = nodeRun('calc-morning-since.js', []).trim();
    const minutes = parseInt(out, 10);
    if (!minutes || minutes <= 0) fail('calc-morning-since 输出异常: ' + out);
    sinceArgs = ['--since', String(minutes)];
    console.log('Morning window (minutes):', minutes);
  } else {
    sinceArgs = ['--mode', 'afternoon'];
  }

  // --- Step 2: check email ---
  let stdout;
  try {
    stdout = nodeRun('check-email.js', sinceArgs, { timeout: 480000 });
  } catch (e) {
    fail('check-email 执行失败: ' + (e.message || e) + '\n' + String(e.stderr || '').substring(0, 300));
  }
  const m = stdout.match(/__JSON_OUTPUT_START__\s*([\s\S]*?)\s*__JSON_OUTPUT_END__/);
  if (!m) fail('check-email 输出中未找到 JSON 块');
  let result;
  try { result = JSON.parse(m[1]); } catch (e) { fail('JSON 解析失败: ' + e.message); }

  const emails = result.emails || [];
  const window = mode === 'morning' ? `上一工作日 17:00 至今` : `今日 10:00–17:00`;

  // --- Step 3: summarize ---
  let summaryText;
  if (emails.length === 0) {
    summaryText = `📭 邮件摘要（${window}）\n\n本时段无新邮件。`;
  } else {
    const compact = emails.map((e, i) => {
      const atts = (e.attachments || []).map(a => a.filename).join(', ');
      return `【邮件${i + 1}】\nFrom: ${e.from}\nSubject: ${e.subject}\nDate: ${e.date}\nInReplyTo: ${e.inReplyTo || ''} References: ${e.references || ''}\n附件: ${atts || '无'}\n正文:\n${(e.body || '(无可读正文)').substring(0, 1500)}`;
    }).join('\n\n---\n\n');

    const prompt = `以下是${window}收到的 ${emails.length} 封工作邮件。请按邮件线程分组（依据 In-Reply-To/References/主题 Re: 归并），用中文输出一份钉钉推送摘要。要求：
- 开头一行：📬 邮件摘要（${window}，共 ${emails.length} 封，${emails.reduce((n, e) => n + (e.hasAttachments ? 1 : 0), 0)} 封含附件）
- 每个线程一条：序号 + 主题（去掉 Re: 前缀）+ 最后发件人 + 2-3 句内容摘要；附件名用「📎 xxx」列出
- 无关紧要的自动化/通知类邮件合并到末尾一行"其他"
- 只输出摘要正文，不要解释，不要 markdown 代码块

${compact}`;

    try {
      const { chat } = require('./glm.js');
      summaryText = await chat(prompt, { maxTokens: 3000 });
      if (!summaryText) throw new Error('GLM 返回为空');
    } catch (e) {
      console.error('GLM 摘要失败，降级为原始列表:', e.message);
      summaryText = `📬 邮件摘要（${window}，共 ${emails.length} 封）\n\n` +
        emails.map((e, i) => `${i + 1}. [${e.subject}] ${e.from}${e.hasAttachments ? ' 📎' : ''}`).join('\n') +
        `\n\n(LLM 摘要不可用，以上为原始列表)`;
    }
  }

  if (summaryText.length > 4500) summaryText = summaryText.substring(0, 4500) + '\n…(已截断)';
  try {
    nodeRun('send-dingtalk.js', ['--input-file', writeFile('tmp-email-summary.txt', summaryText)]);
    console.log('✅ 钉钉摘要已发送');
  } catch (e) { fail('钉钉发送失败: ' + e.message); }
}

main().catch(e => { fail('未捕获异常: ' + (e.message || e)); });
