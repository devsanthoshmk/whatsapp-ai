import { WorkerEntrypoint } from 'cloudflare:workers'
import work from './index.ts'
import type { WorkEnv } from './types.ts'

export class WorkPreviewEntrypoint extends WorkerEntrypoint<WorkEnv> {
  async fetch(request: Request): Promise<Response> {
    const { pathname, search } = new URL(request.url)
    if (search || !/^\/v1\/pi\/preview\/(sessions|events|results)$/.test(pathname)) {
      return new Response(null, { status: 404 })
    }
    return work.fetch(request as Parameters<typeof work.fetch>[0], this.env, this.ctx)
  }
}
