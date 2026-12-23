/**
 * @file view.ts
 * @description Obsidian TextFileView 适配层。
 *
 * 连接磁盘文件与编辑器，负责加载保存、外部刷新、全局模式、文章上下文、链接、图片资源和导出。
 */

import { MarkdownRenderer, Notice, TextFileView, TFile, normalizePath, type WorkspaceLeaf } from "obsidian";
import type MindMapStudioPlugin from "./main";
import { MindMapEditor } from "./editor/editor";
import { nodePlainText, parseDocument, serializeDocument, type DisplayMode, type MindMapDocument, type MindMapImageUploadPatch } from "./core/model";
import { settingsToAppearance } from "./settings";
import { refreshArticleTocEntriesFromReadingSections, resolveArticleTocMaxDepth, type ArticlePageNavigation, type ArticleTocEntry } from "./article/modes";
import { readingSectionsToDocx, readingSectionsToHtml, readingSectionsToMarkdown } from "./import/import-export";
import { AiAskModal } from "./ai/modal";
import { enabledAiProfiles } from "./ai/config";
import { buildAiMarkdownPayload } from "./ai/markdown";
import { isAiRequestCancelled, throwIfSignalAborted } from "./ai/protocol";
import { resolveExportBaseName, saveDesktopExportFile, saveDesktopPdfFile } from "./utils/desktop-export";
import {
  collectRecognizableImages,
  type ImageRecognitionBatchResult,
  type ImageRecognitionItemResult,
  type RecognizableImage
} from "./vision/recognition";
import { countCodeLines, renderCodeBlock } from "./render/code-block";

export const VIEW_TYPE_MINDMAP_STUDIO = "mindmap-studio-view";

/**
 * 导出写入目标：在长异步导出开始前冻结的当前文件与标题。
 *
 * 文章族导出要多秒并持续让出主线程（文章节点信息按 2000 项、Word 打包按 256 KiB 分批），
 * 期间用户可以切换文件甚至关闭视图。写入阶段若重新读取视图当前状态，产物会被写到另一个
 * 导图旁边并使用错误文件名；因此导出入口捕获一次后传入，写入阶段不再回读视图状态。
 */
interface ExportWriteTarget {
  file: TFile | null;
  title: string | undefined;
}

/** 仓库级「清理所有空白节点」在单个导图视图上的结果。 */
export interface EmptyNodeCleanupResult {
  /** 本次实际删除的空白节点数量。 */
  removed: number;
  /** 视图处于只读锁定时为 true，表示该导图已被跳过。 */
  skipped: boolean;
}

/**
 * MindMapStudioView 的主要实现类。负责封装相关状态、生命周期和对外操作，避免调用方直接操作内部数据结构。
 */
export class MindMapStudioView extends TextFileView {
  private readonly plugin: MindMapStudioPlugin;
  private editor: MindMapEditor | null = null;
  private document: MindMapDocument | null = null;
  private savedTimer: number | null = null;
  private pendingFocusNodeId: string | null = null;
  private pendingFocusShouldPersist = true;
  /**
   * 本次打开的物理文件应忽略已保存的阅读位置（文章分页器翻页时设置）。
   *
   * 只在这次打开的生命周期内有效：下一次 `setViewData` 调用（任何导航或重载）即被重置，
   * 因此不会永久禁用该文件的进度恢复。
   */
  private suppressReadingRestorePath: string | null = null;
  private articleContextReady = false;
  /** True only when the current article context was restored synchronously from cache. */
  private articleContextCacheHit = false;
  private articleBaseDepth = 0;
  private articleTocEntries: ArticleTocEntry[] = [];
  private showArticleToc = false;
  private articleNavigation: ArticlePageNavigation | undefined;
  private readingSections: import("./article/modes").ReadingSection[] = [];
  private articleContextToken = 0;
  private articleContextTimer: number | null = null;
  private articleContentContextTimer: number | null = null;
  private preferCurrentFileOnNextContextRefresh = false;
  private preferredCurrentNodeIdOnNextContextRefresh: string | null = null;
  /** Root title last loaded or saved; unrelated edits must not rename an already mismatched file. */
  private persistedRootTitle = "";
  /** Monotonic content-edit generation. Pure reading/navigation state must never dirty the vault file. */
  private documentChangeRevision = 0;
  private savedDocumentChangeRevision = 0;

