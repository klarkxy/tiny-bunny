import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const require = createRequire(import.meta.url)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DIST_DIR = path.resolve(__dirname, '../../../dist/renderer')
const AXE_PATH = require.resolve('axe-core/axe.min.js')
const CAPTURE_DIR = process.env.A11Y_SCREENSHOT_DIR || ''

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
}

function startStaticServer(rootDir) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqPath = (req.url || '/').split('?')[0]
      let filePath = path.join(rootDir, reqPath === '/' ? 'index.html' : reqPath)
      if (!filePath.startsWith(rootDir)) {
        res.writeHead(403)
        res.end('Forbidden')
        return
      }
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(rootDir, 'index.html')
      }
      const ext = path.extname(filePath)
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' })
      fs.createReadStream(filePath).pipe(res)
    })
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({ server, url: `http://127.0.0.1:${addr.port}/` })
    })
  })
}

function findChromeExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  return undefined
}

async function runAxe(page, label) {
  await page.evaluate(async () => {
    const anims = document.getAnimations()
    if (anims.length > 0) {
      await Promise.allSettled(anims.map(a => a.finished))
    }
  })
  await page.addScriptTag({ path: AXE_PATH })
  const results = await page.evaluate(async () => {
    return await window.axe.run(document, {
      runOnly: {
        type: 'tag',
        values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'],
      },
    })
  })
  if (results.violations.length > 0) {
    const summary = results.violations
      .map(
        v =>
          `[${v.id}] (${v.impact}) ${v.help}\n` +
          v.nodes.map(n => `  - ${n.target.join(' ')}: ${n.failureSummary}`).join('\n'),
      )
      .join('\n')
    assert.fail(`axe-core WCAG 2.2 violations in "${label}":\n${summary}`)
  }
}

async function measureContrast(page, selector, mode = 'text') {
  return await page.evaluate(
    ({ sel, m }) => {
      const el = document.querySelector(sel)
      if (!el) return { found: false }

      function parseColor(str) {
        if (!str || str === 'transparent' || str === 'rgba(0, 0, 0, 0)') return null
        const canvas = document.createElement('canvas')
        canvas.width = 1
        canvas.height = 1
        const ctx = canvas.getContext('2d')
        ctx.fillStyle = str
        ctx.fillRect(0, 0, 1, 1)
        const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data
        return { r, g, b, a: a / 255 }
      }

      function composite(fg, bg) {
        const a = fg.a
        return {
          r: Math.round(fg.r * a + bg.r * (1 - a)),
          g: Math.round(fg.g * a + bg.g * (1 - a)),
          b: Math.round(fg.b * a + bg.b * (1 - a)),
          a: 1,
        }
      }

      function getEffectiveBg(node) {
        const layers = []
        let cur = node
        while (cur && cur.nodeType === 1) {
          const c = parseColor(getComputedStyle(cur).backgroundColor)
          if (c && c.a > 0) layers.push(c)
          cur = cur.parentElement
        }
        let acc = { r: 255, g: 255, b: 255, a: 1 }
        for (let i = layers.length - 1; i >= 0; i--) {
          acc = composite(layers[i], acc)
        }
        return acc
      }

      function relLum({ r, g, b }) {
        const [rs, gs, bs] = [r, g, b].map(v => {
          const s = v / 255
          return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
        })
        return 0.2126 * rs + 0.7152 * gs + 0.0722 * bs
      }

      function ratio(c1, c2) {
        const l1 = relLum(c1)
        const l2 = relLum(c2)
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
      }

      const cs = getComputedStyle(el)
      if (m === 'text') {
        const fg = parseColor(cs.color)
        const bg = getEffectiveBg(el)
        return { found: true, ratio: ratio(composite(fg, bg), bg), fg: cs.color, bg: `rgb(${bg.r},${bg.g},${bg.b})` }
      } else {
        const border = parseColor(cs.borderTopColor)
        const bg = getEffectiveBg(el.parentElement || el)
        const fill = getEffectiveBg(el)
        return {
          found: true,
          ratioVsOuter: ratio(composite(border, bg), bg),
          ratioVsInner: ratio(composite(border, fill), fill),
          border: cs.borderTopColor,
        }
      }
    },
    { sel: selector, m: mode },
  )
}

