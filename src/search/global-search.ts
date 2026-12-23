/**
 * @file global-search.ts
 * @description 搜索领域的本地索引与导图族搜索模块。
 *
 * 索引缓存节点文字、文件路径和层级，监听文件变化增量更新，并递归解析父导图与子导图。
 */

import { App, Modal, Notice, TFile, normalizePath, setIcon } from "obsidian";
import {
  nodeContentBlocks,
  nodePlainText,
  parseDocument,
  type MindMapDocument,
  type MindMapFileContentBlock,
  type MindMapNavigation,
  type MindMapNode
} from "../core/model";

/**
 * MindMapSearchEntry 的结构化数据约定。字段会在模块边界传递，用于保持类型安全和版本兼容。
 */
export interface MindMapSearchEntry {
  key: string;
  filePath: string;
  fileTitle: string;
  nodeId: string;
  nodeText: string;
  breadcrumb: string[];
  /** Full hierarchy including parent maps, e.g. 古诗 › 唐诗 › 李白. */
  hierarchyBreadcrumb?: string[];
  /** Map chain only, e.g. 古诗 › 唐诗. */
  mapHierarchy?: string[];
  depth: number;
  searchableText: string;
  note?: string;
  tags?: string[];
  matchedKinds?: string[];
  submapPath?: string;
  isSubmapDocument?: boolean;
  parentMapPath?: string;
}

/**
 * MindMapSearchResult 的结构化数据约定。字段会在模块边界传递，用于保持类型安全和版本兼容。
 */
export interface MindMapSearchResult extends MindMapSearchEntry {
  score: number;
  matchedKind: string;
  snippet: string;
}

/**
 * IndexedMindMapFile 的结构化数据约定。字段会在模块边界传递，用于保持类型安全和版本兼容。
 */
interface IndexedMindMapFile {
  mtime: number;
  size: number;
  title: string;
  navigation?: MindMapDocument["navigation"];
  entries: MindMapSearchEntry[];
}

/**
 * PersistedMindMapSearchIndex 的结构化数据约定。字段会在模块边界传递，用于保持类型安全和版本兼容。
 */
interface PersistedMindMapSearchIndex {
  version: 2;
  generatedAt: string;
  files: Record<string, IndexedMindMapFile>;
}

/**
 * MindMapSearchIndexStatus 的结构化数据约定。字段会在模块边界传递，用于保持类型安全和版本兼容。
 */
export interface MindMapSearchIndexStatus {
  ready: boolean;
  building: boolean;
  files: number;
  nodes: number;
  lastBuiltAt?: string;
}

/**
 * 校验并规范化d，并保持模型、界面和持久化状态的一致性。
 *
 * @param value 待校验、转换或比较的输入值。
 * @returns 计算、解析或序列化后的字符串结果。
 */
