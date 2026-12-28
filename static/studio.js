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
  editing: "剪辑规划",
  review: "成片复核",
};
const policy = { normal: "可选", must: "必用", prefer: "优先", ban: "禁用" };
const pending = (t) => t && ["queued", "running"].includes(t.state);
let following = "",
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
  styleId = "",
  draft = [];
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
function goto(name) {
  if (name === "model-settings") name = "settings";
  if (name === "settings") connections.load();
  $("player").pause();
  $("review").pause();
  tab = ["materials", "styles", "director", "edits", "settings"].includes(name) ? name : "materials";
  history.replaceState(null, "", "#" + tab);
  document.querySelectorAll("main>section").forEach((el) => (el.hidden = el.id !== tab));
  document
    .querySelectorAll("nav button")
    .forEach((el) => el.classList.toggle("active", el.dataset.tab === tab));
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
    $("tips").innerHTML = space.suggestions.map((t) => `<p>${e(t)}</p>`).join("");
    $("context").textContent =
      `${space.project.title} · ${space.project.aspect} · ${space.project.targetMs / 1000} 秒 · ${currentStyle()?.name || "自由创作"}`;
    const group = $("groups").value;
    $("groups").innerHTML =
      opt("", "全部分组", group) + space.relations.map((r, i) => opt(String(i), r.label, group)).join("");
    if (!card(selected)) selected = space.cards[0]?.id || "";
    drawCards();
    detail();
    drawPlans(force);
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
      <div><strong>${e(c.name)}</strong><small>${e(status)}</small><small>${e(ref ? "" : policy[c.policy])} ${e(c.summary)}</small></div></button>
    ${ref && !working ? btn("redo", "重试", c.id) : ""}</div>`;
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
  $("selection").textContent =
    `已选 ${chosen.length} 条 · 必用 ${chosen.filter((c) => c.policy === "must").length} · 优先 ${chosen.filter((c) => c.policy === "prefer").length} · 禁用 ${space.cards.filter((c) => c.policy === "ban").length}　/　${space.project.aspect}　${space.project.targetMs / 1000} 秒`;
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
  $("detail").innerHTML =
    `<div class="row"><h2>素材信息</h2>${pending(c.task) ? btn("cancel", "取消分析", c.task.id) : btn("redo", "重新分析", c.id)}</div>
    <small>${e(c.task.message)} · ${e(c.audio)}</small>
    <p class="warn">${e(c.warnings?.join(" · "))}</p>
    ${
      c.durationMs
        ? `<span class="chip">${e(policy[c.policy])} ${clock(c.startMs || 0)} – ${clock(c.endMs || c.durationMs)}</span>
    ${btn("select", "选段与修正", c.id)}
    <p>${e(c.summary || "等待内容摘要")}</p>
    ${c.mood ? `<span class="chip">${e(c.mood)}</span>` : ""}
    <details open><summary>对白 · ${c.lines.length}</summary>${c.lines.map((l) => `<div class="block">${jump(c.id, l.startMs)}${e(l.text)}<small>${e([l.speaker, l.emotion, ...l.events].filter(Boolean).join(" · "))}</small></div>`).join("") || `<p>${e(c.audio)}</p>`}</details>
    <details open><summary>镜头与用途 · ${shots.length}</summary>${shots
      .map(
        (s) => `<div class="block">
      ${jump(c.id, s.startMs)}<small>${e([s.scale, s.camera, s.light, s.scene, s.subject].filter(Boolean).join(" · "))}</small>
      <p>${e([s.action, s.mood, s.evidence].filter(Boolean).join(" · "))}</p>
      ${s.use ? `<strong>${e(s.use)}</strong>` : ""}<small>${e(s.pair)}</small>
      <small class="warn">${e(s.quality || s.exposure)}</small>${btn("range", "使用此范围", s.id)}</div>`,
      )
      .join("")}</details>`
        : ""
    }`;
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
    `<p>${s.samples.map((m) => `${e(m.name)} · ${m.count} 镜头 · 平均 ${(m.meanMs / 1000).toFixed(2)} 秒`).join("<br>")}</p>
    <label>名称<input id="versionName" value="${e(s.name)}"></label>
    <div class="row">${btn("toggle", "切换可视化 / SKILL.md")}${btn("use", "应用到当前项目", s.id)}</div>
    <div id="visual"><label>典型镜头长度（毫秒）<input type="number" min="150" max="600000" id="pace"></label>
    <div class="cols">${Object.keys(s.rules.dimensions)
      .map((k) => `<label>${e(k)}<textarea data-rule="${e(k)}" rows="2"></textarea></label>`)
      .join("")}</div>
    <label>差异与补充说明<textarea id="notes"></textarea></label></div>
    <textarea aria-label="SKILL.md" hidden id="markdown"></textarea>
    <div class="row">${btn("download", "下载 SKILL.md")}${btn("saveStyle", "保存新版本", "", "accent")}</div>`;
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
    ${btn("copyPlan", "复制方案到其他项目", plan.id)}
    ${plan.items
      .map(
        (
          item,
          i,
        ) => `<div class="block"><div class="row"><h3>${String(i + 1).padStart(2, "0")}　${e(item.title)}</h3>
    <select aria-label="分镜 ${i + 1} 状态" data-mark="${item.id}">${["待拍", "待复核", "建议补拍", "已完成", "自动匹配"].map((x) => opt(x, x, item.status)).join("")}</select></div>
    <small>${item.manual ? "手动确认 · " : ""}${e(item.priority)} ${e(item.scale)} · 建议录制 ${item.seconds} 秒</small><p>${e(item.method)}</p>
    ${item.matches.map((m) => `${jump(m.assetId, m.startMs)} ${e(card(m.assetId)?.name)} <small>${e(m.issue)}</small>`).join("")}</div>`,
      )
      .join("")}`;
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
  if (!edit) {
    $("timeline").innerHTML = "<p>在素材工作区选择原片，输入要求后点击「开始剪辑」。</p>";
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
    <a class="button" href="${url}?download=true">导出 MP4</a><a href="${url}?download=true&subtitles=true">下载字幕</a></div>
    <small>规划来源 · ${e(edit.planner || "本地")}</small>
    <p>成片情绪 · ${e(edit.soundtrack?.mood || "未识别")}　配乐 · ${edit.soundtrack?.track ? e(edit.soundtrack.track.name) + "（" + edit.soundtrack.volume + "%）" : "仅原声"}</p>
    ${edit.findings.map((t) => `<p>${e(t)}</p>`).join("")}
    <h3>精剪时间线</h3><small>修改原片起止秒数或调整顺序，生成新版本后查看效果。</small><div id="tracks"></div>
    <div class="row">${btn("reset", "撤销本次调整")}${btn("rerender", "生成新版本", "", "accent")}</div>`;
  draft = edit.clips.map((c) => ({ ...c }));
  drawTracks();
}
function drawTracks() {
  $("tracks").innerHTML = draft
    .map(
      (clip, i) => `<div class="block">
    <div class="row"><strong>${i + 1}　${e(card(clip.assetId)?.name)}</strong>${jump(clip.assetId, clip.startMs)}
    ${btn("up", "上移", i)}${btn("down", "下移", i)}${btn("remove", "移除", i)}</div>
    <small>${e(clip.reason)}</small><div class="cols">${["startMs", "endMs"].map((k, j) => `<label>${j ? "结束" : "起点"}（秒）<input type="number" min="0" step=".001" data-index="${i}" data-time="${k}" value="${clip[k] / 1000}"></label>`).join("")}</div></div>`,
    )
    .join("");
}
async function runEdit(decision = "", manual = false) {
  const goal = manual ? space.edits.find((x) => x.id === editId).goal : $("goal").value.trim();
  if (!goal) throw Error("先输入这次想剪出的内容");
  const body = { goal, decision, revision: space.project.revision, music: musicMode, volume: musicVolume };
  if (manual) body.clips = draft;
  else body.assetIds = space.cards.filter((c) => !skipped.has(c.id)).map((c) => c.id);
  try {
    const task = await post(path() + "/edits", body);
    editId = task.id;
    following = task.id;
    if ($("modal").open) $("modal").close();
    goto("edits");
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
    `<p class="note">${config.agent ? "已通过工具调用测试，自动剪辑将优先使用 Agent。" : "未验证 Agent，自动剪辑使用规划模型。"} 单独填写剪辑规划模型 ID 时使用该模型。模型不可用时按本地规则生成样片。</p>` +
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
    `分析使用 ${config.roles.material.vision || "本地能力"} · 已配置外部模型时，抽帧与转写文本可能发送到对应服务并产生费用。`;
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
const actions = {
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
    flash((file ? "音乐已导入。" : "") + (tab === "edits" ? "点击「生成新版本」应用配乐。" : "配乐设置将在下次剪辑生效。"));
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
    await post("tasks/" + id + "/retry");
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
  toggle: () => {
    if ($("markdown").hidden) $("markdown").value = markdown();
    else writeRules(readRules());
    $("markdown").hidden = !$("markdown").hidden;
    $("visual").hidden = !$("visual").hidden;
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
    drawEdits(true);
  },
  up: (id) => {
    if (+id > 0) draft.splice(+id - 1, 0, draft.splice(+id, 1)[0]);
    drawTracks();
  },
  down: (id) => {
    if (+id < draft.length - 1) draft.splice(+id + 1, 0, draft.splice(+id, 1)[0]);
    drawTracks();
  },
  remove: (id) => {
    draft.splice(+id, 1);
    drawTracks();
  },
  reset: () => drawEdits(true),
  rerender: () => runEdit("", true),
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
  if (d.time) draft[+d.index][d.time] = Math.round(+t.value * 1000);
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
