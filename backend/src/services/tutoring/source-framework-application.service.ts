import { renderApplicationDraft, type ConceptApplication } from './concept-application.service';

const TOPIC_WORDS_TO_SKIP = new Set(['a', 'an', 'and', 'for', 'in', 'of', 'the', 'to', 'set', 'setting', 'framework', 'layer', 'layers', 'stage', 'stages', 'step', 'steps']);
const EXAMPLE_FIELDS = ['photography', 'community gardening', 'robotics', 'wildlife conservation'];

// Check that the retrieved sequence introduces the topic the student asked about.
function matchesTopic(query: string, heading: string): boolean {
  const words = query.toLowerCase().match(/[a-z]+/g) ?? [];
  const topicWords = words.filter(word => !TOPIC_WORDS_TO_SKIP.has(word));
  const headingWords = new Set(heading.toLowerCase().match(/[a-z]+/g));
  return topicWords.length >= 2 && topicWords.every(word => headingWords.has(word));
}

// Read a complete, explicitly numbered sequence from one source.
function readSequence(text: string, query: string): { label: string; steps: string[] } | null {
  const source = text.replace(/[*_`]/g, '');
  const labels = Array.from(source.matchAll(/\b(layer|step|stage|phase)\s+(\d+)\b\s*[:=.)–—-]*\s*/gi));
  const first = labels[0];
  if (!first || labels.length < 3 || !matchesTopic(query, source.slice(0, first.index))) return null;

  const label = first[1].toLowerCase();
  if (!labels.every((part, index) => part[1].toLowerCase() === label && Number(part[2]) === index + 1)) return null;
  const steps = labels.map((part, index) => source.slice(part.index + part[0].length, labels[index + 1]?.index)
    .trim().replace(/[\s,;.:•-]+$/, '').replace(/\s+/g, ' '));
  return { label: first[1], steps };
}

// Apply a numbered role progression while retaining its comparisons and scope.
export function applySourceFramework(
  application: ConceptApplication,
  evidenceTexts: readonly string[],
  recentAnswers: readonly string[] = [],
): string | null {
  if (application.scenario) return null;
  const recentText = [...evidenceTexts, ...recentAnswers, application.playback?.previousExample ?? ''].join('\n').toLowerCase();
  const field = EXAMPLE_FIELDS.find(candidate => !recentText.includes(candidate));
  if (!field) return null;

  for (const evidence of evidenceTexts) {
    const sequence = readSequence(evidence, application.retrievalQuery);
    if (!sequence) continue;
    const { label, steps } = sequence;
    const startingRole = /^become an? (student|learner|researcher|trainee|apprentice|practitioner)$/i.exec(steps[0]);
    const endpoint = /^(become (?:a )?benchmark in) (.+?)(\s+(?:in|across|throughout|within)\s+.+)?$/i.exec(steps[steps.length - 1]);
    if (!startingRole || !endpoint) continue;

    const role = startingRole[1].toLowerCase();
    const comparison = new RegExp(`^(become (?:the )?best) ${role} ((?:of|in|at|across|within) [\\p{L}\\p{N}’' -]+)$`, 'iu');
    const rankings = steps.slice(1, -1).map(step => comparison.exec(step));
    if (!rankings.every(ranking => ranking !== null)) continue;

    const frameworkSteps = steps.map((step, index) => `${label} ${index + 1}: ${step}`);
    const exampleSteps = [
      `Become a ${field} ${role}.`,
      ...rankings.map(ranking => `${ranking[1]} ${field} ${role} ${ranking[2]}.`),
      `${endpoint[1]} ${field}${endpoint[3] ?? ''}.`,
    ];
    return renderApplicationDraft({
      frameworkTitle: '',
      frameworkSteps,
      exampleTitle: `A goal in ${field}`,
      exampleIntro: `Imagine someone working toward excellence in ${field}.`,
      exampleSteps,
      evidenceGap: '',
      studyNote: '',
    }, application);
  }
  return null;
}
