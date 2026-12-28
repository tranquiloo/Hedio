"use strict";

function modelPicker(input, key, getModels) {
  const field = document.createElement("div");
  field.className = "model-picker";
  const label = input.parentElement;
  label.replaceWith(field);
  const menu = document.createElement("div");
  menu.className = "model-menu";
  menu.hidden = true;
  const status = document.createElement("small");
  status.setAttribute("role", "status");
  const list = document.createElement("div");
  list.id = "models-" + key + "-" + input.name;
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", label.textContent);
  menu.append(status, list);
  field.append(label, menu);
  input.autocomplete = "off";
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-controls", list.id);
  let models = [], active = -1;
  function close() {
    menu.hidden = true;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
  }
  close();
  function choose(value) {
    input.value = value;
    input.dispatchEvent(new Event("change", { bubbles: true }));
    close();
  }
  function show(query = "") {
    const ids = [...new Set((getModels ? getModels() || [] : models).map(m => m.id).filter(Boolean))];
    const matches = ids.filter(id => id.toLowerCase().includes(query.trim().toLowerCase()));
    status.textContent = !ids.length ? "暂无列表，可手动输入模型 ID" :
      !matches.length ? "没有匹配项，可保留手动输入的 ID" :
      query ? `匹配 ${matches.length} / ${ids.length} 个模型` : `共 ${ids.length} 个模型 · 输入关键词搜索`;
    if (getModels && !query) matches.unshift("");
    active = -1;
    input.removeAttribute("aria-activedescendant");
    list.replaceChildren(...matches.map((id, i) => {
      const option = document.createElement("div");
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", String(id === input.value));
      option.id = list.id + "-" + i;
      option.textContent = id || "默认继承";
      option.onclick = () => choose(id);
      return option;
    }));
    const rect = input.getBoundingClientRect();
    menu.classList.toggle("above", innerHeight - rect.bottom < 290 && rect.top > innerHeight - rect.bottom);
    menu.hidden = false;
    list.scrollTop = 0;
    input.setAttribute("aria-expanded", "true");
  }
  menu.onmousedown = ev => ev.preventDefault();
  input.onblur = close;
  input.onclick = () => {
    if (menu.hidden) {
      show();
      input.select();
    }
  };
  input.oninput = () => show(input.value);
  input.onkeydown = ev => {
    if (ev.isComposing) return;
    if (ev.key === "Escape") return close();
    if (ev.key === "Enter" && !menu.hidden) {
      ev.preventDefault();
      if (active >= 0) list.children[active].click();
      else close();
      return;
    }
    if (!["ArrowDown", "ArrowUp"].includes(ev.key)) return;
    ev.preventDefault();
    if (menu.hidden) show();
    const n = list.childElementCount;
    if (!n) return;
    list.children[active]?.classList.remove("focused");
    active = ev.key === "ArrowDown" ? (active + 1) % n : active <= 0 ? n - 1 : active - 1;
    const option = list.children[active];
    option.classList.add("focused");
    option.scrollIntoView({ block: "nearest" });
    input.setAttribute("aria-activedescendant", option.id);
  };
  return items => { models = items; close(); };
}

