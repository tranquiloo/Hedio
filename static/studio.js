"use strict";
const $ = (id) => document.getElementById(id);
const e = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
const clock = (ms) =>
  `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}.${Math.floor(ms / 100) % 10}`;
const opt = (value, label, selected) =>
  `<option value="${e(value)}" ${selected === value ? "selected" : ""}>${e(label)}</option>`;
const btn = (action, title, id = "", cls = "") =>
  `<button type="button" class="${cls}" data-act="${action}" data-id="${e(id)}">${e(title)}</button>`;
const api = (path, method = "GET", body) =>
  window.ClipTalkApi.requestJson("/api/v2/" + path, { method, body });
const post = (path, body = {}) => api(path, "POST", body);
const formData = (form) => Object.fromEntries(new FormData(form));
const roles = {
  material: "素材分析",
  style: "风格提取",
  shooting: "拍摄导演",
  editing: "故事导演与剪辑规划",
  review: "成片复核",
};
const policy = { normal: "可选", must: "必用", prefer: "优先", ban: "禁用" };
const pending = (t) => t && ["queued", "running"].includes(t.state);
let boardId = "", storyId = "", following = "",
  nextPlan = "",
  nextStyle = "";
let p = localStorage.getItem("hevideo-project") || "",
  projects = [],
  space,
  library,
  config,
  selected = "",
  tab = location.hash.slice(1) || "materials";
let skipped = new Set(),
  refSelection = new Set(),
  timer,
  notice,
  generation = 0,
  planId = "",
  editId = "",
  styleId = "";
const path = () => "projects/" + p;
const card = (id) => space.cards.find((c) => c.id === id);
const currentStyle = () => library.styles.find((s) => s.id === space?.project.styleVersionId);
function flash(text) {
  clearTimeout(notice);
  if ($("modal").open) {
    $("dialogError").textContent = text;
    return;
  }
  $("toast").textContent = text;
  $("toast").hidden = false;
  notice = setTimeout(() => ($("toast").hidden = true), 5200);
}
function modal(title, content) {
  $("dialogTitle").textContent = title;
  $("dialogBody").innerHTML = content + '<p class="warn" id="dialogError"></p>';
  $("modal").showModal();
}
// On phones the same mounted cards share one slot. Desktop uses the full grid.
function compactModules(id, names, initial = 0) {
  const section = $(id);
  const panels = id === "edits" ? [section.firstElementChild,section.lastElementChild]
    : [...section.children].slice(0,names.length);
  const switcher = document.createElement("div");
  switcher.className = "panelSwitch compactSwitch";
  switcher.setAttribute("role", "group");
  switcher.setAttribute("aria-label", "切换工作卡片");
  function select(index) {
    if (id === "materials" && index !== 1 && matchMedia("(max-width:760px)").matches) $("player").pause();
    panels.forEach((panel, i) => {
      panel.classList.toggle("compactInactive", i !== index);
      switcher.children[i].setAttribute("aria-pressed", String(i === index));
    });
  }
  names.forEach((name, i) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = name;
    button.onclick = () => select(i);
    switcher.append(button);
  });
  if (id === "materials") section.lastElementChild.before(switcher);
  else section.prepend(switcher);
  select(initial);
  return select;
}
const editModule = compactModules("edits", ["成片历史", "精剪与导出"], 1);
const materialModule = compactModules("materials", ["素材库","预览与补拍","素材信息"]);
compactModules("settings", ["模型连接", "本地工具", "模块配置"]);
compactModules("styles", ["参考视频", "风格规则"]);
compactModules("director", ["拍摄条件", "拍摄清单"]);
const storyModule = compactModules("story", ["版本与改写", "故事稿"], 1);

function goto(name) {
  if (name === "model-settings") name = "settings";
  if (name === "settings") connections.load();
  $("player").pause();
  $("review").pause();
  $("boardPlayer").pause();
  tab = ["materials", "styles", "director", "story", "storyboard", "edits", "settings"].includes(name) ? name : "materials";
  history.replaceState(null, "", "#" + tab);
  document.querySelectorAll("main>section").forEach((el) => (el.hidden = el.id !== tab));
  document
    .querySelectorAll("nav button")
    .forEach((el) => { el.classList.toggle("active", el.dataset.tab === tab); el.setAttribute("aria-current", el.dataset.tab === tab ? "page" : "false"); });
  const independent = ["settings", "styles"].includes(tab);
  $("welcome").hidden = !!p || independent;
  document.querySelector("main").hidden = !p && !independent;
}
window.addEventListener("hashchange", () => goto(location.hash.slice(1)));
function projectDialog(create) {
  const pr = create ? {} : space.project;
  modal(
    create ? "新建项目" : "项目设置",
    `<form id="projectForm">
    <label>项目名称<input name="title" value="${e(pr.title)}" maxlength="100" required autofocus placeholder="如，花样年华 · 公园篇"></label>
    <label>创作目标<textarea name="brief" rows="3" placeholder="人物、故事、希望传达的感觉">${e(pr.brief)}</textarea></label>
    <div class="cols"><label>目标时长（秒）<input type="number" name="seconds" min="1" max="7200" step="0.1" value="${(pr.targetMs || 60000) / 1000}" required></label>
    <label>画幅<select name="aspect">${["9:16", "16:9", "1:1"].map((a) => opt(a, a, pr.aspect)).join("")}</select></label></div>
    <label>整体风格<select name="styleVersionId">${styleOptions(pr.styleVersionId)}</select></label>
    <button class="accent">保存项目</button></form>`,
  );
  $("projectForm").onsubmit = async (ev) => {
    ev.preventDefault();
    const data = formData(ev.target);
    data.targetMs = Math.round(+data.seconds * 1000);
    data.revision = pr.revision || 0;
    const result = await api(create ? "projects" : path(), create ? "POST" : "PATCH", data);
    $("modal").close();
    if (create) goto("materials");
    await openProject(result.id);
  };
}
const styleOptions = (active) =>
  opt("", "自由创作", active) +
  library.styles.map((s) => opt(s.id, `${s.name} · v${s.version}`, active)).join("");
