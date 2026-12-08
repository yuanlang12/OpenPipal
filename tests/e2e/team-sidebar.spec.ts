import { test, expect, Page } from '@playwright/test'

const ARTIFACTS_DIR = 'tests/artifacts/team-sidebar'

/**
 * 项目（代码里叫 team）的界面（纯 view 层，mock window.api）。新形态见 src/shared/team-thread.ts；
 * 2026-12-01 起项目里只有一个 AI：在主对话里协调、自己把每条任务做完，没有成员和组长。
 *  1. 左栏：一个项目一个入口——点项目进它的主对话，任务不在左栏列；有频道的项目点开是频道。状态点：有任务等你 = 红点，有任务在做 = 转圈
 *  2. 对话旁边那一列是总览：主对话一行，任务按 等你处理 / 可以验收 / 进行中 / 已完成 分组，另一页是资料库；齿轮进项目设置
 *  3. 点任务：对话区换成那条任务，徽标带"回主对话"；任务正在跑时底部是现场（主对话交来的话 + 走到哪一步 + 停下）
 *  4. 主对话里任务发回的汇报画成卡，能直接打开任务；主对话不摆成果卡
 *  5. 我的 Pal 页的项目分组、新建项目；空项目的主对话先请主人说说它是做什么的
 */
const MOCK_API = `
window.__mockBus = { listeners: {}, on(e, fn){ (this.listeners[e]=this.listeners[e]||[]).push(fn); return () => {} }, emit(e, ...args){ (this.listeners[e]||[]).forEach(fn => fn(...args)) } };
const ROLE = { name: 'general', displayName: 'OpenPipal', icon: '✦' };
const BUILTINS = [
  { id: 'general', kind: 'builtin', builtin: true, name: 'OpenPipal', icon: '✦', category: 'general' },
];
const WORKSPACES = [
  { id: 'ws-1', name: '备课 Pal', icon: '📐', description: '写教案', createdAt: 1, updatedAt: 1, memoryCount: 1, skillCount: 0, taskCount: 0 },
  { id: 'ws-2', name: '文案 Pal', icon: '✍️', description: '写小红书文案', createdAt: 1, updatedAt: 1, memoryCount: 0, skillCount: 0, taskCount: 0 },
  { id: 'ws-3', name: '出题 Pal', icon: '📝', description: '出练习题', createdAt: 1, updatedAt: 1, memoryCount: 0, skillCount: 0, taskCount: 0 },
  { id: 'ws-4', name: '批改 Pal', icon: '✅', description: '批作业', createdAt: 1, updatedAt: 1, memoryCount: 0, skillCount: 0, taskCount: 0 },
];
const TEAMS = [
  { id: 'a1a1a1a1-0000-4000-8000-000000000001', name: '教研组', tier: 'auto', channels: ['备课', '批改', '家长沟通'], createdAt: 1, updatedAt: 3 },
  { id: 'b2b2b2b2-0000-4000-8000-000000000002', name: '小红书运营', tier: 'auto', channels: [], createdAt: 1, updatedAt: 2 },
];
const T1 = TEAMS[0].id; const T2 = TEAMS[1].id;
// 章程只在项目详情（getTeam）里有，列表里没有；新建的项目章程是空的
const CHARTERS = {};
CHARTERS[T1] = '我们是语文教研组。教案按 2022 新课标写，练习题先出后审。';
CHARTERS[T2] = '我们做小红书账号的日常运营：选题、文案、封面。';
window.__TEAMS = TEAMS; window.__WORKSPACES = WORKSPACES;
const now = Date.now(); const H = 3600000; const D = 24 * H;
const CONVERSATIONS = [
  // 教研组这三条是老话题（2026-11-14 之前人直接开的，那时还挂着组长的 Pal）：并进总览算已完成
  { id: 'c1', title: '周三公开课教案改新课标', role: 'general', workspaceId: 'ws-1', teamId: T1, channel: '备课', createdAt: now - 60000, updatedAt: now - 60000, messageCount: 4 },
  { id: 'c4', title: '整理会议纪要', role: 'general', createdAt: now - H, updatedAt: now - H, messageCount: 6 },
  { id: 'c2', title: '单元测验出题', role: 'general', workspaceId: 'ws-1', teamId: T1, channel: '备课', createdAt: now - 2 * H, updatedAt: now - 2 * H, messageCount: 9 },
  { id: 'c3', title: '家长会通知', role: 'general', workspaceId: 'ws-1', teamId: T1, channel: '家长沟通', createdAt: now - 5 * H, updatedAt: now - 5 * H, messageCount: 2 },
  { id: 'c5', title: '期中复习计划', role: 'general', createdAt: now - D, updatedAt: now - D - 1000, messageCount: 14 },
  { id: 'c6', title: '五天前的对话', role: 'general', createdAt: now - 5 * D, updatedAt: now - 5 * D, messageCount: 3 },
  { id: 'c7', title: '一个月前的对话', role: 'general', createdAt: now - 30 * D, updatedAt: now - 30 * D, messageCount: 3 },
  // 小红书运营：一条主对话 + 它开出来的任务（项目对话不挂 Pal）
  { id: 'm2', title: '小红书运营', role: 'general', teamId: T2, createdAt: now - 3 * D, updatedAt: now - 30000, messageCount: 4, config: { teamMain: true } },
  { id: 't-wait', title: '发布账号登录', role: 'general', teamId: T2, createdAt: now - 2 * H, updatedAt: now - 40 * 60000, messageCount: 5, config: { teamThread: { parent: 'm2', folder: '/tmp/teams/' + T2 + '/shared/发布账号登录-aaaa', outcome: 'blocked' } } },
  { id: 't-review', title: '五一出游选题十条', role: 'general', teamId: T2, createdAt: now - 3 * H, updatedAt: now - 20 * 60000, messageCount: 12, config: { teamThread: { parent: 'm2', folder: '/tmp/teams/' + T2 + '/shared/五一出游选题十条-bbbb', outcome: 'reported' } } },
  { id: 't-work', title: '封面图三版', role: 'general', teamId: T2, createdAt: now - 10 * 60000, updatedAt: now - 10 * 60000, messageCount: 0, config: { teamThread: { parent: 'm2', folder: '/tmp/teams/' + T2 + '/shared/封面图三版-cccc' } } },
  { id: 't-done', title: '账号简介改写', role: 'general', teamId: T2, createdAt: now - 2 * D, updatedAt: now - 2 * D, messageCount: 8, config: { teamThread: { parent: 'm2', outcome: 'reported', resolvedAt: now - D } } },
];
const THREADS = {};
THREADS[T2 + '\\n'] = [
  { id: 't-wait', title: '发布账号登录', group: 'waiting', note: '需要小红书的登录账号', updatedAt: now - 40 * 60000, folder: '/tmp/teams/' + T2 + '/shared/发布账号登录-aaaa' },
  { id: 't-review', title: '五一出游选题十条', group: 'review', note: '十条选题写好了，每条带标题和三句钩子', updatedAt: now - 20 * 60000, folder: '/tmp/teams/' + T2 + '/shared/五一出游选题十条-bbbb' },
  { id: 't-work', title: '封面图三版', group: 'working', updatedAt: now - 10 * 60000, folder: '/tmp/teams/' + T2 + '/shared/封面图三版-cccc',
    live: { startedAt: now - 9 * 60000, brief: '给五一出游那篇做三版封面图：清新、撞色、手写体各一版，尺寸 3:4。', count: 7, steps: [{ text: '先把选题里那篇的调性读一遍，再出第一版。' }, { tool: 'read', path: '/x/选题.md' }, { tool: 'write', path: '/x/cover-1.html' }, { tool: 'render_artifact' }] } },
  { id: 't-done', title: '账号简介改写', group: 'resolved', note: '简介改成了三行', updatedAt: now - 2 * D },
];
THREADS[T1 + '\\n备课'] = [
  { id: 'c1', title: '周三公开课教案改新课标', group: 'resolved', updatedAt: now - 60000, legacy: true },
  { id: 'c2', title: '单元测验出题', group: 'resolved', updatedAt: now - 2 * H, legacy: true },
];
window.__THREADS = THREADS;
const OUTPUTS = [
  { rel: '五一出游选题十条-bbbb/选题十条.docx', size: 18000, mtime: now - 20 * 60000, path: '/tmp/teams/' + T2 + '/shared/五一出游选题十条-bbbb/选题十条.docx' },
  { rel: '五一出游选题十条-bbbb/ACCEPTANCE.md', size: 300, mtime: now - 30 * 60000, path: '/tmp/teams/' + T2 + '/shared/五一出游选题十条-bbbb/ACCEPTANCE.md' },
  { rel: '封面图三版-cccc/index.html', size: 4200, mtime: now - 60000, path: '/tmp/teams/' + T2 + '/shared/封面图三版-cccc/index.html', title: '五一出游封面三版' },
  { rel: '封面图三版-cccc/cover-1.png', size: 90000, mtime: now - 60000, path: '/tmp/teams/' + T2 + '/shared/封面图三版-cccc/cover-1.png' },
];
const REPORT_TAIL = '（以上是任务自己发回来的汇报，不是主人的话。对照主人要的东西看：够了就用几句话把结果告诉主人；还差的用 team_thread 的 send 发回那条任务说清差什么；卡在主人身上的就问主人。）';
const BRIEF_TAIL = '（这条任务由你负责到底，主人不在这里盯着。成果放进任务文件夹 /tmp/x（共享文件夹里别的东西可以读，别的任务的文件不要改）。做完后最后一条回复就是发回主对话的汇报：做成了什么、成果在哪、哪些没做。卡在只有主人能给的东西上（账号、素材、决定），最后一条回复的第一行写 BLOCKED: 加上你要什么。）';
const MESSAGES = {
  m2: [
    { id: 'u1', role: 'user', content: '五一要发一篇出游攻略：先出十条选题，再做三版封面。发布要用的账号我晚点给。', timestamp: now - 3 * H },
    { id: 's1', role: 'tool', toolName: 'team_thread', toolCallId: 'k1', content: '已开任务', timestamp: now - 3 * H + 5000, toolArgs: JSON.stringify({ startedThread: { id: 't-review', title: '五一出游选题十条' } }) },
    { id: 's2', role: 'tool', toolName: 'team_thread', toolCallId: 'k2', content: '已开任务', timestamp: now - 3 * H + 8000, toolArgs: JSON.stringify({ startedThread: { id: 't-work', title: '封面图三版' } }) },
    { id: 's3', role: 'tool', toolName: 'team_thread', toolCallId: 'k3', content: '已开任务', timestamp: now - 3 * H + 11000, toolArgs: JSON.stringify({ startedThread: { id: 't-wait', title: '发布账号登录' } }) },
    { id: 'a1', role: 'assistant', content: '开了三条任务，做完会回来汇报。', timestamp: now - 3 * H + 20000 },
    // 第二段是 2026-12-01 之前的老格式（标题和结果之间夹着成员名）：照样拆得开，成员名不上屏
    { id: 'r1', role: 'user', messageKind: 'thread-report', timestamp: now - 20 * 60000, content:
      '[任务汇报 · 五一出游选题十条 · 做完了 · 任务 id t-review]\\n十条选题写好了，每条带标题和三句钩子，放在任务文件夹的「选题十条.docx」。\\n\\n逐条验收：10 条都过了「标题不超过 20 字」「不出现具体价格」两条。\\n这一版没做：配图建议。\\n\\n[任务汇报 · 发布账号登录 · 文案 Pal · 卡住了，等主人 · 任务 id t-wait]\\nBLOCKED: 需要小红书的登录账号\\n发布页已经打开，停在登录这一步。\\n\\n' + REPORT_TAIL },
    { id: 'a2', role: 'assistant', content: '选题十条做好了，在「五一出游选题十条」这条任务里可以打开文档；这一版没做配图建议。\\n\\n发布那条卡在登录：需要你给一下小红书的账号，或者你自己登录一次。', timestamp: now - 19 * 60000 },
  ],
  't-review': [
    { id: 'b1', role: 'user', messageKind: 'thread-brief', timestamp: now - 3 * H, content: '[主对话交来的任务 · 五一出游选题十条]\\n主人原话：五一要发一篇出游攻略，先出十条选题。\\n要交：十条选题，每条带标题和三句钩子，写成一份文档。\\n' + BRIEF_TAIL },
    { id: 'b2', role: 'assistant', content: '十条选题写好了，每条带标题和三句钩子，放在任务文件夹的「选题十条.docx」。\\n\\n逐条验收：10 条都过了「标题不超过 20 字」「不出现具体价格」两条。\\n这一版没做：配图建议。', timestamp: now - 20 * 60000 },
  ],
};
window.__apiCalls = [];
window.__TEAM_MD = {}; window.__teamMdWrites = [];
const mainOf = (teamId, channel) => CONVERSATIONS.find(c => c.teamId === teamId && (c.channel || '') === (channel || '') && c.config && c.config.teamMain);
window.api = {
  getLocaleState: async () => ({ preference: 'zh-CN', locale: 'zh-CN' }),
  sendChat: () => {}, abortChat: () => {},
  onStreamChunk: () => () => {}, onStreamEnd: () => () => {},
  onTextFlush: () => () => {}, onToolStart: () => () => {}, onToolEnd: () => () => {},
  onToolProgress: () => () => {}, onAskUser: () => () => {}, onQuestionsV2: () => () => {},
  onArtifact: () => () => {}, onArtifactDelta: () => () => {}, onArtifactComplete: () => () => {},
  onVisualizer: () => () => {}, onVisualizerDelta: () => () => {}, onMcpAppInline: () => () => {},
  onTargetStatus: () => () => {}, onAppChanged: () => () => {}, onMemoryUpdated: () => () => {},
  onTeamChanged: (fn) => window.__mockBus.on('team:changed', fn),
  onConvTitleUpdated: () => () => {}, onInlinePermission: () => () => {}, onPermissionRequest: () => () => {},
  onThinking: () => () => {}, onThinkingEnd: () => () => {},
  respondPermission: () => {}, pasteToTarget: async () => ({ success: true }), hasApiKey: async () => ({ hasKey: true }),
  getRoleInitState: async () => ({ hasRole: true, role: ROLE }),
  getAllRoles: async () => [ROLE], getCurrentRole: async () => ROLE, switchRole: async () => ROLE,
  listConversations: async () => CONVERSATIONS,
  createConversation: async (role, title, agentId, workspaceId, team) => {
    const conv = { id: 'conv-new', title: title || '新对话', role, agentId, workspaceId: team ? undefined : workspaceId, teamId: team?.teamId, channel: team?.channel, createdAt: Date.now(), updatedAt: Date.now(), messageCount: 0 };
    CONVERSATIONS.unshift(conv);
    return conv;
  },
  getConversationMessages: async (id) => MESSAGES[id] || [],
  onPeerTurn: (fn) => window.__mockBus.on('peer-turn', fn),
  ensureTeamMain: async (teamId, channel) => {
    window.__apiCalls.push(['ensureTeamMain', teamId, channel]);
    const team = TEAMS.find(t => t.id === teamId); if (!team) return { ok: false, error: '项目不存在' };
    let main = mainOf(teamId, channel);
    if (!main) { main = { id: 'main-' + teamId.slice(0, 4) + (channel ? '-' + channel : ''), title: team.name, role: 'general', teamId, channel, createdAt: Date.now(), updatedAt: Date.now(), messageCount: 0, config: { teamMain: true } }; CONVERSATIONS.unshift(main); }
    return { ok: true, conversationId: main.id };
  },
  listTeamThreads: async (teamId, channel) => JSON.parse(JSON.stringify(THREADS[teamId + '\\n' + (channel || '')] || [])), // 真的 IPC 每次给的都是新对象
  resolveTeamThread: async (threadId, resolved) => {
    window.__apiCalls.push(['resolveTeamThread', threadId, resolved]);
    for (const key of Object.keys(THREADS)) for (const t of THREADS[key]) if (t.id === threadId) { t.group = resolved === false ? 'review' : 'resolved'; window.__mockBus.emit('team:changed', key.split('\\n')[0]); }
    return { ok: true };
  },
  stopTeamThread: async (threadId) => {
    window.__apiCalls.push(['stopTeamThread', threadId]);
    for (const key of Object.keys(THREADS)) for (const t of THREADS[key]) if (t.id === threadId) { t.group = 'waiting'; t.note = '这一轮被停下了'; delete t.live; window.__mockBus.emit('team:changed', key.split('\\n')[0]); }
    return { ok: true };
  },
  // 用量：做完的两条各花了一点，正在做的那条还没记到；主对话也算
  getUsageByConversation: async (ids) => Object.fromEntries(ids.map(id => [id, ({
    m2: { tokens: 21400, cost: 0, calls: 6, models: [{ model: '内置模型', tokens: 21400, builtin: true }] },
    't-review': { tokens: 184300, cost: 0, calls: 31, models: [{ model: 'deepseek-flash', tokens: 150000 }, { model: '内置模型', tokens: 34300, builtin: true }] },
    't-wait': { tokens: 47000, cost: 0, calls: 9, models: [{ model: 'deepseek-flash', tokens: 47000 }] }
  })[id] || { tokens: 0, cost: 0, calls: 0, models: [] }])),
  listTasks: async () => [
    { id: 'task-retro', name: '每周复盘', enabled: true, teamId: T2, trigger: { type: 'schedule', schedule: { type: 'fixed', time: '09:00', days: ['mon'] } }, prompt: '每周复盘', conversationMode: 'per-run', createdAt: 1, updatedAt: 1 },
    { id: 'task-digest', name: '周五发本周选题汇总', enabled: false, teamId: T2, trigger: { type: 'schedule', schedule: { type: 'fixed', time: '17:00', days: ['fri'] } }, prompt: '汇总', conversationMode: 'per-run', createdAt: 1, updatedAt: 1 },
    { id: 'task-other', name: '别的项目的任务', enabled: true, teamId: 'someone-else', trigger: { type: 'schedule', schedule: { type: 'fixed', time: '08:00', days: [] } }, prompt: 'x', conversationMode: 'per-run', createdAt: 1, updatedAt: 1 },
  ],
  // outsideTasks：主对话的成果卡只要不在任何任务文件夹里的（主进程按任务记录排除）；这里的成果全在任务文件夹里
  listTeamOutputs: async (teamId, since, until, paths, within, outsideTasks) => teamId === T2 && !outsideTasks ? OUTPUTS.filter(o => !within || o.path.startsWith(within + '/')) : [],
  replaceMessages: async () => {}, appendMessages: async () => {}, deleteConversation: async () => {},
  getAppSettings: async () => ({ detected: [], disabled: [], browsers: [] }), setDisabledApps: async () => {},
  getModelConfig: async () => ({ provider: 'openai', baseUrl: '', apiKey: '', model: '' }), saveModelConfig: async () => {},
  getModelConfigFull: async () => ({ provider: 'openai', baseUrl: '', apiKey: '', model: '' }),
  isCustomConfig: async () => ({ isCustom: false }), getAvailableModels: async () => [],
  testConnection: async () => ({ ok: true }), getProviders: async () => ({}), clearModelConfig: async () => {},
  getMemoryConfig: async () => ({ enabled: true }), setMemoryConfig: async () => {},
  getVersion: async () => '0.0.0-test', getAgents: async () => [], listSkills: async () => [],
  listAgents: async () => [...BUILTINS, ...WORKSPACES.map(w => ({ id: w.id, kind: 'pal', builtin: false, name: w.name, icon: w.icon, description: w.description }))],
  listAgentWorkspaces: async () => WORKSPACES, listAgentTemplates: async () => [],
  listTeams: async () => [...TEAMS],
  getTeam: async (id) => {
    const team = TEAMS.find(t => t.id === id); if (!team) return null;
    const charter = CHARTERS[id] || '';
    return { ...team, teamMd: window.__TEAM_MD[id] || ('---\\nname: ' + team.name + '\\ntier: auto\\n---\\n\\n' + (charter ? charter + '\\n' : '')), charter, dir: '/tmp/teams/' + id, sharedDir: '/tmp/teams/' + id + '/shared',
      memories: [{ name: '家长沟通不提分数', content: '---\\ndescription: 家长群里不说具体分数\\n---\\n\\n年级组定的。' }],
      rules: ['no-scores.ts'], sharedFiles: ['周三公开课-v2.md', '课堂练习.md'], tasks: [] };
  },
  // 新建项目：主进程只建项目目录（叫「新项目」、章程空着），不造 Pal
  foundTeam: async () => { window.__foundCalls = (window.__foundCalls || 0) + 1; const team = { id: 'c3c3c3c3-0000-4000-8000-000000000003', name: '新项目', tier: 'auto', channels: [], createdAt: Date.now(), updatedAt: Date.now() }; TEAMS.push(team); return team; },
  deleteTeam: async () => ({ ok: true }),
  // 写进去的 team.md 记下来，下一次 getTeam 读到的就是它（和真的磁盘一样）
  writeTeamMd: async (id, content) => { window.__teamMdWrites.push(content); window.__TEAM_MD[id] = content; return { ok: true }; },
  readTeamFile: async (id, rel) => '# ' + rel + '\\n\\n内容示意',
  getMark: async () => null,
  getOnboardingStatus: async () => ({ completed: true }), setOnboardingCompleted: async () => {},
  getRealtimeConfig: async () => ({ provider: 'openai', url: '', model: '', deployment: '', apiVersion: '', voice: 'alloy', hasKey: false }),
  steerChat: async () => ({ ok: true }), queueChat: async () => ({ ok: true }),
  getSources: async () => [], listModelPresets: async () => []
};
`

