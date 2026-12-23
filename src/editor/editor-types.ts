/**
 * @file editor-types.ts
 * @description 编辑器领域与 Obsidian 宿主层之间的稳定类型契约。
 */

import type {
  ArticleLeafNumberingStyle,
  ArticleTocStyle,
  DisplayMode,
  MindMapAppearance,
  MindMapCodeBlock,
  MindMapDocument,
  MindMapImageContentBlock,
  MindMapNode,
  MindMapSubmap,
  NodeShape
} from "../core/model";
import type { ArticlePageNavigation, ArticleTocEntry, ReadingSection } from "../article/modes";
import type { ReadingLocation } from "../article/reading-location";
import type { ArticleEntryLockMode } from "../article/display-mode";
import type { ArticleLeafBulletStyle, ArticleLeafTextAlignment, ImageHostChoice, ImageHostUploadBatch } from "../settings";
import type { DesktopCaptureResult } from "../utils/desktop-capture";
import type { AiStreamUpdate } from "../ai/client";
import type { ImageRecognitionItemResult, RecognizableImage } from "../vision/recognition";

/** Describes how one editor mutation can affect the cross-file article context. */
export type ArticleContextChangeImpact = "none" | "content" | "structure";

/** Controls host-side work after an editor document change. */
export interface MindMapEditorChangeOptions {
  /**
   * `none` keeps the existing article topology and TOC metadata, `content` refreshes
   * titles/breadcrumbs from already loaded sections, and `structure` rebuilds the
   * complete parent/child family context. Unspecified changes default to `structure`.
   */
  articleContextImpact?: ArticleContextChangeImpact;
}

/**
 * Host services consumed by the editor.
 *
 * Keeping these callbacks outside the editor implementation makes the UI
 * testable without constructing the complete Obsidian plugin.
 */
export interface MindMapEditorCallbacks {
  onChange: (document: MindMapDocument, options?: MindMapEditorChangeOptions) => void;
  onOpenLink: (link: string) => void | Promise<void>;
  onExportSvg: (svg: string) => void | Promise<void>;
  onExportMarkdown: (markdown: string) => void | Promise<void>;
  onExportJson: (json: string) => void | Promise<void>;
  getLastImportFolder: () => string;
  onRememberImportFolder: (folder: string) => void | Promise<void>;
  onImportMarkdownImages: (document: MindMapDocument, sourceDirectory: string) => Promise<number>;
  onExportDocument: (format: "html" | "doc" | "pdf" | "md") => void | Promise<void>;
  resolveImage: (source: string) => string | null;
  onSavePastedImage: (blob: Blob, suggestedName: string) => Promise<string>;
  /** Saves a user-picked attachment file into the current map's asset folder and returns the vault path. */
  onSaveAttachmentFile: (file: File) => Promise<string>;
  /** Registers 60-second deferred trash jobs for attachment paths whose references were just removed. */
  onScheduleFileAssetDeletion: (paths: string[]) => void;
  /** Cancels pending deferred deletion jobs for attachment paths that are referenced again. */
  onCancelFileAssetDeletion: (paths: string[]) => void;
  /**
   * 是否仍有等待回收的附件。返回 false 时编辑器可跳过每次文档变化的全树附件扫描；
   * 未实现该回调时编辑器按“可能有”处理，行为与旧版一致。
   */
  hasPendingFileAssetDeletions?: () => boolean;
  /** Opens a vault attachment file with Obsidian (unknown desktop types fall back to the system app). */
  onOpenFileAsset: (path: string) => Promise<void>;
  /** Reveals a vault file in the system file explorer with selection (desktop only). */
  onRevealFileInSystemExplorer: (path: string) => void;
  getImageHosts: () => ImageHostChoice[];
  getDefaultUploadHostIds: () => string[];
  onUploadImage: (blob: Blob, suggestedName: string, hostIds: string[]) => Promise<ImageHostUploadBatch>;
  onReadImageSource: (source: string) => Promise<{ blob: Blob; suggestedName: string } | null>;
  onScheduleAutoUpload: (nodeId: string, blockId: string, localPath: string, suggestedName: string) => boolean;
  onDeleteRecognizedImageLocalAsset: (localPath: string, blockId: string) => Promise<boolean>;
  /** Removes remote mirrors only when no other map still references the same hash or URL. */
  onCleanupRemovedImageRemoteAssets: (block: MindMapImageContentBlock, documentAfterRemoval: MindMapDocument) => Promise<void>;
  onRecognizeImage: (image: RecognizableImage, blob: Blob, remoteUrl?: string, instruction?: string) => Promise<ImageRecognitionItemResult>;
  onEnrichQuestion: (questionText: string, onStreamUpdate?: (update: AiStreamUpdate) => void) => Promise<string>;
  onCaptureScreenshot: (recognizeAfter?: boolean) => Promise<DesktopCaptureResult>;
  onCreateSubmap: (node: MindMapNode) => Promise<MindMapSubmap>;
  onDeleteSubmap: (submap: MindMapSubmap) => Promise<boolean>;
  onExtractToSubmap: (node: MindMapNode) => Promise<MindMapSubmap>;
  onMergeFromSubmap: () => Promise<void>;
  /**
   * 打开另一张导图。
   *
   * @param startAtSectionTop 为 true 时忽略该导图已保存的阅读位置，直接落到 `focusNodeId`
   *（文章分页器的「上一节/下一节」使用）；目录、父级与链接入口不传，保持恢复进度。
   */
  onOpenMindMap: (path: string, focusNodeId?: string, startAtSectionTop?: boolean) => void | Promise<void>;
  onOpenArticleDirectory: (path: string, focusNodeId?: string) => void | Promise<void>;
  onSearchMapFamily: () => void;
  onGlobalSearch: () => void;
  onAskAi: (nodeId?: string) => void | Promise<void>;
  onDisplayModeChange: (mode: DisplayMode, location?: ReadingLocation) => void | Promise<void>;
  onReadingLocationChange: (path: string, location: ReadingLocation) => void | Promise<void>;
  /** Persists article mode's own last lock state independently from other display modes. */
  onArticleReadOnlyChange: (readOnly: boolean) => void | Promise<void>;
  onRenderCode: (block: MindMapCodeBlock, container: HTMLElement) => void | Promise<void>;
  /** Records a bounded structured runtime diagnostic event when debug mode is enabled. */
  onDebugLog: (scope: string, event: string, details?: unknown) => void;
}

