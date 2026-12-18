import { env } from '../../../config/env';

// Conservative backstop for an empty, incomplete or timed-out semantic plan.
// A conjunction alone isn't enough ("compare X and Y" is one request).
const REQUEST_BOUNDARY = /(?:[?;]\s*(?:and\s+)?|(?:[,.]\s+(?:and\s+)?|\s+and\s+|\s+also\s+)(?:also\s+)?(?=(?:where|when|what|which|who|why|how|tell me|explain|describe|list|define|give me|discuss)\b))/i;
const LIST_REQUEST = /^(?:tell me about|describe|list|explain|discuss|what (?:are|were))\s+(?:(?:his|her|their|its|the|[\p{L}.]+['’]s)\s+)?(.+)$/iu;

function splitTopics(clause: string): string[] {
  const list = LIST_REQUEST.exec(clause)?.[1];
  if (!list || /\b(?:between|versus|of|for|in|with|to|from|and how|relationship|difference|comparison)\b/i.test(list)) {
    return [clause];
  }
  const topics = list.split(/\s*,\s*(?:and\s+)?|\s+(?:and|&|as well as)\s+/i);
  if (topics.length === 2 && !/\b(?:his|her|their|its)\b|['’]s\s/i.test(clause) &&
      !topics.every(topic => /s$/i.test(topic))) return [clause];
  // Short parallel headings may be on different slides, without a repeated
  // subject. Keep the full student question for generation and verification.
  if (topics.length < 2 || topics.some(t => !/^[\p{L}\p{N}-]+(?:\s+[\p{L}\p{N}-]+){0,2}$/u.test(t))) return [clause];
  return topics;
}

function distinct(parts: string[]): string[] {
  const seen = new Set<string>();
  return parts.map(part => part.trim()).filter(part => {
    const key = part.toLowerCase().replace(/\s+/g, ' ').replace(/[?.!]+$/, '').trim();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function planSearchParts(question: string, proposed: string[]): string[] {
  const { ENABLED, MAX_SUBQUERIES: limit } = env.QUERY_DECOMPOSITION;
  if (!ENABLED || limit < 2) return [];
  const explicit = distinct(question.split(REQUEST_BOUNDARY)
    .map(part => part.trim().replace(/[.!]+$/, ''))
    .flatMap(splitTopics));
  const semantic = distinct(proposed);
  // Prefer self-contained rewrites (particularly for history references)
  // unless the planner combined distinct requests or left one out.
  const parts = semantic.length >= explicit.length || explicit.some(part => /^(?:how|why|when|where|what|which|who)$/i.test(part))
    ? semantic : explicit;
  if (parts.length < 2) return [];
  if (parts.length <= limit) return parts;
  // Bound parallel requests without silently discarding the tail.
  return [...parts.slice(0, limit - 1), parts.slice(limit - 1).join(' and ')];
}
