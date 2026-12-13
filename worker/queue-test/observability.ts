/**
 * One structured line per outcome. Fields are allowlisted scalars: never event IDs, session
 * IDs, JIDs, message content, headers or exception text. Volume is bounded by one line per
 * accepted delivery/rejection and one per queue message.
 */
export interface LogFields {
  name?: string
  items?: number
  bytes?: number
  code?: string
  status?: number
  attempt?: number
  deliveries?: number
  jobs?: number
}

export interface Logger {
  info(at: string, fields?: LogFields): void
  warn(at: string, fields?: LogFields): void
}

function write(level: 'info' | 'warn', at: string, fields?: LogFields): void {
  const line = { at, ...fields }
  if (level === 'warn') console.warn(JSON.stringify(line))
  else console.info(JSON.stringify(line))
}

export const logger: Logger = {
  info: (at, fields) => write('info', at, fields),
  warn: (at, fields) => write('warn', at, fields),
}
