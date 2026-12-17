import path from 'path';
import { AppError } from '../../middleware/errorHandler';
import { env } from '../../config/env';
import type { RawRow } from '../datasets/chunk.service';

// Local adapters for subtitles and transcripts with source-provided timestamps.
export interface TimedCue { startMs: number; endMs?: number; text: string; topic?: string }
export interface CaptionCue extends TimedCue { endMs: number }
export interface SubtitleRows { rows: RawRow[]; warnings: string[]; units: number }
const MAX_CUES = 20_000;
export const MAX_TEXT_BYTES = 4_000_000;
const MAX_GROUP_CHARS = 950;
const MAX_GROUP_MS = 90_000;
const TRANSCRIPT_CHAPTER = /^Chapter\s+\d+:\s*\S/i;
const TRANSCRIPT_TIMESTAMP = /^\[(?:(\d{1,3}):)?(\d{1,3}):(\d{2})\]/;

// Check whether the value matches the subtitle extension condition.
export const isSubtitleExtension = (ext: string): boolean => ext === '.srt' || ext === '.vtt';

// Build the timestamp ms value.
const timestampMs = (value: string): number | null => {
  const match = /^(?:(\d{1,3}):)?(\d{2}):(\d{2})[.,](\d{3})$/.exec(value);
  if (!match) return null;
  const hours = Number(match[1] ?? 0), minutes = Number(match[2]), seconds = Number(match[3]), millis = Number(match[4]);
  if (minutes >= 60 || seconds >= 60 || hours > 100) return null;
  return (((hours * 60) + minutes) * 60 + seconds) * 1000 + millis;
};

// Format the caption time.
export const formatCaptionTime = (ms: number): string => {
  const h = Math.floor(ms / 3_600_000), m = Math.floor(ms / 60_000) % 60, s = Math.floor(ms / 1000) % 60;
  return [h, m, s].map(n => String(n).padStart(2, '0')).join(':') + '.' + String(ms % 1000).padStart(3, '0');
};

// Build the clean caption value.
const cleanCaption = (value: string): string =>
  value.replace(/<[^>]*>/g, '')
    .replace(/&(?:amp|lt|gt|quot|apos|nbsp);/g, m =>
      ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&nbsp;': ' ' }[m] ?? m))
    .replace(/\{\\an\d+\}/g, '')
    .replace(/\s+/g, ' ').trim();

// Parse the subtitle.
export function parseSubtitle(buffer: Buffer, extension: string): CaptionCue[] {
  if (!isSubtitleExtension(extension)) throw new AppError('Unsupported subtitle format', 400);
  if (!buffer.length || buffer.length > MAX_TEXT_BYTES) throw new AppError('Subtitle file is empty or too large', 413);
  const source = buffer.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (extension === '.vtt' && !/^WEBVTT(?:[ \t].*)?(?:\n|$)/.test(source)) {
    throw new AppError('Invalid WEBVTT header', 422);
  }
  const blocks = source.split(/\n\s*\n/);
  const cues: CaptionCue[] = [];
  for (const block of blocks) {
    const lines = block.split('\n').map(s => s.trim());
    if (!lines.length || /^(WEBVTT|NOTE(?:\s|$)|STYLE$|REGION$)/.test(lines[0])) continue;
    const timeIndex = lines.findIndex(s => s.includes(' --> '));
    if (timeIndex < 0) continue;
    const match = /^(\S+)\s+-->\s+(\S+)(?:\s+.*)?$/.exec(lines[timeIndex]);
    if (!match) throw new AppError('Malformed subtitle timing', 422);
    const startMs = timestampMs(match[1]), endMs = timestampMs(match[2]);
    if (startMs === null || endMs === null || endMs <= startMs) throw new AppError('Invalid subtitle timestamp', 422);
    const text = cleanCaption(lines.slice(timeIndex + 1).join(' '));
    if (!text) continue;
    cues.push({ startMs, endMs, text });
    if (cues.length > MAX_CUES) throw new AppError('Too many subtitle cues', 413);
  }
  if (!cues.length) throw new AppError('No usable timed captions found', 422);
  for (let i = 1; i < cues.length; i++) {
    if (cues[i].startMs < cues[i - 1].startMs) throw new AppError('Subtitle cues are not chronological', 422);
  }
  return cues;
}

// Return null for ordinary TXT files so they can use document extraction.
export function parseTimestampedText(buffer: Buffer): TimedCue[] | null {
  const firstLine = buffer.toString('utf8').split(/\r\n?|\n/).find(rawLine => {
    const line = rawLine.trim();
    return line && !TRANSCRIPT_CHAPTER.test(line);
  });
  if (!firstLine || !TRANSCRIPT_TIMESTAMP.test(firstLine.trim())) return null;
  if (buffer.length > MAX_TEXT_BYTES) throw new AppError('Timestamped transcript is too large; split the file', 413);

  let source: string;
  try {
    source = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    throw new AppError('Save the transcript as UTF-8 text and try again', 422);
  }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(source)) {
    throw new AppError('The transcript contains invalid control characters', 422);
  }

  const cues: TimedCue[] = [];
  let topic: string | undefined;
  let previousStart = -1;
  for (const [index, rawLine] of source.split(/\r\n?|\n/).entries()) {
    const line = rawLine.trim();
    if (!line) continue;
    const lineNumber = index + 1;
    if (TRANSCRIPT_CHAPTER.test(line)) {
      if (line.length > MAX_GROUP_CHARS) throw new AppError(`Transcript chapter heading on line ${lineNumber} is too long`, 422);
      topic = line;
      continue;
    }
    const match = TRANSCRIPT_TIMESTAMP.exec(line);
    if (!match || !/^[ \t]/.test(line.slice(match[0].length))) {
      throw new AppError(`Transcript line ${lineNumber} must start with a timestamp like [00:04] followed by text`, 422);
    }
    const [, hour, minute, second] = match;
    const hours = Number(hour ?? 0);
    const minutes = Number(minute);
    const seconds = Number(second);
    if (seconds >= 60 || (hour !== undefined && (minutes >= 60 || hours > 100))) {
      throw new AppError(`Invalid transcript timestamp on line ${lineNumber}`, 422);
    }
    const startMs = ((hours * 60 + minutes) * 60 + seconds) * 1000;
    if (startMs < previousStart) throw new AppError(`Transcript timestamps are out of order on line ${lineNumber}`, 422);
    const text = line.slice(match[0].length).replace(/\s+/g, ' ').trim();
    cues.push({ startMs, text, topic });
    if (cues.length > MAX_CUES) throw new AppError('Too many transcript timestamps; split the file', 413);
    previousStart = startMs;
  }
  return cues;
}

