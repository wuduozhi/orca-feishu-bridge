import type {
  BridgeChatView,
  BridgeExit,
  BridgePersonalView,
  BridgeRuntimeState,
  BridgeSettingsResolution,
  BridgeSnapshot
} from './protocol'

export interface SnapshotOptions {
  now?: number
  state?: BridgeRuntimeState
  pid?: number | null
  restarts?: number
  manageBridge?: boolean
  launchdLoaded?: boolean
  launchdError?: string | null
  blockedReason?: 'launchd' | 'other-process' | 'config' | null
  externalPid?: number | null
  lastExit?: BridgeExit | null
  lastError?: string | null
  nextRestartAt?: number | null
  botHome?: string
  ownerChatId?: string
  ownerOpenId?: string
  automationId?: string
  resolution?: Partial<BridgeSettingsResolution>
  chat?: Partial<BridgeChatView>
  personal?: Partial<BridgePersonalView>
}

export const FIXTURE_NOW = 1_797_687_000_000 // 2026-12-19 21:30:00 +08:00

/** Plugin-relative thumbnail path used only by fixtures/check scenarios to exercise Image rendering. */
export const FIXTURE_IMAGE_SRC = '.git/chat-images/0000000000000000000000000000000000000000.jpg'

// Newest first, matching the chat snapshot order (latest message at index 0).
const DEFAULT_CHAT_MESSAGES = [
  {
    messageId: 'om_chat_005',
    time: '2026-12-19 21:26',
    sender: 'owner',
    kind: 'other' as const,
    text: '',
    isReply: false,
    images: [
      {
        messageId: 'om_chat_005',
        fileKey: 'img_v3_fixture_unavailable',
        src: null,
        note: '下载失败'
      }
    ]
  },
  {
    messageId: 'om_chat_004',
    time: '2026-12-19 21:25',
    sender: 'bot',
    kind: 'other' as const,
    text: '',
    isReply: false,
    images: [
      {
        messageId: 'om_chat_004',
        fileKey: 'img_v3_fixture_available',
        src: FIXTURE_IMAGE_SRC,
        note: null
      }
    ]
  },
  {
    messageId: 'om_chat_003',
    time: '2026-12-19 21:22',
    sender: 'owner',
    kind: 'text' as const,
    text: '好的，谢谢',
    isReply: false,
    images: []
  },
  {
    messageId: 'om_chat_002',
    time: '2026-12-19 21:20',
    sender: 'bot',
    kind: 'post' as const,
    text: '补漏线程上次检查在 4 秒前，最近没有发现遗漏。',
    isReply: true,
    images: []
  },
  {
    messageId: 'om_chat_001',
    time: '2026-12-19 21:20',
    sender: 'owner',
    kind: 'text' as const,
    text: '帮我看看今天飞书桥有没有漏消息',
    isReply: false,
    images: []
  }
]

