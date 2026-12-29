import { digestHex } from './consumer.ts'
import type { ReceiptWriter, WorkHandoff } from './consumer.ts'
import { normalizeForWork } from './handoff.ts'

/** The queue already owns these bytes. Only its consumer can acknowledge or retry them. */
export async function earlyHandoff(
  raw: ArrayBuffer, count: number, receipts: ReceiptWriter, work: WorkHandoff,
): Promise<void> {
  const normalized = await normalizeForWork(raw, count)
  if (!normalized.ok) return
  // Scheduling hint only. Work still checks trigger syntax, scope, previews and budgets.
  const candidate = normalized.values.find(chunk => chunk.event === 'messages.upsert' &&
    chunk.sessionId && chunk.items.some(item => item.text && /@(?:ai|assist)/i.test(item.text)))
  if (!candidate) return
  const { id } = JSON.parse(new TextDecoder().decode(raw)) as { id: string }
  const recorded = await receipts.record({
    id, digest: await digestHex(raw), event: candidate.event, itemCount: count,
  })
  // The consumer may already have won. Only start one speculative call per envelope.
  if (recorded === 'recorded') await work.handoff(candidate)
}
