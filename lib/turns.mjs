const synthetic = /^(?:<\/?(?:system-reminder|local-command(?:-caveat|-stdout|-stderr)?|command-name|command-message|command-args|task-notification|user-prompt-submit-hook|environment_context|permissions instructions|collaboration|skills_instructions|subagent_notification)\b|# AGENTS\.md instructions\b|\[Request interrupted by user)/i;
const humanText = (text) => typeof text === 'string' && text.trim() && !synthetic.test(text.trim());

export function firstPromptLine(content) {
  const text = Array.isArray(content)
    ? content.find((item) => ['text', 'input_text'].includes(item?.type) && humanText(item.text))?.text : content;
  if (!humanText(text)) return null;
  const first = text.trim().split(/[\r\n]/, 1)[0].replace(/[\p{Cc}\p{Cf}]/gu, '');
  const characters = [];
  for (const character of first) {
    characters.push(character);
    if (characters.length === 80) break;
  }
  return characters.join('') || null;
}

export function isClaudePrompt(row) {
  return row.type === 'user' && !row.isMeta && !row.isCompactSummary && !row.isSidechain && !row.toolUseResult
    && !row.message?.content?.some?.((item) => item?.type === 'tool_result');
}

function humanContent(content) {
  if (!Array.isArray(content)) return humanText(content);
  return content.some((item) => ['image', 'input_image', 'document'].includes(item?.type)
    || (['text', 'input_text'].includes(item?.type) && humanText(item.text)));
}

export function trackTurns(end) {
  const sessions = new Map();
  function session(id) {
    if (!sessions.has(id)) sessions.set(id, { starts: [], messages: [], fallback: [] });
    return sessions.get(id);
  }
  const included = (time) => Number.isFinite(time) && time < end;

  function claude(row, id, parent, time, seq) {
    if (!included(time)) return;
    const ctx = session(id);
    if (id !== parent || !isClaudePrompt(row)) return;
    const content = row.message?.content;
    if (humanContent(content)) ctx.messages.push({ time, seq, key: row.uuid });
  }

  function codex(row, id, time, seq) {
    if (!included(time)) return;
    const ctx = session(id);
    const data = row.payload;
    if (row.type === 'event_msg') {
      if (data.type === 'task_started' || data.type === 'turn_started') ctx.starts.push({ time, seq, key: data.turn_id });
      if (data.type === 'user_message') ctx.messages.push({ time, seq, key: data.turn_id });
    }
    if (row.type === 'response_item' && data.type === 'message' && data.role === 'user' && humanContent(data.content)) {
      ctx.fallback.push({ time, seq });
    }
  }

  function preceding(turns, time, seq) {
    let low = 0;
    let high = turns.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const turn = turns[middle];
      if (turn.time < time || (turn.time === time && turn.seq <= seq)) low = middle + 1;
      else high = middle;
    }
    return low - 1;
  }

  function assign() {
    for (const ctx of sessions.values()) {
      const markers = ctx.starts.length ? ctx.starts : ctx.messages.length ? ctx.messages : ctx.fallback;
      ctx.turns = [];
      const seen = new Set();
      for (const marker of markers.sort((a, b) => a.time - b.time || a.seq - b.seq)) {
        if (marker.key && seen.has(marker.key)) continue;
        if (marker.key) seen.add(marker.key);
        ctx.turns.push(marker);
      }
    }
    return (id, time, seq) => {
      const ctx = sessions.get(id);
      return ctx ? preceding(ctx.turns, time, seq) + 1 : 0;
    };
  }

  return { claude, codex, assign };
}
