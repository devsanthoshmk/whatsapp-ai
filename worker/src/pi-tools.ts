import { createRegistry, defineExtension, defineTool } from '@earendil-works/pi-durable'
import { obj, str } from '@earendil-works/pi-schema'
import type { SkillCatalog } from 'agents/skills'
import { historyCoverage, historyRequest, readHistory } from './pi-history.ts'
import type { PiHistoryContext } from './pi-history.ts'
import { EXECUTE_PARAMETERS, executeOutcomeText, runExecute } from './pi-execute.ts'
import type { ExecuteCapabilities } from './pi-execute.ts'
import { loadSkillForModel } from './pi-skills.ts'
import type { WorkDb } from './types.ts'

export const MAIN_TOOL_NAMES = ['load_skill', 'execute'] as const

export const HISTORY_INSTRUCTIONS =
  'When using history, report partial coverage and actual dates or no matches. Never infer unseen messages.'

export const PUBLIC_INSTRUCTIONS =
  'Keep chat content, names, numbers, identifiers and secrets out of public requests. Cite source URLs.'

export async function historyContext(db: WorkDb, scope: PiHistoryContext, date?: string, topic?: string) {
  const request = historyRequest(scope.receivedAt, date, topic)
  if (!request) return { coverage: 'Invalid UTC date.' }
  let timer: ReturnType<typeof setTimeout> | undefined
  const now = Date.now()
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('history_timeout')), 1800)
    })
    const result = await Promise.race([readHistory(db, scope, request, now), timeout])
    return { coverage: historyCoverage(result), ...result }
  } catch {
    return { coverage: 'Captured chat history is temporarily unavailable.' }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export interface WorkToolRuntime {
  readonly catalog: () => Promise<SkillCatalog | null>
  readonly execute: ExecuteCapabilities
}

/**
 * The main model sees only two tools: `load_skill` (bounded full skill text) and `execute`
 * (the typed read-only op DAG). History and public research are registered operations behind
 * `execute`, never separate model tools.
 */
export function createWorkRegistry(runtime: WorkToolRuntime) {
  const registry = createRegistry()
  registry.install(defineExtension({
    name: 'work-tools',
    tools: [
      defineTool({
        name: 'load_skill',
        description: 'Read the full bounded instructions of one trusted repo skill by name.',
        replay: 'safe',
        parameters: obj({ name: str({ minLength: 1, maxLength: 64 }) }),
        execute: async args => {
          const catalog = await runtime.catalog()
          const result = catalog
            ? loadSkillForModel(catalog, args.name)
            : { ok: false as const, code: 'unavailable' }
          return { output: [{ type: 'text' as const, text: JSON.stringify(result) }] }
        },
      }),
      defineTool<Record<string, unknown>>({
        name: 'execute',
        description: 'Run a bounded plan of read-only operations.',
        replay: 'unsafe',
        parameters: EXECUTE_PARAMETERS as unknown as Parameters<typeof obj>[0],
        execute: async args => {
          const outcome = await runExecute(args, runtime.execute)
          return { output: [{ type: 'text' as const, text: executeOutcomeText(outcome) }] }
        },
      }),
    ],
  }))
  return registry
}
