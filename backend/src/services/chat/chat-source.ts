export interface ChatSourceRow {
  id: number;
  lecture_id: number;
  start_time: string | null;
  source_locator?: string | null;
}

export function toChatSource(row: ChatSourceRow) {
  const label = row.source_locator ?? row.start_time?.split(' | ').at(-1);
  const locator = label?.match(/^(Page \d+|Slide \d+|Section \d+|Document)\b/i)?.[1] ?? null;
  return { id: row.id, lectureId: row.lecture_id, locator };
}

// Keep location metadata in sources. Remove only citation labels, leaving
// factual numbers, other parentheses and direct answers about slides intact.
export function withoutSlideCitations(answer: string): string {
  return answer.replace(
    /(?<=\S)[ \t]*[(\[] *(?:see +)?slides? +#?\d+(?: *(?:[-–—,]|and|&) *#?\d+)* *[)\]]/gi,
    '',
  );
}
