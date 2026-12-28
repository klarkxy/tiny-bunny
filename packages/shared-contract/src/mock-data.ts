// Static UI fixtures only. Nothing here opens a connection or imports the Main contract.
import type {
  AgentStatus,
  Board,
  CoreEvent,
  DetailState,
  HistoryEntry,
  InlineCard,
  ModelSettings,
  Settings,
  ShellState,
} from './index.js';

export const mockStatuses: Record<AgentStatus['state'], AgentStatus> = {
  idle: { state: 'idle', label: '我在' },
  working: { state: 'working', label: '正在起草初稿' },
  background: { state: 'background', label: '后台处理中' },
  waiting: { state: 'waiting', label: '等你决定' },
  failed: { state: 'failed', label: '需要你帮忙' },
  stopped: { state: 'stopped', label: '已停下' },
};
const bunny = { kind: 'bunny' } as const;
const editor = { kind: 'miniapp', appId: 'notes' } as const;
const sheets = { kind: 'miniapp', appId: 'sheets' } as const;
const folder = { id: 'spring', name: '春日市集', kind: 'folder' } as const;
const draft = { id: 'invitation', title: '春日市集 · 摊主邀请函' };
const budget = { id: 'budget', title: '场地与物料预算表' };
const t1 = '2026-03-12T14:01:00+08:00';
const t2 = '2026-03-12T14:03:00+08:00';
const t3 = '2026-03-12T14:05:00+08:00';
const t4 = '2026-03-12T14:06:00+08:00';
const t5 = '2026-03-12T14:08:00+08:00';
const t6 = '2026-03-12T14:10:00+08:00';

export const mockBoard: Board = {
  tasks: [
    {
      id: 'quotes',
      title: '对比三家印刷报价',
      state: 'running',
      label: '正在核对纸张和运费',
      progress: { done: 2, total: 3, unit: '家' },
      updatedAt: t6,
      sessionId: 'read-quotes',
      artifacts: [],
    },
    {
      id: 'costs',
      title: '更新市集预算',
      state: 'waiting',
      label: '等你确认是否替换原表',
      updatedAt: t5,
      sessionId: 'read-costs',
      artifacts: [budget],
    },
    {
      id: 'print',
      title: '整理打印清单',
      state: 'queued',
      label: '等报价核对完',
      updatedAt: t4,
      artifacts: [],
    },
    {
      id: 'invite',
      title: '起草摊主邀请函',
      state: 'completed',
      label: '初稿已放进抽屉',
      updatedAt: t3,
      artifacts: [draft],
    },
    {
      id: 'map',
      title: '标注入口位置',
      state: 'failed',
      label: '没找到场地图，请重新选一张',
      updatedAt: t2,
      artifacts: [],
    },
    {
      id: 'flyer',
      title: '排版宣传单',
      state: 'stopped',
      label: '已按你的要求停下',
      updatedAt: t1,
      artifacts: [],
    },
  ],
  library: [
    {
      ...budget,
      kind: 'table',
      source: { kind: 'worker', taskId: 'costs' },
      appId: 'sheets',
      summary: '已另存副本，原表未改动。',
      createdAt: t5,
    },
    {
      ...draft,
      kind: 'document',
      source: editor,
      appId: 'notes',
      summary: '一页邀请函，含时间、地点和报名方式。',
      createdAt: t3,
    },
    {
      id: 'agenda',
      title: '开市前一周要做的事',
      kind: 'document',
      source: bunny,
      summary: '从确认摊位到志愿者分工，共 8 件事。',
      createdAt: t1,
    },
  ],
  miniapps: [
    {
      id: 'notes',
      name: '随手写',
      purpose: '写邀请函、改文稿',
      category: '写作',
      state: 'running',
      lastUsedAt: t6,
    },
    {
      id: 'sheets',
      name: '小表格',
      purpose: '核对预算和报价',
      category: '数据',
      state: 'running',
      lastUsedAt: t5,
    },
    {
      id: 'canvas',
      name: '画板',
      purpose: '画草图和摊位图',
      category: '设计',
      state: 'stopped',
      lastUsedAt: t2,
    },
    {
      id: 'planner',
      name: '日历',
      purpose: '排活动日程',
      category: '安排',
      state: 'starting',
    },
    {
      id: 'photos',
      name: '相册',
      purpose: '整理活动照片',
      category: '设计',
      state: 'failed',
      errorMessage: '没能打开，请再试一次。',
    },
  ],
};

