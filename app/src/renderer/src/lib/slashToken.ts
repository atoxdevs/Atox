/** Символы имени команды или скилла: «farq-pr-check», «plugin:skill», «v1.2». */
const NAME_CHAR = /[\w:.-]/

/** «/имя» посреди текста, которое набирается у курсора. */
export interface SlashToken {
  /** Позиция «/». */
  start: number
  /** Конец имени: курсор и идущие за ним символы имени. */
  end: number
  /** Набранное от «/» до курсора. */
  query: string
}

/**
 * Ищет «/имя» у курсора. «/» должен стоять в начале текста или после пробела или переноса
 * строки — иначе это путь или адрес («a/b», «http://», «~/x», «./x»), а не команда.
 */
export function slashTokenAt(text: string, caret: number): SlashToken | undefined {
  let slash = caret
  while (slash > 0 && NAME_CHAR.test(text.charAt(slash - 1))) {
    slash--
  }
  const start = slash - 1
  if (start < 0 || text.charAt(start) !== '/') {
    return undefined
  }
  if (start > 0 && !/\s/.test(text.charAt(start - 1))) {
    return undefined
  }
  let end = caret
  while (end < text.length && NAME_CHAR.test(text.charAt(end))) {
    end++
  }
  return { start, end, query: text.slice(start + 1, caret) }
}
