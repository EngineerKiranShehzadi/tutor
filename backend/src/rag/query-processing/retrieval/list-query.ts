// In "give three benefits of X", three limits the answer, while the
// document might list ten benefits. Keep numbers *inside* the topic.
const INTRO = /^(?:(?:can|could|would) you )?(?:please )?(?:(?:give|show|tell|name|list|provide|mention|identify)(?: me)? |what (?:are|is) )/i;
const QUANTITY = /^(?:the )?(?:(?:any|top|first) )?(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|some|several|all) /i;
const ITEMS = /^(?:popular |common |main |key )?(use cases?|uses?|applications?|benefits|features|advantages|disadvantages|risks|limitations|techniques|types) (?:of|for) (.+)$/i;

export function listRequest(question: string) {
  const text = question.trim().replace(/\s+/g, ' ').replace(/[?.!]+$/, '').trim()
    .replace(/,? (?:from|in|according to|mentioned in|discussed in|covered in) (?:the |this )?lecture(?: \d+)?$/i, '')
    .replace(INTRO, '');
  if (!QUANTITY.test(text)) return;
  const match = ITEMS.exec(text.replace(QUANTITY, ''));
  if (!match) return;
  const subject = match[2].trim();
  // Leave unresolved references and compound requests to query analysis.
  if (!subject || subject.split(' ').length > 10 || /[?;,&]|\b(?:it|its|them|this|that|these|those|and|or|which|why|how)\b/i.test(subject)) return;
  const kind = /^(?:use|application)/i.test(match[1]) ? 'use cases' : match[1].toLowerCase();
  return { kind, subject };
}

export function listSearchQuery(question: string, rewrite: string, priorQuestion?: string): string | undefined {
  const request = listRequest(question);
  if (!request) return;
  const prior = priorQuestion && listRequest(priorQuestion);
  // A contextual spelling correction needs agreement with the last request.
  // Do not carry a previous subject into a switch to a different topic.
  let subject = request.subject;
  if (prior && prior.kind === request.kind && !rewrite.toLowerCase().includes(subject.toLowerCase()) &&
      rewrite.toLowerCase().includes(prior.subject.toLowerCase())) {
    const words = subject.toLowerCase().split(' ');
    const previous = prior.subject.toLowerCase().split(' ');
    const changed = words.filter((word, i) => word !== previous[i]);
    if (words.length > 1 && words.length === previous.length && changed.length === 1 &&
        words.every((word, i) => word[0] === previous[i][0] && Math.abs(word.length - previous[i].length) <= 1)) {
      subject = prior.subject;
    }
  }
  return request.kind + ' of ' + subject;
}
