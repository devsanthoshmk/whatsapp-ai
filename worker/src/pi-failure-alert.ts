import type { HandoffItem } from './envelope.ts'
import type { PiRunResult } from './pi-contract.ts'

const IST = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23',
})

const reasons = new Map([
  ['pi_attempt_closed', 'The request expired before Chat Assist could finish it.'],
  ['pi_budget_exhausted', 'Chat Assist reached its daily AI limit.'],
  ['ai_rate_limit', 'The AI service is receiving too many requests.'],
  ['pi_google_budget', 'The AI service reached its usage limit.'],
  ['pi_model_timeout', 'The AI service took too long to respond.'],
  ['ai_failed', 'The AI service could not complete the request.'],
  ['pi_google_unavailable', 'The AI service is temporarily unavailable.'],
  ['pi_prompt_rejected', 'The request exceeded an AI input or privacy limit.'],
  ['pi_invalid_model_output', 'The AI returned a response Chat Assist could not use.'],
  ['pi_tool_call_rejected', 'The AI requested a tool action Chat Assist could not run.'],
  ['pi_tools_mismatch', 'Chat Assist could not prepare its AI tools.'],
  ['empty_reply', 'Chat Assist could not produce a usable reply.'],
])

const deliveryReasons = new Map([
  ['pi_dispatch_failed', 'Chat Assist could not send the reply.'],
  ['relay_budget_exhausted', 'Chat Assist reached its daily WhatsApp reply limit.'],
  ['relay_unconfigured', 'The WhatsApp reply connection is missing its configuration.'],
  ['mutations_disabled', 'The WhatsApp relay has sending turned off.'],
  ['session_changed', 'The linked WhatsApp session changed before the reply could be sent.'],
  ['operation_not_allowed', 'The WhatsApp relay refused to send the reply.'],
  ['relay_unauthorized', 'The WhatsApp relay rejected the reply credentials.'],
  ['whatsapp_unavailable', 'WhatsApp was unavailable when Chat Assist tried to send the reply.'],
  ['session_required', 'The WhatsApp relay has no active session for the reply.'],
  ['link_unavailable', 'The WhatsApp bridge was disconnected when Chat Assist tried to send.'],
  ['link_closed', 'The WhatsApp bridge disconnected before delivery could be confirmed.'],
  ['link_error', 'The WhatsApp bridge connection failed during delivery.'],
  ['link_timeout', 'The WhatsApp bridge did not confirm delivery in time.'],
  ['command_store_full', 'The WhatsApp bridge is temporarily out of capacity to record sends.'],
  ['idempotency_conflict', 'The WhatsApp bridge reported a conflicting send record.'],
  ['relay_unreachable', 'Chat Assist could not reach the WhatsApp relay to confirm delivery.'],
  ['outcome_unknown', 'Chat Assist could not confirm whether WhatsApp sent the reply.'],
])

function describe(result: PiRunResult) {
  const code = result.failureCode ?? result.failure?.code ?? ''
  if (result.state === 'replied' || (result.state === 'ready' && !code)) return null
  const delivery = result.state !== 'failed' || result.failure?.stage === 'reply' || deliveryReasons.has(code)
  const reason = (delivery ? deliveryReasons : reasons).get(code)
  return {
    code: reason ? code : delivery ? 'outcome_unknown' : 'pi_failed',
    reason: reason ?? (delivery ? deliveryReasons.get('outcome_unknown') : 'Chat Assist could not complete the request.'),
    action: result.state === 'reconcile'
      ? 'Check the original chat for the reply before trying again.'
      : code === 'pi_budget_exhausted' || code === 'relay_budget_exhausted'
        ? 'Check daily usage and try again after the limit resets.'
        : delivery ? 'Check the WhatsApp relay and try again when sending is available.'
          : 'Try again shortly. If it keeps failing, check the Pi failure diagnostics.',
  }
}

function plain(value: string | undefined | null, limit: number): string {
  const cleaned = (value ?? '')
    .replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/(?:[a-z][a-z\d+.-]*:\/\/|www\.)\S+|[\p{L}\d][\p{L}\d.-]*\.[a-z]{2,}(?:\/\S*)?/giu, '[link removed]')
    .replace(/[*_`~<>]/g, '')
    .trim()
  const characters = Array.from(cleaned)
  return characters.length > limit ? characters.slice(0, limit - 1).join('') + '…' : cleaned
}

function phone(...jids: (string | null)[]): string | undefined {
  for (const jid of jids) {
    const number = jid?.match(/^([1-9]\d{5,14})(?::\d+)?@s\.whatsapp\.net$/)?.[1]
    if (number) return '+' + number
  }
}

export function formatPiFailureAlert(
  result: PiRunResult, item: HandoffItem, chatJid: string, receivedAt: number,
): (() => string) | null {
  const failure = describe(result)
  if (!failure) return null
  return () => {
    const groupId = chatJid.match(/^(\d+(?:-\d+)?)@g\.us$/)?.[1]
    const group = chatJid.endsWith('@g.us')
    const savedName = plain(item.senderContactName, 60)
    const dmNumber = phone(chatJid)
    const sender = item.key.fromMe ? 'You' : savedName || (group
      ? phone(item.key.participant, item.key.participantAlt) || 'Group participant'
      : dmNumber || 'DM contact')
    const chat = group ? 'Group · ' + (plain(item.chatTitle, 80) || groupId || 'Unknown group')
      : 'DM · ' + (plain(item.chatTitle, 80) || (!item.key.fromMe && savedName) || dmNumber || 'Linked contact')
    return [
      result.state === 'reconcile' ? '⚠️ *Chat Assist reply needs checking*'
        : '⚠️ *Chat Assist request failed*',
      `*Trigger:* ${plain(item.text, 160) || '(no readable text)'}`,
      `*Invoked by:* ${sender}`,
      `*Chat:* ${chat}`,
      `*Time received:* ${IST.format(receivedAt)} IST`,
      `*Reason:* ${failure.reason}`,
      `*Action:* ${failure.action}`,
      `*Code:* ${failure.code}`,
    ].join('\n')
  }
}