function normalized(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * 让出一次宏任务，供索引重建在文件之间释放主线程。
 *
 * 索引重建的 `parseDocument()` 是同步 CPU，无法在其中切分；只能在文件边界让出，
 * 让启动与首帧、用户输入有机会插到两个大文件之间。
 */
function yieldToMainThread(): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

/**
 * 执行“compact”相关的内部逻辑。该函数封装单一职责，供所属模块或类的上层流程复用。
 *
 * @param value 待校验、转换或比较的输入值。
 * @param max 该参数用于 compact 流程中的输入或控制。
 * @returns 计算、解析或序列化后的字符串结果。
 */
function compact(value: string | undefined, max = 180): string | undefined {
  const text = value?.replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * 执行“node display text”相关的内部逻辑。该函数封装单一职责，供所属模块或类的上层流程复用。
 *
 * @param node 当前处理的节点。
 * @returns 计算、解析或序列化后的字符串结果。
 */
function nodeDisplayText(node: MindMapNode): string {
  const text = nodePlainText(node).trim();
  if (text) return text;
  if (node.code?.code.trim()) return `代码：${compact(node.code.code, 64)}`;
  if (node.table) return `表格：${node.table.headers.join(" / ") || `${node.table.rows.length} 行`}`;
  const firstFile = nodeContentBlocks(node).find((block): block is MindMapFileContentBlock => block.type === "file");
  if (firstFile) return `文件：${firstFile.name || firstFile.source}`;
  if (nodeContentBlocks(node).some((block) => block.type === "image")) return "图片节点";
  return "未命名节点";
}

/**
 * 执行“field values”相关的内部逻辑。该函数封装单一职责，供所属模块或类的上层流程复用。
 *
 * @param node 当前处理的节点。
 * @returns 计算、解析或序列化后的字符串结果。
 */
/**
 * 构建search entries，并保持模型、界面和持久化状态的一致性。
 *
 * @param document 要处理的思维导图文档。
 * @param filePath 仓库内 .mindmap 文件路径。
 * @returns 按当前规则构建的集合结果。
 */
export function buildSearchEntries(document: MindMapDocument, filePath: string): MindMapSearchEntry[] {
  const entries: MindMapSearchEntry[] = [];
  const fileTitle = document.title || filePath.split("/").at(-1)?.replace(/\.mindmap$/i, "") || "思维导图";
  const isSubmapDocument = Boolean(document.navigation?.parentPath);
  const parentMapPath = document.navigation?.parentPath;
  // 显式栈前序遍历：深链文档在递归写法下会栈溢出，这里把节点深度从调用栈里解耦。
  const stack: Array<{ node: MindMapNode; ancestors: string[]; depth: number }> = [
    { node: document.root, ancestors: [], depth: 0 }
  ];
  while (stack.length) {
    const { node, ancestors, depth } = stack.pop()!;
    const display = nodeDisplayText(node);
    const breadcrumb = [...ancestors, display];
    // Global search is deliberately limited to node text. File information is
    // retained only as navigation context in the result UI; paths, links,
    // submap metadata, notes, tags and structured blocks never enter the
    // matching corpus.
    const searchText = normalized(nodePlainText(node));
    entries.push({
      key: `${filePath}::${node.id}`,
      filePath,
      fileTitle,
      nodeId: node.id,
      nodeText: display,
      breadcrumb,
      depth,
      searchableText: searchText,
      matchedKinds: ["节点文字"],
      submapPath: node.submap?.path,
      isSubmapDocument,
      parentMapPath
    });
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      stack.push({ node: node.children[index]!, ancestors: breadcrumb, depth: depth + 1 });
    }
  }
  return entries;
}

/**
 * 合并hierarchy，并保持模型、界面和持久化状态的一致性。
 *
 * @param prefix 该参数用于 merge hierarchy 流程中的输入或控制。
 * @param suffix 该参数用于 merge hierarchy 流程中的输入或控制。
 * @returns 计算、解析或序列化后的字符串结果。
 */
function mergeHierarchy(prefix: string[], suffix: string[]): string[] {
  const left = prefix.map((item) => item.trim()).filter(Boolean);
  const right = suffix.map((item) => item.trim()).filter(Boolean);
  if (!left.length) return right;
  if (!right.length) return left;
  const merged = [...left];
  for (const item of right) {
    if (normalized(merged.at(-1) ?? "") === normalized(item)) continue;
    merged.push(item);
  }
  return merged;
}

/** Resolve parent/child map relations into paths such as 古诗 › 唐诗 › 李白. */
export function resolveHierarchicalEntries(files: Record<string, IndexedMindMapFile>): MindMapSearchEntry[] {
  const lineageCache = new Map<string, string[]>();
  const normalizedFiles = new Map<string, IndexedMindMapFile>();
  Object.entries(files).forEach(([path, file]) => normalizedFiles.set(normalizePath(path), file));

  const resolveLineage = (filePath: string, visiting = new Set<string>()): string[] => {
    const path = normalizePath(filePath);
    const cached = lineageCache.get(path);
    if (cached) return cached;
    const file = normalizedFiles.get(path);
    const navigation = file?.navigation;
    if (!file || !navigation?.parentPath) {
      lineageCache.set(path, []);
      return [];
    }
    if (visiting.has(path)) {
      const fallback = [navigation.parentTitle, navigation.parentNodeText].filter((item): item is string => Boolean(item?.trim()));
      lineageCache.set(path, fallback);
      return fallback;
    }

    const nextVisiting = new Set(visiting);
    nextVisiting.add(path);
    const parentPath = normalizePath(navigation.parentPath);
    const parentFile = normalizedFiles.get(parentPath);
    if (!parentFile) {
      const fallback = [navigation.parentTitle, navigation.parentNodeText].filter((item): item is string => Boolean(item?.trim()));
      lineageCache.set(path, fallback);
      return fallback;
    }

    const parentLineage = resolveLineage(parentPath, nextVisiting);
    const sourceEntry = navigation.parentNodeId
      ? parentFile.entries.find((entry) => entry.nodeId === navigation.parentNodeId)
      : undefined;
    const parentLocalPath = sourceEntry?.breadcrumb?.length
      ? sourceEntry.breadcrumb
      : [parentFile.title, navigation.parentNodeText].filter((item): item is string => Boolean(item?.trim()));
    const resolved = mergeHierarchy(parentLineage, parentLocalPath);
    lineageCache.set(path, resolved);
    return resolved;
  };

  const resolvedEntries: MindMapSearchEntry[] = [];
  for (const [rawPath, file] of Object.entries(files)) {
    const filePath = normalizePath(rawPath);
    const lineage = resolveLineage(filePath);
    const localRoot = file.entries[0]?.breadcrumb?.[0] ?? file.title;
    const mapHierarchy = mergeHierarchy(lineage, [localRoot]);
    for (const entry of file.entries) {
      const hierarchyBreadcrumb = mergeHierarchy(lineage, entry.breadcrumb);
      resolvedEntries.push({
        ...entry,
        hierarchyBreadcrumb,
        mapHierarchy
      });
    }
  }
  return resolvedEntries;
}

/**
 * 执行“result snippet”相关的内部逻辑。该函数封装单一职责，供所属模块或类的上层流程复用。
 *
 * @param entry 该参数用于 result snippet 流程中的输入或控制。
 * @param query 用户输入的搜索关键词。
 * @returns 计算、解析或序列化后的字符串结果。
 */
function resultSnippet(entry: MindMapSearchEntry, query: string, useRegex = false): { kind: string; snippet: string } {
  const queryNormalized = useRegex ? query : normalized(query);
  const value = entry.nodeText;
  let matched = false;
  if (useRegex) {
    try {
      const regex = new RegExp(query, "gi");
      matched = regex.test(value);
    } catch { /* invalid regex */ }
  } else {
    matched = normalized(value).includes(queryNormalized);
  }
  return {
    kind: "节点文字",
    snippet: compact(matched ? value : entry.nodeText, 220) ?? entry.nodeText
  };
}

/**
 * 执行“search entries”相关的内部逻辑。该函数封装单一职责，供所属模块或类的上层流程复用。
 *
 * @param entries 该参数用于 search entries 流程中的输入或控制。
 * @param query 用户输入的搜索关键词。
 * @param limit 允许返回或保留的最大条目数。
 * @returns 按当前规则构建的集合结果。
 */
export function searchEntries(entries: MindMapSearchEntry[], query: string, limit = 100, useRegex = false): MindMapSearchResult[] {
  if (useRegex) {
    let regex: RegExp;
    try { regex = new RegExp(query, "gi"); } catch { return []; }
    const results: MindMapSearchResult[] = [];
    for (const entry of entries) {
      if (!regex.test(entry.searchableText)) continue;
      regex.lastIndex = 0;
      const nodeText = entry.nodeText;
      let score = 0;
      if (nodeText && regex.test(nodeText)) { score += 500; regex.lastIndex = 0; }
      score += Math.max(0, 25 - entry.depth * 2);
      const { kind, snippet } = resultSnippet(entry, query, true);
      results.push({ ...entry, score, matchedKind: kind, snippet });
    }
    return results.sort((left, right) => right.score - left.score || left.filePath.localeCompare(right.filePath) || left.depth - right.depth).slice(0, limit);
  }
  const phrase = normalized(query);
  if (!phrase) return [];
  const terms = phrase.split(/\s+/).filter(Boolean);
  const results: MindMapSearchResult[] = [];
  for (const entry of entries) {
    if (!terms.every((term) => entry.searchableText.includes(term))) continue;
    const nodeText = normalized(entry.nodeText);
    let score = 0;
    if (nodeText === phrase) score += 500;
    else if (nodeText.startsWith(phrase)) score += 320;
    else if (nodeText.includes(phrase)) score += 230;
    if (entry.isSubmapDocument) score += 5;
    score += Math.max(0, 25 - entry.depth * 2);
    const { kind, snippet } = resultSnippet(entry, query);
    results.push({ ...entry, score, matchedKind: kind, snippet });
  }
  return results.sort((left, right) => right.score - left.score || left.filePath.localeCompare(right.filePath) || left.depth - right.depth).slice(0, limit);
}

/**
 * 从当前文件向上寻找最顶层父导图，再向下递归收集全部后代子导图，形成 Ctrl/Cmd+F 使用的“当前导图族”搜索范围。
 *
 * @param files 该参数用于 collect indexed family paths 流程中的输入或控制。
 * @param rootPath 该参数用于 collect indexed family paths 流程中的输入或控制。
 * @returns 计算、解析或序列化后的字符串结果。
 * @remarks 这是关键流程函数；修改时应同步检查调用方、数据兼容、撤销保存链路以及对应自动测试。
 */
export function collectIndexedFamilyPaths(
  files: Record<string, { entries: MindMapSearchEntry[] }>,
  rootPath: string
): Set<string> {
  const normalizedFiles = new Map(Object.entries(files).map(([path, value]) => [normalizePath(path), value]));
  const family = new Set<string>();
  const queue = [normalizePath(rootPath)];
  while (queue.length) {
    const path = normalizePath(queue.shift() ?? "");
    if (!path || family.has(path) || !normalizedFiles.has(path)) continue;
    family.add(path);
    const indexed = normalizedFiles.get(path);
    for (const entry of indexed?.entries ?? []) {
      const childPath = entry.submapPath ? normalizePath(entry.submapPath) : "";
      if (childPath && normalizedFiles.has(childPath) && !family.has(childPath)) queue.push(childPath);
    }
    for (const [candidatePath, candidate] of normalizedFiles) {
      const parentPath = candidate.entries[0]?.parentMapPath;
      if (parentPath && normalizePath(parentPath) === path && !family.has(candidatePath)) queue.push(candidatePath);
    }
  }
  return family;
}

/**
 * MindMapSearchIndex 的主要实现类。负责封装相关状态、生命周期和对外操作，避免调用方直接操作内部数据结构。
 */
export class MindMapSearchIndex {
  private data: PersistedMindMapSearchIndex = { version: 2, generatedAt: new Date(0).toISOString(), files: {} };
  private ready = false;
  private building = false;
  private saveTimer: number | null = null;
  private readonly fileTimers = new Map<string, number>();
  private rebuildPromise: Promise<void> | null = null;

  /**
   * 创建 MindMapSearchIndex 实例，保存依赖和初始状态；实际 DOM 构建通常在 onOpen() 或后续渲染流程中完成。
   *
   * @param app Obsidian 应用实例，用于访问仓库、工作区和 UI 服务。
   * @param indexPath 该参数用于 constructor 流程中的输入或控制。
   * @param extension 该参数用于 constructor 流程中的输入或控制。
   */
  constructor(
    private readonly app: App,
    private readonly indexPath: string,
    private readonly extension = "mindmap"
  ) {}

  /**
   * 执行“initialize”相关的内部逻辑。该函数封装单一职责，供所属模块或类的上层流程复用。
   */
  async initialize(): Promise<void> {
    await this.load();
    // 先把控制权交回宿主，避免「读索引 → 立刻重建」在启动首帧里连成一整段同步工作。
    await yieldToMainThread();
    await this.rebuildChangedFiles();
  }

  /**
   * 执行“destroy”相关的内部逻辑。该函数封装单一职责，供所属模块或类的上层流程复用。
   */
  destroy(): void {
    if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
    for (const timer of this.fileTimers.values()) window.clearTimeout(timer);
    this.fileTimers.clear();
    void this.saveNow();
  }

  /**
   * 读取并返回status，并保持模型、界面和持久化状态的一致性。
   * @returns 当前操作生成、查找或规范化后的结果。
   */
  getStatus(): MindMapSearchIndexStatus {
    const files = Object.keys(this.data.files).length;
    const nodes = Object.values(this.data.files).reduce((sum, file) => sum + file.entries.length, 0);
    return { ready: this.ready, building: this.building, files, nodes, lastBuiltAt: this.data.generatedAt };
  }

  /**
   * 执行“all entries”相关的内部逻辑。该函数封装单一职责，供所属模块或类的上层流程复用。
   *
   * @param filePaths 该参数用于 all entries 流程中的输入或控制。
   * @returns 按当前规则构建的集合结果。
   */
  allEntries(filePaths?: ReadonlySet<string>): MindMapSearchEntry[] {
    const resolved = resolveHierarchicalEntries(this.data.files);
    if (!filePaths) return resolved;
    const normalizedPaths = new Set(Array.from(filePaths, (path) => normalizePath(path)));
    return resolved.filter((entry) => normalizedPaths.has(normalizePath(entry.filePath)));
  }

  /**
   * 读取并返回scoped status，并保持模型、界面和持久化状态的一致性。
   *
   * @param filePaths 该参数用于 get scoped status 流程中的输入或控制。
   * @returns 计算得到的数值结果。
   */
  getScopedStatus(filePaths: ReadonlySet<string>): { files: number; nodes: number } {
    const normalizedPaths = new Set(Array.from(filePaths, (path) => normalizePath(path)));
    let files = 0;
    let nodes = 0;
    for (const path of normalizedPaths) {
      const indexed = this.data.files[path];
      if (!indexed) continue;
      files += 1;
      nodes += indexed.entries.length;
    }
    return { files, nodes };
  }

  /**
   * 执行“search”相关的内部逻辑。该函数封装单一职责，供所属模块或类的上层流程复用。
   *
   * @param query 用户输入的搜索关键词。
   * @param limit 允许返回或保留的最大条目数。
   * @param filePaths 该参数用于 search 流程中的输入或控制。
   * @returns 按当前规则构建的集合结果。
   */
  search(query: string, limit = 100, filePaths?: ReadonlySet<string>, useRegex = false): MindMapSearchResult[] {
    return searchEntries(this.allEntries(filePaths), query, limit, useRegex);
  }

  /**
   * 从已完成版本校验的搜索索引中反查当前子导图的父级挂载节点。
   * 仅接受父节点 `submap.path` 实际解析到目标子文件的关系，避免把普通链接误判为父子导航。
   *
   * @param childPath 当前子导图的仓库路径。
   * @returns 可直接写入子文档运行态的父级导航；索引中不存在可靠关系时返回 null。
   */
  findParentNavigationForChild(childPath: string): MindMapNavigation | null {
    const normalizedChildPath = normalizePath(childPath);
    for (const [parentPath, indexed] of Object.entries(this.data.files)) {
      if (normalizePath(parentPath) === normalizedChildPath) continue;
      const mountEntry = indexed.entries.find((entry) => {
        if (!entry.submapPath) return false;
        return this.resolveSubmapFile(entry.submapPath, parentPath)?.path === normalizedChildPath;
      });
      if (!mountEntry) continue;
      return {
        parentPath,
        parentNodeId: mountEntry.nodeId,
        parentTitle: indexed.title || parentPath.split("/").at(-1)?.replace(/\.mindmap$/i, ""),
        parentNodeText: mountEntry.nodeText || undefined
      };
    }
    return null;
  }

  /**
   * 判断搜索索引中的文件快照是否仍与仓库文件一致。
   *
   * @param file 当前仓库文件。
   * @param indexed 已持久化或会话内缓存的索引快照。
   * @returns 修改时间和大小均匹配时返回 true。
   */
  private isIndexedFileFresh(file: TFile, indexed: IndexedMindMapFile | undefined): indexed is IndexedMindMapFile {
    return Boolean(indexed && indexed.mtime === file.stat.mtime && indexed.size === file.stat.size);
  }

  /**
   * 用已解析文档刷新单文件索引，并返回可直接用于族遍历的快照。
   *
   * @param file 当前仓库文件。
   * @param document 已解析或由当前编辑器提供的权威文档。
   * @returns 写入内存索引后的文件快照。
   */
  private indexFamilyDocument(file: TFile, document: MindMapDocument): IndexedMindMapFile {
    const indexed: IndexedMindMapFile = {
      mtime: file.stat.mtime,
      size: file.stat.size,
      title: document.title,
      navigation: document.navigation,
      entries: buildSearchEntries(document, file.path)
    };
    this.data.files[file.path] = indexed;
    return indexed;
  }

  /**
   * 获取导图族遍历所需的单文件索引。新鲜索引直接复用；只有缺失或过期时才读取并解析文件。
   * 同一次族刷新内的解析结果会写入 documents，避免父级爬升和后续向下遍历重复读取同一文件。
   *
   * @param file 当前仓库文件。
   * @param documents 本轮刷新已经解析的文档缓存。
   * @returns 可用于父子关系遍历的索引快照；读取失败时返回 null。
   */
  private async familyIndexedFile(
    file: TFile,
    documents: Map<string, MindMapDocument>
  ): Promise<IndexedMindMapFile | null> {
    const cachedDocument = documents.get(file.path);
    if (cachedDocument) return this.indexFamilyDocument(file, cachedDocument);

    const indexed = this.data.files[file.path];
    if (this.isIndexedFileFresh(file, indexed)) return indexed;

    try {
      const document = parseDocument(await this.app.vault.cachedRead(file), file.basename);
      documents.set(file.path, document);
      return this.indexFamilyDocument(file, document);
    } catch (error) {
      console.warn(`MindMap Studio could not read map family member ${file.path}`, error);
      return null;
    }
  }

  /**
   * Refresh a parent map and every recursively linked child map, then return the
   * exact set of files that belongs to that map family. Fresh search-index
   * snapshots are reused so opening family search does not re-read every parent
   * and child file when nothing changed on disk.
   *
   * @param rootPath The map where family search was opened.
   * @param currentDocument Optional in-memory document that must override the on-disk snapshot for the active map.
   * @returns Every map path reachable through parent/child relationships.
   */
  async refreshFamily(rootPath: string, currentDocument?: MindMapDocument): Promise<Set<string>> {
    const normalizedRoot = normalizePath(rootPath);
    const family = new Set<string>();
    const documents = new Map<string, MindMapDocument>();
    if (currentDocument) documents.set(normalizedRoot, currentDocument);

    // Climb through navigation metadata to the top parent. Most calls arrive
    // after initialize() refreshed the index, so this path is metadata-only.
    // A stale or missing snapshot falls back to one cachedRead and is then
    // reused by the downward traversal below.
    let familyRoot = normalizedRoot;
    const climbed = new Set<string>();
    while (!climbed.has(familyRoot)) {
      climbed.add(familyRoot);
      const climbFile = this.app.vault.getAbstractFileByPath(familyRoot);
      if (!(climbFile instanceof TFile) || climbFile.extension.toLocaleLowerCase() !== this.extension) break;
      const indexed = await this.familyIndexedFile(climbFile, documents);
      const parentPath = indexed?.navigation?.parentPath;
      if (!parentPath) break;
      const parent = this.resolveSubmapFile(parentPath, familyRoot);
      if (!parent) break;
      familyRoot = parent.path;
    }

    const queue: string[] = [familyRoot];
    while (queue.length) {
      const path = normalizePath(queue.shift() ?? "");
      if (!path || family.has(path)) continue;
      const file = this.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile) || file.extension.toLocaleLowerCase() !== this.extension) continue;

      const indexed = await this.familyIndexedFile(file, documents);
      if (!indexed) continue;
      family.add(path);

      for (const entry of indexed.entries) {
        const child = this.resolveSubmapFile(entry.submapPath, path);
        if (child && !family.has(child.path)) queue.push(child.path);
      }

      // Compatibility fallback: a child document also records its parent path.
      // This recovers older maps whose parent node lost the submap field.
      for (const [candidatePath, candidate] of Object.entries(this.data.files)) {
        const parentPath = candidate.navigation?.parentPath ?? candidate.entries[0]?.parentMapPath;
        const resolvedParent = this.resolveSubmapFile(parentPath, candidatePath);
        if (resolvedParent?.path === path && !family.has(candidatePath)) queue.push(candidatePath);
      }
    }

    // Merge relationships already present in the index. This covers older child
    // maps that only retain navigation.parentPath and no longer have a matching
    // submap field on the parent node.
    for (const indexedPath of collectIndexedFamilyPaths(this.data.files, normalizedRoot)) family.add(indexedPath);

    this.data.generatedAt = new Date().toISOString();
    this.ready = true;
    this.scheduleSave();
    return family;
  }

  /**
   * 执行“queue file”相关的内部逻辑。该函数封装单一职责，供所属模块或类的上层流程复用。
   *
   * @param file 目标 Obsidian 文件对象。
   * @param delay 该参数用于 queue file 流程中的输入或控制。
   */
  queueFile(file: TFile, delay = 500): void {
    if (file.extension.toLocaleLowerCase() !== this.extension) return;
    const previous = this.fileTimers.get(file.path);
    if (previous !== undefined) window.clearTimeout(previous);
    const timer = window.setTimeout(() => {
      this.fileTimers.delete(file.path);
      void this.indexFile(file).then(() => this.scheduleSave());
    }, delay);
    this.fileTimers.set(file.path, timer);
  }

  /**
   * 立即重建单个导图文件的搜索条目并持久化索引。批量替换等已知写入流程
   * 使用该入口，避免等待文件监听器的延迟队列而继续显示旧结果。
   *
   * @param file 刚刚完成持久化的思维导图文件。
   */
  async refreshFile(file: TFile): Promise<void> {
    if (file.extension.toLocaleLowerCase() !== this.extension) return;
    const previous = this.fileTimers.get(file.path);
    if (previous !== undefined) {
      window.clearTimeout(previous);
      this.fileTimers.delete(file.path);
    }
    await this.indexFile(file);
    this.data.generatedAt = new Date().toISOString();
    await this.saveNow();
  }

  /**
   * 删除file，并保持模型、界面和持久化状态的一致性。
   *
   * @param path 仓库内目标路径。
   */
  removeFile(path: string): void {
    const normalizedPath = normalizePath(path);
    if (!this.data.files[normalizedPath]) return;
    delete this.data.files[normalizedPath];
    this.data.generatedAt = new Date().toISOString();
    this.scheduleSave();
  }

  /**
   * 执行“rename file”相关的内部逻辑。该函数封装单一职责，供所属模块或类的上层流程复用。
   *
   * @param file 目标 Obsidian 文件对象。
   * @param oldPath 该参数用于 rename file 流程中的输入或控制。
   */
  renameFile(file: TFile, oldPath: string): void {
    this.removeFile(oldPath);
    this.queueFile(file, 50);
  }

  /**
   * 重建all，并保持模型、界面和持久化状态的一致性。
   */
  async rebuildAll(): Promise<void> {
    if (this.rebuildPromise) return this.rebuildPromise;
    this.rebuildPromise = this.performRebuild(true).finally(() => { this.rebuildPromise = null; });
    return this.rebuildPromise;
  }

  /**
   * 重建changed files，并保持模型、界面和持久化状态的一致性。
   */
  private async rebuildChangedFiles(): Promise<void> {
    if (this.rebuildPromise) return this.rebuildPromise;
    this.rebuildPromise = this.performRebuild(false).finally(() => { this.rebuildPromise = null; });
    return this.rebuildPromise;
  }

  /**
   * 执行全量或增量索引重建。它比较文件修改时间，仅解析变化的 .mindmap 文件，删除失效记录，随后重新解析跨文件层级并安排持久化。
   *
   * @param force 该参数用于 perform rebuild 流程中的输入或控制。
   * @remarks 这是关键流程函数；修改时应同步检查调用方、数据兼容、撤销保存链路以及对应自动测试。
   */
  private async performRebuild(force: boolean): Promise<void> {
    this.building = true;
    try {
      const files = this.app.vault.getFiles().filter((file) => file.extension.toLocaleLowerCase() === this.extension);
      const currentPaths = new Set(files.map((file) => file.path));
      for (const path of Object.keys(this.data.files)) {
        if (!currentPaths.has(path)) delete this.data.files[path];
      }
      // 串行逐文件解析：`parseDocument` 是同步 CPU（大导图可达数百毫秒），
      // 并发 Promise.all 会让多个大文件的解析在相邻微任务里连成一整段阻塞启动。
      // 每处理完一个文件就让出一次宏任务，索引状态与最终结果不变。
      let indexedCount = 0;
      for (const file of files) {
        const indexed = this.data.files[file.path];
        if (!force && indexed && indexed.mtime === file.stat.mtime && indexed.size === file.stat.size) continue;
        await this.indexFile(file);
        indexedCount += 1;
        await yieldToMainThread();
      }
      this.data.generatedAt = new Date().toISOString();
      this.ready = true;
      await this.saveNow();
    } finally {
      this.building = false;
    }
  }

  /**
   * 读取并解析单个 .mindmap 文件，生成节点级搜索条目和子导图引用。读取或解析失败时移除该文件的旧索引，防止返回过期结果。
   *
   * @param file 目标 Obsidian 文件对象。
   * @remarks 这是关键流程函数；修改时应同步检查调用方、数据兼容、撤销保存链路以及对应自动测试。
   */
  private async indexFile(file: TFile): Promise<void> {
    try {
      const source = await this.app.vault.cachedRead(file);
      const document = parseDocument(source, file.basename);
      this.data.files[file.path] = {
        mtime: file.stat.mtime,
        size: file.stat.size,
        title: document.title,
        navigation: document.navigation,
        entries: buildSearchEntries(document, file.path)
      };
      this.data.generatedAt = new Date().toISOString();
      this.ready = true;
    } catch (error) {
      console.warn(`MindMap Studio could not index ${file.path}`, error);
      delete this.data.files[file.path];
    }
  }


  /**
   * 解析并确定submap file，并保持模型、界面和持久化状态的一致性。
   *
   * @param rawPath 该参数用于 resolve submap file 流程中的输入或控制。
   * @param sourcePath 该参数用于 resolve submap file 流程中的输入或控制。
   * @returns 当前操作生成、查找或规范化后的结果。
   */
  private resolveSubmapFile(rawPath: string | undefined, sourcePath: string): TFile | null {
    const raw = rawPath?.trim();
    if (!raw) return null;
    const unwrapped = raw.replace(/^!?\[\[|\]\]$/g, "").split("|")[0]?.split("#")[0]?.trim() ?? raw;
    const normalizedPath = normalizePath(unwrapped);
    const direct = this.app.vault.getAbstractFileByPath(normalizedPath);
    if (direct instanceof TFile && direct.extension.toLocaleLowerCase() === this.extension) return direct;
    const resolved = this.app.metadataCache.getFirstLinkpathDest(unwrapped, sourcePath);
    return resolved instanceof TFile && resolved.extension.toLocaleLowerCase() === this.extension ? resolved : null;
  }

  /**
   * 加载相关数据，并保持模型、界面和持久化状态的一致性。
   */
  private async load(): Promise<void> {
    try {
      if (!(await this.app.vault.adapter.exists(this.indexPath))) {
        this.ready = true;
        return;
      }
      const parsed = JSON.parse(await this.app.vault.adapter.read(this.indexPath)) as Partial<PersistedMindMapSearchIndex>;
      if (parsed.version === 2 && parsed.files && typeof parsed.files === "object") {
        this.data = {
          version: 2,
          generatedAt: typeof parsed.generatedAt === "string" ? parsed.generatedAt : new Date(0).toISOString(),
          files: parsed.files as Record<string, IndexedMindMapFile>
        };
      } else {
        // The previous flat index did not persist navigation metadata. Rebuild it.
        this.data = { version: 2, generatedAt: new Date(0).toISOString(), files: {} };
      }
      this.ready = true;
    } catch (error) {
      console.warn("MindMap Studio could not load the global search index", error);
      this.data = { version: 2, generatedAt: new Date(0).toISOString(), files: {} };
      this.ready = true;
    }
  }

  /**
   * 安排延迟执行save，并保持模型、界面和持久化状态的一致性。
   */
  private scheduleSave(): void {
    if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      void this.saveNow();
    }, 800);
  }

  /**
   * 保存now，并保持模型、界面和持久化状态的一致性。
   */
  private async saveNow(): Promise<void> {
    try {
      await this.app.vault.adapter.write(this.indexPath, JSON.stringify(this.data));
    } catch (error) {
      console.warn("MindMap Studio could not save the global search index", error);
    }
  }
}

