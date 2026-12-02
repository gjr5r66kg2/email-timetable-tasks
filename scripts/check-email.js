/**
 * Email checker v7 — complete rewrite
 * - Two-pass: enumerate UIDs first, then batch-fetch bodies (avoids fetchOne UID bug)
 * - Proper body extraction (text/plain → text/html → source fallback)
 * - Attachment + inline image download with local paths
 * - Filters: nexus*, dzg_mail*, TDR自动导入失败
 * - Modes: morning (17h window) / afternoon (7h window)
 *
 * Usage: node scripts/check-email.js [--mode morning|afternoon]
 */
const { ImapFlow } = require('imapflow');
const fs = require('fs');
const path = require('path');
const os = require('os');

// --- Args ---
function getArg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

let SINCE_MINUTES;
const mode = getArg('mode', '');
if (getArg('since', '')) {
  SINCE_MINUTES = parseInt(getArg('since'), 10);
} else if (mode === 'morning') {
  SINCE_MINUTES = 17 * 60;
} else if (mode === 'afternoon') {
  SINCE_MINUTES = 7 * 60;
} else {
  const hour = new Date().getHours();
  SINCE_MINUTES = hour < 14 ? 17 * 60 : 7 * 60;
}

const WORKSPACE = path.join(os.homedir(), '.openclaw-autoclaw', 'workspace');
const ATTACH_DIR = path.join(WORKSPACE, 'email-attachments');

const IGNORE_FROM = [/^nexus/i, /^dzg_mail/i];
const IGNORE_SUBJECT = [/TDR自动导入失败/i];

// --- Load secrets ---
const sp = path.join(os.homedir(), '.openclaw-autoclaw', 'secrets', 'email-auth.env');
if (fs.existsSync(sp)) {
  for (const l of fs.readFileSync(sp, 'utf-8').split('\n')) {
    const m = l.match(/^([A-Z_0-9]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
  }
}

// --- Helpers ---
function slugify(s) { return (s || 'email').replace(/[^a-zA-Z0-9\u4e00-\u9fff_\-. ]/g, '').replace(/\s+/g, '_').substring(0, 60); }

function htmlToText(h) {
  return h.replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<\/div>/gi, '\n')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#\d+;/g, (m, code) => String.fromCharCode(parseInt(m.slice(2, -1)))).replace(/\s+/g, ' ').trim();
}

function decodeQP(s) { return s.replace(/=\r?\n/g, '').replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))); }

function getAccounts() {
  const accts = [];
  for (let i = 1; i <= 10; i++) {
    const s = i === 1 ? '' : `_${i}`;
    const u = process.env['EMAIL_USER' + s], p = process.env['EMAIL_PASS' + s];
    if (!u || !p) break;
    accts.push({ user: u, pass: p, host: process.env['IMAP_HOST' + s] || 'imap.qiye.163.com', port: parseInt(process.env['IMAP_PORT' + s] || '993'), label: u });
  }
  return accts;
}

function shouldFilter(fromAddr, subject) {
  if (IGNORE_FROM.some(p => p.test(fromAddr))) return true;
  if (IGNORE_SUBJECT.some(p => p.test(subject))) return true;
  return false;
}

// --- Body structure analysis ---
// ImapFlow puts full MIME type in `type` field (e.g. "text/plain"), `subtype` may be "undefined"
function getMimeType(part) {
  const t = (part.type || '').toLowerCase();
  // If type already contains slash (e.g. "text/plain"), use it directly
  if (t.includes('/')) return t;
  // Otherwise try subtype, skip "undefined" strings
  const st = (part.subtype || '').toLowerCase();
  if (st && st !== 'undefined' && st !== 'nil') return t + '/' + st;
  return t;
}

function getCharset(part) {
  const ct = part.contentType || '';
  const m = ct.match(/charset="?([^";\r\n]+)"?/i);
  if (m) return m[1];
  const p = part.parameters || {};
  if (p.charset) return p.charset;
  return 'utf-8';
}