test.use({ viewport: { width: 1200, height: 800 } })

/** 截图前把鼠标挪到角上（悬停态不进图）、等消息的淡入走完 */
async function shot(page: Page, name: string): Promise<void> {
  await page.mouse.move(2, 2)
  await page.waitForTimeout(400)
  await page.screenshot({ path: `${ARTIFACTS_DIR}/${name}` })
}

/** 这一屏上看得见的文字一共用了几种字号（只数直接装着文字的元素；emoji 头像、图标字不算） */
async function fontSizesOnScreen(page: Page): Promise<number[]> {
  return page.evaluate(() => {
    const sizes = new Set<number>()
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = (node.textContent || '').trim()
      const el = node.parentElement
      if (!text || !el || /^[\p{Extended_Pictographic}\s×]+$/u.test(text)) continue
      const box = el.getBoundingClientRect()
      const style = getComputedStyle(el)
      if (box.width === 0 || box.height === 0 || style.visibility === 'hidden' || Number(style.opacity) === 0) continue
      if (box.bottom < 0 || box.top > window.innerHeight) continue
      sizes.add(Math.round(parseFloat(style.fontSize) * 10) / 10)
    }
    return Array.from(sizes).sort((x, y) => x - y)
  })
}

/** extra：接在 MOCK_API 后面跑的一小段（换掉某个 mock、摆好某份数据） */
async function openApp(page: Page, extra = ''): Promise<void> {
  await page.addInitScript({ content: MOCK_API + extra })
  await page.goto('/')
  await page.waitForSelector('#root > *', { state: 'attached' })
  await expect(page.getByTestId('sidebar')).toBeVisible()
}

