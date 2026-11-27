// PDF -> draft PO fields. Order: text layer -> (if unreadable) OCR -> (if that fails) manual entry.
const { extractTextLayer, ocrPdf } = require('../lib/pdfText');
const { assessReadability, parsePo } = require('../lib/parsePo');
const log = require('../logger');

const EMPTY = { po_number: null, po_date: null, vendor_name: null, total_paise: null, line_items: [], warnings: [] };

async function extractPo(buffer, cfg) {
  // 1. Text layer (digital PDFs)
  let textResult = { text: '' };
  try {
    textResult = await extractTextLayer(buffer);
  } catch (err) {
    log.warn('text layer extraction failed', { message: err.message });
  }
  const textCheck = assessReadability(textResult.text);
  log.info('text layer assessed', textCheck);
  if (textCheck.readable) {
    const parsed = parsePo(textResult.text);
    return {
      method: 'text_layer',
      parsed,
      message: 'Read from the PDF\'s text layer. Review the fields against the original PDF before submitting.'
        + (parsed.warnings.length ? ' ' + parsed.warnings.join(' ') : ''),
    };
  }

  // 2. Optional OCR for scans / garbled text layers. Any failure falls back to manual entry.
  const why = textCheck.reason;
  if (cfg.ocrEnabled) {
    const t0 = Date.now();
    try {
      const ocrText = await ocrPdf(buffer, { timeoutMs: cfg.ocrTimeoutMs, log: (m) => log.info(m) });
      const ocrCheck = assessReadability(ocrText);
      log.info('OCR text assessed', { ...ocrCheck, ms: Date.now() - t0 });
      if (ocrCheck.readable) {
        const parsed = parsePo(ocrText);
        return {
          method: 'ocr',
          parsed,
          message: `The PDF's text layer could not be used (${why}), so the page image was read with OCR. `
            + 'OCR can misread characters (8 vs B, 0 vs O, dropped digits): check every number against the original PDF.'
            + (parsed.warnings.length ? ' ' + parsed.warnings.join(' ') : ''),
        };
      }
    } catch (err) {
      log.warn('OCR failed, falling back to manual entry', { message: err.message, ms: Date.now() - t0 });
    }
  }

  // 3. Manual entry: never fill the form with garbage.
  return {
    method: 'manual',
    parsed: EMPTY,
    message: `This PDF can't be read automatically (${why}). Please enter the details by hand from the original PDF.`,
  };
}

module.exports = { extractPo };
