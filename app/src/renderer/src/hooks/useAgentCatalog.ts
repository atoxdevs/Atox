import { useEffect, useSyncExternalStore } from 'react'
import type { AgentId } from '../../../shared/agents'
import type { AgentCatalog } from '../../../shared/conversation'

const { atox } = window

/** Модели агента; `undefined` — список ещё загружается, `null` — агент не ответил. */
type CatalogState = AgentCatalog | null | undefined

/** Списки моделей одни на всё окно: чаты одного агента показывают один список. */
const catalogs = new Map<AgentId, CatalogState>()
/** Последний запрос на агента: ответ более раннего уже не нужен. */
const requests = new Map<AgentId, Promise<AgentCatalog | null>>()
const listeners = new Set<() => void>()

function setCatalog(agent: AgentId, catalog: CatalogState): void {
  // Тот же список приходит при каждом открытии меню: перерисовывать из-за него нечего.
  if (catalogs.has(agent) && JSON.stringify(catalogs.get(agent)) === JSON.stringify(catalog)) {
    return
  }
  catalogs.set(agent, catalog)
  listeners.forEach((listener) => listener())
}

/**
 * Спрашивает модели агента. Сколько помнить список и не обновился ли агент, решает main: он
 * отвечает из памяти, пока список свежий, поэтому спрашивать можно при каждом открытии меню.
 * Прежний список остаётся на экране, пока не придёт новый, и остаётся, если агент не ответил.
 */
export function loadAgentCatalog(agent: AgentId): void {
  const request = atox.agents.catalog(agent).catch(() => null)
  requests.set(agent, request)
  if (!catalogs.get(agent)) {
    setCatalog(agent, undefined)
  }
  void request.then((result) => {
    // Пока шёл запрос, спросили снова: агент мог обновиться, и верен только новый ответ.
    if (requests.get(agent) !== request) {
      return
    }
    requests.delete(agent)
    setCatalog(agent, result ?? catalogs.get(agent) ?? null)
  })
}

// Вход в другой аккаунт и обновление агента меняют модели: список спрашивается заново.
atox.agents.subscribeListsStale((agent) => {
  if (catalogs.has(agent)) {
    loadAgentCatalog(agent)
  }
})

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Модели агента; `undefined` — список ещё загружается, `null` — агент не ответил. */
export function useAgentCatalog(agent: AgentId): CatalogState {
  const catalog = useSyncExternalStore(subscribe, () => catalogs.get(agent))
  useEffect(() => {
    loadAgentCatalog(agent)
  }, [agent])
  return catalog
}