window.studioConnections = function ({ $, e, opt, flash, reloadSettings }) {
  const labels = { vision: "视觉模型", llm: "规划模型", agent: "执行模型 · Agent" };
  const request = (role, body) =>
    window.ClipTalkApi.requestJson("/api/settings/" + role, body ? { method: "POST", body } : {});
  const choices = (values, active) =>
    Object.entries(values).map(([v, text]) => opt(v, text, active)).join("");

  function render(panel, role, state, provider = state.activeProvider) {
    const item = state.providers.find((p) => p.id === provider) || state.providers[0];
    const reuse = role === "llm" && state.reuseVision;
    panel.innerHTML = `<summary>${labels[role]} · ${reuse ? "复用视觉模型" : e(item.model || "未配置")}</summary>
      <form autocomplete="off">
        ${role === "llm" ? `<label><input type="checkbox" name="reuseVision" ${reuse ? "checked" : ""}>复用视觉模型</label>` : ""}
        <fieldset>
          <label>服务商<select name="provider">${state.providers.map((p) => opt(p.id, p.name, item.id)).join("")}</select></label>
          <label>接口地址<input type="url" name="baseUrl" required value="${e(item.baseUrl)}"></label>
          <label>API Key<input type="password" name="apiKey" autocomplete="new-password"
            placeholder="${item.keyConfigured ? "留空保留已保存的密钥" : "填写服务商密钥"}"></label>
          <button type="button" name="discover">获取模型列表</button>
          <label>模型 ID<input name="model" placeholder="选择或手动输入模型 ID" value="${e(item.model)}" required></label>
          <label>思考模式<select name="thinkingType">${choices({"":"默认", auto:"自动", enabled:"开启", disabled:"关闭"}, item.thinkingType)}</select></label>
          ${role === "agent" ? "" : `<label>JSON 输出<select name="responseFormat">${choices({json_object:"JSON Object", json:"JSON", none:"关闭"}, item.responseFormat)}</select></label>`}
        </fieldset>
        <button class="accent">保存${labels[role]}</button>
      </form>`;
    const form = panel.querySelector("form");
    const fields = form.elements;
    const group = panel.querySelector("fieldset");
    const toggle = () => {
      group.hidden = group.disabled = !!fields.reuseVision?.checked;
    };
    toggle();
    if (fields.reuseVision) fields.reuseVision.onchange = toggle;
    fields.provider.onchange = () => render(panel, role, { ...state, reuseVision: false }, fields.provider.value);
    let models, verifiedAt;
    function list(data) {
      models = data.models || [];
      verifiedAt = data.verifiedAt || null;
      updatePicker(models);
    }
    const updatePicker = modelPicker(fields.model, role);
    list(item);
    fields.baseUrl.oninput = fields.apiKey.oninput = () => list({});
    async function send(discover) {
      const body = group.disabled ? { reuseVision: true } : Object.fromEntries(new FormData(form));
      const controls = [...form.querySelectorAll("button,input,select")];
      controls.forEach((el) => (el.disabled = true));
      try {
        if (discover) {
          const { baseUrl, provider, apiKey } = body;
          list(await request(role + "/discover", { baseUrl, provider, apiKey }));
          flash(`获取到 ${models.length} 个模型，可选择或手动填写 ID`);
          if (models.length === 1) fields.model.value ||= models[0].id;
          if (provider === state.activeProvider && baseUrl === item.baseUrl) {
            catalogs[role] = models;
          }
        } else {
          const saved = await request(role, body.reuseVision ? body : { ...body, models, verifiedAt });
          remember(role, saved);
          render(panel, role, saved);
          await reloadSettings();
        }
      } catch (err) {
        flash(err.message);
      } finally {
        controls.forEach((el) => (el.disabled = false));
      }
    }
    fields.discover.onclick = () => send(true);
    form.onsubmit = (ev) => {
      ev.preventDefault();
      send(false);
    };
  }

  const catalogs = {};
  function remember(role, state) {
    catalogs[role] = state.providers.find((p) => p.id === state.activeProvider)?.models || [];
    if (role === "llm") catalogs.reuseVision = state.reuseVision;
  }
  function profiles() {
    for (const form of document.querySelectorAll("[data-profile]")) {
      modelPicker(form.elements.vision, form.dataset.profile, () => catalogs.vision);
      modelPicker(form.elements.text, form.dataset.profile, () => catalogs.reuseVision ? catalogs.vision : catalogs.llm);
    }
  }
  function load() {
    const root = $("connections");
    if (root.childElementCount) return;
    for (const role of Object.keys(labels)) {
      const panel = document.createElement("details");
      root.append(panel);
      async function fetchState() {
        panel.innerHTML = `<summary>${labels[role]} · 读取中</summary>`;
        try {
          const state = await request(role);
          remember(role, state);
          render(panel, role, state);
        } catch (err) {
          panel.innerHTML = `<summary>${labels[role]} · 读取失败</summary><p>${e(err.message)}</p><button>重试</button>`;
          panel.querySelector("button").onclick = fetchState;
        }
      }
      fetchState();
    }
  }
  return { load, profiles };
};
