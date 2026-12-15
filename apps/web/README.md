# @trine/web

React, Vite and Tailwind browser client. The UI currently uses Chinese text and
supports desktop/mobile layouts. For installation and pairing see the
[root README](../../README.md); for hosting see the [deployment guide](../server/deploy/README.md).

## Commands

Run from this directory after installing dependencies at the repository root:

```bash
bun run dev
bun run typecheck
bun run build
bun run preview
```

The dev/preview proxy forwards `/auth`, `/ws`, `/healthz`, `/devices` and `/blobs` to
`http://127.0.0.1:8787`. Override with `TRINE_DEV_PROXY`. The UI listens on port
5173; use the same origin in the browser and the agent's `--server` argument.
Production output is `dist/`; configure `TRINE_WEB_DIST` on the relay to serve it.

Design and interaction conventions: [product design system](../../docs/DESIGN.md).

## Structure

- `app/`: routing, runtime, lifecycle and theme.
- `lib/`: crypto envelopes, transport, storage, pairing and history reducers.
- `store/`: Zustand state mirrored from the client runtime.
- `components/`: chat, composer, lists, pairing, machine controls and UI primitives.
- `views/`: routed pages.

Fonts, Markdown rendering dependencies and syntax highlighting are bundled locally.
Keep external scripts and remote content requests out of the application runtime.
libsodium, the syntax language bundles and mermaid are split/lazy loaded; the larger build
chunks are expected. Mermaid SVG bypasses the Markdown sanitizer, so
`components/chat/mermaid-plugin.ts` checks the source before rendering and strips external
URLs from the output. Recheck the browser's network requests after dependency changes.

Keys and cached messages are sensitive browser data. See [SECURITY.md](../../SECURITY.md)
for the frontend-host trust boundary and lost-device recovery limits.

The build also writes `dist/THIRD_PARTY_NOTICES.txt`; retain it with deployed assets.

### 更新后打开会话

手机长期停留在列表页时，更新可能使旧页面引用的会话或配对脚本失效。浏览器在线且能使用 sessionStorage 时，每个页面首次加载模块失败会在目标地址自动刷新一次，模块加载成功后重置重试标记。持续失败时可以手动重新加载或返回会话列表。旧版页面遇到此问题可直接刷新，无需清除站点数据或重新配对。

自建静态托管时，入口 HTML（包括深链回退）应设置 `Cache-Control: no-cache`，缺失的 `/assets/` 文件应返回 404。内置托管已包含这些规则。

### PWA 深链

支持 Launch Handler 的浏览器更新安装清单后优先复用已有窗口。客户端通过 React Router 打开同源且匹配路由的地址，保留查询参数和片段。当前地址相同的冷启动跳过导航。没有 launchQueue 时沿用浏览器默认行为。感谢 [@kizenY 提供的场景和参考实现 #7](https://github.com/smokecat/trine/issues/7)。

### PWA 安全区

[反馈 #8](https://github.com/smokecat/trine/issues/8) 的复查步骤如下。在有顶部安全区的设备上打开设置，输入超出范围的数值后移开焦点。错误提示及关闭按钮应完全位于状态栏下方。检查启动、错误和接管页面时，上下边缘也应留出安全区。会话页沿用移动外壳的顶部留白，输入区保留原底部处理。
