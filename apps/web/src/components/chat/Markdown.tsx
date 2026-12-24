/**
 * assistant 文本的 markdown 渲染：streamdown（流式安全的增量 markdown）。
 *
 * ## 为什么是 streamdown 而不是 react-markdown
 *
 * 流式文本天然会在半个语法结构上停住——`**加粗` 只到一半、代码围栏只开了
 * 没关。普通 markdown 渲染器会把这些原样吐出来，于是回复过程中满屏的
 * 星号与反引号在闪。streamdown 的 `parseIncompleteMarkdown` 专治这个。
 *
 * ## 零远端资源（方案 §4.1）
 *
 * - 核心包不拉网；代码高亮用 `@streamdown/code` 的 shiki **JS 引擎**，
 *   语法与主题都打进 bundle，不走 CDN、不 fetch wasm；
 * - `@streamdown/math` **不装**；mermaid 用自己的懒加载插件（mermaid-plugin.ts）：
 *   打进 bundle 但单独成 chunk，遇到 ```mermaid 才下载；产出的 SVG 绕过 rehype 管线，
 *   由插件自己消毒（去掉一切外部 URL）。流式中与扩展输出（restricted）不渲染图，只显示源码；
 * - `linkSafety` 不开（它要外部检查）；
 * - **图片一律不外连**（见下）。
 * 构建后 `dist/` 的外链 grep 是这条约束在构建产物上的守门测。
 *
 * ## 为什么必须自己挡图片（M4）
 *
 * streamdown 2.6.0 的 harden 默认是 `allowedImagePrefixes:['*']`——assistant
 * 文本里一个 `![x](http://evil.example/x.png)` 就会让**用户的浏览器**去请求
 * 攻击者的域名，泄露手机 IP、在线时刻与会话活跃信号。而 assistant 文本并不
 * 可信：agent 的工具输出（WebFetch 到一个恶意页面）经提示注入就能把它写进来。
 *
 * 同源托管时服务端的 CSP `img-src 'self' data: blob:` 会挡住，但 dev、
 * `vite preview`、以及 D11 的分离部署都没有那层；零知识的姿态下不该只靠
 * 一道 CSP。所以在渲染层直接用 `urlTransform` 掐断：
 * - `img`：只放行 `data:` 与同源相对路径，其余一律丢（返回 null → 不设 src）；
 * - `a`：http(s) 保留（用户主动点击才会离开，且 target/rel 由 streamdown 处理），
 *   其余协议交给 streamdown 原有的 sanitize（`javascript:` 已被它替换成 [blocked]）。
 *
 * ## `urlTransform` 不够（N1）：`<source>` 整个不渲染
 *
 * `urlTransform` 只作用于 `html-url-attributes` 的 `urlAttributes` 表，那张表
 * **不含 `srcset`**。于是 raw HTML 里的
 * `<picture><source srcset="http://evil.example/x.png"><img></picture>`
 * 原样渲染，浏览器按 picture 选源规则**真的去请求**它——评审用 Playwright
 * 量到了实际 GET，而且 `<img>` 被挡掉时 `<source>` 依然供图，观感上「图片
 * 正常显示」反而更不容易被发现。
 *
 * 修法取最彻底的一条：`components={{ source: () => null }}`——`<source>` 只在
 * `<picture>` / `<video>` / `<audio>` 里有意义，这三者 MVP 都用不上（响应式
 * 图片没有需求，媒体标签本就被 sanitize 清空），整个不渲染零代价。
 * 守门测是 `markdown-render.test.tsx`：25 条载荷过**真实渲染**，断言输出
 * 不含攻击者域名——纯函数测试测不出「管线里还有别的属性能带 URL 出去」。
 *
 * ## 主题
 *
 * shiki 双主题 `[github-light, github-dark]` 由 streamdown 按 CSS 变量切，
 * 与 app/theme.ts 的三态主题自洽（跟随 `prefers-color-scheme` 与 `.dark`）。
 */