test('左栏：一个项目一个入口——没频道的点了就进主对话，有频道的点开是频道；任务不在左栏列；状态点跟着任务走', async ({ page }) => {
  await openApp(page)
  const sidebar = page.getByTestId('sidebar')
  const teams = page.getByTestId('sidebar-teams')
  await expect(teams).toContainText('项目')
  await expect(teams.getByTestId('sidebar-create-team')).toHaveAttribute('aria-label', '新建项目')
  await expect(teams.locator('[data-testid="sidebar-team"]')).toHaveCount(2)
  const team1 = teams.locator('[data-testid="sidebar-team"][data-team-id^="a1a1"]')
  const team2 = teams.locator('[data-testid="sidebar-team"][data-team-id^="b2b2"]')
  // 项目行只画项目自己的头像 + 名字：没有成员头像排排站
  await expect(teams.getByTestId('team-member-stack')).toHaveCount(0)
  for (const row of [team1, team2]) await expect(row.getByTestId('team-toggle').locator('svg')).toHaveCount(1)
  // 任务和老话题都不在左栏列，也没有"开话题"的 ＋
  for (const title of ['周三公开课教案改新课标', '五一出游选题十条', '封面图三版']) await expect(sidebar.getByText(title)).toHaveCount(0)
  await expect(sidebar.getByTestId('team-new-thread')).toHaveCount(0)
  await expect(sidebar.getByText('整理会议纪要')).toBeVisible()
  await expect(page.getByTestId('sidebar-conversations-header')).toHaveText('对话')
  // 状态点只一处：小红书运营有一条在等你 → 红点（同时有一条在做也只亮红点）；教研组没有任务 → 不亮
  await expect(team2.getByTestId('team-status-dot')).toHaveAttribute('data-status', 'attention')
  await expect(team1.getByTestId('team-status-dot')).toHaveCount(0)
  await shot(page, '01-sidebar.png')

  // 有频道的项目：点开是三个频道，点频道进那个频道的主对话
  await team1.getByTestId('team-toggle').click()
  await expect(team1).toHaveAttribute('data-open', 'true')
  expect(await team1.locator('[data-testid="sidebar-channel"]').allTextContents()).toEqual(['备课', '批改', '家长沟通'])
  await team1.locator('[data-testid="sidebar-channel"][data-channel="备课"]').click()
  await expect(page.getByTestId('team-badge')).toHaveText(/教研组 › 备课/)
  await expect(team1.locator('[data-testid="sidebar-channel"][data-channel="备课"]')).toHaveAttribute('data-active', 'true')
  // 这个频道以前的话题并进总览，算已完成（收着）
  const overview = page.getByTestId('team-overview')
  await expect(overview.getByTestId('team-overview-name')).toContainText('教研组')
  await expect(overview.locator('[data-testid="team-thread-group"][data-group="resolved"]')).toContainText('已完成2')
  await expect(overview.getByTestId('team-thread-row')).toHaveCount(0)
  await overview.locator('[data-testid="team-thread-group"][data-group="resolved"] button').first().click()
  await expect(overview.getByTestId('team-thread-row')).toHaveCount(2)
  await expect(overview.getByTestId('team-thread-row').first()).toContainText('以前的话题')
  // 这个频道的主对话还空着：项目头像 + 名字 + 一句怎么用（没有成员可摆）
  const onboarding = page.getByTestId('team-onboarding')
  await expect(onboarding).toContainText('教研组 › 备课')
  await expect(onboarding.getByTestId('team-onboarding-hint')).toHaveText('说说这个项目要做什么。能当场做的直接做，适合分开做的活会开成任务，做完回来汇报。')
  await expect(onboarding.getByTestId('team-members')).toHaveCount(0)
  await shot(page, '02-channel-main.png')

  // 没频道的项目：点项目行直接进主对话，整行选中
  await team2.getByTestId('team-toggle').click()
  await expect(page.getByTestId('team-badge')).toHaveText(/小红书运营/)
  expect(await page.evaluate(() => (window as any).__chatStore.getState().activeConversationId)).toBe('m2')
  await expect(overview.getByTestId('team-overview-main')).toHaveAttribute('data-active', 'true')
  await expect(team2).toHaveAttribute('data-active', 'true')
})