function getMockBridgeInitScript(options = {}) {
  const { busy = false } = options
  return `
    (() => {
      let currentMode = 'default';
      let rulesRevision = 'rev-1';
      let rules = [
        {
          id: 'rule-1',
          effect: 'allow',
          target: { kind: 'tool', toolName: 'Bash' },
          source: 'user',
          editable: true,
        },
        {
          id: 'rule-2',
          effect: 'deny',
          target: { kind: 'tool', toolName: 'WebFetch' },
          source: 'managed',
          editable: false,
        },
      ];
      let sandboxConfig = {
        enabled: true,
        filesystem: {
          mode: 'workspace_write',
          denyReadFolderIds: [],
          denyWriteFolderIds: [],
        },
        network: {
          mode: 'allow_all',
          deniedDomains: ['example.com'],
        },
        localAccess: 'restricted',
      };
      let queueState = {
        conversationId: 'bunny',
        revision: 'q-1',
        messages: [
          {
            id: 'qm-1',
            text: '检查单元测试覆盖率',
            attachments: [],
            folders: [],
            enqueuedAt: '2026-06-01T10:00:00Z',
          },
        ],
      };
      let sessions = [
        { id: 'sess-1', title: '无障碍改造会话', updatedAt: '2026-06-01T10:00:00Z', archived: false },
        { id: 'sess-2', title: '样式对比度核对', updatedAt: '2026-06-01T09:00:00Z', archived: false },
      ];
      let mcpServers = [
        {
          id: 'mcp-1',
          name: 'filesystem-mcp',
          transport: 'stdio',
          origin: 'user',
          enabled: true,
          editable: true,
          auth: 'not-required',
        },
      ];
      let sessionMcp = { kind: 'replace', serverIds: ['mcp-1'] };
      let plugins = [
        {
          id: 'plg-1',
          name: 'code-inspector',
          source: 'marketplace',
          description: '静态代码巡检插件',
          version: '1.2.0',
          state: 'enabled',
          hasMiniApp: true,
        },
      ];
      let skills = [
        {
          id: 'sk-1',
          name: 'a11y-audit',
          description: 'WCAG 2.2 自动化检查技能',
          origin: 'workspace',
          enabled: true,
          editable: true,
        },
      ];
      let settingsState = {
        models: {
          roles: {
            bunny: { providerId: 'local-demo', modelId: '日常' },
            planner: { providerId: 'local-demo', modelId: '深度推理' },
            worker: { providerId: 'local-demo', modelId: '轻量' },
            detail: { inheritWorker: true },
          },
          providers: [{ id: 'local-demo', name: '示例服务', keyConfigured: true, models: ['日常', '深度推理', '轻量'] }],
        },
        connections: [
          { id: 'notes', name: '随手写', kind: 'miniapp', enabled: true, state: 'connected' },
        ],
        files: {
          folders: [
            { folder: { id: 'fld-1', name: 'tiny-bunny', kind: 'folder' }, access: 'read-write', grantedAt: '2026-06-01T10:00:00Z' },
            { folder: { id: 'fld-2', name: 'docs', kind: 'folder' }, access: 'read', grantedAt: '2026-06-01T09:00:00Z' },
          ],
          confirmOriginalChanges: true,
          isolateRepositories: true,
        },
        preferences: {
          theme: 'system',
          keepInTray: true,
          history: { searchable: true, content: 'user-and-final' },
          telemetry: false,
        },
      };

      const snapshotState = {
        mode: { kind: 'bunny' },
        bunny: {
          source: { kind: 'bunny' },
          segmentId: 'seg-1',
          status: ${busy ? "{ state: 'working', label: '正在起草初稿' }" : "{ state: 'idle', label: '我在' }"},
          messages: [
            {
              id: 'm-1',
              kind: 'user',
              at: '2026-06-01T10:00:00Z',
              text: '帮我检查无障碍规范。',
              attachments: [],
              folders: [],
            },
            {
              id: 'm-2',
              kind: 'assistant',
              phase: 'final',
              at: '2026-06-01T10:00:05Z',
              text: '好的，已完成基础检查。',
              artifacts: [],
            },
          ],
        },
        board: {
          tasks: [
            { id: 't-1', title: '无障碍对照核验', label: '正在执行检查', state: 'running', progress: { done: 2, total: 3, unit: '项' }, updatedAt: '2026-06-01T10:00:00Z', artifacts: [] },
            { id: 't-2', title: '颜色对比度审计', label: '全部达标', state: 'completed', updatedAt: '2026-06-01T09:40:00Z', artifacts: [] },
          ],
          library: [],
          miniapps: [
            { id: 'notes', name: '随手写', purpose: '写邀请函、改文稿', category: '写作', state: 'running', lastUsedAt: '2026-06-01T10:00:00Z' },
          ],
        },
        details: {},
        cards: [],
        notices: [],
        settings: settingsState,
      };

      window.tinyBunny = {
        subscribe: () => () => {},
        getSnapshot: async () => ({ state: snapshotState, cursor: 'c-1' }),
        wish: async () => {},
        turnOver: async () => {},
        stopAll: async () => {},
        replyPermission: async () => {},
        answerQuestions: async () => {},
        listTasks: async () => snapshotState.board.tasks,
        listLibrary: async () => [],
        searchHistory: async (q) =>
          q.includes('空')
            ? []
            : [{ id: 'h-1', sessionId: 'sess-1', title: '无障碍改造会话', snippet: '已完成对比度修复', at: '2026-06-01T10:00:00Z' }],
        markNoticeRead: async () => {},
        readMessages: async () => snapshotState.bunny.messages,
        listMiniApps: async () => snapshotState.board.miniapps,
        getMiniAppDetail: async (appId) => ({
          app: snapshotState.board.miniapps.find(a => a.id === appId) || snapshotState.board.miniapps[0],
          messages: snapshotState.bunny.messages,
          plugins,
          selectedPluginIds: ['plg-1'],
        }),
        updateMiniAppPlugins: async () => {},
        openMiniApp: async () => {},
        chooseFolder: async () => ({ id: 'fld-3', label: 'new-folder' }),
        stopMiniApp: async () => {},
        chatMiniApp: async () => {},
        turnOverMiniApp: async () => {},
        getSettings: async () => settingsState,
        updateSettings: async (change) => {
          if (change.endpoint && change.endpoint.baseUrl === 'invalid-url') {
            throw new Error('接口地址格式无效，请以 https:// 开头');
          }
          settingsState = { ...settingsState, ...change };
          return settingsState;
        },
        realtime: {
          pickAttachments: async () => [],
          takeDroppedAttachments: async () => [],
          send: async () => ({ deliveryMode: 'send', requestId: 'req-1' }),
          listQueue: async () => queueState,
          subscribeQueue: () => () => {},
          updateQueuedMessage: async (_cid, id, input) => {
            queueState = {
              ...queueState,
              revision: 'q-2',
              messages: queueState.messages.map(m => (m.id === id ? { ...m, text: input.content.text } : m)),
            };
            return queueState;
          },
          reorderQueuedMessages: async () => queueState,
          deleteQueuedMessage: async (_cid, id) => {
            queueState = { ...queueState, messages: queueState.messages.filter(m => m.id !== id) };
            return queueState;
          },
          stopCurrent: async () => {},
          stopTask: async () => {},
          stopAll: async () => {},
          compactConversation: async () => ({ status: 'compacted', beforeTokens: 12000, afterTokens: 4000 }),
          prepareTurnOver: async () => ({
            conversationId: 'bunny',
            segmentId: 'seg-1',
            confirmationId: 'conf-1',
            expiresAt: '2026-06-01T10:10:00Z',
          }),
          turnOver: async () => ({ status: 'turned-over', previousSegmentId: 'seg-1', segmentId: 'seg-2' }),
        },
        cliSecurity: {
          getPermissionMode: async () => ({ configured: currentMode, effective: currentMode }),
          setPermissionMode: async (mode) => {
            currentMode = mode;
            return { configured: currentMode, effective: currentMode };
          },
          getPermissionOptions: async (requestId) => ({ requestId, allowAlwaysSupported: true }),
          replyPermission: async () => {},
          listRules: async () => ({ revision: rulesRevision, rules }),
          changeRule: async (input) => {
            if (input.kind === 'create') {
              rules = [...rules, { id: 'rule-' + (rules.length + 1), ...input.rule, source: 'user', editable: true }];
            } else if (input.kind === 'delete') {
              rules = rules.filter(r => r.id !== input.id);
            }
            rulesRevision = 'rev-' + (rules.length + 1);
            return { revision: rulesRevision, rules };
          },
          grantFolder: async () => settingsState.files.folders,
          revokeFolder: async (folderId) => {
            settingsState = {
              ...settingsState,
              files: {
                ...settingsState.files,
                folders: settingsState.files.folders.filter(f => f.folder.id !== folderId),
              },
            };
            return settingsState.files.folders;
          },
          getSandbox: async () => ({
            platform: 'linux',
            configured: sandboxConfig,
            state: 'enforced',
            backend: 'bubblewrap',
            effective: sandboxConfig,
          }),
          configureSandbox: async (cfg) => {
            sandboxConfig = cfg;
            return {
              platform: 'linux',
              configured: sandboxConfig,
              state: 'enforced',
              backend: 'bubblewrap',
              effective: sandboxConfig,
            };
          },
        },
        cliChat: {
          send: async () => ({ deliveryMode: 'send', requestId: 'req-1' }),
          getPlan: async () => ({ available: true, active: false }),
          getGoal: async () => ({ enabled: true, goal: { id: 'g-1', objective: '通过 WCAG 2.2 AA', state: 'active', tokenBudget: 50000, tokensUsed: 12000 } }),
          createGoal: async (_cid, input) => ({ id: 'g-1', ...input, state: 'active' }),
          updateGoal: async (_cid, _gid, patch) => ({ id: 'g-1', objective: patch.objective || '通过 WCAG 2.2 AA', state: patch.state || 'active' }),
          deleteGoal: async () => {},
          getUsage: async () => ({
            totals: { inputTokens: 8000, outputTokens: 4000, costUsd: 0.03 },
            byModel: [{ providerId: 'minimax', modelId: 'MiniMax-M2.5', inputTokens: 8000, outputTokens: 4000, costUsd: 0.03 }],
            outputTokensPerSecond: 42.5,
          }),
          listSessions: async (q) => ({
            sessions: q && q.q ? sessions.filter(s => s.title.includes(q.q)) : sessions,
          }),
          getSessionTree: async (id) => ({
            session: sessions.find(s => s.id === id) || sessions[0],
            children: [],
          }),
          readSession: async () => snapshotState.bunny.messages,
          updateSession: async (id, patch) => {
            sessions = sessions.map(s => (s.id === id ? { ...s, ...patch } : s));
            return sessions.find(s => s.id === id);
          },
          forkSession: async () => sessions[0],
          previewRewind: async () => ({
            previewId: 'rw-1',
            expiresAt: '2026-06-01T10:15:00Z',
            messagesAffected: 1,
            files: [],
          }),
          rewindSession: async () => ({ status: 'applied' }),
          editMessage: async () => {},
          askBtw: async () => ({ id: 'btw-1', state: 'finished', text: '这是一个 /btw 快速回答。' }),
          getBtw: async () => ({ id: 'btw-1', state: 'finished', text: '这是一个 /btw 快速回答。' }),
          getFlag: async () => ({ configured: true, effective: true, applies: 'now' }),
          setFlag: async (_f, enabled) => ({ configured: enabled, effective: enabled, applies: 'now' }),
          listCommands: async () => [
            { id: 'cmd-help', name: 'help', aliases: [], source: 'builtin', description: '查看可用命令', availability: 'available' },
            { id: 'cmd-usage', name: 'usage', aliases: ['cost'], source: 'builtin', description: '查看用量面板', availability: 'available' },
            { id: 'cmd-plan', name: 'plan', aliases: [], source: 'builtin', description: '进入计划模式', availability: 'unavailable', unavailableReason: '当前不可用' },
          ],
          executeCommand: async () => ({ status: 'handled' }),
        },
        cliExtensions: {
          listMcpServers: async () => mcpServers,
          getMcpServer: async () => mcpServers[0],
          beginMcpServerEdit: async () => ({ configEditId: 'ed-1', name: 'filesystem-mcp', enabled: true }),
          createMcpServer: async () => mcpServers[0],
          updateMcpServer: async () => mcpServers[0],
          setMcpServerEnabled: async (id, enabled) => {
            mcpServers = mcpServers.map(s => (s.id === id ? { ...s, enabled } : s));
            return mcpServers[0];
          },
          deleteMcpServer: async (id) => {
            mcpServers = mcpServers.filter(s => s.id !== id);
          },
          probeMcpServer: async () => ({ state: 'connected', toolNames: ['read_file', 'list_dir'] }),
          getSessionMcp: async () => sessionMcp,
          setSessionMcp: async (_cid, input) => {
            sessionMcp = input;
            return sessionMcp;
          },
          getMcpAuth: async () => ({ state: 'not-required' }),
          startMcpAuth: async () => ({ state: 'connected' }),
          cancelMcpAuth: async () => ({ state: 'not-connected' }),
          clearMcpAuth: async () => ({ state: 'not-connected' }),
          listMarketplacePlugins: async () => [
            { id: 'mkt-1', name: 'doc-helper', source: 'marketplace', description: '文档辅助插件', version: '1.0.0' },
          ],
          listLocalPlugins: async () => [],
          listInstalledPlugins: async () => plugins,
          pickLocalPlugin: async () => undefined,
          installPlugin: async () => plugins[0],
          setPluginEnabled: async (id, enabled) => {
            plugins = plugins.map(p => (p.id === id ? { ...p, state: enabled ? 'enabled' : 'disabled' } : p));
            return plugins[0];
          },
          uninstallPlugin: async (id) => {
            plugins = plugins.filter(p => p.id !== id);
          },
          refreshPlugins: async () => plugins,
          listSkills: async () => skills,
          setSkillEnabled: async (id, enabled) => {
            skills = skills.map(s => (s.id === id ? { ...s, enabled } : s));
            return skills[0];
          },
          listSkillHub: async () => ({
            state: 'available',
            items: [{ id: 'hub-1', name: 'contrast-checker', description: '实时检查页面对比度' }],
          }),
          previewSkill: async () => ({
            previewId: 'prev-1',
            name: 'contrast-checker',
            description: '实时检查页面对比度',
            sourceLabel: 'SkillHub',
          }),
          installSkill: async () => skills[0],
        },
      };
    })();
  `
}

