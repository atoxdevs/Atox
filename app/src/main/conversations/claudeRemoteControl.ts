import { createReadStream } from 'node:fs'
import { access, readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

/**
 * Сообщение, которое Claude Code получил не от Atox, а через Remote Control — с телефона или
 * claude.ai, — приходит повтором (`--replay-user-messages`). Команда в нём записана тегами,
 * как в разговоре Claude Code: `<command-name>/goal</command-name>…<command-args>…`.
 */
export function remoteMessageText(content: unknown): string {
  const text =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content
            .filter(
              (block): block is { type: 'text'; text: string } =>
                typeof block === 'object' &&
                block !== null &&
                (block as { type?: unknown }).type === 'text' &&
                typeof (block as { text?: unknown }).text === 'string'
            )
            .map(({ text }) => text)
            .join('\n')
        : ''
  if (SYSTEM_MESSAGE_PATTERN.test(text)) {
    return ''
  }
  const command = COMMAND_PATTERN.exec(text)
  if (command) {
    return [command[1]?.trim(), command[2]?.trim()].filter(Boolean).join(' ')
  }
  return text.trim()
}

const COMMAND_PATTERN =
  /<command-name>([^<]*)<\/command-name>[\s\S]*?<command-args>([\s\S]*?)<\/command-args>/

/**
 * Служебные сообщения Claude Code, которые он тоже повторяет как сообщения пользователя, хотя
 * их писал не человек: вывод локальной команды (например, `/compact` вместе с выводом хуков
 * `PostCompact`) и уведомление о фоновой задаче (`<task-notification>`), пришедшее посреди хода.
 */
const SYSTEM_MESSAGE_PATTERN = /^\s*<(?:local-command-(?:stdout|stderr|caveat)|task-notification)>/

/** Учётные записи Claude в строках разговора: кто писал сообщение и чей это разговор. */
const ACCOUNT_PATTERN = /"(?:accountUuid|ownerAccountUuid)":"([0-9a-f-]{36})"/g

/**
 * В разговоре есть сообщения под другой учётной записью Claude, чем та, под которой Claude Code
 * запущен сейчас. Такому разговору Claude Code не отдаёт историю в Remote Control — чтобы
 * переписка одного аккаунта не попала в другой: на телефоне видны только новые сообщения.
 * У аккаунтов Atox общая история чатов, поэтому чат, который переключали между ними, — такой.
 * `null` — проверить не удалось: нет записи разговора или аккаунт неизвестен.
 */
export async function namesAnotherAccount(
  environment: Record<string, string | undefined>,
  sessionId: string
): Promise<boolean | null> {
  const configDirectory = environment['CLAUDE_CONFIG_DIR'] ?? join(homedir(), '.claude')
  const current = await currentAccount(environment, configDirectory)
  const transcript = current ? await findTranscript(configDirectory, sessionId) : null
  if (!current || !transcript) {
    return null
  }
  const lines = createInterface({
    input: createReadStream(transcript, 'utf8'),
    crlfDelay: Infinity
  })
  try {
    for await (const line of lines) {
      if (!line.includes('ccountUuid')) {
        continue
      }
      for (const [, account] of line.matchAll(ACCOUNT_PATTERN)) {
        if (account !== current) {
          return true
        }
      }
    }
    return false
  } finally {
    lines.close()
  }
}

/** Учётная запись, под которой вошёл Claude Code этой папки настроек. */
async function currentAccount(
  environment: Record<string, string | undefined>,
  configDirectory: string
): Promise<string | null> {
  // `.claude.json` лежит в папке настроек, если её задали, и в домашней папке, если нет.
  const file = environment['CLAUDE_CONFIG_DIR']
    ? join(configDirectory, '.claude.json')
    : join(homedir(), '.claude.json')
  try {
    const config = JSON.parse(await readFile(file, 'utf8')) as {
      oauthAccount?: { accountUuid?: unknown }
    }
    const account = config.oauthAccount?.accountUuid
    return typeof account === 'string' ? account : null
  } catch {
    return null
  }
}

/** Файл разговора: Claude Code кладёт его в папку проекта, названную по его пути. */
async function findTranscript(configDirectory: string, sessionId: string): Promise<string | null> {
  const projects = join(configDirectory, 'projects')
  const name = `${sessionId}.jsonl`
  try {
    for (const directory of await readdir(projects)) {
      const path = join(projects, directory, name)
      if (await exists(path)) {
        return path
      }
    }
  } catch {
    // Папки проектов нет — разговоров ещё не было.
  }
  return null
}

function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false
  )
}
