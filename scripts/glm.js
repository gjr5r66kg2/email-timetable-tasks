/**
 * GLM (Zhipu open platform) API helper.
 * Env: GLM_API_KEY, GLM_BASE (default https://open.bigmodel.cn/api/paas/v4),
 *      GLM_MODEL (default glm-4-flash, free), GLM_VISION_MODEL (default glm-4v-flash, free)
 */
const https = require('https');

const GLM_API_KEY = process.env.GLM_API_KEY;
if (!GLM_API_KEY) {
  console.error('ERROR: GLM_API_KEY required');
  process.exit(1);
}
const GLM_BASE = (process.env.GLM_BASE || 'https://open.bigmodel.cn/api/paas/v4').replace(/\/$/, '');
const GLM_MODEL = process.env.GLM_MODEL || 'glm-4-flash';
const GLM_VISION_MODEL = process.env.GLM_VISION_MODEL || 'glm-4v-flash';

function post(path, body) {
  const data = JSON.stringify(body);
  const u = new URL(GLM_BASE + path);
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: u.hostname, path: u.pathname + u.search, method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + GLM_API_KEY,
        'Content-Length': Buffer.byteLength(data),
      },
      timeout: 180000,
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        try {
          const r = JSON.parse(d);
          if (r.error) return reject(new Error(`GLM API error: ${r.error.code || ''} ${r.error.message || d.substring(0, 300)}`));
          resolve(r);
        } catch { reject(new Error('GLM response parse error: ' + d.substring(0, 300))); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('GLM request timeout')); });
    req.write(data);
    req.end();
  });
}

async function chat(prompt, { model, system, maxTokens = 4000 } = {}) {
  const messages = [];
  if (system) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content: prompt });
  const r = await post('/chat/completions', { model: model || GLM_MODEL, messages, max_tokens: maxTokens, temperature: 0.2 });
  const c = r.choices && r.choices[0] && r.choices[0].message;
  return (c && c.content || '').trim();
}

// content: array of parts [{type:'text',...},{type:'image_url',image_url:{url:'data:image/png;base64,...'}}]
async function chatParts(parts, { model } = {}) {
  const r = await post('/chat/completions', {
    model: model || GLM_VISION_MODEL,
    messages: [{ role: 'user', content: parts }],
    max_tokens: 4000,
    temperature: 0.1,
  });
  const c = r.choices && r.choices[0] && r.choices[0].message;
  return (c && c.content || '').trim();
}

module.exports = { chat, chatParts, GLM_MODEL, GLM_VISION_MODEL };
