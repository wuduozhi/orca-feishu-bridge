import { assert, hostError, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import { FIXTURE_NOW, makeSnapshot } from './snapshot-fixture'

function dump(view: { tree(): unknown }): string {
  return JSON.stringify(view.tree())
}

function collapsibleOpen(view: TestPanel, title: string): boolean | undefined {
  const element = view.find({ type: 'Collapsible', label: title })
  return element ? (element.props.open as boolean | undefined) : undefined
}

test('renders collapsible sections with one-line summaries and folds the log tail by default', async () => {
  let current = makeSnapshot({ state: 'running', manageBridge: true, pid: 12345 })
  let restartCalls = 0
  const host = mockHost({
    requests: {
      'bridge.status': () => current,
      'bridge.restart': () => {
        restartCalls += 1
        current = makeSnapshot({
          now: current.now + 1000,
          state: 'running',
          manageBridge: true,
          pid: 54321,
          restarts: 1
        })
        return { ok: true, reason: null, message: '已重启飞书桥 (pid 54321)', snapshot: current }
      }
    }
  })
  const view = await mount(panel, { host })
  const tree = dump(view)
  // 运行状态 and 飞书聊天记录 start expanded.
  assert.ok(tree.includes('在线'))
  assert.ok(tree.includes('12345'))
  assert.ok(tree.includes('管理开关'))
  assert.ok(tree.includes('帮我看看今天飞书桥有没有漏消息'))
  assert.ok(tree.includes('机器人'))
  assert.ok(tree.includes('主人'))
  // Newest chat message is shown first (top), oldest last — matching the log tail reversal.
  assert.ok(tree.indexOf('好的，谢谢') < tree.indexOf('帮我看看今天飞书桥有没有漏消息'))
  // Long sections start folded; summaries stay in the Collapsible headers.
  assert.equal(collapsibleOpen(view, '运行状态'), true)
  assert.equal(collapsibleOpen(view, '桥日志尾部'), false)
  assert.equal(collapsibleOpen(view, '补漏线程状态 (feishu-bridge-sweep.json)'), false)
  assert.equal(collapsibleOpen(view, '主题 (feishu/topics.json)'), false)
  assert.equal(collapsibleOpen(view, '飞书聊天记录'), true)
  assert.ok(tree.includes('96 B · 更新于'))
  assert.ok(tree.includes('正常 · last_check 4 秒前'))
  assert.ok(tree.includes('共 3 个 · 活跃 2 · 归档 1'))
  assert.ok(tree.includes('5 条 · 更新于'))

  // Clicking a header toggles the section (Collapsible is keyboard-accessible via its button).
  await view.toggle({ type: 'Collapsible', label: '桥日志尾部' })
  assert.equal(collapsibleOpen(view, '桥日志尾部'), true)
  const logTree = dump(view)
  assert.ok(logTree.includes('queued om_abc'))
  // Newest log line is shown first (top), oldest last.
  assert.ok(logTree.indexOf('triggering run for 1 message(s)') < logTree.indexOf('queued om_abc'))
  assert.ok(logTree.indexOf('queued om_abc') < logTree.indexOf('sticky topic for om_abc'))
  await view.toggle({ type: 'Collapsible', label: '补漏线程状态 (feishu-bridge-sweep.json)' })
  assert.equal(collapsibleOpen(view, '补漏线程状态 (feishu-bridge-sweep.json)'), true)
  assert.ok(dump(view).includes('状态文件'))
  await view.toggle({ type: 'Collapsible', label: '主题 (feishu/topics.json)' })
  assert.equal(collapsibleOpen(view, '主题 (feishu/topics.json)'), true)
  assert.ok(dump(view).includes('主题 Alpha'))
  await view.toggle({ type: 'Collapsible', label: '桥日志尾部' })
  assert.equal(collapsibleOpen(view, '桥日志尾部'), false)
  await view.toggle({ type: 'Collapsible', label: '运行状态' })
  assert.equal(collapsibleOpen(view, '运行状态'), false)
  const folded = dump(view)
  assert.ok(folded.includes('桥日志尾部'))
  assert.ok(folded.includes('96 B · 更新于'))
  assert.ok(folded.includes('在线 · pid 12345 · 重启 0 次'))

  await view.press({ text: '重启桥' })
  assert.equal(restartCalls, 1)
  const after = dump(view)
  assert.ok(after.includes('54321'))
  assert.ok(after.includes('已重启飞书桥 (pid 54321)'))
  assert.equal(collapsibleOpen(view, '运行状态'), false)
  assert.equal(collapsibleOpen(view, '主题 (feishu/topics.json)'), true)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('shows disabled state with restart disabled and updates on refresh', async () => {
  let current = makeSnapshot({ state: 'disabled', manageBridge: false })
  const host = mockHost({
    requests: {
      'bridge.status': () => current,
      'bridge.restart': () => {
        throw new Error('must not be called while disabled')
      }
    }
  })
  const view = await mount(panel, { host })
  const tree = dump(view)
  assert.ok(tree.includes('离线'))
  assert.ok(tree.includes('manageBridge=false'))
  assert.ok(tree.includes('桥未运行'))
  assert.ok(tree.includes('"disabled":true'))

  current = makeSnapshot({
    now: current.now + 1000,
    state: 'disabled',
    manageBridge: false,
    launchdLoaded: true
  })
  await view.press({ text: '刷新' })
  const after = dump(view)
  assert.ok(after.includes('在线 (launchd)'))
  assert.ok(after.includes('当前由 launchd 托管'))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('shows a blocking callout when launchd holds the bridge', async () => {
  const host = mockHost({
    requests: {
      'bridge.status': () =>
        makeSnapshot({
          state: 'blocked',
          manageBridge: true,
          launchdLoaded: true,
          blockedReason: 'launchd'
        })
    }
  })
  const view = await mount(panel, { host })
  const tree = dump(view)
  assert.ok(tree.includes('未启动'))
  assert.ok(tree.includes('launchctl bootout'))
  assert.ok(tree.includes('自动'))
  assert.ok(tree.includes('"disabled":true'))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('shows another bridge process conflict and backoff guidance', async () => {
  const host = mockHost({
    requests: {
      'bridge.status': () =>
        makeSnapshot({
          state: 'blocked',
          manageBridge: true,
          blockedReason: 'other-process',
          externalPid: 4242
        })
    }
  })
  const view = await mount(panel, { host })
  const tree = dump(view)
  assert.ok(tree.includes('4242'))
  assert.ok(tree.includes('其他桥进程'))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('updates from worker bridge.changed posts', async () => {
  const host = mockHost({
    requests: {
      'bridge.status': () => makeSnapshot({ state: 'running', manageBridge: true, pid: 111 })
    }
  })
  const view = await mount(panel, { host })
  assert.ok(dump(view).includes('111'))
  await view.post(
    'bridge.changed',
    makeSnapshot({ now: FIXTURE_NOW + 1000, state: 'running', manageBridge: true, pid: 222, restarts: 3 })
  )
  const after = dump(view)
  assert.ok(after.includes('222'))
  assert.ok(after.includes('3'))
  await view.unmount()
})

test('surfaces status request errors', async () => {
  const host = mockHost({
    requests: {
      'bridge.status': () => {
        throw hostError('action_failed', 'worker unavailable')
      }
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  const tree = dump(view)
  assert.ok(tree.includes('读取状态失败'))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('restart failure is shown without updating the snapshot', async () => {
  const current = makeSnapshot({ state: 'running', manageBridge: true, pid: 333 })
  const host = mockHost({
    requests: {
      'bridge.status': () => current,
      'bridge.restart': () => {
        throw hostError('timeout', 'restart timed out')
      }
    }
  })
  const view = await mount(panel, { host })
  await view.press({ text: '重启桥' })
  await view.settled()
  const tree = dump(view)
  assert.ok(tree.includes('重启失败'))
  assert.ok(tree.includes('333'))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('chat section refreshes manually and keeps old messages on error', async () => {
  const inputs: unknown[] = []
  let current = makeSnapshot({ state: 'running', manageBridge: true, pid: 12345 })
  const host = mockHost({
    requests: {
      'bridge.status': (input) => {
        inputs.push(input)
        return current
      }
    }
  })
  const view = await mount(panel, { host })
  assert.deepEqual(inputs, [undefined])
  assert.ok(dump(view).includes('帮我看看今天飞书桥有没有漏消息'))

  current = makeSnapshot({
    now: current.now + 1000,
    state: 'running',
    manageBridge: true,
    pid: 12345,
    chat: {
      fetchedAt: current.now + 1000,
      messages: [
        {
          messageId: 'om_new',
          time: '2026-12-19 21:31',
          sender: 'bot',
          kind: 'text',
          text: '手动刷新后的最新回复',
          isReply: false,
          images: []
        }
      ]
    }
  })
  await view.press({ text: '刷新聊天' })
  assert.deepEqual(inputs[inputs.length - 1], { refreshChat: true })
  const after = dump(view)
  assert.ok(after.includes('手动刷新后的最新回复'))
  assert.ok(!after.includes('帮我看看今天飞书桥有没有漏消息'))

  // A failed refresh keeps the old message and shows the error line.
  current = makeSnapshot({
    now: current.now + 1000,
    state: 'running',
    manageBridge: true,
    pid: 12345,
    chat: {
      fetchedAt: current.now,
      messages: current.chat.messages,
      error: 'lark-cli 超时（10 秒）'
    }
  })
  await view.press({ text: '刷新聊天' })
  const failed = dump(view)
  assert.ok(failed.includes('刷新聊天失败'))
  assert.ok(failed.includes('lark-cli 超时（10 秒）'))
  assert.ok(failed.includes('显示上次成功的数据'))
  assert.ok(failed.includes('手动刷新后的最新回复'))
  assert.ok(failed.includes('刷新失败'))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('chat section shows a loading line before the first fetch and folds on toggle', async () => {
  const host = mockHost({
    requests: {
      'bridge.status': () =>
        makeSnapshot({
          state: 'running',
          manageBridge: true,
          pid: 777,
          chat: { fetchedAt: null, messages: [], error: null }
        })
    }
  })
  const view = await mount(panel, { host })
  const tree = dump(view)
  assert.ok(tree.includes('正在读取聊天记录…'))
  assert.ok(tree.includes('尚未刷新'))
  assert.equal(collapsibleOpen(view, '飞书聊天记录'), true)
  await view.toggle({ type: 'Collapsible', label: '飞书聊天记录' })
  assert.equal(collapsibleOpen(view, '飞书聊天记录'), false)
  const folded = dump(view)
  assert.ok(folded.includes('飞书聊天记录'))
  assert.ok(folded.includes('尚未刷新'))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})


test('renders chat image thumbnails as plugin-relative Images, fallbacks and text alongside images', async () => {
  const host = mockHost({
    requests: {
      'bridge.status': () => makeSnapshot({ state: 'running', manageBridge: true, pid: 12345 })
    }
  })
  const view = await mount(panel, { host })
  const tree = dump(view)
  assert.ok(tree.includes('"type":"Image"'))
  assert.ok(tree.includes('".git/chat-images/0000000000000000000000000000000000000000.jpg"'))
  assert.ok(tree.includes('"alt":"图片"'))
  assert.ok(tree.includes('"size":"md"'))
  assert.ok(tree.includes('"fit":"contain"'))
  assert.ok(tree.includes('"rounded":true'))
  assert.ok(!tree.includes('"type":"Markdown"'))
  assert.ok(!tree.includes('data:image'))
  assert.ok(tree.includes('[图片：下载失败]'))
  assert.ok(tree.includes('帮我看看今天飞书桥有没有漏消息'))
  assert.deepEqual(view.errors, [])
  await view.unmount()

  const host2 = mockHost({
    requests: {
      'bridge.status': () =>
        makeSnapshot({
          state: 'running',
          manageBridge: true,
          pid: 12345,
          chat: {
            messages: [
              {
                messageId: 'om_mixed',
                time: '2026-12-19 21:30',
                sender: 'owner',
                kind: 'post',
                text: '这个图片展示不了也',
                isReply: false,
                images: [
                  {
                    messageId: 'om_mixed',
                    fileKey: 'img_v3_mixed_123456',
                    src: '.orca/chat-images/1111111111111111111111111111111111111111.jpg',
                    note: null
                  }
                ]
              }
            ]
          }
        })
    }
  })
  const view2 = await mount(panel, { host: host2 })
  const mixed = dump(view2)
  assert.ok(mixed.includes('这个图片展示不了也'))
  assert.ok(mixed.includes('.orca/chat-images/1111111111111111111111111111111111111111.jpg'))
  assert.ok(mixed.includes('"type":"Image"'))
  assert.deepEqual(view2.errors, [])
  await view2.unmount()
})

test('shows resolved setting sources and the unconfigured botHome state', async () => {
  const host = mockHost({
    requests: {
      'bridge.status': () => makeSnapshot({ state: 'running', manageBridge: true, pid: 12345 })
    }
  })
  const view = await mount(panel, { host })
  const tree = dump(view)
  assert.ok(tree.includes('topics.json'))
  assert.ok(tree.includes('bridge-config.json'))
  assert.ok(tree.includes('自动检测'))
  assert.ok(tree.includes('ownerChatId'))
  assert.ok(tree.includes('ownerOpenId'))
  assert.deepEqual(view.errors, [])
  await view.unmount()

  const missingHost = mockHost({
    requests: {
      'bridge.status': () =>
        makeSnapshot({ state: 'blocked', manageBridge: true, pid: null, botHome: '', blockedReason: 'config' })
    }
  })
  const missingView = await mount(panel, { host: missingHost })
  const missingTree = dump(missingView)
  assert.ok(missingTree.includes('未配置'))
  assert.ok(missingTree.includes('未设置 botHome'))
  assert.ok(missingTree.includes('Settings'))
  assert.ok(missingTree.includes('"disabled":true'))
  assert.deepEqual(missingView.errors, [])
  assert.deepEqual(missingView.refusals, [])
  await missingView.unmount()
})

test('shows personal watch, consumers, drafts, autoSend, audit and error log sections', async () => {
  const base = makeSnapshot({ state: 'running', manageBridge: true, pid: 12345 })
  const host = mockHost({
    requests: {
      'bridge.status': () =>
        makeSnapshot({
          state: 'running',
          manageBridge: true,
          pid: 12345,
          personal: {
            ...base.personal,
            errors: {
              ...base.personal.errors,
              tail: '2026-12-30 09:01:00 sweep error: timeout'
            }
          }
        })
    }
  })
  const view = await mount(panel, { host })
  const tree = dump(view)
  assert.ok(tree.includes('事件消费者（receive / reaction）'))
  assert.ok(tree.includes('2/2 在线 · receive 在线 · reaction 在线'))
  assert.ok(tree.includes('个人监听与草稿'))
  assert.ok(tree.includes('监听开启'))
  assert.equal(collapsibleOpen(view, '个人监听与草稿'), false)
  assert.equal(collapsibleOpen(view, 'autoSend 与白名单'), false)
  assert.ok(tree.includes('开启 · dryRun · 最低 high · 白名单 1'))

  await view.toggle({ type: 'Collapsible', label: '个人监听与草稿' })
  const personalTree = dump(view)
  assert.ok(personalTree.includes('2026-12-19 20:55'))
  assert.ok(personalTree.includes('待发草稿'))
  assert.ok(personalTree.includes('#a1b2'))
  assert.ok(personalTree.includes('最近草稿 / 发送记录'))
  assert.ok(personalTree.includes('抽检包和人工质检有什么区别'))

  await view.toggle({ type: 'Collapsible', label: '事件消费者（receive / reaction）' })
  assert.ok(dump(view).includes('im.message.reaction.created_v1'))

  await view.toggle({ type: 'Collapsible', label: 'autoSend 与白名单' })
  const autoTree = dump(view)
  assert.ok(autoTree.includes('oc_allowed_chat'))
  assert.ok(autoTree.includes('本小时已自动发 0 / 5'))
  assert.ok(autoTree.includes('生产变更'))

  await view.toggle({ type: 'Collapsible', label: '错误日志尾部' })
  assert.ok(dump(view).includes('sweep error: timeout'))

  await view.toggle({ type: 'Collapsible', label: '发送审计 (qa/audit.jsonl)' })
  assert.ok(dump(view).includes('draft_created'))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('marks external drafts in the personal draft list', async () => {
  const base = makeSnapshot({ state: 'running', manageBridge: true, pid: 12345 })
  const externalDraft = {
    ...base.personal.drafts.pending[0],
    id: 'e1e1',
    external: true,
    status: 'manual',
    chatType: 'group',
    chatName: '小智的课题',
    source: '群：小智的课题'
  }
  const host = mockHost({
    requests: {
      'bridge.status': () =>
        makeSnapshot({
          state: 'running',
          manageBridge: true,
          pid: 12345,
          personal: {
            ...base.personal,
            drafts: {
              ...base.personal.drafts,
              pendingCount: 1,
              pending: [externalDraft],
              recent: [externalDraft]
            }
          }
        })
    }
  })
  const view = await mount(panel, { host })
  await view.toggle({ type: 'Collapsible', label: '个人监听与草稿' })
  const tree = dump(view)
  assert.ok(tree.includes('#e1e1'))
  assert.ok(tree.includes('external'))
  assert.ok(tree.includes('小智的课题'))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
