import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { loadTypeScriptModules } from "./compile-typescript.mjs";

let layoutModule;
let cleanup;

before(async () => {
  const result = await loadTypeScriptModules(
    [
      "src/render/layout.ts",
      "src/render/collision-layout.ts",
      "src/core/model.ts",
      "src/core/node-tree.ts"
    ],
    "src/render/layout.ts"
  );
  layoutModule = result.module;
  cleanup = result.cleanup;
});

after(async () => {
  if (cleanup) await cleanup();
});

function createNode(id, text, children = []) {
  return { id, text, children };
}

/** 与实现相同的边界定义，供测试独立累加后对比。 */
function expectedBounds(nodes) {
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const position of nodes) {
    minX = Math.min(minX, position.x - position.width / 2);
    maxX = Math.max(maxX, position.x + position.width / 2);
    minY = Math.min(minY, position.y - position.height / 2);
    maxY = Math.max(maxY, position.y + position.height / 2);
  }
  return { minX, maxX, minY, maxY };
}

test("computeLayout reports bounds matching every placed node", () => {
  const root = createNode("root", "根", [
    createNode("a", "甲", [createNode("a1", "甲一"), createNode("a2", "甲二")]),
    createNode("b", "乙"),
    createNode("c", "丙")
  ]);

  const layout = layoutModule.computeLayout(root, "right");
  const expected = expectedBounds(layout.nodes);
  assert.equal(layout.nodes.length, 6);
  assert.equal(layout.byId.size, 6);
  assert.equal(layout.minX, expected.minX);
  assert.equal(layout.maxX, expected.maxX);
  assert.equal(layout.minY, expected.minY);
  assert.equal(layout.maxY, expected.maxY);
  assert.ok(layout.maxX > layout.minX);
  assert.ok(layout.maxY > layout.minY);
});

test("computeLayout bounds stay exact for a wide layout far past the spread-argument limit", () => {
  const WIDE = 2500;
  const children = [];
  for (let index = 0; index < WIDE; index += 1) children.push(createNode(`n${index}`, `节点 ${index}`));
  const root = createNode("root", "根", children);

  const layout = layoutModule.computeLayout(root, "right");
  assert.equal(layout.nodes.length, WIDE + 1);

  const expected = expectedBounds(layout.nodes);
  assert.equal(layout.minX, expected.minX);
  assert.equal(layout.maxX, expected.maxX);
  assert.equal(layout.minY, expected.minY);
  assert.equal(layout.maxY, expected.maxY);
  assert.ok(Number.isFinite(layout.minX) && Number.isFinite(layout.maxY));
});

test("branch color map walks a chain far deeper than the call stack", () => {
  const DEPTH = 20000;
  const root = createNode("root", "根");
  let current = root;
  for (let index = 0; index < DEPTH; index += 1) {
    const child = createNode(`n${index}`, `节点 ${index}`);
    current.children.push(child);
    current = child;
  }

  const colors = layoutModule.buildBranchColorMap(root, ["#111111", "#222222"]);
  assert.equal(colors.size, DEPTH, "every descendant of the single branch entry must be colored");
  assert.equal(colors.get(`n${DEPTH - 1}`), "#111111");
});

test("computeLayout keeps balanced mode bounds consistent with placed nodes", () => {
  const root = createNode("root", "根");
  for (let index = 0; index < 12; index += 1) root.children.push(createNode(`b${index}`, `分支 ${index}`));

  const layout = layoutModule.computeLayout(root, "balanced");
  const expected = expectedBounds(layout.nodes);
  assert.equal(layout.minX, expected.minX);
  assert.equal(layout.maxX, expected.maxX);
  assert.equal(layout.minY, expected.minY);
  assert.equal(layout.maxY, expected.maxY);
  assert.ok(layout.nodes.some((position) => position.side === -1));
  assert.ok(layout.nodes.some((position) => position.side === 1));
});