/**
 * 执行“append highlighted text”相关的内部逻辑。该函数封装单一职责，供所属模块或类的上层流程复用。
 *
 * @param container 接收渲染内容的 DOM 容器。
 * @param text 要显示、搜索、解析或写入的文本。
 * @param query 用户输入的搜索关键词。
 */
function appendHighlightedText(container: HTMLElement, text: string, query: string, useRegex = false): void {
  const phrase = query.trim();
  if (!phrase) {
    container.setText(text);
    return;
  }
  if (useRegex) {
    let regex: RegExp;
    try { regex = new RegExp(phrase, "gi"); } catch { container.setText(text); return; }
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    let hasMatch = false;
    while ((match = regex.exec(text)) !== null) {
      hasMatch = true;
      if (match.index > lastIndex) container.appendText(text.slice(lastIndex, match.index));
      container.createEl("mark", { text: match[0] });
      lastIndex = regex.lastIndex;
    }
    if (hasMatch) {
      if (lastIndex < text.length) {
        container.appendText(text.slice(lastIndex));
      }
      return;
    }
    container.setText(text);
    return;
  }
  const lowerText = text.toLocaleLowerCase();
  const lowerPhrase = phrase.toLocaleLowerCase();
  const index = lowerText.indexOf(lowerPhrase);
  if (index < 0) {
    container.setText(text);
    return;
  }
  if (index > 0) container.appendText(text.slice(0, index));
  container.createEl("mark", { text: text.slice(index, index + phrase.length) });
  if (index + phrase.length < text.length) container.appendText(text.slice(index + phrase.length));
}

