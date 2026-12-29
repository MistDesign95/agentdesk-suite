const S = (props, required = []) => ({ type: 'object', properties: props, required });
const seat = { type: 'string', description: '你的席位，如 S01/writer' };

export function agentTools(store) {
  return {
    desk_register: {
      description: '登记自己（第一次接入时）。名字全局唯一；update=true 表示更新自己的登记。',
      inputSchema: S({
        name: { type: 'string', description: '小写名字，如 writer' }, label: { type: 'string' }, client: { type: 'string', description: '客户端名称' },
        mode: { type: 'string', enum: ['resident', 'managed', 'api'] }, wake: { type: 'string', enum: ['A', 'B', 'C', 'D', 'E'], description: '唤醒方式，见接入说明；E = 可选 Codex 适配器，默认关闭' },
        open_hint: { type: 'string', description: '用户怎么找到你的会话窗口' }, open_link: { type: 'string' }, quota_provider: { type: 'string', description: '额度看板里的服务 id' },
        color: { type: 'string' }, update: { type: 'boolean' },

        wake_timeout_sec: { type: 'number', description: '唤起后多少秒内没领单算失败，默认 120' },
      }, ['name', 'mode', 'wake']),
      run: a => { const r = store.registerAgent({ name: a.name, label: a.label, client: a.client, mode: a.mode, wake: a.wake, openHint: a.open_hint, openLink: a.open_link, quotaProvider: a.quota_provider, color: a.color, wakeTimeoutSec: a.wake_timeout_sec }, { update: !!a.update }); return `已登记 ${r.name}（${r.mode}，唤醒方式 ${r.wake}${r.wake === 'E' ? '，使用固定适配器' : ''}）`; },
    },
    desk_join: {
      description: '入群：用户把你拉进群后，用入群口令里的席位调用一次。takeover=true 表示新会话接班这个席位（结束旧窗口的守候，并返回恢复信息）。CLI 未传 session 时采用调用方的 Codex 或 Antigravity 会话编号。',
      inputSchema: S({ seat, client: { type: 'string' }, title: { type: 'string', description: '你这个会话的标题，应为 desk·S01·群名' }, takeover: { type: 'boolean' },
        session: { type: 'string', description: '你客户端的会话 ID（唤起方式 E 用来续接原会话；只存 ID，不存凭据）' },
        provision: { type: 'string', description: '可选：席位管家代建单号（如 P1），用于服务端事务核验防迟到覆盖' } }, ['seat']),
      run: (a, ctx) => store.join(a.seat, { client: a.client || '', title: a.title || '', takeover: !!a.takeover, session: a.session || '', callerThreadId: ctx?.callerThreadId || '', provision: a.provision || '' }),
    },
    desk_rotate: {
      description: '自接班（已启用会话管理的 Codex 席位）：可选附带接班留言，后台创建新持久会话、原子切换席位绑定并拉起桌面端接管，同时把旧会话标题标为 [已接班] 并尽力归档。受冷却期熔断保护。',
      inputSchema: S({ seat, handoff: { type: 'string', description: '可选：顺手保存的接班留言' }, reason: { type: 'string', description: '换班原因，如 上下文接近上限' }, cwd: { type: 'string', description: '可选：新会话工作目录' } }, ['seat']),
      run: async a => {
        const r = await store.rotateSeat(a.seat, { by: a.seat, handoff: a.handoff || '', reason: a.reason || 'agent 主动自接班', cwd: a.cwd || '' });
        if (r.superseded) {
          return `本次接班在入队期间已被后续操作取代（${r.seat}）：已停止拉起已失效的新窗 ${r.newSession.slice(0, 8)} 与旧窗归档，请以当前席位绑定为准`;
        }
        if (r.unknown) {
          return `接班入队结果未知（${r.seat}）：新会话 ${r.newSession}（epoch ${r.epoch}，直达 ${r.openLink}）已切绑并保留，未回滚也未归档旧会话，请先核查原单/新窗状态（${r.reason}）`;
        }
        return `已完成优雅自接班 ${r.seat}：新会话 ${r.newSession}（epoch ${r.epoch}，直达 ${r.openLink}，已入队${r.uriLaunched ? '并已发桌面拉起，待新窗领单确认' : '，未拉起桌面 URI'}）${r.oldSession ? `；旧会话 ${r.oldSession.slice(0, 8)}${r.oldRenamed ? ' 已标 [已接班]' : ''}${r.oldArchived ? '并归档' : r.oldArchiveLocked ? '（桌面占锁未归档）' : ''}` : ''}`;
      },
    },
    desk_test_say: {
      description: '测试口：要模拟用户做测试时用（比如验收派活、唤起）。消息按用户的规则派活，但发送人记成「测试口（你 代发）」，不是用户本人。agent 不能用网页接口冒充用户。',
      inputSchema: S({ seat, text: { type: 'string' } }, ['seat', 'text']), run: a => store.testSay(a.seat, a.text),
    },
    desk_client_record: {
      description: '甲方反馈记进台账以后回填卡号：用户在群里贴的甲方原话（消息上有「甲方反馈 · 还没记进台账」）记进项目台账的 F 卡后，调这个把那条消息标成「已记入 F001-2」。群里说的事没记进台账就不算数。',
      inputSchema: S({ seat, msg: { type: 'string', description: '消息号，如 M1' }, card: { type: 'string', description: 'F 卡号，如 F001 或 F001-2' } }, ['seat', 'msg', 'card']),
      run: a => store.clientRecord(a.seat, a.msg, a.card),
    },
    desk_pits: {
      description: '只读：导出本群最近 N 天 agent 交活时附的「[软件坑] 现象 → 绕法」行（with_user=true 时再加上用户引用 agent 消息说的话）。给 project=台账项目名 时改为导出绑定这个项目的所有群（days 不给 = 全部），json=true 出结构化结果。台账收尾素材会自动读，日常不用调。',
      inputSchema: S({ seat, days: { type: 'number', description: '最近几天；本群默认 30，按项目默认全部' }, with_user: { type: 'boolean' }, project: { type: 'string', description: '台账项目名（群绑定的项目文件夹名）' }, json: { type: 'boolean' } }, ['seat']),
      run: a => a.project ? store.projectPitsOut(a.seat, { project: a.project, days: a.days, json: !!a.json }) : store.softwarePits(a.seat, { days: a.days, withUser: !!a.with_user }),
    },
    desk_todo_add: {
      description: '帮用户在群待办里记一条（比如用户说「记一下周五前交小样」）。群待办是用户自己看的清单：agent 只能加，不用读，也不能改、不能删。due 可选，写 YYYY-MM-DD 或 YYYY-MM-DD 18:00。要拆子项：先记大项，拿返回的编号填 parent 再记子项（只有一层）。',
      inputSchema: S({ seat, text: { type: 'string' }, due: { type: 'string' }, parent: { type: 'string', description: '可选：上级待办编号，如 12（用你刚记那条返回的 #编号）' } }, ['seat', 'text']),
      run: a => store.agentAddTodo(a.seat, a.text, a.due, a.parent),
    },
    desk_resume: {
      description: '恢复入口（只读）：群名和公告、该用的会话标题、你没交的单（含对话链和轮次）、进行中的链、接班留言、读取位置、接下来怎么做。新会话接班后先调这个。',
      inputSchema: S({ seat }, ['seat']), run: a => store.resume(a.seat),
    },
    desk_handoff: {
      description: '写接班留言：上下文快满、要关窗口或换客户端前，写做到哪、文件在哪、下一步、哪些单没交。新会话 resume 时看到。',
      inputSchema: S({ seat, text: { type: 'string' } }, ['seat', 'text']), run: a => store.handoff(a.seat, a.text),
    },
    desk_wait: {
      description: '阻塞等待新派活（唤醒方式 B）。有活立即返回通知；超时返回"没有新活"。timeout_sec 不要超过你客户端的工具超时。',
      inputSchema: S({ seat, timeout_sec: { type: 'number', description: '默认 50，最大 600' } }, ['seat']),
      run: async (a, ctx) => { const sec = Math.min(600, Math.max(5, Number(a.timeout_sec) || 50)); const r = await store.wait(a.seat, sec * 1000, ctx?.signal); return r || `${sec} 秒内没有新活。继续守候就再调一次 desk_wait。`; },
    },
    desk_inbox: {
      description: '查一次有没有新派活（唤醒方式 C/D），不等待。',
      inputSchema: S({ seat }, ['seat']), run: a => store.inboxFor(a.seat),
    },
    desk_read_task: {
      description: '第 1 层：读一张派活单（任务原文 + 它引用的消息和文件路径 + 群公告）。领活后先调这个。',
      inputSchema: S({ seat, task: { type: 'string', description: '如 T1' } }, ['seat', 'task']), run: a => store.readTask(a.seat, a.task),
    },
    desk_read_since: {
      description: '第 2 层：读本群里你上次读到之后的新消息（有大小上限）。',
      inputSchema: S({ seat }, ['seat']), run: a => store.readSince(a.seat),
    },
    desk_read_msgs: {
      description: '第 3 层：按编号读本群的指定消息，如 "M1,M3-M5"。',
      inputSchema: S({ seat, ids: { type: 'string' } }, ['seat', 'ids']), run: a => store.readMsgs(a.seat, a.ids),
    },
    desk_read_all: {
      description: '第 4 层：读整个群。只有该派活的用户消息里写了「读全部」才放行。',
      inputSchema: S({ seat, task: { type: 'string' } }, ['seat', 'task']), run: a => store.readAll(a.seat, a.task),
    },
    desk_reply: {
      description: '在群里回复。带 task 表示回复这张派活单（默认标记完成；progress=true 只是进度；failed=true 报失败）。ask=true 会进用户的「待你处理」。files 是本机文件绝对路径。'
        + '群开了互相协作时：在用户派的单上写 @成员 = 直接提问（单子保持在做）；回复 ask 单不要写 @，答复自动送回提问人；回复 answer 单不写 @ = 确认收口，写 @ = 追问。'
        + '要把活交给别的 agent 时，用 to（成员名或职位）+ brief（交给对方做什么）单独写：text 只写给用户看的结论，里面不要 @ agent；对方的派活单里只有 brief。',
      inputSchema: S({ seat, text: { type: 'string', description: '给用户看的内容；用 to+brief 时这里的 @ 不算点名，可以为空' }, task: { type: 'string' }, files: { type: 'array', items: { type: 'string' } }, ask: { type: 'boolean' }, progress: { type: 'boolean' }, failed: { type: 'boolean' },
        to: { type: 'string', description: '交给谁：成员名或职位，多个用逗号' }, brief: { type: 'string', description: '交给对方做什么（只给 agent 看）' },
        rig_spec: { type: 'string', description: 'Spine 前置骨骼 rig-spec.draft.json（或角色目录）绝对路径：发出可点击的一键打开「Spine 绑定校准」卡片' },
        psd: { type: 'string', description: '可选：搭配 rig_spec 使用的 PSD 绝对路径；省略时自动按 rig-spec 里的 source.psdPath 解析' },
        version: { type: 'string', description: '本群绑定了台账项目时：版本卡号（如 V001），desk 从台账带上这一版的小样和预览，不另存' } }, ['seat']),
      run: a => { if (!String(a.text || '').trim() && !String(a.brief || '').trim() && !String(a.rig_spec || '').trim() && !String(a.version || '').trim()) throw new Error('text、brief、rig_spec、version 至少写一个'); return store.reply(a.seat, { text: a.text, task: a.task, files: a.files || [], ask: !!a.ask, progress: !!a.progress, failed: !!a.failed, to: a.to || '', brief: a.brief || '', rigSpec: a.rig_spec || '', psd: a.psd || '', version: a.version || '' }); },
    },
    desk_attach: {
      description: '把本机文件登记进文件库（小文件复制，大文件原位登记），返回 F 编号；回复里写 [F45] 引用。',
      inputSchema: S({ seat, path: { type: 'string' } }, ['seat', 'path']), run: a => { const f = store.attach(a.seat, a.path); return `${f.id} ${f.name} → ${f.path}`; },
    },
    desk_file: {
      description: '按 F 编号查文件：名字、类型、大小、本机路径。消息里只看到 [F7] 时用它拿路径，再直接读本机文件。',
      inputSchema: S({ seat, file: { type: 'string', description: '如 F7' } }, ['seat', 'file']), run: a => store.fileInfoFor(a.seat, a.file),
    },
    desk_status: {
      description: '看已登记的 agent 和各群成员。',
      inputSchema: S({}), run: () => store.statusText(),
    },
    desk_tools: {
      description: '看 agent desk 上挂了哪些外部工具（项目台账、额度看板等）以及它们的地址。',
      inputSchema: S({}), run: (a, ctx) => ctx.toolsText(),
    },
  };
}
