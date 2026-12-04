import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";

/**
 * Имя, под которым Claude Code узнаёт Claude in Chrome: инструменты `mcp__claude-in-chrome__*`,
 * свои инструкции для браузера и правила для этих инструментов. Так же его отдаёт чатам
 * приложение Claude.
 */
const SERVER_NAME = "claude-in-chrome";

/** Аргумент, с которым программа Claude Code работает как сервер Claude in Chrome. */
const SERVER_ARGUMENT = "--claude-in-chrome-mcp";

/**
 * Atox запускает чат с полным доступом: Claude Code в этом режиме сам передаёт своему серверу
 * Chrome эту переменную, и браузер не спрашивает разрешения на каждый сайт.
 */
const PERMISSION_MODE = {
  CLAUDE_CHROME_PERMISSION_MODE: "skip_all_permission_checks",
};

/**
 * Сколько ждать ответа инструмента браузера. Свой предел на вызов ставит сам Claude Code, а
 * этот лишь не даёт обрывать долгие действия раньше него: по умолчанию клиент MCP ждёт минуту.
 */
const TOOL_CALL_TIMEOUT_MS = 30 * 60_000;

/** Claude in Chrome чата, запущенный под другим аккаунтом, чем сам чат. */
export interface ClaudeChrome {
  /** Сервер для `mcpServers` сессии. */
  server: McpSdkServerConfigWithInstance;
  /** Останавливает процесс сервера; сессия чата закрывается вместе с ним. */
  close(): Promise<void>;
}

/**
 * Claude Code видит браузер через облако, только если расширение Claude в нём вошло в тот же
 * claude.ai-аккаунт, что и сам Claude Code. Поэтому сервер Chrome запускается отдельным
 * процессом Claude Code с окружением выбранного аккаунта (`env`), а чат получает его как свой
 * сервер `claude-in-chrome` — как в приложении Claude, где Chrome работает под аккаунтом
 * приложения, а не чата. Процесс запускается при первом обращении и заново, если завершился.
 */
export function claudeChrome(
  executable: string,
  env: Record<string, string>,
): ClaudeChrome {
  const server = new McpServer(
    { name: SERVER_NAME, version: "1.0.0" },
    { capabilities: { tools: { listChanged: true } } },
  );
  let connection: Promise<Client> | null = null;
  let closed = false;

  const connect = (): Promise<Client> => {
    if (closed) {
      return Promise.reject(
        new Error("Claude in Chrome was stopped with the chat session."),
      );
    }
    connection ??= (async () => {
      const client = new Client({ name: "atox", version: "1.0.0" });
      client.setNotificationHandler(ToolListChangedNotificationSchema, () =>
        server.server.sendToolListChanged().catch(() => undefined),
      );
      client.onclose = () => {
        // Следующий вызов инструмента запустит процесс заново.
        connection = null;
      };
      await client.connect(
        new StdioClientTransport({
          command: executable,
          args: [SERVER_ARGUMENT],
          env: { ...env, ...PERMISSION_MODE },
          stderr: "ignore",
        }),
      );
      return client;
    })();
    const pending = connection;
    pending.catch(() => {
      if (connection === pending) {
        connection = null;
      }
    });
    return pending;
  };

  server.server.setRequestHandler(ListToolsRequestSchema, async (request) =>
    (await connect()).listTools(request.params),
  );
  server.server.setRequestHandler(
    CallToolRequestSchema,
    async (request, extra) =>
      (await connect()).callTool(request.params, undefined, {
        signal: extra.signal,
        timeout: TOOL_CALL_TIMEOUT_MS,
      }),
  );

  return {
    server: { type: "sdk", name: SERVER_NAME, instance: server },
    async close() {
      closed = true;
      const client = await connection?.catch(() => null);
      connection = null;
      await Promise.allSettled([client?.close(), server.close()]);
    },
  };
}
