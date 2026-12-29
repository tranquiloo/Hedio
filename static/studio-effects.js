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
    ${r.kind === "insert" ? `<div class="row">${btn("adjustCut",cut ? "调整或取消补镜" : "选择补镜",i)}
      ${!cut && r.query ? btn("sourceCut","按建议找素材 · "+e(r.query),i) : ""}</div>` : ""}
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
    ${btn("openFx", "调整补镜与特效", b.id, "accent")}</div>
    <p>${status}</p>
    <small>已安排 ${count} 段补镜 · 保留主线口播、字幕和时长。确认剪辑后生效。</small>
    <div class="bridgeRows">${rows.map((r,i)=>r.kind ? bridgeRow(b,r,i) : "").join("")}</div>
    </section>`;
}

function stockLinks(items) {
  return items.map(item=>`<div class="block"><strong>${e(item.name)}</strong> · CC0
    ${item.size ? (item.size/1048576).toFixed(1)+" MB" : ""}
    <div class="row"><a href="${e(item.source)}" target="_blank" rel="noreferrer">来源与授权</a>
    <a href="${e(item.url)}" target="_blank" rel="noreferrer">原视频 ↗</a>
    ${btn("getBridge","下载入库",item.id)}</div></div>`).join("");
}

function fxDialog(id, focus = 0) {
  const b = currentBoard();
  if (b?.id !== id) return;
  modal("补镜与特效", `<section id="fxEditor" data-board="${id}">
    <div class="row">${btn("suggestFx","一键采用导演特效")}${btn("clearFx","全部还原")}
    ${btn("saveFx","保存为新方案",id,"accent")}${btn("close","取消")}</div>
    <p>导演补镜沿用指定原片时段，可跨剪口。手选素材覆盖本镜开头，最长为本镜的 60%。</p>
    <div class="fxShots">${b.clips.map((c,i)=>{
      const r = b.continuity?.[i] || {};
      const source = c.broll ? "original" : c.bridgeId || "";
      const duration = c.bridgeId ? c.bridgeMs : Math.max(400,Math.min(2000,Math.round((r.durationMs||800)/400)*400));
      return `<div class="fxShot"><div class="row"><strong>${i ? i+" → "+(i+1) : "开场"} · ${clock(c.timelineStartMs)}</strong>
        ${e(b.descriptions[i].name)} ${btn("findBridge","找空镜",i)}</div>
        <p>${r.kind ? "AI 审片" : "基础规则"} · ${e(r.reason)} · 特效建议${e(treatments[r.effect] || "直切")}</p>
        <small>${e(r.suggestion || "")}</small>
        ${r.match ? `<p>导演补镜 · ${e(card(r.match.assetId)?.name)} · ${clock(r.match.startMs)} – ${clock(r.match.endMs)}</p>` : ""}
        <div class="fxFields"><select aria-label="特效" class="fxType">${Object.entries(treatments).map(([k,v])=>opt(k,v,c.effect)).join("")}</select>
        <select aria-label="空镜" class="fxBridge">${opt("","不用补镜",source)}${r.match ? opt("original","导演选取的原片",source) : ""}${(space.bridges||[]).map(v=>opt(v.id,v.name,c.bridgeId)).join("")}</select>
        <select aria-label="覆盖时长" class="fxTime" ${c.broll ? "disabled" : ""}>${[400,800,1200,1600,2000].map(t=>opt(t,t/1000+" 秒",duration)).join("")}</select></div></div>`;
    }).join("")}</div>
    <div id="fxStock"></div></section>`);
  $("fxEditor").addEventListener("change",ev=>{
    if(ev.target.matches(".fxBridge")) {
      ev.target.closest(".fxShot").querySelector(".fxTime").disabled = ev.target.value === "original";
      findBridge([...document.querySelectorAll(".fxBridge")].indexOf(ev.target));
    }
  });
  findBridge(focus);
  const row = document.querySelectorAll(".fxShot")[focus];
  row.parentNode.scrollTop = row.offsetTop - row.parentNode.firstElementChild.offsetTop;
}

function showBridge(id) {
  const item = space.bridges.find(v=>v.id===id);
  $("fxPreview").innerHTML = `<video controls muted playsinline src="/api/v2/${path()}/bridges/${id}"></video>
    <p>${e(item.name)} · ${e(item.license)} ${item.source ? `<a href="${e(item.source)}" target="_blank" rel="noreferrer">来源</a>` : ""}</p>`;
}

function findBridge(i) {
  const note = currentBoard().continuity?.[i];
  const term = note?.query || "";
  $("fxStock").dataset.shot = i;
  $("fxStock").innerHTML = `<h3>镜头 ${+i+1} · 转场素材库</h3><p>${e(note?.suggestion)}</p>
    <div class="row"><input type="file" id="bridgeFile" accept=".mov,.mp4,.webm,.ogv,.m4v">${btn("uploadBridge","本地导入")}</div>
    <small>仅保存开头 6 秒静音画面，单个文件不超过 64 MB。入库后在上方选择使用。</small>
    <div id="fxPreview"></div>
    <div class="row"><input id="stockTerm" aria-label="空镜关键词" maxlength="60" value="${e(term)}">
    ${btn("searchStock","搜 Commons · CC0")}
    <a target="_blank" rel="noreferrer" href="https://www.pexels.com/search/videos/${encodeURIComponent(term)}/">Pexels ↗</a>
    <a target="_blank" rel="noreferrer" href="https://mixkit.co/free-stock-video/transition/">Mixkit 转场 ↗</a></div>
    <small>外站素材请核对单条授权。在线搜索仅发送搜索词。</small>
    <div id="stockResults"></div><h4>精选空镜</h4>
    ${stockLinks(Object.entries(space.stockPicks||{}).map(([id,v])=>({id,...v})).sort(a=>a.id===term?-1:1))}`;
  const selected = document.querySelectorAll(".fxBridge")[i].value;
  if (selected && selected !== "original") showBridge(selected);
  if (+i) $("fxStock").scrollIntoView({block:"start"});
}

async function addBridge(stock, button) {
  const project = p, root = $("fxEditor"), label = button.textContent;
  const target = $("fxStock").dataset.shot;
  button.textContent = "正在入库…";
  try {
    let item;
    if(stock) item = await post(path()+"/bridges/"+stock);
    else {
      const file = $("bridgeFile").files[0];
      if (!file || file.size > 64*1024*1024) throw Error("请选择 64 MB 内的视频");
      const data = new FormData();
      data.append("file",file);
      const res = await fetch("/api/v2/"+path()+"/bridges",{method:"POST",body:data});
      if(!res.ok) throw Error((await res.json()).detail || "导入失败");
      item = await res.json();
    }
    if(project !== p) return;
    if (!space.bridges.some(v=>v.id===item.id)) space.bridges.unshift(item);
    if(!root.isConnected) return;
    root.querySelectorAll(".fxBridge").forEach(s=>s.add(new Option(item.name,item.id),1));
    if ($("fxStock").dataset.shot === target) {
      const select = root.querySelectorAll(".fxBridge")[target];
      select.value = item.id;
      select.closest(".fxShot").querySelector(".fxTime").disabled = false;
      showBridge(item.id);
      $("dialogError").textContent = "已入库并选中镜头 " + (+target+1) + "，保存为新方案后生效。";
    }
  } finally { button.textContent = label; }
}
