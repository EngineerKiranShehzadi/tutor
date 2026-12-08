import { env } from '../../../config/env';
import { checkInputLength } from './guards/input-length.guard';
import { checkMaliciousPayload } from './guards/malicious-payload.guard';
import { detectAndSanitizePii } from './guards/pii-detection.guard';
import { checkPromptInjection } from './guards/prompt-injection.guard';
import type { InputGuardrailMetadata, InputGuardrailResult } from './types/input-guardrail.types';

export { REJECTION_MESSAGE_BY_REASON } from './types/input-guardrail-reasons';
export type { InputGuardrailReason } from './types/input-guardrail-reasons';
export type { InputGuardrailAction, InputGuardrailResult } from './types/input-guardrail.types';

// Deterministic checks run before the classifier. Only masked text leaves this node.
export async function runInputGuardrails(
  rawInput: string,
  classify?: Parameters<typeof checkPromptInjection>[1],
): Promise<InputGuardrailResult> {
  const length = checkInputLength(rawInput, {
    maxChars: env.INPUT_GUARDRAIL.MAX_CHARS,
    maxTokens: env.INPUT_GUARDRAIL.MAX_TOKENS,
  });
  if (length.action === 'REJECT') return length;
  const payload = checkMaliciousPayload(rawInput);
  if (payload.action === 'REJECT') return payload;
  const pii = detectAndSanitizePii(rawInput);
  const current = pii.sanitizedInput ?? rawInput;
  const metadata: InputGuardrailMetadata = {
    maliciousPayloadCategories: payload.metadata?.detectedCategories,
    piiDetected: pii.action === 'SANITIZE',
    piiCategories: pii.metadata?.detectedCategories,
  };
  const injection = await checkPromptInjection(current, classify);
  if (injection.action === 'REJECT') return { ...injection, metadata: { ...metadata, ...injection.metadata } };
  return { action: pii.action, reason: pii.reason, sanitizedInput: current,
    metadata: { ...metadata, ...injection.metadata } };
}