async function maybeScreenshot(page, name) {
  if (!CAPTURE_DIR) return
  fs.mkdirSync(CAPTURE_DIR, { recursive: true })
  await page.screenshot({ path: path.join(CAPTURE_DIR, name), fullPage: false })
}

async function main() {
  assert.ok(fs.existsSync(path.join(DIST_DIR, 'index.html')), `Built renderer not found at ${DIST_DIR}. Run build first.`)
  const { server, url } = await startStaticServer(DIST_DIR)
  const executablePath = findChromeExecutable()
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  })

  try {
    // =========================================================================
    // 1. Preview Mode: Light & Dark themes, Desktop + Narrow + Compact viewports
    // =========================================================================
    for (const colorScheme of ['light', 'dark']) {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme })
      const page = await ctx.newPage()
      await page.goto(url, { waitUntil: 'networkidle' })
      await page.waitForSelector('h1')

      // Axe audit on main shell
      await runAxe(page, `preview-${colorScheme}-desktop`)

      // Landmarks, headings, persistent live regions
      const shellChecks = await page.evaluate(() => ({
        h1Count: document.querySelectorAll('h1').length,
        navLabel: document.querySelector('nav')?.getAttribute('aria-label') || '',
        feedRole: document.querySelector('.feed')?.getAttribute('role') || '',
        feedLive: document.querySelector('.feed')?.getAttribute('aria-live') || '',
        toastMounted: Boolean(document.querySelector('output[role="status"][aria-live="polite"]')),
      }))
      assert.equal(shellChecks.h1Count, 1, 'Expected exactly one <h1>')
      assert.ok(shellChecks.navLabel.length > 0, '<nav> must have aria-label')
      assert.equal(shellChecks.feedRole, 'log', '.feed must have role="log"')
      assert.equal(shellChecks.feedLive, 'polite', '.feed must have aria-live="polite"')
      assert.ok(shellChecks.toastMounted, 'Toast live region must be persistently mounted')

      // Open Board panel -> focus entry, tabs, StatusBadge, history search, Escape restore
      const boardBtn = page.locator('nav button[aria-label*="看板"]').first()
      await boardBtn.click()
      await page.waitForSelector('aside[aria-label]')
      await runAxe(page, `preview-${colorScheme}-board`)

      const boardHasStatusBadge = await page.locator('aside:not([hidden]) .status-badge').count()
      assert.ok(boardHasStatusBadge > 0, 'Board tasks must render StatusBadge with icon + text')
      if (colorScheme === 'light') {
        await maybeScreenshot(page, 'a11y-light-board.png')
      }

      // Roving tab navigation in Board
      const firstTab = page.locator('aside [role="tab"]').first()
      await firstTab.focus()
      await page.keyboard.press('ArrowRight')
      const secondTabSelected = await page.locator('aside [role="tab"]').nth(1).getAttribute('aria-selected')
      assert.equal(secondTabSelected, 'true', 'ArrowRight must select next Board tab')

      // Escape closes Board and restores focus to opener
      await page.keyboard.press('Escape')
      await page.waitForTimeout(100)
      const boardClosedCount = await page.locator('aside:not([hidden])').count()
      assert.equal(boardClosedCount, 0, 'Escape must close Board panel')

      // Open Settings panel (PR #8 custom provider UI in preview mode)
      const settingsBtn = page.locator('nav button[aria-label*="设置"]').first()
      await settingsBtn.click()
      await page.waitForSelector('aside:not([hidden])[aria-label*="设置"]')
      await runAxe(page, `preview-${colorScheme}-settings`)

      // Check custom provider border contrast >= 3:1
      const customInputContrast = await measureContrast(page, 'aside:not([hidden]) input[type="url"], aside:not([hidden]) input[type="text"]', 'border')
      if (customInputContrast.found) {
        const bestRatio = Math.max(customInputContrast.ratioVsOuter, customInputContrast.ratioVsInner)
        assert.ok(
          bestRatio >= 3.0,
          `Custom provider input border contrast in ${colorScheme} too low: ${bestRatio.toFixed(2)}:1 (border=${customInputContrast.border})`,
        )
      }

      if (colorScheme === 'light') {
        await maybeScreenshot(page, 'a11y-light-settings.png')
      } else {
        await maybeScreenshot(page, 'a11y-dark-settings.png')
      }

      // Repeat-click toggle off on Settings nav button
      await settingsBtn.click()
      await page.waitForTimeout(100)
      assert.equal(await settingsBtn.getAttribute('aria-pressed'), 'false', 'Repeat clicking Settings button must toggle it off')

      await ctx.close()
    }

    // Narrow (640x800, <= 756px) and Compact (360x740, <= 395px) viewports
    for (const vp of [
      { name: 'narrow-640', width: 640, height: 800 },
      { name: 'compact-360', width: 360, height: 740 },
    ]) {
      const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, colorScheme: 'light' })
      const page = await ctx.newPage()
      await page.goto(url, { waitUntil: 'networkidle' })
      await page.waitForSelector('h1')
      await runAxe(page, `preview-${vp.name}`)

      // Open and close Settings at narrow viewport -> focus must NOT drop to document.body
      const settingsBtn = page.locator('nav button[aria-label*="设置"]').first()
      await settingsBtn.click()
      await page.waitForSelector('aside[aria-label*="设置"]')
      await runAxe(page, `preview-${vp.name}-settings`)
      await page.keyboard.press('Escape')
      await page.waitForTimeout(100)
      const activeTag = await page.evaluate(() => document.activeElement?.tagName)
      assert.notEqual(activeTag, 'BODY', `Closing SidePanel at ${vp.name} must not drop focus to document.body`)

      if (vp.name === 'narrow-640') {
        await maybeScreenshot(page, 'a11y-narrow-640.png')
      }
      await ctx.close()
    }

    // =========================================================================
    // 2. Live CLI Parity Mode (Mock window.tinyBunny): Security, Chat, Extensions, Slash, Stop Menu
    // =========================================================================
    for (const colorScheme of ['light', 'dark']) {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme })
      const page = await ctx.newPage()
      await page.addInitScript(getMockBridgeInitScript({ busy: true }))
      await page.goto(url, { waitUntil: 'networkidle' })
      await page.waitForSelector('textarea')

      await runAxe(page, `live-${colorScheme}-shell`)

      // --- Slash combobox ---
      const textarea = page.locator('textarea').first()
      await textarea.focus()
      await textarea.fill('/')
      await page.waitForSelector('[role="listbox"]')
      await runAxe(page, `live-${colorScheme}-slashmenu`)

      const comboAttrs = await textarea.evaluate(el => ({
        role: el.getAttribute('role'),
        expanded: el.getAttribute('aria-expanded'),
        controls: el.getAttribute('aria-controls'),
        activeDescendant: el.getAttribute('aria-activedescendant'),
      }))
      assert.equal(comboAttrs.role, 'combobox', 'Composer textarea must have role="combobox"')
      assert.equal(comboAttrs.expanded, 'true', 'Composer textarea must set aria-expanded="true" when slash menu is open')
      assert.ok(comboAttrs.controls, 'Composer textarea must set aria-controls')
      assert.ok(comboAttrs.activeDescendant, 'Composer textarea must set aria-activedescendant')

      const unavailableDisabled = await page.locator('[role="option"][aria-disabled="true"]').count()
      assert.ok(unavailableDisabled >= 1, 'Unavailable slash command must expose aria-disabled="true"')

      // Empty state outside listbox
      await textarea.fill('/zzzznotfound')
      await page.waitForTimeout(100)
      const emptyInsideListbox = await page.locator('[role="listbox"] p').count()
      assert.equal(emptyInsideListbox, 0, 'Empty state <p> must not sit inside role="listbox"')
      await textarea.fill('')

      // --- 3-tier stop menu ---
      const stopTrigger = page.locator('button[aria-haspopup="menu"]').first()
      if ((await stopTrigger.count()) > 0) {
        await stopTrigger.click()
        await page.waitForSelector('[role="menu"]')
        await runAxe(page, `live-${colorScheme}-stop-menu`)

        const firstFocusedRole = await page.evaluate(() => document.activeElement?.getAttribute('role'))
        assert.equal(firstFocusedRole, 'menuitem', 'Opening stop menu must focus first menuitem')

        await page.keyboard.press('ArrowDown')
        const secondFocusedRole = await page.evaluate(() => document.activeElement?.getAttribute('role'))
        assert.equal(secondFocusedRole, 'menuitem', 'ArrowDown in stop menu must move focus to next menuitem')

        await page.keyboard.press('Escape')
        await page.waitForTimeout(100)
        assert.equal(await page.locator('[role="menu"]').count(), 0, 'Escape must close stop menu')
        const backOnTrigger = await page.evaluate(() => document.activeElement?.getAttribute('aria-haspopup'))
        assert.equal(backOnTrigger, 'menu', 'Escape from stop menu must restore focus to trigger')
      }

      // --- Inline composer panels (Compact & Queue edit) ---
      const compactBtn = page.locator('button[aria-label*="压缩"], button:has-text("压缩")').first()
      if ((await compactBtn.count()) > 0) {
        // Check no duplicate aria-pressed on compact button
        const compactPressed = await compactBtn.getAttribute('aria-pressed')
        assert.equal(compactPressed, null, 'Compact disclosure button must not set duplicate aria-pressed')
        await compactBtn.click()
        await page.waitForSelector('.composer-input')
        const inputContrast = await measureContrast(page, '.composer-input', 'border')
        assert.ok(
          Math.max(inputContrast.ratioVsOuter, inputContrast.ratioVsInner) >= 3.0,
          `.composer-input border contrast in ${colorScheme} must be >= 3:1`,
        )
        await page.keyboard.press('Escape')
        await page.waitForTimeout(100)
      }

      // --- CliSecurityPanel & CliExtensionsPanel inside Settings ---
      const settingsBtn = page.locator('nav button[aria-label*="设置"]').first()
      await settingsBtn.click()
      await page.waitForSelector('aside[aria-label*="设置"]')
      await page.waitForSelector('[role="radiogroup"]')
      await runAxe(page, `live-${colorScheme}-settings-cli`)

      // Unified radiogroup check (no aria-pressed on radios)
      const radioWithPressed = await page.locator('[role="radiogroup"] [aria-pressed]').count()
      assert.equal(radioWithPressed, 0, 'CliSecurityPanel radiogroup must not use aria-pressed')
      const radioCount = await page.locator('[role="radiogroup"] [role="radio"]').count()
      assert.ok(radioCount >= 3, 'CliSecurityPanel must unify common & advanced modes into one radiogroup')

      // ArrowRight on checked radio moves selection
      const checkedRadio = page.locator('[role="radiogroup"] [role="radio"][aria-checked="true"]').first()
      await checkedRadio.focus()
      await page.keyboard.press('ArrowRight')
      await page.waitForTimeout(100)
      const focusedIsRadio = await page.evaluate(() => document.activeElement?.getAttribute('role') === 'radio')
      assert.ok(focusedIsRadio, 'ArrowRight in radiogroup must move focus to next radio')

      // Green pill text contrast >= 4.5:1
      for (const sel of ['.rule-effect[data-effect="allow"]', '.sandbox-pill[data-state="enforced"]']) {
        const c = await measureContrast(page, sel, 'text')
        assert.ok(c.found, `Expected element ${sel} to exist`)
        assert.ok(
          c.ratio >= 4.5,
          `${sel} text contrast in ${colorScheme} must be >= 4.5:1, got ${c.ratio.toFixed(2)}:1 (${c.fg} on ${c.bg})`,
        )
      }

      // Sandbox folder checkboxes inside <fieldset><legend>
      const sandboxFieldsets = await page.locator('aside fieldset legend').count()
      assert.ok(sandboxFieldsets >= 1, 'Sandbox folder checkboxes must use <fieldset><legend>')

      // CliSecurityPanel: open rule editor, trigger empty tool validation (aria-invalid + aria-describedby), Escape restores focus
      const addRuleBtn = page.locator('aside:not([hidden]) button:has-text("新增规则")').first()
      await addRuleBtn.click()
      const ruleToolInput = page.getByLabel('工具名称')
      await ruleToolInput.waitFor({ state: 'visible' })
      const saveRuleBtn = page.locator('aside:not([hidden]) button:has-text("保存规则")').first()
      await saveRuleBtn.click()
      await page.waitForTimeout(50)
      const ruleToolInvalid = await ruleToolInput.getAttribute('aria-invalid')
      const ruleToolDescribedBy = await ruleToolInput.getAttribute('aria-describedby')
      assert.equal(ruleToolInvalid, 'true', 'Empty rule tool name must set aria-invalid="true"')
      assert.ok(ruleToolDescribedBy && ruleToolDescribedBy.length > 0, 'Empty rule tool name must bind aria-describedby')
      await page.keyboard.press('Escape')
      await page.waitForTimeout(100)
      assert.equal(await ruleToolInput.count(), 0, 'Escape must close rule editor')

      // CliExtensionsPanel: tabs (no aria-pressed), MCP probe live region, Skills tab & SkillHub search label
      const extTabWithPressed = await page.locator('aside:not([hidden]) [role="tablist"] [role="tab"][aria-pressed]').count()
      assert.equal(extTabWithPressed, 0, 'CliExtensionsPanel tabs must not set aria-pressed')

      const probeBtn = page.locator('aside:not([hidden]) button[aria-label*="检查连接"]').first()
      if ((await probeBtn.count()) > 0) {
        await probeBtn.click()
        await page.waitForTimeout(120)
        const probeResultText = await page.locator('aside:not([hidden]) [role="status"]').allTextContents()
        assert.ok(
          probeResultText.some(t => t.includes('read_file') || t.includes('已连接') || t.includes('工具')),
          'MCP probe result must announce in a live region',
        )
      }

      const skillsTab = page.locator('aside:not([hidden]) [role="tab"]:has-text("技能")').first()
      if ((await skillsTab.count()) > 0) {
        await skillsTab.click()
        await page.waitForTimeout(100)
        await runAxe(page, `live-${colorScheme}-extensions-skills`)
      }

      if (colorScheme === 'light') {
        await maybeScreenshot(page, 'a11y-live-security-light.png')
      }

      // Close Settings
      await page.keyboard.press('Escape')
      await page.waitForTimeout(100)

      // --- CliChatDrawer (opened via Board -> 会话) ---
      const boardBtn = page.locator('nav button[aria-label*="看板"]').first()
      await boardBtn.click()
      await page.waitForSelector('aside:not([hidden])')
      const openSessionsBtn = page.locator('aside:not([hidden]) button:has-text("会话")').first()
      assert.ok((await openSessionsBtn.count()) > 0, 'Board must offer 会话 button in live CLI mode')
      await openSessionsBtn.click()
      await page.waitForSelector('aside:not([hidden]) [role="tab"]:has-text("会话")')
      await runAxe(page, `live-${colorScheme}-chat-drawer`)

      const drawerTabPressed = await page.locator('aside:not([hidden]) [role="tab"][aria-pressed]').count()
      assert.equal(drawerTabPressed, 0, 'CliChatDrawer tabs must not set aria-pressed')

      // Test inline session rename + Escape dismissal
      const renameBtn = page.locator('aside:not([hidden]) button[aria-label*="改名会话"]').first()
      if ((await renameBtn.count()) > 0) {
        await renameBtn.click()
        await page.waitForSelector('aside:not([hidden]) input[aria-label*="新的会话标题"]')
        await page.keyboard.press('Escape')
        await page.waitForTimeout(100)
        assert.equal(
          await page.locator('aside:not([hidden]) input[aria-label*="新的会话标题"]').count(),
          0,
          'Escape must close inline session rename editor',
        )
      }

      if (colorScheme === 'light') {
        await maybeScreenshot(page, 'a11y-live-chat-drawer.png')
      }
      await page.keyboard.press('Escape')
      await page.waitForTimeout(100)

      await ctx.close()
    }

    console.log('✓ All WCAG 2.2 Level A & AA accessibility tests passed with 0 axe-core violations!')
  } finally {
    await browser.close()
    server.close()
  }
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
