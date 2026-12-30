"use strict";

(() => {
  const drafts = new Map();
  const length = c => c.endMs - c.startMs;
  const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
  const time = ms => Math.floor(ms / 60000) + ":" + (ms % 60000 / 1000).toFixed(3).padStart(6, "0");

  window.openFineCut = (edit, card, target, submit) => {
    const panel = document.createElement("dialog");
    panel.id = "fineCut";
    panel.setAttribute("aria-label", "精剪时间线");
    panel.innerHTML = `
      <div class="fc-bar">
        <button id="back">‹ 返回成片</button><strong>精剪时间线</strong>
        <small id="status" role="status"></small>
        <button id="reviewCuts">AI 检查剪口</button><button id="save">生成新版本</button>
      </div>
      <div class="fc-stage">
        <video playsinline preload="auto"></video>
        <div class="fc-info">
          <small id="index"></small><strong id="name"></strong>
          <div class="fc-fields">
            <label>原片入点 / 秒<input id="startMs" type="number" step=".001"></label>
            <label>原片出点 / 秒<input id="endMs" type="number" step=".001"></label>
          </div>
          <small id="range"></small><p id="reason"></p>
          <details><summary>操作与快捷键</summary><small>拖片段排序，拖两端裁剪。拖刻度或播放头预览。空格播放，S 分割，Delete 删除。</small></details>
          <p>草稿仅保留在本页。直接生成会移除剪口已变的原片补镜。</p><details><summary>预览与生成规则</summary><p>AI 检查后返回导演方案，保留顺序和裁切点。预览沿用成片音频，延长部分用原片。生成时重新合成配乐和字幕。</p></details>
        </div>
      </div>
      <div class="fc-bar">
        <button id="toggle">▶ 播放</button><output id="clock"></output>
        <button id="undo" title="Ctrl+Z">↶ 撤销</button><button id="redo" title="Ctrl+Shift+Z">↷ 重做</button>
        <button id="split">分割</button><button id="del">删除</button><button id="reset">还原全部</button>
        <label class="fc-zoom">缩放<input type="range" min="0" max="100" value="18"></label><button id="fit">适应</button>
      </div>
      <div class="fc-scroll">
        <div class="fc-lane">
          <div class="fc-ruler"></div><div class="fc-track"></div>
          <div class="fc-head"></div><div class="fc-drop" hidden></div>
        </div>
      </div>`;
    document.body.append(panel);
    panel.showModal();
    const q = selector => panel.querySelector(selector);
    const id = key => q("#" + key);
    const video = q("video"), scroll = q(".fc-scroll"), lane = q(".fc-lane");
    const track = q(".fc-track"), ruler = q(".fc-ruler"), marker = q(".fc-drop");
    const zoom = q(".fc-zoom input");
    const movie = "/api/v2/edits/" + edit.id + "/media";
    // Keep a reference to the original rendered interval through splits and moves.
    const original = edit.clips.map((c, origin) => ({ ...c, origin }));
    const undo = [], redo = [];
    const initialDuration = original.reduce((sum, c) => sum + length(c), 0);
    let clips = drafts.get(edit.id) || original, pos = 0, active = 0;
    let scale, starts, total, drag, frame, playing = false, saving = false;
    const clip = () => clips[active];
    const locked = () => card(clip().assetId)?.policy === "must";
    function bounds(c) {
      const src = card(c.assetId);
      let low = src?.startMs || 0, high = src?.endMs || src?.durationMs || c.endMs;
      for (const [a, b] of src?.exclude || []) {
        if (b <= c.startMs) low = Math.max(low, b);
        if (a >= c.endMs) high = Math.min(high, a);
      }
      return [low, high];
    }
    function calculate() {
      total = 0;
      starts = clips.map(c => {
        const start = total;
        total += length(c);
        return start;
      });
    }
    function status() {
      id("save").disabled = saving || total > target;
      id("reviewCuts").disabled = saving || total > target || clips.length < 2;
      id("status").textContent = saving ? "正在提交…" : total > target
        ? "超出目标 " + ((total - target) / 1000).toFixed(3) + " 秒，请缩短片段"
        : "共 " + clips.length + " 镜 · 目标 " + target / 1000 + " 秒";
    }
    function inspect() {
      const c = clip(), [lo, hi] = bounds(c);
      id("index").textContent = "镜头 " + (active + 1) + " / " + clips.length + "　·　" + time(length(c));
      id("name").textContent = card(c.assetId)?.name || "原片不可用";
      id("reason").textContent = c.reason || "";
      id("range").textContent = locked() ? "必用镜头，需完整保留" : "可用范围　" + time(lo) + " – " + time(hi);
      for (const key of ["startMs", "endMs"]) {
        const field = id(key);
        field.value = c[key] / 1000;
        field.disabled = locked();
        field.min = (key === "startMs" ? lo : c.startMs + 100) / 1000;
        field.max = (key === "endMs" ? hi : c.endMs - 100) / 1000;
      }
      id("del").disabled = locked() || clips.length === 1;
      id("undo").disabled = !undo.length;
      id("redo").disabled = !redo.length;
      track.querySelector(".selected")?.classList.remove("selected");
      track.children[active]?.classList.add("selected");
      status();
    }
    function cursor(follow = false) {
      const x = pos * scale;
      q(".fc-head").style.left = x + "px";
      id("clock").textContent = time(pos) + " / " + time(total);
      const offset = pos - starts[active];
      id("split").disabled = locked() || clips.length >= 300 || offset < 100 || offset > length(clip()) - 100;
      if (follow && (x < scroll.scrollLeft || x > scroll.scrollLeft + scroll.clientWidth - 24))
        scroll.scrollLeft = x - scroll.clientWidth / 4;
    }

    // Sample the small rendered MP4 serially, without opening every camera file.
    const sampler = document.createElement("video"), images = new Map();
    const canvas = document.createElement("canvas");
    canvas.width = 144;
    canvas.height = 84;
    let queue = [], sampling;
    function sample() {
      if (!panel.open || sampling !== undefined || !sampler.readyState || sampler.error) return;
      while (queue.length && images.has(queue[0])) queue.shift();
      if (!queue.length) return;
      sampling = queue.shift();
      sampler.currentTime = Math.min(sampling / 1000, Math.max(0, sampler.duration - .04));
    }
    sampler.muted = true;
    sampler.onloadeddata = sample;
    sampler.onseeked = () => {
      if (sampling === undefined || !panel.open) return;
      const w = sampler.videoWidth, h = sampler.videoHeight;
      const ratio = Math.max(144 / w, 84 / h);
      canvas.getContext("2d").drawImage(sampler, (144-w*ratio)/2, (84-h*ratio)/2, w*ratio, h*ratio);
      const url = canvas.toDataURL("image/jpeg", .72);
      images.set(sampling, url);
      if (images.size > 600) images.delete(images.keys().next().value);
      track.querySelectorAll('[data-frame="' + sampling + '"]').forEach(img => img.src = url);
      sampling = undefined;
      sample();
    };
    sampler.src = movie;
    function thumbnails() {
      queue = [];
      for (const node of track.children) {
        if (node.offsetLeft + node.offsetWidth < scroll.scrollLeft - 100 ||
            node.offsetLeft > scroll.scrollLeft + scroll.clientWidth + 100) continue;
        for (const img of node.querySelectorAll("img:not([src])")) {
          const t = Number(img.dataset.frame);
          if (images.has(t)) img.src = images.get(t);
          else queue.push(t);
        }
      }
      sample();
    }
    scroll.onscroll = thumbnails;
    function draw() {
      calculate();
      scale = Math.max(.00001, (scroll.clientWidth - 28) / (+zoom.value ? initialDuration : total)) * Math.pow(2, zoom.value / 12);
      const step = [100,200,500,1000,2000,5000,10000,15000,30000,60000,120000,300000,600000,1800000]
        .find(n => n * scale >= 72) || 3600000;
      lane.style.width = total * scale + "px";
      ruler.style.backgroundSize = step * scale / 5 + "px 6px";
      ruler.replaceChildren();
      for (let t = 0; t < total; t += step) {
        const label = document.createElement("span");
        label.style.left = t * scale + "px";
        label.textContent = time(t).slice(0, step < 1000 ? -2 : -4);
        ruler.append(label);
      }
      track.replaceChildren();
      clips.forEach((c, i) => {
        const node = document.createElement("div"), base = original[c.origin];
        node.dataset.i = i;
        node.className = "fc-clip";
        node.style.width = length(c) * scale + "px";
        node.title = (card(c.assetId)?.name || "") + " · " + time(length(c));
        const count = clamp(Math.ceil(length(c) * scale / 88), 1, 24);
        for (let f = 0; f < count; f++) {
          const img = document.createElement("img");
          img.alt = "";
          const source = c.startMs + Math.round(length(c) * (f + .5) / count);
          img.dataset.frame = base.timelineStartMs + clamp(source - base.startMs, 0, length(base) - 40);
          node.append(img);
        }
        const caption = document.createElement("span");
        caption.textContent = (i + 1) + "　" + node.title;
        node.append(caption);
        if (card(c.assetId)?.policy !== "must")
          node.insertAdjacentHTML("beforeend", '<i data-edge="startMs"></i><i data-edge="endMs"></i>');
        track.append(node);
      });
      inspect();
      cursor(true);
      thumbnails();
    }

    function pause() {
      playing = false;
      cancelAnimationFrame(frame);
      video.pause();
      id("toggle").textContent = "▶ 播放";
    }
    function media() {
      const c = clip(), base = original[c.origin];
      if (c.startMs < base.startMs || c.endMs > base.endMs)
        return ["/api/v2/assets/" + c.assetId + "/media", c.startMs];
      return [movie, base.timelineStartMs + c.startMs - base.startMs];
    }
    function preview() {
      const [url, start] = media();
      if (video.getAttribute("src") !== url) video.src = url;
      video.currentTime = (start + clamp(pos - starts[active], 0, Math.max(0, length(clip()) - 34))) / 1000;
    }
    function seek(t, follow = false) {
      pos = clamp(Math.round(t), 0, total);
      const index = starts.findLastIndex(start => start <= pos);
      if (index !== active) {
        active = index;
        inspect();
      }
      cursor(follow);
      preview();
    }
    function tick() {
      if (!playing) return;
      if (!video.seeking && video.readyState >= 2) {
        const offset = Math.round(video.currentTime * 1000) - media()[1];
        if (offset >= length(clip()) || video.ended) {
          if (active === clips.length - 1) {
            pause();
            seek(total);
            return;
          }
          const [url, start] = media(), next = start + length(clip());
          active++;
          pos = starts[active];
          inspect();
          if (url !== media()[0] || next !== media()[1] || video.ended) {
            preview();
            video.play().catch(playError);
          }
        } else pos = starts[active] + Math.max(0, offset);
        cursor(true);
      }
      frame = requestAnimationFrame(tick);
    }
    function playError(error) {
      if (error.name === "AbortError") return;
      pause();
      id("status").textContent = "浏览器无法预览此视频，仍可调整时间线";
    }
    video.onerror = playError;
    id("toggle").onclick = () => {
      if (playing) return pause();
      seek(pos >= total ? 0 : pos);
      playing = true;
      id("toggle").textContent = "Ⅱ 暂停";
      video.play().catch(playError);
      frame = requestAnimationFrame(tick);
    };
    const snapshot = () => ({ clips, active, pos });
    function apply(state) {
      pause();
      ({ clips, active, pos } = state);
      draw();
      preview();
    }
    function commit(next, index, offset = 0) {
      undo.push(snapshot());
      if (undo.length > 100) undo.shift();
      redo.length = 0;
      const start = next.slice(0, index).reduce((t, c) => t + length(c), 0);
      apply({ clips: next, active: index, pos: start + offset });
    }
    id("undo").onclick = () => { redo.push(snapshot()); apply(undo.pop()); };
    id("redo").onclick = () => { undo.push(snapshot()); apply(redo.pop()); };
    id("reset").onclick = () => commit(original, 0);
    id("del").onclick = () => commit(clips.filter((_, i) => i !== active), Math.min(active, clips.length - 2));
    id("split").onclick = () => {
      const cut = clip().startMs + pos - starts[active];
      const next = clips.slice();
      next.splice(active, 1, { ...clip(), endMs: cut }, { ...clip(), startMs: cut, bridgeId: null, effect: ["dip","blur","punch"].includes(clip().effect) ? "none" : clip().effect });
      commit(next, active + 1);
    };
    function trimmed(key, value) {
      const next = clips.slice(), c = clip(), [lo, hi] = bounds(c);
      next[active] = { ...c, [key]: key === "startMs"
        ? clamp(value, lo, c.endMs - 100) : clamp(value, c.startMs + 100, hi) };
      return next;
    }
    for (const key of ["startMs", "endMs"]) {
      id(key).onchange = ev => {
        if (!ev.target.value || !ev.target.validity.valid) {
          inspect();
          id("status").textContent = "请在可用范围内输入，至少保留 0.1 秒";
          return;
        }
        const next = trimmed(key, Math.round(ev.target.valueAsNumber * 1000));
        commit(next, active, key === "endMs" ? length(next[active]) - 1 : 0);
      };
    }
    zoom.oninput = draw;
    id("fit").onclick = () => { zoom.value = 0; draw(); };
    const at = x => (x - lane.getBoundingClientRect().left) / scale;
    lane.onpointerdown = ev => {
      if (ev.button || drag || saving) return;
      ev.preventDefault();
      pause();
      lane.setPointerCapture(ev.pointerId);
      const item = ev.target.closest(".fc-clip");
      const edge = ev.target.dataset.edge;
      if (item) {
        active = Number(item.dataset.i);
        pos = clamp(Math.round(at(ev.clientX)), starts[active], starts[active] + length(clip()) - 1);
        inspect();
        cursor();
        preview();
      } else seek(at(ev.clientX));
      drag = { id: ev.pointerId, item, edge, x: ev.clientX, t: at(ev.clientX), before: snapshot() };
    };
    lane.onpointermove = ev => {
      if (!drag || drag.id !== ev.pointerId) return;
      const { item, edge, before } = drag;
      const rect = scroll.getBoundingClientRect();
      if (ev.clientX > rect.right - 16) scroll.scrollLeft += 14;
      if (ev.clientX < rect.left + 16) scroll.scrollLeft -= 14;
      const t = at(ev.clientX);
      if (!item) return seek(t);
      if (edge) {
        clips = before.clips;
        clips = trimmed(edge, clip()[edge] + Math.round(t - drag.t));
        calculate();
        pos = starts[active] + (edge === "endMs" ? length(clip()) - 1 : 0);
        const diff = (before.clips[active].startMs - clip().startMs) * scale;
        item.style.width = length(clip()) * scale + "px";
        item.style.marginLeft = -diff + "px";
        if (edge === "startMs") q(".fc-head").style.left = (starts[active] * scale - diff) + "px";
        inspect();
        cursor();
        preview();
      } else if (drag.moved || Math.abs(ev.clientX - drag.x) > 4) {
        drag.moved = true;
        item.classList.add("moving");
        item.style.transform = "translateX(" + (t - drag.t) * scale + "px)";
        const leading = starts[active] + t - drag.t + (t > drag.t ? length(clip()) : 0);
        const slot = starts.findIndex((start, i) => leading < start + length(clips[i]) / 2);
        drag.slot = slot < 0 ? clips.length : slot;
        const destination = drag.slot > active ? drag.slot - 1 : drag.slot;
        marker.hidden = destination === active;
        id("status").textContent = "镜头 " + (active + 1) + " → 第 " + (destination + 1) + " 位";
        marker.style.left = (starts[drag.slot] ?? total) * scale + "px";
      }
    };
    function finish(ev) {
      if (!drag || ev.pointerId !== drag.id) return;
      const { before, edge, moved, slot } = drag;
      drag = null;
      marker.hidden = true;
      if (ev.type !== "pointerup") return apply(before);
      if (edge) {
        const next = clips;
        clips = before.clips;
        pos = before.pos;
        commit(next, active, edge === "endMs" ? length(next[active]) - 1 : 0);
      } else if (moved) {
        const next = clips.slice(), to = slot > active ? slot - 1 : slot;
        if (to === active) return apply(before);
        next.splice(to, 0, next.splice(active, 1)[0]);
        commit(next, to);
      }
    }
    lane.onpointerup = lane.onlostpointercapture = lane.onpointercancel = finish;
    panel.onkeydown = ev => {
      if (saving || drag || ev.target.tagName === "INPUT" && ev.target.type === "number") return;
      const mod = ev.ctrlKey || ev.metaKey, key = ev.key.toLowerCase();
      const action = mod ? (key === "z" ? (ev.shiftKey ? "redo" : "undo") : key === "y" ? "redo" : null)
        : { " ": "toggle", s: "split", delete: "del" }[key];
      if (action) {
        ev.preventDefault();
        id(action).click();
      } else if (key === "arrowleft" || key === "arrowright") {
        ev.preventDefault();
        pause();
        seek(pos + (key === "arrowleft" ? -1 : 1) * (ev.shiftKey ? 1000 : 33), true);
      }
    };
    id("back").onclick = () => panel.close();
    panel.oncancel = ev => { if (saving || drag) ev.preventDefault(); };
    const observer = new ResizeObserver(() => { if (!drag && panel.open) draw(); });
    observer.observe(scroll);
    panel.onclose = () => {
      pause();
      observer.disconnect();
      if (!saving) drafts.set(edit.id, clips);
      for (const player of [video, sampler]) {
        player.removeAttribute("src");
        player.load();
      }
      panel.remove();
    };
    id("save").onclick = () => save(false);
    id("reviewCuts").onclick = () => save(true);
    async function save(reviewCuts) {
      pause();
      saving = true;
      status();
      panel.inert = true;
      try {
        await submit(clips.map((c,i) => {
          const {assetId,startMs,endMs,reason,effect,bridgeId,bridgeMs,origin} = c;
          const sameCut = i > 0 && clips[i-1].origin === origin-1 &&
            original[origin].startMs === startMs && clips[i-1].endMs === original[origin-1].endMs;
          const fits = c.broll && sameCut && c.broll.leadMs <= length(clips[i-1])/3 &&
            c.broll.endMs-c.broll.startMs-c.broll.leadMs <= length(c)*.6;
          return {assetId,startMs,endMs,reason,effect,bridgeId,bridgeMs,broll: !reviewCuts && fits ? c.broll : null};
        }), reviewCuts);
        drafts.delete(edit.id);
        panel.close();
      } catch (error) {
        saving = false;
        panel.inert = false;
        status();
        id("status").textContent = error.message;
      }
    };
    draw();
    preview();
  };
})();
