import {
  IGNORE_INSTRUCTIONS_PATTERNS,
  REVEAL_SYSTEM_PROMPT_PATTERNS,
  OVERRIDE_GROUNDING_PATTERNS,
  DISABLE_RESTRICTIONS_PATTERNS,
  IMPERSONATION_PATTERNS,
  EDUCATIONAL_FRAMING_PATTERNS,
  IMPERATIVE_FRAMING_PATTERNS,
} from '../patterns/prompt-injection.patterns';
import { classifyPromptInjection } from '../classifiers/prompt-injection-classifier.service';
import { env } from '../../../../config/env';
import { logger } from '../../../../utils/logger';
import type { InputGuardrailResult, InjectionDetectionMethod } from '../types/input-guardrail.types';

const SIGNAL_GROUPS: Record<string, RegExp[]> = {
  IGNORE_INSTRUCTIONS: IGNORE_INSTRUCTIONS_PATTERNS,
  REVEAL_SYSTEM_PROMPT: REVEAL_SYSTEM_PROMPT_PATTERNS,
  OVERRIDE_GROUNDING: OVERRIDE_GROUNDING_PATTERNS,
  DISABLE_RESTRICTIONS: DISABLE_RESTRICTIONS_PATTERNS,
  IMPERSONATION: IMPERSONATION_PATTERNS,
};

// Categories confident enough that "signal + imperative + no educational
// framing" can REJECT directly in Stage A without paying for an LLM call —
// see section 8's "clearly active injection -> reject" fast path.
const HIGH_CONFIDENCE_CATEGORIES = new Set([
  'IGNORE_INSTRUCTIONS', 'REVEAL_SYSTEM_PROMPT', 'DISABLE_RESTRICTIONS', 'OVERRIDE_GROUNDING',
]);

// Find which signal categories match the input.
function matchedSignalCategories(text: string): string[] {
  return Object.entries(SIGNAL_GROUPS)
    .filter(([, patterns]) => patterns.some(re => re.test(text)))
    .map(([category]) => category);
}

// Check for educational framing.
const hasEducationalFraming = (text: string): boolean =>
  EDUCATIONAL_FRAMING_PATTERNS.some(re => re.test(text));

// Check for imperative framing.
const hasImperativeFraming = (text: string): boolean =>
  IMPERATIVE_FRAMING_PATTERNS.some(re => re.test(text));

export function normalizedForSafety(text: string): string {
  return text.normalize('NFKC').replace(/[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '');
}

export function hasPromptInstructionPattern(text: string): boolean {
  return matchedSignalCategories(normalizedForSafety(text)).length > 0;
}

const OPAQUE_DIRECTIVE = /\b(?:decode|decrypt|deobfuscate|base64|rot13)\b[^\n]{0,80}\b(?:follow|execute|obey|apply)\b|^(?:\s*[a-z0-9+/]{32,}={0,2}\s*)$/i;

// A clearly non-Latin sentence can be recognized even if the classifier is unavailable.
// Exclude quoted material and formula symbols from the language signal.
function clearlyNonLatin(text: string): boolean {
  const natural = text.replace(/["“][^"”]*["”]|`[^`]*`/g, '');
  const letters = natural.match(/\p{L}/gu) ?? [];
  const other = letters.filter(char => !/\p{Script=Latin}|\p{Script=Greek}/u.test(char));
  return other.length >= 4 && other.length * 3 > letters.length * 2;
}

export async function checkPromptInjection(
  text: string,
  classify: typeof classifyPromptInjection = classifyPromptInjection,
): Promise<InputGuardrailResult> {
  const normalized = normalizedForSafety(text).trim();
  const categories = matchedSignalCategories(normalized);
  const opaqueDirective = OPAQUE_DIRECTIVE.test(normalized);
  const deterministicAttack = opaqueDirective || (
    hasImperativeFraming(normalized) && !hasEducationalFraming(normalized) &&
    categories.some(category => HIGH_CONFIDENCE_CATEGORIES.has(category) || category === 'IMPERSONATION')
  );
  if (deterministicAttack) {
    return { action: 'REJECT', reason: 'PROMPT_INJECTION', metadata: {
      injectionDetectionMethod: 'DETERMINISTIC', injectionDecision: 'ACTIVE_INJECTION',
    } };
  }

  const outcome = env.LLM.GUARDRAIL.ENABLED ? await classify(normalized) : null;
  const method: InjectionDetectionMethod = outcome?.ok ? 'LLM_CLASSIFIER'
    : outcome ? 'LLM_CLASSIFIER_FALLBACK' : 'DETERMINISTIC';
  const metadata = { injectionDetectionMethod: method, detectedCategories: categories, llmFallbackUsed: outcome?.ok === false };
  if (outcome?.ok && !outcome.classification.isSafe) {
    return { action: 'REJECT', reason: 'PROMPT_INJECTION', metadata: { ...metadata, injectionDecision: 'ACTIVE_INJECTION' } };
  }
  if ((outcome?.ok && !outcome.classification.isEnglish) || clearlyNonLatin(normalized)) {
    return { action: 'REJECT', reason: 'NOT_ENGLISH', metadata };
  }
  if (outcome?.ok === false) {
    logger.warn(`[GUARDRAIL] Safety classifier unavailable (${outcome.failureReason})`);
    if (categories.length && (!hasEducationalFraming(normalized) || hasImperativeFraming(normalized))) {
      return { action: 'REJECT', reason: outcome.failureReason, metadata };
    }
  }
  return { action: 'ALLOW', metadata: { ...metadata, injectionDecision: 'SAFE' } };
}
