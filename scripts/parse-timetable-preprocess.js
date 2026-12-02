const fs = require('fs');
const path = require('path');
const os = require('os');
const iconv = require('iconv-lite');

// Portable: derive workspace from home directory (works on any machine/user)
const WS = path.join(os.homedir(), '.openclaw-autoclaw', 'workspace');
const inputFile = path.join(WS, 'tmp-timetable-data.json');
const outputFile = path.join(WS, 'tmp-timetable-parsed.json');

const data = JSON.parse(fs.readFileSync(inputFile, 'utf8'));

function decodeBody(str) {
  try {
    str = str.replace(/=\r?\n/g, '');
    str = str.replace(/=([0-9A-Fa-f]{2})/g, (m, hex) => String.fromCharCode(parseInt(hex, 16)));
    const buf = Buffer.from(str, 'binary');
    return iconv.decode(buf, 'gbk');
  } catch (e) {
    return str;
  }
}

const PORT_DISPLAY = {
  'SHANGHAI': '上海 CNSHA', 'TAICANG': '太仓 CNTAG', 'NINGBO': '宁波 CNNGB',
  'NANSHA': '南沙 CNNSA', 'QINGDAO': '青岛 CNTAO', 'SHEKOU': '蛇口 CNSHK',
  'KALININGARD': '加里宁格勒 RUKGD', 'ST PETERSBURG': '圣彼得堡 RUFCT',
  'DJIBOUTI': '吉布提 DJJIB', 'JEDDAH': '吉达 SAJED', 'ADEN': '亚丁 YEADE',
  'SOKHNA': '索哈纳 EGSOK', 'AQABA': '亚喀巴 JOAQJ', 'PORT SUDAN': '苏丹港 SDPZU',
  'KARACHI': '卡拉奇 PKKHI',
};

const ALL_KNOWN_PORTS = Object.keys(PORT_DISPLAY);
const POL_PORTS = ['SHANGHAI', 'TAICANG', 'NINGBO', 'NANSHA', 'QINGDAO', 'SHEKOU', 'XIAMEN', 'FUZHOU'];

const FIELD_LABEL = /^(BOOKING CUTOFF|CY OPEN|CY CUTOFF|SI CUTOFF|ESI CUTOFF|VGM CUTOFF|VESSEL CUTOFF|TERMINAL|VESSEL AGENT|BKG RLS GUIDELINE|PIC-BKG REPORT|PIC-SI)/i;