/**
 * 一次搜索弹窗的可恢复输入状态。
 *
 * 由宿主保存在内存中，用于「关掉再打开时延续上次搜索」；不写入插件设置，
 * 因此 Obsidian 重启后自然清空，避免把临时搜索词沉淀成持久配置。
 */
export interface MindMapSearchRecallState {
  query: string;
  useRegex: boolean;
  replacement: string;
}

/**
 * GlobalMindMapSearchModal 的主要实现类。负责封装相关状态、生命周期和对外操作，避免调用方直接操作内部数据结构。
 */
export class GlobalMindMapSearchModal extends Modal {
  private inputEl!: HTMLInputElement;
  private resultsEl!: HTMLDivElement;
  private summaryEl!: HTMLDivElement;
  private replaceRowEl!: HTMLDivElement;
  private replaceInputEl!: HTMLInputElement;
  private activeIndex = -1;
  private renderedResults: MindMapSearchResult[] = [];
  private useRegex = false;
  private openingResult = false;

  /**
   * 创建 GlobalMindMapSearchModal 实例，保存依赖和初始状态；实际 DOM 构建通常在 onOpen() 或后续渲染流程中完成。
   *
   * @param app Obsidian 应用实例，用于访问仓库、工作区和 UI 服务。
   * @param index 当前元素在同级或列表中的零基索引。
   * @param maxResults 该参数用于 constructor 流程中的输入或控制。
   * @param onOpenResult 该参数用于 constructor 流程中的输入或控制。
   * @param onRebuild 该参数用于 constructor 流程中的输入或控制。
   * @param onReplaceAll 可选的批量替换回调。
   * @param onDebug 可选的搜索 Modal 生命周期调试事件回调。
   * @param scopePaths 该参数用于 constructor 流程中的输入或控制。
   * @param scopeTitle 该参数用于 constructor 流程中的输入或控制。
   * @param scopeDescription 该参数用于 constructor 流程中的输入或控制。
   * @param recall 上一次关闭时保存的搜索输入；为空时打开即空白搜索。
   * @param onRecallChange 输入变化回调，宿主用它把状态留在内存里供下次打开恢复。
   */
  constructor(
    app: App,
    private readonly index: MindMapSearchIndex,
    private readonly maxResults: number,
    private readonly onOpenResult: (result: MindMapSearchResult) => void | Promise<void>,
    private readonly onRebuild: () => Promise<void>,
    private readonly onReplaceAll?: (results: MindMapSearchResult[], query: string, replacement: string, useRegex: boolean) => Promise<number>,
    private readonly onDebug?: (event: string, details?: unknown) => void,
    private readonly scopePaths?: ReadonlySet<string>,
    private readonly scopeTitle = "全局搜索思维导图",
    private readonly scopeDescription = "所有导图中的节点文字",
    private readonly recall?: MindMapSearchRecallState | null,
    private readonly onRecallChange?: (state: MindMapSearchRecallState) => void
  ) {
    super(app);
  }

