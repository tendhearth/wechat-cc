/**
 * wechat-mcp memory tools — read/write/list/soft-delete over the daemon's
 * sandboxed memory/ store (loopback to /v1/memory/*). Split out of main.ts;
 * behavior verbatim. Legacy wire shapes preserved so the system prompt's tool
 * docs stay true.
 *
 * Also home to the sticker library (save_sticker/list_stickers, loopback to
 * /v1/stickers) — a different backend store than memory/, but the same shape
 * of tool (write/read over a persistent library) and the same registration
 * tier: ungated here, unlike tools-files.ts which main.ts only registers for
 * admin sessions. send_sticker itself lives in tools-messaging.ts — it's a
 * reply-family tool (posts into the conversation), not library management.
 */
import z from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { InternalApiClient } from './client'
import { passthroughErrorResult } from './tool-helpers'

export function registerMemoryTools(server: McpServer, client: InternalApiClient): void {
  server.registerTool(
    'memory_read',
    {
      title: 'Read memory file',
      description: '读 memory/ 下的一个文件。不存在返回 exists:false。相对路径，只允许 .md。',
      inputSchema: { path: z.string() },
    },
    async ({ path }) => {
      try {
        const resp = await client.request<{ exists: boolean; content?: string; error?: string }>(
          'POST', '/v1/memory/read', { path },
        )
        // Preserve legacy wire shape: agent sees the same JSON it always saw.
        return { content: [{ type: 'text', text: JSON.stringify(resp) }] }
      } catch (err) {
        return passthroughErrorResult(err, 'memory_read')
      }
    },
  )

  server.registerTool(
    'memory_write',
    {
      title: 'Write memory file',
      description: '写 memory/ 下的一个文件（atomic, 覆盖）。相对路径，只允许 .md。单文件 100KB 上限。父目录自动创建。',
      inputSchema: { path: z.string(), content: z.string() },
    },
    async ({ path, content }) => {
      try {
        const resp = await client.request<{ ok: boolean; error?: string }>(
          'POST', '/v1/memory/write', { path, content },
        )
        return { content: [{ type: 'text', text: JSON.stringify(resp) }] }
      } catch (err) {
        return passthroughErrorResult(err, 'memory_write')
      }
    },
  )

  server.registerTool(
    'memory_list',
    {
      title: 'List memory files',
      description: '列 memory/ 下所有 .md 文件（递归）。传 dir 只列该子目录。返回相对路径数组。',
      // Refine `dir`: cap length + reject null bytes. Defense-in-depth for
      // the downstream /v1/memory/list URL — encodeURIComponent doesn't
      // protect against URL-shape attacks at the daemon's HTTP layer if
      // the daemon ever trusts the path beyond its sandboxed memory root.
      inputSchema: {
        dir: z.string()
          .max(512, 'dir must be <= 512 chars')
          .refine(s => !s.includes('\0'), { message: 'dir must not contain null bytes' })
          .optional(),
      },
    },
    async ({ dir }) => {
      try {
        const qs = dir ? `?dir=${encodeURIComponent(dir)}` : ''
        const resp = await client.request<{ files: string[]; error?: string }>(
          'GET', `/v1/memory/list${qs}`,
        )
        return { content: [{ type: 'text', text: JSON.stringify(resp) }] }
      } catch (err) {
        return passthroughErrorResult(err, 'memory_list')
      }
    },
  )

  server.registerTool(
    'memory_delete',
    {
      title: 'Soft-delete a memory file',
      description:
        '把 memory/ 下的一个 .md 文件"软删除"——重命名为 .deleted-<时间> 后缀，不进入 memory_list() 结果；用户可在终端 mv 还原。\n' +
        '何时调用：用户明确说"忘了/删掉/不要这个了"。不要因为"觉得过时了"主观删除。\n' +
        '硬删除：本工具不提供。若需彻底擦除（隐私 / 法律原因），让用户手动 rm `~/.claude/channels/wechat/memory/<chat>/<path>.deleted-*`。\n' +
        '必填 reason：写下用户说了什么 / 你为何认为该删，会进 audit 日志（dashboard 可查），方便事后追溯。',
      inputSchema: {
        chat_id: z.string(),
        path: z.string()
          .max(500, 'path must be <= 500 chars')
          .refine(s => !s.includes('\0'), { message: 'path must not contain null bytes' }),
        reason: z.string()
          .min(4, 'reason must be at least 4 chars — quote the user or state your inference')
          .max(500, 'reason must be <= 500 chars'),
      },
    },
    async ({ chat_id, path, reason }) => {
      try {
        const resp = await client.request<{
          ok: boolean
          tombstone?: string
          existed?: boolean
          error?: string
        }>('POST', '/v1/memory/delete', { chat_id, path, reason })
        return { content: [{ type: 'text', text: JSON.stringify(resp) }] }
      } catch (err) {
        return passthroughErrorResult(err, 'memory_delete')
      }
    },
  )

  server.registerTool(
    'save_sticker',
    {
      title: 'Save an image into the sticker library',
      description: '把一张图片(用户发来的表情图的本地路径,或机器上的图片)存进表情库并打 tags(如 开心/无语/庆祝)。',
      inputSchema: {
        path: z.string(),
        tags: z.array(z.string()),
        desc: z.string().optional(),
      },
    },
    async ({ path, tags, desc }) => {
      try {
        const r = await client.request<unknown>('POST', '/v1/stickers', { path, tags, desc })
        return { content: [{ type: 'text', text: JSON.stringify(r) }] }
      } catch (err) {
        return passthroughErrorResult(err, 'save_sticker')
      }
    },
  )

  server.registerTool(
    'list_stickers',
    {
      title: 'List the sticker library',
      description: '列出表情库里的所有表情和可用 tags。',
      inputSchema: {},
    },
    async () => {
      try {
        const r = await client.request<unknown>('GET', '/v1/stickers')
        return { content: [{ type: 'text', text: JSON.stringify(r) }] }
      } catch (err) {
        return passthroughErrorResult(err, 'list_stickers')
      }
    },
  )
}

