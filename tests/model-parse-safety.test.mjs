import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { loadTypeScriptModules } from "./compile-typescript.mjs";

let model;
let modelSource;
let cleanup;

before(async () => {
  const result = await loadTypeScriptModules(
    ["src/core/model.ts", "src/core/node-tree.ts"],
    "src/core/model.ts"
  );
  model = result.module;
  cleanup = result.cleanup;
  modelSource = await readFile("src/core/model.ts", "utf8");
});

after(async () => {
  if (cleanup) await cleanup();
});

/** 直接拼接出任意深度的合法 JSON 节点链，避免 JSON.stringify 自身的递归深度限制。 */
function deepJson(depth) {
  const open = '{"root":{"id":"root","text":"r","children":[';
  const child = '{"id":"n","text":"n","children":[';
  // depth 个中间节点各自关闭自己的 children 数组与对象，再加根节点的那一对，最后补上最外层包裹对象。
  const closers = Array.from({ length: depth + 1 }, () => "]}").join("") + "}";
  return open + child.repeat(depth) + closers;
}

/** 直接构造任意深度的节点对象链，用于绕过 JSON 环节单独验证规范化。 */
function deepDocumentInput(depth) {
  const root = { id: "root", text: "r", children: [] };
  let current = root;
  for (let index = 0; index < depth; index += 1) {
    const child = { id: `n${index}`, text: "n", children: [] };
    current.children.push(child);
    current = child;
  }
  return { root };
}

/** 用迭代方式测量节点链深度，测试自身不得依赖递归。 */
function measureChainDepth(root) {
  let node = root;
  let depth = 0;
  while (node.children.length === 1) {
    node = node.children[0];
    depth += 1;
  }
  return depth;
}

// 旧实现里 normalizeNode 递归展开子树，约低数千层就会栈溢出；显式栈版本必须能处理远超调用栈的深度。
test("normalizeDocument handles a node chain far deeper than the call stack", () => {
  const DEPTH = 20000;
  const document = model.normalizeDocument(deepDocumentInput(DEPTH), "深层文档");
  assert.equal(measureChainDepth(document.root), DEPTH);
  assert.equal(document.title, "深层文档");
});

// 关键回归：深链合法 JSON 曾被递归规范化抛出的栈溢出吞掉，静默降级成 Markdown 导入，
// 表现为根节点文字变成整段原始 JSON。修复后必须真正解析为节点树。
test("parseDocument keeps deeply nested valid JSON instead of silently importing Markdown", () => {
  const DEPTH = 20000;
  const document = model.parseDocument(deepJson(DEPTH), "深层文档");
  assert.equal(measureChainDepth(document.root), DEPTH);
  assert.equal(document.root.text, "r");
});

test("parseDocument falls back to Markdown import only for JSON syntax errors", () => {
  const document = model.parseDocument("{ 这并不是 JSON }", "笔记");
  assert.equal(document.title, "笔记");
  // Markdown 导入的纯文本不会产生子节点；若被误当成 JSON 成功解析，这里会出现子节点。
  assert.equal(document.root.children.length, 0);
});

test("cloneJson deep-copies nested values without sharing references", () => {
  const source = { a: 1, nested: { list: [1, 2], label: "底层" } };
  const clone = model.cloneJson(source);

  assert.deepEqual(clone, source);
  assert.notEqual(clone, source);
  assert.notEqual(clone.nested, source.nested);
  assert.notEqual(clone.nested.list, source.nested.list);

  clone.nested.list.push(3);
  clone.nested.label = "改";
  assert.deepEqual(source.nested.list, [1, 2]);
  assert.equal(source.nested.label, "底层");
});

test("cloneDocument and cloneNodeWithFreshIds stay isolated from their source", () => {
  const document = model.normalizeDocument({
    title: "克隆",
    root: { text: "根", children: [{ text: "子" }] }
  }, "克隆");

  const copy = model.cloneDocument(document);
  assert.deepEqual(copy, document);
  assert.notEqual(copy.root, document.root);
  assert.equal(copy.root.children.length, document.root.children.length);

  copy.root.children.length = 0;
  assert.equal(document.root.children.length, 1, "cloning must not share the children array");

  const fresh = model.cloneNodeWithFreshIds(document.root);
  assert.equal(fresh.children.length, document.root.children.length);
  assert.notEqual(fresh.id, document.root.id);
  assert.notEqual(fresh.children[0].id, document.root.children[0].id);
});

test("documentToMarkdown caches indentation prefixes while keeping deep nesting in order", () => {
  const DEPTH = 120;
  const root = { id: "root", text: "根", children: [] };
  let current = root;
  for (let index = 0; index < DEPTH; index += 1) {
    const child = { id: `n${index}`, text: `第${index}层`, children: [] };
    current.children.push(child);
    current = child;
  }
  const doc = model.normalizeDocument({ title: "缩进", root }, "缩进");
  const bullets = model.documentToMarkdown(doc).split("\n").filter((line) => line.includes("- "));

  assert.equal(bullets.length, DEPTH);
  assert.match(bullets[0], /^- /, "first level has no indent");
  assert.equal(bullets[DEPTH - 1].indexOf("- "), (DEPTH - 1) * 2, "indent grows by exactly two spaces per level");
  assert.doesNotMatch(modelSource, /"  "\.repeat\(Math\.max\(0, depth - 1\)\)/, "indent prefixes must be cached instead of rebuilt per node");
});

test("documentToMarkdown walks the tree with an explicit stack", () => {
  const body = modelSource.slice(modelSource.indexOf("export function documentToMarkdown("), modelSource.indexOf("/** 导入标题中可由文章模式重新生成的常见章节、条目序号。 */"));
  assert.match(body, /const stack: Array<\{ node: MindMapNode; depth: number \}> = \[\];[\s\S]*while \(stack\.length\)/);
  assert.doesNotMatch(body, /node\.children\.forEach\(\(child\) => visit\(child, depth \+ 1\)\)/, "deep chains must not rely on the recursive call stack");
});

test("parseJsonDocument only swallows JSON syntax errors and rethrows everything else", () => {
  const body = modelSource.match(/function parseJsonDocument\(value: string, fallbackTitle: string\): MindMapDocument \| null \{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.ok(body, "parseJsonDocument should remain in model.ts");
  assert.match(body, /catch \(error\) \{\s*if \(error instanceof SyntaxError\) return null;\s*throw error;\s*\}/);
  assert.match(body, /return normalizeDocument\(parsed as Partial<MindMapDocument>, fallbackTitle\);/);
  assert.doesNotMatch(
    modelSource,
    /try \{\s*return normalizeDocument\(JSON\.parse/,
    "JSON 解析与规范化不得共用一个宽泛 catch，否则规范化错误会静默降级成 Markdown"
  );
});