/** Deterministic snapshot for panel tests and `orca plugin check` scenarios. */
export function makeSnapshot(options: SnapshotOptions = {}): BridgeSnapshot {
  const now = options.now ?? FIXTURE_NOW
  const botHome = options.botHome ?? '/Users/example/.orca/bots/my-bot'
  const manageBridge = options.manageBridge ?? true
  const ownerChatId = options.ownerChatId ?? 'oc_example_chat'
  const ownerOpenId = options.ownerOpenId ?? 'ou_example_owner'
  const automationId = options.automationId ?? '00000000-0000-0000-0000-000000000000'
  const resolution: BridgeSettingsResolution = {
    botHome: botHome ? 'detected' : 'missing',
    ownerChatId: ownerChatId ? 'topics' : 'missing',
    ownerOpenId: ownerOpenId ? 'bridge-config' : 'missing',
    automationId: automationId ? 'detected' : 'missing',
    homeDir: 'environment',
    pathEnv: 'environment',
    botHomeError: botHome
      ? null
      : '未设置 botHome，且未在 ~/.orca/bots/*/scripts/feishu_bridge.py 找到桥脚本；请在 Settings 中填写 botHome。',
    ownerOpenIdError: null,
    automationIdError: null,
    ...options.resolution
  }
  const state = options.state ?? (manageBridge ? 'running' : 'disabled')
  const launchdLoaded = options.launchdLoaded ?? false
  const pid = options.pid === undefined ? (state === 'running' ? 12345 : null) : options.pid
  return {
    now,
    settings: {
      botHome,
      manageBridge,
      launchdLabel: '',
      automationId,
      ownerChatId,
      ownerOpenId,
      debounceSeconds: 5,
      sweepSeconds: 20,
      orcaCliCommand: 'orca',
      homeDir: '/Users/example',
      pathEnv: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
      personalWatchEnabled: true,
      pollSeconds: 60,
      watchP2P: true,
      watchGroups: true,
      maxChats: 20,
      orcaQaCommand: 'python3 /Users/example/plugins/feishu-bridge/bridge/orca_qa.py',
      qaPrompt: '',
      qaPromptFile: '',
      qaDomain: '',
      qaExample: '',
      autoSendEnabled: true,
      autoSendDryRun: true,
      autoSendMinConfidence: 'high',
      autoSendAllowedChats: 'oc_allowed_chat',
      autoSendDenyKeywords: '生产变更,删除数据',
      autoSendMaxPerHour: 5,
      reactionEmojis: 'OK,THUMBSUP,DONE,CHECK_MARK,WHITE_HEAVY_CHECK_MARK',
      draftStore: '',
      stateDir: '',
      scriptPath: botHome ? `${botHome}/scripts/feishu_bridge.py` : '',
      resolution
    },
    runtime: {
      state,
      pid,
      restarts: options.restarts ?? (state === 'running' ? 0 : 0),
      startedAt: state === 'running' ? now - 60_000 : null,
      lastExit: options.lastExit ?? null,
      nextRestartAt: options.nextRestartAt ?? null,
      lastError: options.lastError ?? null,
      blockedReason: options.blockedReason ?? null
    },
    launchd: {
      label: 'com.example.feishu-bridge',
      loaded: launchdLoaded,
      checkedAt: now,
      error: options.launchdError ?? null
    },
    externalPid: options.externalPid ?? null,
    log: {
      path: `${botHome}/logs/feishu-bridge.log`,
      exists: true,
      size: 96,
      mtimeMs: now - 1000,
      tail: [
        '2026-12-19 20:57:07 triggering run for 1 message(s): om_abc',
        '2026-12-19 20:57:02 queued om_abc',
        '2026-12-19 20:57:02 sticky topic for om_abc: alpha'
      ].join('\n'),
      error: null
    },
    sweep: {
      path: `${botHome}/logs/feishu-bridge-sweep.json`,
      exists: true,
      lastCheckMs: now - 4000,
      ageSeconds: 4,
      stale: false,
      expectedSeconds: 20,
      error: null
    },
    topics: {
      path: `${botHome}/feishu/topics.json`,
      exists: true,
      total: 3,
      active: 2,
      archived: 1,
      updatedAt: '2026-12-19T21:14:03',
      recent: [
        { slug: 'alpha', name: '主题 Alpha', lastActive: '2026-12-19T09:00:00' },
        { slug: 'beta', name: '主题 Beta', lastActive: '2026-12-18T09:00:00' }
      ],
      error: null
    },
    chat: {
      chatId: ownerChatId,
      fetchedAt: now - 3000,
      messages: DEFAULT_CHAT_MESSAGES,
      error: null,
      ...options.chat
    },
    personal: makePersonalFixture(botHome, now, options.personal)
  }
}