/**
 * topic_search(话题 T2 后续 ①,2026-11-05):搜主人和 CC 聊过的话题(索引 + 条目)。主人说到 CC 对不上号的事
 * (「那个问题」「上次那个」)时用。只读、只在 admin 会话里注册(main.ts 的 SESSION_IS_ADMIN 块);
 * 私密话题只有从主人自己的对话里搜才给(daemon 判)。
 */
export function registerTopicSearchTool(server: McpServer, client: InternalApiClient): void {
  server.registerTool(
    'topic_search',
    {
      title: 'Search the topics CC keeps for the owner',
      description: '搜主人和你聊过的话题(每个话题底下一条一条记着的事实、决定、承诺、进展、做完的活的结论)。主人说到你对不上号的事(「那个问题」「上次那个」「后来怎么定的」)、或者忘了一件事在哪聊的,先用它搜,再回答。'
        + 'sessions 是这些事当时在哪条会话里聊的(各台电脑上的 Claude Code / Codex 会话,全部原话都搜):opening 是主人开头那句,computer 是哪台电脑(null = 你住的这台),notes 是有几条记忆出自它,said 是对上的原话。'
        + '回答「在哪聊的」直接照它说:哪台电脑、哪个项目、哪天、开头那句是什么;没有就说没找到,不要再用命令去翻文件。只读。',
      inputSchema: {
        query: z.string().describe('要找的事,用你能想到的关键词,例如「视频会议 卡顿 UDP」'),
        limit: z.number().int().min(1).max(5).optional().describe('最多几个话题,默认 3'),
      },
    },
    async ({ query, limit }) => {
      try {
        const resp = await client.request('POST', '/v1/memory/topics/search', { query, ...(limit ? { limit } : {}) })
        return { content: [{ type: 'text', text: JSON.stringify(resp) }] }
      } catch (err) {
        return passthroughErrorResult(err, 'topic_search')
      }
    },
  )
}
