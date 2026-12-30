import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import vm from "node:vm";

const script = readFileSync(new URL("../../static/studio-effects.js",import.meta.url),"utf8");

function candidate(id) {
  return {
    id, name: "flowers-" + id, license: "CC0",
    source: "https://commons.wikimedia.org/wiki/File%3AFlowers-" + id + ".webm",
    url: "https://upload.wikimedia.org/wikipedia/commons/mock/" + id + ".webm",
  };
}

function setup(items = [candidate("1")]) {
  const calls = [], searches = [], tiles = [];
  const status = {isConnected: true}, time = {disabled: true};
  const select = {
    value: "", options: [],
    add(option) { this.options.push(option); },
    closest: () => ({querySelector: selector => selector === ".fxTime" ? time : {}}),
  };
  const root = {
    dataset: {board: "b"}, isConnected: true,
    querySelectorAll: selector => selector === ".fxBridge" ? [select] : [],
    contains: button => tiles.some(tile => tile.button === button),
  };
  const dom = {
    fxEditor: root, modal: {open: true}, fxStock: {dataset: {shot: "0"}},
    dialogError: {}, fxPreview: {querySelector: () => ({})},
    stockResults: {firstElementChild: status, lastElementChild: {append: tile => tiles.push(tile)}},
  };
  const board = {clips: [{assetId: "a"}], descriptions: [{scene: "flowers"}], continuity: [{}]};
  const ctx = vm.createContext({
    p: "p", boardId: "b", space: {bridges: []},
    card: () => ({}), currentBoard: () => board, path: () => "projects/p",
    $: id => dom[id], e: String, btn: () => "",
    Option: class { constructor(name, value) { this.value = value; } },
    document: {createElement: () => ({
      button: {dataset: {}}, video: {}, querySelector(tag) { return this[tag]; },
    })},
    api: async url => { searches.push(url); return items; },
    post: async url => {
      calls.push(url);
      const id = url.split("/").pop();
      return {...candidate(id), id: "video-" + id, project: "p"};
    },
  });
  vm.runInContext(script, ctx);
  return {ctx, board, dom, select, time, status, calls, searches, tiles};
}

test("flower candidates require a preview and explicit selection, then reuse the saved clip", async () => {
  const {ctx, board, dom, select, time, calls, searches, tiles} = setup();
  await ctx.loadCandidates(ctx.bridgeKeyword(board, 0));
  assert.deepEqual(searches, ["stock?q=flowers"]);
  assert.equal(select.value, "");
  const {button, video} = tiles[0];
  assert.equal(button.disabled, true);
  video.onloadedmetadata();
  assert.equal(button.disabled, false);
  dom.fxStock.dataset.shot = "1";
  assert.throws(() => ctx.chooseBridge("video-1", button), /镜头已切换/);
  assert.equal(select.value, "");
  dom.fxStock.dataset.shot = "0";
  ctx.chooseBridge("video-1", button);
  assert.equal(select.value, "video-1");
  assert.equal(time.disabled, false);
  assert.match(dom.fxPreview.innerHTML, /projects\/p\/bridges\/video-1/);
  await ctx.loadCandidates("flowers");
  assert.deepEqual(calls, ["projects/p/bridges/1"]);
  assert.equal(select.options.length, 1);
  assert.equal(ctx.space.bridges.length, 1);
  assert.equal(select.value, "video-1");
});

test("retry a failed candidate without overwriting a manual choice", async () => {
  const {ctx, select, calls, tiles} = setup([candidate("1"), candidate("2")]);
  const post = ctx.post;
  ctx.post = async url => {
    const saved = await post(url);
    if (url.endsWith("/1")) throw Error("offline");
    return saved;
  };
  const pending = ctx.loadCandidates("street");
  select.value = "manual";
  await pending;
  assert.deepEqual(calls, ["projects/p/bridges/1", "projects/p/bridges/2"]);
  assert.equal(select.options[0].value, "video-2");
  assert.equal(select.value, "manual");
  tiles[0].video.onerror();
  assert.equal(tiles[0].button.disabled, true);
  assert.equal(select.value, "manual");
});