  /**
   * 创建 MindMapStudioView 实例，保存依赖和初始状态；实际 DOM 构建通常在 onOpen() 或后续渲染流程中完成。
   *
   * @param leaf 该参数用于 constructor 流程中的输入或控制。
   * @param plugin MindMap Studio 插件实例，用于调用跨文件服务和读取设置。
   */
  constructor(leaf: WorkspaceLeaf, plugin: MindMapStudioPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  /**
   * 读取并返回view type，并保持模型、界面和持久化状态的一致性。
   * @returns 计算、解析或序列化后的字符串结果。
   */
  getViewType(): string {
    return VIEW_TYPE_MINDMAP_STUDIO;
  }

  /** Forward a window-captured article shortcut without exposing editor internals. */
  handleArticleStructureShortcut(event: KeyboardEvent, modifierHeld = false): boolean {
    return this.editor?.handleArticleStructureShortcut(event, modifierHeld) ?? false;
  }

  /** Whether the active editor can accept an article structure command. */
  canRunArticleStructureShortcut(): boolean {
    return this.editor?.canRunArticleStructureShortcut() ?? false;
  }

  /** Obsidian command entry, used if its hotkey dispatcher wins the shortcut. */
  createArticleNodeFromShortcut(kind: "sibling" | "child"): boolean {
    return this.editor?.createArticleNodeFromShortcut(kind) ?? false;
  }

  /**
   * 读取并返回display text，并保持模型、界面和持久化状态的一致性。
   * @returns 计算、解析或序列化后的字符串结果。
   */
  getDisplayText(): string {
    return this.file?.basename ?? "思维导图";
  }

  /**
   * 读取并返回icon，并保持模型、界面和持久化状态的一致性。
   * @returns 计算、解析或序列化后的字符串结果。
   */
  getIcon(): string {
    return "brain-circuit";
  }

  /**
   * 返回当前编辑器文档的序列化文本，供 Obsidian 自动保存。保存使用模型层统一序列化，确保字段规范和版本号正确。
   * @returns 计算、解析或序列化后的字符串结果。
   * @remarks 这是关键流程函数；修改时应同步检查调用方、数据兼容、撤销保存链路以及对应自动测试。
   */
  getViewData(): string {
    const document = this.currentDocumentSnapshot(true);
    if (!document) return serializeDocument(this.plugin.createConfiguredDocument("思维导图"));
    const persistedDocument = !document.navigation?.parentPath
      ? { ...document, view: { ...(document.view ?? {}), articleLandingMode: "toc" as const } }
      : document;
    return serializeDocument(persistedDocument);
  }

  /**
   * 将后台上传结果合并到当前编辑器文档并立即保存，避免用上传开始时的旧快照刷新整棵节点树。
   *
   * @param patches 已完成网络上传的图片字段补丁。
   * @returns 实际更新的图片块数量。
   */
  async applyImageUploadPatches(patches: readonly MindMapImageUploadPatch[]): Promise<number> {
    if (!this.editor) return 0;
    const updated = this.editor.applyImageUploadPatches(patches);
    if (!updated) return 0;
    await this.save();
    return updated;
  }

  /**
   * 清理当前导图中所有完全空白的节点并立即保存，供仓库级维护操作调用。
   *
   * 只读锁定时不修改文档并返回 `skipped`，由调用方汇总提示；清理会走编辑器的统一撤销与
   * 保存链路，因此用户仍可撤销。
   *
   * @returns 本次删除的空白节点数量，以及是否因只读被跳过。
   */
  async cleanEmptyNodes(): Promise<EmptyNodeCleanupResult> {
    if (!this.editor) return { removed: 0, skipped: false };
    if (this.editor.isReadOnly) return { removed: 0, skipped: true };
    const removed = this.editor.cleanEmptyNodes();
    if (removed) await this.save();
    return { removed, skipped: false };
  }

  /**
   * 打开导图时按同名不同扩展名重新识别已失效的本地图片引用，并把新路径写回文档。
   *
   * 显示层已经通过同名兜底渲染出正确图片，这里只负责把引用持久化，因此不触发重绘。
   *
   * @returns 实际改写的图片块数量。
   */
  private async relinkMissingImageFiles(): Promise<void> {
    if (!this.editor) return;
    const relinked = this.editor.relinkMissingImageFiles((path) => this.plugin.findImageRelinkTarget(path));
    if (!relinked) return;
    await this.save();
    new Notice(`已按同名文件重新识别 ${relinked} 张图片`);
  }

  /**
   * 接收 Obsidian 读取的文件文本，解析成领域文档并交给编辑器。重新加载时会保留全局显示模式，并异步刷新文章父子上下文。
   *
   * @param data 该参数用于 set view data 流程中的输入或控制。
   * @param clear 该参数用于 set view data 流程中的输入或控制。
   * @remarks 这是关键流程函数；修改时应同步检查调用方、数据兼容、撤销保存链路以及对应自动测试。
   */
  setViewData(data: string, clear: boolean): void {
    const title = this.file?.basename ?? "思维导图";
    this.plugin.logDebug("view", "set-view-data-start", { filePath: this.file?.path, clear, hasEditor: Boolean(this.editor), dataBytes: new TextEncoder().encode(data).byteLength });
    const cachedDocument = this.file ? this.plugin.getCachedMindMapDocument(this.file) : null;
    this.document = cachedDocument ?? parseDocument(data, title);
    // 翻页进入时一次性忽略已保存的阅读位置；必须在创建编辑器读取选项之前消费该标记。
    this.suppressReadingRestorePath = this.file && this.plugin.consumePendingReadingReset(this.file.path)
      ? this.file.path
      : null;
    this.documentChangeRevision = 0;
    this.savedDocumentChangeRevision = 0;
    if (this.file && !cachedDocument) this.plugin.rememberMindMapDocument(this.file, this.document);
    this.persistedRootTitle = nodePlainText(this.document.root).trim();
    const queuedDirectory = this.file ? this.plugin.consumePendingMindMapDirectory(this.file.path) : null;
    const queuedFocusNodeId = queuedDirectory ? null : (this.file ? this.plugin.consumePendingMindMapFocus(this.file.path) : null);
    if (queuedDirectory || (!queuedFocusNodeId && !this.document.navigation?.parentPath)) {
      this.document.view = { ...(this.document.view ?? {}), articleLandingMode: "toc" };
    }
    this.plugin.logDebug("view", "set-view-data-parsed", {
      filePath: this.file?.path,
      rootNodeId: this.document.root.id,
      queuedFocusNodeId,
      queuedDirectoryFocusNodeId: queuedDirectory?.focusNodeId
    });
    if (queuedFocusNodeId) {
      this.pendingFocusNodeId = queuedFocusNodeId;
      this.pendingFocusShouldPersist = false;
      this.preferCurrentFileOnNextContextRefresh = true;
      this.preferredCurrentNodeIdOnNextContextRefresh = queuedFocusNodeId;
    }
    if (this.file) void this.plugin.resumePendingAutoUploads(this.file, this.document);
    if (this.file && !this.document.navigation?.parentPath) {
      void this.recoverMissingSubmapNavigation(this.file, this.document);
    }
    const cachedArticleContext = this.file ? this.plugin.getCachedArticleContext(this.file, this.document) : null;
    if (cachedArticleContext) {
      this.articleBaseDepth = cachedArticleContext.baseDepth;
      this.articleTocEntries = cachedArticleContext.tocEntries;
      this.showArticleToc = cachedArticleContext.showToc;
      this.articleNavigation = cachedArticleContext.navigation;
      this.readingSections = cachedArticleContext.readingSections;
      this.articleContextReady = true;
      this.articleContextCacheHit = true;
      this.plugin.logDebug("article-context", "cache-hit", {
        filePath: this.file?.path,
        tocEntries: cachedArticleContext.tocEntries.length,
        readingSections: cachedArticleContext.readingSections.length
      });
    } else {
      this.articleContextReady = false;
      this.articleContextCacheHit = false;
      this.articleBaseDepth = 0;
      this.articleTocEntries = [];
      this.showArticleToc = false;
      this.articleNavigation = undefined;
      this.readingSections = [];
      this.plugin.logDebug("article-context", "cache-miss", { filePath: this.file?.path });
    }
    this.applyViewClasses();

    if (!this.editor || clear) {
      this.editor?.destroy();
      this.contentEl.empty();
      this.editor = new MindMapEditor(this.app, this.contentEl, this.document, {
        onChange: (document, options) => {
          this.document = document;
          this.documentChangeRevision += 1;
          this.articleContextCacheHit = false;
          this.syncCurrentReadingSection(document);
          if (this.file) this.plugin.invalidateMindMapCaches(this.file.path);
          this.requestSave();
          this.scheduleSavedIndicator();
          const impact = options?.articleContextImpact ?? "structure";
          if (impact === "structure") this.scheduleArticleContextRefresh(320);
          else if (impact === "content") this.scheduleArticleContentContextRefresh(140);
        },
        onOpenLink: async (link) => this.openLink(link),
        onExportSvg: async (svg) => this.exportTextFile("svg", svg),
        onExportMarkdown: async (markdown) => this.exportTextFile("md", markdown),
        onExportJson: async (json) => this.exportTextFile("json", json),
        getLastImportFolder: () => this.plugin.settings.lastImportFolder,
        onRememberImportFolder: async (folder) => {
          this.plugin.settings.lastImportFolder = folder;
          await this.plugin.saveSettings();
        },
        onImportMarkdownImages: async (document, sourceDirectory) => this.plugin.importDesktopMarkdownImages(document, sourceDirectory, this.file),
        onExportDocument: async (format) => this.exportArticleFamily(format),
        resolveImage: (source) => this.resolveImage(source),
        onSavePastedImage: async (blob, suggestedName) => this.plugin.savePastedImage(blob, suggestedName, this.file),
        onSaveAttachmentFile: async (file) => this.plugin.saveAttachmentFile(file, this.file),
        onScheduleFileAssetDeletion: (paths) => this.plugin.scheduleFileAssetDeletion(paths, this.file?.path ?? ""),
        onCancelFileAssetDeletion: (paths) => this.plugin.cancelFileAssetDeletion(paths),
        hasPendingFileAssetDeletions: () => this.plugin.hasPendingFileAssetDeletions(),
        onOpenFileAsset: async (path) => this.plugin.openFileAsset(path),
        onRevealFileInSystemExplorer: (path) => void this.plugin.revealFileInSystemExplorer(path),
        getImageHosts: () => this.plugin.getImageHostChoices(),
        getDefaultUploadHostIds: () => this.plugin.getDefaultUploadHostIds(),
        onUploadImage: async (blob, suggestedName, hostIds) => this.plugin.uploadImageToHosts(blob, suggestedName, hostIds),
        onReadImageSource: async (source) => this.plugin.readImageSource(source, this.file),
        onScheduleAutoUpload: (nodeId, blockId, localPath, suggestedName) => this.plugin.scheduleAutoUpload(this.file, nodeId, blockId, localPath, suggestedName),
        onDeleteRecognizedImageLocalAsset: async (localPath, blockId) => this.plugin.deleteRecognizedImageLocalAsset(this.file?.path ?? "", localPath, blockId),
        onCleanupRemovedImageRemoteAssets: async (block, documentAfterRemoval) => this.plugin.cleanupRemovedImageRemoteAssets(this.file?.path ?? "", block, documentAfterRemoval),
        onRecognizeImage: async (image, blob, remoteUrl, instruction) => this.plugin.recognizeImage(image, blob, undefined, instruction, remoteUrl),
        onEnrichQuestion: async (questionText, onStreamUpdate) => this.plugin.enrichQuestion(questionText, onStreamUpdate),
        onCaptureScreenshot: async (recognizeAfter) => this.plugin.captureScreenshot(recognizeAfter),
        onCreateSubmap: async (node) => {
          if (!this.file) throw new Error("当前脑图尚未关联文件");
          return this.plugin.createSubmapFile(this.file, node);
        },
        onDeleteSubmap: async (submap) => {
          if (!this.file) return false;
          return this.plugin.deleteSubmapFile(this.file, submap);
        },
        onExtractToSubmap: async (node) => {
          if (!this.file) throw new Error("当前脑图尚未关联文件");
          await this.save();
          return this.plugin.extractToSubmap(this.file, node);
        },
        onMergeFromSubmap: async () => {
          if (!this.file) { new Notice("当前脑图尚未关联文件"); return; }
          await this.save();
          await this.plugin.mergeFromSubmap(this.file);
        },
        onOpenMindMap: async (path, focusNodeId, startAtSectionTop) => {
          this.plugin.logDebug("view", "open-mind-map-callback", { sourcePath: this.file?.path, path, focusNodeId, startAtSectionTop: startAtSectionTop === true });
          await this.save();
          await this.plugin.openMindMapPath(path, this.file?.path ?? "", this.leaf, focusNodeId, startAtSectionTop === true);
        },
        onOpenArticleDirectory: async (path, focusNodeId) => {
          const sourcePath = this.file?.path ?? "";
          this.plugin.logDebug("view", "open-article-directory-callback", { sourcePath, path, focusNodeId });
          await this.save();
          await this.plugin.openArticleDirectoryPath(path, sourcePath, this.leaf, focusNodeId);
        },
        onSearchMapFamily: () => void this.openMapFamilySearch(),
        onGlobalSearch: () => this.plugin.openGlobalSearch(),
        onAskAi: (nodeId) => this.openAiModal(nodeId),
        onDisplayModeChange: async (mode, location) => {
          await this.plugin.setGlobalDisplayMode(mode);
          const currentPath = this.file?.path ?? "";
          const targetNodeId = location?.nodeIds[0];
          if (mode !== "reading" && location && location.filePath !== currentPath) {
            await this.save();
            await this.plugin.openMindMapPath(location.filePath, currentPath, this.leaf, targetNodeId);
          }
        },
        onReadingLocationChange: async (path, location) => {
          this.plugin.settings.readingLocations[path] = location;
          await this.plugin.saveSettings();
        },
        onArticleReadOnlyChange: async (readOnly) => {
          if (this.plugin.settings.articleLastReadOnly === readOnly) return;
          this.plugin.settings.articleLastReadOnly = readOnly;
          await this.plugin.saveSettings();
        },
        onRenderCode: (block, container) => {
          const startedAt = performance.now();
          const lines = countCodeLines(block.code);
          return Promise.resolve(renderCodeBlock({
            block,
            container,
            pageAppearance: this.document?.appearance,
            defaults: {
              collapsed: this.plugin.settings.defaultCodeCollapsed,
              showLineNumbers: this.plugin.settings.defaultCodeShowLineNumbers,
              theme: this.plugin.settings.defaultCodeTheme,
              autoExpandMaxLines: this.plugin.settings.codeAutoExpandMaxLines,
              autoLineNumbersMinLines: this.plugin.settings.codeAutoLineNumbersMinLines
            },
            renderMarkdown: (markdown, target) => MarkdownRenderer.render(this.app, markdown, target, this.file?.path ?? "", this)
          })).then(() => {
            this.plugin.logDebug("render", "code-block-render", { lines, elapsedMs: Math.round(performance.now() - startedAt) });
          });
        },
        onDebugLog: (scope, event, details) => this.plugin.logDebug(scope, event, { filePath: this.file?.path, ...((details && typeof details === "object" && !Array.isArray(details)) ? details as Record<string, unknown> : { details }) })
      }, this.getEditorOptions());
    } else {
      // Apply the new file path/options atomically with the new document so stale scroll
      // transactions from the previous file cannot resolve against the replacement DOM.
      this.editor.setDocument(this.document, false, this.getEditorOptions());
    }
    if (queuedDirectory && this.editor) {
      this.plugin.logDebug("view", "apply-pending-directory", {
        filePath: this.file?.path,
        focusNodeId: queuedDirectory.focusNodeId,
        articleContextReady: this.articleContextReady
      });
      this.editor.showArticleDirectory(queuedDirectory.focusNodeId);
    }
    if (this.pendingFocusNodeId && this.editor) {
      const nodeId = this.pendingFocusNodeId;
      this.plugin.logDebug("view", "apply-pending-focus", { filePath: this.file?.path, nodeId, persistLocation: this.pendingFocusShouldPersist, articleContextReady: this.articleContextReady });
      const persistLocation = this.pendingFocusShouldPersist;
      this.pendingFocusNodeId = null;
      this.pendingFocusShouldPersist = true;
      this.editor.focusNodeById(nodeId, persistLocation);
    }
    if (cachedArticleContext) {
      // A synchronous hit already fulfilled the cross-file landing intent; do not let
      // its stale preference leak into a later edit-triggered context refresh.
      this.preferCurrentFileOnNextContextRefresh = false;
      this.preferredCurrentNodeIdOnNextContextRefresh = null;
    } else {
      this.scheduleArticleContextRefresh(0);
    }
    if (this.file) void this.relinkMissingImageFiles();
  }

  /**
   * 异步恢复旧子导图缺失的父级导航，并只刷新受影响的导航控件与文章上下文。
   * 该兼容修复不会把文件标记为已编辑；用户之后产生真实内容修改时，恢复出的导航会随正常保存一并持久化。
   *
   * @param file 发起恢复时的当前文件。
   * @param document 发起恢复时的文档快照。
   */
  private async recoverMissingSubmapNavigation(file: TFile, document: MindMapDocument): Promise<void> {
    try {
      const navigation = await this.plugin.recoverSubmapNavigation(file, document);
      if (!navigation?.parentPath) return;
      if (this.file?.path !== file.path || !this.document || this.document.navigation?.parentPath) return;

      this.document.navigation = { ...navigation };
      this.plugin.invalidateMindMapCaches(file.path);
      this.plugin.rememberMindMapDocument(file, this.document);
      this.editor?.applyRecoveredNavigation(navigation);
      this.articleContextCacheHit = false;
      this.plugin.logDebug("view", "apply-recovered-parent-navigation", {
        filePath: file.path,
        parentPath: navigation.parentPath,
        parentNodeId: navigation.parentNodeId
      });
      this.scheduleArticleContextRefresh(0);
    } catch (error) {
      this.plugin.logDebug("view", "recover-parent-navigation-failed", { filePath: file.path, error });
    }
  }

  /**
   * 执行“clear”相关的内部逻辑。该函数封装单一职责，供所属模块或类的上层流程复用。
   */
  clear(): void {
    this.editor?.destroy();
    this.editor = null;
    this.document = null;
    this.contentEl.empty();
  }

  /**
   * Displays and persists the generated directory for the top-level article.
   */
  showArticleDirectory(focusNodeId?: string): void {
    if (!this.editor) return;
    this.editor.showArticleDirectory(focusNodeId);
  }

  /**
   * Reuses the detached document snapshot received from the editor change callback.
   * Only viewport metadata can change without a document mutation, so persistence
   * merges that small object instead of cloning the complete node tree again.
   *
   * @param includeViewport Whether to merge the editor's latest zoom/pan metadata before returning.
   */
  private currentDocumentSnapshot(includeViewport = false): MindMapDocument | null {
    const document = this.document;
    if (!document || !includeViewport || !this.editor) return document;
    const view = this.editor.getPersistedViewState();
    if (view === undefined && document.view === undefined) return document;
    this.document = { ...document, view };
    return this.document;
  }

  /**
   * 保存相关数据，并保持模型、界面和持久化状态的一致性。
   *
   * @param clear 该参数用于 save 流程中的输入或控制。
   */
  async save(clear?: boolean): Promise<void> {
    const file = this.file;
    const document = this.currentDocumentSnapshot(true);
    const rootTitle = document ? nodePlainText(document.root).trim() : "";
    const saveRevision = this.documentChangeRevision;
    if (saveRevision === this.savedDocumentChangeRevision) {
      this.plugin.logDebug("view", "save-skipped-clean", {
        filePath: file?.path,
        clear: clear === true,
        revision: saveRevision
      });
      this.editor?.markSaved();
      return;
    }
    const titleChanged = Boolean(document && rootTitle !== this.persistedRootTitle);
    await super.save(clear);
    if (file && document) this.plugin.rememberMindMapDocument(file, document);
    if (file && document && titleChanged) await this.plugin.syncMindMapTitleToFilename(file, document);
    this.persistedRootTitle = rootTitle;
    if (this.documentChangeRevision === saveRevision) this.savedDocumentChangeRevision = saveRevision;
    this.editor?.markSaved();
  }

  /**
   * 在弹窗或视图关闭时释放临时 DOM、计时器和事件状态。
   */
  async onClose(): Promise<void> {
    if (this.savedTimer !== null) window.clearTimeout(this.savedTimer);
    if (this.articleContextTimer !== null) window.clearTimeout(this.articleContextTimer);
    if (this.articleContentContextTimer !== null) window.clearTimeout(this.articleContentContextTimer);
    this.articleContextToken += 1;
    this.editor?.destroy();
    this.editor = null;
    await super.onClose();
  }

  /**
   * 从全局快捷键入口打开当前父子导图族搜索。公开边界让窗口捕获阶段在焦点不位于编辑器根节点时仍能可靠触发搜索。
   */
  openMapFamilySearchFromShortcut(): void {
    void this.openMapFamilySearch();
  }

  /**
   * 保存当前文件后打开当前父子导图族搜索，并把尚未落盘的编辑器文档作为当前文件索引快照。
   */
  private async openMapFamilySearch(): Promise<void> {
    const file = this.file;
    if (!file) {
      new Notice("当前导图尚未保存，无法搜索子导图");
      return;
    }
    await this.save();
    await this.plugin.openMapFamilySearch(file, this.document ?? undefined);
  }

  /**
   * 刷新appearance，并保持模型、界面和持久化状态的一致性。
   */
  refreshAppearance(): void {
    this.applyViewClasses();
    this.editor?.setOptions(this.getEditorOptions());
  }

  /**
   * 定位node，并保持模型、界面和持久化状态的一致性。
   *
   * @param nodeId 目标节点的稳定标识。
   */
  focusNode(nodeId: string): void {
    if (!this.editor) {
      this.pendingFocusNodeId = nodeId;
      this.pendingFocusShouldPersist = true;
      return;
    }
    this.editor.focusNodeById(nodeId);
  }

  /**
   * 标记当前文件由用户或跨模式导航显式打开。
   *
   * 下一次文章族上下文加载完成时以当前文件为准，避免旧的跨文件阅读记录
   * 立即把视图跳回刚离开的父导图或子导图。
   */
  markExplicitNavigation(focusNodeId?: string): void {
    this.plugin.logDebug("view", "mark-explicit-navigation", { filePath: this.file?.path, focusNodeId, hasEditor: Boolean(this.editor), articleContextReady: this.articleContextReady });
    this.preferCurrentFileOnNextContextRefresh = true;
    const nodeId = focusNodeId ?? this.document?.root.id;
    this.preferredCurrentNodeIdOnNextContextRefresh = nodeId ?? null;
    if (!nodeId) return;
    if (!this.editor) {
      this.pendingFocusNodeId = nodeId;
      this.pendingFocusShouldPersist = false;
      return;
    }
    this.editor.focusNodeById(nodeId, false);
  }

  /**
   * 更新并应用display mode，并保持模型、界面和持久化状态的一致性。
   *
   * @param mode 当前布局或显示模式。
   */
  setDisplayMode(mode: DisplayMode): void {
    this.editor?.setDisplayMode(mode);
  }

  /**
   * 应用global display mode，并保持模型、界面和持久化状态的一致性。
   *
   * @param mode 当前布局或显示模式。
   */
  applyGlobalDisplayMode(mode: DisplayMode): void {
    this.editor?.applyGlobalDisplayMode(mode);
  }

  /**
   * 切换read only，并保持模型、界面和持久化状态的一致性。
   */
  toggleReadOnly(): void {
    this.editor?.toggleReadOnly();
  }

  /** 打开 AI 询问窗口；默认使用当前页面，节点右键后使用该节点子树。 */
  askAi(): void {
    if (this.editor) this.editor.askAi();
    else void this.openAiModal();
  }

  /** 启动截图并让编辑器根据截图前焦点决定插入节点或保留剪贴板。 */
  async captureScreenshot(recognizeAfter = false): Promise<void> {
    if (!this.editor) {
      new Notice("当前导图尚未加载");
      return;
    }
    await this.editor.captureScreenshot(recognizeAfter);
  }

  /** 构建 Markdown 上下文并打开 AI 窗口。 */
  private openAiModal(nodeId?: string): void {
    const document = this.document;
    if (!document) { new Notice("当前导图尚未加载"); return; }
    const profiles = enabledAiProfiles(this.plugin.settings.aiProfiles);
    const payload = buildAiMarkdownPayload(
      document,
      nodeId,
      this.file?.path ?? "",
      this.plugin.settings.aiMaxInputBytes
    );
    new AiAskModal(this.app, {
      payload,
      profiles,
      defaultProfileId: this.plugin.settings.defaultAiProfileId,
      defaultImageRecognitionProfileId: this.plugin.settings.imageRecognitionAiProfileId || this.plugin.settings.defaultAiProfileId,
      defaultQuestion: this.plugin.settings.aiDefaultQuestion,
      defaultImageRecognitionPrompt: this.plugin.settings.imageRecognitionPrompt,
      imageRecognitionMode: this.plugin.settings.imageRecognitionMode,
      imageRecognitionAutoConfirmDelaySeconds: this.plugin.settings.imageRecognitionAutoConfirmDelaySeconds,
      imageCount: collectRecognizableImages(document, nodeId).length,
      sourcePath: this.file?.path ?? "",
      onAsk: async (profileId, question, onStreamUpdate, signal) => this.plugin.askAi(profileId, payload, question, onStreamUpdate, signal),
      onSetThinkingMode: (profileId, enabled) => this.plugin.setAiProfileThinkingMode(profileId, enabled),
      onProposeEdit: async (profileId, instruction, onStreamUpdate, signal) => this.plugin.proposeAiEdit(profileId, payload, instruction, onStreamUpdate, signal),
      onConvertToQuestion: (responseText) => this.editor?.applyAndEnrichAiQuestion(responseText, nodeId) ?? false,
      onRecognizeImages: async (profileId, instruction, signal) => this.recognizeImages(nodeId, profileId, instruction, signal),
      onPreviewImageTextReplacements: (items) => {
        if (!this.editor) throw new Error("当前导图编辑器尚未加载");
        return this.editor.previewImageTextReplacements(items);
      },
      onApplyImageTextReplacements: (previews) => this.editor?.applyImageTextReplacements(previews) ?? false,
      onPreviewAiEdit: (responseText) => {
        if (!this.editor) throw new Error("当前导图编辑器尚未加载");
        return this.editor.previewAiEdit(responseText, nodeId);
      },
      onApplyAiEdit: (preview) => this.editor?.applyAiEdit(preview) ?? false,
      onPreviewLocalReplace: (query, replacement, caseSensitive) => {
        if (!this.editor) throw new Error("当前导图编辑器尚未加载");
        return this.editor.previewLocalReplace(query, replacement, caseSensitive, nodeId);
      },
      onApplyLocalReplace: (preview) => this.editor?.applyLocalReplace(preview) ?? false
    }).open();
  }

  /** 按节点树顺序逐张读取并识别当前页面或节点子树中的全部图片；收到取消信号时停止后续图片。 */
  private async recognizeImages(nodeId: string | undefined, profileId: string, instruction: string, signal?: AbortSignal): Promise<ImageRecognitionBatchResult> {
    const document = this.document;
    if (!document) throw new Error("当前导图尚未加载");
    const images = collectRecognizableImages(document, nodeId);
    if (!images.length) throw new Error("当前范围没有可识别的图片");
    const items: ImageRecognitionItemResult[] = [];
    const failed: Array<RecognizableImage & { error: string }> = [];
    for (const image of images) {
      throwIfSignalAborted(signal, "图片识别");
      try {
        const source = await this.plugin.readImageSource(image.source, this.file);
        if (!source) throw new Error("无法读取图片来源");
        const remoteUrl = /^https:\/\//i.test(image.source) ? image.source : undefined;
        items.push(await this.plugin.recognizeImage(image, source.blob, profileId, instruction, remoteUrl, signal));
      } catch (error) {
        if (isAiRequestCancelled(error)) throw error;
        failed.push({ ...image, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return {
      text: "",
      items,
      failed,
      mode: this.plugin.settings.imageRecognitionMode
    };
  }

  /**
   * 读取并返回editor options，并保持模型、界面和持久化状态的一致性。
   */
  private getEditorOptions(preferCurrentFileLocation = false, preferredCurrentNodeId: string | null = null) {
    return {
      defaultNodeShape: this.plugin.settings.defaultNodeShape,
      defaultAppearance: settingsToAppearance(this.plugin.settings),
      autoFitOnOpen: this.plugin.settings.autoFitOnOpen,
      twoFingerGestureAction: this.plugin.settings.twoFingerGestureAction,
      historyLimit: this.plugin.settings.historyLimit,
      imageFailoverEnabled: this.plugin.settings.imageFailoverEnabled,
      imageFailoverTimeoutSeconds: this.plugin.settings.imageFailoverTimeoutSeconds,
      imageFailoverUseLocalFallback: this.plugin.settings.imageFailoverUseLocalFallback,
      imageHostPriorityIds: this.plugin.getImageHostPriorityIds(),
      visibleModes: [
        ...this.plugin.settings.visibleModes,
        ...(this.plugin.isQuestionBankFile(this.file) ? ["question-bank" as const] : [])
      ],
      defaultViewMode: this.plugin.getActiveDisplayMode(),
      articleEntryLockMode: this.plugin.settings.articleEntryLockMode,
      articleLastReadOnly: this.plugin.settings.articleLastReadOnly,
      currentFilePath: this.file?.path ?? "",
      readingHomePath: this.readingSections[0]?.filePath ?? this.file?.path ?? "",
      readingLocation: (() => {
        // 翻页入场：不恢复进度，交给随后的 focusNodeById 落到该节起始节点。
        if (this.suppressReadingRestorePath && this.suppressReadingRestorePath === this.file?.path) return null;
        const homePath = this.readingSections[0]?.filePath ?? this.file?.path ?? "";
        return homePath ? (this.plugin.settings.readingLocations[homePath] ?? null) : null;
      })(),
      preferCurrentFileLocation,
      preferredCurrentNodeId,
      nodeEditorPosition: this.plugin.settings.nodeEditorPosition,
      richTextShortcuts: {
        bold: this.plugin.settings.richTextBoldShortcut,
        italic: this.plugin.settings.richTextItalicShortcut,
        underline: this.plugin.settings.richTextUnderlineShortcut,
        color: this.plugin.settings.richTextColorShortcut
      },
      visibleToolbarItems: [...this.plugin.settings.visibleToolbarItems],
      toolbarItemOrder: [...this.plugin.settings.toolbarItemOrder],
      imageRecognitionMode: this.plugin.settings.imageRecognitionMode,
      imageRecognitionAutoConfirmDelaySeconds: this.plugin.settings.imageRecognitionAutoConfirmDelaySeconds,
      autoUploadDelaySeconds: this.plugin.settings.autoUploadDelaySeconds,
      screenshotShortcut: this.plugin.settings.screenshotShortcut,
      screenshotRecognizeShortcut: this.plugin.settings.screenshotRecognizeShortcut,
      questionNodesEnabled: this.plugin.settings.questionNodesEnabled,
      questionBankModeEnabled: this.plugin.isQuestionBankFile(this.file),
      questionPracticeOrder: this.plugin.settings.questionPracticeOrder,
      questionMemoryCurveEnabled: this.plugin.settings.questionMemoryCurveEnabled,
      wrongBookMasteryCount: this.plugin.settings.wrongBookMasteryCount,
      articleContextReady: this.articleContextReady,
      articleContextCacheHit: this.articleContextCacheHit,
      articleBaseDepth: this.articleBaseDepth,
      articleTocEntries: [...this.articleTocEntries],
      articleTocMaxDepth: this.plugin.settings.articleTocMaxDepth,
      articleTocStyle: this.plugin.settings.articleTocStyle,
      showArticleMiniMap: this.plugin.settings.showArticleMiniMap,
      showArticleContextProgress: this.plugin.settings.showArticleContextProgress,
      articleSectionCollapseEnabled: this.plugin.settings.articleSectionCollapseEnabled,
      articleLeafBulletsEnabled: this.document?.articleStyle?.leafMarkerEnabled ?? this.plugin.settings.articleLeafBulletsEnabled,
      articleLeafBulletColor: this.document?.articleStyle?.leafMarkerColor ?? this.plugin.settings.articleLeafBulletColor,
      articleLeafBulletStyle: this.document?.articleStyle?.leafMarkerStyle ?? this.plugin.settings.articleLeafBulletStyle,
      articleLeafTextAlignment: this.document?.articleStyle?.leafTextAlignment ?? this.plugin.settings.articleLeafTextAlignment,
      articleLeafNumberingEnabled: this.document?.articleStyle?.leafNumberingEnabled ?? this.plugin.settings.articleLeafNumberingEnabled,
      articleLeafNumberingStyle: this.document?.articleStyle?.leafNumberingStyle ?? this.plugin.settings.articleLeafNumberingStyle,
      articleLeafNumberingThreshold: this.document?.articleStyle?.leafNumberingThreshold ?? this.plugin.settings.articleLeafNumberingThreshold,
      showArticleToc: this.showArticleToc,
      articleNavigation: this.articleNavigation,
      readingSections: this.readingSections
      ,readingProgressPosition: this.plugin.settings.readingProgressPosition
      ,returnToTopVisibility: this.plugin.settings.returnToTopVisibility
    };
  }

  /**
   * 安排延迟执行article context refresh，并保持模型、界面和持久化状态的一致性。
   *
   * @param delay 该参数用于 schedule article context refresh 流程中的输入或控制。
   */
  private scheduleArticleContextRefresh(delay: number): void {
    if (this.articleContentContextTimer !== null) {
      window.clearTimeout(this.articleContentContextTimer);
      this.articleContentContextTimer = null;
    }
    if (this.articleContextTimer !== null) window.clearTimeout(this.articleContextTimer);
    this.articleContextTimer = window.setTimeout(() => {
      this.articleContextTimer = null;
      void this.refreshArticleContext();
    }, Math.max(0, delay));
  }

  /** Schedules a metadata-only article refresh that never reads another mind-map file. */
  private scheduleArticleContentContextRefresh(delay: number): void {
    if (this.articleContextTimer !== null) return;
    if (this.articleContentContextTimer !== null) window.clearTimeout(this.articleContentContextTimer);
    this.articleContentContextTimer = window.setTimeout(() => {
      this.articleContentContextTimer = null;
      this.refreshArticleContentContext();
    }, Math.max(0, delay));
  }

  /** Replaces only the current physical page inside the already loaded continuous-reading family. */
  private syncCurrentReadingSection(document: MindMapDocument): boolean {
    const filePath = this.file?.path;
    if (!filePath || !this.readingSections.length) return false;
    const index = this.readingSections.findIndex((section) => section.filePath === filePath);
    if (index < 0) return false;
    const current = this.readingSections[index]!;
    this.readingSections[index] = {
      ...current,
      document,
      numberingDisabled: current.numberingDisabled === true || document.root.articleNumberingMode === "none"
    };
    return true;
  }

  /** Refreshes article titles, numbering, and breadcrumbs from memory without rediscovering the map family. */
  private refreshArticleContentContext(): void {
    const document = this.document;
    if (!document || !this.file || !this.articleContextReady || !this.readingSections.length) return;
    if (!this.syncCurrentReadingSection(document)) {
      this.scheduleArticleContextRefresh(0);
      return;
    }
    const refreshed = refreshArticleTocEntriesFromReadingSections(this.readingSections, this.articleTocEntries);
    if (!refreshed) {
      this.plugin.logDebug("article-context", "content-refresh-fallback", { filePath: this.file.path });
      this.scheduleArticleContextRefresh(0);
      return;
    }
    this.articleTocEntries = refreshed;
    this.plugin.logDebug("article-context", "content-refresh", {
      filePath: this.file.path,
      tocEntries: refreshed.length,
      readingSections: this.readingSections.length
    });
    this.editor?.setOptions(this.getEditorOptions(), true);
  }

  /**
   * 刷新article context，并保持模型、界面和持久化状态的一致性。
   */
  private async refreshArticleContext(): Promise<void> {
    const file = this.file;
    const document = this.document;
    if (!file || !document) return;
    const token = ++this.articleContextToken;
    const documentRevision = this.documentChangeRevision;
    const cacheRevision = this.plugin.getMindMapCacheRevision();
    this.plugin.logDebug("article-context", "refresh-start", { filePath: file.path, token, cacheRevision, pendingFocusNodeId: this.pendingFocusNodeId, preferCurrentFile: this.preferCurrentFileOnNextContextRefresh });
    this.editor?.setArticleContextLoadingProgress({
      phase: "prepare",
      percent: 0,
      processed: 0,
      total: 1,
      message: "正在解析文章结构…"
    });
    try {
      const context = await this.plugin.buildArticleContext(file, document, (progress) => {
        if (token !== this.articleContextToken || this.file?.path !== file.path) return;
        this.editor?.setArticleContextLoadingProgress(progress);
      });
      if (token !== this.articleContextToken || this.file?.path !== file.path) return;
      if (documentRevision !== this.documentChangeRevision) {
        this.plugin.logDebug("article-context", "refresh-stale-document", {
          filePath: file.path,
          token,
          documentRevision,
          currentRevision: this.documentChangeRevision
        });
        this.scheduleArticleContextRefresh(0);
        return;
      }
      this.articleBaseDepth = context.baseDepth;
      this.articleTocEntries = context.tocEntries;
      this.showArticleToc = context.showToc;
      this.articleNavigation = context.navigation;
      this.readingSections = context.readingSections;
      this.articleContextReady = true;
      this.articleContextCacheHit = false;
      const cacheStored = this.plugin.cacheArticleContext(file, context, cacheRevision);
      const preferCurrentFile = this.preferCurrentFileOnNextContextRefresh;
      const preferredCurrentNodeId = preferCurrentFile ? this.preferredCurrentNodeIdOnNextContextRefresh : null;
      this.plugin.logDebug("article-context", "refresh-success", { filePath: file.path, token, cacheStored, baseDepth: context.baseDepth, tocEntries: context.tocEntries.length, showToc: context.showToc, readingSections: context.readingSections.length, preferCurrentFile, preferredCurrentNodeId });
      this.editor?.setOptions(this.getEditorOptions(preferCurrentFile, preferredCurrentNodeId), true);
      this.preferCurrentFileOnNextContextRefresh = false;
      this.preferredCurrentNodeIdOnNextContextRefresh = null;
    } catch (error) {
      if (token !== this.articleContextToken || this.file?.path !== file.path) return;
      if (documentRevision !== this.documentChangeRevision) {
        this.scheduleArticleContextRefresh(0);
        return;
      }
      this.plugin.logDebug("article-context", "refresh-failed", { filePath: file.path, token, error });
      this.editor?.setArticleContextLoadingProgress({
        phase: "complete",
        percent: 100,
        processed: 1,
        total: 1,
        message: "解析失败，已回退到当前导图"
      });
      console.warn("MindMap Studio article context refresh failed", error);
      this.articleBaseDepth = 0;
      this.articleTocEntries = [];
      this.showArticleToc = false;
      this.articleNavigation = undefined;
      this.readingSections = [{
        filePath: file.path,
        document,
        baseDepth: 0,
        numberingDisabled: document.root.articleNumberingMode === "none"
      }];
      this.articleContextReady = true;
      this.articleContextCacheHit = false;
      const preferCurrentFile = this.preferCurrentFileOnNextContextRefresh;
      const preferredCurrentNodeId = preferCurrentFile ? this.preferredCurrentNodeIdOnNextContextRefresh : null;
      this.plugin.logDebug("article-context", "refresh-fallback", { filePath: file.path, token, preferCurrentFile, preferredCurrentNodeId });
      this.editor?.setOptions(this.getEditorOptions(preferCurrentFile, preferredCurrentNodeId), true);
      this.preferCurrentFileOnNextContextRefresh = false;
      this.preferredCurrentNodeIdOnNextContextRefresh = null;
    }
  }

  /**
   * 应用view classes，并保持模型、界面和持久化状态的一致性。
   */
  private applyViewClasses(): void {
    const theme = this.document?.theme ?? "auto";
    this.contentEl.toggleClass("mmc-force-light", theme === "light");
    this.contentEl.toggleClass("mmc-force-dark", theme === "dark");
  }

  /**
   * 安排延迟执行saved indicator，并保持模型、界面和持久化状态的一致性。
   */
  private scheduleSavedIndicator(): void {
    if (this.savedTimer !== null) window.clearTimeout(this.savedTimer);
    this.savedTimer = window.setTimeout(() => this.editor?.markSaved(), 2300);
  }

  /**
   * 打开link，并保持模型、界面和持久化状态的一致性。
   *
   * @param rawLink 该参数用于 open link 流程中的输入或控制。
   */
  private async openLink(rawLink: string): Promise<void> {
    const link = rawLink.trim();
    if (/^https?:\/\//i.test(link)) {
      window.open(link, "_blank", "noopener,noreferrer");
      return;
    }
    const wikiMatch = link.match(/^\[\[([\s\S]+?)\]\]$/);
    const target = (wikiMatch?.[1] ?? link).split("|")[0]?.trim() ?? link;
    await this.app.workspace.openLinkText(target, this.file?.path ?? "", false);
  }

  /**
   * 解析并确定image，并保持模型、界面和持久化状态的一致性。
   *
   * @param rawSource 该参数用于 resolve image 流程中的输入或控制。
   * @returns 计算、解析或序列化后的字符串结果。
   */
  private resolveImage(rawSource: string): string | null {
    const source = rawSource.trim();
    if (!source) return null;
    if (/^(https?:|data:|blob:)/i.test(source)) return source;
    const wikiMatch = source.match(/^!?\[\[([\s\S]+?)\]\]$/);
    const target = (wikiMatch?.[1] ?? source).split("|")[0]?.split("#")[0]?.trim() ?? source;
    const direct = this.app.vault.getAbstractFileByPath(normalizePath(target.replace(/^\/+/, "")));
    const file = direct instanceof TFile
      ? direct
      : this.app.metadataCache.getFirstLinkpathDest(target, this.file?.path ?? "");
    if (file instanceof TFile) return this.app.vault.getResourcePath(file);
    // 原文件已被替换为同名其它格式（如 png 改成 svg）时，先按重新识别到的路径渲染，
    // 让图片立即可见；把引用写回文档由打开导图时的重新识别流程负责。
    const relinked = this.plugin.findImageRelinkTarget(target);
    if (!relinked) return null;
    const relinkedFile = this.app.vault.getAbstractFileByPath(normalizePath(relinked));
    return relinkedFile instanceof TFile ? this.app.vault.getResourcePath(relinkedFile) : null;
  }

  /**
   * 写出导出文本文件，并在无法打开选择器时落入当前库。
   *
   * @param extension 导出扩展名。
   * @param content 文本内容。
   * @param preferExternal 是否优先走桌面端保存对话框。
   * @param target 冻结的写入目标；省略时按当前视图状态即时求值（无长异步等待的调用方）。
   */
  private async exportTextFile(extension: "svg" | "md" | "json" | "html" | "doc", content: string, preferExternal = false, target: ExportWriteTarget = { file: this.file, title: this.document?.title }): Promise<void> {
    const file = target.file;
    const baseName = resolveExportBaseName(file, target.title);
    if (preferExternal) {
      const desktopResult = await saveDesktopExportFile(extension, baseName, content);
      if (desktopResult) {
        if (desktopResult.path) new Notice(`已导出：${desktopResult.path}`);
        return;
      }
    }
    const parentPath = file?.parent?.path ?? "";
    const path = await this.plugin.getAvailablePath(normalizePath(`${parentPath ? `${parentPath}/` : ""}${baseName}.${extension}`));
    await this.app.vault.create(path, content);
    new Notice(`已导出：${path}`);
  }

  /**
   * 将二进制文档写入所选位置或当前库。
   *
   * @param extension 导出扩展名。
   * @param content 二进制内容。
   * @param target 冻结的写入目标；省略时按当前视图状态即时求值。
   */
  private async exportBinaryFile(extension: "docx", content: Uint8Array, target: ExportWriteTarget = { file: this.file, title: this.document?.title }): Promise<void> {
    const file = target.file;
    const baseName = resolveExportBaseName(file, target.title);
    const desktopResult = await saveDesktopExportFile(extension, baseName, content);
    if (desktopResult) {
      if (desktopResult.path) new Notice(`已导出：${desktopResult.path}`);
      return;
    }
    const parentPath = file?.parent?.path ?? "";
    const path = await this.plugin.getAvailablePath(normalizePath(`${parentPath ? `${parentPath}/` : ""}${baseName}.${extension}`));
    const binary = new ArrayBuffer(content.byteLength);
    new Uint8Array(binary).set(content);
    await this.app.vault.createBinary(path, binary);
    new Notice(`已导出：${path}`);
  }

  /**
   * Exports the current map family as one continuous document. A top-level
   * directory uses its already collected reading sections; a child page starts
   * at the current map and recursively includes descendants only.
   *
   * @param format Requested portable document format.
   */
  private async exportArticleFamily(format: "html" | "doc" | "pdf" | "md"): Promise<void> {
    const file = this.file;
    const document = this.document;
    if (!file || !document) return;
    // 导出期间可能持续让出主线程（Word 打包分很多批），这里冻结一次写入目标，
    // 避免中途切换文件后把产物写到别的导图旁边或用错文件名。
    const target: ExportWriteTarget = { file, title: document.title };
    await this.save();
    const sections = this.showArticleToc && this.readingSections.length
      ? this.readingSections
      : await this.plugin.buildDescendantReadingSections(file, document);
    const tocMaxDepth = resolveArticleTocMaxDepth(document.view?.articleTocMaxDepth, this.plugin.settings.articleTocMaxDepth);
    const articleExportOptions = {
      leafNumberingEnabled: this.plugin.settings.articleLeafNumberingEnabled,
      leafNumberingStyle: this.plugin.settings.articleLeafNumberingStyle,
      leafNumberingThreshold: this.plugin.settings.articleLeafNumberingThreshold
    };
    if (format === "md") {
      const markdown = readingSectionsToMarkdown(sections, tocMaxDepth, articleExportOptions);
      await this.exportTextFile("md", markdown, true, target);
      return;
    }
    if (format === "doc") {
      // 打包导出是异步契约：文章节点信息按 2000 项、压缩按 256 KiB 分批并在批次之间让出主线程。
      const docx = await readingSectionsToDocx(sections, tocMaxDepth, articleExportOptions);
      await this.exportBinaryFile("docx", docx, target);
      return;
    }
    const html = readingSectionsToHtml(sections, tocMaxDepth, articleExportOptions);
    if (format === "pdf") {
      const result = await saveDesktopPdfFile(file.basename, html);
      if (result?.path) new Notice(`已导出：${result.path}`);
      else if (!result) new Notice("PDF 导出仅支持 Obsidian 桌面端");
    }
    else await this.exportTextFile(format, html, true, target);
  }
}
