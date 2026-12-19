// Components panel for the Feishu bridge plugin. No build step: Orca transpiles this TSX when
// the panel loads. State lives in atoms; files are read by the worker, never here.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  CodeView,
  Heading,
  KeyValue,
  List,
  ListItem,
  plugin,
  read,
  Row,
  set,
  Skeleton,
  Stack,
  Text,
  type PanelContext,
  type Tone
} from 'orca'
import type { BridgeSnapshot } from './protocol'

type KeyValueItem = { label: string; value: string | number | boolean | null; tone?: Tone; code?: boolean }

const snapshot = atom<BridgeSnapshot | null>(null)
const requestError = atom<string | null>(null)
const action = atom<{ ok: boolean; message: string } | null>(null)
const busy = atom(false)
const loading = atom(true)

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

function applySnapshot(next: BridgeSnapshot): void {
  const current = read(snapshot)
  if (current && next.now < current.now) return
  set(snapshot, next)
}

function fmtTime(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—'
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`
  return `${(n / (1024 * 1024)).toFixed(1)} MiB`
}

interface StatusView {
  badge: string
  tone: Tone
  detail: string
  guidance: string | null
}

function describe(snap: BridgeSnapshot): StatusView {
  const rt = snap.runtime
  if (rt.state === 'running') {
    return {
      badge: '在线',
      tone: 'success',
      detail: `运行中${rt.pid !== null ? ` · pid ${rt.pid}` : ''}`,
      guidance: null
    }
  }
  if (rt.state === 'blocked') {
    if (rt.blockedReason === 'launchd') {
      if (snap.launchd.loaded) {
        return {
          badge: '未启动',
          tone: 'warning',
          detail: `launchd 服务 ${snap.launchd.label} 仍在加载`,
          guidance:
            `为避免两条长连接，插件不会启动自己的桥。默认 manageBridge=true：先停掉 launchd（launchctl bootout gui/$(id -u)/${snap.launchd.label}），` +
            '确认没有 feishu_bridge.py 进程后，插件会在约 2 秒内自动开始守护（切换步骤见 README.md）。'
        }
      }
      return {
        badge: '未启动',
        tone: 'warning',
        detail: `无法确认 launchd 状态（${snap.launchd.error ?? '未知错误'}）`,
        guidance: '为避免双长连接，未启动桥。检查 launchctl 是否可用后会自动重试。'
      }
    }
    return {
      badge: '未启动',
      tone: 'warning',
      detail: `检测到其他桥进程${snap.externalPid !== null ? ` (pid ${snap.externalPid})` : ''}`,
      guidance: '为避免双长连接，插件不会启动自己的桥。确认并停止该进程后会自动重试。'
    }
  }
  if (rt.state === 'backoff') {
    const exit = rt.lastExit
    const reason = exit
      ? `上次退出 code=${exit.code ?? 'null'} signal=${exit.signal ?? 'null'} @ ${fmtTime(exit.at)}`
      : '桥已退出'
    const next = rt.nextRestartAt !== null ? `，下次重试 ${fmtTime(rt.nextRestartAt)}` : ''
    return {
      badge: '重连中',
      tone: 'warning',
      detail: `${reason}${next}`,
      guidance: rt.lastError ? `最近错误：${rt.lastError}` : null
    }
  }
  if (rt.state === 'starting') {
    return { badge: '启动中', tone: 'accent', detail: '正在启动桥进程', guidance: null }
  }
  if (rt.state === 'stopping') {
    return { badge: '停止中', tone: 'neutral', detail: '正在停止桥进程', guidance: null }
  }
  if (rt.state === 'error') {
    return { badge: '错误', tone: 'danger', detail: rt.lastError ?? '未知错误', guidance: null }
  }
  // disabled (manageBridge=false, explicit opt-out): show whether something else keeps the bridge online.
  if (snap.launchd.loaded) {
    return {
      badge: '在线 (launchd)',
      tone: 'success',
      detail: `当前由 launchd 托管 (${snap.launchd.label})，插件只观察不启动`,
      guidance: '当前 manageBridge=false（手动关闭），插件只观察不启动。打开 manageBridge 后，停掉 launchd 时插件会自动接管；步骤见 README.md。'
    }
  }
  if (snap.externalPid !== null) {
    return {
      badge: '在线 (外部)',
      tone: 'success',
      detail: `外部桥进程 pid ${snap.externalPid}`,
      guidance: '插件未接管（manageBridge=false）。'
    }
  }
  if (snap.launchd.error !== null) {
    return {
      badge: '离线',
      tone: 'warning',
      detail: `manageBridge=false，且无法确认 launchd 状态：${snap.launchd.error}`,
      guidance: null
    }
  }
  return {
    badge: '离线',
    tone: 'neutral',
    detail: '未运行（manageBridge=false，且未检测到 launchd 服务）',
    guidance: null
  }
}

function canRestart(snap: BridgeSnapshot): boolean {
  return (
    snap.settings.manageBridge &&
    snap.runtime.state !== 'blocked' &&
    snap.runtime.state !== 'stopping' &&
    !snap.launchd.loaded &&
    snap.launchd.error === null &&
    snap.externalPid === null
  )
}

async function refresh(): Promise<void> {
  set(loading, true)
  try {
    const next = await plugin.request('bridge.status')
    applySnapshot(next)
    set(requestError, null)
  } catch (err) {
    set(requestError, `读取状态失败：${errorMessage(err)}`)
  } finally {
    set(loading, false)
  }
}

async function restartBridge(): Promise<void> {
  set(busy, true)
  set(action, null)
  try {
    const result = await plugin.request('bridge.restart')
    applySnapshot(result.snapshot)
    set(action, { ok: result.ok, message: result.message })
  } catch (err) {
    set(action, { ok: false, message: `重启失败：${errorMessage(err)}` })
  } finally {
    set(busy, false)
  }
}

/** Runs once before the first render; subscriptions end with the panel. */
export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('bridge.changed', (next) => {
      applySnapshot(next)
      set(requestError, null)
      set(loading, false)
    })
  )
  void refresh()
}

export default function Panel() {
  const snap = read(snapshot)
  const error = read(requestError)
  const result = read(action)
  const isBusy = read(busy)
  const isLoading = read(loading)

  const view = snap ? describe(snap) : null
  const restartable = snap ? canRestart(snap) : false

  const statusItems: KeyValueItem[] = snap
    ? [
        { label: '状态', value: view ? view.detail : '—', tone: view?.tone },
        { label: 'PID', value: snap.runtime.pid !== null ? String(snap.runtime.pid) : '—', code: snap.runtime.pid !== null },
        { label: '重启次数', value: snap.runtime.restarts },
        {
          label: '上次退出',
          value: snap.runtime.lastExit
            ? `code ${snap.runtime.lastExit.code ?? 'null'} / signal ${snap.runtime.lastExit.signal ?? 'null'} · ${fmtTime(snap.runtime.lastExit.at)}`
            : '—'
        },
        {
          label: '下次自动重启',
          value: snap.runtime.nextRestartAt !== null ? fmtTime(snap.runtime.nextRestartAt) : '—'
        },
        {
          label: 'launchd',
          value: `${snap.launchd.label}: ${snap.launchd.loaded ? '已加载' : snap.launchd.error !== null ? `检测失败（${snap.launchd.error}）` : '未加载'}`,
          tone: snap.launchd.loaded ? 'warning' : snap.launchd.error !== null ? 'danger' : undefined
        },
        {
          label: '外部桥进程',
          value: snap.externalPid !== null ? `pid ${snap.externalPid}` : '无',
          tone: snap.externalPid !== null ? 'warning' : undefined
        },
        { label: '管理开关', value: snap.settings.manageBridge ? '开启 (manageBridge=true)' : '关闭 (manageBridge=false)' },
        { label: 'botHome', value: snap.settings.botHome, code: true },
        { label: '脚本', value: snap.settings.scriptPath, code: true },
        { label: '自动化 ID', value: snap.settings.automationId, code: true }
      ]
    : []

  const sweepItems: KeyValueItem[] = snap
    ? [
        {
          label: '状态',
          value:
            snap.sweep.expectedSeconds <= 0
              ? '已禁用 (FEISHU_SWEEP_SECONDS=0)'
              : snap.sweep.stale
                ? '已过期（未按时更新）'
                : snap.sweep.exists && snap.sweep.lastCheckMs !== null
                  ? '正常'
                  : snap.sweep.error
                    ? `读取失败：${snap.sweep.error}`
                    : '状态文件不存在',
          tone:
            snap.sweep.expectedSeconds <= 0
              ? undefined
              : snap.sweep.stale
                ? 'warning'
                : snap.sweep.exists && snap.sweep.lastCheckMs !== null
                  ? 'success'
                  : 'neutral'
        },
        { label: 'last_check', value: fmtTime(snap.sweep.lastCheckMs) },
        {
          label: '距今',
          value: snap.sweep.ageSeconds !== null ? `${Math.round(snap.sweep.ageSeconds)} 秒` : '—'
        },
        { label: '期望间隔', value: `${snap.sweep.expectedSeconds} 秒` },
        { label: '状态文件', value: snap.sweep.path, code: true }
      ]
    : []

  const topicItems: KeyValueItem[] = snap
    ? [
        { label: '总计', value: snap.topics.total },
        { label: '活跃', value: snap.topics.active, tone: snap.topics.active > 0 ? 'success' : undefined },
        { label: '归档', value: snap.topics.archived },
        { label: 'updated_at', value: snap.topics.updatedAt ?? '—' }
      ]
    : []

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading>飞书桥</Heading>
        {view ? <Badge tone={view.tone}>{view.badge}</Badge> : <Badge tone="neutral">加载中</Badge>}
      </Row>
      <Text muted size="xs">
        监管本地 feishu_bridge.py：不改脚本、不写 bot home、不操作 launchd 服务。长连接、队列、主题路由保持原样。
      </Text>

      {error ? (
        <Callout tone="danger" title="读取状态失败">
          {error}
        </Callout>
      ) : null}

      {snap && view?.guidance ? (
        <Callout tone={view.tone === 'success' ? 'neutral' : 'warning'} title={view.badge === '在线 (launchd)' ? '当前由 launchd 托管' : undefined}>
          {view.guidance}
        </Callout>
      ) : null}

      {snap && snap.runtime.state === 'disabled' && !snap.launchd.loaded && snap.externalPid === null && snap.launchd.error === null ? (
        <Callout tone="neutral" title="桥未运行">
          manageBridge 已关闭（手动关闭）且未检测到 launchd 服务。打开 manageBridge 后插件会启动并守护桥。
        </Callout>
      ) : null}

      <Row gap="xs" wrap>
        <Button
          icon="refresh"
          tone="accent"
          onPress={restartBridge}
          disabled={!snap || !restartable || isBusy}
          tooltip={
            snap && !restartable
              ? snap.settings.manageBridge
                ? '当前存在冲突，插件不会重启桥'
                : 'manageBridge 关闭时不会启动或重启桥'
              : undefined
          }
        >
          {isBusy ? '重启中…' : '重启桥'}
        </Button>
        <Button variant="ghost" icon="refresh" onPress={refresh} disabled={isBusy || isLoading}>
          刷新
        </Button>
      </Row>

      {result ? (
        <Callout tone={result.ok ? 'success' : 'danger'}>{result.message}</Callout>
      ) : null}

      {snap ? (
        <>
          <Card title="运行状态">
            <KeyValue items={statusItems} />
          </Card>

          <Card title="桥日志尾部">
            <Stack gap="xs">
              <Text muted size="xs">
                {snap.log.path}
                {snap.log.exists
                  ? ` · ${fmtBytes(snap.log.size)} · 更新于 ${fmtTime(snap.log.mtimeMs)}`
                  : '（文件不存在）'}
              </Text>
              {snap.log.error ? (
                <Text tone="danger" size="xs">
                  读取日志失败：{snap.log.error}
                </Text>
              ) : (
                <CodeView
                  code={snap.log.tail || '（日志为空）'}
                  language="text"
                  lineNumbers={false}
                  wrap
                  maxHeight="md"
                />
              )}
            </Stack>
          </Card>

          <Card title="补漏线程状态 (feishu-bridge-sweep.json)">
            <Stack gap="xs">
              <KeyValue items={sweepItems} />
            </Stack>
          </Card>

          <Card title="主题 (feishu/topics.json)">
            <Stack gap="sm">
              <KeyValue items={topicItems} />
              {snap.topics.error ? (
                <Text tone="danger" size="xs">
                  读取主题失败：{snap.topics.error}
                </Text>
              ) : snap.topics.recent.length > 0 ? (
                <List label="最近活跃主题">
                  {snap.topics.recent.map((topic) => (
                    <ListItem
                      key={topic.slug || topic.name}
                      title={topic.name}
                      description={`${topic.slug} · ${topic.lastActive ?? '—'}`}
                    />
                  ))}
                </List>
              ) : (
                <Text muted size="xs">
                  暂无活跃主题
                </Text>
              )}
              <Text muted size="xs">
                {snap.topics.path}
              </Text>
            </Stack>
          </Card>
        </>
      ) : isLoading && !error ? (
        <Card title="运行状态">
          <Skeleton shape="block" lines={4} label="正在读取状态" />
        </Card>
      ) : null}

      <Text muted size="xs">
        设置项在 Orca Settings → Plugins → 飞书桥 中修改（manageBridge 默认开启；检测到 launchd 或另一个桥进程时会显示冲突且不启动）。切换步骤见 README.md。
      </Text>
    </Stack>
  )
}