export function makePersonalFixture(
  botHome: string,
  now: number = FIXTURE_NOW,
  overrides: Partial<BridgePersonalView> = {}
): BridgePersonalView {
  const base: BridgePersonalView = {
    watch: {
      enabled: true,
      stateFile: `${botHome}/logs/feishu-personal-watch.json`,
      cursorFile: `${botHome}/logs/feishu-personal-watch.json`,
      initialized: true,
      watermark: '2026-12-19 20:55',
      lastScanAt: '2026-12-19T21:29:00',
      lastScanMs: now - 60_000,
      scannedChats: 12,
      newMessages: 1,
      skipped: 2,
      wouldDrafts: 0,
      draftsCreated: 1,
      autoSent: 0,
      lastError: null,
      lastSkip: null
    },
    consumers: [
      {
        name: 'receive',
        eventKey: 'im.message.receive_v1',
        state: 'online',
        online: true,
        pid: 11111,
        startedAt: '2026-12-19T21:00:00',
        heartbeatAt: now - 5000,
        lastError: null
      },
      {
        name: 'reaction',
        eventKey: 'im.message.reaction.created_v1',
        state: 'online',
        online: true,
        pid: 11112,
        startedAt: '2026-12-19T21:00:00',
        heartbeatAt: now - 5000,
        lastError: null
      }
    ],
    drafts: {
      path: `${botHome}/qa/drafts.json`,
      exists: true,
      total: 1,
      pendingCount: 1,
      pending: [
        {
          id: 'a1b2',
          chatType: 'p2p',
          chatId: 'oc_example_dm',
          chatName: '示例同事',
          sender: '示例同事',
          question: '抽检包和人工质检有什么区别？',
          answer: '人工质检逐条领取；抽检按包批量复核。',
          status: 'pending',
          source: '私聊',
          createdAt: '2026-12-19T21:28:00',
          sentAt: null,
          confidence: 'high',
          confidenceReason: '有明确文档依据',
          evidence: ['teleops-system-overview.md'],
          uncertain: false,
          sensitive: false,
          external: false,
          autoSent: false,
          wouldAutoSend: true,
          dryRun: true,
          decisionReasons: [],
          notifyMessageId: 'om_notify_1'
        }
      ],
      recent: [
        {
          id: 'a1b2',
          chatType: 'p2p',
          chatId: 'oc_example_dm',
          chatName: '示例同事',
          sender: '示例同事',
          question: '抽检包和人工质检有什么区别？',
          answer: '人工质检逐条领取；抽检按包批量复核。',
          status: 'pending',
          source: '私聊',
          createdAt: '2026-12-19T21:28:00',
          sentAt: null,
          confidence: 'high',
          confidenceReason: '有明确文档依据',
          evidence: ['teleops-system-overview.md'],
          uncertain: false,
          sensitive: false,
          external: false,
          autoSent: false,
          wouldAutoSend: true,
          dryRun: true,
          decisionReasons: [],
          notifyMessageId: 'om_notify_1'
        }
      ],
      error: null
    },
    autoSend: {
      enabled: true,
      dryRun: true,
      minConfidence: 'high',
      allowedChats: ['oc_allowed_chat'],
      denyKeywords: ['生产变更', '删除数据'],
      maxPerHour: 5,
      sentLastHour: 0,
      remaining: 5
    },
    audit: {
      path: `${botHome}/qa/audit.jsonl`,
      exists: true,
      size: 512,
      mtimeMs: now - 1000,
      tail: '{"event":"draft_created","id":"a1b2","auto_sent":false,"confidence":"high"}',
      error: null
    },
    errors: {
      path: `${botHome}/logs/feishu-bridge.log`,
      exists: true,
      size: 256,
      mtimeMs: now - 2000,
      tail: '',
      error: null
    },
    state: {
      path: `${botHome}/logs/feishu-personal-state.json`,
      exists: true,
      updatedAt: '2026-12-19T21:29:00',
      heartbeatMs: now - 5000,
      heartbeatAgeSeconds: 5,
      stale: false,
      error: null
    }
  }
  return { ...base, ...overrides }
}
