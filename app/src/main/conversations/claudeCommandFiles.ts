import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentCommand } from '../../shared/conversation'
import { agentHome } from '../accounts/sharedState'
import type { AgentLaunch } from './types'

/** Сколько символов описания держать: в подсказках видна одна строка. */
const MAX_DESCRIPTION_LENGTH = 300

/** Заголовок файла скилла или команды между строками `---`. */
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---/

/**
 * Скиллы и команды Claude Code, прочитанные с диска: папки скиллов и команд пользователя
 * (`~/.claude`) и проекта (`.claude` в папке чата). Нужны, когда Claude Code не ответил на
 * вопрос о командах: без них «/скилл» не подсказывался бы вовсе. Скиллы плагинов и встроенные
 * команды знает только сам Claude Code — их здесь нет.
 */
export async function readClaudeCommandFiles({
  cwd,
  env
}: Pick<AgentLaunch, 'cwd' | 'env'>): Promise<AgentCommand[]> {
  const roots = [join(cwd, '.claude'), agentHome('claude', env)]
  const lists = await Promise.all(
    roots.flatMap((root) => [readSkills(join(root, 'skills')), readCommands(join(root, 'commands'))])
  )
  // Проект идёт первым: его скилл с тем же именем заменяет скилл пользователя, как в Claude Code.
  const seen = new Set<string>()
  return lists.flat().filter(({ name }) => !seen.has(name) && Boolean(seen.add(name)))
}

/** Скиллы: папки с `SKILL.md`; имя — из заголовка, иначе имя папки. */
async function readSkills(directory: string): Promise<AgentCommand[]> {
  const names = await listDirectory(directory)
  const skills = await Promise.all(
    names.map(async (name) => {
      const text = await readText(join(directory, name, 'SKILL.md'))
      return text === null ? null : toCommand(name, text)
    })
  )
  return skills.filter((skill): skill is AgentCommand => skill !== null)
}

/** Команды: файлы `.md`, имя — имя файла. */
async function readCommands(directory: string): Promise<AgentCommand[]> {
  const files = (await listDirectory(directory)).filter((file) => file.endsWith('.md'))
  const commands = await Promise.all(
    files.map(async (file) => {
      const text = await readText(join(directory, file))
      return text === null ? null : toCommand(file.slice(0, -'.md'.length), text, true)
    })
  )
  return commands.filter((command): command is AgentCommand => command !== null)
}

function toCommand(fallbackName: string, text: string, nameFromFile = false): AgentCommand {
  const fields = frontmatter(text)
  const name = (!nameFromFile && fields.get('name')) || fallbackName
  const description = (fields.get('description') ?? firstLine(text)).slice(
    0,
    MAX_DESCRIPTION_LENGTH
  )
  const argumentHint = fields.get('argument-hint')
  return { name, description, ...(argumentHint && { argumentHint }) }
}

/** Поля заголовка `ключ: значение` в одну строку — этого хватает для имени и описания. */
function frontmatter(text: string): Map<string, string> {
  const fields = new Map<string, string>()
  const block = FRONTMATTER.exec(text)?.[1] ?? ''
  for (const line of block.split(/\r?\n/)) {
    const match = /^([A-Za-z-]+):\s*(.*)$/.exec(line)
    const value = match?.[2]?.trim().replace(/^(["'])(.*)\1$/, '$2')
    if (match?.[1] && value) {
      fields.set(match[1], value)
    }
  }
  return fields
}

/** Первая строка текста после заголовка: описание команды, у которой его нет в заголовке. */
function firstLine(text: string): string {
  const body = text.replace(FRONTMATTER, '')
  return (
    body
      .split(/\r?\n/)
      .map((line) => line.replace(/^#+\s*/, '').trim())
      .find(Boolean) ?? ''
  )
}

async function listDirectory(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory)).filter((name) => !name.startsWith('.'))
  } catch {
    return []
  }
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}
