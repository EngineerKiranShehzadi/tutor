import { randomUUID } from 'node:crypto';
import { MemorySaver } from '@langchain/langgraph';
import { query } from '../../config/database';
import { env } from '../../config/env';
import { AppError } from '../../middleware/errorHandler';

interface Session {
  sessionId: number;
  studentId: string;
  lectureId: number;
}

type Snapshot = Pick<MemorySaver, 'storage' | 'writes'>;

function serialize(snapshot: Snapshot): string {
  return JSON.stringify(snapshot, (_key, value) => value instanceof Uint8Array
    ? { bytes: Buffer.from(value).toString('base64') } : value);
}

function deserialize(raw: unknown): Snapshot {
  return JSON.parse(JSON.stringify(raw), (_key, value) => value && typeof value.bytes === 'string'
    ? Uint8Array.from(Buffer.from(value.bytes, 'base64')) : value) as Snapshot;
}

/**
 * LangGraph builds checkpoints in request-local memory. Only a paused
 * clarification is stored in Postgres. This keeps transient evidence and
 * unverified drafts out of durable checkpoint storage.
 */
export class PostgresCheckpointer extends MemorySaver {
  readonly hasClarification: boolean;

  private constructor(readonly sessionId: number, private readonly lease: string, stored: unknown, restart: boolean) {
    super();
    this.hasClarification = stored != null;
    if (this.hasClarification && !restart) {
      const snapshot = deserialize(stored);
      Object.assign(this.storage, snapshot.storage);
      Object.assign(this.writes, snapshot.writes);
    }
  }

  static async open({ sessionId, studentId, lectureId }: Session, restart = false): Promise<PostgresCheckpointer | undefined> {
    const token = randomUUID();
    const args = [sessionId, studentId, lectureId];
    const { rows } = await query<{ snapshot: unknown }>(
      `INSERT INTO rag_clarification_checkpoints (session_id, lease_token, lease_expires_at)
       SELECT id, $4::uuid, NOW() + $5::int * INTERVAL '1 millisecond'
       FROM chat_sessions WHERE id = $1 AND student_id = $2 AND lecture_id = $3
       ON CONFLICT (session_id) DO UPDATE SET
         lease_token = EXCLUDED.lease_token, lease_expires_at = EXCLUDED.lease_expires_at
       WHERE rag_clarification_checkpoints.lease_token IS NULL OR rag_clarification_checkpoints.lease_expires_at <= NOW()
       RETURNING CASE WHEN snapshot_expires_at > NOW() THEN snapshot END AS snapshot`,
      [...args, token, env.CHAT.TURN_LEASE_MS],
    );
    if (rows.length) return new PostgresCheckpointer(sessionId, token, rows[0].snapshot, restart);
    const owned = await query('SELECT 1 FROM chat_sessions WHERE id = $1 AND student_id = $2 AND lecture_id = $3', args);
    if (!owned.rows.length) return undefined;
    throw new AppError('This chat is already processing a question. Please wait for the answer.', 409);
  }

  async close(outcome: 'paused' | 'finished' | 'keep'): Promise<void> {
    if (outcome === 'finished' || (outcome === 'keep' && !this.hasClarification)) {
      await query('DELETE FROM rag_clarification_checkpoints WHERE session_id = $1 AND lease_token = $2', [this.sessionId, this.lease]);
      return;
    }
    const snapshot = outcome === 'paused' ? serialize({ storage: this.storage, writes: this.writes }) : null;
    const result = await query(
      `UPDATE rag_clarification_checkpoints
       SET snapshot = COALESCE($3::jsonb, snapshot),
           snapshot_expires_at = CASE WHEN $3::jsonb IS NOT NULL THEN NOW() + $4::int * INTERVAL '1 hour' ELSE snapshot_expires_at END,
           lease_token = NULL, lease_expires_at = NULL
       WHERE session_id = $1 AND lease_token = $2`,
      [this.sessionId, this.lease, snapshot, env.CHAT.CLARIFICATION_EXPIRY_HOURS],
    );
    if (!result.rowCount) throw new AppError('The chat was updated. Please send your question again.', 409);
  }
}