function extractTimetable(email) {
  const body = decodeBody(email.body || '');
  const lines = body.split(/\r?\n/).map(l => l.trim()).filter(l => l);

  // Vessel info from subject (allow short names like ZOI, and 2-4 digit voyages)
  const subjMatch = email.subject.match(/([A-Z][A-Z0-9\s]{2,})\s+(\d{2,4}[WS])/i);
  const vesselName = subjMatch ? subjMatch[1].trim().toUpperCase() : '';
  const voyage = subjMatch ? subjMatch[2] : '';

  // Chinese vessel name
  let vesselCN = '';
  for (let i = 0; i < Math.min(lines.length, 100); i++) {
    if (lines[i] === vesselName) {
      for (let j = i + 1; j <= i + 3 && j < lines.length; j++) {
        const m = lines[j].match(/^([\u4e00-\u9fff]{2,})$/);
        if (m) { vesselCN = m[1]; break; }
      }
      if (vesselCN) break;
    }
  }

  // === STEP 1: Extract route ETA/ETD from overview table ===
  // Find the LAST vessel data row
  const dateRegex = /^(\d{1,2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec))$/;
  const tsLabel = /^\(T\/S via/i;
  let vesselRows = [];

  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === vesselName) {
      let j = i + 1;
      while (j < lines.length && lines[j] !== voyage) j++;
      if (j < lines.length && lines[j] === voyage) {
        vesselRows.push(j + 1);
      }
    }
  }

  // Get dates from LAST vessel row
  let routeDates = [];
  if (vesselRows.length > 0) {
    const start = vesselRows[vesselRows.length - 1];
    for (let i = start; i < Math.min(start + 20, lines.length); i++) {
      if (dateRegex.test(lines[i]) || tsLabel.test(lines[i])) {
        routeDates.push(lines[i]);
      } else if (routeDates.length > 0) {
        break;
      }
    }
  }

  // === STEP 2: Parse port blocks ===
  // Split into groups: each group separated by MED SERVICE TIMETABLE header or Sincerely
  const groups = [[]];
  let currentPort = null;

  function pushPort() {
    if (currentPort) {
      groups[groups.length - 1].push(currentPort);
      currentPort = null;
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Group separator (MED/SLG SERVICE TIMETABLE or Sincerely — NOT Vessel Name)
    if (/^(?:MED|SLG)\s+SERVICE TIMETABLE$/i.test(line) || /^Sincerely/i.test(line)) {
      pushPort();
      if (/^(?:MED|SLG)\s+SERVICE TIMETABLE$/i.test(line)) groups.push([]);
      continue;
    }

    // Port name (match standalone or inline with code like "Ningbo (CNNGB)")
    let matchedPort = null;
    for (const p of ALL_KNOWN_PORTS) {
      if (line === p) { matchedPort = p; break; }
      // Inline format: "Ningbo (CNNGB)"
      const inlineRe = new RegExp('^' + p.replace(/\s/g, '\\s') + '\\s*\\([A-Z]{5}\\)$', 'i');
      if (inlineRe.test(line)) { matchedPort = p; break; }
    }
    if (matchedPort) {
      pushPort();
      currentPort = { name: matchedPort, fields: {} };
      continue;
    }

    // Field label → value on next non-empty non-label line
    if (currentPort) {
      const fm = line.match(FIELD_LABEL);
      if (fm) {
        const fn = fm[1].toUpperCase();
        for (let j = i + 1; j < Math.min(i + 5, lines.length); j++) {
          const val = lines[j].trim();
          if (val && !FIELD_LABEL.test(val) && !ALL_KNOWN_PORTS.includes(val)) {
            currentPort.fields[fn] = val;
            break;
          }
        }
      }
    }
  }
  pushPort();

  // === STEP 3: Pick best group (most field data) ===
  let bestGroup = groups[0] || [];
  for (const g of groups) {
    const score = g.reduce((s, p) => s + Object.keys(p.fields).length, 0);
    const bestScore = bestGroup.reduce((s, p) => s + Object.keys(p.fields).length, 0);
    if (score > bestScore) bestGroup = g;
  }

  // === STEP 4: Dedup (keep last occurrence per port name) ===
  const deduped = new Map();
  for (const p of bestGroup) {
    deduped.set(p.name, p);
  }

  // === STEP 5: Assign route dates ===
  // Map remaining dates (after POL pairs) to POD ports from the table header
  // First find the table header to know POD port order
  let tableHeaderPorts = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^(?:MED|SLG)\s+SERVICE TIMETABLE$/i.test(lines[i]) || /^Vessel Name$/i.test(lines[i])) {
      for (let j = i + 1; j < Math.min(i + 20, lines.length); j++) {
        // Match port names (partial match since line may be "Kaliningard" not "KALININGARD")
        const portMatch = lines[j].match(new RegExp('^(' + ALL_KNOWN_PORTS.join('|') + ')', 'i'));
        if (portMatch) {
          // Use the canonical name from PORT_DISPLAY
          const canonical = ALL_KNOWN_PORTS.find(p => portMatch[1].toUpperCase().startsWith(p));
          if (canonical && !tableHeaderPorts.includes(canonical)) tableHeaderPorts.push(canonical);
        }
        if (/^ETA$/i.test(lines[j])) break;
      }
    }
  }

  const pols = [];
  const pods = [];
  for (const [name, p] of deduped) {
    if (POL_PORTS.includes(name)) pols.push(p);
    else pods.push(p);
  }

  // Assign ETA/ETD pairs to POL
  let dateIdx = 0;
  for (const p of pols) {
    if (dateIdx < routeDates.length && dateRegex.test(routeDates[dateIdx])) p.fields['ETA'] = routeDates[dateIdx++];
    if (dateIdx < routeDates.length && dateRegex.test(routeDates[dateIdx])) p.fields['ETD'] = routeDates[dateIdx++];
  }

  // Remaining dates go to POD ports (from header order, excluding already-assigned POL)
  const podFromHeader = tableHeaderPorts.filter(p => !POL_PORTS.includes(p));
  for (const pName of podFromHeader) {
    if (dateIdx >= routeDates.length) break;
    const val = routeDates[dateIdx++];
    // Check for transfer indicator first
    if (tsLabel.test(val)) {
      const eta = dateIdx < routeDates.length ? routeDates[dateIdx++] : null;
      const podPort = deduped.get(pName) || { name: pName, fields: {} };
      if (dateRegex.test(eta)) podPort.fields['ETA'] = eta;
      podPort.fields['TRANSFER'] = val;
      if (!pods.find(x => x.name === pName)) pods.push(podPort);
    } else if (dateRegex.test(val)) {
      const podPort = deduped.get(pName) || { name: pName, fields: {} };
      podPort.fields['ETA'] = val;
      // Check if next value is also a date → ETD
      if (dateIdx < routeDates.length && dateRegex.test(routeDates[dateIdx])) {
        podPort.fields['ETD'] = routeDates[dateIdx++];
      }
      if (!pods.find(x => x.name === pName)) pods.push(podPort);
    }
  }

  // === STEP 6: BKG guidelines ===
  let bkgGuidelines = [];
  for (let i = 0; i < lines.length; i++) {
    if (/BKG rls guideline/i.test(lines[i])) {
      for (let j = i + 1; j < Math.min(i + 30, lines.length); j++) {
        if (/DG[& ]|Exceeding|free hand|case-by-case|非CSA/i.test(lines[j])) {
          bkgGuidelines.push(lines[j]);
        }
        if (/^Sincerely/i.test(lines[j])) break;
      }
      break;
    }
  }

  const brand = (email.from || '').includes('safetrans.com.cn') ? 'SFT' : 'SLG';
  const brandCN = brand === 'SFT' ? '速非' : '';

  // === OUTPUT ===
  const images = (email.attachments || []).filter(a => /^image\//i.test(a.mimeType)).map(a => a.filePath || '');
  return {
    vesselName,
    vesselCN,
    voyage,
    brand,
    brandCN,
    pol: pols.map(p => {
      const f = p.fields;
      return {
        name: p.name,
        displayName: PORT_DISPLAY[p.name] || p.name,
        bookingCutoff: f['BOOKING CUTOFF'] || null,
        cyOpen: f['CY OPEN'] || null,
        cyCutoff: f['CY CUTOFF'] || null,
        siCutoff: f['SI CUTOFF'] || null,
        esiCutoff: f['ESI CUTOFF'] || null,
        vgmCutoff: f['VGM CUTOFF'] || null,
        vesselCutoff: f['VESSEL CUTOFF'] || null,
        eta: f['ETA'] || null,
        etd: f['ETD'] || null,
        terminal: f['TERMINAL'] || null,
        vesselAgent: f['VESSEL AGENT'] || null,
      };
    }),
    pod: pods.map(p => ({
      name: p.name,
      displayName: PORT_DISPLAY[p.name] || p.name,
      eta: p.fields['ETA'] || null,
      etd: p.fields['ETD'] || null,
      transfer: p.fields['TRANSFER'] || null,
    })),
    bkgGuidelines,
    images: images.length > 0 ? images : undefined,
    _needsOcr: pols.length === 0 && pods.length === 0 && images.length > 0 ? true : undefined,
  };
}

const rawResults = data.map(extractTimetable);

// === Deduplicate: merge same vessel+voyage, prefer entry with more data ===
const dedupedMap = new Map();
for (const r of rawResults) {
  const key = `${r.vesselName}_${r.voyage}`;
  if (!key || r.vesselName === '') continue;
  const existing = dedupedMap.get(key);
  if (!existing) {
    dedupedMap.set(key, r);
  } else {
    // Prefer entry with more POL data
    const newScore = r.pol.length + r.pod.length + r.bkgGuidelines.length;
    const oldScore = existing.pol.length + existing.pod.length + existing.bkgGuidelines.length;
    if (newScore > oldScore) {
      // Keep images from both
      if (existing.images) r.images = [...new Set([...(r.images||[]), ...existing.images])];
      dedupedMap.set(key, r);
    } else {
      // Merge images into existing
      if (r.images) existing.images = [...new Set([...(existing.images||[]), ...r.images])];
    }
  }
}

const results = Array.from(dedupedMap.values());
const output = { parsedAt: new Date().toISOString(), sourceEmails: data.length, vessels: results };
fs.writeFileSync(outputFile, JSON.stringify(output, null, 2), 'utf8');
console.log(JSON.stringify(results, null, 2));
