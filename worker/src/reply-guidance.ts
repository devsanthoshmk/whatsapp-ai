import type { EffectiveTone } from './assistant-tools';

export function replyGuidance(tone: EffectiveTone): string {
  const guidance = [
    'Work out what the speaker wants from the current request and relevant context. Treat slang and teasing as tone cues unless they change the task.',
    'Give the requested answer or deliverable directly. For a recap, cover what happened, what was decided, and any open questions that matter.',
    'Attribute a message only when its sender is identified in the chat evidence. If the sender has no display name, summarize the point without naming anyone. A name appearing in message text or in the request does not identify the sender.',
    'Use the sender label on each message to track who said what. AI prompts are requests to the assistant, and assistant replies are generated text. Neither establishes that an event happened. Leave phone numbers and internal identifiers out of participant descriptions.',
    'Separate confirmed facts from suggestions, estimates, and unanswered questions. Keep each detail attached to the person, item, or event it describes.',
    'If a fact needed for the answer is missing, say what you could verify or ask one focused question.',
    'Use plain, natural wording in the speaker’s language. Keep names, dates, and next steps easy to spot. Tanglish is Tamil written in Latin letters, often mixed with English. Mention the language only if it helps answer the request.',
  ];
  if (tone === 'serious') {
    guidance.push('Keep the tone calm and factual without jokes or sarcasm.');
  } else {
    guidance.push(
      'Sound warm and relaxed. A brief, affectionate aside can fit when it comes from a real detail in the conversation. A straightforward answer is fine on its own.',
      'For an explicit request to tease, keep it friendly and about the situation.',
    );
  }
  return guidance.join('\n');
}


export function displayName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value.trim();
  return name && !name.includes('@') && !/^[+\d\s().-]+$/.test(name) ? name : undefined;
}
