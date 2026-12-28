import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";

const { chromium } = createRequire(import.meta.url)("playwright");
const asset = (name) => readFile(new URL("../../static/" + name, import.meta.url));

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
