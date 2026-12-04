import { Check } from "lucide-react";
import { accountLabel, type AgentAccount } from "../../../shared/accounts";
import { useSettings } from "../hooks/SettingsContext";
import { useAgentAccounts } from "../hooks/useAgentAccounts";
import { AccountAvatar } from "./AccountPicker";

const { atox } = window;

/**
 * Раздел настроек «Chrome»: под каким аккаунтом Claude работает Claude in Chrome. Браузер виден
 * чату, только если расширение Claude в нём вошло в этот аккаунт.
 */
export function ChromeSettings() {
  const { claudeChromeAccount } = useSettings();
  const accounts =
    useAgentAccounts()?.filter(({ agent }) => agent === "claude") ?? null;
  if (accounts === null) {
    return (
      <div className="settings__group">
        <p className="settings__description">Loading accounts…</p>
      </div>
    );
  }
  // Аккаунт, которого больше нет, Chrome уже не использует: он работает под аккаунтом чата.
  const chosen = accounts.find(({ id }) => id === claudeChromeAccount) ?? null;
  const choose = (accountId: string | null) =>
    void atox.settings.update({ claudeChromeAccount: accountId });

  return (
    <div className="settings__group">
      <div className="settings__subgroup">
        <h2 className="settings__subgroup-title">Claude in Chrome account</h2>
        <div className="settings__card chrome-accounts" role="radiogroup">
          <ChromeAccountOption
            label="Chat’s account"
            description="Each chat uses its own account"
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