test('总览：任务按四组排、各自一句现状；点任务进任务、徽标回主对话；标完成 / 停下；资料库', async ({ page }) => {
  await openApp(page)
  await page.getByTestId('sidebar-teams').locator('[data-testid="sidebar-team"][data-team-id^="b2b2"]').getByTestId('team-toggle').click()
  const overview = page.getByTestId('team-overview')
  await expect(overview).toBeVisible()
  // 名字下面不再写「N 位成员」：只有项目停着时才多一行
  await expect(overview.getByTestId('team-overview-name')).toHaveText('小红书运营')
  await expect(overview.getByTestId('team-overview-summary')).toHaveCount(0)
  // 四组的顺序和数量；已完成默认收着
  const groups = overview.getByTestId('team-thread-group')
  expect((await groups.evaluateAll(els => els.map(el => (el as HTMLElement).dataset.group)))).toEqual(['waiting', 'review', 'working', 'resolved'])
  await expect(groups.nth(0)).toContainText('等你处理1')
  await expect(groups.nth(1)).toContainText('可以验收1')
  await expect(groups.nth(2)).toContainText('进行中1')
  await expect(groups.nth(3)).toContainText('已完成1')
  await expect(overview.getByTestId('team-thread-row')).toHaveCount(3)
  await expect(overview.getByTestId('team-overview-tab-tasks')).toHaveText('任务 3')
  const row = (id: string) => overview.locator(`[data-testid="team-thread-row"][data-thread-id="${id}"]`)
  await expect(row('t-wait').getByTestId('team-thread-note')).toHaveText('需要小红书的登录账号')
  await expect(row('t-review').getByTestId('team-thread-note')).toHaveText('十条选题写好了，每条带标题和三句钩子')
  await expect(row('t-work').getByTestId('team-thread-note')).toHaveText('第 7 步 · 打开试用') // 正在做的那一步
  // 任务行只有标题、一句现状和状态：没有"谁在做"的头像和名字
  for (const id of ['t-wait', 't-review', 't-work']) await expect(row(id).locator('button').first().locator('svg')).toHaveCount(0)
  await expect(overview).not.toContainText('文案 Pal')
  // 用量：合计在任务列表底下一行（主对话 + 各条任务）；单条的放在行的悬停提示里，不占行
  await expect(overview.getByTestId('team-overview-usage')).toHaveText('这个项目累计用量 252.7k token')
  // 点开：主对话占多少、任务占多少、各模型各多少（内置的并成一行，只叫「内置模型」）
  await expect(overview.getByTestId('team-overview-usage-detail')).toHaveCount(0)
  await overview.getByTestId('team-overview-usage').click()
  await expect(overview.getByTestId('team-overview-usage-detail').locator('dt, dd')).toHaveText(['主对话', '21.4k', '任务', '231.3k', '按模型', 'deepseek-flash', '197.0k', '内置模型', '55.7k'])
  await shot(page, '02a-overview-usage.png')
  await overview.getByTestId('team-overview-usage').click()
  await expect(overview.getByTestId('team-overview-usage-detail')).toHaveCount(0)
  await expect(row('t-review').locator('button').first()).toHaveAttribute('title', '用量 184.3k token')
  // 还没记到用量的那条（正在做）不给悬停提示
  expect(await row('t-work').locator('button').first().getAttribute('title')).toBeNull()
  await shot(page, '03-overview.png')

  // 进一条做完的任务：对话区换成它，徽标 = 项目 › 任务名，主对话交来的话标了来源、只显示正文
  await row('t-review').locator('button').first().click()
  await expect(row('t-review')).toHaveAttribute('data-active', 'true')
  await expect(page.getByTestId('thread-title')).toHaveText('五一出游选题十条')
  await expect(page.getByTestId('thread-message-from')).toHaveText('主对话交来的任务 · 五一出游选题十条')
  await expect(page.getByTestId('chat-scroll')).toContainText('要交：十条选题')
  await expect(page.getByTestId('chat-scroll')).not.toContainText('这条任务由你负责到底')
  // 任务的成果卡只列它自己文件夹里的
  const card = page.getByTestId('turn-outputs-card')
  await expect(card.getByTestId('turn-output-deliverable')).toHaveCount(1)
  await expect(card).toContainText('选题十条.docx')
  await expect(card).not.toContainText('封面')
  await shot(page, '04-thread-done.png')

  // 进正在跑的任务：记录还没落盘，底部是现场——主对话交来的话、走到第几步、最近几步、停下
  await row('t-work').locator('button').first().click()
  const live = page.getByTestId('thread-live')
  await expect(live).toContainText('清新、撞色、手写体各一版')
  await expect(live).toContainText('主对话交来的任务 · 封面图三版')
  await expect(live.getByTestId('thread-live-status')).toHaveText('正在做 · 第 7 步')
  // 过程里既有它边做边说的话，也有每一步
  await expect(live.getByTestId('thread-live-steps').locator('[data-step="text"]')).toHaveText('先把选题里那篇的调性读一遍，再出第一版。')
  await expect(live.getByTestId('thread-live-steps').locator('[data-step="tool"]')).toHaveCount(3)
  await expect(live.getByTestId('thread-live-steps')).toContainText('写入文件 · cover-1.html')
  await expect(page.getByTestId('team-onboarding')).toHaveCount(0)
  await shot(page, '05-thread-running.png')
  await live.getByTestId('thread-live-stop').click()
  await expect(live).toHaveCount(0)
  await expect(row('t-work')).toHaveAttribute('data-group', 'waiting')
  await expect(row('t-work').getByTestId('team-thread-note')).toHaveText('这一轮被停下了')

  // 徽标上的项目名 = 回主对话
  await page.getByTestId('thread-back').click()
  expect(await page.evaluate(() => (window as any).__chatStore.getState().activeConversationId)).toBe('m2')
  await expect(page.getByTestId('thread-title')).toHaveCount(0)

  // 标完成：从「可以验收」挪到「已完成」；展开已完成能重新打开
  await row('t-review').hover()
  await row('t-review').getByTestId('team-thread-resolve').click()
  await expect(groups.filter({ hasText: '已完成' })).toContainText('已完成2')
  await expect(overview.locator('[data-testid="team-thread-group"][data-group="review"]')).toHaveCount(0)
  await overview.locator('[data-testid="team-thread-group"][data-group="resolved"] button').first().click()
  await row('t-review').hover()
  await row('t-review').getByTestId('team-thread-reopen').click()
  await expect(row('t-review')).toHaveAttribute('data-group', 'review')
  expect(await page.evaluate(() => (window as any).__apiCalls.filter((c: unknown[]) => c[0] !== 'ensureTeamMain'))).toEqual([
    ['stopTeamThread', 't-work'], ['resolveTeamThread', 't-review', true], ['resolveTeamThread', 't-review', false]
  ])

  // 资料库：只摆成果（完成标准、网页的零件不摆），标上是哪条任务做的
  await overview.getByTestId('team-overview-tab-library').click()
  const items = overview.getByTestId('team-library-item')
  await expect(items).toHaveCount(2)
  await expect(items.nth(0)).toContainText('五一出游封面三版')
  await expect(items.nth(0)).toContainText('网页 · 封面图三版')
  await expect(items.nth(1)).toContainText('选题十条.docx')
  await expect(items.nth(1)).toContainText('五一出游选题十条')
  await shot(page, '06-library.png')

  // 自动化：只列绑在这个项目上的定时任务，停着的标"已暂停"；已有每周复盘就不再给"加一条"
  await overview.getByTestId('team-overview-tab-automations').click()
  const automations = overview.getByTestId('team-automation-item')
  await expect(automations).toHaveCount(2)
  await expect(automations.nth(0)).toContainText('每周复盘')
  await expect(automations.nth(1)).toContainText('周五发本周选题汇总')
  await expect(automations.nth(1)).toContainText('已暂停')
  await expect(overview.getByTestId('team-add-retro')).toHaveCount(0)
  await shot(page, '06a-automations.png')
})