import { memo, useContext, useMemo } from 'react';
import { defaultRehypePlugins, Streamdown, type MermaidErrorComponentProps, type StreamdownProps } from 'streamdown';
import { code } from '@streamdown/code';
import { ImageIcon } from 'lucide-react';
import { useResolvedTheme } from '@/app/theme.ts';
import { mermaid } from './mermaid-plugin.ts';
import {
  decodeHref,
  detectFileUriPath,
  detectPath,
  headingFragment,
  isLocalHref,
  parseFileUri,
  resolveRelative,
  type DetectedPath,
} from '@/components/files/file-model.ts';
import {
  FileBaseContext,
  FileDocAnchorContext,
  targetForClick,
  useFileLinks,
  type FileOpenIntent,
  type FileOpenTarget,
} from '@/components/files/file-links.ts';
import { splitFrontMatter, type FrontMatter } from '@/components/files/front-matter.ts';
import { createSlugger, splitHref } from '@/components/files/toc-model.ts';
import { cn } from '@/lib/utils.ts';

/** 识别出的路径 → 打开 intent（以 `/` 结尾的是目录） */
function intentFor(detected: DetectedPath, target: FileOpenTarget, fragment?: string): FileOpenIntent {
  if (detected.dir) return { dir: true, path: detected.path, target };
  return fragment === undefined || fragment === '' ? { path: detected.path, target } : { path: detected.path, target, fragment };
}

/** 插件实例提到模块级：每次渲染新建会丢掉 shiki 已加载的语言缓存 */
const plugins = { code };
/**
 * 带 mermaid：只在非流式、非 restricted 时用。流式中图表源码每个 token 都在变，逐次重渲染既费
 * 又闪（半截源码多半是语法错误），所以先显示成代码块，回复结束后再换成图。
 */
const pluginsWithDiagrams = { code, mermaid };

/** 图表渲染失败：退回源码（语法错误时用户至少能看到写了什么） */
function MermaidError({ chart, error }: MermaidErrorComponentProps): React.JSX.Element {
  return (
    <div data-testid="mermaid-error" className="bg-surface-2 my-2 rounded-lg">
      <div className="text-text-3 px-3 pt-2 text-[11px]" title={error}>
        mermaid 图表无法渲染，显示源码
      </div>
      <pre className="bg-code-bg overflow-x-auto rounded-b-lg p-3 font-mono text-[12.5px] whitespace-pre">{chart}</pre>
    </div>
  );
}
const mermaidOptions = {
  light: { config: { theme: 'default' }, errorComponent: MermaidError },
  dark: { config: { theme: 'dark' }, errorComponent: MermaidError },
} as const;

/**
 * `<source>` 一律不渲染（N1）。
 *
 * `srcset` 不在 `urlTransform` 能管到的属性表里，`<picture><source srcset=…>`
 * 会绕过图片拦截真的外连。MVP 不需要响应式图片，整个节点丢掉最彻底。
 * 同样提到模块级：内联箭头函数每次渲染都是新 type，会让整棵子树重挂。
 */
const components = { source: (): null => null };

/**
 * 本地路径可点（聊天页提供了 FileLinksContext 时）：
 * - 行内代码里像路径的（`docs/plan.md`、`src/a.ts:12`）→ 打开文件预览，以 `/` 结尾的打开目录；
 * - 没有协议的链接（`[方案](docs/plan.md)`）→ 同上。预览 markdown 文件时（FileBaseContext）
 *   相对链接按**该文件所在目录**解析，否则相对会话 cwd。
 * 其余链接照常（新标签打开）。
 */
function FileAwareInlineCode({ children, className, node: _node, ...props }: React.ComponentProps<'code'> & { node?: unknown }): React.JSX.Element {
  const links = useFileLinks();
  const text = typeof children === 'string' ? children : Array.isArray(children) && children.every((c) => typeof c === 'string') ? children.join('') : undefined;
  const detected = links === null || text === undefined ? undefined : detectPath(text);
  const codeEl = (
    <code {...props} data-streamdown="inline-code" className={cn('rounded bg-muted px-1.5 py-0.5 font-mono text-sm', className)}>
      {children}
    </code>
  );
  if (links === null || detected === undefined) return codeEl;
  return (
    <button
      type="button"
      data-testid="file-link"
      data-path={detected.path}
      title={detected.dir ? `浏览目录 ${detected.path}` : `预览 ${detected.path}`}
      onClick={(e) => links.open(intentFor(detected, targetForClick(e)))}
      className="cursor-pointer align-baseline decoration-dotted underline-offset-2 hover:underline"
    >
      {codeEl}
    </button>
  );
}