test("protected shots skip automatic lookup and failed searches retain the original", async () => {
  const {ctx, board, select, calls, searches, status} = setup();
  select.value = "original";
  for (const kind of ["keep", "speech"]) {
    board.continuity[0] = {kind, query: "flowers"};
    ctx.findBridge(0);
  }
  board.continuity[0] = {kind: "insert", query: "flowers"};
  ctx.card = () => ({policy: "must"});
  ctx.findBridge(0);
  assert.deepEqual(searches, []);
  ctx.api = async () => { throw Error("offline"); };
  await ctx.loadCandidates("street");
  assert.match(status.textContent, /Commons 搜索失败/);
  assert.deepEqual(calls, []);
  assert.equal(select.value, "original");
});

test("opening the editor targets the first missing insert, skipping an existing match", () => {
  const {ctx, board, dom, searches} = setup();
  board.id = "b";
  board.continuity = [
    {kind: "insert", query: "flowers", match: {assetId: "a"}},
    {kind: "insert", query: "street"},
  ];
  board.clips.push({assetId: "b"});
  board.descriptions.push({scene: "street"});
  const focused = [];
  ctx.modal = () => {};
  ctx.clock = ctx.opt = () => "";
  dom.fxEditor.addEventListener = () => {};
  ctx.document.querySelectorAll = () => board.clips.map(() => ({
    offsetTop: 0, parentNode: {firstElementChild: {offsetTop: 0}},
  }));
  ctx.findBridge = i => focused.push(i);
  ctx.fxDialog("b");
  assert.deepEqual(focused, [1]);
  assert.deepEqual(searches, []);
});

test("an existing matched shot stays selected while alternatives are offered", async () => {
  const {ctx, board, select, calls, searches, tiles} = setup();
  board.continuity[0] = {query: "flowers", match: {assetId: "a"}};
  board.clips[0].broll = board.continuity[0].match;
  select.value = "original";
  ctx.findBridge(0, false);
  assert.deepEqual(searches, []);
  assert.deepEqual(calls, []);
  await ctx.loadCandidates("flowers");
  assert.equal(tiles.length, 1);
  assert.equal(select.value, "original");
});

test("filter unauthorized and duplicate candidates and cap previews at three", async () => {
  const {ctx, calls, tiles} = setup([
    {...candidate("7"), license: "CC BY"}, {...candidate("8"), source: "https://example.org"},
    {...candidate("9"), url: "https://example.org/9.webm"}, candidate("bad"),
    candidate("1"), candidate("1"), candidate("2"), candidate("3"), candidate("4"),
  ]);
  await ctx.loadCandidates("flowers");
  assert.deepEqual(calls, ["1","2","3"].map(id => "projects/p/bridges/" + id));
  assert.equal(tiles.length, 3);
});

test("report sparse or empty results without filling missing slots", async () => {
  for (const n of [0, 1, 2]) {
    const {ctx, tiles, calls, status} = setup([candidate("1"), candidate("2")].slice(0, n));
    await ctx.loadCandidates("park");
    assert.equal(tiles.length, n);
    assert.equal(calls.length, n);
    assert.ok(status.textContent.includes(n ? "仅有 " + n + " 条可用候选" : "未找到相关的 CC0 视频"));
  }
});

test("reject changed authorization, source URL or project after download", async () => {
  for (const change of [{license: "CC BY"}, {url: candidate("2").url}, {project: "other"}]) {
    const {ctx, tiles, select, status} = setup();
    ctx.post = async () => ({...candidate("1"), project: "p", ...change});
    await ctx.loadCandidates("flowers");
    assert.equal(tiles.length, 0);
    assert.equal(select.options.length, 0);
    assert.equal(ctx.space.bridges.length, 0);
    assert.match(status.textContent, /授权校验全部失败/);
  }
});