test('主对话：任务发回的汇报是卡，一条任务一张，能直接打开任务；只开了任务的轮次不摆成果卡（任务的成果不算主对话的）', async ({ page }) => {
  await openApp(page)
  await page.getByTestId('sidebar-teams').locator('[data-testid="sidebar-team"][data-team-id^="b2b2"]').getByTestId('team-toggle').click()
  const reports = page.getByTestId('thread-report')
  await expect(reports).toHaveCount(2)
  await expect(reports.nth(0)).toContainText('五一出游选题十条')
  await expect(reports.nth(0)).toContainText('做完了')
  await expect(reports.nth(1)).toContainText('发布账号登录')
  await expect(reports.nth(1)).toContainText('卡住了，等主人')
  // 汇报卡上没有"谁做的"：老格式里夹着的成员名也不上屏
  await expect(page.getByTestId('thread-reports')).not.toContainText('文案 Pal')
  // 开任务的那一步是能点开的任务卡：任务名 + 现在的状态（和总览同一份数据），没有谁在做
  const started = page.getByTestId('thread-started')
  await page.getByTestId('chat-scroll').evaluate(el => { el.scrollTop = 0 })
  await expect(started).toHaveCount(3)
  await expect(started.nth(0)).toContainText('五一出游选题十条')
  await expect(started.nth(0).getByTestId('thread-started-status')).toHaveText('可以验收')
  await expect(started.nth(1).getByTestId('thread-started-status')).toHaveText('第 7 步 · 打开试用')
  await expect(started.nth(2).getByTestId('thread-started-status')).toHaveText('等你处理')
  for (let i = 0; i < 3; i++) await expect(started.nth(i).locator('svg')).toHaveCount(0)
  await shot(page, '07a-main-started.png')
  await page.getByTestId('chat-scroll').evaluate(el => { el.scrollTop = el.scrollHeight })
  // 给主对话里的 AI 看的那句说明不上屏；汇报不是主人打的字，不给"编辑重发"
  await expect(page.getByTestId('chat-scroll')).not.toContainText('以上是任务自己发回来的汇报')
  await expect(page.getByTestId('turn-outputs-card')).toHaveCount(0)
  await shot(page, '07-main-reports.png')
  // 字号种类要少（所有者 2026-11-14：多了页面显得散）：左栏 + 总览 + 对话这一整屏，文字只用界面那一把尺子上的四档
  const sizes = await fontSizesOnScreen(page)
  console.log('这一屏的字号：', sizes.join(' / '))
  expect(sizes.length, `这一屏用了 ${sizes.length} 种字号：${sizes.join(' / ')}`).toBeLessThanOrEqual(4)
  await page.emulateMedia({ colorScheme: 'dark' })
  await shot(page, '08-main-reports-dark.png')
  await page.emulateMedia({ colorScheme: 'light' })

  await reports.nth(0).getByTestId('thread-report-open').click()
  expect(await page.evaluate(() => (window as any).__chatStore.getState().activeConversationId)).toBe('t-review')
  await expect(page.getByTestId('thread-title')).toHaveText('五一出游选题十条')
})

/**
 * 项目设置那一页用：两个模型可选；小红书运营的 team.md 里任务的模型指着一个已经删掉的预设、思考深度定了「高」。
 * 它还留着 2026-12-01 之前写的组长 / 成员两行（老项目的样子）：设置页里不该再出现
 */
const SETTINGS_EXTRA = `
window.api.getAvailableModels = async () => [
  { id: 'preset-builtin', name: '内置模型', model: '内置模型', active: true, supportsThinking: true, supportsEffortDial: true, thinkingAlwaysOn: false, thinkingLevels: ['low', 'medium', 'high'], providerName: '内置服务', builtin: true },
  { id: 'preset-flash', name: 'DeepSeek Flash', model: 'deepseek-flash', active: false, supportsThinking: true, supportsEffortDial: true, thinkingAlwaysOn: false, thinkingLevels: ['low', 'medium', 'high'], providerName: 'api.deepseek.com', builtin: false },
];
window.__TEAM_MD['b2b2b2b2-0000-4000-8000-000000000002'] = '---\\nname: 小红书运营\\nlead: ws-2\\nmembers: ws-2\\ntier: auto\\nthread-model: preset-gone\\nthread-effort: high\\n---\\n\\n我们做小红书账号的日常运营：选题、文案、封面。\\n';
`

test('项目设置：总览右上的齿轮打开一整页（章程 / 模型 / 记忆 / 规则 / 共享文件），没有成员那一段，总览留着；点「完成」或总览里的一行回到对话', async ({ page }) => {
  await openApp(page, SETTINGS_EXTRA)
  await page.getByTestId('sidebar-teams').locator('[data-testid="sidebar-team"][data-team-id^="b2b2"]').getByTestId('team-toggle').click()
  await page.getByTestId('team-overview-settings').click()
  const inspector = page.getByTestId('team-inspector')
  await expect(inspector).toBeVisible()
  // 设置页盖在对话那一列上，总览还在旁边
  await expect(page.getByTestId('team-overview')).toBeVisible()
  await expect(page.getByTestId('chat-scroll')).toHaveCount(0)
  await expect(inspector.getByTestId('team-inspector-name')).toContainText('小红书运营')
  await expect(inspector).toContainText('项目设置')
  for (const label of ['项目章程', '项目记忆', '项目规则', '暂停项目', '归档项目']) await expect(inspector.getByText(label, { exact: true })).toBeVisible()
  await expect(inspector.getByLabel('捏项目头像')).toHaveCount(1)
  // 没有成员那一段，也不出现组长 / 成员这两个词
  await expect(inspector.getByTestId('team-inspector-member')).toHaveCount(0)
  await expect(inspector).not.toContainText('成员')
  await expect(inspector).not.toContainText('组长')
  await expect(inspector.getByText('家长沟通不提分数.md')).toBeVisible()
  await expect(inspector.getByText('no-scores.ts')).toBeVisible()
  await inspector.getByTestId('team-md-edit').click()
  await expect(inspector.getByTestId('team-md-editor')).toBeVisible()
  await inspector.getByTestId('team-md-save').click()
  await expect(inspector.getByTestId('team-md-editor')).toHaveCount(0)

  // 「模型」一段：指着已删预设的显示成「跟主对话一样」；这两条不在章程的声明列表里重复列
  const modelSelect = inspector.getByTestId('team-thread-model')
  const effortSelect = inspector.getByTestId('team-thread-effort')
  await expect(modelSelect.locator('option')).toHaveText(['跟主对话一样', '内置模型', 'DeepSeek Flash'])
  await expect(effortSelect.locator('option')).toHaveText(['跟主对话一样', '关', '低', '中', '高'])
  await expect(modelSelect).toHaveValue('')
  await expect(effortSelect).toHaveValue('high')
  // 老 team.md 里的 lead / members 两行不列；权限照列
  await expect(inspector.getByTestId('team-md-declarations')).toContainText('权限')
  await expect(inspector.getByTestId('team-md-declarations')).not.toContainText('ws-2')
  await expect(inspector.getByTestId('team-md-declarations')).not.toContainText('thread-')
  await expect(inspector.getByText('主对话用的模型，在主对话的输入框里选。')).toBeVisible()
  // 选了就写进 team.md（只动这一行，别的原样）；再读回来显示的就是它
  const lastWrite = (): Promise<string> => page.evaluate(() => { const w = (window as any).__teamMdWrites as string[]; return w[w.length - 1] ?? '' })
  await modelSelect.selectOption('preset-flash')
  await expect.poll(lastWrite).toContain('thread-model: preset-flash')
  expect(await lastWrite()).not.toContain('preset-gone')
  expect(await lastWrite()).toContain('thread-effort: high')
  expect(await lastWrite()).toContain('我们做小红书账号的日常运营')
  await expect(modelSelect).toHaveValue('preset-flash')
  await effortSelect.selectOption('low')
  await expect.poll(lastWrite).toContain('thread-effort: low')
  expect(await lastWrite()).toContain('thread-model: preset-flash')
  await expect(effortSelect).toHaveValue('low')

  // 记忆、规则点一行就地展开
  await inspector.getByText('家长沟通不提分数.md').click()
  await expect(inspector.getByTestId('team-settings-row-content')).toContainText('年级组定的')
  await shot(page, '09-team-settings.png')
  // 选回「跟主对话一样」：这一条从 team.md 里删掉
  await modelSelect.selectOption('')
  await expect.poll(lastWrite).not.toContain('thread-model')
  expect(await lastWrite()).toContain('thread-effort: low')
  await expect(modelSelect).toHaveValue('')
  await inspector.getByText('no-scores.ts').click()
  await expect(inspector.getByTestId('team-settings-row-content')).toContainText('rules/no-scores.ts')
  await page.emulateMedia({ colorScheme: 'dark' })
  await shot(page, '09a-team-settings-dark.png')
  await page.emulateMedia({ colorScheme: 'light' })
  await inspector.getByTestId('team-settings-done').click()
  await expect(inspector).toHaveCount(0)
  await expect(page.getByTestId('chat-scroll')).toBeVisible()
  // 再打开，点总览里的一条任务也会回到对话
  await page.getByTestId('team-overview-settings').click()
  await expect(inspector).toBeVisible()
  await page.getByTestId('team-overview').locator('[data-testid="team-thread-row"][data-thread-id="t-review"] button').first().click()
  await expect(inspector).toHaveCount(0)
  await expect(page.getByTestId('thread-title')).toHaveText('五一出游选题十条')
})