function FileAwareLink({
  href,
  children,
  className,
  node: _node,
  'data-file-href': fileHref,
  'data-file-uri': fileUriFlag,
  ...props
}: React.ComponentProps<'a'> & { node?: unknown; 'data-file-href'?: string; 'data-file-uri'?: string }): React.JSX.Element {
  const links = useFileLinks();
  const base = useContext(FileBaseContext);
  const anchors = useContext(FileDocAnchorContext);
  if (links !== null && typeof fileHref === 'string') {
    // 同文件锚点（只在文件预览里被保护下来）：在预览自己的滚动容器里定位，不动地址栏
    if (fileHref.startsWith('#')) {
      const fragment = decodeHref(fileHref.slice(1));
      if (anchors === null || fragment === '') return <span className={className}>{children}</span>;
      return (
        <a
          href={fileHref}
          data-testid="file-anchor-link"
          data-fragment={fragment}
          onClick={(e) => {
            // Ctrl/Cmd/Shift 点击不劫持
            if (e.ctrlKey || e.metaKey || e.shiftKey) return;
            e.preventDefault();
            // 显式 side（Alt）优先：走完整 intent，由路由决定去处（工作区里另开一份）
            if (targetForClick(e) === 'side' && base !== undefined) links.open({ path: base, fragment, target: 'side' });
            else anchors.jump(fragment, { focus: true });
          }}
          className={cn('text-brand-ink underline', className)}
        >
          {children}
        </a>
      );
    }
    // 先去掉 ?query / #锚点 再解码（文件名里的 %23 解码后是 #，不能再被当锚点切掉）；行号锚点（#L10-L20）不当标题锚点
    const { path: rawPath, fragment: rawFragment } = splitHref(fileHref);
    const fragment = headingFragment(rawFragment);
    const target = base === undefined ? rawPath : resolveRelative(base, rawPath);
    // 显式 file:// URI 允许空格与无扩展名文件；聊天里普通链接只认像路径的（`[x](foo)` 这种裸词不算）；文件里的相对链接都当文件
    const detected =
      fileUriFlag === '1'
        ? detectFileUriPath(rawPath)
        : base === undefined
          ? detectPath(target)
          : { path: target, dir: target.endsWith('/') };
    if (detected !== undefined) {
      // 指回本文件的 `a.md#x`：普通点击当成同文件锚点；显式 side（Alt）优先，照常走 intent
      const sameFile = anchors !== null && base !== undefined && !detected.dir && detected.path === base && fragment !== undefined;
      return (
        <button
          type="button"
          data-testid="file-link"
          data-path={detected.path}
          {...(fragment === undefined ? {} : { 'data-fragment': fragment })}
          title={detected.path}
          onClick={(e) => {
            const openTarget = targetForClick(e);
            if (sameFile && openTarget !== 'side') anchors.jump(fragment, { focus: true });
            else links.open(intentFor(detected, openTarget, fragment));
          }}
          className={cn('text-brand-ink cursor-pointer text-left underline', className)}
        >
          {children}
        </button>
      );
    }
    return <span className={className}>{children}</span>;
  }
  return (
    <a {...props} href={href} target="_blank" rel="noopener noreferrer" className={cn('wrap-anywhere font-medium underline', className)}>
      {children}
    </a>
  );
}

