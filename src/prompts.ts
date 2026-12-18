// Grok can send these in separate text blocks ahead of the human request.
const grokContext = new Set([
  'available_subagent_types', 'user_info', 'project_layout', 'always_applied_workspace_rules',
  'agent_requestable_workspace_rules', 'user_rules', 'agent_skills', 'available_skills',
  'cloud_instructions', 'cloud_task_instructions', 'open_and_recently_viewed_files',
  'instructions_update', 'mcp_instructions', 'mcp_file_system', 'mcp_file_system_servers',
  'git_status', 'agent_transcripts', 'cursor_rules_context', 'attached_files',
  'system_notification', 'task_notification', 'agent_notification'
])

// Only allowlisted names reach the regex. An inner close cannot end a truncated outer block.
function afterGrokContext(text: string, name: string): string {
  const tags = new RegExp('<(/?)'+name+'(?:\\s[^<>]*|/)?>','ig')
  let depth = 0
  let match
  while ((match = tags.exec(text))) {
    if (!depth && (match.index || match[1])) return ''
    if (match[1]) depth--
    else if (!match[0].endsWith('/>')) depth++
    if (!depth) return text.slice(tags.lastIndex).trimStart()
  }
  return ''
}

// Consume only leading host envelopes. Once the request starts, operators and examples are literal.
export function cleanUserPrompt(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  let text = raw.trim()
  let orca = false
  let privateBody=false
  let envelopes=0
  while (text) {
    if (++envelopes>128) return ''
    // Standing instructions may be unquoted. Only a new host boundary can end them.
    if (/^\[Your (?:SOUL\.md was updated|MEMORY\.md changed)\b/i.test(text)) {
      const header=/^\[Your (?:SOUL\.md was updated|MEMORY\.md changed)[^\]\r\n]*\]\s*/i.exec(text)
      if (!header) return ''
      orca=true
      privateBody=true
      const body=text.slice(header[0].length)
      const next=body.search(/^(?:\[Your (?:SOUL\.md was updated|MEMORY\.md changed)\b|\[Orca:)/im)
      if (body.startsWith('<<<')) { text=body; continue }
      if (next<0) return ''
      text=body.slice(next)
      continue
    }
    if (/^\[Orca:/i.test(text)) {
      orca = true
      let end = text.indexOf(']')
      // Some host notices contain a quoted block *inside* the brackets, including Markdown checkboxes.
      const embedded=text.search(/\n[ \t]*<<<[ \t]*\r?\n/)
      if (embedded>=0 && (end<0 || embedded<end)) {
        const tail=text.indexOf('\n>>>',embedded)
        if (tail<0) return ''
        end=text.indexOf(']',tail+4)
        privateBody=false
      }
      if (end < 0) return ''
      text = text.slice(end + 1).trimStart()
      continue
    }
    if (orca && text.startsWith('<<<')) {
      privateBody=false
      // A missing terminator leaves everything after it private.
      const inline = text.indexOf('>>>',3)
      if (inline>=0 && !text.slice(0,inline).includes('\n')) {
        text=text.slice(inline+3).trimStart()
        continue
      }
      const delimiter=/\n[ \t]*(<<<[ \t]*(?=\r?\n)|>>>(?!>))/g
      let depth=1
      let match
      while ((match=delimiter.exec(text))) {
        if (match[1].startsWith('<<<')) depth++
        else if (--depth===0) break
      }
      if (depth) return ''
      text=text.slice(delimiter.lastIndex).trimStart()
      continue
    }
    if (privateBody) return ''
    if (/^You are responding in the shared group\b/i.test(text)) {
      const end=text.lastIndexOf('</quoted_room_history>')
      if (end<0) return ''
      const tail=text.slice(end+'</quoted_room_history>'.length).trimStart()
      const label=tail.match(/^(?:[^\n]+ mentioned you with @[^\n]+ asking you to take a turn\.\s*)?Original human instruction \(room message [^)\r\n]+\):\s*/i)
      if (!label) return ''
      text=tail.slice(label[0].length).trimStart()
      continue
    }
    const grok = /^<\/?([\w-]+)(?=[\s/>]|$)/.exec(text)?.[1].toLowerCase()
    if (grok && grokContext.has(grok)) {
      text = afterGrokContext(text, grok)
      continue
    }
    const tag = text.match(/^<(quoted_room_history|environment_context|permissions instructions|INSTRUCTIONS|system|developer|tool_result|system[_-]reminder|timestamp|collaboration_mode|user_instructions|context|subagent_notification|task-notification|turn_aborted)(?:\s[^>]*)?>/i)
    if (tag) {
      const close = '</'+tag[1].toLowerCase()+'>'
      const end = text.toLowerCase().indexOf(close)
      if (end < 0) return ''
      text = text.slice(end+close.length).trimStart()
      continue
    }
    if (/^<user_query>/i.test(text)) {
      // A trailing reminder may follow the query. Keep examples inside its outer pair.
      text = (/^<user_query>([\s\S]*)<\/user_query>/i.exec(text)?.[1] ?? text.slice(12)).trim()
      continue
    }
    break
  }
  if (/^(?:\(Attached images only\.\)|# AGENTS\.md instructions|You are working inside Orca|[─━-]{3,}\s*From:|\[Agent mail\b|=== (?:AFTER YOU SEND|CLI COMMANDS|SUB-DISPATCH)|<\/?(?:system|developer|tool_result|local-command|command-name|task-notification|turn_aborted|collaboration_mode|subagent_notification|user_instructions)\b)/i.test(text)) return ''
  const first = text.split(/[\r\n]/,1)[0].trim()
  return /^(?:<<<|>>>)$/.test(first) ? '' : first.slice(0,512)
}

export function workerPrompt(raw: string) {
  if (!/^You are working inside Orca[^\n]*dispatched worker/i.test(raw.trimStart())) return
  const cut = /^=== TASK ===\s*$/m.exec(raw)
  if (!cut) return
  const header = raw.slice(0,cut.index)
  const task = header.match(/^Your task ID is:\s*(task_[\w-]+)/m)?.[1]
  const child = header.match(/^Your Orca session ID is:\s*orca_session_id:([\w-]+)/m)?.[1]
  const parent = header.match(/^Your coordinator's Orca session ID is:\s*orca_session_id:([\w-]+)/m)?.[1]
  const dispatch = header.match(/--dispatch-id\s+(ctx_[\w-]+)/)?.[1]
  if (task && child && parent && dispatch) {
    const title=cleanUserPrompt(raw.slice(cut.index+cut[0].length))
    return {task,child,parent,dispatch,title:title || '派发任务',implicitTitle:!title}
  }
}