async function openProject(id) {
  p = id;
  selected = "";
  planId = "";
  editId = "";
  skipped = new Set();
  musicMode = "auto";
  musicVolume = 20;
  following = "";
  boardId = "";
  storyId = "";
  nextPlan = "";
  $("review").pause();
  $("review").removeAttribute("src");
  $("review").load();
  $("goal").value = "";
  $("search").value = "";
  $("groups").innerHTML = "";
  $("conditions").reset();
  $("conditions").elements.gear.value = config.gear.gear || "";
  $("conditions").elements.crew.value = config.gear.crew || "";
  localStorage.setItem("hevideo-project", p);
  projects = await api("projects");
  if (!projects.some((pr) => pr.id === p)) p = projects[0]?.id || "";
  $("projects").innerHTML = projects.map((pr) => opt(pr.id, pr.title, p)).join("") || opt("", "暂无项目", "");
  await refresh(true);
  goto(tab);
}
async function refresh(force = false) {
  const check = ++generation;
  clearTimeout(timer);
  const [ws, lib] = await Promise.all([p ? api(path()) : null, api("styles")]);
  if (check !== generation) return;
  space = ws;
  library = lib;
  if (library.styles.some((s) => s.id === nextStyle)) {
    styleId = nextStyle;
    nextStyle = "";
    drawStyles(true);
  }
  if (p) {
    if (space.edits.some((v) => v.id === following)) {
      editId = following;
      following = "";
    }
    if (space.plans.some((v) => v.id === nextPlan)) {
      planId = nextPlan;
      nextPlan = "";
      force = true;
    }
    $("count").textContent = space.cards.length;
    musicLabel();
    $("style").innerHTML = styleOptions(space.project.styleVersionId);
    $("tips").innerHTML = space.suggestions.length ? `<div>${space.suggestions.map(t=>`<p>${e(t)}</p>`).join("")}</div>` : "";
    if ($("tips").firstChild) pageCards($("tips").firstChild,"p",1,"补拍建议",p);
    $("context").textContent =
      `${space.project.title} · ${space.project.aspect} · ${space.project.targetMs / 1000} 秒 · ${currentStyle()?.name || "自由创作"}`;
    const group = $("groups").value;
    $("groups").innerHTML =
      opt("", "全部分组", group) + space.relations.map((r, i) => opt(String(i), r.label, group)).join("");
    if (!card(selected)) selected = space.cards[0]?.id || "";
    drawCards();
    detail();
    drawPlans(force);
    drawStories();
    drawBoards();
    drawEdits(force);
  }
  drawStyles(force);
  const tasks = [
    ...library.tasks,
    ...library.references.map((c) => c.task),
    ...(ws?.tasks || []),
    ...(ws?.cards || []).map((c) => c.task),
  ];
  if (tasks.some(pending))
    timer = setTimeout(
      () =>
        refresh().catch((err) => {
          flash(err.message);
          timer = setTimeout(refresh, 4000);
        }),
      1800,
    );
}
function taskList(items) {
  return items
    .filter((t) => t.state !== "done")
    .slice(0, 4)
    .map(
      (t) => `<div class="task">${e(t.message)}
    ${pending(t) ? `<progress value="${t.progress}" max="100"></progress>${btn("cancel", "取消", t.id)}` : btn("retry", "重试", t.id)}</div>`,
    )
    .join("");
}
function cardHtml(c, ref = false) {
  const task = c.task,
    working = pending(task);
  const status = working
    ? `${task.message} ${task.progress}%`
    : task.state === "done"
      ? `${clock(c.durationMs)} · ${c.warnings?.length ? "部分完成" : c.mood || "已分析"}`
      : task.message;
  return `<div class="card ${!ref && selected === c.id ? "active" : ""}">
    <input aria-label="选择 ${e(c.name)}" type="checkbox" data-${ref ? "ref" : "pick"}="${c.id}" ${(ref ? refSelection.has(c.id) : !skipped.has(c.id)) ? "checked" : ""}>
    <button data-act="${ref ? "reference" : "view"}" data-id="${c.id}">${c.analysisId ? `<img alt="" src="/api/v2/assets/${c.id}/cover?v=${c.analysisId}">` : ""}
      <div><strong>${e(c.name)}</strong><small>${e(status)}</small>${ref ? `<small>${e(c.summary)}</small>` : c.policy !== "normal" ? `<span class="policyTag">${e(policy[c.policy])}</span>` : ""}</div></button>
    ${ref && !working ? btn("redo", task.state === "done" ? "重新分析" : "重试", c.id) : ""}</div>`;
}
function drawCards() {
  const query = $("search").value.trim().toLowerCase(),
    group = $("groups").value;
  const visible = space.cards.filter(
    (c) =>
      (!group || space.relations[+group]?.ids.includes(c.id)) &&
      JSON.stringify(c).toLowerCase().includes(query),
  );
  $("cards").innerHTML = visible.map((c) => cardHtml(c)).join("") || "<p>暂无匹配素材</p>";
  const chosen = space.cards.filter((c) => !skipped.has(c.id) && c.policy !== "ban");
  const counts = ["must","prefer","ban"].map(k => {
    const n = (k === "ban" ? space.cards : chosen).filter(c => c.policy === k).length;
    return n ? policy[k]+" "+n : "";
  });
  $("selection").textContent = [`已选 ${chosen.length} 条`, ...counts, space.project.aspect,
    space.project.targetMs / 1000+" 秒"].filter(Boolean).join(" · ");
}
function play(id, ms) {
  const player = $("player");
  player.hidden = !id;
  $("empty").hidden = !!id;
  if (player.dataset.asset !== id) {
    player.dataset.asset = id;
    if (id) player.src = `/api/v2/assets/${id}/media`;
    else {
      player.removeAttribute("src");
      player.load();
    }
  }
  if (ms !== undefined) {
    player.currentTime = ms / 1000;
    player.play().catch(() => {});
  }
}
function jump(id, ms) {
  return `<button class="time" data-act="jump" data-id="${id}" data-ms="${ms}">${clock(ms)}</button>`;
}
let infoView = "overview";
function detail() {
  const c = card(selected);
  play(selected);
  $("previewName").textContent = c?.name || "原片预览";
  $("previewInfo").textContent = c?.width
    ? `${c.width} × ${c.height} · ${c.fps} FPS · ${clock(c.durationMs)}`
    : "";
  if (!c) {
    $("detail").innerHTML = "<h2>素材信息</h2><p>分析完成后，在这里查看对白、画面氛围与剪辑用途。</p>";
    return;
  }
  const shots = c.shots || [];
  const host = $("detail");
  if (host.dataset.asset !== c.id) {
    host.dataset.asset = c.id;
    infoView = "overview";
  }
  $("detail").innerHTML =
    `<div class="row"><h2>素材信息</h2>${pending(c.task) ? btn("cancel", "取消分析", c.task.id) : btn("redo", "重新分析", c.id)}</div>
    ${!c.durationMs || c.task.state !== "done" ? `<small>${e(c.task.message)} · ${e(c.audio)}</small>` : ""}
    <p class="warn">${e(c.warnings?.join(" · "))}</p>
    ${
      c.durationMs
        ? `<div class="panelSwitch" role="group" aria-label="素材详情">
      <button data-info="overview">概览</button>
      <button data-info="lines">对白 ${c.lines.length}</button>
      <button data-info="shots">镜头 ${shots.length}</button>
    </div>
    <div data-view="overview">
    <span class="chip">${e(policy[c.policy])} ${clock(c.startMs || 0)} – ${clock(c.endMs || c.durationMs)}</span>
    ${btn("select", "选段与修正", c.id)}
    <p>${e(c.summary || "等待内容摘要")}</p>
    ${c.mood ? `<span class="chip">${e(c.mood)}</span>` : ""}
    ${c.task.state === "done" ? `<small>${e(c.task.message)} · ${e(c.audio)}</small>` : ""}
    </div>
    <div data-view="lines">${c.lines.map((l) => `<div class="block">${jump(c.id, l.startMs)}${e(l.text)}<small>${e([l.speaker, l.emotion, ...l.events].filter(Boolean).join(" · "))}</small></div>`).join("") || `<p>${e(c.audio)}</p>`}</div>
    <div data-view="shots">${shots
      .map(
        (s) => `<div class="block">
      ${jump(c.id, s.startMs)}<small>${e([s.scale, s.camera, s.light, s.scene, s.subject].filter(Boolean).join(" · "))}</small>
      <p>${e([s.action, s.mood, s.evidence].filter(Boolean).join(" · "))}</p>
      ${s.use ? `<strong>${e(s.use)}</strong>` : ""}<small>${e(s.pair)}</small>
      <small class="warn">${e(s.quality || s.exposure)}</small>${btn("range", "选用此段…", s.id)}</div>`,
      )
      .join("") || "<p>暂无镜头分析</p>"}</div>`
        : ""
    }`;
  const buttons = host.querySelectorAll("[data-info]");
  function show(view) {
    infoView = view;
    buttons.forEach(b => b.setAttribute("aria-pressed",String(b.dataset.info === view)));
    host.querySelectorAll("[data-view]").forEach(panel => panel.hidden = panel.dataset.view !== view);
  }
  buttons.forEach(b => b.onclick = () => show(b.dataset.info));
  show(infoView);
}
function selectDialog(c, shot) {
  modal(
    "选段与信息修正",
    `<form id="selectionForm"><label>使用规则<select name="policy">${Object.keys(policy)
      .map((k) => opt(k, policy[k], c.policy))
      .join("")}</select></label>
    <div class="cols">${["startMs", "endMs"].map((k, i) => `<label>${i ? "结束" : "开始"}（秒）<input required type="number" name="${k}" min="0" step=".001" max="${c.durationMs / 1000}" value="${(shot?.[k] ?? (c[k] || (i ? c.durationMs : 0))) / 1000}"></label>`).join("")}</div>
    <label>额外禁用区间（秒）<input name="exclude" placeholder="例如 5-8, 10-12" value="${(c.exclude || []).map(([a, b]) => a / 1000 + "-" + b / 1000).join(", ")}"></label>
    <label>内容摘要<textarea name="summary">${e(c.summary)}</textarea></label><label>画面氛围<input name="mood" value="${e(c.mood)}"></label>
    ${c.lines.map((l, i) => `<label>${clock(l.startMs)}<input name="line${i}" value="${e(l.text)}"></label>`).join("")}
    <button class="accent">保存到当前项目</button></form>`,
  );
  $("selectionForm").onsubmit = async (ev) => {
    ev.preventDefault();
    const d = formData(ev.target);
    d.exclude = d.exclude
      .split(/[,，]/)
      .filter((s) => s.trim())
      .map((x) => x.split("-").map((n) => Math.round(+n * 1000)));
    d.startMs = Math.round(+d.startMs * 1000);
    d.endMs = Math.round(+d.endMs * 1000);
    d.revision = c.revision;
    d.transcript = Object.fromEntries(c.lines.map((l, i) => [i, d["line" + i]]));
    await api(path() + "/assets/" + c.id, "PATCH", d);
    $("modal").close();
    await refresh();
  };
}
async function upload(files, ref) {
  if (!ref && !p) throw Error("请先创建项目");
  const projectPath = path(),
    out = $(ref ? "refUploads" : "uploads");
  for (const file of files) {
    const line = document.createElement("small");
    out.append(line);
    try {
      const { upload } = await window.ClipTalkApi.requestJson("/api/uploads", {
        method: "POST",
        body: { filename: file.name, size: file.size },
      });
      let offset = 0;
      while (offset < file.size) {
        line.textContent = `${file.name} · 上传 ${Math.round((100 * offset) / file.size)}%`;
        const result = await window.ClipTalkApi.request("/api/uploads/" + upload.id, {
          method: "PATCH",
          headers: { "Upload-Offset": String(offset) },
          body: file.slice(offset, offset + 4194304),
        });
        if (result.upload.offset <= offset) throw Error("分片上传未完成");
        offset = result.upload.offset;
      }
      const ids = await post(ref ? "references" : projectPath + "/batches", { uploads: [upload.id] });
      if (ref) refSelection.add(ids[0]);
      else if (projectPath === path()) selected = ids.assetIds[0];
      line.remove();
      await refresh();
    } catch (err) {
      line.textContent = `${file.name} · ${err.message}`;
    }
  }
}

