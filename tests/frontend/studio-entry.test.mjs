import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";

const { chromium } = createRequire(import.meta.url)("playwright");
const asset = (name) => readFile(new URL("../../static/" + name, import.meta.url));

test("Story is editable before any storyboard request", async (t) => {
  const browser = await chromium.launch({executablePath: process.env.HEVIDEO_TEST_BROWSER});
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const project = {id:"p",title:"春天",revision:1,targetMs:12000,aspect:"9:16"};
  const cards = [{id:"a",name:"a.mp4",analysisId:"v",revision:1,task:{state:"done"},
    durationMs:12000,policy:"normal",lines:[],shots:[]}];
  const draft = {hook:"她在等谁？",body:"她在花园里等着。",ending:"朋友来了。",approach:"先留个疑问",bridges:"需要花园入口的画面"};
  const stories = [], requests = [], errors = [];
  page.on("pageerror", err => errors.push(err.message));
  await page.route("**/*", async route => {
    const req = route.request(), path = new URL(req.url()).pathname;
    const send = json => route.fulfill({json});
    if (path === "/" || path.startsWith("/static/")) {
      const file = path === "/" ? "index.html" : path.slice(8);
      const mime = {html:"text/html",js:"application/javascript",css:"text/css",svg:"image/svg+xml"};
      return route.fulfill({body:await asset(file),contentType:mime[file.split(".").pop()]+"; charset=utf-8"});
    }
    if (path.endsWith("/effective")) return send({roles:{material:{options:{}}},gear:{},local:{}});
    if (path.endsWith("/styles")) return send({styles:[],tasks:[],references:[]});
    if (path.endsWith("/projects")) return send([project]);
    if (path.endsWith("/projects/p")) return send({project,cards,stories,relations:[],tasks:[],suggestions:[],plans:[],edits:[]});
    if (req.method() === "POST") requests.push([path,req.postDataJSON()]);
    if (path.endsWith("/stories") || path.endsWith("/rewrite")) {
      const id = "s" + stories.length;
      stories.unshift({id,revision:1,goal:"花园",sources:{a:["v",1]},assetIds:["a"],draft});
      return send({kind:"story",id});
    }
    if (path.endsWith("/confirm")) return send({kind:"storyboard",id:"b"});
    return route.fulfill({status:204});
  });
  await page.goto("http://localhost/");
  await page.click("#makeStory");
  await page.waitForSelector("#storyFields");
  await page.fill("#storyFeedback","从朋友的视角讲");
  await page.click("#rewriteStory");
  await page.waitForSelector('#storyFields[data-id="s1"]');
  await page.fill("#storyFields [name=hook]","是谁约她来的？");
  await page.reload();
  await page.waitForSelector("#storyFields");
  assert.equal(await page.inputValue("#storyFields [name=hook]"),"是谁约她来的？");
  assert.deepEqual(requests.map(([path])=>path),["/api/v2/projects/p/stories","/api/v2/projects/p/stories/s0/rewrite"]);
  await page.click("#confirmStory");
  await page.waitForSelector("#storyboard");
  assert.deepEqual(requests[2],["/api/v2/projects/p/stories/s1/confirm",{...draft,hook:"是谁约她来的？"}]);
  assert.deepEqual(errors,[]);
});