export const mockCards: readonly InlineCard[] = [
  {
    id: 'audience',
    at: t2,
    kind: 'question',
    source: bunny,
    requester: 'Bunny',
    target: draft.title,
    action: '这封邀请函主要写给谁？',
    state: 'answered',
    questions: [
      {
        id: 'who',
        kind: 'single',
        required: true,
        prompt: '邀请对象',
        options: [
          { id: 'owner', label: '摊主' },
          { id: 'visitor', label: '来逛市集的人' },
        ],
      },
    ],
    answers: [{ questionId: 'who', kind: 'single', optionId: 'owner' }],
  },
  {
    id: 'replace',
    at: t5,
    kind: 'permission',
    source: { kind: 'worker', taskId: 'costs' },
    requester: '更新市集预算',
    target: '春日市集 / 预算.xlsx',
    action: '用新预算替换原表',
    reason: '已另存副本。如果不同意，原表会保持不变。',
    state: 'pending',
  },
  {
    id: 'signature',
    at: t6,
    kind: 'question',
    source: editor,
    requester: '随手写',
    target: draft.title,
    action: '落款还要留哪些信息？',
    state: 'pending',
    questions: [
      {
        id: 'contact',
        kind: 'multiple',
        required: true,
        prompt: '联系方式',
        options: [
          { id: 'mail', label: '报名邮箱' },
          { id: 'group', label: '摊主群二维码' },
        ],
      },
      {
        id: 'name',
        kind: 'text',
        required: false,
        prompt: '署名',
        placeholder: '例如：春日市集筹备组',
      },
    ],
  },
];

export const mockDetails: Record<'notes' | 'sheets', DetailState> = {
  notes: {
    source: editor,
    sessionId: 'notes-chat',
    segmentId: 'notes-2',
    status: mockStatuses.waiting,
    plugins: [
      { id: 'notes', name: '随手写', own: true, active: true, selected: true },
      {
        id: 'sheets',
        name: '小表格',
        own: false,
        active: false,
        selected: true,
      },
      {
        id: 'calendar',
        name: '查日程',
        own: false,
        active: false,
        selected: false,
      },
    ],
    messages: [
      {
        id: 'n1',
        kind: 'turn-over',
        reason: 'automatic',
        previousSegmentId: 'notes-1',
        at: t3,
      },
      {
        id: 'n2',
        kind: 'user',
        text: '开头别太正式，就像邀请老朋友。',
        attachments: [],
        folders: [],
        at: t4,
      },
      {
        id: 'n3',
        kind: 'assistant',
        phase: 'final',
        text: '改好了。第一句是：“春天来了，要不要一起摆个摊？”',
        artifacts: [draft],
        at: t5,
      },
      { id: 'n4', kind: 'request', requestId: 'signature', at: t6 },
    ],
  },
  sheets: {
    source: sheets,
    sessionId: 'sheets-chat',
    segmentId: 'sheets-1',
    status: mockStatuses.idle,
    plugins: [
      { id: 'sheets', name: '小表格', own: true, active: true, selected: true },
    ],
    messages: [
      {
        id: 's1',
        kind: 'user',
        text: '把可退的押金单列出来。',
        attachments: [],
        folders: [],
        at: t4,
      },
      {
        id: 's2',
        kind: 'assistant',
        phase: 'final',
        text: '押金 500 元已单列，不算进实际支出。',
        artifacts: [budget],
        at: t5,
      },
    ],
  },
};