// Keep every field mounted so paging never discards an edit or changes form submission.
const cardPages = new Map();
function pageCards(container, selector, size, label, key, start = 0) {
  const rows = [...container.querySelectorAll(selector)];
  if (rows.length <= size) return;
  const count = Math.ceil(rows.length / size);
  const controls = document.createElement("div");
  controls.className = "cardPages";
  controls.innerHTML = `<button type="button" aria-label="上一页${label}">‹</button>
    <select aria-label="选择${label}"></select>
    <button type="button" aria-label="下一页${label}">›</button>`;
  const [prev, select, next] = controls.children;
  for (let page = 0; page < count; page++) {
    const first = page * size + 1;
    const range = size === 1 ? first : first + "–" + Math.min(first + size - 1, rows.length);
    select.add(new Option(label + " " + range + " / " + rows.length, page));
  }
  function show(page) {
    select.selectedIndex = page;
    prev.disabled = page === 0;
    next.disabled = page === count - 1;
    rows.forEach((row, i) => { row.hidden = Math.floor(i / size) !== page; });
    cardPages.set(label, { key, page });
  }
  prev.onclick = () => show(select.selectedIndex - 1);
  next.onclick = () => show(select.selectedIndex + 1);
  select.onchange = () => show(select.selectedIndex);
  container.before(controls);
  const last = cardPages.get(label);
  show(Math.min(count - 1, last?.key === key ? last.page : start));
}
function drawStyles(force) {
  $("referenceList").innerHTML = library.references.map((c) => cardHtml(c, true)).join("");
  $("styleTasks").innerHTML = taskList(library.tasks);
  const s = library.styles.find((s) => s.id === styleId) || library.styles[0];
  $("versions").innerHTML = library.styles.map((v) => opt(v.id, `${v.name} · v${v.version}`, s?.id)).join("");
  if (!s) {
    $("rules").innerHTML = "<p>选择一条或多条参考片，分析完成后提取风格。</p>";
    return;
  }
  if (styleId === s.id && !force) return;
  styleId = s.id;
  $("rules").innerHTML =
    `<details><summary>参考片统计 · ${s.samples.length}</summary><p>${s.samples.map((m) => `${e(m.name)} · ${m.count} 镜头 · 平均 ${(m.meanMs / 1000).toFixed(2)} 秒`).join("<br>")}</p></details>
    <label>名称<input id="versionName" value="${e(s.name)}"></label>
    <div class="row">${btn("toggle", "编辑 SKILL.md")}${btn("use", "应用到当前项目", s.id)}</div>
    <div id="visual"><label>典型镜头长度（毫秒）<input type="number" min="150" max="600000" id="pace"></label>
    <div class="cols">${Object.keys(s.rules.dimensions)
      .map((k) => `<label>${e(k)}<textarea data-rule="${e(k)}" rows="2"></textarea></label>`)
      .join("")}</div>
    <label>差异与补充说明<textarea id="notes"></textarea></label></div>
    <textarea aria-label="SKILL.md" hidden id="markdown"></textarea>
    <div class="row">${btn("download", "下载 SKILL.md")}${btn("saveStyle", "保存新版本", "", "accent")}</div>`;
  pageCards($("visual").querySelector(".cols"), "label", 4, "风格规则", s.id);
  writeRules(s.rules);
}
function writeRules(r) {
  $("pace").value = r.averageMs;
  $("notes").value = r.notes;
  document.querySelectorAll("[data-rule]").forEach((el) => (el.value = r.dimensions[el.dataset.rule] || ""));
}
function readRules() {
  if (!$("markdown").hidden) {
    const block = $("markdown").value.match(/```json\s*([\s\S]*?)```/);
    if (!block) throw Error("请保留 SKILL.md 中的 JSON 规则区");
    const parsed = JSON.parse(block[1]);
    if (!parsed.dimensions || !parsed.averageMs) throw Error("请检查十项风格参数与镜头长度");
    return parsed;
  }
  return {
    averageMs: +$("pace").value,
    notes: $("notes").value,
    dimensions: Object.fromEntries(
      Array.from(document.querySelectorAll("[data-rule]"), (el) => [el.dataset.rule, el.value]),
    ),
  };
}
function markdown() {
  const current = library.styles.find((s) => s.id === styleId);
  return (
    "---\nkind: style\nname: style-" +
    current.styleId.slice(0, 8) +
    "\nversion: " +
    current.version +
    "\n---\n# " +
    $("versionName").value +
    "\n\n```json\n" +
    JSON.stringify(readRules(), null, 2) +
    "\n```\n"
  );
}
function drawPlans(force) {
  $("shootTasks").innerHTML = taskList(space.tasks.filter((t) => t.kind === "shooting"));
  const plan = space.plans.find((x) => x.id === planId) || space.plans[0];
  $("plans").innerHTML = space.plans
    .map((x, i) => opt(x.id, `方案 ${space.plans.length - i} · ${x.items.length} 镜`, plan?.id))
    .join("");
  if (!plan) {
    $("items").innerHTML = "<p>还没有拍摄清单。可以先创建方案，之后再上传原片自动匹配。</p>";
    return;
  }
  if (force || plan.id !== planId) {
    planId = plan.id;
    for (const [k, v] of Object.entries(plan.conditions)) $("conditions").elements[k].value = v;
  }
  $("items").innerHTML =
    `<p>${plan.fallback ? "使用本地分镜模板，未完成模型规划。" : "模型生成 · "}${plan.items.filter((i) => i.status === "已完成").length} / ${plan.items.length} 已完成</p>
    ${btn("copyPlan", "复制到其他项目", plan.id)}
    <div class="planCards">${plan.items
      .map(
        (
          item,
          i,
        ) => `<div class="block"><div class="row"><h3>${String(i + 1).padStart(2, "0")}　${e(item.title)}</h3>
    <select aria-label="分镜 ${i + 1} 状态" data-mark="${item.id}">${["待拍", "待复核", "建议补拍", "已完成", "自动匹配"].map((x) => opt(x, x, item.status)).join("")}</select></div>
    <small>${item.manual ? "手动确认 · " : ""}${e(item.priority)} ${e(item.scale)} · 建议录制 ${item.seconds} 秒</small><p>${e(item.method)}</p>
    ${item.matches.map((m) => `${jump(m.assetId, m.startMs)} ${e(card(m.assetId)?.name)} <small>${e(m.issue)}</small>`).join("")}</div>`,
      )
      .join("")}</div>`;
  pageCards($("items").querySelector(".planCards"), ".block", 4, "拍摄清单", plan.id);
}
const currentBoard = () => space.storyboards?.find(b => b.id === boardId);
const orderKey = id => "hevideo-shot-order:" + id;
function displayBoard() {
  const b = currentBoard();
  if (!b) return b;
  const order = JSON.parse(sessionStorage.getItem(orderKey(b.id)) || "null");
  if (!Array.isArray(order) || order.length !== b.clips.length ||
      new Set(order).size !== order.length || order.some(i => !Number.isInteger(i) || !b.clips[i])) return b;
  let elapsed = 0;
  const clips = order.map(i => {
    const c = {...b.clips[i], timelineStartMs: elapsed};
    elapsed += c.endMs - c.startMs;
    return c;
  });
  return {...b, order, clips, descriptions: order.map(i => b.descriptions[i])};
}
function lockedShot(c) {
  return card(c.assetId)?.policy === "must";
}
function moveShot(from, to) {
  const b = displayBoard();
  if (!b || from === to || !b.clips[from] || !b.clips[to] ||
      lockedShot(b.clips[from]) || lockedShot(b.clips[to])) return;
  const order = b.order || b.clips.map((_, i) => i);
  order.splice(to, 0, order.splice(from, 1)[0]);
  if (order.every((v,i) => v === i)) sessionStorage.removeItem(orderKey(b.id));
  else sessionStorage.setItem(orderKey(b.id), JSON.stringify(order));
  drawBoards();
  const el = $("shotOrder").children[to];
  el.focus({preventScroll:true});
  el.scrollIntoView({block:"nearest"});
}
function enableSorting(list, b) {
  list.onkeydown = ev => {
    if (!ev.altKey || !["ArrowUp", "ArrowDown"].includes(ev.key)) return;
    const from = Number(ev.target.closest("[data-shot]").dataset.shot);
    ev.preventDefault();
    moveShot(from, from + (ev.key === "ArrowUp" ? -1 : 1));
  };
  list.onpointerdown = ev => {
    const row = ev.target.closest("[data-shot]");
    if (!row || ev.button || !ev.isPrimary || ev.target.closest("button") ||
        (ev.pointerType === "touch" && !ev.target.closest(".grip"))) return;
    const from = Number(row.dataset.shot);
    if (lockedShot(b.clips[from])) return;
    const start = row.getBoundingClientRect();
    let y = ev.clientY, to = from, frame, ghost;
    list.setPointerCapture(ev.pointerId);
    function paint() {
      if (!list.isConnected) return finish(false);
      const box = list.getBoundingClientRect();
      const top = Math.max(0,box.top), bottom = Math.min(innerHeight,box.bottom);
      if (y < top + 32) list.scrollTop -= 9;
      if (y > bottom - 32) list.scrollTop += 9;
      ghost.style.top = (start.top + y - ev.clientY) + "px";
      const target = document.elementFromPoint(box.left + box.width/2, Math.min(bottom-6,Math.max(top+6,y)))?.closest("[data-shot]");
      if (target && list.contains(target)) {
        const i = Number(target.dataset.shot);
        list.children[to].classList.remove("insertAbove","insertBelow");
        to = lockedShot(b.clips[i]) ? from : i;
        if (to !== from) target.classList.add(to > from ? "insertBelow" : "insertAbove");
      }
      frame = requestAnimationFrame(paint);
    }
    function finish(drop) {
      cancelAnimationFrame(frame);
      list.onpointermove = list.onpointerup = list.onlostpointercapture = list.onpointercancel = null;
      document.removeEventListener("keydown", cancel);
      if (list.hasPointerCapture(ev.pointerId)) list.releasePointerCapture(ev.pointerId);
      ghost?.remove();
      row.classList.remove("moving");
      list.children[to].classList.remove("insertAbove","insertBelow");
      if (drop && list.isConnected && boardId === b.id) moveShot(from,to);
    }
    function cancel(event) { if (event.key === "Escape") finish(false); }
    document.addEventListener("keydown", cancel);
    list.onpointermove = event => {
      y = event.clientY;
      if (ghost || Math.abs(y - ev.clientY) < 4) return;
      ghost = row.cloneNode(true);
      ghost.classList.add("floatingShot");
      ghost.style.left = start.left + "px";
      ghost.style.width = start.width + "px";
      document.body.append(ghost);
      row.classList.add("moving");
      paint();
    };
    list.onpointerup = event => {
      if (ghost && list.isConnected) {
        y = event.clientY;
        cancelAnimationFrame(frame);
        paint();
      }
      finish(true);
    };
    list.onlostpointercapture = list.onpointercancel = () => finish(false);
  };
}
function shotCards(b, stale) {
  const rows = b.clips.map((c,i) => {
    const r = b.descriptions[i], locked = lockedShot(c) || stale;
    return `<div class="orderCard${locked ? " locked" : ""}" data-shot="${i}" tabindex="0" aria-label="镜头 ${i+1} ${e(r.name)}">
      <span class="grip" title="${locked ? "位置已锁定" : "按住拖动"}">${locked ? "锁定" : "⠿"}</span>
      <img loading="lazy" draggable="false" alt="" src="/api/v2/assets/${e(c.assetId)}/cover?v=${e(c.analysisId)}">
      <div class="shotInfo"><strong>${i+1}. ${e(r.name)}</strong>
      <small>${e(r.scene || r.words || "暂无画面描述")}</small>
      <small>成片 ${clock(c.timelineStartMs)} · 原片 ${clock(c.startMs)} – ${clock(c.endMs)}</small></div>
      <button data-act="previewShot" data-id="${i}" aria-label="预览镜头 ${i+1}" title="预览原片选段" class="playShot">▶</button>
      <div class="orderSteps">${!locked && i && !lockedShot(b.clips[i-1]) ? `<button data-act="earlier" data-id="${i}" aria-label="上移镜头 ${i+1}" title="上移">↑</button>` : ""}
      ${!locked && i+1 < b.clips.length && !lockedShot(b.clips[i+1]) ? `<button data-act="later" data-id="${i}" aria-label="下移镜头 ${i+1}" title="下移">↓</button>` : ""}</div></div>`;
  }).join("");
  return `<div class="row sortHeading"><h2>镜头排序</h2>
    <select id="jumpShot" aria-label="定位镜头">
      <option value="">跳至镜头 · 共 ${b.clips.length} 镜</option>
      ${b.descriptions.map((r,i) => opt(String(i), (i + 1) + ". " + r.name)).join("")}
    </select></div><small>拖动排序 · 箭头或 Alt + ↑ ↓ 微调</small>
    <div id="shotOrder">${rows}</div>
    <div class="row boardActions">${b.order ? btn("resetOrder","恢复原顺序") +
      (stale ? "" : btn("saveOrder","保存为新方案",b.id,"accent")) : ""}
    <small aria-live="polite">${b.order ? "顺序未保存 · 保留原片选段和大纲文字" : ""}</small></div>`;
}
const storyKey = id => "hevideo-story:" + id;
const currentStory = () => space.stories?.find(s => s.id === storyId);
function storyStale(s) {
  return s.revision !== space.project.revision ||
    Object.entries(s.sources).some(([id, [analysis, revision]]) =>
      card(id)?.analysisId !== analysis || card(id)?.revision !== revision) ||
    space.cards.some(c => c.policy === "must" && !s.assetIds.includes(c.id));
}
function updateStory() {
  const s = currentStory();
  if (!s) return;
  const stale = storyStale(s);
  const busy = space.tasks.some(t => pending(t) && ["story", "storyboard"].includes(t.kind));
  $("confirmStory").disabled = $("rewriteStory").disabled = stale || busy;
  $("storyStatus").textContent = stale ? "项目或素材已更新，请返回素材工作区重新生成故事。"
    : busy ? "正在处理，请稍候。"
    : sessionStorage.getItem(storyKey(s.id)) ? "已暂存于本标签页，确认后按此稿排镜。"
    : "可直接编辑。确认前不选镜、不出片。";
}
function drawStories() {
  const stories = space.stories || [];
  const tasks = space.tasks.filter(t => t.kind === "story");
  const busy = tasks.some(pending);
  $("makeStory").disabled = busy;
  $("storyTasks").innerHTML = taskList(tasks.slice(0, 1)) +
    (!busy && stories.length && ["failed", "cancelled"].includes(tasks[0]?.state)
      ? "<p>本次创作未完成，当前显示之前的故事。</p>" : "");
  if (!busy && !currentStory()) storyId = stories[0]?.id || "";
  const s = busy ? null : currentStory();
  $("storyEmpty").hidden = !!s;
  $("storyEditor").hidden = $("rewritePanel").hidden = !s;
  $("storyHistory").innerHTML = "";
  $("storyGoal").textContent = "";
  if (!s) {
    $("storyEmpty").innerHTML = busy
      ? "<h2>正在写故事</h2><p>从画面和对白里寻找开场、变化与结尾，然后梳理故事还缺哪些衔接。</p>"
      : "<h2>从素材里找故事</h2><p>选择已分析的素材，点击「生成故事」。留空要求，AI 将自行提炼主线。</p>";
    return;
  }
  $("storyHistory").innerHTML = `<label>故事版本<select id="storyChoice">${stories.map((x,i) =>
    opt(x.id, (i ? "上 " + i + " 版" : "最新") + " · " + x.draft.hook.slice(0, 32), s.id)).join("")}</select></label>`;
  $("storyChoice").onchange = ev => { storyId = ev.target.value; drawStories(); };
  $("storyGoal").textContent = s.assetIds.length + " 条原片 · " + s.goal;
  const fields = $("storyFields");
  if (fields.dataset.id !== s.id) {
    storyModule(1);
    showDraft(0);
    fields.dataset.id = s.id;
    const draft = JSON.parse(sessionStorage.getItem(storyKey(s.id)) || "null") || s.draft;
    for (const field of fields.elements) field.value = draft[field.name] || "";
    $("storyFeedback").value = "";
  }
  updateStory();
}
function showDraft(index) {
  [...$("draftViews").children].forEach((button,i)=>button.setAttribute("aria-pressed",String(i===index)));
  $("storyFields").dataset.view = index ? "plan" : "text";
  for (const field of $("storyFields").elements)
    field.closest("label").hidden = Number(["approach","bridges"].includes(field.name)) !== index;
}
[...$("draftViews").children].forEach((button,i)=>button.onclick=()=>showDraft(i));
$("storyFields").addEventListener("invalid",ev=>{
  const first = $("storyFields").querySelector(":invalid");
  if (ev.target !== first) return;
  storyModule(1);
  showDraft(Number(["approach","bridges"].includes(first.name)));
},true);
$("storyFields").oninput = () => {
  sessionStorage.setItem(storyKey(storyId), JSON.stringify(formData($("storyFields"))));
  updateStory();
};
async function submitStory(rewrite) {
  const project = p, s = currentStory(), fields = $("storyFields");
  if (!s || storyStale(s) || !fields.reportValidity()) return;
  const draft = formData(fields), feedback = $("storyFeedback").value.trim();
  if (rewrite && !feedback) throw Error("请先填写给故事导演的修改意见");
  const task = await post(path() + "/stories/" + s.id + (rewrite ? "/rewrite" : "/confirm"),
    rewrite ? {draft, feedback} : draft);
  if (p !== project) return;
  if (rewrite) storyId = task.id;
  else {
    boardId = task.id;
    goto("storyboard");
  }
  await refresh();
}
const outlineKey = id => "hevideo-outline:" + id;
function updateOutline() {
  const field = $("outlineText"), value = field.value.trim();
  const dirty = value !== field.defaultValue.trim();
  const stale = field.dataset.stale === "true";
  $("outlineEditor").classList.toggle("dirty", dirty);
  const reordered = !!displayBoard()?.order;
  $("applyOutline").disabled = stale || reordered || !dirty || !value;
  $("resetOutline").disabled = !dirty;
  $("boardActions").querySelectorAll('[data-act="confirmBoard"]').forEach(el => el.disabled = dirty);
  $("outlineStatus").textContent = stale ? "素材或项目已更新，请返回素材工作区重新规划。"
    : reordered ? "请先保存或恢复镜头顺序，再按大纲重新编排。"
    : dirty ? "仍显示旧分镜。重排将调用模型生成新方案，确认前不出片。"
    : "重排保留原方案，沿用必用片头、禁用区间和目标时长。";
}
$("outlineText").oninput = ev => {
  updateOutline();
  const field = ev.target;
  if (field.value.trim() === field.defaultValue.trim()) sessionStorage.removeItem(outlineKey(boardId));
  else sessionStorage.setItem(outlineKey(boardId), field.value);
};
for (const button of $("boardModules").children) {
  button.onclick = () => {
    $("storyboard").dataset.module = button.dataset.module;
    for (const item of $("boardModules").children)
      item.setAttribute("aria-pressed", String(item === button));
  };
}
function shotPhase(groups, clip) {
  return groups.find(g => g.startMs <= clip.timelineStartMs && clip.timelineStartMs < g.endMs);
}