function getFilename(part) {
  // Try multiple ways to get filename
  const ct = part.contentType || '';
  const disp = part.disposition || '';
  // name= parameter
  const m1 = ct.match(/name="([^"]+)"/i) || ct.match(/name=([^\s;]+)/i);
  if (m1) return decodeURIComponent(m1[1]);
  // filename= in disposition
  const m2 = disp.match(/filename="([^"]+)"/i) || disp.match(/filename=([^\s;]+)/i);
  if (m2) return decodeURIComponent(m2[1]);
  // parameters.name
  const p = part.parameters || {};
  if (p.name) return decodeURIComponent(p.name);
  // dispositionParameters.filename
  if (part.dispositionParameters?.filename) return decodeURIComponent(part.dispositionParameters.filename);
  return null;
}

function isImageType(mime) {
  return /^image\/(png|jpeg|jpg|gif|bmp|webp|svg\+xml)$/i.test(mime);
}

function analyzeStructure(struct) {
  if (!struct) return { textParts: [], htmlParts: [], attachmentParts: [] };
  const result = { textParts: [], htmlParts: [], attachmentParts: [] };

  function walk(node, depth) {
    if (!node) return;
    if (node.childNodes && node.childNodes.length) {
      for (const child of node.childNodes) walk(child, depth + 1);
      return;
    }
    const mime = getMimeType(node);
    const partNum = node.part;
    if (!partNum) return;

    const encoding = (node.encoding || '').toLowerCase();
    const charset = getCharset(node);
    const filename = getFilename(node);
    const dispType = (typeof node.disposition === 'string' ? node.disposition : node.disposition?.type || '').toLowerCase();
    
    // An attachment is: has a filename that isn't a text body part, OR has explicit attachment disposition
    // Skip inline decoration images (company logos, signatures, headers) — only keep real attachments
    const hasFilename = !!filename;
    const isExplicitAttachment = dispType === 'attachment';
    const isImage = /^image\//i.test(mime);
    const cid = node.contentId || ''; // CID for inline images

    if (mime === 'text/plain' && !hasFilename) {
      result.textParts.push({ partNum, encoding, charset, size: node.size });
    } else if (mime === 'text/html' && !hasFilename) {
      result.htmlParts.push({ partNum, encoding, charset, size: node.size });
    } else if (hasFilename || (isImage && cid)) {
      // Keep all attachments including inline CID images (needed for timetable OCR)
      const safeName = filename || cid.replace(/[<>@]/g, '_') + (isImage ? (mime.includes('png') ? '.png' : '.jpg') : '');
      result.attachmentParts.push({ partNum, mimeType: mime, encoding, charset, filename: safeName, size: node.size });
    }
  }
  walk(struct, 0);
  return result;
}

// --- Decode raw content ---
function decodeRaw(buf, encoding, charset) {
  if (!buf) return '';
  // Ensure we have a Buffer
  if (typeof buf === 'string') buf = Buffer.from(buf, 'utf-8');
  if (!Buffer.isBuffer(buf)) return '';

  try {
    // Step 1: decode transfer encoding (base64 / quoted-printable) → raw content bytes
    let content;
    const enc = (encoding || '').toLowerCase();
    if (enc === 'base64') {
      // buf contains ASCII base64 characters; decode them to get the actual content bytes
      content = Buffer.from(buf.toString('ascii').replace(/[\r\n\s]/g, ''), 'base64');
    } else {
      // For 7bit/8bit/quoted-printable, buf IS the raw content bytes
      content = buf;
    }

    // Step 2: decode charset
    const cs = (charset || 'utf-8').toLowerCase().replace(/^iso-/, 'windows-');
    // Normalize common charset aliases
    const csNormalized = cs === 'gb2312' || cs === 'gbk' ? 'gbk' : cs;
    try {
      const text = content.toString(csNormalized);
      // For quoted-printable, decode QP escape sequences
      if (enc === 'quoted-printable') return decodeQP(text);
      return text;
    } catch {
      // Unknown charset, try utf-8 then gbk
      try { return content.toString('utf-8'); } catch { /* ignore */ }
      try { return content.toString('gbk'); } catch { /* ignore */ }
      return content.toString('utf-8'); // let Node handle replacement chars
    }
  } catch {
    return '';
  }
}