/** 资料库里主人自己放的那一半：已经有一份文件、一个文件夹；「添加文件」放进一份表格、同时有一个太大的没放进来 */
const LIBRARY_EXTRA = `
const LIB_DIR = '/tmp/teams/' + T2 + '/library/';
window.__LIB = [
  { name: '品牌手册.pdf', path: LIB_DIR + '品牌手册.pdf', dir: false, size: 2516582, files: 1, mtime: 1 },
  { name: '往期爆款笔记', path: LIB_DIR + '往期爆款笔记', dir: true, size: 380000, files: 12, mtime: 1 },
];
window.__libCalls = [];
window.api.getPathForFile = (file) => '/Users/me/Desktop/' + file.name;
window.api.listTeamLibrary = async () => window.__LIB.map(x => ({ ...x }));
window.api.addToTeamLibrary = async (id, options) => {
  window.__libCalls.push(['add', options]);
  const names = options.paths ? options.paths.map(p => p.split('/').pop()) : options.pick === 'folders' ? ['达人名单'] : ['五一活动日历.xlsx'];
  for (const name of names) window.__LIB.push({ name, path: LIB_DIR + name, dir: options.pick === 'folders', size: 48000, files: options.pick === 'folders' ? 3 : 1, mtime: 2 });
  window.__LIB.sort((a, b) => a.name.localeCompare(b.name));
  window.__mockBus.emit('team:changed', id);
  return { added: names, skipped: [], failed: options.pick === 'files' ? [{ name: '全部素材', reason: 'too-big' }] : [] };
};
window.api.removeFromTeamLibrary = async (id, name) => {
  window.__libCalls.push(['remove', name]);
  window.__LIB = window.__LIB.filter(x => x.name !== name);
  return { ok: true };
};
window.api.openTeamFile = async (id, rel) => { window.__libCalls.push(['open', rel]); return { ok: true }; };
`

test('资料库：自己加文件和文件夹（点添加 / 拖进来），和任务做的分两段摆；放不进来的说明原因；拿掉要点一次确认', async ({ page }) => {
  await openApp(page, LIBRARY_EXTRA)
  await page.getByTestId('sidebar-teams').locator('[data-testid="sidebar-team"][data-team-id^="b2b2"]').getByTestId('team-toggle').click()
  const overview = page.getByTestId('team-overview')
  await overview.getByTestId('team-overview-tab-library').click()
  const library = overview.getByTestId('team-library')
  const added = library.getByTestId('team-library-added')
  await expect(added).toHaveCount(2)
  await expect(library).toContainText('你放的资料2')
  await expect(library).toContainText('任务做的2')
  await expect(added.nth(0)).toContainText('品牌手册.pdf')
  await expect(added.nth(0)).toContainText('2.4MB')
  await expect(added.nth(1)).toContainText('往期爆款笔记')
  await expect(added.nth(1)).toContainText('文件夹 · 12 个文件')
  await expect(library.getByTestId('team-library-item')).toHaveCount(2)
  await shot(page, '06b-library-added.png')

  // 点文件夹 = 交给访达打开；点「添加文件」= 主进程弹系统选择框（这里是 mock），放进来的当场出现在列表里，太大的那个说明原因
  await added.nth(1).locator('button').first().click()
  await library.getByTestId('team-library-add-files').click()
  await expect(added).toHaveCount(3)
  await expect(added.nth(0)).toContainText('五一活动日历.xlsx')
  await expect(library.getByTestId('team-library-failed')).toHaveText('「全部素材」太大，没放进来。一次最多 1000 个文件、2 GB。')
  await shot(page, '06c-library-too-big.png')
  await library.getByTestId('team-library-add-folder').click()
  await expect(added).toHaveCount(4)
  await expect(library.getByTestId('team-library-failed')).toHaveCount(0)

  // 拖进这一列：这一列亮起来，整窗那个"拖进输入框"的提示不亮；松手放进资料库，不进输入框
  const data = await page.evaluateHandle(() => { const dt = new DataTransfer(); dt.items.add(new File(['x'], '竞品截图.png', { type: 'image/png' })); return dt })
  await library.dispatchEvent('dragenter', { dataTransfer: data })
  await library.dispatchEvent('dragover', { dataTransfer: data })
  await expect(library.getByTestId('team-library-drop')).toBeVisible()
  await expect(page.getByTestId('file-drop-highlight')).toHaveCount(0)
  await shot(page, '06d-library-drop.png')
  await library.dispatchEvent('drop', { dataTransfer: data })
  await expect(library.getByTestId('team-library-drop')).toHaveCount(0)
  await expect(added).toHaveCount(5)
  await expect(added.filter({ hasText: '竞品截图.png' })).toHaveCount(1)

  // 拿掉：悬停出垃圾桶，点了先问一句，点「移出」才真的拿掉
  const handbook = added.filter({ hasText: '品牌手册.pdf' })
  await handbook.hover()
  await handbook.getByTestId('team-library-remove').click()
  await expect(handbook.getByTestId('team-library-remove-confirm')).toContainText('移到废纸篓？')
  await page.screenshot({ path: `${ARTIFACTS_DIR}/06e-library-remove-confirm.png` })
  expect(await page.evaluate(() => (window as any).__libCalls.some((c: unknown[]) => c[0] === 'remove'))).toBe(false)
  await handbook.getByTestId('team-library-remove-yes').click()
  await expect(added).toHaveCount(4)
  expect(await page.evaluate(() => (window as any).__libCalls)).toEqual([
    ['open', 'library/往期爆款笔记'],
    ['add', { pick: 'files' }],
    ['add', { pick: 'folders' }],
    ['add', { paths: ['/Users/me/Desktop/竞品截图.png'] }],
    ['remove', '品牌手册.pdf']
  ])
  await page.emulateMedia({ colorScheme: 'dark' })
  await shot(page, '06f-library-added-dark.png')
  await page.emulateMedia({ colorScheme: 'light' })
})

test('资料库是空的：一段说明加「添加」，不摆空的分组标题', async ({ page }) => {
  await openApp(page, LIBRARY_EXTRA + 'window.__LIB = []; window.api.listTeamOutputs = async () => [];')
  await page.getByTestId('sidebar-teams').locator('[data-testid="sidebar-team"][data-team-id^="b2b2"]').getByTestId('team-toggle').click()
  const overview = page.getByTestId('team-overview')
  await overview.getByTestId('team-overview-tab-library').click()
  await expect(overview.getByTestId('team-library-empty')).toContainText('还没有资料')
  await expect(overview.getByTestId('team-library-add-files')).toBeVisible()
  await expect(overview.getByTestId('team-library')).not.toContainText('你放的资料')
  await shot(page, '06g-library-empty.png')
})

/** 项目设置里的项目记忆：两条，能改能删（写回去的内容下一次 getTeam 读得到，和真的磁盘一样） */
const MEMORY_EXTRA = `
window.__MEM = [
  { name: '封面不用红底', content: '---\\ndescription: 封面不用大红底\\ntype: convention\\n---\\n\\n上次用红底被平台限流，改用浅色。' },
  { name: '家长沟通不提分数', content: '---\\ndescription: 家长群里不说具体分数\\n---\\n\\n年级组定的。' },
];
window.__memCalls = [];
const getTeamBase = window.api.getTeam;
window.api.getTeam = async (id) => { const team = await getTeamBase(id); return team ? { ...team, memories: window.__MEM.map(x => ({ ...x })) } : null; };
window.api.saveTeamMemory = async (id, name, content) => { window.__memCalls.push(['save', name, content]); window.__MEM = window.__MEM.map(x => x.name === name ? { name, content } : x); window.__mockBus.emit('team:changed', id); return { ok: true }; };
window.api.removeTeamMemory = async (id, name) => { window.__memCalls.push(['remove', name]); window.__MEM = window.__MEM.filter(x => x.name !== name); window.__mockBus.emit('team:changed', id); return { ok: true }; };
`

/** 项目设置里的代码仓库：第一次选到的不是仓库（主进程回原因），第二次选对了；「不用了」清掉 */
const REPO_EXTRA = `
window.__REPO = null;
window.__repoCalls = [];
const getTeamRepoBase = window.api.getTeam;
window.api.getTeam = async (id) => { const team = await getTeamRepoBase(id); return team ? { ...team, ...(window.__REPO ? { repo: window.__REPO } : {}) } : null; };
window.api.setTeamRepo = async (id, action) => {
  window.__repoCalls.push(action);
  if (action === 'clear') { window.__REPO = null; return { ok: true }; }
  if (window.__repoCalls.filter(a => a === 'pick').length === 1) return { ok: false, error: '这个文件夹不是 git 仓库的根：~/Documents/草稿' };
  window.__REPO = { dir: '/Users/me/code/shop-web', branch: 'main' };
  return { ok: true };
};
`

