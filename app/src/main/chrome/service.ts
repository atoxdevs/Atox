import { mainAccountId, type AgentAccount } from '../../shared/accounts'
import type { ChromeStatus } from '../../shared/chrome'
import type { AccountService } from '../accounts/service'
import type { AgentLaunch, ChromeRoute } from '../conversations/types'
import { JsonFileWriter, readVersionedJson } from '../jsonFile'
import type { ChromeCatalog, ChromeProbe } from './probe'
import { ChromeRelayHub } from './relay'

const STATE_VERSION = 1

type ProbeResult = 'connected' | 'disconnected' | 'unavailable'

/** Основной аккаунт Claude: сессии без выбранного аккаунта работают под ним. */
const MAIN_ACCOUNT = mainAccountId('claude')

/**
 * Сколько раз спрашивать аккаунт, прежде чем решить, что расширения у него нет. Расширение
 * переподключается к мосту claude.ai, и в эти секунды Claude Code его не видит.
 */
const PROBE_ATTEMPTS = 2

/** Не чаще этого Atox ищет расширение заново, когда инструмент браузера его не нашёл. */
const RECHECK_INTERVAL_MS = 60_000

interface ChromeFile {
  version: typeof STATE_VERSION
  /** Аккаунт, через который браузер получают чаты остальных аккаунтов. */
  accountId: string | null
  /** Аккаунты, которым расширение было видно при последней удачной проверке. */
  connected?: string[]
}

export interface ChromeServices {
  accounts: Pick<AccountService, 'list' | 'launchOf'>
  probe(launch: AgentLaunch): Promise<ChromeProbe>
  /** Аккаунт, выбранный для Chrome в настройках; `null` — Atox находит его сам. */
  chosenAccount(): string | null
  onChange(status: ChromeStatus): void
  /** Пути к браузеру сменились: сессии со старым путём нужно перезапустить. */
  onRouteChanged(): void
}

/**
 * Claude in Chrome во всех чатах. Расширение Chrome видно Claude Code только под тем аккаунтом
 * claude.ai, в который вошло расширение, поэтому чаты остальных аккаунтов Atox браузера не
 * видели. Atox находит аккаунт, которому расширение видно: его чаты включают браузер сами,
 * а чаты остальных получают его через Claude Code под этим аккаунтом (`ChromeRoute`).
 */
export class ChromeService {
  private state: ChromeStatus['state'] = 'disconnected'
  private checkedAt: number | null = null
  private checking: Promise<ChromeStatus> | null = null
  /** Аккаунты, вошедшие в Claude, при последней проверке: сменились — проверить снова. */
  private checkedAccounts = ''
  /** Инструменты сервера браузера: их список одинаков у всех аккаунтов. */
  private catalogCache: ChromeCatalog | null = null
  private catalogLoading: Promise<ChromeCatalog> | null = null
  /** Общий сервер браузера для чатов остальных аккаунтов — под аккаунтом `accountId`. */
  private relay: { accountId: string; hub: ChromeRelayHub } | null = null

  private constructor(
    /** Аккаунт, через который браузер получают остальные. */
    private primary: string | null,
    /** Аккаунты, которым расширение видно. */
    private connected: string[],
    private readonly services: ChromeServices,
    private readonly file: JsonFileWriter
  ) {}

  static async load(services: ChromeServices, filePath: string): Promise<ChromeService> {
    const saved = await readVersionedJson<ChromeFile>(filePath, STATE_VERSION).catch(
      () => undefined
    )
    const primary = typeof saved?.accountId === 'string' ? saved.accountId : null
    const connected = Array.isArray(saved?.connected)
      ? saved.connected.filter((id): id is string => typeof id === 'string')
      : []
    return new ChromeService(primary, connected, services, new JsonFileWriter(filePath))
  }

  status(): ChromeStatus {
    return {
      state: this.state,
      accountId: this.chromeAccount(),
      connectedAccounts: this.connected.filter((id) => this.exists(id)),
      checkedAt: this.checkedAt
    }
  }

