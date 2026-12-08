import { isolateDocumentWorker, killDocumentWorker } from './document-worker';
import { spawn } from 'child_process';
import { createHash } from 'crypto';
import path from 'path';
import { AppError } from '../../middleware/errorHandler';
import type { RawRow } from './chunk.service';
import { env } from '../../config/env';
import { enrichDocumentWithVision } from './document-vision.service';
import type { VisualReviewPage, VisualScan } from './document-vision.service';
import { parseLogicalSections } from './document-semantic-chunk.service';

// The document boundary is isolated from the existing Excel parser and version
// planner. No remote conversion services are used; the child process reads only
// the uploaded bytes through stdin and outputs structured JSON through stdout.
export const DOCUMENT_EXTENSIONS = new Set(['.pdf', '.docx', '.ppt', '.pptx', '.txt', '.html', '.htm', '.srt', '.vtt']);

// Build the supported dataset extension value.
export const supportedDatasetExtension = (filename: string): string | null => {
  const ext = path.extname(filename).toLowerCase();
  return ext === '.xlsx' || DOCUMENT_EXTENSIONS.has(ext) ? ext : null;
};

type Unit = { locator: string; text: string };
export type ExtractionResult = { units: Unit[]; warnings: string[]; visualReviewPages?: VisualReviewPage[]; visualScan?: VisualScan };
export type DocumentQualityReport = {sourceUnits:number;sourceCharacters:number;qaRecords:number;proseRecords:number;qaChildRecords:number;outputRecords:number;warnings:number};
export type DocumentRowsResult = { rows: RawRow[]; warnings: string[]; units: number; quality: DocumentQualityReport; visualReviewPages: VisualReviewPage[]; visualScan?: VisualScan };

const PYTHON_BIN = env.DOCUMENT.PYTHON;
const EXTRACT_SCRIPT = path.resolve(__dirname, '../../../scripts/extract_document.py');
const MAX_RESULT_BYTES = 4_000_000;
const MAX_DOCUMENT_BYTES = Math.min(env.DATASET.MAX_UPLOAD_BYTES, 25 * 1024 * 1024); // 900k Unicode characters can occupy >1 MB in JSON
const EXTRACT_TIMEOUT_MS = env.DOCUMENT.TIMEOUT_MS;

