const treatments = {none:"原画直切", push:"缓慢推近", punch:"节拍冲击", crop:"近景裁切",
  dip:"淡黑过渡", blur:"虚焦入画", warm:"暖色增艳", cool:"冷色低饱和"};

function bridgeRow(b, r, i) {
  const c = b.clips[i], cut = r.match;
  const label = r.kind === "speech" ? "需要补充口播" : r.kind === "keep" ? "保留原画"
    : c.bridgeId ? "已选素材库画面" : c.broll ? "已配原片" : cut ? "可用原片" : "缺少画面";
  const place = r.gapMs == null ? "跨原片" : r.gapMs > 0 ? "同一原片跳过 " + (r.gapMs/1000).toFixed(2) + " 秒"
    : r.gapMs < 0 ? "同一原片倒序或重叠" : "同一原片连续";
  const quote = [r.before,r.after].map((s,k)=>s ? "「"+e(s)+"」" : e(b.descriptions[i+k-1].scene || "无对白"));
  return `<details class="bridgeRow" ${r.kind !== "keep" ? "open" : ""}>
    <summary><strong>${clock(c.timelineStartMs)}　镜头 ${i} → ${i+1}</strong> · ${place} · ${label}</summary>
    <p class="bridgeWords">${quote.join(" → ")}</p><p>${e(r.reason)}</p>
    ${r.skipped && r.kind === "speech" ? `<p>被剪去的原话节选 · 「${e(r.skipped)}」</p>
      ${btn("previewGap","▶ 回听被剪去的原片",i,"time")}` : ""}
    ${r.suggestion ? `<p><strong>${r.kind==="speech" ? "原声建议" : "补镜设计"}</strong>　${e(r.suggestion)}</p>` : ""}
    ${cut ? `<p>${e(r.visual)}</p><div class="row">
      ${btn("previewBroll","▶ "+e(card(cut.assetId)?.name)+" · "+clock(cut.startMs)+" – "+clock(cut.endMs),i,"time")}
      <small>成片 ${clock(c.timelineStartMs-cut.leadMs)} – ${clock(c.timelineStartMs-cut.leadMs+cut.endMs-cut.startMs)}</small></div>` : ""}
    ${r.kind === "insert" ? `<div class="row">${btn("adjustCut",cut || c.bridgeId ? "调整或取消补镜" : "查看补镜候选",i)}</div>` : ""}
  </details>`;
}

function cutPanel(b, stale) {
  if (stale) return "";
  if (b.order) return "<p>顺序已改变，可先保存再让 AI 复查新剪口。前后镜头配对改变时会移除对应补镜。</p>";
  const review = b.bridgeReview, rows = b.continuity || [];
  const count = b.clips.filter(c => c.broll || c.bridgeId).length;
  const status = !review ? "当前方案还没有按口播和画面检查剪口。"
    : review.total === 0 ? "当前没有需要检查的剪口。"
    : `AI 已检查 ${review.reviewed} / ${review.total} 个剪口${review.total !== review.reviewed ? "。部分剪口没有有效模型结果，请重试或检查剪辑规划模型。" : ""}`;
  return `<section class="block bridgePlan"><div class="row"><h2>导演补镜</h2>
    ${b.clips.length > 1 ? btn("connectCuts",review ? "AI 重新检查剪口" : "AI 分析剪口",b.id) : ""}
    ${btn("openFx", "补镜与特效", b.id, "accent")}</div>
    <p>${status}</p>
    <small>补镜 ${count} 段 · 确认剪辑后生效，口播、字幕和时长不变。</small>
    <div class="bridgeRows">${rows.map((r,i)=>r.kind ? bridgeRow(b,r,i) : "").join("")}</div>
    </section>`;
}