  /**
   * Ключ пути к браузеру для сессии аккаунта `account` (нет — основного): у сессии, ключ
   * которой стал другим, путь к браузеру устарел.
   */
  routeKey(account: string | undefined): string {
    const session = account ?? MAIN_ACCOUNT
    const primary = this.chromeAccount()
    // Свой мост сессии — только у аккаунта, через который браузер проверен. Расширение может
    // числиться и у другого аккаунта, но не отвечать (например, ждёт подтверждения в Chrome):
    // один аккаунт для всех чатов надёжнее и понятнее.
    if (!primary || primary === session || this.sameLogin(primary, session)) {
      return 'native'
    }
    return `relay:${primary}`
  }

  /** Как сессии аккаунта `account` получить браузер. */
  route(account: string | undefined): ChromeRoute {
    const key = this.routeKey(account)
    const primary = this.chromeAccount()
    if (key === 'native' || !primary) {
      return { kind: 'native', key: 'native' }
    }
    return {
      kind: 'relay',
      key,
      call: (params) => this.relayHub(primary).call(params),
      catalog: () => this.catalog(primary)
    }
  }

  /** Ищет, каким аккаунтам Claude расширение Chrome видно. */
  check(): Promise<ChromeStatus> {
    this.checking ??= this.findAccounts().finally(() => {
      this.checking = null
    })
    return this.checking
  }

  /**
   * «Reconnect» в настройках: ищет расширение заново, и сессии, которым теперь нужен другой
   * путь к браузеру, перезапускаются. Свой мост сессия переподключает сама при вызове браузера.
   */
  async reconnect(): Promise<ChromeStatus> {
    const status = await this.check()
    this.services.onRouteChanged()
    return status
  }

  /** Для Chrome выбрали другой аккаунт в настройках: сессиям нужен новый путь к браузеру. */
  chosenChanged(): void {
    this.services.onChange(this.status())
    this.services.onRouteChanged()
  }

  /** Инструмент браузера в чате не нашёл расширение: возможно, оно вошло в другой аккаунт. */
  noteDisconnected(): void {
    if (!this.checking && Date.now() - (this.checkedAt ?? 0) > RECHECK_INTERVAL_MS) {
      void this.check()
    }
  }

  /** Список аккаунтов изменился: вошли, вышли или удалили аккаунт. */
  accountsChanged(accounts: AgentAccount[]): void {
    const ids = new Set([MAIN_ACCOUNT, ...accounts.map(({ id }) => id)])
    const primary = this.primary && ids.has(this.primary) ? this.primary : null
    // Аккаунт удалили: его сессии и так закрыты, остальным нужен свой путь.
    this.remember(
      primary,
      this.connected.filter((id) => ids.has(id))
    )
    if (signedInKey(accounts) !== this.checkedAccounts && this.checkedAt !== null) {
      void this.check()
    }
  }

  flush(): Promise<void> {
    return this.file.flush()
  }

  /** Atox закрывается: сервер браузера для чатов остальных аккаунтов больше не нужен. */
  dispose(): void {
    this.relay?.hub.close()
    this.relay = null
  }

  private relayHub(accountId: string): ChromeRelayHub {
    if (this.relay?.accountId !== accountId) {
      this.relay?.hub.close()
      this.relay = {
        accountId,
        hub: new ChromeRelayHub(() => this.services.accounts.launchOf(accountId))
      }
    }
    return this.relay.hub
  }

  private async findAccounts(): Promise<ChromeStatus> {
    this.setState('checking')
    const accounts = claudeAccounts(this.services.accounts.list())
    this.checkedAccounts = signedInKey(accounts)
    // Один вход claude.ai в нескольких аккаунтах Atox проверять несколько раз незачем.
    const emails = new Set<string>()
    const candidates = accounts.filter(({ signedIn, email }) => {
      if (signedIn === false || (email && emails.has(email))) {
        return false
      }
      if (email) {
        emails.add(email)
      }
      return true
    })
    // По очереди: несколько подключений к мосту сразу иногда не видят расширение.
    const results: ProbeResult[] = []
    for (const { id } of candidates) {
      results.push(await this.probe(id))
    }
    const found = candidates.filter((_, index) => results[index] === 'connected')
    const installed = results.some((result) => result !== 'unavailable')
    this.checkedAt = Date.now()
    if (found.length > 0) {
      const connected = accounts
        .filter((account) =>
          found.some(({ id, email }) => id === account.id || (email && email === account.email))
        )
        .map(({ id }) => id)
      // Основной, если расширение видно ему; иначе прежний, пока видно ему; иначе первый.
      // Расширение может числиться и у другого аккаунта, но не отвечать: выбор не должен
      // уходить к нему из-за одной неудачной проверки.
      const primary = connected.includes(MAIN_ACCOUNT)
        ? MAIN_ACCOUNT
        : this.primary && connected.includes(this.primary)
          ? this.primary
          : found[0]!.id
      this.remember(primary, connected)
    }
    // Расширение не нашлось (Chrome закрыт): пути не меняются — откроют, и всё заработает.
    this.setState(
      found.length > 0
        ? 'connected'
        : installed || candidates.length === 0
          ? 'disconnected'
          : 'unavailable'
    )
    return this.status()
  }