test("Storyboard drag updates timecodes, preview and saved order", async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.HEVIDEO_TEST_BROWSER });
  t.after(() => browser.close());
  const page = await browser.newPage({viewport:{width:1360,height:920}});
  page.setDefaultTimeout(5000);
  const project = {id:"p", revision:1, title:"排序测试", targetMs:9000, aspect:"9:16"};
  const cards = ["a","b","c"].map(id => ({id, name:id+".mp4", analysisId:"v", task:{state:"done"},
    durationMs:9000, policy:"normal", lines:[], shots:[]}));
  const board = {id:"one", revision:1, goal:"散步", outline:"花园", assetIds:cards.map(c=>c.id),
    descriptions:cards.map(c=>({name:c.name,scene:c.id})),
    clips:cards.map((c,i)=>({assetId:c.id,analysisId:"v",startMs:0,endMs:2000+i*1000,timelineStartMs:[0,2000,5000][i]}))};
  const match = {assetId:"c",startMs:5300,endMs:6500,leadMs:400};
  board.bridgeReview = {total:2,reviewed:2};
  board.continuity = [{}, {kind:"insert",match,reason:"口播说到老相机",before:"我带着它",after:"给大家拍照",
    suggestion:"手指按快门",gapMs:null,effect:"none"}, {kind:"speech",reason:"缺少因果",suggestion:"恢复原话",effect:"none"}];
  board.clips[1].broll = match;
  const empty = {...board,id:"empty",clips:[],descriptions:[],continuity:[]};
  const many = {...empty,id:"many",direction:{phases:[
    {name:"开场",startMs:0,endMs:3000}, {name:"主体",startMs:3000,endMs:9000}
  ]},clips:Array.from({length:24},(_,i)=>({...board.clips[0],
    startMs:i*350,endMs:i*350+350,timelineStartMs:i*350})),
    descriptions:Array.from({length:24},(_,i)=>({name:"a.mp4",scene:"画面 "+(i+1),words:"对白 "+(i+1)}))};
  const storyboards = [board, many, empty], errors = [], changes = [];
  let saved;
  page.on("pageerror", err=>errors.push(err.message));
  await page.route("**/*", async route=>{
    const path = new URL(route.request().url()).pathname;
    const send = json=>route.fulfill({json});
    if (path === "/" || path.startsWith("/static/")) {
      const file = path === "/" ? "index.html" : path.slice(8);
      const mime = {html:"text/html",js:"application/javascript",css:"text/css",svg:"image/svg+xml"};
      return route.fulfill({body:await asset(file),contentType:mime[file.split(".").pop()]+"; charset=utf-8"});
    }
    if (path.endsWith("/effective")) return send({roles:{material:{options:{}}},gear:{},local:{}});
    if (path.endsWith("/styles")) return send({styles:[],tasks:[],references:[]});
    if (path.endsWith("/projects")) return send([project]);
    if (path.endsWith("/projects/p")) return send({project,cards,storyboards,relations:[],tasks:[],suggestions:[],plans:[],edits:[]});
    if (path.endsWith("/shot")) {
      const body = route.request().postDataJSON();
      changes.push([path,body]);
      if (changes.length === 1) return route.fulfill({status:409,json:{detail:"测试冲突"}});
      const updated = structuredClone(storyboards[0]);
      updated.id = "edited";
      updated.parentBoardId = storyboards[0].id;
      const {index,...change} = body;
      Object.assign(updated.clips[index],change);
      storyboards.unshift(updated);
      return send(updated);
    }
    if (path.endsWith("/order")) {
      saved = route.request().postDataJSON().order;
      storyboards.unshift({...board,id:"two",clips:saved.map(i=>board.clips[i]),descriptions:saved.map(i=>board.descriptions[i])});
      return send(storyboards[0]);
    }
    return route.fulfill({status:204});
  });
  await page.goto("http://localhost/#storyboard");
  const rows = page.locator(".orderCard");
  await rows.first().waitFor();
  await page.setViewportSize({width:1280,height:720});
  const panels = await Promise.all(["#outlineEditor", "#shotOrder", ".boardInspector"]
    .map(selector => page.locator(selector).boundingBox()));
  assert.ok(panels[0].x < panels[1].x && panels[1].x < panels[2].x);
  assert.ok(panels.every(box => box.y + box.height <= 720));
  await page.fill("#outlineText", "保留原声");
  await page.click('[data-panel="shotDetails"]');
  const tiles = page.locator("#shotDetails .shotTile");
  assert.equal(await tiles.count(),3);
  assert.equal(await page.locator("#shotDetails select").count(),0);
  assert.ok((await tiles.nth(1).boundingBox()).x > (await tiles.first().boundingBox()).x);
  await tiles.nth(2).click();
  assert.equal(await page.getAttribute("#shotEditor","data-index"),"2");
  assert.equal(await page.inputValue("#shotEditor [name=endMs]"),"4");
  await page.fill("#shotEditor [name=startMs]","1.25");
  await page.click("#shotPlay");
  assert.match(await page.getAttribute("#shotVideo","src"),/assets\/c\/media#t=1.25,4/);
  await page.keyboard.press("Escape");
  await page.waitForSelector("#shotEditor",{state:"detached"});
  assert.equal(await tiles.nth(2).evaluate(el=>el===document.activeElement),true);
  await tiles.nth(2).press("Enter");
  assert.equal(await page.inputValue("#shotEditor [name=startMs]"),"0");
  await page.click("#shotEditor [data-act=close]");
  assert.deepEqual(changes,[]);
  await page.click('[data-panel="cutInfo"]');
  assert.equal(await page.inputValue("#outlineText"), "保留原声");
  assert.ok(await page.isDisabled('[data-act="confirmBoard"]'));
  await page.click("#resetOutline");
  assert.ok(await page.isEnabled('[data-act="confirmBoard"]'));
  await page.setViewportSize({width:1360,height:920});
  assert.match(await page.locator(".bridgePlan").innerText(),/手指按快门/);
  await page.click('[data-act="previewBroll"]');
  assert.match(await page.locator("#boardPlayer").getAttribute("src"),/assets\/c\/media#t=5.3,6.5/);
  await page.click('[data-act="adjustCut"]');
  assert.equal(await page.locator(".fxBridge").nth(1).inputValue(),"original");
  await page.locator("#fxEditor [data-act=close]").click();
  await page.click('[data-act="openFx"]');
  assert.equal(await page.locator(".fxShot").count(),3);
  await page.locator(".fxType").first().selectOption("warm");
  await page.click('[data-act="clearFx"]');
  assert.equal(await page.locator(".fxType").first().inputValue(),"none");
  await page.locator("#fxEditor [data-act=close]").click();
  await page.locator("#shotOrder").scrollIntoViewIfNeeded();
  const start = await rows.first().boundingBox(), end = await rows.last().boundingBox();
  await page.mouse.move(start.x+42,start.y+24);
  await page.mouse.down();
  await page.mouse.move(end.x+42,end.y+24,{steps:12});
  await page.mouse.up();
  assert.deepEqual(await rows.locator("strong").allTextContents(),["1. b.mp4","2. c.mp4","3. a.mp4"]);
  await page.click('[data-panel="shotDetails"]');
  await tiles.first().click();
  assert.match(await page.innerText("#shotEditor"),/b\.mp4/);
  assert.ok(await page.locator("#shotEditor [name=startMs]").evaluate(el=>el.readOnly));
  await page.click("#modal > .row [data-act=close]");
  assert.match(await rows.last().innerText(),/0:07\.0/);
  await rows.first().locator('[data-act="previewShot"]').click();
  assert.match(await page.locator("#boardPlayer").getAttribute("src"),/assets\/b\/media/);
  await page.click('[data-act="saveOrder"]');
  await page.waitForSelector('[data-act="saveOrder"]',{state:"detached"});
  assert.deepEqual(saved,[1,2,0]);
  await page.fill("#outlineText","未保存的大纲");
  await tiles.nth(1).click();
  assert.match(await page.innerText("#shotEditor"),/c\.mp4/);
  const submit = page.locator("#shotEditor [type=submit]");
  assert.ok(await submit.isDisabled());
  await page.fill("#shotEditor [name=startMs]","4");
  assert.ok(await submit.isDisabled());
  await page.fill("#shotEditor [name=endMs]","10");
  assert.ok(await submit.isDisabled());
  await page.fill("#shotEditor [name=startMs]","1.234");
  await page.fill("#shotEditor [name=endMs]","3.5");
  await page.fill("#shotEditor [name=reason]","保留转身");
  await submit.click();
  await page.waitForSelector("#dialogError:not(:empty)");
  assert.equal(await page.inputValue("#shotEditor [name=startMs]"),"1.234");
  await submit.click();
  await page.waitForSelector("#shotEditor",{state:"detached"});
  await page.waitForSelector('#boardContent[data-board="edited"]');
  assert.deepEqual(changes[1],["/api/v2/projects/p/storyboards/two/shot",
    {index:1,startMs:1234,endMs:3500,reason:"保留转身"}]);
  assert.equal(await page.inputValue("#outlineText"),"未保存的大纲");
  await page.setViewportSize({width:390,height:844});
  await page.click("#boardModules [data-module=details]");
  await tiles.nth(1).click();
  assert.equal(await page.inputValue("#shotEditor [name=reason]"),"保留转身");
  assert.ok(await page.locator("#modal").evaluate(d=>d.scrollWidth<=d.clientWidth+1));
  await page.keyboard.press("Escape");
  await page.selectOption("#boardChoice","many");
  assert.equal(await tiles.count(),24);
  assert.equal(await page.locator(".shotGroup").count(),2);
  await tiles.last().click();
  assert.match(await page.innerText("#shotEditor"),/对白 24/);
  assert.equal(await page.inputValue('#shotEditor [name=startMs]'),"8.05");
  assert.match(await page.getAttribute("#shotVideo","src"),/assets\/a\/media#t=8.05,8.4/);
  await page.keyboard.press("Escape");
  await page.selectOption("#boardChoice","empty");
  await page.waitForSelector("#shotDetails .shotEmpty");
  assert.equal(await tiles.count(),0);
  assert.equal(await page.locator("[data-act=confirmBoard]").count(),0);
  assert.deepEqual(errors,[]);
});

test("Studio is the sole workspace, including settings and read-only history", async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.HEVIDEO_TEST_BROWSER });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  const errors = [], saved = [], projects = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const models = Array.from({ length: 14 }, (_, i) => ({ id: i === 4 ? "doubao-lite" : "demo-" + i }));
  const connection = { activeProvider: "demo", reuseVision: true, providers: [
    { id: "demo", name: "Demo", baseUrl: "https://demo.invalid", keyConfigured: true, model: "demo-0" },
  ] };
  await page.route("**/*", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === "/" || path.startsWith("/static/")) {
      const file = path === "/" ? "index.html" : path.slice(8);
      const type = { html: "text/html", css: "text/css", js: "application/javascript", svg: "image/svg+xml" };
      return route.fulfill({ body: await asset(file), contentType: type[file.split(".").pop()] + "; charset=utf-8" });
    }
    const send = (json) => route.fulfill({ json });
    if (path === "/api/v2/settings/effective") return send({ roles: { material: { options: {} } }, gear: {}, local: {} });
    if (path === "/api/v2/styles") return send({ styles: [], tasks: [], references: [] });
    if (path === "/api/v2/projects") {
      if (req.method() === "GET") return send(projects);
      projects.push({ ...req.postDataJSON(), id: "p" });
      return send(projects[0]);
    }
    if (path === "/api/v2/projects/p") return send({ project: projects[0], cards: [], relations: [], tasks: [], suggestions: [], plans: [], edits: [] });
    if (path === "/api/setup/status") return send({ steps: [{ title: "本地运行环境", status: "ready" }] });
    if (path === "/api/capabilities/local") return send({ talknet: { label: "待检查" } });
    if (path === "/api/jobs") return send({ jobs: [{ id: "j", filename: "sample.mp4" }] });
    if (path === "/api/jobs/j") return send({ job: { outputs: [{ filename: "out.mp4" }] } });
    if (path === "/api/jobs/j/source") return route.fulfill({ status: 204 });
    if (path === "/api/settings/vision/discover") return send({ models });
    if (path.startsWith("/api/settings/")) {
      if (req.method() === "POST") saved.push(req.postDataJSON());
      return send(connection);
    }
    errors.push(path);
    return route.abort();
  });
  await page.goto("http://localhost/");
  await page.click("#welcome button");
  await page.fill("#projectForm [name=title]", "春日时光");
  await page.click("#projectForm button");
  await page.waitForSelector("#materials");
  for (const tab of ["styles", "director", "edits", "settings"]) {
    await page.click(`[data-tab="${tab}"]`);
    await page.waitForSelector("#" + tab);
  }
  await page.click("[data-act=readiness]");
  await page.waitForSelector("#readiness:has-text('就绪')");
  await page.click("[data-act=talknet]");
  await page.waitForSelector("#talknet:has-text('待检查')");
  const vision = page.locator("#connections details").first();
  await vision.locator("summary").click();
  await vision.locator("[name=discover]").click();
  await page.waitForSelector("#toast:has-text('14')");
  const model = vision.locator("input[name=model]");
  await model.click();
  assert.equal(await vision.locator('[role=option]:visible').count(), 14);
  assert.equal(await vision.locator('[aria-selected=true]').innerText(), "demo-0");
  await model.pressSequentially("DOUBAO");
  assert.equal(await vision.locator('[role=option]').count(), 1);
  await model.press("ArrowDown");
  await model.press("Enter");
  assert.equal(await model.inputValue(), "doubao-lite");
  await page.click("#profiles summary");
  const profile = page.locator("[data-profile=material]");
  for (const name of ["vision", "text"]) {
    const field = profile.locator('input[name=' + name + ']');
    await field.click();
    assert.equal(await profile.locator('[role=option]:visible').count(), 15);
    await profile.getByRole("option", { name: "doubao-lite" }).click();
    assert.equal(await field.inputValue(), "doubao-lite");
    await field.fill("custom-id");
    await field.press("Escape");
    assert.equal(await field.inputValue(), "custom-id");
    await field.click();
    await profile.getByRole("option", { name: "默认继承" }).click();
    assert.equal(await field.inputValue(), "");
  }
  await vision.locator(".accent").click();
  await page.waitForSelector("#toast:has-text('配置已保存')");
  assert.equal(saved[0].model, "doubao-lite");
  assert.equal(saved[0].apiKey, "");
  await page.click("[data-act=archive]");
  await page.click("[data-act=archivedJob]");
  await page.waitForSelector("a[download]");
  assert.equal(await page.locator("a[download]").getAttribute("href"), "/api/jobs/j/source");
  await page.goto("http://localhost/static/studio.html#model-settings");
  await page.waitForURL("http://localhost/#settings");
  await page.waitForSelector("#settings");
  assert.deepEqual(errors, []);
});