function fxDialog(id, focus) {
  const b = currentBoard();
  if (b?.id !== id) return;
  if (focus == null) {
    const missing = b.clips.findIndex((c,i)=>b.continuity?.[i]?.kind === "insert" &&
      !c.broll && !c.bridgeId && !b.continuity[i].match && card(c.assetId)?.policy !== "must");
    focus = Math.max(0,missing);
  }
  modal("补镜与特效", `<section id="fxEditor" data-board="${id}">
    <div class="row">${btn("suggestFx","采用导演特效")}${btn("clearFx","清除补镜与特效")}
    ${btn("saveFx","保存为新方案",id,"accent")}${btn("close","取消")}</div>
    <p>原片补镜可跨剪口。素材库补镜从本镜开头覆盖，最长占 60%。</p>
    <div class="fxShots">${b.clips.map((c,i)=>{
      const r = b.continuity?.[i] || {};
      const source = c.broll ? "original" : c.bridgeId || "";
      const duration = c.bridgeId ? c.bridgeMs : Math.max(400,Math.min(2000,Math.round((r.durationMs||800)/400)*400));
      return `<div class="fxShot"><div class="row"><strong>${i ? i+" → "+(i+1) : "开场"} · ${clock(c.timelineStartMs)}</strong>
        ${e(b.descriptions[i].name)} ${btn("findBridge","查看候选",i)}</div>
        <p>${r.kind ? "AI 审片" : "基础规则"} · ${e(r.reason)} · 特效建议${e(treatments[r.effect] || "直切")}</p>
        <small>${e(r.suggestion || "")}</small>
        ${r.match ? `<p>导演补镜 · ${e(card(r.match.assetId)?.name)} · ${clock(r.match.startMs)} – ${clock(r.match.endMs)}</p>` : ""}
        <small class="autoStatus" role="status"></small>
        <div class="fxFields"><select aria-label="特效" class="fxType">${Object.entries(treatments).map(([k,v])=>opt(k,v,c.effect)).join("")}</select>
        <select aria-label="空镜" class="fxBridge">${opt("","不用补镜",source)}${r.match ? opt("original","导演选取的原片",source) : ""}${(space.bridges||[]).map(v=>opt(v.id,v.name,c.bridgeId)).join("")}</select>
        <select aria-label="覆盖时长" class="fxTime" ${c.broll ? "disabled" : ""}>${[400,800,1200,1600,2000].map(t=>opt(t,t/1000+" 秒",duration)).join("")}</select></div></div>`;
    }).join("")}</div>
    <div id="fxStock"></div></section>`);
  $("fxEditor").addEventListener("change",ev=>{
    if(ev.target.matches(".fxBridge")) {

      ev.target.closest(".fxShot").querySelector(".autoStatus").textContent = "";
      ev.target.closest(".fxShot").querySelector(".fxTime").disabled = ev.target.value === "original";
      findBridge([...document.querySelectorAll(".fxBridge")].indexOf(ev.target),false);
    }
  });
  findBridge(focus);
  const row = document.querySelectorAll(".fxShot")[focus];
  row.parentNode.scrollTop = row.offsetTop - row.parentNode.firstElementChild.offsetTop;
}

// Only fixed, generic search terms leave the browser during automatic matching.
const bridgeTopics = [
  [/舞台灯|灯光秀|stage lights?|spotlight/i,"stage lights"],
  [/演唱会|音乐节|concert/i,"concert"],
  [/观众|人群|crowd/i,"crowd"], [/烟花|fireworks/i,"fireworks"],
  [/日落|黄昏|夕阳|sunset/i,"sunset"], [/日出|sunrise/i,"sunrise"],
  [/花朵|花瓣|花海|鲜花|花园|flowers?|blossom/i,"flowers"],
  [/树叶|叶片|leaves|foliage/i,"leaves"], [/森林|树林|forest/i,"forest"],
  [/公园|park\b/i,"park"], [/雨滴|下雨|rain/i,"rain"],
  [/海浪|海边|海岸|ocean|waves|beach/i,"ocean waves"],
  [/湖|河|水面|波纹|倒影|water|lake|river/i,"water"],
  [/山峰|山脉|mountain/i,"mountains"], [/云层|云朵|clouds?/i,"clouds"],
  [/夜景|city lights/i,"city lights"], [/街道|街景|街头|street/i,"street"],
  [/车流|traffic/i,"traffic"], [/城市|建筑|city\b/i,"city"],
  [/火车|列车|train\b/i,"train"], [/咖啡|coffee/i,"coffee"], [/茶|tea\b/i,"tea"],
  [/相机|快门|camera/i,"camera"], [/脚步|步行|散步|walking/i,"walking"],
  [/婚礼|wedding/i,"wedding"], [/雪景|下雪|snow/i,"snow"],
  [/延时|time.?lapse/i,"timelapse"], [/光斑|bokeh/i,"bokeh"]
];