test('项目设置里的代码仓库：没选时一行「没有」；选错了说原因；选对了显示仓库名、分支和路径；「不用了」清掉', async ({ page }) => {
  await openApp(page, SETTINGS_EXTRA + REPO_EXTRA)
  await page.getByTestId('sidebar-teams').locator('[data-testid="sidebar-team"][data-team-id^="b2b2"]').getByTestId('team-toggle').click()
  await page.getByTestId('team-overview-settings').click()
  const inspector = page.getByTestId('team-inspector')
  const row = inspector.getByTestId('team-repo-row')
  await expect(inspector.getByText('代码仓库', { exact: true })).toBeVisible()
  await expect(row).toContainText('没有')
  await expect(inspector.getByTestId('team-repo-clear')).toHaveCount(0)
  await expect(inspector.getByText(/每条任务各在仓库的一份副本和分支上改/)).toBeVisible()

  await inspector.getByTestId('team-repo-pick').click()
  await expect(inspector.getByTestId('team-repo-error')).toContainText('不是 git 仓库的根')
  await expect(row).toContainText('没有')

  await inspector.getByTestId('team-repo-pick').click()
  await expect(inspector.getByTestId('team-repo-name')).toHaveText('shop-web · main')
  await expect(row).toContainText('/Users/me/code/shop-web')
  await expect(inspector.getByTestId('team-repo-error')).toHaveCount(0)
  await expect(inspector.getByTestId('team-repo-pick')).toHaveText('换一个')
  await inspector.getByTestId('team-repo-row').scrollIntoViewIfNeeded()
  await shot(page, 'team-settings-repo.png')

  await inspector.getByTestId('team-repo-clear').click()
  await expect(row).toContainText('没有')
  expect(await page.evaluate(() => (window as any).__repoCalls)).toEqual(['pick', 'pick', 'clear'])
})

/** 改代码的任务：主进程试合并过的结论（一条能干净合进、还有两处没提交；一条和主人的仓库冲突、又和前一条撞） */
const CODE_THREADS_EXTRA = `
const codeHead = 'a'.repeat(40);
window.api.listTeamThreads = async (teamId) => teamId.startsWith('b2b2') ? [
  { id: 't-code-a', title: '登录页加验证码', group: 'review', note: '做完了，类型检查和单测都过', updatedAt: Date.now() - 60000, folder: '/s/登录页-aaaa',
    code: { branch: 'task/aaaa1111', merge: { head: codeHead, tip: 'b'.repeat(40), checkedAt: Date.now(), state: 'clean', uncommitted: 2 } } },
  { id: 't-code-b', title: '购物车改成按店铺分组', group: 'review', note: '做完了', updatedAt: Date.now() - 120000, folder: '/s/购物车-bbbb',
    code: { branch: 'task/bbbb2222', merge: { head: codeHead, tip: 'c'.repeat(40), checkedAt: Date.now(), state: 'conflict', files: ['src/cart.ts', 'src/api.ts'], clashes: [{ threadId: 't-code-a', branch: 'task/aaaa1111', files: ['src/api.ts'] }] } } },
  { id: 't-code-c', title: '订单页分页', group: 'working', updatedAt: Date.now(), folder: '/s/订单-cccc', code: { branch: 'task/cccc3333' } },
] : [];
`

test('总览：改代码的任务多一行——能不能直接合并 · 没提交的 · 和哪条任务撞 · 分支；有冲突的这一行换成提醒色', async ({ page }) => {
  await openApp(page, CODE_THREADS_EXTRA)
  await page.getByTestId('sidebar-teams').locator('[data-testid="sidebar-team"][data-team-id^="b2b2"]').getByTestId('team-toggle').click()
  const overview = page.getByTestId('team-overview')
  const row = (id: string) => overview.locator(`[data-testid="team-thread-row"][data-thread-id="${id}"]`)
  await expect(row('t-code-a').getByTestId('team-thread-code')).toHaveText('能直接合并 · 2 处没提交 · task/aaaa1111')
  await expect(row('t-code-b').getByTestId('team-thread-code')).toHaveText('2 个文件会冲突 · 和「登录页加验证码」撞了 · task/bbbb2222')
  await expect(row('t-code-c').getByTestId('team-thread-code')).toHaveText('task/cccc3333')
  const color = (id: string) => row(id).getByTestId('team-thread-code').evaluate(el => getComputedStyle(el).color)
  expect(await color('t-code-b')).not.toBe(await color('t-code-a'))
  await shot(page, 'team-overview-code-tasks.png')
})

test('项目设置里的项目记忆：点开一条能改（原文整份）能删（先问一句）；正在改的时候磁盘变了不把字冲掉', async ({ page }) => {
  await openApp(page, MEMORY_EXTRA)
  await page.getByTestId('sidebar-teams').locator('[data-testid="sidebar-team"][data-team-id^="b2b2"]').getByTestId('team-toggle').click()
  await page.getByTestId('team-overview-settings').click()
  const inspector = page.getByTestId('team-inspector')
  await expect(inspector.getByText('做任务时记下来的。记错了、过时了，点开那一条就能改或删。')).toBeVisible()
  await inspector.getByText('封面不用红底.md').click()
  const content = inspector.getByTestId('team-settings-row-content')
  await expect(content).toContainText('上次用红底被平台限流')
  await content.scrollIntoViewIfNeeded()
  await shot(page, '09b-team-memory-open.png')

  // 改：编辑框里是原文整份（开头的声明也在）；保存后读回来的就是新内容
  await content.getByTestId('team-memory-edit').click()
  const editor = content.getByTestId('team-memory-editor')
  await expect(editor).toHaveValue(/^---\ndescription: 封面不用大红底/)
  await editor.fill('---\ndescription: 封面用浅色底\ntype: convention\n---\n\n红底被限流过，一律用浅色底。')
  // 这时项目目录里别的东西变了（AI 又记了一条）：正在打的字不动
  await page.evaluate(() => { (window as any).__MEM.push({ name: '新记的一条', content: '正文' }); (window as any).__mockBus.emit('team:changed', 'b2b2b2b2-0000-4000-8000-000000000002') })
  await expect(editor).toHaveValue(/一律用浅色底/)
  await shot(page, '09c-team-memory-edit.png')
  await content.getByTestId('team-memory-save').click()
  await expect(editor).toHaveCount(0)
  await expect(content).toContainText('红底被限流过，一律用浅色底。')
  await expect(inspector.getByText('新记的一条.md')).toBeVisible()

  // 删：先问一句，点了才删；删完那一行没了
  await content.getByTestId('team-memory-delete').click()
  await expect(content.getByTestId('team-memory-delete-confirm')).toContainText('删除这条记忆？文件会移到废纸篓。')
  await shot(page, '09d-team-memory-delete-confirm.png')
  expect(await page.evaluate(() => (window as any).__memCalls.some((c: unknown[]) => c[0] === 'remove'))).toBe(false)
  await content.getByTestId('team-memory-delete-yes').click()
  await expect(inspector.getByText('封面不用红底.md')).toHaveCount(0)
  await expect(inspector.getByText('家长沟通不提分数.md')).toBeVisible()
  expect(await page.evaluate(() => (window as any).__memCalls)).toEqual([
    ['save', '封面不用红底', '---\ndescription: 封面用浅色底\ntype: convention\n---\n\n红底被限流过，一律用浅色底。'],
    ['remove', '封面不用红底']
  ])
})

test('还没有项目：左栏「项目」分组照样在，一行空态；标题旁的 ＋ 不弹窗，直接进新项目的主对话，空项目先请主人说说它是做什么的', async ({ page }) => {
  await page.addInitScript({ content: MOCK_API.replace('listTeams: async () => [...TEAMS]', 'listTeams: async () => TEAMS.filter(t => t.name === \'新项目\')').replace('listConversations: async () => CONVERSATIONS', 'listConversations: async () => CONVERSATIONS.filter(c => !c.teamId || c.teamId.startsWith(\'c3c3\'))') })
  await page.goto('/')
  await page.waitForSelector('#root > *', { state: 'attached' })
  const teams = page.getByTestId('sidebar-teams')
  await expect(teams).toBeVisible()
  await expect(teams.getByTestId('sidebar-teams-empty')).toHaveText('还没有项目，点 ＋ 建一个')
  await expect(teams.locator('[data-testid="sidebar-team"]')).toHaveCount(0)
  await shot(page, '10-sidebar-no-teams.png')

  await teams.getByTestId('sidebar-create-team').click()
  await expect(page.getByTestId('team-dialog')).toHaveCount(0)
  await expect(page.getByTestId('team-badge')).toHaveText(/新项目/)
  // 空项目（章程一个字都没写）的主对话：项目头像 + 名字 + 一句"先说说它是做什么的"，没有成员可摆
  const onboarding = page.getByTestId('team-onboarding')
  await expect(onboarding).toContainText('新项目')
  await expect(onboarding.getByTestId('team-onboarding-hint')).toHaveAttribute('data-blank', 'true')
  await expect(onboarding.getByTestId('team-onboarding-hint')).toHaveText('项目刚建好，章程还空着。说说它是做什么的、有什么规矩，聊清楚了会起好名字、写进章程；直接把第一件活发过来也行。')
  await expect(onboarding.getByTestId('team-members')).toHaveCount(0)
  await expect(onboarding).not.toContainText('组长')
  await expect(teams.locator('[data-testid="sidebar-team"]')).toHaveCount(1)
  expect(await page.evaluate(() => (window as any).__foundCalls)).toBe(1)
  expect(await page.evaluate(() => (window as any).__apiCalls.map((c: unknown[]) => c[0]))).toEqual(['ensureTeamMain'])
  // 新项目的总览：只有主对话一行，任务那页是一句话的空态
  await expect(page.getByTestId('team-overview').getByTestId('team-overview-empty')).toBeVisible()
  await shot(page, '11-founding-main.png')
})

