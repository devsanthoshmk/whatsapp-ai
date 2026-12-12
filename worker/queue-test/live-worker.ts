import queueWorker, { QueueReceipts } from './index.ts'
import { forwardArchive } from './legacy-archive.ts'
import type { QueueBytes } from './webhook.ts'

export { QueueReceipts }

type Env = Parameters<typeof queueWorker.queue>[1] & {
  ORIGINAL_WORKER: Fetcher
  WEBHOOK_SECRET?: string
}

export default {
  fetch(request, env) {
    return forwardArchive(request, env.WEBHOOK_SECRET, env.WHATSAPP_EVENTS,
      (input, init) => env.ORIGINAL_WORKER.fetch(input, init))
  },
  queue: queueWorker.queue,
} satisfies ExportedHandler<Env, QueueBytes>
