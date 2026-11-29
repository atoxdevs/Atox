import { useCallback, useEffect, useState } from 'react'
import { LogOut, Plus } from 'lucide-react'
import type { CommitIdentity, GitHubAccount, GitHubSignIn } from '../../../shared/github'
import { githubAvatarUrl } from '../lib/github'
import { ipcErrorMessage } from '../lib/ipcError'

const { atox } = window

/**
 * Раздел настроек GitHub: учётные записи `gh` на этом компьютере — вход, выход, активная —
 * и автор коммитов из `git config`. Состояние перечитывается, когда окно снова в фокусе:
 * учётную запись могли сменить в терминале.
 */
export function GitHubSettings() {
  const [accounts, setAccounts] = useState<GitHubAccount[] | null>(null)
  const [identity, setIdentity] = useState<CommitIdentity | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [signIn, setSignIn] = useState<GitHubSignIn | null>(null)
  const [error, setError] = useState<string | null>(null)

  const reload = useCallback(() => {
    void atox.github.accounts().then(setAccounts)
    void atox.github.commitIdentity().then(setIdentity)
  }, [])

  useEffect(() => {
    reload()
    window.addEventListener('focus', reload)
    return () => window.removeEventListener('focus', reload)
  }, [reload])

  /** Действие над учётными записями: одно за раз, ошибка — под карточкой. */
  const run = async (key: string, action: () => Promise<void>) => {
    setBusy(key)
    setError(null)
    try {
      await action()
    } catch (reason) {
      setError(ipcErrorMessage(reason))
    } finally {
      setBusy(null)
    }
  }

  const activate = (login: string) =>
    run(`activate:${login}`, async () => {
      setAccounts(await atox.github.activate(login))
      setIdentity(await atox.github.commitIdentity())
    })

  const signOut = (login: string) =>
    run(`sign-out:${login}`, async () => {
      const next = await atox.github.signOut(login)
      if (next) {
        setAccounts(next)
        setIdentity(await atox.github.commitIdentity())
      }
    })

  const startSignIn = () =>
    run('sign-in', async () => {
      setSignIn(await atox.github.signIn())
      try {
        setAccounts(await atox.github.waitSignIn())
        setIdentity(await atox.github.commitIdentity())
      } finally {
        setSignIn(null)
      }
    })

  const cancelSignIn = () => {
    void atox.github.cancelSignIn()
    setSignIn(null)
  }

  const useActive = () =>
    run('identity', async () => {
      setIdentity(await atox.github.useActiveIdentity())
    })

  const active = accounts?.find((account) => account.active) ?? null
  const mismatch =
    active !== null &&
    identity?.owner != null &&
    identity.owner.toLowerCase() !== active.login.toLowerCase()

  return (
    <div className="settings__group">
      <div className="settings__subgroup">
        <h2 className="settings__subgroup-title">GitHub CLI accounts</h2>
        <div className="settings__card">
          {accounts === null ? (
            <div className="settings__row">
              <span className="settings__description">Loading accounts…</span>
            </div>
          ) : (
            accounts.map(({ login, active: isActive }) => (
              <div key={login} className="settings__row">
                <span className="github-account">
                  <img className="github-account__avatar" src={githubAvatarUrl(login)} alt="" />
                  <span className="settings__label">
                    <span>{login}</span>
                    <span className="settings__description">
                      {isActive ? 'Agents and Terminal push as this account' : 'github.com'}
                    </span>
                  </span>
                </span>
                <span className="account-actions">
                  {isActive ? (
                    <span className="github-account__badge">Active</span>
                  ) : (
                    <button
                      type="button"
                      className="settings__button"
                      disabled={busy !== null}
                      onClick={() => void activate(login)}
                    >
                      {busy === `activate:${login}` ? 'Switching…' : 'Make Active'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`Sign out of ${login}`}
                    title="Sign Out"
                    disabled={busy !== null}
                    onClick={() => void signOut(login)}
                  >
                    <LogOut className="icon" />
                  </button>
                </span>
              </div>
            ))
          )}
          {signIn ? (
            <div className="settings__row">
              <span className="settings__label">
                <span className="github-sign-in__code">{signIn.code}</span>
                <span className="settings__description">Code copied · waiting for GitHub…</span>
              </span>
              <span className="account-actions">
                <a className="settings__button" href={signIn.url} target="_blank" rel="noreferrer">
                  Open GitHub
                </a>
                <button type="button" className="settings__button" onClick={cancelSignIn}>
                  Cancel
                </button>
              </span>
            </div>
          ) : (
            <div className="settings__row settings__row--compact">
              <button
                type="button"
                className="settings__button settings__button--secondary"
                disabled={busy !== null || accounts === null}
                onClick={() => void startSignIn()}
              >
                <Plus className="icon" />
                Add Account
              </button>
            </div>
          )}
        </div>
        {error && (
          <p className="settings__note" role="alert">
            {error}
          </p>
        )}
      </div>

      <div className="settings__subgroup">
        <h2 className="settings__subgroup-title">Commit author</h2>
        <div className="settings__card">
          <div className="settings__row">
            <span className="settings__label">
              <span>
                {identity === null
                  ? 'Loading…'
                  : identity.email
                    ? `${identity.name ?? 'No name'} <${identity.email}>`
                    : 'Not set'}
              </span>
              <span className="settings__description">
                {mismatch && active
                  ? `Commits are authored as ${identity?.owner}, but pushed as ${active.login}`
                  : 'git config --global'}
              </span>
            </span>
            {active && (mismatch || (identity !== null && !identity.email)) && (
              <button
                type="button"
                className="settings__button"
                disabled={busy !== null}
                onClick={() => void useActive()}
              >
                {busy === 'identity' ? 'Saving…' : `Use ${active.login}`}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
