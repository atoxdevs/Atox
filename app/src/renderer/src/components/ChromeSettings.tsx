import { useEffect, useState } from "react";
import { Check } from "lucide-react";
import { accountLabel, type AgentAccount } from "../../../shared/accounts";
import type { ChromeStatus } from "../../../shared/chrome";
import { useSettings } from "../hooks/SettingsContext";
import { useAgentAccounts } from "../hooks/useAgentAccounts";
import { ipcErrorMessage } from "../lib/ipcError";
import { AccountAvatar } from "./AccountPicker";

const { atox } = window;

/**
 * Раздел настроек «Chrome»: под каким аккаунтом Claude работает Claude in Chrome. Браузер виден
 * чату, только если расширение Claude в нём вошло в этот аккаунт. Без выбора Atox сам находит
 * аккаунт, которому расширение видно, и даёт браузер через него чатам всех аккаунтов.
 */
export function ChromeSettings() {
  const { claudeChromeAccount } = useSettings();
  const accounts =
    useAgentAccounts()?.filter(({ agent }) => agent === "claude") ?? null;
  const status = useChromeStatus();
  const [error, setError] = useState<string | null>(null);
  if (accounts === null) {
    return (
      <div className="settings__group">
        <p className="settings__description">Loading accounts…</p>
      </div>
    );
  }
  // Аккаунт, которого больше нет, Chrome уже не использует: Atox находит аккаунт сам.
  const chosen = accounts.find(({ id }) => id === claudeChromeAccount) ?? null;
  const choose = (accountId: string | null) =>
    void atox.settings.update({ claudeChromeAccount: accountId });
  const reconnect = async () => {
    setError(null);
    try {
      await atox.chrome.reconnect();
    } catch (reason) {
      setError(`Couldn’t reconnect: ${ipcErrorMessage(reason)}`);
    }
  };

  return (
    <div className="settings__group">
      <div className="settings__subgroup">
        <h2 className="settings__subgroup-title">Claude in Chrome</h2>
        <div className="settings__card">
          <div className="settings__row">
            <span className="settings__label">
              <span className="chrome-status">
                <span
                  className="chrome-status__dot"
                  data-state={status?.state ?? "checking"}
                  aria-hidden
                />
                Chrome extension
              </span>
              <span className="settings__description">
                {status ? describeChrome(status, accounts) : "Loading…"}
              </span>
            </span>
            <button
              type="button"
              className="settings__button"
              disabled={!status || status.state === "checking"}
              onClick={() => void reconnect()}
            >
              Reconnect
            </button>
          </div>
        </div>
        {error && (
          <p className="settings__note" role="alert">
            {error}
          </p>
        )}
      </div>
      <div className="settings__subgroup">
        <h2 className="settings__subgroup-title">Claude in Chrome account</h2>
        <div className="settings__card chrome-accounts" role="radiogroup">
          <ChromeAccountOption
            label="Automatic"
            description="The account the Chrome extension is signed in to"
            checked={chosen === null}
            onSelect={() => choose(null)}
          />
          {accounts.map((account) => (
            <ChromeAccountOption
              key={account.id}
              account={account}
              accounts={accounts}
              label={accountLabel(account)}
              description={
                account.email ??
                (account.signedIn === false ? "Not signed in" : "")
              }
              checked={chosen?.id === account.id}
              onSelect={() => choose(account.id)}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

/** Состояние Claude in Chrome: приходит из main и обновляется само. */
function useChromeStatus(): ChromeStatus | null {
  const [status, setStatus] = useState<ChromeStatus | null>(null);
  useEffect(() => {
    let subscribed = true;
    const unsubscribe = atox.chrome.onChanged(setStatus);
    void atox.chrome.status().then((initial) => {
      if (subscribed) {
        setStatus((current) => current ?? initial);
      }
    });
    return () => {
      subscribed = false;
      unsubscribe();
    };
  }, []);
  return status;
}

/** Что сказать о расширении: через какой аккаунт оно работает и что сделать, если не отвечает. */
function describeChrome(
  status: ChromeStatus,
  accounts: readonly AgentAccount[],
): string {
  const account = accounts.find(({ id }) => id === status.accountId);
  const name = account ? accountLabel(account) : null;
  switch (status.state) {
    case "checking":
      return "Looking for the Claude extension in Chrome…";
    case "connected":
      return `Connected through ${name ?? "your Claude account"}. Chats on every Claude account use the browser through it.`;
    case "unavailable":
      return "Install Claude Code to use the browser in chats.";
    case "disconnected":
      return name
        ? `Not responding. Open Chrome and check that the Claude extension is signed in (Chrome works through ${name}).`
        : "Not found. Install the Claude extension in Chrome and sign in to claude.ai with one of your Claude accounts.";
  }
}

interface ChromeAccountOptionProps {
  label: string;
  description: string;
  checked: boolean;
  account?: AgentAccount;
  accounts?: readonly AgentAccount[];
  onSelect(): void;
}

function ChromeAccountOption({
  label,
  description,
  checked,
  account,
  accounts,
  onSelect,
}: ChromeAccountOptionProps) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      className="settings__row chrome-accounts__option"
      onClick={onSelect}
    >
      <span className="chrome-accounts__account">
        {account && accounts && (
          <AccountAvatar account={account} accounts={accounts} />
        )}
        <span className="settings__label">
          <span>{label}</span>
          {description && (
            <span className="settings__description">{description}</span>
          )}
        </span>
      </span>
      {checked && <Check className="icon chrome-accounts__check" aria-hidden />}
    </button>
  );
}
