/**
 * DingTalk message sender v2 — supports text + file attachments
 * 
 * Usage:
 *   node scripts/send-dingtalk.js "text message"
 *   node scripts/send-dingtalk.js "text message" --files "path1" "path2" ...
 *   node scripts/send-dingtalk.js --files-only "path1" "path2" ...
 * 
 * Config: reads from ~/.openclaw-autoclaw/secrets/dingtalk-auth.env
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');

// Load config
const secretPath = path.join(os.homedir(), '.openclaw-autoclaw', 'secrets', 'dingtalk-auth.env');
if (fs.existsSync(secretPath)) {
  for (const l of fs.readFileSync(secretPath, 'utf-8').split('\n')) {
    const m = l.match(/^([A-Z_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
  }
}

const APP_KEY = process.env.DINGTALK_APP_KEY;
const APP_SECRET = process.env.DINGTALK_APP_SECRET;
const USER_ID = process.env.DINGTALK_USER_ID;
const AGENT_ID = process.env.DINGTALK_AGENT_ID || '';

if (!APP_KEY || !APP_SECRET) { console.error('ERROR: DINGTALK_APP_KEY/SECRET required'); process.exit(1); }

// --- HTTP helpers ---
function httpGet(url) {
  return new Promise((resolve, reject) => {
    https.get(url, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch { reject(new Error('Invalid JSON')); } });
    }).on('error', reject);
  });
}

function httpPost(url, body) {
  return new Promise((resolve, reject) => {
    const post = JSON.stringify(body);
    const u = new URL(url);
    const req = https.request({
      hostname: u.hostname, path: u.pathname + u.search, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(post) },
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch { reject(new Error('Invalid JSON')); } });
    });
    req.on('error', reject);
    req.write(post);
    req.end();
  });
}

// Upload file to DingTalk media server (multipart/form-data)
function httpUpload(url, filePath) {
  return new Promise((resolve, reject) => {
    const fileData = fs.readFileSync(filePath);
    const fileName = path.basename(filePath);
    const boundary = '----FormBoundary' + Math.random().toString(36).slice(2);

    // Build multipart body
    const parts = [];
    // media field (file)
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="media"; filename="${fileName}"\r\n` +
      `Content-Type: application/octet-stream\r\n\r\n`
    ));
    parts.push(fileData);
    parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
    const body = Buffer.concat(parts);

    const u = new URL(url);
    const req = https.request({
      hostname: u.hostname, path: u.pathname + u.search, method: 'POST',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': body.length,
      },
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        try { resolve(JSON.parse(d)); }
        catch { reject(new Error(`Upload response parse error: ${d.substring(0, 200)}`)); }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// --- API ---
async function getAccessToken() {
  const r = await httpGet(`https://oapi.dingtalk.com/gettoken?appkey=${APP_KEY}&appsecret=${APP_SECRET}`);
  if (r.errcode !== 0) throw new Error(`Token failed: ${r.errmsg}`);
  return r.access_token;
}

async function uploadFile(token, filePath) {
  const url = `https://oapi.dingtalk.com/media/upload?access_token=${token}&type=file`;
  const r = await httpUpload(url, filePath);
  if (r.errcode !== 0) throw new Error(`Upload failed: [${r.errcode}] ${r.errmsg}`);
  return r.media_id;
}

async function sendMessage(token, msgBody) {
  const url = `https://oapi.dingtalk.com/topapi/message/corpconversation/asyncsend_v2?access_token=${token}`;
  const body = { agent_id: AGENT_ID, userid_list: USER_ID, msg: msgBody };
  const r = await httpPost(url, body);
  if (r.errcode !== 0) throw new Error(`Send failed: [${r.errcode}] ${r.errmsg}`);
  return r;
}

// --- Parse args ---
const args = process.argv.slice(2);

// Guard: --help / -h must NEVER be sent as a message
if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
  console.log('Usage: node scripts/send-dingtalk.js "text" [--files "path1" "path2" ...]');
  console.log('       node scripts/send-dingtalk.js --input-file "summary.txt" [--files "path1" ...]');
  console.log('       node scripts/send-dingtalk.js --files-only "path1" "path2" ...');
  process.exit(0);
}

const filesOnlyIdx = args.indexOf('--files-only');
const filesIdx = args.indexOf('--files');
const fileInputIdx = args.indexOf('--input-file');
const actionCardIdx = args.indexOf('--action-card');
const cardTitleIdx = args.indexOf('--card-title');

let textMsg = '';
let filePaths = [];
let useActionCard = actionCardIdx >= 0;
let cardTitle = 'Timetable Update';
let cardBtnTitle = '查看详情';
let cardBtnUrl = 'https://www.safetransline.com/#/tracking';
if (cardTitleIdx >= 0) cardTitle = args[cardTitleIdx + 1] || cardTitle;
const cardBtnTitleIdx = args.indexOf('--card-btn-title');
const cardBtnUrlIdx = args.indexOf('--card-btn-url');
if (cardBtnTitleIdx >= 0) cardBtnTitle = args[cardBtnTitleIdx + 1] || cardBtnTitle;
if (cardBtnUrlIdx >= 0) cardBtnUrl = args[cardBtnUrlIdx + 1] || cardBtnUrl;

if (fileInputIdx >= 0) {
  // Read message from file (handles newlines reliably)
  const inputFile = args[fileInputIdx + 1];
  if (inputFile && fs.existsSync(inputFile)) {
    textMsg = fs.readFileSync(inputFile, 'utf-8').trim();
  } else {
    console.error('ERROR: --input-file specified but file not found');
    process.exit(1);
  }
} else if (filesOnlyIdx >= 0) {
  // Only send files, no text
  filePaths = args.slice(filesOnlyIdx + 1);
} else if (filesIdx >= 0) {
  // Text + files
  textMsg = args[0] || '';
  filePaths = args.slice(filesIdx + 1);
} else {
  // Text only (legacy: command line arg, may break with newlines)
  textMsg = args[0] || '';
}

if (!textMsg && filePaths.length === 0) {
  console.error('Usage: node scripts/send-dingtalk.js "text" [--files "path1" "path2" ...]');
  console.error('       node scripts/send-dingtalk.js --input-file "summary.txt" [--files "path1" ...]');
  console.error('       node scripts/send-dingtalk.js --files-only "path1" "path2" ...');
  process.exit(1);
}

// --- Main ---
async function main() {
  const token = await getAccessToken();
  console.log('✅ Token obtained');

  // Send text message
  if (textMsg) {
    if (useActionCard) {
      // DingTalk Action Card format — markdown body in card
      const msgBody = {
        msgtype: 'action_card',
        action_card: {
          title: cardTitle,
          markdown: textMsg,
          single_title: cardBtnTitle,
          single_url: cardBtnUrl,
        }
      };
      await sendMessage(token, msgBody);
      console.log('✅ Action Card sent');
    } else {
      await sendMessage(token, { msgtype: 'text', text: { content: textMsg } });
      console.log('✅ Text sent');
    }
  }

  // Upload and send each file
  for (const fp of filePaths) {
    if (!fs.existsSync(fp)) {
      console.error('⚠ File not found:', fp);
      continue;
    }
    const stat = fs.statSync(fp);
    const sizeMB = (stat.size / 1024 / 1024).toFixed(1);
    console.log(`📤 Uploading: ${path.basename(fp)} (${sizeMB}MB)...`);
    try {
      const mediaId = await uploadFile(token, fp);
      await sendMessage(token, { msgtype: 'file', file: { media_id: mediaId } });
      console.log(`✅ File sent: ${path.basename(fp)}`);
    } catch (e) {
      console.error(`❌ Failed to send ${path.basename(fp)}: ${e.message}`);
    }
  }

  console.log('✅ Done');
}

main().catch(err => { console.error('❌', err.message); process.exit(1); });