  private async probe(accountId: string): Promise<ProbeResult> {
    let launch: AgentLaunch
    try {
      launch = await this.services.accounts.launchOf(accountId)
    } catch {
      return 'unavailable'
    }
    for (let attempt = 0; attempt < PROBE_ATTEMPTS; attempt++) {
      const { connected, catalog } = await this.services
        .probe(launch)
        .catch((): ChromeProbe => ({ connected: false }))
      if (catalog) {
        this.catalogCache = catalog
      }
      if (connected) {
        return 'connected'
      }
    }
    return 'disconnected'
  }

  /**
   * Инструменты сервера браузера. Обычно они уже известны с поиска расширения; иначе их
   * один раз спрашивают у Claude Code под аккаунтом `accountId`.
   */
  private catalog(accountId: string): Promise<ChromeCatalog> {
    if (this.catalogCache) {
      return Promise.resolve(this.catalogCache)
    }
    this.catalogLoading ??= this.services.accounts
      .launchOf(accountId)
      .then((launch) => this.services.probe(launch))
      .then(({ catalog }) => {
        if (!catalog) {
          throw new Error('Claude Code did not list the Claude in Chrome tools.')
        }
        this.catalogCache = catalog
        return catalog
      })
      .finally(() => {
        this.catalogLoading = null
      })
    return this.catalogLoading
  }

  private remember(primary: string | null, connected: string[]): void {
    const sorted = [...connected].sort()
    if (primary === this.primary && sorted.join() === this.connected.join()) {
      return
    }
    this.primary = primary
    this.connected = sorted
    this.file.write({
      version: STATE_VERSION,
      accountId: primary,
      connected: sorted
    } satisfies ChromeFile)
    this.services.onChange(this.status())
    this.services.onRouteChanged()
  }

  private setState(state: ChromeStatus['state']): void {
    this.state = state
    this.services.onChange(this.status())
  }

  /**
   * Аккаунт, под которым работает Chrome: выбранный в настройках, а без выбора — тот, которому
   * расширение было видно при проверке.
   */
  private chromeAccount(): string | null {
    const chosen = this.services.chosenAccount()
    return chosen && this.exists(chosen) ? chosen : this.knownPrimary()
  }

  /** Аккаунт, через который браузер получают остальные, если он ещё есть в Atox. */
  private knownPrimary(): string | null {
    return this.primary && this.exists(this.primary) ? this.primary : null
  }

  private exists(accountId: string): boolean {
    return (
      accountId === MAIN_ACCOUNT ||
      this.services.accounts.list().some((account) => account.id === accountId)
    )
  }

  /** Аккаунты Atox вошли в один и тот же аккаунт claude.ai. */
  private sameLogin(first: string, second: string): boolean {
    const accounts = this.services.accounts.list()
    const email = (id: string) => accounts.find((account) => account.id === id)?.email
    const firstEmail = email(first)
    return firstEmail !== undefined && firstEmail === email(second)
  }
}

function claudeAccounts(accounts: AgentAccount[]): AgentAccount[] {
  return accounts.filter(({ agent }) => agent === 'claude')
}

/** Какие аккаунты Claude вошли и куда: изменилось — расширение стоит поискать снова. */
function signedInKey(accounts: AgentAccount[]): string {
  return claudeAccounts(accounts)
    .filter(({ signedIn }) => signedIn)
    .map(({ id, email }) => `${id}=${email ?? ''}`)
    .join(',')
}