// Extract the text only.
const extractTextOnly = (buffer: Buffer, extension: string): Promise<ExtractionResult> => {
  if (!DOCUMENT_EXTENSIONS.has(extension) || extension === '.srt' || extension === '.vtt') {
    throw new AppError('Unsupported document format', 400);
  }
  if (buffer.length === 0 || buffer.length > MAX_DOCUMENT_BYTES) {
    throw new AppError('Document is empty or exceeds the upload size limit', 413);
  }
  return new Promise((resolve, reject) => {
    const child = spawn(PYTHON_BIN, [EXTRACT_SCRIPT, '--extension', extension, '--allow-visual', '--max-bytes', String(MAX_DOCUMENT_BYTES),
      '--memory-mb', String(env.DOCUMENT.MEMORY_MB), '--cpu-seconds', String(env.DOCUMENT.CPU_SECONDS)], {
      shell: false, detached: isolateDocumentWorker, stdio: ['pipe', 'pipe', 'ignore'], // discard untrusted parser stderr; never log document contents
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
    let settled = false;
    let output = '';
    let outputSize = 0;
    // Resolve or reject the pending operation.
    const settle = (err?: Error, result?: ExtractionResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err); else resolve(result!);
    };
    const timer = setTimeout(() => {
      killDocumentWorker(child);
      settle(new AppError('Document extraction timed out. Please upload a smaller file.', 422));
    }, EXTRACT_TIMEOUT_MS);
    child.stdout.on('data', (chunk: Buffer) => {
      outputSize += chunk.length;
      if (outputSize > MAX_RESULT_BYTES) {
        killDocumentWorker(child);
        settle(new AppError('Document contains too much text. Please split the file.', 413));
      } else {
        output += chunk.toString('utf8');
      }
    });
    child.on('error', () => settle(new AppError('Document extractor is not available. Check Python dependencies.', 503)));
    child.on('close', (code) => {
      if (settled) return;
      let parsed: any;
      try { parsed = JSON.parse(output); } catch {
        settle(new AppError('Unable to extract this document. Please verify its format.', 422));
        return;
      }
      if (code !== 0 || parsed.error) {
        settle(new AppError(String(parsed.error ?? 'Document extraction failed').slice(0, 250), 422));
        return;
      }
      if (!Array.isArray(parsed.units) || !Array.isArray(parsed.warnings)) {
        settle(new AppError('Document extractor returned an invalid result', 422));
        return;
      }
      settle(undefined, parsed as ExtractionResult);
    });
    child.stdin.on('error', () => { /* Early child exit is surfaced through close. */ });
    child.stdin.end(buffer);
  });
};

const extractionCache = new Map<string, { expiresAt: number; result: ExtractionResult }>();
const EXTRACTION_CACHE_MS = 10 * 60_000;
const EXTRACTION_CACHE_LIMIT = 8;

// Run the document extractor.
export async function runDocumentExtractor(buffer: Buffer, extension: string, visualBatches = 1): Promise<ExtractionResult> {
  const digest = createHash('sha256').update(extension).update(buffer).digest('hex') + ':' + visualBatches;
  const found = extractionCache.get(digest);
  if (found && found.expiresAt > Date.now()) return found.result;
  if (found) extractionCache.delete(digest);
  const previous = visualBatches > 1 ? await runDocumentExtractor(buffer, extension, visualBatches - 1) : undefined;
  if (previous && (!previous.visualScan || previous.visualScan.processed >= previous.visualScan.total)) return previous;
  const textResult = previous ?? await extractTextOnly(buffer, extension);
  const enriched = await enrichDocumentWithVision(buffer, extension, textResult.units, previous?.visualScan?.processed);
  const result = { units: enriched.units,
    warnings: [...textResult.warnings.filter(warning => !warning.startsWith('Per-page visual scan:')), ...enriched.warnings],
    visualReviewPages: [...(previous?.visualReviewPages ?? []), ...enriched.visualReviewPages], visualScan: enriched.visualScan };
  for (const [key, entry] of extractionCache) if (entry.expiresAt <= Date.now()) extractionCache.delete(key);
  if (extractionCache.size >= EXTRACTION_CACHE_LIMIT) extractionCache.delete(extractionCache.keys().next().value!);
  extractionCache.set(digest, { expiresAt: Date.now() + EXTRACTION_CACHE_MS, result });
  return result;
}

// Each source section or explicit Q&A is stored as one logical planner row in
// the existing dataset versioning tables. Prose rows use a synthetic source
// label; Q&A rows keep the source question. Oversized answers split later into
// family-linked chunks, preserving citations and deterministic source IDs.
export const documentToRows = async (
  filename: string, extracted: ExtractionResult
): Promise<DocumentRowsResult> => {
  const safeName = path.basename(filename).replace(/[\r\n\x00-\x1f]/g, ' ').trim().slice(0, 180);
  if (!safeName) throw new AppError('Invalid filename', 400);
  if (!Array.isArray(extracted.units) || extracted.units.length === 0) {
    throw new AppError('No selectable text was found. Scanned files need OCR.', 422);
  }
  const rows: RawRow[] = [];
  let unitNumber = 0, qaRecords=0, proseRecords=0, qaChildRecords=0;
  const extension = path.extname(filename).toLowerCase();
  const qaOccurrences = new Map<string, number>();
  // Return the source ID.
  const sourceId = (locator: string, kind: string, identity: string, occurrence: number) =>
    'doc_' + createHash('sha256').update([safeName, locator, kind, identity, String(occurrence)].join('\0')).digest('hex').slice(0, 24);
  for (const unit of extracted.units) {
    if (typeof unit?.text !== 'string' || typeof unit.locator !== 'string') {
      throw new AppError('Invalid document extraction result', 422);
    }
    unitNumber++;
    const text = unit.text.trim();
    if (!text) continue;
    const locator = unit.locator.replace(/[\r\n\x00-\x1f]/g, ' ').trim().slice(0, 90) || `Section ${unitNumber}`;
    const visualMarker = '[Diagram and figure interpretation from ' + unit.locator + ']';
    const atomicPptxSlide = ['.ppt', '.pptx'].includes(extension) && /^slide\s+\d+/i.test(locator) && text.length <= 2200;
    const visualAt = text.indexOf(visualMarker);
    const sections = visualAt >= 0 && !atomicPptxSlide
      ? [{ body: text.slice(0, visualAt).trim(), isVisual: false },
         { body: text.slice(visualAt + visualMarker.length).trim(), isVisual: true }]
      : [{ body: text, isVisual: false }];
    for (const section of sections) {
      if (!section.body) continue;
      const visualTopic = section.isVisual
        ? /^Visual topic:\s*(.+)$/m.exec(section.body)?.[1]?.trim().slice(0, 200)
        : undefined;
      // Keep one planner row per logical source unit/Q&A. Oversized answers
      // split later in chunk.service.ts, where child chunks retain one qa_id
      // and get version-scoped family links for retrieval-time expansion.
      const logicalSections = atomicPptxSlide
        ? [{ kind: 'TEXT' as const, text: section.body }]
        : parseLogicalSections(section.body);
      let excerptOrdinal = 0;
      for (const logical of logicalSections) {
        let question: string, answer: string, topic: string, identity: string, kind: string;
        if (logical.kind === 'QA') {
          qaRecords++;
          qaChildRecords++;
          question = logical.question;
          answer = logical.answer;
          topic = logical.heading ?? locator;
          kind = 'QA';
          identity = question.trim().replace(/\s+/g, ' ').toLowerCase();
        } else {
          proseRecords++;
          excerptOrdinal++;
          question = section.isVisual
            ? `Source excerpt: ${safeName} | ${locator} | Visual ${excerptOrdinal}`
            : `Source excerpt: ${safeName} | ${locator} | Part ${excerptOrdinal}`;
          answer = logical.text;
          topic = visualTopic ?? locator;
          kind = section.isVisual ? 'Visual' : 'TEXT';
          identity = String(excerptOrdinal);
        }
        const occurrenceKey = `${locator}\0${kind}\0${identity}`;
        const occurrence = (qaOccurrences.get(occurrenceKey) ?? 0) + 1;
        qaOccurrences.set(occurrenceKey, occurrence);
        rows.push({
          qa_id: sourceId(locator, kind, identity, occurrence),
          is_document_chunk: true,
          // Short slides remain a slide-level citation unit; oversized slides
          // still split internally at paragraph/sentence boundaries.
          is_document_atomic: atomicPptxSlide,
          question,
          answer,
          topic,
          start_time: `${safeName} | ${locator}`,
        });
        if (rows.length > env.DATASET.MAX_ROWS) {
          throw new AppError(`Document contains more than ${env.DATASET.MAX_ROWS} sections. Split it into smaller files.`, 413);
        }
      }
    }
  }
  if (!rows.length) throw new AppError('Document does not contain usable text', 422);
  const warnings=extracted.warnings.slice(0,100);
  return { rows, warnings, units: extracted.units.length, visualReviewPages: extracted.visualReviewPages ?? [], visualScan: extracted.visualScan,
    quality:{sourceUnits:extracted.units.length,sourceCharacters:extracted.units.reduce((n,u)=>n+u.text.length,0),
      qaRecords,proseRecords,qaChildRecords,outputRecords:rows.length,warnings:warnings.length} };
};

export type VisualReviewDecision = { include: boolean; reviewed: boolean };

// Reconcile admin visual-review choices with the planner rows. A visual can be
// present in one of two shapes: merged INLINE into a short slide's own text
// ("[Diagram and figure interpretation from <locator>]" inside a Part row), or
// as a SEPARATE "| <locator> | Visual N" row (longer pages split it out). The
// decision must be honored in whichever shape it exists, and a second copy must
// never be added — adding a separate record for a slide whose vision is already
// inline is what duplicated the description.
export function applyVisualReviewDecisions(
  baseRows: RawRow[],
  visualReviewPages: VisualReviewPage[],
  decisions: Record<string, VisualReviewDecision>,
  safeName: string,
): RawRow[] {
  let rows = [...baseRows];
  for (const page of visualReviewPages) {
    const decision = decisions[page.locator];
    const include = decision ? decision.include : page.candidateIncluded;
    const inlineMarker = '[Diagram and figure interpretation from ' + page.locator + ']';
    const separateMarker = ' | ' + page.locator + ' | Visual ';

    // Already merged inline into the slide's own text unit.
    const inlineRow = rows.find(row => typeof row.answer === 'string' && row.answer.includes(inlineMarker));
    if (inlineRow && typeof inlineRow.answer === 'string') {
      if (!include) {
        // Excluded: cut the inline vision block, keep the native slide text.
        inlineRow.answer = inlineRow.answer.slice(0, inlineRow.answer.indexOf(inlineMarker)).trimEnd();
      }
      continue; // included: leave inline as-is; never add a duplicate record
    }

    // Otherwise it is (or would be) a separate visual row.
    const hasSeparateRow = rows.some(row => typeof row.question === 'string' && row.question.includes(separateMarker));
    rows = rows.filter(row => typeof row.question !== 'string' || !row.question.includes(separateMarker) || include);
    if (include && !hasSeparateRow && page.candidateDescription.trim().length >= 15) {
      rows.push({
        qa_id: 'doc_' + createHash('sha256').update([safeName, page.locator, 'Visual reviewed'].join('\0')).digest('hex').slice(0, 24),
        is_document_chunk: true,
        question: 'Source excerpt: ' + safeName + ' | ' + page.locator + ' | Visual 1',
        answer: '[Diagram and figure interpretation]\n' + page.candidateDescription,
        topic: page.locator,
        start_time: safeName + ' | ' + page.locator,
      });
    }
  }
  return rows;
}