function bridgeKeyword(board,i) {
  const r = board.continuity?.[i] || {};
  const topic = text => bridgeTopics.find(([regex])=>regex.test(text || ""))?.[1];
  const theme = topic(board.goal) || topic(board.outline) || topic(board.direction?.concept);
  const scene = topic(board.descriptions[i]?.scene) || topic(board.descriptions[i-1]?.scene);
  // "clouds" is the rule engine's generic fallback, even for unrelated scenes.
  if (!r.kind && r.query === "clouds") return scene || theme || "clouds";
  return topic(r.query) || topic(r.suggestion) || scene || theme || "";
}

function eligibleStock(item) {
  return item?.license === "CC0" && /^https:\/\/commons\.wikimedia\.org\/wiki\/File(?::|%3A)/i.test(item.source)
    && /^https:\/\/upload\.wikimedia\.org\/wikipedia\/commons\//.test(item.url);
}

function bridgeCredit(item) {
  return eligibleStock(item)
    ? '<a target="_blank" rel="noreferrer" href="'+e(item.source)+'">Wikimedia Commons ↗</a> · '+
      '<a target="_blank" rel="noreferrer" href="https://creativecommons.org/publicdomain/zero/1.0/">CC0 1.0 ↗</a>'
    : e(item.license || "授权未知") + (item.source?.startsWith("https://")
      ? ' · <a target="_blank" rel="noreferrer" href="'+e(item.source)+'">来源 ↗</a>' : "");
}

function bridgeVideo(item) {
  return '<video controls muted playsinline preload="metadata" aria-label="'+e(item.name)+
    '" src="/api/v2/'+path()+'/bridges/'+encodeURIComponent(item.id)+'"></video>';
}

function showBridge(id) {
  const item = space.bridges?.find(v=>v.id===id);
  if (!item) return;
  $("fxPreview").innerHTML = '<strong>当前补镜 · '+e(item.name)+'</strong>'+bridgeVideo(item)+
    '<small>'+bridgeCredit(item)+'</small>';
  $("fxPreview").querySelector("video").onerror = () => {
    $("fxPreview").querySelector("strong").textContent = "当前补镜无法预览，请检查文件或替换";
  };
}

function findBridge(i,automatic=true) {
  const b = currentBoard(), note = b.continuity?.[i] || {}, term = bridgeKeyword(b,i);
  const root = $("fxEditor"), panel = $("fxStock");
  const select = root.querySelectorAll(".fxBridge")[i];
  const protectedShot = ["keep","speech"].includes(note.kind) || card(b.clips[i].assetId)?.policy==="must";
  panel.dataset.shot = i;
  root.querySelectorAll(".fxShot").forEach((row,n)=>row.classList.toggle("fxActive",n===i));
  $("dialogError").textContent = "";
  panel.innerHTML = `<h3>镜头 ${i+1} · 补镜候选</h3>
    <p>${e(note.suggestion || note.reason)}</p>
    <div class="row stockSearch">
      <input id="stockTerm" aria-label="空镜关键词" maxlength="60" placeholder="输入通用关键词" value="${e(term)}">
      ${btn("searchStock","搜索并下载")}</div>
    <small>仅向 Commons 发送关键词 · CC0 · 每条最多 64 MB，保留前 6 秒静音画面</small>
    <div id="stockResults"></div>
    <details><summary>本地导入并替换</summary>
      <input type="file" id="bridgeFile" accept=".mov,.mp4,.webm,.ogv,.m4v">
      ${btn("uploadBridge","导入并使用")}</details>
    <div id="fxPreview"></div>`;
  if (select.value && select.value !== "original") showBridge(select.value);
  if (automatic && term && !protectedShot) loadCandidates(term);
  else $("stockResults").textContent = !automatic ? "已保留当前选择，可重新搜索。" : protectedShot
    ? "此镜建议保留原画或补充原声，未自动下载。可手动搜索替换。" : "未识别主题，请输入通用关键词或本地导入。";
  if (i && matchMedia("(max-width: 899px)").matches) panel.scrollIntoView({block:"start"});
}

const stockDownloads = new Map();
async function downloadCandidate(item) {
  const cached = space.bridges?.find(v=>v.url===item.url && eligibleStock(v));
  if (cached) return cached;
  const url = path()+"/bridges/"+item.id;
  if (!stockDownloads.has(url)) {
    stockDownloads.set(url,post(url).finally(()=>stockDownloads.delete(url)));
  }
  const saved = await stockDownloads.get(url);
  if (!saved?.id || saved.project !== p || !eligibleStock(saved) || saved.url !== item.url)
    throw Error("下载结果或授权信息不一致");
  return saved;
}

