// Text extraction from PDFs: text layer first (pdf-parse), OCR as an optional fallback.
const zlib = require('zlib');
const pdfParse = require('pdf-parse/lib/pdf-parse.js'); // direct path avoids pdf-parse's debug-mode test file read

// Rebuild lines from positioned text items so table columns stay separated by spaces.
// Default pdf-parse output glues cells together ("MC-001Body Wash 200ml500₹120.00").
function renderPage(pageData) {
  return pageData.getTextContent({ normalizeWhitespace: true }).then((content) => {
    const rows = [];
    for (const item of content.items) {
      if (!item.str) continue;
      const x = item.transform[4];
      const y = item.transform[5];
      let row = rows.find((r) => Math.abs(r.y - y) < 2.5);
      if (!row) { row = { y, items: [] }; rows.push(row); }
      row.items.push({ x, w: item.width || 0, s: item.str });
    }
    rows.sort((a, b) => b.y - a.y);
    return rows.map((r) => {
      r.items.sort((a, b) => a.x - b.x);
      let line = '';
      let end = null;
      for (const it of r.items) {
        if (end !== null && it.x - end > 1.5 && !line.endsWith(' ') && !it.s.startsWith(' ')) line += ' ';
        line += it.s;
        end = it.x + it.w;
      }
      return line.replace(/\s+/g, ' ').trim();
    }).join('\n');
  });
}

async function extractTextLayer(buffer) {
  const data = await pdfParse(buffer, { pagerender: renderPage });
  return { text: data.text || '', pages: data.numpages || 0 };
}

function ascii85Decode(buf) {
  const str = buf.toString('latin1').replace(/\s+/g, '');
  const body = str.startsWith('<~') ? str.slice(2) : str;
  const stop = body.indexOf('~>');
  const data = stop >= 0 ? body.slice(0, stop) : body;
  const out = [];
  let group = [];
  const flush = (g, keep) => {
    let n = 0;
    for (const v of g) n = n * 85 + v;
    const bytes = [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
    out.push(...bytes.slice(0, keep));
  };
  for (const ch of data) {
    if (ch === 'z' && group.length === 0) { out.push(0, 0, 0, 0); continue; }
    group.push(ch.charCodeAt(0) - 33);
    if (group.length === 5) { flush(group, 4); group = []; }
  }
  if (group.length) {
    const k = group.length;
    while (group.length < 5) group.push(84);
    flush(group, k - 1);
  }
  return Buffer.from(out);
}

// Find embedded JPEG page images. Scanned POs are usually one image per page;
// OCRing that image directly avoids rasterising the PDF (canvas/poppler, lots of RAM
// on a 512 MB host). Handles filter chains like [/ASCII85Decode /DCTDecode] (sample 4).
function findEmbeddedJpegs(buffer) {
  const s = buffer.toString('latin1');
  const out = [];
  const re = /\d+\s+\d+\s+obj\s*<<([\s\S]*?)>>\s*stream\r?\n/g;
  let m;
  while ((m = re.exec(s))) {
    const dict = m[1];
    if (!/\/Subtype\s*\/Image/.test(dict)) continue;
    const filterSpec = (dict.match(/\/Filter\s*(\[[^\]]*\]|\/\w+)/) || [null, ''])[1];
    const filters = filterSpec.match(/\/\w+/g) || [];
    if (filters[filters.length - 1] !== '/DCTDecode') continue;
    const start = m.index + m[0].length;
    const lenMatch = dict.match(/\/Length\s+(\d+)(?!\s+\d+\s+R)/);
    const end = lenMatch ? start + Number(lenMatch[1]) : s.indexOf('endstream', start);
    let data = buffer.subarray(start, end);
    try {
      for (const f of filters.slice(0, -1)) {
        if (f === '/ASCII85Decode' || f === '/A85') data = ascii85Decode(data);
        else if (f === '/FlateDecode' || f === '/Fl') data = zlib.inflateSync(data);
        else throw new Error('unsupported filter ' + f);
      }
    } catch (e) {
      continue;
    }
    if (data[0] === 0xff && data[1] === 0xd8) out.push(data); // JPEG magic bytes
  }
  return out;
}

let ocrBusy = false;
// OCR the page image. Returns text or throws. Hard timeout so a stuck worker can't hang the request.
async function ocrPdf(buffer, { timeoutMs = 60000, log = () => {} } = {}) {
  const images = findEmbeddedJpegs(buffer);
  if (images.length !== 1) throw new Error(`OCR needs exactly one page image, found ${images.length}`);
  if (ocrBusy) throw new Error('OCR already running; try again shortly');
  ocrBusy = true; // one OCR at a time keeps memory bounded on the free tier
  const { createWorker } = require('tesseract.js'); // lazy-load: only costs memory when OCR is used
  let worker;
  let timer;
  try {
    const work = (async () => {
      worker = await createWorker('eng', 1, { cachePath: require('os').tmpdir() });
      // PSM 4 = 'single column of text of variable sizes': keeps table rows intact on sample 4,
      // where the default mode dropped quantities. preserve_interword_spaces keeps column gaps.
      await worker.setParameters({ tessedit_pageseg_mode: '4', preserve_interword_spaces: '1' });
      const { data } = await worker.recognize(images[0]);
      return data.text || '';
    })();
    const timeout = new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error(`OCR timed out after ${timeoutMs} ms`)), timeoutMs);
    });
    const text = await Promise.race([work, timeout]);
    log(`OCR finished, ${text.length} chars`);
    return text;
  } finally {
    clearTimeout(timer);
    ocrBusy = false;
    if (worker) worker.terminate().catch(() => {});
  }
}

module.exports = { extractTextLayer, findEmbeddedJpegs, ocrPdf, ascii85Decode };
