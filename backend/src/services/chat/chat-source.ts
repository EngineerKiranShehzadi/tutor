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