  /** 返回当前搜索 Modal 是否仍挂载在文档中。 */
  isMounted(): boolean {
    return this.modalEl.isConnected || this.containerEl.isConnected;
  }

  /**
   * 在弹窗或视图打开时创建界面、绑定事件并把当前数据填入控件。
   */
  onOpen(): void {
    this.modalEl.addClass("mms-global-search-modal");
    this.titleEl.setText(this.scopeTitle);

    // Search bar
    const searchRow = this.contentEl.createDiv({ cls: "mms-global-search-row" });
    const icon = searchRow.createSpan({ cls: "mms-global-search-icon" });
    setIcon(icon, "search");
    this.inputEl = searchRow.createEl("input", {
      type: "search",
      cls: "mms-global-search-input",
      attr: { placeholder: `搜索${this.scopeDescription}…`, autocomplete: "off", spellcheck: "false" }
    });
    // 会话内延续上次搜索：只恢复输入控件状态，结果仍按当前索引实时查询。
    this.useRegex = this.recall?.useRegex === true;
    this.inputEl.value = this.recall?.query ?? "";
    const regexBtn = searchRow.createEl("button", {
      cls: "mms-global-search-regex",
      attr: { type: "button", title: "正则搜索" }
    });
    regexBtn.setText(".*");
    regexBtn.toggleClass("is-active", this.useRegex);

    // Replace bar (always visible)
    this.replaceRowEl = this.contentEl.createDiv({ cls: "mms-global-search-replace-row" });
    const replaceAllBtn = this.replaceRowEl.createEl("button", {
      cls: "mms-global-search-replace-all",
      attr: { type: "button", title: "全部替换" }
    });
    setIcon(replaceAllBtn, "check-check");
    this.replaceInputEl = this.replaceRowEl.createEl("input", {
      type: "text",
      cls: "mms-global-search-replace-input",
      attr: { placeholder: "替换为…", autocomplete: "off" }
    });
    this.replaceInputEl.value = this.recall?.replacement ?? "";
    this.replaceInputEl.addEventListener("input", () => this.publishRecallState());
    const rebuild = this.replaceRowEl.createEl("button", { cls: "mms-global-search-rebuild", attr: { type: "button", title: "重建索引" } });
    setIcon(rebuild, "refresh-cw");

    this.summaryEl = this.contentEl.createDiv({ cls: "mms-global-search-summary" });
    this.resultsEl = this.contentEl.createDiv({ cls: "mms-global-search-results" });

    const render = (): void => {
      this.renderResults(this.inputEl.value);
      this.publishRecallState();
    };
    this.inputEl.addEventListener("input", render);
    this.inputEl.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        this.moveActive(1);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        this.moveActive(-1);
      } else if (event.key === "Enter") {
        event.preventDefault();
        const result = this.renderedResults[this.activeIndex >= 0 ? this.activeIndex : 0];
        if (result) void this.openResult(result);
      }
    });
    regexBtn.addEventListener("click", () => {
      this.useRegex = !this.useRegex;
      regexBtn.toggleClass("is-active", this.useRegex);
      render();
      this.publishRecallState();
    });

    replaceAllBtn.addEventListener("click", async () => {
      const query = this.inputEl.value.trim();
      if (!query || !this.renderedResults.length) return;
      if (!this.onReplaceAll) { new Notice("当前模式不支持替换操作。"); return; }
      replaceAllBtn.disabled = true;
      replaceAllBtn.setText("替换中…");
      try {
        // The visible list is intentionally capped by globalSearchMaxResults.
        // “全部替换” must query the entire active scope instead of silently
        // replacing only the currently rendered first page.
        const allResults = this.index.search(query, Number.MAX_SAFE_INTEGER, this.scopePaths, this.useRegex);
        const count = await this.onReplaceAll(allResults, query, this.replaceInputEl.value, this.useRegex);
        if (!count) {
          new Notice("节点文字中未找到可替换的匹配");
          return;
        }
        new Notice(`已替换 ${count} 个节点，正在更新搜索索引…`);
        this.renderedResults = [];
        this.summaryEl.setText(`已替换全部 ${count} 个匹配节点。`);
        this.resultsEl.empty();
        this.resultsEl.createDiv({ cls: "mms-global-search-empty", text: "全部匹配已替换，请输入关键词重新搜索。" });
      } finally {
        replaceAllBtn.disabled = false;
        replaceAllBtn.setText("");
        setIcon(replaceAllBtn, "check-check");
      }
    });
    rebuild.addEventListener("click", async () => {
      rebuild.disabled = true;
      this.summaryEl.setText("正在重建索引…");
      try {
        await this.onRebuild();
        new Notice("思维导图搜索索引已重建");
        render();
      } finally {
        rebuild.disabled = false;
      }
    });

    this.renderResults(this.inputEl.value);
    window.setTimeout(() => {
      this.inputEl.focus();
      // 恢复上次关键词时全选，直接输入即可替换，不必先手动清空。
      if (this.inputEl.value) this.inputEl.select();
    }, 20);
  }

  /** 把当前输入状态交给宿主保存，供下次打开该搜索范围时恢复。 */
  private publishRecallState(): void {
    if (!this.onRecallChange || !this.inputEl || !this.replaceInputEl) return;
    this.onRecallChange({
      query: this.inputEl.value,
      useRegex: this.useRegex,
      replacement: this.replaceInputEl.value
    });
  }

  /**
   * 在弹窗或视图关闭时释放临时 DOM、计时器和事件状态。
   */
  onClose(): void {
    this.onDebug?.("modal-on-close", {
      openingResult: this.openingResult,
      modalConnected: this.modalEl.isConnected,
      containerConnected: this.containerEl.isConnected
    });
    // 关闭前再取一次，覆盖「输入后未触发 input 事件就关闭」以及结果跳转等路径。
    this.publishRecallState();
    this.contentEl.empty();
  }

  /**
   * 渲染results，并保持模型、界面和持久化状态的一致性。
   *
   * @param query 用户输入的搜索关键词。
   */
  private renderResults(query: string): void {
    this.resultsEl.empty();
    this.activeIndex = -1;
    const status = this.index.getStatus();
    const scopedStatus = this.scopePaths ? this.index.getScopedStatus(this.scopePaths) : { files: status.files, nodes: status.nodes };
    const trimmed = query.trim();
    if (!trimmed) {
      this.renderedResults = [];
            this.summaryEl.setText(status.building && !this.scopePaths
        ? `正在建立索引，已收录 ${scopedStatus.files} 个导图、${scopedStatus.nodes} 个节点…`
        : `搜索范围包含 ${scopedStatus.files} 个导图、${scopedStatus.nodes} 个节点。输入关键词开始搜索。`);
      const hint = this.resultsEl.createDiv({ cls: "mms-global-search-empty" });
      hint.createDiv({ text: "搜索范围" });
      hint.createEl("p", { text: "搜索范围仅包含节点文字；子导图路径、备注、标签、链接、表格、代码和图片不会参与匹配。" });
      return;
    }

    this.renderedResults = this.index.search(trimmed, this.maxResults, this.scopePaths, this.useRegex)
      this.summaryEl.setText(`找到 ${this.renderedResults.length}${this.renderedResults.length >= this.maxResults ? "+" : ""} 个结果 · 范围 ${scopedStatus.files} 个导图 / ${scopedStatus.nodes} 个节点`);
    if (!this.renderedResults.length) {
      this.resultsEl.createDiv({ cls: "mms-global-search-empty", text: status.building ? "索引仍在建立，请稍后重试。" : "没有匹配结果。" });
      return;
    }
    this.renderResultItems(trimmed);
  }


  /**
   * 从当前 renderedResults 列表重新渲染结果，不重新查询索引。
   */
  private renderResultList(): void {
    this.resultsEl.empty();
    this.activeIndex = -1;
    const query = this.inputEl.value.trim();
    this.summaryEl.setText(`找到 ${this.renderedResults.length} 个结果`);
    if (!this.renderedResults.length) {
      this.resultsEl.createDiv({ cls: "mms-global-search-empty", text: "已替换所有匹配节点。" });
      return;
    }
    this.renderResultItems(query);
  }

  /**
   * 渲染结果列表项。
   */
  private renderResultItems(query: string): void {
    this.renderedResults.forEach((result, index) => {
      // A result contains its own replace button, so the outer interactive
      // surface must not itself be a button. Nested buttons are invalid HTML
      // and cause browsers to split result rows into overlapping elements.
      const item = this.resultsEl.createDiv({
        cls: "mms-global-search-result",
        attr: { role: "button", tabindex: "0" }
      });
      const header = item.createDiv({ cls: "mms-global-search-result-header" });
      const title = header.createDiv({ cls: "mms-global-search-result-title" });
      appendHighlightedText(title, result.nodeText, query, this.useRegex);
      const location = item.createDiv({ cls: "mms-global-search-result-file" });
      location.createSpan({ cls: "mms-global-search-result-file-title", text: result.fileTitle });
      location.createSpan({ cls: "mms-global-search-result-path", text: result.filePath });
      const actions = item.createDiv({ cls: "mms-global-search-result-actions" });
      const replaceOneBtn = actions.createEl("button", {
        cls: "mms-global-search-replace-one",
        attr: { type: "button", title: "替换此节点" }
      });
      setIcon(replaceOneBtn, "rotate-ccw");
      replaceOneBtn.createSpan({ text: "替换此节点" });
      replaceOneBtn.addEventListener("click", async (event) => {
        event.stopPropagation();
        const replacement = this.replaceInputEl.value;

        if (!this.onReplaceAll) { new Notice("当前模式不支持替换操作。"); return; }
        replaceOneBtn.disabled = true;
        try {
          const count = await this.onReplaceAll([result], this.inputEl.value, replacement, this.useRegex);
          if (count > 0) {
            new Notice("已替换此节点");
            const idx = this.renderedResults.indexOf(result);
            if (idx >= 0) {
              this.renderedResults.splice(idx, 1);
              this.renderResultList();
            }
          } else {
            new Notice("节点文字中未找到匹配，未作替换");
          }
        } finally {
          replaceOneBtn.disabled = false;
        }
      });
      item.addEventListener("mouseenter", () => this.setActive(index));
      item.addEventListener("click", () => void this.openResult(result));
      item.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        void this.openResult(result);
      });
    });
    this.setActive(0);
  }

  /**
   * 执行“move active”相关的内部逻辑。该函数封装单一职责，供所属模块或类的上层流程复用。
   *
   * @param delta 该参数用于 move active 流程中的输入或控制。
   */
  private moveActive(delta: number): void {
    if (!this.renderedResults.length) return;
    const next = this.activeIndex < 0 ? 0 : (this.activeIndex + delta + this.renderedResults.length) % this.renderedResults.length;
    this.setActive(next);
  }

  /**
   * 更新并应用active，并保持模型、界面和持久化状态的一致性。
   *
   * @param index 当前元素在同级或列表中的零基索引。
   */
  private setActive(index: number): void {
    this.activeIndex = index;
    const buttons = Array.from(this.resultsEl.querySelectorAll<HTMLButtonElement>(".mms-global-search-result"));
    buttons.forEach((button, buttonIndex) => button.toggleClass("is-active", buttonIndex === index));
    buttons[index]?.scrollIntoView({ block: "nearest" });
  }

  /**
   * 请求 Obsidian 通过公开 Modal.close() 关闭当前搜索层。
   *
   * 1.45.13 的真实日志证明，程序化 `modal-bg.click()` 只产生 click 事件，
   * 不等价于用户真实的 pointerdown/click 关闭手势，因此宿主 Modal 仍留在页面上。
   * 这里不再模拟背景事件，也不修改/删除任何宿主 Modal DOM；只关闭 selection 恢复并
   * 调用一次公开 close()，让 Obsidian 自己完成焦点 Scope、history 与关闭动画。
   */
  private dismissResultPanel(): void {
    this.shouldRestoreSelection = false;
    this.onDebug?.("result-close-request", {
      modalConnected: this.modalEl.isConnected,
      containerConnected: this.containerEl.isConnected,
      activeTag: this.modalEl.ownerDocument.activeElement?.tagName.toLocaleLowerCase() ?? null
    });
    this.close();
    this.onDebug?.("result-close-return", {
      modalConnected: this.modalEl.isConnected,
      containerConnected: this.containerEl.isConnected
    });
  }

  /**
   * 给 Obsidian 的 close/history/focus bookkeeping 两个绘制帧，再开始文件和节点导航。
   *
   * 该等待不依赖 onClose()，因此即使宿主把 onClose 延迟到关闭动画结束，也不会像
   * 1.45.12 那样永久阻塞导航。
   */
  private waitForResultNavigationTurn(): Promise<void> {
    const ownerWindow = this.modalEl.ownerDocument.defaultView;
    if (!ownerWindow) return Promise.resolve();
    return new Promise((resolve) => {
      ownerWindow.requestAnimationFrame(() => ownerWindow.requestAnimationFrame(() => resolve()));
    });
  }

  /** 请求宿主关闭搜索层后，在不等待 onClose() 的情况下打开目标结果。 */
  private async openResult(result: MindMapSearchResult): Promise<void> {
    if (this.openingResult) return;
    this.openingResult = true;
    this.dismissResultPanel();
    await this.waitForResultNavigationTurn();
    this.onDebug?.("result-navigation-start", { filePath: result.filePath, nodeId: result.nodeId });
    await this.onOpenResult(result);
  }

}