// --- Fetch body part using client.fetch() (uses UID FETCH, unlike fetchOne) ---
// Note: ImapFlow returns bodyParts as a Map, not a plain Object!
async function fetchBodyPart(client, uid, partNum) {
  try {
    for await (const msg of client.fetch({ uid }, { bodyParts: [partNum] })) {
      const bp = msg.bodyParts;
      let val;
      if (bp instanceof Map) { val = bp.get(partNum); } else { val = bp?.[partNum]; }
      if (!val) return { raw: null };
      // ImapFlow returns Buffer for body parts — keep it as Buffer to avoid binary string roundtrip corruption
      const buf = Buffer.isBuffer(val) ? val : Buffer.from(String(val), 'utf-8');
      return { raw: buf };
    }
  } catch (e) {
    process.stderr.write(`⚠ fetch part ${partNum} uid=${uid}: ${e.message}\n`);
  }
  return { raw: null };
}

// --- Fetch and save attachment ---
async function fetchAttachment(client, uid, partInfo, saveDir) {
  try {
    for await (const msg of client.fetch({ uid }, { bodyParts: [partInfo.partNum] })) {
      const bp = msg.bodyParts;
      let raw;
      if (bp instanceof Map) {
        raw = bp.get(partInfo.partNum);
      } else {
        raw = bp?.[partInfo.partNum];
      }
      if (!raw) return null;

      let buf;
      // ImapFlow bodyParts returns base64-encoded strings even as Buffer
      // Always decode base64 for binary attachments
      if (partInfo.encoding === 'base64') {
        const str = Buffer.isBuffer(raw) ? raw.toString('utf-8') : String(raw);
        buf = Buffer.from(str.replace(/[\r\n\s]/g, ''), 'base64');
      } else if (Buffer.isBuffer(raw)) {
        buf = raw;
      } else {
        buf = Buffer.from(String(raw), 'binary');
      }

      fs.mkdirSync(saveDir, { recursive: true });
      // Sanitize filename
      const safeName = partInfo.filename.replace(/[<>:"/\\|?*]/g, '_');
      const fp = path.join(saveDir, safeName);
      fs.writeFileSync(fp, buf);
      return { filename: safeName, filePath: fp, size: buf.length, mimeType: partInfo.mimeType };
    }
  } catch (e) {
    process.stderr.write(`⚠ fetch attachment ${partInfo.partNum}: ${e.message}\n`);
  }
  return null;
}

// --- Main check for one account ---
async function checkAccount(account, sinceMinutes) {
  const client = new ImapFlow({
    host: account.host, port: account.port, secure: true,
    auth: { user: account.user, pass: account.pass },
    logger: false
  });
  try {
    await client.connect();
    console.log('✅', account.label);

    const lock = await client.getMailboxLock('INBOX');
    try {
      const cutoff = new Date(Date.now() - sinceMinutes * 60 * 1000);
      const mo = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
      const sinceStr = `${String(cutoff.getUTCDate()).padStart(2,'0')}-${mo[cutoff.getUTCMonth()]}-${cutoff.getUTCFullYear()}`;

      // Pass 1: Enumerate unread emails, collect UIDs of emails to process
      const candidates = []; // { uid, envelope, analysis }
      let skipTime = 0, skipFiltered = 0;

      for await (const msg of client.fetch({ since: sinceStr, seen: false }, { envelope: true, bodyStructure: true })) {
        const d = msg.envelope.date;
        if (d && d < cutoff) { skipTime++; continue; }

        const from = msg.envelope.from?.[0] || {};
        const addr = from.address || '';
        const subject = msg.envelope.subject || '(No Subject)';

        if (shouldFilter(addr, subject)) { skipFiltered++; continue; }

        const analysis = analyzeStructure(msg.bodyStructure);
        candidates.push({
          uid: msg.uid,
          envelope: msg.envelope,
          analysis,
          date: d,
          messageId: msg.envelope.messageId || '',
          inReplyTo: msg.envelope.inReplyTo || [],
          references: (msg.envelope.references || []).join(' '),
        });
        console.log('  📨', subject);
      }

      if (skipTime) console.log('  ⏰ 过滤', skipTime, '封超时邮件');
      if (skipFiltered) console.log('  🚫 过滤', skipFiltered, '封(规则: nexus/dzg_mail/TDR自动导入失败)');

      // Pass 2: Fetch body + attachments for each candidate
      const messages = [];
      for (const cand of candidates) {
        const from = cand.envelope.from?.[0] || {};
        const subject = cand.envelope.subject || '(No Subject)';

        // Fetch body text
        let bodyText = '';
        let bodyHtml = ''; // preserve raw HTML for timetable emails
        const subjectLower = subject.toLowerCase();
        const isTimetable = subjectLower.includes('timetable');

        // Try text/plain
        for (const tp of cand.analysis.textParts) {
          const { raw } = await fetchBodyPart(client, cand.uid, tp.partNum);
          if (raw) {
            bodyText = decodeRaw(raw, tp.encoding, tp.charset).trim();
            if (bodyText) break;
          }
        }
        // Always also fetch text/html (needed for timetable table parsing)
        for (const hp of cand.analysis.htmlParts) {
          const { raw } = await fetchBodyPart(client, cand.uid, hp.partNum);
          if (raw) {
            const decoded = decodeRaw(raw, hp.encoding, hp.charset);
            bodyHtml = decoded;
            // For non-timetable emails, fall back to html-to-text if no plain text
            if (!isTimetable && !bodyText) {
              bodyText = htmlToText(decoded);
            }
            break;
          }
        }
        // Last resort: fetch full source and extract text
        if (!bodyText) {
          try {
            for await (const msg of client.fetch({ uid: cand.uid }, { source: true })) {
              const src = (msg.source || '').toString();
              if (src) {
                // Find text/plain section
                const plainIdx = src.indexOf('Content-Type: text/plain');
                if (plainIdx >= 0) {
                  const bodyStart = src.indexOf('\r\n\r\n', plainIdx);
                  if (bodyStart >= 0) {
                    let section = src.substring(bodyStart + 4);
                    // Cut at next boundary or end
                    const boundaryMatch = src.substring(plainIdx).match(/boundary="?([^";\r\n]+)"?/i);
                    if (boundaryMatch) {
                      const boundary = boundaryMatch[1];
                      const endIdx = section.indexOf('--' + boundary);
                      if (endIdx > 0) section = section.substring(0, endIdx);
                    }
                    bodyText = section.trim().substring(0, 5000);
                    if (bodyText.includes('=?')) bodyText = bodyText.replace(/\?=\s*=\?/g, '?==?');
                  }
                }
              }
              break;
            }
          } catch (e) { /* ignore */ }
        }

        // Fetch attachments
        const attachments = [];
        if (cand.analysis.attachmentParts.length > 0) {
          const dateStr = cand.date ? cand.date.toISOString().replace(/[:.]/g, '-').substring(0, 19) : new Date().toISOString().replace(/[:.]/g, '-').substring(0, 19);
          const saveDir = path.join(ATTACH_DIR, dateStr + '_' + slugify(subject));
          for (const att of cand.analysis.attachmentParts) {
            const result = await fetchAttachment(client, cand.uid, att, saveDir);
            if (result) {
              attachments.push(result);
              console.log('  📎', result.filename, '(' + (result.size / 1024).toFixed(1) + 'KB)');
            }
          }
        }

        // Apply length limits: timetable emails need more content (tables)
        const maxBodyLen = isTimetable ? 30000 : 5000;
        // For timetable emails, decode quoted-printable encoding in body
        let cleanBody = bodyText || '';
        if (isTimetable && cleanBody) {
          cleanBody = cleanBody
            .replace(/=\r?\n/g, '')       // remove QP soft line breaks
            .replace(/=09/g, '\t')        // tab
            .replace(/=20/g, ' ')         // space
            .replace(/=3D/g, '=')         // literal =
            // Decode QP encoded bytes (e.g. =D1=C5 → Chinese chars in GB2312)
            .replace(/=([0-9A-Fa-f]{2})/g, function(_, hex) {
              return String.fromCharCode(parseInt(hex, 16));
            });
        }
        const finalBody = cleanBody.substring(0, maxBodyLen) || (bodyHtml ? htmlToText(bodyHtml).substring(0, maxBodyLen) : '(No readable content)');
        const finalHtml = bodyHtml ? bodyHtml.substring(0, 50000) : '';

        messages.push({
          account: account.label,
          from: from.name ? from.name + ' <' + (from.address || '') + '>' : (from.address || ''),
          subject,
          date: cand.date ? cand.date.toISOString() : '',
          body: bodyText ? bodyText.substring(0, maxBodyLen) : finalBody,
          bodyHtml: finalHtml,
          isTimetable,
          attachments,
          messageId: cand.messageId || '',
          inReplyTo: cand.inReplyTo || [],
          references: cand.references || '',
        });
      }

      return messages;
    } finally { lock.release(); }
  } catch (e) {
    process.stderr.write('❌ ' + account.label + ': ' + e.message + '\n');
    return [];
  } finally { await client.logout(); }
}

// --- Main ---
async function main() {
  const accounts = getAccounts();
  if (!accounts.length) { console.error('ERROR: No email accounts configured in secrets/email-auth.env'); process.exit(1); }

  const hours = (SINCE_MINUTES / 60).toFixed(1);
  const cutoff = new Date(Date.now() - SINCE_MINUTES * 60 * 1000).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  console.log('📧', accounts.length, 'account(s) | since:', hours, 'h ago (' + cutoff + ')');
  console.log('⏰ Mode:', mode || 'auto', '| Unread + within', hours, 'hours');
  console.log('🚫 Filters: nexus* / dzg_mail* / TDR自动导入失败\n');

  const all = [];
  for (const a of accounts) {
    const msgs = await checkAccount(a, SINCE_MINUTES);
    all.push(...msgs);
  }

  // Human-readable output
  if (!all.length) {
    console.log('\n📭 没有新邮件');
  } else {
    console.log('\n📬 共 ' + all.length + ' 封新邮件:\n' + '='.repeat(70));
    for (const msg of all) {
      console.log('\n📧 [' + msg.account + ']');
      console.log('   From:', msg.from);
      console.log('   Subject:', msg.subject);
      console.log('   Date:', msg.date);
      if (msg.messageId) console.log('   Message-ID:', msg.messageId);
      if (msg.inReplyTo?.length) console.log('   In-Reply-To:', Array.isArray(msg.inReplyTo) ? msg.inReplyTo.join(', ') : msg.inReplyTo);
      if (msg.references) console.log('   References:', msg.references);
      console.log('   Body:\n' + msg.body);
      if (msg.attachments.length) {
        console.log('\n   📎 附件 (' + msg.attachments.length + '):');
        msg.attachments.forEach(a => console.log('      -', a.filename, '→', a.filePath));
      }
      console.log('-'.repeat(70));
    }
  }

  // JSON output for agent parsing
  const output = {
    total: all.length,
    mode: mode || 'auto',
    sinceHours: hours,
    emails: all.map(msg => ({
      account: msg.account,
      from: msg.from,
      subject: msg.subject,
      date: msg.date,
      body: msg.body,
      bodyHtml: msg.bodyHtml || '',
      isTimetable: msg.isTimetable || false,
      hasAttachments: msg.attachments.length > 0,
      attachments: msg.attachments.map(a => ({
        filename: a.filename,
        filePath: a.filePath,
        size: a.size,
        mimeType: a.mimeType,
      })),
      messageId: msg.messageId || '',
      inReplyTo: msg.inReplyTo || [],
      references: msg.references || '',
    })),
  };

  console.log('\n__JSON_OUTPUT_START__');
  console.log(JSON.stringify(output, null, 2));
  console.log('__JSON_OUTPUT_END__');

  // Also write JSON result to file for downstream tasks (e.g. timetable analysis)
  const resultPath = path.join(WORKSPACE, 'tmp-email-result.json');
  fs.writeFileSync(resultPath, JSON.stringify(output, null, 2), 'utf-8');
  console.log('\n📄 JSON result saved to:', resultPath);

  // Extract timetable emails' HTML to a separate file for timetable analysis
  const timetableEmails = all.filter(msg => msg.isTimetable);
  if (timetableEmails.length > 0) {
    const ttPath = path.join(WORKSPACE, 'tmp-timetable-data.json');
    const ttData = timetableEmails.map(msg => ({
      subject: msg.subject,
      from: msg.from,
      date: msg.date,
      bodyHtml: msg.bodyHtml || '',
      body: msg.body || '',
    }));
    fs.writeFileSync(ttPath, JSON.stringify(ttData, null, 2), 'utf-8');
    console.log('📄 Timetable data saved to:', ttPath, '(' + timetableEmails.length + ' emails)');
  } else {
    // Write empty array so timetable job knows no timetable emails
    const ttPath = path.join(WORKSPACE, 'tmp-timetable-data.json');
    fs.writeFileSync(ttPath, '[]', 'utf-8');
    console.log('📄 No timetable emails found.');
  }
}

main().catch(e => { process.stderr.write('FATAL: ' + e.message + '\n' + e.stack + '\n'); process.exit(1); });