test('我的 Pal 页：项目分组（一行只有名字，有频道 / 停着时才多一行小字）；「新建项目」同样直接进主对话', async ({ page }) => {
  // 小红书运营暂停着：那一行的小字只写「已暂停」
  await openApp(page, 'TEAMS[1].status = \'paused\';')
  await page.evaluate(() => (window as any).__appStore.getState().setActiveView('agents'))
  await expect(page.getByTestId('teams-create')).toHaveText('新建项目')
  const teamsSection = page.locator('[data-section="teams"]')
  await expect(teamsSection.locator('h2')).toHaveText('项目')
  const rows = teamsSection.locator('[data-testid="agent-row"]')
  await expect(rows).toHaveCount(2)
  await expect(rows.nth(0).locator('h3')).toHaveText('教研组')
  await expect(rows.nth(0).locator('p')).toHaveText(['3 个频道'])
  await expect(rows.nth(1).locator('h3')).toHaveText('小红书运营')
  await expect(rows.nth(1).locator('p')).toHaveText(['已暂停'])
  // 没有成员名单、成员数，也没有 Lead 标
  for (const word of ['成员', 'Lead', '组长', '文案 Pal']) await expect(teamsSection).not.toContainText(word)
  await shot(page, '12-agents-teams.png')

  await page.getByTestId('teams-create').click()
  await expect(page.getByTestId('team-dialog')).toHaveCount(0)
  await expect(page.getByTestId('team-badge')).toHaveText(/新项目/)
  await expect(page.getByTestId('sidebar-teams').locator('[data-testid="sidebar-team"]')).toHaveCount(3)
})

test('主进程一说项目里有变动：左栏名字、徽标、总览的任务当场刷新，不等对话跑完', async ({ page }) => {
  await openApp(page)
  const teams = page.getByTestId('sidebar-teams')
  const team2 = teams.locator('[data-testid="sidebar-team"][data-team-id^="b2b2"]')
  await team2.getByTestId('team-toggle').click()
  const overview = page.getByTestId('team-overview')
  await expect(overview.getByTestId('team-thread-row')).toHaveCount(3)

  // 主对话这一轮里改了名、又开了一条任务；一条在做的任务做完了 → 主进程发 team:changed
  await page.evaluate(() => {
    const w = window as any
    const team = (w.__TEAMS as any[])[1]
    team.name = '小红书运营组'
    const list = w.__THREADS[team.id + '\n'] as any[]
    list.unshift({ id: 't-new', title: '评论区回复话术', group: 'working', updatedAt: Date.now(), live: { brief: '写二十条评论区回复', count: 0, steps: [] } })
    const work = list.find(t => t.id === 't-work'); work.group = 'review'; work.note = '三版封面做好了'; delete work.live
    const wait = list.find(t => t.id === 't-wait'); wait.group = 'resolved'
    w.__mockBus.emit('team:changed', team.id)
  })
  await expect(team2).toContainText('小红书运营组')
  await expect(page.getByTestId('team-badge')).toHaveText(/小红书运营组/)
  await expect(overview.getByTestId('team-overview-name')).toContainText('小红书运营组')
  await expect(overview.locator('[data-testid="team-thread-row"][data-thread-id="t-new"]').getByTestId('team-thread-note')).toHaveText('排队中')
  await expect(overview.locator('[data-testid="team-thread-row"][data-thread-id="t-work"]')).toHaveAttribute('data-group', 'review')
  // 没有任务在等你了、还有一条在排队：左栏从红点变成转圈
  await expect(team2.getByTestId('team-status-dot')).toHaveAttribute('data-status', 'working')
  await shot(page, '13-live-refresh.png')
})

const CLOUD_EXTRA = SETTINGS_EXTRA + `
window.__moveCalls = [];
const CLOUD_URL = 'https://3032-i3d2n8oq9j61trnfjaeo0.e2b.app';
window.api.getCloudComputerConfig = async () => ({ provider: 'e2b', apiKey: 'e2b_****', idleMinutes: 10, network: 'limited', allowedSites: [], configured: true });
window.api.getTeamCloudHost = async (id) => window.__TEAMS.find(t => t.id === id).cloud ? { url: CLOUD_URL, passcode: '7K2M-QX9D-4TRB-HN3W', machineId: 'm1' } : null;
window.api.onTeamCloudProgress = (fn) => window.__mockBus.on('cloud', fn);
// 主进程把"在不在云端电脑上"放在项目列表里（team.cloud）
window.api.moveTeamToCloud = async (id, options) => {
  window.__moveCalls.push(options);
  for (const step of ['pack', 'machine', 'upload', 'install']) window.__mockBus.emit('cloud', id, step);
  await new Promise(resolve => { window.__releaseMove = resolve });
  window.__TEAMS.find(t => t.id === id).cloud = { url: CLOUD_URL, ready: true };
  return { ok: true, url: CLOUD_URL, passcode: '7K2M-QX9D-4TRB-HN3W' };
};
window.api.moveTeamBack = async (id) => {
  delete window.__TEAMS.find(t => t.id === id).cloud;
  return { ok: true, conversations: 3, tasks: 0, addedAgents: [] };
};
`

test('云端电脑：项目设置里挑模型（内置的不列）→ 搬过去一步一句 → 地址和口令 → 本机这份只能打开或搬回，不能点继续 → 搬回本机', async ({ page }) => {
  await openApp(page, CLOUD_EXTRA)
  const row = page.getByTestId('sidebar-teams').locator('[data-testid="sidebar-team"][data-team-id^="b2b2"]')
  await row.getByTestId('team-toggle').click()
  await page.getByTestId('team-overview-settings').click()
  const inspector = page.getByTestId('team-inspector')
  const model = inspector.getByTestId('team-cloud-model')
  await expect(model.locator('option')).toHaveText(['选一个模型', 'DeepSeek Flash'])
  await expect(inspector.getByTestId('team-cloud-move')).toBeDisabled()
  await inspector.getByTestId('team-cloud-move').scrollIntoViewIfNeeded()
  await shot(page, '10a-cloud-not-moved.png')

  await model.selectOption('preset-flash')
  await inspector.getByTestId('team-cloud-move').click()
  await expect(inspector.getByTestId('team-cloud-progress')).toContainText('正在云端电脑上装 App')
  await shot(page, '10b-cloud-moving.png')
  expect(await page.evaluate(() => (window as unknown as { __moveCalls: unknown[] }).__moveCalls)).toEqual([{ modelPresetId: 'preset-flash' }])

  await page.evaluate(() => (window as unknown as { __releaseMove: () => void }).__releaseMove())
  await expect(inspector.getByTestId('team-cloud-running')).toBeVisible()
  await expect(inspector.getByTestId('team-cloud-address')).toContainText('https://3032-i3d2n8oq9j61trnfjaeo0.e2b.app')
  await expect(inspector.getByTestId('team-cloud-passcode')).toContainText('7K2M-QX9D-4TRB-HN3W')
  // 在云端电脑上时，暂停 / 归档那一段不摆；左栏项目旁是一朵云
  await expect(inspector.getByTestId('team-halt-pause')).toHaveCount(0)
  await expect(row.getByTestId('team-status-dot')).toHaveAttribute('data-status', 'cloud')
  await inspector.getByTestId('team-cloud-back').scrollIntoViewIfNeeded()
  await shot(page, '10c-cloud-running.png')

  // 回到对话：输入框换成"在云端电脑上跑"那一条，只有打开和搬回本机，没有「继续」
  await inspector.getByTestId('team-settings-done').click()
  const bar = page.getByTestId('team-halt-bar')
  await expect(bar).toHaveAttribute('data-status', 'cloud')
  await expect(bar.getByTestId('team-halt-resume')).toHaveCount(0)
  await expect(bar.getByTestId('team-halt-cloud-open')).toHaveAttribute('href', 'https://3032-i3d2n8oq9j61trnfjaeo0.e2b.app')
  await shot(page, '10d-cloud-halt-bar.png')

  // 搬回本机：在设置里确认一次
  await bar.getByTestId('team-halt-cloud-back').click()
  await expect(inspector.getByTestId('team-cloud-running')).toBeVisible()
  await inspector.getByTestId('team-cloud-back').click()
  await shot(page, '10e-cloud-back-confirm.png')
  await inspector.getByTestId('team-cloud-back-yes').click()
  await expect(inspector.getByTestId('team-cloud-move')).toBeVisible()
  await expect(inspector.getByTestId('team-halt-pause')).toBeVisible()
  await expect(row.getByTestId('team-status-dot')).not.toHaveAttribute('data-status', 'cloud')
})