function shotGrid(b, groups) {
  if (!b.clips.length) return '<p class="shotEmpty">当前方案暂无分镜，请选择其他方案或重新选段。</p>';
  const buckets = new Map(groups.map(g => [g, []]));
  buckets.set(undefined, []);
  b.clips.forEach((c, i) => {
    const r = b.descriptions[i];
    buckets.get(shotPhase(groups, c)).push(`<button type="button" class="shotTile" data-index="${i}"
      aria-haspopup="dialog" aria-label="查看分镜 ${i+1}，${e(r.name)}">
      <span class="shotCover"><img alt="" loading="lazy" src="/api/v2/assets/${e(c.assetId)}/cover?v=${e(c.analysisId)}">
        <b>${String(i+1).padStart(2,"0")}</b><small>${clock(c.endMs-c.startMs)}</small></span>
      <strong>${e(r.scene || r.words || r.name)}</strong>
      <small>${lockedShot(c) ? "锁定 · " : ""}${e(r.name)}</small>
      <small>成片 ${clock(c.timelineStartMs)}</small>
    </button>`);
  });
  return [...buckets].map(([g, tiles]) => {
    if (!g && !tiles.length) return "";
    return `<section class="shotGroup">
      <h3>${g ? clock(g.startMs)+" · "+e(g.name) : "其他分镜"} <small>${e(g?.mood)}</small></h3>
      ${g?.focus ? `<p>${e(g.focus)}</p>` : ""}
      ${g?.paceMs ? `<small>目标每镜约 ${g.paceMs/1000} 秒 · 已选 ${tiles.length} 镜</small>` : ""}
      ${tiles.length ? `<div class="shotGrid">${tiles.join("")}</div>` : "<p>本段没有新镜头起点。</p>"}
    </section>`;
  }).join("");
}

