/** Учётная запись github.com, в которую выполнен вход в `gh`. */
export interface GitHubAccount {
  login: string
  /** Активная учётная запись `gh`: под ней по умолчанию работают `gh` и git. */
  active: boolean
}

/** Код входа в `gh` через браузер: его вводят на странице `url`. */
export interface GitHubSignIn {
  code: string
  url: string
}

/** Автор коммитов из глобального `git config` и учётная запись gh, чей это адрес. */
export interface CommitIdentity {
  name: string | null
  email: string | null
  /** Учётная запись github.com, которой принадлежит адрес; `null` — неизвестно. */
  owner: string | null
}

/** Хост GitHub, учётные записи которого показывает и использует Atox. */
export const GITHUB_HOST = 'github.com'
