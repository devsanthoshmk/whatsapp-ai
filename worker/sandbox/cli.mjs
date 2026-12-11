const base = `http://127.0.0.1:${process.env.WHATSAPP_SANDBOX_PORT || 8788}`;
const [action, target = '', ...args] = process.argv.slice(2);

async function call(path, body) {
  const response = await fetch(base + path, body ? {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-whatsapp-sandbox': 'local' },
    body: JSON.stringify(body),
  } : undefined);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

try {
  if (!['chats', 'send', 'reply'].includes(action)) {
    throw new Error('Usage: chats [name] | send <chat> <message> | reply <chat> <message-id> <message>');
  }
  const all = await call('/api/chats');
  const exact = all.filter(chat => chat.jid === target || chat.name.toLowerCase() === target.toLowerCase());
  const matches = exact.length ? exact : all.filter(chat => chat.name.toLowerCase().includes(target.toLowerCase()));
  if (action === 'chats') {
    console.log(JSON.stringify(matches, null, 2));
  } else {
    if (matches.length !== 1) throw new Error(matches.length
      ? `Use an exact chat ID: ${matches.map(chat => chat.jid).join(', ')}` : 'No matching archived chat.');
    const sessionId = process.env.WHATSAPP_SANDBOX_SESSION || (action === 'send' ? 'default' : '');
    if (!sessionId) throw new Error('Set WHATSAPP_SANDBOX_SESSION to the session ID from the original send.');
    const replyTo = action === 'reply' ? args.shift() : undefined;
    if (action === 'reply' && !replyTo) throw new Error('Pass the simulated message ID to quote.');
    const result = await call('/api/send', { jid: matches[0].jid, sessionId: `cli_${sessionId}`, text: args.join(' '), replyTo });
    console.log(JSON.stringify({ sessionId, input: result.inspection.inputId,
      replies: result.replies, inspection: result.inspection, toolsUsed: result.toolsUsed, decision: result.decision }, null, 2));
  }
} catch (error) {
  console.error(error.cause?.code === 'ECONNREFUSED' ? 'Start the local sandbox server first.' : error.message);
  process.exitCode = 1;
}