function openShot(b, i, groups, stale) {
  const c = b.clips[i], r = b.descriptions[i], project = p, phase = shotPhase(groups, c);
  const limit = card(c.assetId)?.durationMs;
  const locked = stale ? "项目或素材已更新，请重新规划。" : lockedShot(c) ? "必用镜头已锁定。"
    : b.order ? "请先保存或恢复镜头顺序，再编辑选段。" : "";
  const timeField = (name, label, value) => `<label>${label}（秒）<input name="${name}" type="number"
    min="0" step="0.001" required value="${value/1000}" ${locked ? "readonly" : ""}></label>`;
  $("boardPlayer").pause();
  modal("分镜 " + (i+1) + " / " + b.clips.length, `<form id="shotEditor" data-index="${i}" novalidate>
    <div class="shotMedia"><video id="shotVideo" controls playsinline preload="none"
      poster="/api/v2/assets/${e(c.assetId)}/cover?v=${e(c.analysisId)}"></video>
      <strong>${e(r.name)}</strong>
      <small>${e(phase?.name || "其他分镜")} · 成片 ${clock(c.timelineStartMs)} – ${clock(c.timelineStartMs+c.endMs-c.startMs)}</small>
      <p>${e(r.scene || "暂无画面描述")}</p>
      ${r.words ? `<blockquote>“${e(r.words)}”</blockquote>` : ""}
      ${r.use ? `<small>素材用途 · ${e(r.use)}</small>` : ""}
    </div>
    <div class="shotFields">
      <h3>原片选段</h3><small>原选段 ${clock(c.startMs)} – ${clock(c.endMs)}${limit ? " · 原片 "+clock(limit) : ""}</small>
      <div class="shotTimes">${timeField("startMs","入点",c.startMs)}${timeField("endMs","出点",c.endMs)}</div>
      <div class="row"><button type="button" id="shotPlay">▶ 预览选段</button><output id="shotLength"></output></div>
      <label>选段理由<textarea name="reason" rows="3" maxlength="200" ${locked ? "readonly" : ""}>${e(c.reason)}</textarea></label>
      <small>${locked || "调整后保存为新方案，原方案不变。画面和对白说明会随选段更新。"}</small>
      <p class="warn" role="alert" id="shotWarning"></p>
      <div class="row">${btn("close", locked ? "关闭" : "取消")}
        ${locked ? "" : '<button type="submit" class="accent">保存为新方案</button>'}</div>
    </div></form>`);
  const form = $("shotEditor"), video = $("shotVideo"), dialog = $("modal");
  const save = form.querySelector("[type=submit]"), fields = form.elements;
  let saving = false;
  function read() {
    const startMs = Math.round(fields.startMs.valueAsNumber * 1000);
    const endMs = Math.round(fields.endMs.valueAsNumber * 1000);
    const reason = fields.reason.value;
    const error = !fields.startMs.validity.valid || !fields.endMs.validity.valid ? "请输入有效秒数，最多三位小数。"
      : endMs-startMs < 100 ? "出点须比入点至少晚 0.1 秒。"
      : endMs > limit ? "选段超出原片时长。" : "";
    $("shotWarning").textContent = error;
    $("shotLength").textContent = error ? "" : (endMs-startMs)/1000 + " 秒";
    $("shotPlay").disabled = !!error;
    if (save) save.disabled = saving || !!error ||
      (startMs === c.startMs && endMs === c.endMs && reason === (c.reason || ""));
    return error ? null : {index:i, startMs, endMs, ...(reason !== (c.reason || "") ? {reason} : {})};
  }
  function setPreview(range) {
    video.src = `/api/v2/assets/${encodeURIComponent(c.assetId)}/media#t=${range.startMs/1000},${range.endMs/1000}`;
    video.ontimeupdate = () => { if (video.currentTime >= range.endMs/1000) video.pause(); };
  }
  form.oninput = event => {
    $("dialogError").textContent = "";
    const range = read();
    if (event.target !== fields.reason) {
      video.pause();
      if (range) setPreview(range);
      else {
        video.removeAttribute("src");
        video.load();
      }
    }
  };
  $("shotPlay").onclick = async () => {
    const range = read();
    if (!range) return;
    setPreview(range);
    $("dialogError").textContent = "";
    try { await video.play(); }
    catch (err) {
      if (dialog.open && form.isConnected && err.name !== "AbortError") $("dialogError").textContent = "选段暂时无法预览。";
    }
  };
  dialog.addEventListener("close", () => {
    video.pause();
    video.removeAttribute("src");
    video.load();
    if (boardId === b.id) document.querySelector(`.shotTile[data-index="${i}"]`)?.focus({preventScroll:true});
  }, {once:true});
  form.onsubmit = async event => {
    event.preventDefault();
    const body = read();
    if (!save || save.disabled || !body) return;
    if (project !== p || boardId !== b.id) return flash("方案已变化，请重新打开分镜。");
    saving = true;
    for (const control of form.elements) control.disabled = true;
    video.pause();
    try {
      const saved = await post(path()+"/storyboards/"+b.id+"/shot", body);
      if (project !== p || boardId !== b.id || !dialog.open || !form.isConnected) return;
      const draft = sessionStorage.getItem(outlineKey(b.id));
      if (draft !== null) sessionStorage.setItem(outlineKey(saved.id), draft);
      boardId = saved.id;
      dialog.close();
      await refresh();
      if (boardId === saved.id) {
        document.querySelector(`.shotTile[data-index="${i}"]`)?.focus();
        flash("已保存为新方案");
      }
    } catch (err) {
      if (form.isConnected || !dialog.open) flash(err.message);
    } finally {
      saving = false;
      if (form.isConnected) {
        for (const control of form.elements) control.disabled = false;
        read();
      }
    }
  };
  const initial = read();
  if (initial) setPreview(initial);
}