/** 预览 markdown 文件时的图片：不加载（同源相对路径会打到 web 服务），给一个打开该图片的按钮 */
function FileDocImage({
  alt,
  'data-file-href': fileHref,
}: React.ComponentProps<'img'> & { node?: unknown; 'data-file-href'?: string }): React.JSX.Element | null {
  const links = useFileLinks();
  const base = useContext(FileBaseContext);
  // 外部图片一律不显示（零远端资源）；本地图片只给按钮
  if (links === null || base === undefined || typeof fileHref !== 'string') return null;
  const target = resolveRelative(base, decodeHref(fileHref.replace(/[?#].*$/, '')));
  return (
    <button
      type="button"
      data-testid="file-doc-image"
      data-path={target}
      onClick={(e) => links.open({ path: target, target: targetForClick(e) })}
      className="border-border bg-surface-2 text-text-2 hover:text-text inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[12px]"
    >
      <ImageIcon className="size-3.5" />
      {alt !== undefined && alt !== '' ? alt : target.slice(target.lastIndexOf('/') + 1)}
    </button>
  );
}

type HeadingProps = React.ComponentProps<'h1'> & { node?: unknown; 'data-heading-slug'?: string };

/** streamdown 默认标题的样式（h1–h3 另由 Markdown 的 className 覆盖） */
const HEADING_CLASS = ['text-3xl', 'text-2xl', 'text-xl', 'text-lg', 'text-base', 'text-sm'] as const;

/**
 * 文件预览里的标题：slug 由 rehype 插件写进 `data-heading-slug`（每次转换重新编号），
 * id 在这里加上本预览实例的前缀——同屏多个预览（抽屉 + 工作区）不会撞 id。
 * tabIndex=-1：目录 / 锚点跳转后把焦点移到这里，键盘与读屏从目标节继续。
 */
function DocHeading({ level, node: _node, id: _id, className, children, ...props }: HeadingProps & { level: 1 | 2 | 3 | 4 | 5 | 6 }): React.JSX.Element {
  const anchors = useContext(FileDocAnchorContext);
  const slug = props['data-heading-slug'];
  const Tag = `h${level}` as const;
  return (
    <Tag
      {...props}
      {...(anchors !== null && slug !== undefined ? { id: `${anchors.ns}-${slug}`, tabIndex: -1 } : {})}
      data-streamdown={`heading-${level}`}
      className={cn('mt-6 mb-2 scroll-mt-2 font-semibold focus:outline-none', HEADING_CLASS[level - 1], className)}
    >
      {children}
    </Tag>
  );
}
const DocH1 = (p: HeadingProps): React.JSX.Element => <DocHeading level={1} {...p} />;
const DocH2 = (p: HeadingProps): React.JSX.Element => <DocHeading level={2} {...p} />;
const DocH3 = (p: HeadingProps): React.JSX.Element => <DocHeading level={3} {...p} />;
const DocH4 = (p: HeadingProps): React.JSX.Element => <DocHeading level={4} {...p} />;
const DocH5 = (p: HeadingProps): React.JSX.Element => <DocHeading level={5} {...p} />;
const DocH6 = (p: HeadingProps): React.JSX.Element => <DocHeading level={6} {...p} />;

const fileComponents = { source: (): null => null, inlineCode: FileAwareInlineCode, a: FileAwareLink };
const fileDocComponents = { ...fileComponents, img: FileDocImage, h1: DocH1, h2: DocH2, h3: DocH3, h4: DocH4, h5: DocH5, h6: DocH6 };

interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
  position?: { start?: { line?: number } };
}

function hastText(node: HastNode): string {
  if (node.type === 'text') return node.value ?? '';
  return (node.children ?? []).map(hastText).join('');
}

/**
 * 标题 slug（方案 §6）：放在 sanitize 之后、harden 之前，写 `data-heading-slug`。
 * raw HTML 标题上作者写的 id（`<h2 id="custom">`）挪到 `data-anchor-id` 作为锚点别名，
 * DOM 上的 id 由 DocHeading 统一换成「实例前缀 + slug」。注意：锁定的 streamdown 2.6 把 sanitize 的
 * `clobberPrefix` 设成了空串，raw HTML 的 id 原样保留、**不会**带 `user-content-`（脚注的
 * `user-content-fn-*` 是 remark-rehype 自己加的）；非标题元素的 id 保持原样，定位时按原值匹配。
 * slugger 在**每次转换**里新建——streamdown 缓存的是处理器，插件闭包里不能留跨转换的计数，
 * 也不往外回调（标题列表由预览在提交后从 DOM 读）。
 */
function addHeadingSlugs(tree: HastNode, slugger: (text: string) => string): void {
  const props = tree.properties;
  if (tree.type === 'element' && props !== undefined && /^h[1-6]$/.test(tree.tagName ?? '')) {
    props['dataHeadingSlug'] = slugger(hastText(tree));
    if (typeof props['id'] === 'string' && props['id'] !== '') props['dataAnchorId'] = props['id'];
    delete props['id'];
    return;
  }
  for (const child of tree.children ?? []) addHeadingSlugs(child, slugger);
}

// 名字与其他插件都不同（streamdown 按插件函数名缓存处理器）
function rehypeFileDocHeadingSlugs() {
  return (tree: HastNode): void => {
    addHeadingSlugs(tree, createSlugger());
    addSourceLines(tree);
  };
}

/** 记源码行号的块级元素（滚动锚点：渲染 ↔ 源码切换、宽度变化后按块找回位置） */
const SOURCE_LINE_BLOCKS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'pre', 'blockquote', 'table', 'tr', 'hr', 'dt', 'dd', 'div', 'details', 'img']);

/**
 * 块级元素写上 `data-src-line`（mdast 的 position，1 起）。文件预览是静态模式，整份文档一次转换，
 * 行号就是文件里的行号。没有 position 的（插件生成的节点）跳过。
 */
function addSourceLines(tree: HastNode): void {
  const line = tree.position?.start?.line;
  if (tree.type === 'element' && tree.properties !== undefined && typeof line === 'number' && SOURCE_LINE_BLOCKS.has(tree.tagName ?? '')) {
    tree.properties['dataSrcLine'] = line;
  }
  for (const child of tree.children ?? []) addSourceLines(child);
}

/**
 * 内部中转前缀：streamdown 的默认 sanitize 会剥掉 `file:` 协议（导致后续 harden 把它标成 `[blocked]`），
 * 但放行 `streamdown:`。在 sanitize 之前把**合法的本机 `file://` 链接**改写成此前缀，不放宽 sanitize；
 * 紧接着在 sanitize 之后由 stashLocalUrls 还原进 `data-file-href` 并把 `href` 换成 `/`，不会流到 DOM。
 */
const FILE_URI_MARKER = 'streamdown:trine-file:';

function rewriteFileUris(tree: HastNode, doc: boolean): void {
  const props = tree.properties;
  if (tree.type === 'element' && props !== undefined) {
    if (tree.tagName === 'a' && typeof props['href'] === 'string') {
      const path = parseFileUri(props['href']);
      if (path !== undefined) props['href'] = `${FILE_URI_MARKER}${path}`;
    } else if (doc && tree.tagName === 'img' && typeof props['src'] === 'string') {
      const path = parseFileUri(props['src']);
      if (path !== undefined) props['src'] = path;
    }
  }
  for (const child of tree.children ?? []) rewriteFileUris(child, doc);
}

/**
 * 在 harden 之前把本地链接（以及文件预览里的本地图片）的**原始**地址存进 `data-file-href`，
 * 地址本身换成占位 `/`：harden 会把 `../x.md` 归一成 `/x.md`、把 `docs/a.md` 这种裸相对路径
 * 直接拦成 [blocked]，组件拿不到原文就没法按文件目录解析。放在 sanitize 之后，自定义属性不会被剥。
 * 文件预览（`doc`）里同文件锚点 `#x` 也要保护（harden 同样会拦），聊天里照旧。
 */
function stashLocalUrls(tree: HastNode, doc: boolean): void {
  const props = tree.properties;
  if (tree.type === 'element' && props !== undefined) {
    const href = props['href'];
    if (tree.tagName === 'a' && typeof href === 'string') {
      if (href.startsWith(FILE_URI_MARKER)) {
        props['dataFileHref'] = href.slice(FILE_URI_MARKER.length);
        props['dataFileUri'] = '1';
        props['href'] = '/';
      } else if (isLocalHref(href) || (doc && href.length > 1 && href.startsWith('#'))) {
        props['dataFileHref'] = href;
        props['href'] = '/'; // harden 认得的同源路径（`#`、裸相对路径会被它拦掉）；组件不用它
      }
    } else if (doc && tree.tagName === 'img' && typeof props['src'] === 'string' && isLocalHref(props['src'])) {
      props['dataFileHref'] = props['src'];
      props['src'] = '/';
    }
  }
  for (const child of tree.children ?? []) stashLocalUrls(child, doc);
}

// 各变体插件必须是**不同名**的具名函数：streamdown 按插件函数名缓存 unified 处理器，
// 同名（或都是匿名箭头函数）会让聊天与文件预览共用同一个处理器
function rehypeRewriteChatFileUris() {
  return (tree: HastNode): void => rewriteFileUris(tree, false);
}
function rehypeRewriteDocFileUris() {
  return (tree: HastNode): void => rewriteFileUris(tree, true);
}
function rehypeStashFileLinks() {
  return (tree: HastNode): void => stashLocalUrls(tree, false);
}
function rehypeStashFileLinksAndImages() {
  return (tree: HastNode): void => stashLocalUrls(tree, true);
}

type Pluggable = NonNullable<StreamdownProps['rehypePlugins']>[number];
const { raw, sanitize, harden } = defaultRehypePlugins as Record<'raw' | 'sanitize' | 'harden', Pluggable>;
const fileRehypePlugins: Pluggable[] = [raw, rehypeRewriteChatFileUris, sanitize, rehypeStashFileLinks, harden];
// 文件预览：raw → file:// 预写 → sanitize → 文件链接保护 / 标题 slug → harden（不放宽 sanitize）
const fileDocRehypePlugins: Pluggable[] = [raw, rehypeRewriteDocFileUris, sanitize, rehypeStashFileLinksAndImages, rehypeFileDocHeadingSlugs, harden];

/**
 * 扩展给的详情文本（`restricted`）更严：图片一律不渲染（同源相对图片也会把文本带进请求 URL、
 * 暴露给 relay），链接只留 https。
 */
const restrictedComponents = { source: (): null => null, img: (): null => null };

export function restrictedUrlTransform(url: string, key: string): string | null {
  if (key === 'src') return null;
  if (key === 'href') return /^https:\/\//i.test(url) ? url : null;
  return url;
}

/** 图片允许的来源：内联数据，以及同源相对路径（`/x.png`、`./x.png`） */
function isAllowedImageUrl(url: string): boolean {
  if (url.startsWith('data:image/')) return true;
  // 相对路径（不含协议、不是协议相对 `//host/x`）
  return !/^[a-z][a-z0-9+.-]*:/i.test(url) && !url.startsWith('//');
}

/**
 * 掐断外连：`img` 的 src 只放行 data: 与同源相对路径。
 *
 * 返回 `null` 让 react-markdown 不设该属性——图片渲染成空 `<img>`，
 * 浏览器不会发出任何请求。
 */
export function safeUrlTransform(url: string, key: string): string | null {
  if (key === 'src') return isAllowedImageUrl(url) ? url : null;
  return url;
}

export const Markdown = memo(function Markdown({
  text,
  streaming,
  partial = false,
  className,
  restricted = false,
  fileBase,
  fullHeightCode = false,
  diagrams: diagramsProp = true,
}: {
  text: string;
  /** 还在流式接收：开 streaming 模式（增量解析 + 未闭合语法修补） */
  streaming: boolean;
  partial?: boolean;
  className?: string;
  /** 扩展输出：禁图、链接只留 https（见 restrictedComponents） */
  restricted?: boolean;
  /** 预览中的 markdown 文件路径：相对链接与图片相对它解析（见 FileBaseContext） */
  fileBase?: string;
  /** 代码块不限高（文件预览整页看源码）；默认 400px 内滚动 */
  fullHeightCode?: boolean;
  /** ```mermaid 渲染成图（流式中与 restricted 时总是不渲染）；看源码的场景传 false */
  diagrams?: boolean;
}): React.JSX.Element {
  const links = useFileLinks();
  const mode = restricted || links === null ? 'plain' : fileBase === undefined ? 'chat' : 'doc';
  // 只有文件预览识别开头的 front matter（聊天消息不动）：剥出来单独显示，正文里换成等量空行
  const frontMatter = useMemo(() => (fileBase !== undefined && !restricted ? splitFrontMatter(text) : undefined), [fileBase, restricted, text]);
  const chosen = restricted ? restrictedComponents : mode === 'chat' ? fileComponents : mode === 'doc' ? fileDocComponents : components;
  const theme = useResolvedTheme();
  const diagrams = diagramsProp && !restricted && !streaming;
  const body = (
    <Streamdown
      mode={streaming ? 'streaming' : 'static'}
      parseIncompleteMarkdown={streaming}
      plugins={diagrams ? pluginsWithDiagrams : plugins}
      {...(diagrams ? { mermaid: mermaidOptions[theme] } : {})}
      // 零远端资源：外域图片一律不请求（streamdown 默认放行 '*'，见文件头 M4）
      urlTransform={restricted ? restrictedUrlTransform : safeUrlTransform}
      // `<source srcset>` 绕过 urlTransform（见文件头 N1）：整个不渲染
      components={chosen}
      {...(mode === 'chat' ? { rehypePlugins: fileRehypePlugins } : mode === 'doc' ? { rehypePlugins: fileDocRehypePlugins } : {})}
      shikiTheme={['github-light', 'github-dark']}
      {...(fullHeightCode ? { codeBlockMaxHeight: 0 } : {})}
      // 代码块只留复制（下载会触发浏览器下载，远程场景意义不大）
      // 图表：全屏 + 缩放平移；不给下载 / 复制（源码在文件里，PNG 导出要走 canvas）
      controls={{
        code: { copy: !partial, download: false },
        table: { copy: !partial, download: false },
        mermaid: { copy: false, download: false, fullscreen: true, panZoom: true },
      }}
      lineNumbers={false}
      // 动画交给流式本身：逐词淡入在长回复里会拖慢观感
      animated={false}
      className={cn(
        'max-w-full text-[14px] leading-[1.55] break-words',
        '[&_p]:my-0 [&_p+p]:mt-2',
        // 代码块：streamdown 外框（语言 + 复制）里套一个带边框的 body，pre 本身不再加框（否则三层框）
        '[&_[data-streamdown=code-block]]:bg-surface-2 [&_[data-streamdown=code-block]]:my-2 [&_[data-streamdown=code-block]]:rounded-lg',
        '[&_[data-streamdown=code-block-actions]]:border-transparent [&_[data-streamdown=code-block-actions]]:bg-transparent',
        '[&_[data-streamdown=code-block-body]]:bg-code-bg [&_[data-streamdown=code-block-body]]:p-3 [&_pre]:bg-transparent',
        '[&_code]:font-mono [&_code]:text-[12.5px]',
        '[&_:not(pre)>code]:bg-code-bg [&_:not(pre)>code]:rounded [&_:not(pre)>code]:px-1 [&_:not(pre)>code]:py-0.5',
        '[&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:pl-5',
        '[&_li]:my-0.5',
        '[&_h1]:mt-3 [&_h1]:mb-1.5 [&_h1]:text-[16px] [&_h1]:font-semibold',
        '[&_h2]:mt-3 [&_h2]:mb-1.5 [&_h2]:text-[15px] [&_h2]:font-semibold',
        '[&_h3]:mt-2.5 [&_h3]:mb-1 [&_h3]:text-[14px] [&_h3]:font-semibold',
        '[&_a]:text-brand-ink [&_a]:underline',
        '[&_blockquote]:border-border-strong [&_blockquote]:text-text-2 [&_blockquote]:my-2 [&_blockquote]:border-l-2 [&_blockquote]:pl-3',
        '[&_table]:text-[12.5px] [&_th]:border-border [&_td]:border-border [&_th]:border [&_td]:border [&_th]:px-2 [&_td]:px-2 [&_th]:py-1 [&_td]:py-1',
        '[&_hr]:border-border [&_hr]:my-3',
        className,
      )}
    >
      {frontMatter?.body ?? text}
    </Streamdown>
  );
  if (fileBase === undefined) return body;
  return (
    <FileBaseContext.Provider value={fileBase}>
      {frontMatter !== undefined && <FrontMatterBlock frontMatter={frontMatter} />}
      {body}
    </FileBaseContext.Provider>
  );
});

/**
 * 文件开头的元数据：简单 `key: value` 显示成紧凑的小表格，认不出来就原样显示。不是标题，
 * 不进目录、不影响 slug；带 `data-src-line="1"` 让滚动锚点在文档顶部也有块可认。
 * 值一律当纯文本（React 转义），不解析、不执行。
 */
function FrontMatterBlock({ frontMatter }: { frontMatter: FrontMatter }): React.JSX.Element {
  const { entries, raw } = frontMatter;
  return (
    <div data-testid="file-front-matter" data-src-line="1" className="border-border bg-surface-2 mb-3 rounded-lg border px-3 py-2 text-[12px]">
      <div className="text-text-3 mb-1 text-[11px] font-medium">元数据</div>
      {entries === null ? (
        <pre data-testid="file-front-matter-raw" className="text-text-2 font-mono text-[12px] break-words whitespace-pre-wrap">
          {raw}
        </pre>
      ) : entries.length === 0 ? (
        <div className="text-text-3">（空）</div>
      ) : (
        <table className="w-full border-collapse">
          <tbody>
            {entries.map((e, i) => (
              <tr key={i} data-testid="file-front-matter-row">
                <th scope="row" className="text-text-3 py-0.5 pr-3 text-left align-top font-mono font-normal whitespace-nowrap">
                  {e.key}
                </th>
                <td className="text-text-2 py-0.5 break-all">{e.value}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