function registerBridge(root,item) {
  space.bridges ||= [];
  if (!space.bridges.some(v=>v.id===item.id)) space.bridges.unshift(item);
  root.querySelectorAll(".fxBridge").forEach(s=>{
    if (![...s.options].some(o=>o.value===item.id)) s.add(new Option(item.name,item.id),1);
  });
}

function validEditor(root,project) {
  return root.isConnected && $("modal").open && p === project && root.dataset.board === boardId;
}

async function loadCandidates(term) {
  const project = p, root = $("fxEditor"), shot = $("fxStock").dataset.shot;
  const results = $("stockResults");
  results.innerHTML = '<p role="status"></p><div class="stockGrid"></div>';
  const status = results.firstElementChild, grid = results.lastElementChild;
  const active = () => validEditor(root,project) && status.isConnected;
  if (!term) { status.textContent = "请输入搜索关键词。"; return; }
  status.textContent = "正在搜索「"+term+"」…";
  let items;
  try {
    items = await api("stock?q="+encodeURIComponent(term));
    if (!Array.isArray(items)) throw Error();
  } catch {
    if (active()) status.textContent = "Commons 搜索失败，请稍后重试或本地导入。";
    return;
  }
  const seen = new Set();
  let count = 0, failed = 0;
  for (const item of items) {
    if (!active() || count===3) break;
    if (!eligibleStock(item) || !/^\d{1,12}$/.test(item.id) || seen.has(item.url)) continue;
    seen.add(item.url);
    status.textContent = "正在准备候选 · 已就绪 "+count+" 条";
    let saved;
    try { saved = await downloadCandidate(item); }
    catch { failed++; continue; }
    if (!active()) return;
    registerBridge(root,saved);
    const tile = document.createElement("article");
    tile.innerHTML = `${bridgeVideo(saved)}<strong>${e(saved.name)}</strong>
      <small>${bridgeCredit(saved)}</small>
      ${btn("chooseBridge","用于镜头 "+(+shot+1),saved.id)}`;
    const video = tile.querySelector("video"), button = tile.querySelector("button");
    button.dataset.shot = shot;
    button.disabled = true;
    video.onloadedmetadata = () => { button.disabled = false; };
    video.onerror = () => {
      button.disabled = true;
      button.textContent = "预览失败，请重新搜索";
      saved.previewFailed = true;
    };
    grid.append(tile);
    count++;
  }
  if (!active()) return;
  status.textContent = count ? (count < 3 ? "仅有 "+count+" 条可用候选" : "候选 3 条") + " · 选择后加入镜头" + (failed ? " · "+failed+" 条下载或授权校验失败" : "")
    : failed ? "候选下载或授权校验全部失败，请稍后重试或本地导入。"
    : "未找到相关的 CC0 视频，请换关键词或本地导入。";
}

function applyBridge(root,shot,item) {
  const select = root.querySelectorAll(".fxBridge")[shot];
  select.value = item.id;
  const row = select.closest(".fxShot");
  row.querySelector(".fxTime").disabled = false;
  row.querySelector(".autoStatus").textContent = "已选 · "+item.name+"（待保存）";
  showBridge(item.id);
  $("dialogError").textContent = "已加入镜头 "+(+shot+1)+"，请保存为新方案。";
}

function chooseBridge(id,button) {
  const root = $("fxEditor"), shot = button.dataset.shot;
  const item = space.bridges.find(v=>v.id===id);
  if (!item || !root.contains(button) || root.dataset.board!==boardId || $("fxStock").dataset.shot!==shot)
    throw Error("镜头已切换，请重新选择");
  applyBridge(root,shot,item);
}

async function importLocalBridge(button) {
  const root = $("fxEditor"), shot = $("fxStock").dataset.shot, project = p;
  const file = $("bridgeFile").files[0];
  if (!file || file.size > 64*1024*1024) throw Error("请选择 64 MB 内的视频");
  const data = new FormData();
  data.append("file",file,file.name);
  button.textContent = "正在导入…";
  try {
    const res = await fetch("/api/v2/"+path()+"/bridges",{method:"POST",body:data});
    const item = await res.json();
    if (!res.ok || !item.id) throw Error(item.detail || "导入失败");
    if (!validEditor(root,project)) return;
    registerBridge(root,item);
    if (button.isConnected && $("fxStock").dataset.shot===shot) applyBridge(root,shot,item);
    else flash("已导入素材库，镜头已切换，未替换。");
  } finally { button.textContent = "导入并使用"; }
}
