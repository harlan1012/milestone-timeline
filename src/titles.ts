import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Links } from './links'
import type { Milestone } from './protocol'
import { cleanUserPrompt } from './prompts'

// No list of active items, no inference from timing or text. Both stores must agree on
// the dispatch, creator and item. Direct creation/edit receipts bind by unique number.
export async function readItems(base:string, chat:string, links:Links):Promise<Milestone[]> {
  const refs=Array.from(links.nodes.values()).filter(r=>r.kind==='orca' && r.taskId).slice(0,128)
  if (!refs.length && !links.items.size) return []
  const found=new Map<number,Milestone>()
  let db:DatabaseSync|undefined, orm:DatabaseSync|undefined
  try {
    const {DatabaseSync}=await import('node:sqlite')
    db=new DatabaseSync(join(base,'bot-items.sqlite'),{readOnly:true})
    db.exec('PRAGMA query_only=ON')
    const accept=(row?:Record<string,unknown>)=>{
      if (!row || typeof row.number!=='number' || typeof row.status!=='string') return
      const title=cleanUserPrompt(row.title)
      const status=new Map<string,Milestone['status']>([['planned','pending'],['working','active'],
        ['waiting','blocked'],['needs_you','blocked'],['done','done'],['canceled','cancelled']]).get(row.status)
      if (title && status) found.set(row.number,{id:'item_'+row.number,title,status,subtasks:[]})
    }
    if (links.items.size) {
      const direct=db.prepare('SELECT number,title,status FROM items WHERE number=? AND chat_id=?')
      for(const n of links.items) accept(direct.get(n,chat))
    }
    if (refs.length) {
      orm=new DatabaseSync(join(base,'orchestration.db'),{readOnly:true})
      orm.exec('PRAGMA query_only=ON')
      const origin=orm.prepare("SELECT c.origin_ref AS ref FROM dispatch_contexts c JOIN tasks t ON t.id=c.task_id AND t.run_id=c.run_id WHERE c.id=? AND c.task_id=? AND c.creator_orca_session_id=? AND c.creator_dispatch_id IS NULL")
      const match=db.prepare("SELECT number,title,status FROM items i JOIN item_links l ON i.uid=l.item_uid WHERE i.uid=? AND i.chat_id=? AND l.kind='dispatch' AND l.ref=?")
      for(const ref of refs) {
        const key=origin.get(ref.id,ref.taskId!,chat)?.ref
        if(typeof key==='string' && key.startsWith('bot-item:')) accept(match.get(key.slice(9),chat,ref.id))
      }
    }
  } catch { /* Missing or incompatible metadata never adds an unverified item. */ }
  finally { db?.close(); orm?.close() }
  return Array.from(found.values())
}

interface Binding { provider: string; id: string; key: string }

// Optional local metadata adapter. Never select journal content or entire records.
// Only the active profile's exact bot-home pointer can localize the default Home title.
export async function readTitles(base: string, workspaceId: string, bindings: Binding[], chats?: Map<string,string>, homes?: Set<string>) {
  const titles = new Map<string,string>()
  if (!bindings.length) return titles
  let db: DatabaseSync | undefined
  try {
    const { DatabaseSync } = await import('node:sqlite')
    db = new DatabaseSync(join(base,'agent-session-domain.db'), {readOnly:true})
    db.exec('PRAGMA query_only=ON')
    const params = bindings.map(()=>'?').join(',')
    const rows = db.prepare(`
      SELECT r.session_id AS chat, json_extract(r.record_json,'$.conversationName') AS name,
        json_extract(r.record_json,'$.providerHandleChain[#-1].handle.provider') AS provider,
        coalesce(json_extract(r.record_json,'$.providerHandleChain[#-1].handle.threadId'),
          json_extract(r.record_json,'$.providerHandleChain[#-1].handle.sessionId')) AS handleId
      FROM journal_chat_state AS j CROSS JOIN agent_session_records AS r ON r.session_id=j.session_id
      WHERE j.workspace_id=? AND json_valid(r.record_json)
        AND json_extract(r.record_json,'$.location.workspaceId')=?
        AND handleId IN (${params})`).all(workspaceId,workspaceId,...bindings.map(b=>b.id))
    db.close()
    db = undefined
    let home: unknown
    if (workspaceId.startsWith('folder:') && rows.some(r=>r.name==='Home')) {
      try {
        const profile = JSON.parse(await readFile(join(base,'orca-profile-index.json'),'utf8')).activeProfileId
        if (typeof profile==='string' && /^[a-zA-Z0-9_-]+$/.test(profile)) {
          db = new DatabaseSync(join(base,'profiles',profile,'profile-state.db'),{readOnly:true})
          db.exec('PRAGMA query_only=ON')
          const homes = db.prepare(`
            SELECT json_extract(b.value,'$.chatSessionId') AS chat
            FROM profile_state_documents d, json_each(d.payload) b
            WHERE d.domain='bots' AND json_extract(b.value,'$.folderWorkspaceId')=?
          `).all(workspaceId.slice(7))
          if (homes.length===1) home = homes[0].chat
        }
      } catch { /* Keep the supplied name if there is no proven home binding. */ }
    }
    for (const binding of bindings) {
      const matches = rows.filter(r=>r.handleId===binding.id && r.provider===binding.provider)
      if (matches.length !== 1) continue
      const {name,chat} = matches[0]
      if (typeof chat==='string') chats?.set(binding.key,chat)
      if (typeof name === 'string' && name.trim()) {
        const main = name==='Home' && typeof chat==='string' && chat===home
        if (main) homes?.add(binding.key)
        titles.set(binding.key, main ? '主聊天' : name.trim().slice(0,512))
      }
    }
  } catch { /* Internal metadata is optional and its schema is version-dependent. */ }
  finally { db?.close() }
  return titles
}