/**
 * Runtime editor configuration assembled by the view/plugin layer.
 */
export interface MindMapEditorOptions {
  defaultNodeShape: NodeShape;
  defaultAppearance: MindMapAppearance;
  autoFitOnOpen: boolean;
  twoFingerGestureAction: "zoom" | "pan";
  historyLimit: number;
  imageFailoverEnabled: boolean;
  imageFailoverTimeoutSeconds: number;
  imageFailoverUseLocalFallback: boolean;
  /** Enabled image host IDs ordered from highest to lowest render priority. */
  imageHostPriorityIds: string[];
  visibleModes: DisplayMode[];
  defaultViewMode: DisplayMode;
  articleEntryLockMode: ArticleEntryLockMode;
  articleLastReadOnly: boolean;
  currentFilePath: string;
  readingHomePath: string;
  readingLocation: ReadingLocation | null;
  /**
   * 当前文件由用户显式打开时，第一次文章族上下文刷新应以当前文件为准，
   * 不能立即根据旧的跨文件阅读记录跳回另一个父/子导图。
   */
  preferCurrentFileLocation: boolean;
  /** Exact node requested by the cross-file navigation that owns the next context refresh. */
  preferredCurrentNodeId: string | null;
  /** Cross-file article numbering and directory metadata have completed their first load. */
  articleContextReady: boolean;
  /** The current article context was restored synchronously from the persistent/in-memory cache. */
  articleContextCacheHit: boolean;
  articleBaseDepth: number;
  articleTocEntries: ArticleTocEntry[];
  articleTocMaxDepth: number;
  articleTocStyle: ArticleTocStyle;
  showArticleMiniMap: boolean;
  showArticleContextProgress: boolean;
  articleSectionCollapseEnabled: boolean;
  articleLeafBulletsEnabled: boolean;
  articleLeafBulletColor: string;
  articleLeafBulletStyle: ArticleLeafBulletStyle;
  articleLeafTextAlignment: ArticleLeafTextAlignment;
  articleLeafNumberingEnabled: boolean;
  articleLeafNumberingStyle: ArticleLeafNumberingStyle;
  articleLeafNumberingThreshold: number;
  showArticleToc: boolean;
  articleNavigation?: ArticlePageNavigation;
  readingSections: ReadingSection[];
  readingProgressPosition: "top" | "bottom" | "left" | "right";
  returnToTopVisibility: number;
  nodeEditorPosition: "center" | "right";
  richTextShortcuts: {
    bold: string;
    italic: string;
    underline: string;
    color: string;
  };
  visibleToolbarItems: string[];
  toolbarItemOrder: string[];
  imageRecognitionMode: "ai" | "local-ocr";
  imageRecognitionAutoConfirmDelaySeconds: 0 | 5 | 10 | 15 | null;
  autoUploadDelaySeconds: number;
  screenshotShortcut: string;
  screenshotRecognizeShortcut: string;
  questionNodesEnabled: boolean;
  /** Enables the full-page practice mode only for maps inside the configured question-bank folder. */
  questionBankModeEnabled: boolean;
  /** Ordering used when starting or restarting an answer-mode session. */
  questionPracticeOrder: "random" | "sequential";
  questionMemoryCurveEnabled: boolean;
  wrongBookMasteryCount: number;
}