const standard = { providerId: 'local-demo', modelId: '日常' };
const reasoning = { providerId: 'local-demo', modelId: '深度推理' };
const light = { providerId: 'local-demo', modelId: '轻量' };
export const mockDetailOverride: ModelSettings['detail'] = {
  inheritWorker: false,
  model: standard,
};
export const mockSettings: Settings = {
  models: {
    roles: {
      bunny: standard,
      planner: reasoning,
      worker: light,
      detail: { inheritWorker: true },
    },
    providers: [
      {
        id: 'local-demo',
        name: '示例服务',
        keyConfigured: true,
        models: ['日常', '深度推理', '轻量'],
      },
    ],
  },
  connections: [
    {
      id: 'notes',
      name: '随手写',
      kind: 'miniapp',
      enabled: true,
      state: 'connected',
    },
    {
      id: 'sheets',
      name: '小表格',
      kind: 'miniapp',
      enabled: true,
      state: 'connected',
    },
    {
      id: 'calendar',
      name: '查日程',
      kind: 'plugin',
      enabled: false,
      state: 'disconnected',
    },
  ],
  files: {
    folders: [{ folder, access: 'read-write', grantedAt: t1 }],
    confirmOriginalChanges: true,
    isolateRepositories: true,
  },
  preferences: {
    theme: 'system',
    keepInTray: true,
    history: { searchable: true, content: 'user-and-final' },
    telemetry: false,
  },
};

export const mockShell: ShellState = {
  mode: { kind: 'bunny' },
  board: mockBoard,
  cards: mockCards,
  details: mockDetails,
  settings: mockSettings,
  bunny: {
    source: bunny,
    segmentId: 'bunny-2',
    status: mockStatuses.waiting,
    messages: [
      {
        id: 'b1',
        kind: 'turn-over',
        reason: 'manual',
        previousSegmentId: 'bunny-1',
        at: t1,
      },
      {
        id: 'b2',
        kind: 'user',
        text: '帮我准备春日市集的邀请函，再核一下印刷报价和预算。',
        attachments: [{ id: 'quote-file', name: '印刷报价.pdf', kind: 'file' }],
        folders: [folder],
        at: t1,
      },
      { id: 'b3', kind: 'request', requestId: 'audience', at: t2 },
      {
        id: 'b4',
        kind: 'assistant',
        phase: 'final',
        text: '邀请函初稿写好了，点开就能改。报价我接着核对。',
        artifacts: [draft],
        at: t3,
      },
      { id: 'b5', kind: 'progress', taskId: 'quotes', at: t4 },
      { id: 'b6', kind: 'request', requestId: 'replace', at: t5 },
    ],
  },
  notices: [
    {
      id: 'alert-1',
      at: t5,
      text: '更新预算需要你确认',
      target: { kind: 'request', requestId: 'replace' },
    },
    {
      id: 'alert-2',
      at: t3,
      text: '邀请函初稿写好了',
      target: { kind: 'completed', taskId: 'invite' },
    },
    {
      id: 'alert-3',
      at: t2,
      text: '场地图需要重新选择',
      target: { kind: 'failed', taskId: 'map' },
    },
  ],
};

export const mockHistory: readonly HistoryEntry[] = [
  {
    id: 'h1',
    source: bunny,
    segmentId: 'bunny-1',
    role: 'user',
    at: '2026-03-11T09:00:00+08:00',
    text: '市集前一周要做什么？',
    artifacts: [],
  },
  {
    id: 'h2',
    source: bunny,
    segmentId: 'bunny-1',
    role: 'assistant',
    phase: 'final',
    at: '2026-03-11T09:01:00+08:00',
    text: '先确认摊位，再定物料和志愿者分工。我列了 8 件事。',
    artifacts: [{ id: 'agenda', title: '开市前一周要做的事' }],
  },
  {
    id: 'h3',
    source: editor,
    segmentId: 'notes-1',
    role: 'user',
    at: t2,
    text: '报名截止日期改成 3 月 20 日。',
    artifacts: [],
  },
  {
    id: 'h4',
    source: editor,
    segmentId: 'notes-1',
    role: 'assistant',
    phase: 'final',
    at: t3,
    text: '邀请函已更新，3 月 20 日截止报名。',
    artifacts: [draft],
  },
];

export const mockEvents: readonly CoreEvent[] = [
  {
    cursor: 'ev-31',
    at: t5,
    type: 'message.delta',
    source: sheets,
    segmentId: 'sheets-1',
    messageId: 's2',
    text: '押金 500 元已单列',
  },
  {
    cursor: 'ev-32',
    at: t5,
    type: 'message.upsert',
    source: sheets,
    segmentId: 'sheets-1',
    message: {
      id: 's2',
      kind: 'assistant',
      phase: 'final',
      at: t5,
      text: '押金 500 元已单列，不算进实际支出。',
      artifacts: [budget],
    },
  },
];