export function timestampedTextToRows(filename: string, buffer: Buffer): SubtitleRows | null {
  const cues = parseTimestampedText(buffer);
  return cues && timedCuesToRows(filename, cues);
}

function timedCuesToRows(filename: string, cues: TimedCue[]): SubtitleRows {
  const safeName = path.basename(filename).replace(/[\x00-\x1f]/g, ' ').slice(0, 140);
  if (!safeName || !cues.length) throw new AppError('Empty subtitle content', 422);
  const rows: RawRow[] = [];
  const labelCounts = new Map<string, number>();
  let group: TimedCue[] = [];
  let groupChars = 0;
  const flush = () => {
    if (!group.length) return;
    const first = group[0];
    const last = group[group.length - 1];
    const start = formatCaptionTime(first.startMs);
    const end = last.endMs === undefined ? undefined : formatCaptionTime(last.endMs);
    const label = end ? `${start} - ${end}` : start;
    const part = (labelCounts.get(label) ?? 0) + 1;
    labelCounts.set(label, part);
    rows.push({
      question: `Source excerpt: ${safeName} | ${label}${part > 1 ? ` | Part ${part}` : ''}`,
      answer: group.map(c => c.text).join(' '),
      topic: first.topic,
      is_document_chunk: true,
      start_time: start,
      end_time: end,
    });
    if (rows.length > env.DATASET.MAX_ROWS) throw new AppError('Timed material exceeds dataset row limit; split the file', 413);
    group = [];
    groupChars = 0;
  };
  for (const cue of cues) {
    // Split long lines while retaining their source timestamps.
    const pieces = cue.text.match(/.{1,850}(?:\s|$)|\S{1,850}/gu) ?? [];
    for (const part of pieces) {
      const segment = { ...cue, text: part.trim() };
      if (!segment.text) continue;
      if (group.length && (
        groupChars + 1 + segment.text.length > MAX_GROUP_CHARS ||
        (segment.endMs ?? segment.startMs) - group[0].startMs > MAX_GROUP_MS ||
        segment.topic !== group[0].topic
      )) flush();
      groupChars += segment.text.length + (group.length ? 1 : 0);
      group.push(segment);
    }
  }
  flush();
  return { rows, warnings: [], units: cues.length };
}

export function captionCuesToRows(filename: string, cues: CaptionCue[]): SubtitleRows {
  return timedCuesToRows(filename, cues);
}

export const subtitleToRows = (filename: string, buffer: Buffer, extension: string): SubtitleRows =>
  captionCuesToRows(filename, parseSubtitle(buffer, extension));
