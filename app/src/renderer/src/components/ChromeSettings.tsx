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
            description={automaticDescription(status, accounts)}
            checked={chosen === null}
            onSelect={() => choose(null)}
          />
          {accounts.map((account) => (
            <ChromeAccountOption
              key={account.id}
              account={account}
              accounts={accounts}
              label={accountLabel(account)}
              description={[
                account.email ??
                  (account.signedIn === false ? "Not signed in" : ""),
                status?.connectedAccounts.includes(account.id)
                  ? "Chrome extension signed in"
                  : "",
              ]
                .filter(Boolean)
                .join(" · ")}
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

/** Аккаунт для текста: «почта (название)» или только название. */
function describeAccount(account: AgentAccount): string {
  const label = accountLabel(account);
  return account.email ? `${account.email} (${label})` : label;
}

/** Что сказать о расширении: через какой аккаунт оно работает и что сделать, если не отвечает. */
function describeChrome(
  status: ChromeStatus,
  accounts: readonly AgentAccount[],
): string {
  const account = accounts.find(({ id }) => id === status.accountId);
  const who = account ? describeAccount(account) : null;
  const checked =
    status.checkedAt === null
      ? ""
      : ` Checked at ${new Date(status.checkedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.`;
  switch (status.state) {
    case "checking":
      return "Looking for the Claude extension in Chrome…";
    case "connected":
      return accounts.length > 1
        ? `Signed in to ${who ?? "your Claude account"}. Chats on this account use Chrome directly; chats on your other accounts go through it.`
        : `Signed in to ${who ?? "your Claude account"}.`;
    case "stuck":
      return `Connected through ${who ?? "your Claude account"}, but the extension isn’t carrying out actions: opening a tab timed out. Reload the Claude extension at chrome://extensions or restart Chrome, then press Reconnect.`;
    case "unavailable":
      return "Install Claude Code to use the browser in chats.";
    case "disconnected": {
      if (who) {
        return `Not reachable. Open Chrome and check that the Claude extension is signed in to ${who}, then press Reconnect.${checked}`;
      }
      const emails = accounts
        .map(({ email }) => email)
        .filter((email): email is string => Boolean(email));
      return `Not found. Open Chrome and sign in to the Claude extension with ${emails.length > 0 ? `one of your Claude accounts (${emails.join(", ")})` : "your Claude account"}, then press Reconnect.${checked}`;
    }
  }
}

/** Подпись варианта «Automatic»: какой аккаунт Atox нашёл сам. */
function automaticDescription(
  status: ChromeStatus | null,
  accounts: readonly AgentAccount[],
): string {
  const found = accounts.find(
    ({ id }) => status?.connectedAccounts.includes(id) && id === status.accountId,
  );
  return found
    ? `The account the Chrome extension is signed in to: now ${accountLabel(found)}`
    : "The account the Chrome extension is signed in to";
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