function drawBoards() {
  const boards = space.storyboards || [];
  const tasks = space.tasks.filter(t => t.kind === "storyboard");
  const busy = tasks.some(pending);
  const failed = ["failed", "cancelled"].includes(tasks[0]?.state);
  $("boardTasks").innerHTML = taskList(tasks.slice(0, 1)) +
    (failed && boards.length ? "<p>规划未完成，正显示已保存的方案。</p>" : "");
  if (busy || !currentBoard()) boardId = busy ? "" : boards[0]?.id || "";
  const b = displayBoard(), player = $("boardPlayer");
  if (b?.parentBoardId && sessionStorage.getItem(outlineKey(b.parentBoardId))?.trim() === b.outline) {
    sessionStorage.removeItem(outlineKey(b.parentBoardId));
  }
  if (player.dataset.board !== boardId) {
    player.dataset.board = boardId;
    player.pause();
    player.hidden = true;
    player.removeAttribute("src");
    player.load();
    $("boardCaption").textContent = "点击分镜时间预览原片选段。";
  }
  $("boardHistory").innerHTML = !b ? "" : `<label><select id="boardChoice" aria-label="最近的导演方案">${boards.map((x,i) =>
    opt(x.id, (i === 0 ? "最新" : "上 " + i + " 版") + (x.customized ? " · 特效" : x.sourceTaskId ? " · 手动排序" : "") + " · " + (x.outline || x.goal).slice(0, 46), boardId)).join("")}</select></label>`;
  $("boardLeft").hidden = !b;
  $("boardModules").hidden = !b;
  $("boardActions").replaceChildren();
  $("outlineEditor").hidden = !b;
  if (!b) {
    $("boardContent").innerHTML = busy
      ? "<h2>正在编排分镜</h2><p>导演正在整理叙事、原片选段和节奏。确认前不会生成视频。</p>"
      : "<h2>等待故事确认</h2><p>在「故事导演」确认故事后，这里将展示对应的原片、选段、节奏和补镜方案。</p>";
    return;
  }
  $("boardChoice").onchange = ev => { boardId = ev.target.value; drawBoards(); };
  const d = b.direction;
  $("storyReference").innerHTML = b.story ? `<details><summary>查看确认时的故事与衔接需求</summary>
    <p>${e([b.story.hook, b.story.body, b.story.ending].join("\n\n"))}</p>
    <strong>讲述方式</strong><p>${e(b.story.approach)}</p>
    <strong>衔接需求</strong><p>${e(b.story.bridges || "无")}</p></details>` : "";
  const total = b.clips.reduce((n,c) => n + c.endMs - c.startMs, 0);
  const output = space.edits.find(x => x.storyboardId === b.id);
  const submitted = space.tasks.find(t => t.id === b.renderId);
  const stale = b.revision !== space.project.revision || b.clips.some(c => card(c.assetId)?.analysisId !== c.analysisId);
  const confirm = !b.clips.length ? "" : b.order && !stale ? btn("connectCuts", "保存顺序并复查剪口", b.id, "accent")
    : output ? btn("watchBoard", "查看成片 →", output.id, "accent")
    : submitted ? btn("showTasks", "查看剪辑任务")
    : stale ? "<strong>项目或分析结果已更新，请重新规划。</strong>"
    : btn("confirmBoard", "确认并开始剪辑 →", b.id, "accent");
  const outline = b.descriptions.filter((_, i, rows) => i === 0 || i === Math.floor(rows.length / 2) || i === rows.length - 1)
    .map(r => r.scene || r.name).join(" → ");
  const field = $("outlineText");
  field.dataset.stale = String(stale);
  if (field.dataset.board !== b.id) {
    field.dataset.board = b.id;
    field.defaultValue = b.outline || (d?.source === "AI 导演"
      ? [d.concept, ...d.phases.map(g => g.name + "：" + g.focus)].join("\n\n") : b.goal + "\n\n" + outline);
    field.value = sessionStorage.getItem(outlineKey(b.id)) ?? field.defaultValue;
  }
  const prior = boards.find(x => x.id === b.parentBoardId);
  const changed = prior && b.clips.filter((c,i) => ["assetId","startMs","endMs"].some(k => c[k] !== prior.clips[i]?.[k])).length;
  const groups = d?.phases ? [...(d.fixedOpeningMs ? [{name:"必用片头", startMs:0, endMs:d.fixedOpeningMs}] : []), ...d.phases]
    : [{name:"选用片段", startMs:0, endMs:total}];
  const sections = shotGrid(b, groups);
  const scroll = $("shotOrder")?.scrollTop || 0;
  const cuts = b.clips.length ? cutPanel(b, stale) : "";
  const content = $("boardContent");
  const previous = content.dataset.board === b.id && content.querySelector("[aria-pressed=true]")?.dataset.panel;
  content.dataset.board = b.id;
  $("boardActions").innerHTML = btn("reviseBoard", "调整选材与要求") + confirm;
  content.innerHTML = `<div class="module boardOrder">${shotCards(b, stale)}</div>
    <div class="module boardInspector">
      <div class="panelSwitch" role="group" aria-label="导演卡片">
        ${cuts ? '<button data-panel="cutInfo">导演补镜</button>' : ""}
        <button data-panel="shotDetails">分镜选段</button>
        <button data-panel="boardSummary">方案信息</button>
      </div>
      <div id="cutInfo">${cuts}</div>
      <div id="shotDetails"><div class="row"><h2>分镜与选段</h2><small>共 ${b.clips.length} 镜</small></div>
        <div id="phases">${sections}</div></div>
      <div id="boardSummary">
    <small>${b.order ? "手动排序预览" : output ? "已生成成片" : submitted ? "已提交剪辑" : "导演方案 · 尚未剪辑"}　${e(d?.source || "按选段编排")}</small>
    ${prior ? `<p>上版 ${prior.clips.length} 镜 → 本版 ${b.clips.length} 镜 · ${changed} 个位置新增或调整了选段</p>` : ""}
    <details><summary>初始剪辑要求</summary><p>${e(b.goal)}</p></details>
    <strong>${b.clips.length} 个镜头 · 预计 ${clock(total)} · ${e(b.style || "自由创作")}</strong>
    <p>配乐 · ${b.track ? e(b.track.name) + "（" + b.volume + "%）" : "仅原声"}</p>
    ${!b.modelPlan && !b.manualCuts ? "<p>本次由本地规则选段，请核对镜头是否符合要求。</p>" : ""}
      </div>
    </div>`;
  const tabs = [...content.querySelectorAll("[data-panel]")];
  function showPanel(name) {
    for (const button of tabs) {
      const active = button.dataset.panel === name;
      button.setAttribute("aria-pressed", String(active));
      $(button.dataset.panel).hidden = !active;
    }
  }
  tabs.forEach(button => { button.onclick = () => showPanel(button.dataset.panel); });
  showPanel(tabs.find(button => button.dataset.panel === previous)?.dataset.panel || "shotDetails");
  const bridges = content.querySelector(".bridgeRows");
  if (bridges) {
    const first = [...bridges.children].findIndex(row => row.open);
    pageCards(bridges, ".bridgeRow", 1, "剪口", b.id, Math.max(0, first));
  }
  $("phases").onclick = event => {
    const tile = event.target.closest(".shotTile");
    if (tile) openShot(b, +tile.dataset.index, groups, stale);
  };
  $("jumpShot").onchange = ev => {
    const row = $("shotOrder").children[ev.target.value];
    if (!row) return;
    row.focus({preventScroll:true});
    row.scrollIntoView({block:"nearest"});
    ev.target.value = "";
  };
  $("shotOrder").scrollTop = scroll;
  if (!stale) enableSorting($("shotOrder"), b);
  updateOutline();
}
function drawEdits(force) {
  $("editTasks").innerHTML = taskList(space.tasks.filter((t) => t.kind === "edit"));
  const edit = space.edits.find((x) => x.id === editId) || space.edits[0];
  $("history").innerHTML = space.edits
    .map((v, i) =>
      btn(
        "history",
        `V${space.edits.length - i} · ${v.goal} · ${clock(v.durationMs)}`,
        v.id,
        v.id === edit?.id ? "active" : "",
      ),
    )
    .join("");
  $("review").hidden = !edit;
  const editSwitch = $("edits").querySelector(".compactSwitch");
  editSwitch.lastElementChild.textContent = edit ? "精剪与导出" : "成片说明";
  if (!edit) editModule(0);
  else if ($("review").dataset.version !== edit.id) editModule(1);
  if (!edit) {
    $("timeline").innerHTML = "<p>先生成并确认故事，再由剪辑导演安排分镜。确认分镜后即可在这里查看成片。</p>";
    return;
  }
  if (!force && $("review").dataset.version === edit.id) return;
  editId = edit.id;
  if (tab === "edits" && edit.soundtrack && $("review").dataset.version !== edit.id) {
    musicMode = edit.soundtrack.mode;
    musicVolume = edit.soundtrack.volume;
    musicLabel();
  }
  $("review").dataset.version = edit.id;
  const url = `/api/v2/edits/${editId}/media`;
  $("review").src = url;
  $("review").innerHTML =
    `<track kind="subtitles" label="对白" srclang="zh" src="${url}?subtitles=true" default>`;
  $("timeline").innerHTML = `<div class="row"><h2>${e(edit.style || "自由创作")}</h2>
    ${btn("fineCut", "精剪时间线", "", "accent")}
    <a class="button" href="${url}?download=true">导出 MP4</a><a href="${url}?download=true&subtitles=true">下载字幕</a></div>
    <small>规划来源 · ${e(edit.planner || "本地")}</small>
    <p>成片情绪 · ${e(edit.soundtrack?.mood || "未识别")}　配乐 · ${edit.soundtrack?.track ? e(edit.soundtrack.track.name) + "（" + edit.soundtrack.volume + "%）" : "仅原声"}</p>
    ${edit.clips.some(c=>c.broll) ? `<details><summary>已使用的原片补镜</summary>${edit.clips.map(c=>c.broll ?
      `<p>${btn("phase",clock(c.timelineStartMs-c.broll.leadMs),c.timelineStartMs-c.broll.leadMs,"time")} ${e(card(c.broll.assetId)?.name)} · ${clock(c.broll.startMs)} – ${clock(c.broll.endMs)}</p>` : "").join("")}</details>` : ""}
    ${directionPanel(edit)}
    <div id="reviewNotes">${edit.findings.map((t) => `<p>${e(t)}</p>`).join("")}</div>
  `;
  if ($("editPhases")) pageCards($("editPhases"), ".block", 1, "成片段落", edit.id);
  pageCards($("reviewNotes"), "p", 3, "复核建议", edit.id);
}
function directionPanel(edit) {
  const d = edit.direction;
  if (!d?.phases?.length) return "";
  const seconds = ms => (ms / 1000).toFixed(2);
  return `<details class="block"><summary><strong>全局导演</strong> · ${e(d.source)}</summary>
    <p>${e(d.concept)}</p>
    ${d.fixedOpeningMs ? `<p>必用片头 · ${clock(d.fixedOpeningMs)}</p>` : ""}
    ${edit.soundtrack?.track ? `<p>配乐重音 ${d.accentCount} 个 · 计划对齐 ${d.accentCutsMs.length} 处 · 实际对齐 ${d.matchedCuts} 处</p>` : ""}
    <small>点击计划时间查看成片。按镜头起点统计，保留完整对白时切点可能偏移。</small>
    <div id="editPhases">${d.phases.map((p, i) => `<div class="block">
      <div class="row">${p.startMs < edit.durationMs ? btn("phase", clock(p.startMs), p.startMs, "time") : "超出成片"}
      <strong>${e(p.name)}</strong>${i === d.climax ? " · 高潮段" : ""} · ${e(p.mood)}</div>
      <p>${e(p.focus)}</p>
      <small>计划 ${p.desiredClips} 镜 · 每镜约 ${seconds(p.paceMs)} 秒　实际 ${p.actualClips} 镜${p.actualClips ? " · 中位时长 " + seconds(p.actualPaceMs) + " 秒" : ""}</small>
    </div>`).join("")}</div></details>`;
}
async function runEdit(decision = "", manual = null, reviewCuts = false) {
  const goal = manual ? space.edits.find((x) => x.id === editId).goal :
    $("goal").value.trim() || space.project.brief?.trim() || "从所选素材中寻找最值得讲的故事";
  const body = { goal, decision, revision: space.project.revision, music: musicMode, volume: musicVolume };
  if (manual) {
    const edit = space.edits.find(x=>x.id===editId);
    body.clips = manual;
    body.reviewCuts = reviewCuts;
    body.outline = edit.outline || "";
    body.assetIds = edit.assetIds || space.cards.filter(c=>c.shots?.length && !skipped.has(c.id)).map(c=>c.id);
  }
  else {
    body.assetIds = space.cards.filter((c) => !skipped.has(c.id)).map((c) => c.id);
  }
  try {
    const project = p;
    const task = await post(path() + (manual ? "/edits" : "/stories"), body);
    if (project !== p) return;
    if (!manual) storyId = task.id;
    else if (!reviewCuts) following = editId = task.id;
    else boardId = task.id;
    if ($("modal").open) $("modal").close();
    goto(!manual ? "story" : reviewCuts ? "storyboard" : "edits");
    await refresh(true);
  } catch (err) {
    if (err.code === "style_conflict") {
      modal(
        "本次要求与风格冲突",
        `<p>${e(currentStyle().name)} · ${e(currentStyle().rules.dimensions["基调"])} · 典型镜头长度 ${currentStyle().rules.averageMs / 1000} 秒</p><p>本次要求为“${e(goal)}”。选择只对本次生效。</p>${btn("input", "按本次输入")} ${btn("stylePriority", "按风格")} ${btn("close", "返回修改")}`,
      );
    } else throw err;
  }
}
function drawSettings() {
  const l = config.local;
  $("local").innerHTML = `<h3 class="block">语音与本地工具</h3>
    <form id="localForm"><label>语音识别<select name="engine">${[
      ["sensevoice", "SenseVoiceSmall"],
      ["whisper", "Whisper"],
      ["off", "关闭"],
    ]
      .map(([v, t]) => opt(v, t, l.engine))
      .join("")}</select></label>
    <label>Whisper 模型<select name="whisper">${["", "tiny", "base", "small", "medium", "large-v3"].map((v) => opt(v, v || "继承本地配置", l.whisper)).join("")}</select></label>
    <label>语音设备<select name="device">${["auto", "cpu", "cuda"].map((v) => opt(v, v, l.device)).join("")}</select></label>
    <label>FFmpeg / FFprobe 来源<select name="binaries">${opt("default", "项目预设路径", l.binaries)}${opt("system", "系统 PATH", l.binaries)}</select></label>
    <label>镜头变化阈值<input name="sensitivity" type="number" min=".1" max=".9" step=".01" value="${l.sensitivity}"></label>
    <small>FFmpeg ${config.ffmpeg ? "可用" : "缺失"} · FFprobe ${config.ffprobe ? "可用" : "缺失"}</small>
    <p>切换语音引擎前请先准备本地模型，首次使用可能需要下载权重。</p><button>保存本地设置</button></form>`;
  $("profiles").innerHTML =
    `<p class="note">故事导演使用剪辑规划的文本模型。生成故事失败时会保留原稿并提示重试。${config.agent ? "已通过工具调用测试，选片时优先使用 Agent。" : "未验证 Agent，选片时使用规划模型。"} 单独填写剪辑规划模型 ID 时使用该模型。</p>` +
    Object.entries(config.roles)
      .map(
        ([
          k,
          r,
        ]) => `<details><summary>${roles[k]} · ${e(r.vision || "视觉未配置")} / ${e(r.text || "规划未配置")}</summary>
    <form data-profile="${k}"><div class="cols">${Object.entries({
      vision: "视觉模型 ID",
      text: "文本模型 ID",
      temperature: "Temperature",
      tokens: "最大输出 Token",
      timeout: "超时（秒）",
      retries: "重试次数",
    })
      .map(
        ([field, label]) =>
          `<label>${label}<input name="${field}" value="${e(r.options[field])}" ${typeof r.options[field] === "number" ? 'type="number" step="any" required' : 'placeholder="默认继承"'}></label>`,
      )
      .join("")}</div>
    <div class="row"><button class="accent">保存</button>${btn("defaults", "恢复继承", k)}${btn("probe", "测试已保存配置", k)}</div>
    <small>能力测试使用合成图片和测试文本，可能产生少量模型费用。</small></form></details>`,
      )
      .join("");
  connections.profiles();
  $("localForm").onsubmit = async (ev) => {
    ev.preventDefault();
    await api("settings/local", "PUT", formData(ev.target));
    await reloadSettings();
  };
  document.querySelectorAll("[data-profile]").forEach(
    (form) =>
      (form.onsubmit = async (ev) => {
        ev.preventDefault();
        await api("settings/roles/" + form.dataset.profile, "PUT", formData(form));
        await reloadSettings();
      }),
  );
  $("notice").textContent =
    `分析 · ${config.roles.material.vision || "本地能力"}　配置外部模型后，抽帧与转写文本可能发往对应服务并产生费用。`;
}
async function reloadSettings(message = "配置已保存，对新任务生效") {
  config = await api("settings/effective");
  drawSettings();
  flash(message);
}
const connections = window.studioConnections({ $, e, opt, flash, reloadSettings });
async function useStyle(id) {
  const project = await api(path(), "PATCH", { ...space.project, styleVersionId: id });
  space.project = project;
  await refresh();
  flash("已更新当前项目风格");
}

