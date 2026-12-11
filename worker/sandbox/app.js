const $ = id => document.getElementById(id);
const chat = $('chat');
const search = $('search');
const status = $('status');
const transcript = $('transcript');
const message = $('message');
const sessions = new Map();
const inspections = new Map();
const sessionId = `web_${crypto.randomUUID()}`;
let chats = [];
let quote;
let busy = false;

function renderPicker() {
  const selected = chat.value;
  const query = search.value.trim().toLowerCase();
  const matches = chats.filter(item => item.name.toLowerCase().includes(query));
  chat.replaceChildren(new Option(query && !matches.length ? 'No matching chats' : 'Select a chat', ''));
  for (const item of chats) {
    if (!matches.includes(item) && item.jid !== selected) continue;
    chat.add(new Option(item.name, item.jid));
  }
  chat.value = selected;
}

function setQuote(turn) {
  quote = turn;
  $('quote').hidden = !turn;
  $('quote').querySelector('span').textContent = turn ? `Replying to ${turn.text.slice(0, 120)}` : '';
}

function detail(label, value, format = 'json') {
  const section = document.createElement('details');
  const heading = document.createElement('summary');
  heading.textContent = label;
  const pre = document.createElement('pre');
  pre.textContent = value === undefined ? 'Unavailable' : format === 'text' && typeof value === 'string'
    ? value : JSON.stringify(value, null, 2);
  section.append(heading, pre);
  return section;
}

function renderInspection(inspection) {
  const panel = document.createElement('details');
  panel.className = 'inspection';
  const title = document.createElement('summary');
  title.textContent = 'Inspect AI run';
  panel.append(title);
  const context = document.createElement('p');
  context.textContent = `${inspection.chat.name} · ${inspection.liveMessageCount} messages in live snapshot`;
  panel.append(context);
  if (!inspection.events.length) {
    const empty = document.createElement('p');
    empty.textContent = 'This turn did not reach the AI or tools.';
    panel.append(empty);
  }
  for (const event of inspection.events) {
    const step = document.createElement('section');
    const name = document.createElement('h2');
    const label = event.kind === 'model' ? event.model : event.kind === 'tool' ? event.name : event.step;
    name.textContent = `${label} · ${event.durationMs} ms`;
    step.append(name);
    if (event.kind === 'model') {
      const { messages = [], tools = [], ...settings } = event.request;
      step.append(detail('Model settings', settings));
      messages.forEach(({ role, content }, index) => {
        const label = role === 'system' ? 'System instructions' : `Input ${index + 1} (${role})`;
        step.append(detail(label, content, 'text'));
      });
      step.append(detail(`Available tools (${tools.length})`, tools));
      if (event.response) {
        const { content, toolCalls, reasoningSummary, thinkingTokens, ...metadata } = event.response;
        step.append(detail('Model output', content, 'text'));
        step.append(detail(`Requested tool calls (${toolCalls.length})`, toolCalls));
        step.append(detail('Usage and finish reason', metadata));
        step.append(detail('Provider reasoning summary', reasoningSummary ?? 'The provider returned no reasoning summary.', 'text'));
        if (thinkingTokens !== undefined) step.append(detail('Thinking tokens', thinkingTokens));
      }
      if (event.error) step.append(detail('Model error', event.error, 'text'));
    } else if (event.kind === 'tool') {
      step.append(detail('Arguments', event.arguments), detail('Result', event.failed ? 'Tool execution failed.' : event.result));
    } else {
      const { kind, step: stepName, durationMs, ...outcome } = event;
      step.append(detail('Bridge outcome', outcome));
    }
    panel.append(step);
  }
  panel.append(detail('Raw inspection JSON', inspection));
  return panel;
}

function renderTurns() {
  transcript.replaceChildren();
  for (const turn of sessions.get(chat.value) ?? []) {
    const row = document.createElement('article');
    row.className = turn.role;
    const name = document.createElement('strong');
    name.textContent = turn.role === 'you' ? turn.name || 'You' : 'Assistant';
    row.append(name);
    if (turn.quote) {
      const quoted = document.createElement('blockquote');
      quoted.textContent = turn.quote;
      row.append(quoted);
    }
    const content = document.createElement('p');
    content.textContent = turn.text;
    const reply = document.createElement('button');
    reply.type = 'button';
    reply.textContent = 'Reply';
    reply.onclick = () => { setQuote(turn); message.focus(); };
    row.append(content, reply);
    const inspection = inspections.get(turn.id);
    if (inspection) row.append(renderInspection(inspection));
    transcript.append(row);
  }
  transcript.scrollTop = transcript.scrollHeight;
}

search.oninput = renderPicker;
chat.onchange = () => {
  message.value = '';
  setQuote();
  renderTurns();
  $('send').disabled = !chat.value;
  status.textContent = '';
};
$('cancel').onclick = () => setQuote();
$('compose').onsubmit = async event => {
  event.preventDefault();
  if (busy || !chat.value) return;
  const jid = chat.value;
  busy = true;
  $('send').disabled = chat.disabled = search.disabled = message.disabled = true;
  status.textContent = 'Running simulation…';
  try {
    const response = await fetch('/api/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-whatsapp-sandbox': 'local' },
      body: JSON.stringify({ jid, sessionId, text: message.value, replyTo: quote?.id }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    const retained = new Set(result.turns.map(turn => turn.id));
    for (const turn of sessions.get(jid) ?? []) {
      if (!retained.has(turn.id)) inspections.delete(turn.id);
    }
    inspections.set(result.inspection.inputId, result.inspection);
    sessions.set(jid, result.turns);
    renderTurns();
    message.value = '';
    setQuote();
    const activity = [...new Set([...result.inspection.events.filter(event => event.kind === 'model').map(event => event.model), ...result.toolsUsed])];
    status.textContent = result.replies.length ? activity.join(' · ')
      : `No assistant reply${result.decision ? ' (' + result.decision + ')' : ''}. Try an AI trigger and allow time between calls.`;
  } catch (error) {
    status.textContent = error.message;
  } finally {
    busy = false;
    chat.disabled = search.disabled = message.disabled = false;
    $('send').disabled = !chat.value;
    message.focus();
  }
};

try {
  const response = await fetch('/api/chats');
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  chats = result;
  renderPicker();
  if (!chats.length) status.textContent = 'No chats are available.';
} catch (error) {
  status.textContent = error.message;
}
