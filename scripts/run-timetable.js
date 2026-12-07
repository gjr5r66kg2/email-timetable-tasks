/**
 * Timetable analysis orchestration (GitHub Actions / any headless machine).
 * 1. Run check-email.js (refresh tmp-timetable-data.json, download images)
 * 2. Run parse-timetable-preprocess.js → tmp-timetable-parsed.json
 * 3. For vessels with _needsOcr=true: OCR images via GLM vision, merge fields
 * 4. Push one DingTalk action-card per vessel
 *
 * Usage: node scripts/run-timetable.js --mode morning|afternoon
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

const OCR_PROMPT = `这是一张船期表(timetable)的截图，可能是表格或邮件截图。请提取其中船舶/港口/日期信息，只输出 JSON（不要解释、不要 markdown 代码块）：
{"vesselName":"英文船名","voyage":"航次如 2543W","pol":[{"name":"港口英文名","bookingCutoff":null,"cyOpen":null,"cyCutoff":null,"siCutoff":null,"vgmCutoff":null,"eta":"如 12-08","etd":"如 12-09","terminal":null}],"pod":[{"name":"港口英文名","eta":null,"etd":null,"transfer":null}]}
没有的字段填 null，日期保持原文格式（如 12-08）。`;

function extractJson(text) {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('no JSON in OCR output');
  return JSON.parse(m[0]);
}

function fmt(v) { return v ? String(v) : '—'; }

function vesselMarkdown(v) {
  const title = [v.vesselCN, v.vesselName, v.voyage].filter(Boolean).join(' ');
  const lines = [`### ${title}${v.brandCN ? '（' + v.brandCN + '）' : ''}`];
  if ((v.pol || []).length) {
    lines.push('**装货港**');
    for (const p of v.pol) {
      const bits = [];
      if (p.eta) bits.push(`ETA ${p.eta}`);
      if (p.etd) bits.push(`ETD ${p.etd}`);
      if (p.bookingCutoff) bits.push(`截补料 ${p.bookingCutoff}`);
      if (p.siCutoff) bits.push(`截SI ${p.siCutoff}`);
      if (p.vgmCutoff) bits.push(`截VGM ${p.vgmCutoff}`);
      if (p.cyOpen) bits.push(`CY开 ${p.cyOpen}`);
      if (p.cyCutoff) bits.push(`截关 ${p.cyCutoff}`);
      if (p.terminal) bits.push(`码头 ${p.terminal}`);
      lines.push(`- ${p.displayName || p.name}：${bits.join('，') || '见备注'}`);
    }
  }
  if ((v.pod || []).length) {
    lines.push('**目的港**');
    for (const p of v.pod) {
      const bits = [];
      if (p.eta) bits.push(`ETA ${p.eta}`);
      if (p.etd) bits.push(`ETD ${p.etd}`);
      if (p.transfer) bits.push(p.transfer);
      lines.push(`- ${p.displayName || p.name}：${bits.join('，') || '—'}`);
    }
  }
  if ((v.bkgGuidelines || []).length) {
    lines.push('**放舱指引**');
    for (const g of v.bkgGuidelines.slice(0, 6)) lines.push(`- ${g}`);
  }
  if (v._ocrNote) lines.push(`\n> ⚠ ${v._ocrNote}`);
  lines.push(`\n数据来源：${mode === 'morning' ? '上一工作日 17:00 以来' : '今日 10:00–17:00'}的船期表邮件`);
  return lines.join('\n');
}

async function main() {
  // --- Step 1: refresh emails (same window logic as email check) ---
  let sinceArgs;
  if (mode === 'morning') {
    const minutes = parseInt(nodeRun('calc-morning-since.js', []).trim(), 10);
    sinceArgs = ['--since', String(minutes)];
  } else {
    sinceArgs = ['--mode', 'afternoon'];
  }
  try {
    nodeRun('check-email.js', sinceArgs, { timeout: 480000 });
  } catch (e) {
    console.error('check-email 失败（继续尝试解析已有数据）:', (e.message || '').substring(0, 200));
  }

  // --- Step 2: parse ---
  nodeRun('parse-timetable-preprocess.js', []);
  const parsedPath = path.join(WS, 'tmp-timetable-parsed.json');
  const parsed = JSON.parse(fs.readFileSync(parsedPath, 'utf-8'));
  const vessels = parsed.vessels || [];
  console.log(`Parsed vessels: ${vessels.length}`);

  // --- Step 3: OCR where needed ---
  const { chatParts } = require('./glm.js');
  for (const v of vessels) {
    if (!v._needsOcr || !(v.images || []).length) continue;
    let ocrDone = false;
    for (const imgPath of v.images) {
      if (!imgPath || !fs.existsSync(imgPath)) continue;
      try {
        const b64 = fs.readFileSync(imgPath).toString('base64');
        const ext = path.extname(imgPath).toLowerCase().replace('.', '') || 'png';
        const mime = ext === 'jpg' ? 'jpeg' : ext;
        const text = await chatParts([
          { type: 'text', text: OCR_PROMPT },
          { type: 'image_url', image_url: { url: `data:image/${mime};base64,${b64}` } },
        ]);
        const ocr = extractJson(text);
        if (!v.vesselName && ocr.vesselName) v.vesselName = ocr.vesselName;
        if (!v.voyage && ocr.voyage) v.voyage = ocr.voyage;
        const pols = Array.isArray(ocr.pol) ? ocr.pol.filter(p => p && (p.eta || p.etd || p.bookingCutoff || p.cyCutoff)) : [];
        const pods = Array.isArray(ocr.pod) ? ocr.pod.filter(p => p && (p.eta || p.etd || p.transfer)) : [];
        if (pols.length && !v.pol.length) v.pol = pols.map(p => ({ displayName: p.name, ...p }));
        if (pods.length && !v.pod.length) v.pod = pods.map(p => ({ displayName: p.name, ...p }));
        if (pols.length || pods.length) ocrDone = true;
      } catch (e) {
        console.error(`OCR 失败 (${imgPath}):`, e.message);
      }
    }
    if (!ocrDone && !(v.pol.length || v.pod.length)) v._ocrNote = '图片 OCR 未成功，仅凭邮件文字信息可能不完整';
    delete v._needsOcr;
  }

  const sendable = vessels.filter(v => (v.pol && v.pol.length) || (v.pod && v.pod.length) || v._ocrNote);
  if (!sendable.length) {
    console.log('NO_DATA — 无可推送的船期数据');
    return;
  }

  // --- Step 4: push per vessel ---
  for (let i = 0; i < sendable.length; i++) {
    const v = sendable[i];
    const md = vesselMarkdown(v);
    const title = `船期更新 | ${[v.vesselName, v.voyage].filter(Boolean).join(' ') || 'Unknown'}`;
    try {
      nodeRun('send-dingtalk.js', [
        '--input-file', writeFile(`tmp-vessel-${i}.md`, md),
        '--action-card', '--card-title', title,
      ]);
      console.log(`✅ 已推送: ${title}`);
    } catch (e) {
      console.error(`❌ 推送失败 ${title}:`, e.message);
    }
  }
}

main().catch(e => {
  console.error('FATAL:', e.message || e);
  process.exit(1);
});