let musicMode = "auto", musicVolume = 20;
function musicLabel() {
  const label = musicMode === "off" ? "仅原声" : musicMode === "auto" ? "自动" : "指定";
  $("musicButton").textContent = "配乐 · " + label;
  $("editMusicButton").textContent = "调整配乐 · " + label;
}
function musicDialog() {
  if (!p) throw Error("请先创建项目");
  if (!space.moods) throw Error("配乐接口尚未加载，请重启后端并刷新页面");
  $("review").pause();
  $("player").pause();
  const tracks = space.music || [];
  const mood = (tab === "edits" && space.edits.find(x => x.id === editId)?.soundtrack?.mood)
    || space.suggestedMood;
  modal("背景音乐", `
    <p>${tab === "edits" ? "当前版本" : "项目素材"}情绪 · ${e(mood || "待识别")}</p>
    <label>选曲方式<select id="musicMode">
      ${opt("auto", "按成片情绪自动选曲", musicMode)}${opt("off", "仅保留原声", musicMode)}
      ${tracks.map(t => opt(t.id, t.mood + " · " + t.name, musicMode)).join("")}
    </select></label>
    <small>${tracks.length ? "自动模式优先选用同情绪下最近导入的音乐，未匹配时保留原声。" : "项目曲库为空，导入后才可自动配乐。"} 选择具体曲目可试听。</small>
    <audio id="musicPreview" controls hidden></audio>
    <label>配乐音量（%）<input id="musicVolume" type="number" min="1" max="100" value="${musicVolume}"></label>
    <small>音乐会循环或裁剪到成片长度，首尾淡入淡出，原声较响时自动降低配乐。</small>
    <div class="block"><h3>导入到项目曲库</h3>
    <label>音乐情绪<select id="musicMood">${Object.keys(space.moods).map(m => opt(m, m, mood)).join("")}</select></label>
    <p><a id="mixkitLink" target="_blank" rel="noopener noreferrer">去 Mixkit 试听此类音乐 ↗</a></p>
    <small>请在网站下载并确认使用授权。支持 MP3、WAV，单首 1 秒至 15 分钟，最大 50 MB。</small>
    <input type="file" id="musicFile" accept=".wav,.mp3"></div>
    <button class="accent" data-act="saveMusic">应用到下次剪辑</button>`);
  const link = () => {
    $("mixkitLink").href = "https://mixkit.co/free-stock-music/mood/" + space.moods[$("musicMood").value] + "/";
  };
  $("musicMood").onchange = link;
  link();
  const preview = () => {
    const audio = $("musicPreview");
    audio.pause();
    const track = tracks.find(t => t.id === $("musicMode").value);
    audio.hidden = !track;
    if (track) audio.src = "/api/v2/" + path() + "/music/" + track.id;
  };
  $("musicMode").onchange = preview;
  preview();
}
$("modal").addEventListener("close", () => $("musicPreview")?.pause());
async function saveShotOrder(id) {
  const b = displayBoard(), project = p;
  if (!b?.order || b.id !== id) return id;
  const saved = await post(path() + "/storyboards/" + id + "/order", {order:b.order});
  if (p !== project || boardId !== id) throw Error("顺序已保存，请返回原项目查看");
  sessionStorage.removeItem(orderKey(id));
  const draft = sessionStorage.getItem(outlineKey(id));
  if (draft !== null) sessionStorage.setItem(outlineKey(saved.id), draft);
  boardId = saved.id;
  await refresh();
  return saved.id;
}
function returnToSelection(version) {
  if (!version) return goto("materials");
  $("goal").value = version.goal;
  skipped = new Set(space.cards.filter(c => !version.assetIds.includes(c.id) && c.policy !== "must").map(c => c.id));
  musicMode = version.mode;
  musicVolume = version.volume;
  musicLabel();
  drawCards();
  goto("materials");
  $("goal").focus();
}
const actions = {
  openFx: id => fxDialog(id),
  adjustCut: i => fxDialog(boardId, +i),

  async connectCuts(id) {
    if ($("outlineEditor").classList.contains("dirty")) throw Error("请先处理大纲修改");
    const project = p;
    id = await saveShotOrder(id);
    if (p !== project || boardId !== id) return;
    const task = await post(path()+"/storyboards/"+id+"/connect");
    if (project !== p) return;
    boardId = task.id;
    await refresh();
  },
  previewBroll: i => actions.previewShot(i, null, "insert"),
  previewGap: i => actions.previewShot(i, null, "gap"),
  findBridge: i => findBridge(+i),
  suggestFx: () => document.querySelectorAll(".fxType").forEach((s,i) => {
    s.value = currentBoard().continuity?.[i]?.effect || "none";
  }),
  clearFx: () => {
    $("dialogError").textContent = "";
    document.querySelectorAll(".autoStatus").forEach(s=>s.textContent="");
    $("fxPreview").replaceChildren();
    document.querySelectorAll(".fxType").forEach(s=>s.value="none");
    document.querySelectorAll(".fxBridge").forEach(s=>s.value="");
    document.querySelectorAll(".fxTime").forEach(s=>s.disabled=false);
  },
  searchStock: () => loadCandidates($("stockTerm").value.trim()),
  chooseBridge: (id, button) => chooseBridge(id,button),
  uploadBridge: (_,button) => importLocalBridge(button),
  async saveFx(id) {
    if ($("outlineEditor").classList.contains("dirty")) throw Error("请先处理大纲修改");
    const project = p;
    const body = Array.from(document.querySelectorAll(".fxShot"), (row,i)=>({
      effect: row.querySelector(".fxType").value,
      broll: row.querySelector(".fxBridge").value === "original" ? currentBoard().continuity[i].match : null,
      bridgeId: row.querySelector(".fxBridge").value === "original" ? null : row.querySelector(".fxBridge").value || null,
      bridgeMs: Number(row.querySelector(".fxTime").value)
    }));
    const saved = await post(path()+"/storyboards/"+id+"/effects",body);
    if(project !== p || boardId !== id) return;
    boardId = saved.id;
    $("modal").close();
    await refresh();
    flash("已保存特效方案，确认后开始剪辑");
  },
  earlier: i => moveShot(+i, +i-1),
  later: i => moveShot(+i, +i+1),
  resetOrder: () => { sessionStorage.removeItem(orderKey(boardId)); drawBoards(); },
  saveOrder: async id => { await saveShotOrder(id); flash("已保存为新导演方案"); },
  showTasks: () => goto("edits"),
  watchBoard: id => { goto("edits"); actions.history(id); },
  previewShot: (i, _, mode = "main") => {
    const b = displayBoard(), v = $("boardPlayer"), shot = b.clips[i];
    const c = mode === "insert" ? b.continuity[i].match : mode === "gap" ?
      {assetId:shot.assetId, startMs:b.clips[i-1].endMs, endMs:shot.startMs} : shot;
    v.muted = mode === "insert";
    v.hidden = false;
    v.src = `/api/v2/assets/${c.assetId}/media#t=${c.startMs/1000},${c.endMs/1000}`;
    v.ontimeupdate = () => { if (v.currentTime >= c.endMs/1000) v.pause(); };
    $("boardCaption").textContent = (mode === "insert" ? "无声补镜 · " + card(c.assetId).name : b.descriptions[i].name) + " · " + clock(c.startMs) + " – " + clock(c.endMs);
    if (window.innerWidth < 980) {
      $("boardModules").firstElementChild.click();
      v.scrollIntoView({block:"nearest"});
    }
    return v.play();
  },
  resetOutline: () => {
    const field = $("outlineText");
    field.value = field.defaultValue;
    field.oninput({target: field});
    field.focus();
  },
  applyOutline: async () => {
    const project = p, id = boardId, field = $("outlineText");
    const outline = field.value.trim();
    if (!outline || outline === field.defaultValue.trim()) return;
    const task = await post(path() + "/storyboards/" + id + "/revise", {outline});
    if (project !== p) return;
    boardId = task.id;
    await refresh();
  },
  confirmStory: () => submitStory(false),
  rewriteStory: () => submitStory(true),
  restoreStory: () => {
    sessionStorage.removeItem(storyKey(storyId));
    $("storyFields").dataset.id = "";
    drawStories();
  },
  storySelection: () => returnToSelection(currentStory()),
  reviseBoard: () => returnToSelection(currentBoard()),
  confirmBoard: async id => {
    if ($("outlineEditor").classList.contains("dirty")) throw Error("请先按大纲重新编排，或撤销大纲修改");
    const project = p;
    id = await saveShotOrder(id);
    if (project !== p || boardId !== id) return;
    const task = await post(path() + "/storyboards/" + id + "/confirm");
    if (project !== p) return;
    following = editId = task.id;
    goto("edits");
    await refresh(true);
  },
  music: musicDialog,
  async saveMusic(_, button) {
    const volume = $("musicVolume");
    if (!volume.value || !volume.reportValidity()) throw Error("请输入 1 至 100 的音量");
    const file = $("musicFile").files[0];
    const mode = $("musicMode").value;
    const project = p;
    if (file) {
      if (file.size > 50 * 1024 ** 2) throw Error("音乐不能超过 50 MB");
      const data = new FormData();
      data.append("file", file);
      button.textContent = "正在导入音乐…";
      const url = "/api/v2/" + path() + "/music?mood=" + encodeURIComponent($("musicMood").value);
      const response = await fetch(url, { method: "POST", body: data }).finally(() => {
        button.textContent = "应用到下次剪辑";
      });
      if (!response.ok) throw Error((await response.json()).detail || "音乐导入失败");
      const track = await response.json();
      if (project !== p) return;
      space.music = [track, ...(space.music || []).filter(t => t.id !== track.id)];
    }
    musicMode = mode;
    musicVolume = +volume.value;
    musicLabel();
    $("modal").close();
    flash((file ? "音乐已导入。" : "") + (tab === "edits" ? "精剪时间线，点击「生成新版本」应用配乐。" : "配乐设置将在下次剪辑生效。"));
  },
  readiness: async () => {
    const { steps } = await window.ClipTalkApi.requestJson("/api/setup/status");
    const status = { ready: "就绪", required: "待配置", optional: "可选" };
    $("readiness").innerHTML = steps.map((s) =>
      `<p>${e(s.title)} · ${e(status[s.status])}<small>${e(s.detail)}</small></p>`).join("");
  },
  talknet: async () => {
    const { talknet } = await window.ClipTalkApi.requestJson("/api/capabilities/local");
    $("talknet").textContent = [talknet.label || talknet.status, talknet.detail].filter(Boolean).join(" · ");
  },
  testAgent: async () => {
    await window.ClipTalkApi.requestJson("/api/settings/agent/probe-effective", { method: "POST" });
    await reloadSettings("工具调用测试通过");
  },
  archive: async (cursor) => {
    const page = await window.ClipTalkApi.requestJson("/api/jobs?cursor=" + encodeURIComponent(cursor));
    modal("历史任务", "<p>可查看之前的单片任务。新剪辑请在项目中导入原片。</p>" +
      (page.jobs.map((j) => `<div class="block">${btn("archivedJob", j.filename || j.id, j.id)}
        <small>${e(j.stage || j.status)} · ${j.outputCount || 0} 个成片</small></div>`).join("") || "<p>暂无历史任务</p>") +
      (cursor ? btn("archive", "回到首页") : "") +
      (page.nextCursor ? btn("archive", "下一页", page.nextCursor) : ""));
  },
  archivedJob: async (id) => {
    const base = "/api/jobs/" + encodeURIComponent(id);
    const { job } = await window.ClipTalkApi.requestJson(base);
    if (!$("modal").open) return;
    modal(job.filename || "历史任务", `<p>${e(job.detail || job.stage || job.status)}</p>
      <video controls preload="metadata" src="${base}/source"></video>
      <div class="row"><a href="${base}/source" download>下载原片</a>${btn("archive", "返回历史任务")}</div>` +
      (job.outputs || []).filter((o) => o.filename && !o.previewOnly).map((o) =>
        `<p><a href="${base}/outputs/${encodeURIComponent(o.filename)}?download=1">下载成片 · ${e(o.filename)}</a></p>`).join(""));
  },
  new: () => projectDialog(true),
  project: () => projectDialog(!p),
  close: () => $("modal").close(),
  view: (id) => {
    selected = id;
    materialModule(1);
    drawCards();
    detail();
  },
  jump: (id, b) => {
    goto("materials");
    actions.view(id);
    play(id, +b.dataset.ms);
  },
  all: () => {
    skipped.clear();
    drawCards();
  },
  none: () => {
    skipped = new Set(space.cards.map((c) => c.id));
    drawCards();
  },
  select: (id) => selectDialog(card(id)),
  range: (id) =>
    selectDialog(
      card(selected),
      card(selected).shots.find((s) => s.id === id),
    ),
  redo: async (id) => {
    await post("assets/" + id + "/reanalyze");
    await refresh();
  },
  cancel: async (id) => {
    await post("tasks/" + id + "/cancel");
    await refresh();
  },
  retry: async (id) => {
    const task = await post("tasks/" + id + "/retry");
    if (task.kind === "story") storyId = task.id;
    if (task.kind === "storyboard") boardId = task.id;
    if (task.kind === "edit") following = task.id;
    await refresh();
  },
  library: async () => {
    const assets = (await api("assets")).filter((a) => !card(a.id));
    modal(
      "从全局库引用",
      assets.length
        ? assets
            .map(
              (a) => `<label class="card"><input type="checkbox" data-library="${a.id}">${e(a.name)}</label>`,
            )
            .join("") + btn("attach", "添加到项目", "", "accent")
        : "<p>没有其他可引用的原片</p>",
    );
  },
  attach: async () => {
    const ids = Array.from(document.querySelectorAll("[data-library]:checked"), (el) => el.dataset.library);
    await post(path() + "/batches", { assetIds: ids });
    $("modal").close();
    await refresh();
  },
  extract: async () => {
    const name = $("styleName").value.trim();
    if (!name || !refSelection.size) throw Error("请填写名称并选择分析完成的参考片");
    nextStyle = (await post("styles/extract", { name, assetIds: [...refSelection] })).id;
    await refresh();
  },
  reference: (id) => {
    const c = library.references.find((c) => c.id === id);
    modal(
      c.name,
      `<video controls src="/api/v2/assets/${id}/media"></video><p>${e(c.summary || c.task.message)}</p><small>${e(c.warnings?.join(" · "))}</small>`,
    );
  },
  toggle: (_,button) => {
    if ($("markdown").hidden) $("markdown").value = markdown();
    else writeRules(readRules());
    $("markdown").hidden = !$("markdown").hidden;
    $("visual").hidden = !$("visual").hidden;
    button.textContent = $("markdown").hidden ? "编辑 SKILL.md" : "可视化编辑";
  },
  download: () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([markdown()], { type: "text/markdown" }));
    a.download = "SKILL.md";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  },
  saveStyle: async () => {
    const s = await post("styles/" + styleId + "/versions", {
      rules: readRules(),
      name: $("versionName").value,
    });
    styleId = s.id;
    await refresh(true);
    flash("新版本已保存。旧项目仍引用原风格。");
  },
  use: async (id) => {
    if (!p) throw Error("请先创建项目");
    await useStyle(id);
    goto("materials");
  },
  copyPlan: () =>
    modal(
      "复制并重新匹配分镜",
      projects
        .filter((pr) => pr.id !== p)
        .map((pr) => btn("copyTo", pr.title, pr.id))
        .join(" ") || "<p>请先创建其他项目</p>",
    ),
  copyTo: async (id) => {
    await post("projects/" + id + "/copy-plan/" + planId);
    $("modal").close();
    await openProject(id);
  },
  edit: () => runEdit(),
  input: () => runEdit("input"),
  stylePriority: () => runEdit("style"),
  history: (id) => {
    editId = id;
    editModule(1);
    drawEdits(true);
  },
  fineCut: () => {
    const edit = space.edits.find(v => v.id === editId);
    $("review").pause();
    window.openFineCut(edit, card, space.project.targetMs, async (clips, reviewCuts) => {
      if (edit.id !== editId) throw Error("当前版本已切换，请返回原版本继续精剪");
      await runEdit("", clips, reviewCuts);
    });
  },
  phase: (ms) => {
    $("review").currentTime = Number(ms) / 1000;
    return $("review").play();
  },
  defaults: async (id) => {
    await api("settings/roles/" + id, "PUT", {});
    await reloadSettings();
  },
  probe: async (id) => {
    const r = await post("settings/probe/" + id);
    flash(`视觉测试${r.vision ? "通过" : "失败"}，文本测试${r.text ? "通过" : "失败"}`);
  },
};
document.addEventListener("click", async (ev) => {
  const b = ev.target.closest("[data-act],[data-tab]");
  if (!b) return;
  if (b.dataset.tab) {
    goto(b.dataset.tab);
    return;
  }
  b.disabled = true;
  try {
    await actions[b.dataset.act](b.dataset.id, b);
  } catch (err) {
    flash(err.message);
  } finally {
    b.disabled = false;
    if (b.id === "makeStory") b.disabled = space.tasks.some(t => t.kind === "story" && pending(t));
    if (["confirmStory", "rewriteStory"].includes(b.id)) updateStory();
    if (b.id === "resetOutline" || b.id === "applyOutline") updateOutline();
  }
});
document.addEventListener("change", async (ev) => {
  const t = ev.target,
    d = t.dataset;
  if (d.pick) {
    if (t.checked) skipped.delete(d.pick);
    else skipped.add(d.pick);
    drawCards();
  }
  if (d.ref) {
    if (t.checked) refSelection.add(d.ref);
    else refSelection.delete(d.ref);
  }
  if (d.mark) {
    const plan = space.plans.find((pl) => pl.id === planId);
    await api(`shooting-plans/${plan.id}/items/${d.mark}`, "PATCH", {
      status: t.value,
      revision: plan.revision,
    });
    await refresh();
  }
});
$("style").onchange = (ev) => useStyle(ev.target.value);
$("projects").onchange = (ev) => openProject(ev.target.value);
$("versions").onchange = (ev) => {
  styleId = ev.target.value;
  drawStyles(true);
};
$("plans").onchange = (ev) => {
  planId = ev.target.value;
  drawPlans(true);
};
$("groups").onchange = drawCards;
$("search").oninput = drawCards;
$("conditions").onsubmit = async (ev) => {
  ev.preventDefault();
  const conditions = formData(ev.target);
  config.gear = conditions;
  nextPlan = (await post(path() + "/shooting-plans", conditions)).id;
  await refresh();
};
for (const id of ["files", "refs"])
  $(id).onchange = (ev) => {
    const files = Array.from(ev.target.files);
    ev.target.value = "";
    upload(files, id === "refs");
  };
$("drop").ondragover = (ev) => {
  ev.preventDefault();
  $("drop").classList.add("over");
};
$("drop").ondragleave = () => $("drop").classList.remove("over");
$("drop").ondrop = (ev) => {
  ev.preventDefault();
  $("drop").classList.remove("over");
  upload(Array.from(ev.dataTransfer.files), false);
};
$("modal").onclose = () => $("dialogBody").replaceChildren();
window.addEventListener("unhandledrejection", (ev) => flash(ev.reason?.message || "操作未完成，请重试"));
async function initialize() {
  config = await api("settings/effective");
  drawSettings();
  await openProject(p);
}
initialize();
