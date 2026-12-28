const $ = (id) => document.getElementById(id);
const stage = $("stage");
const canvas = $("canvas");
const context = canvas.getContext("2d");
const weighted = new Set(["joint", "chain"]);
const types = { none: "不绑定", rigid: "刚性跟随", joint: "关节", chain: "柔性链" };
const pointNames = { head: "骨头", tail: "骨尾", pivot: "轴心" };
const layerAssets = new Map();
const layerGroups = new Map();
const groupsClosed = new Set();
const weights = new Map();
const rigidOverlays = new Map();
const history = [];
const view = { scale: 1, x: 0, y: 0 };
const brush = { size: 110, feather: 65, strength: 75, value: 255 };
let workspace;
let manifest;
let spec;
let bindings = new Map();
let selectedLayer;
let selectedBone;
let focus = "layer";
let mode = "all";
let tool = "select";
let showBones = true;
let showMask = true;
let moveWithChildren = false;
let space = false;
let pointer;
let preview;
let cursor;
let frame;
let active = false;
let roleGroup;
let placementParent;
let revision = 0;
let savedRevision = 0;
let pointRequest = 0;

function element(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

function button(value, click, className) {
  const control = element("button", className, value);
  control.type = "button";
  control.addEventListener("click", click);
  return control;
}

function select(value, options, change, ariaLabel) {
  const control = element("select");
  if (ariaLabel) control.setAttribute("aria-label", ariaLabel);
  for (const [id, name] of options) {
    const option = element("option", null, name);
    option.value = id ?? "";
    control.append(option);
  }
  control.value = value ?? "";
  control.addEventListener("change", () => change(control.value || null));
  return control;
}

function numeric(value, change, min, max, name) {
  const control = element("input");
  control.type = "number";
  control.step = "any";
  control.value = value ?? "";
  if (min !== undefined) control.min = min;
  if (max !== undefined) control.max = max;
  if (name) control.setAttribute("aria-label", name);
  control.addEventListener("change", () => {
    const number = control.valueAsNumber;
    if (Number.isFinite(number)) change(clamp(number, min ?? -Infinity, max ?? Infinity));
    else control.value = value ?? "";
  });
  return control;
}

function field(label, control) {
  const node = element("label", "field");
  if (label) {
    node.append(element("span", null, label));
    if (!control.hasAttribute("aria-label")) control.setAttribute("aria-label", label);
  }
  node.append(control);
  return node;
}

function marked(control, selected) {
  control.setAttribute("aria-pressed", selected);
  return control;
}

function clamp(number, min, max) {
  return Math.max(min, Math.min(max, number));
}

function round(number) {
  return Math.round(number * 10) / 10;
}

function note(text) {
  return element("p", "note", text);
}

function dirty() {
  revision += 1;
  $("document-state").textContent = "有待确认的修改";
  refreshCanvas();
}

function remember(state) {
  history.push(state);
  if (history.length > 60) history.shift();
}

function recordSpecChange(previous, boneId = selectedBone) {
  if (JSON.stringify(previous) === JSON.stringify(spec)) return;
  remember({ kind: "spec", previous, boneId });
  dirty();
}

function restoreSpec(previous, boneId) {
  spec = previous;
  bindings = new Map(spec.layers.map((binding) => [workspace.assetIds[binding.id] ?? binding.id, binding]));
  if (focus === "bone" && currentBone(boneId)) selectedBone = boneId;
  if (focus === "bone" && !currentBone(selectedBone)) {
    selectedBone = spec.bones[0]?.id;
    if (!selectedBone) focus = "layer";
  }
  if (tool === "brush" && !weighted.has(bindings.get(selectedLayer)?.bind)) {
    setTool("select");
  }
  renderPanels();
  syncLayerHeatmap(layerAssets.get(selectedLayer));
  dirty();
}

function editableNote(value, change) {
  const control = element("textarea");
  control.rows = 2;
  control.value = value ?? "";
  control.addEventListener("change", () => change(control.value));
  return field("备注", control);
}

function currentBone(id) {
  return spec.bones.find((bone) => bone.id === id);
}

function isCurrentSpec() {
  return spec?.specVersion === 1.1;
}

function bindLayer(asset) {
  return {
    id: asset.id, psdPath: asset.psdPath, bind: "none", mainBone: null, candidates: [],
    mirrorOf: null, slot: asset.id, attachments: [], drawOrder: asset.drawOrder - drawOffset(asset),
    weightMap: null, occlusionRefs: [],
    ...(isCurrentSpec() ? { psdLayerIndex: asset.psdLayerIndex, psdBbox: asset.psdBbox, export: true } : {}),
  };
}

function editableLayer(asset) {
  if (!bindings.has(asset.id)) {
    const layer = bindLayer(asset);
    spec.layers.push(layer);
    bindings.set(asset.id, layer);
  }
  return bindings.get(asset.id);
}

function assetOf(bindingId) {
  for (const [assetId, item] of bindings) {
    if (item.id === bindingId) return layerAssets.get(assetId);
  }
  return undefined;
}

function mutateLayer(asset, action) {
  const previous = structuredClone(spec);
  action(editableLayer(asset));
  recordSpecChange(previous);
  renderLayerList();
  renderProperties();
}

function selectLayer(asset) {
  pointRequest += 1;
  if (selectedLayer !== asset.id) {
    const previous = layerAssets.get(selectedLayer);
    if (previous) previous.fullImage = undefined;
    if (tool === "brush") setTool("select");
  }
  selectedLayer = asset.id;
  focus = "layer";
  renderPanels();
  syncLayerHeatmap(asset);
  refreshCanvas();
  loadSelectedImage();
  document.querySelector(".layer-row[aria-pressed='true']")?.scrollIntoView({ block: "nearest" });
}

function selectBone(bone) {
  focus = "bone";
  selectedBone = bone.id;
  setTool("select");
  renderPanels();
  updateHeatmapLegend();
  refreshCanvas();
}

function setTool(next) {
  tool = next;
  $("placement-hint").hidden = next !== "add";
  if (next !== "add") placementParent = undefined;
  updateCursor();
  marked($("add-bone"), tool === "add");
}

function startBonePlacement(parent) {
  placementParent = parent?.id;
  $("placement-hint").textContent = parent ?
    `在画布上按住拖出「${parent.name ?? parent.id}」的子骨。Esc 取消。` :
    "在画布上按住拖出新骨的头和尾。Esc 取消。";
  showBones = true;
  marked($("show-bones"), true);
  setTool("add");
  updateHeatmapLegend();
  stage.focus();
  refreshCanvas();
}

function nextBoneId(parent) {
  if (!parent && !currentBone("bone_root")) return "bone_root";
  const root = parent?.id ?? "bone_root";
  const match = /^(.*?)(\d+)$/.exec(root);
  const prefix = match ? match[1] : root + "_";
  const digits = match ? match[2].length : 2;
  let serial = match ? BigInt(match[2]) + 1n : 1n;
  let id = prefix + String(serial).padStart(digits, "0");
  while (currentBone(id)) {
    serial += 1n;
    id = prefix + String(serial).padStart(digits, "0");
  }
  return id;
}

function updateCursor() {
  stage.dataset.tool = space || pointer?.kind === "pan" ? "pan" : pointer?.kind === "bone-move" ? "move" : tool;
  if (pointer || tool !== "select") delete stage.dataset.hover;
}

function renderPanels() {
  renderLayerList();
  renderBones();
  renderProperties();
}

function renderLayerList() {
  const list = $("layer-list");
  const fragment = document.createDocumentFragment();
  const query = $("filter").value.trim().toLowerCase();
  const selectedAsset = layerAssets.get(selectedLayer);
  const children = new Map();
  const add = (parent, item) => {
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(item);
  };
  const firstOrder = new Map();
  for (const asset of sortedLayers().reverse()) {
    if (query && ![asset.psdPath, asset.id, bindings.get(asset.id)?.id].some((label) => label?.toLowerCase().includes(query))) continue;
    let group = asset.group;
    while (group && !firstOrder.has(group)) {
      firstOrder.set(group, layerOrder(asset));
      group = manifest.groups.find((entry) => entry.id === group)?.group;
    }
    add(asset.group, asset);
  }
  for (const group of manifest.groups) {
    if (firstOrder.has(group.id) || !query) add(group.group, { ...group, isGroup: true });
  }
  function append(parent, depth) {
    const entries = children.get(parent) ?? [];
    const order = (item) => item.isGroup ? firstOrder.get(item.id) ?? -Infinity : layerOrder(item);
    for (const item of entries.sort((a, b) => order(b) - order(a))) {
      let row;
      if (item.isGroup) {
        const closed = !query && groupsClosed.has(item.id);
        row = button("", () => {
          if (closed) groupsClosed.delete(item.id);
          else groupsClosed.add(item.id);
          renderLayerList();
        }, "group-row");
        row.setAttribute("aria-expanded", !closed);
        row.append(element("span", "icon", closed ? "▸" : "▾"), element("span", "name", item.name));
        fragment.append(row);
        if (!closed) append(item.id, depth + 1);
      } else {
        row = marked(button("", () => selectLayer(item), "layer-row"), selectedAsset?.id === item.id);
        row.title = item.psdPath;
        row.dataset.layer = item.id;
        const thumbnail = element(item.asset ? "img" : "span", "thumb");
        if (item.asset) {
          thumbnail.src = "/" + item.preview;
          thumbnail.alt = "";
          thumbnail.loading = "lazy";
        }
        row.append(thumbnail, element("span", "name", item.name));
        const itemBinding = bindings.get(item.id);
        if (weighted.has(itemBinding?.bind)) {
          const badge = element("span", "row-tag tag-weight", "权重");
          badge.title = "有摆动权重热力图";
          row.append(badge);
        } else if (itemBinding?.bind === "rigid") {
          const badge = element("span", "row-tag tag-rigid", "刚性");
          badge.title = "刚性跟随（单色热力图）";
          row.append(badge);
        }
        if (itemBinding?.userNote?.trim()) {
          const badge = element("span", "row-tag tag-note", "说明");
          badge.title = "已填写用户说明";
          row.append(badge);
        }
        if (item.psdLayerIndex !== undefined && isCurrentSpec()) {
          row.append(element("span", "row-tag", `#${item.psdLayerIndex}`));
        }
        const confidence = itemBinding?.confidence;
        if (confidence !== undefined && confidence < .5) {
          row.append(element("span", "row-tag warning", "低把握"));
        }
        if (!item.visible) row.append(element("span", "row-tag", "隐藏"));
        fragment.append(row);
      }
      row.style.setProperty("--indent", Math.min(8 + depth * 10, 64) + "px");
    }
  }
  append(null, 0);
  list.replaceChildren(fragment.childNodes.length ? fragment : element("p", "empty", "没有匹配的图层"));
}

function renderBones() {
  const list = $("bone-list");
  list.replaceChildren();
  const append = (parent, depth) => {
    for (const bone of spec.bones.filter((entry) => (entry.parent ?? null) === parent)) {
      const row = marked(button("", () => selectBone(bone), "bone-row"), selectedBone === bone.id && focus === "bone");
      row.style.setProperty("--indent", Math.min(8 + depth * 12, 72) + "px");
      row.dataset.bone = bone.id;
      row.title = bone.id;
      row.append(element("span", "glyph", "◇"), element("span", "name", bone.name ?? bone.id));
      if (bone.confidence !== undefined && bone.confidence < .5) {
        row.append(element("span", "row-tag warning", "低把握"));
      }
      const warnings = boneWarnings(bone);
      if (warnings.length) {
        row.classList.add("bone-warning");
        row.title = [bone.id, ...warnings].join(" · ");
        row.append(element("span", "row-tag warning", warnings[0]));
      }
      list.append(row);
      append(bone.id, depth + 1);
    }
  };
  append(null, 0);
  if (!list.firstChild) list.append(element("p", "empty", "点击新建，在画布上拖出一根骨骼。"));
}

function samePoint(a, b) {
  return a[0] === b[0] && a[1] === b[1];
}

function boneWarnings(bone) {
  const warnings = [];
  if (bone.type === "joint" && !bone.limits) warnings.push("缺限位");
  if (!isCurrentSpec()) return warnings;
  if (bone.type === "joint" && bone.limits && (bone.limits.min > 0 || bone.limits.max < 0)) {
    warnings.push("限位不含原画姿势");
  }
  if (samePoint(bone.pivot ?? bone.head, bone.tail)) warnings.push("轴心与骨尾重合");
  const parent = currentBone(bone.parent);
  if (parent && !samePoint(bone.head, parent.tail)) warnings.push("骨头与父骨尾未接合");
  return warnings;
}

function boneOptions() {
  return spec.bones.map((bone) => [bone.id, bone.name ?? bone.id]);
}

function ancestors(id) {
  const result = new Set();
  let key = id;
  while (key) {
    result.add(key);
    key = currentBone(key)?.parent;
  }
  return result;
}

function chainCandidates(id) {
  const candidates = [];
  while (id) {
    const children = spec.bones.filter((bone) => bone.parent === id && bone.type === "chain");
    if (children.length !== 1) break;
    id = children[0].id;
    candidates.push(id);
  }
  return candidates;
}

function syncChains() {
  const bones = new Map(spec.bones.map((bone) => [bone.id, bone]));
  const children = new Map();
  for (const bone of spec.bones.filter((entry) => entry.type === "chain")) {
    if (!children.has(bone.parent)) children.set(bone.parent, []);
    children.get(bone.parent).push(bone.id);
  }
  for (const bone of spec.bones) {
    if (bone.type !== "chain") continue;
    const isRoot = bones.get(bone.parent)?.type !== "chain" || children.get(bone.parent)?.length > 1;
    if (isRoot || bone.chain) {
      let links = 1;
      let continuation = children.get(bone.id);
      while (continuation?.length === 1) {
        links += 1;
        continuation = children.get(continuation[0]);
      }
      bone.chain = { ...bone.chain, links };
    }
  }
  let changed = 0;
  for (const layer of spec.layers.filter((entry) => entry.bind === "chain")) {
    const candidates = layer.candidates ?? [];
    let parent = layer.mainBone;
    let reachable = 0;
    for (const id of candidates) {
      const bone = bones.get(id);
      if (bone?.type !== "chain" || bone.parent !== parent) break;
      reachable += 1;
      parent = id;
    }
    if (reachable < candidates.length) {
      layer.candidates = candidates.slice(0, reachable);
      changed += 1;
    } else if (!candidates.length) {
      const chain = chainCandidates(layer.mainBone);
      if (chain.length) layer.candidates = chain;
    }
  }
  return changed;
}

function renderBoneProperties(container, bone) {
  const update = (action, structural = false) => {
    const previous = structuredClone(spec);
    const previousSelection = selectedBone;
    action();
    const adjusted = structural ? syncChains() : 0;
    recordSpecChange(previous, previousSelection);
    if (adjusted) $("document-state").textContent = `${adjusted} 层移除了断开的候选骨`;
    renderBones();
    renderProperties();
  };
  const name = element("input");
  name.type = "text";
  name.value = bone.name ?? "";
  name.placeholder = bone.id;
  name.addEventListener("change", () => update(() => {
    const text = name.value.trim();
    if (text) bone.name = text;
    else delete bone.name;
  }));
  const id = element("input");
  id.type = "text";
  id.value = bone.id;
  const idError = element("p", "note warning");
  idError.role = "alert";
  idError.hidden = true;
  id.addEventListener("input", () => {
    idError.hidden = true;
    id.removeAttribute("aria-invalid");
  });
  id.addEventListener("change", () => {
    const next = id.value.trim();
    if (next === bone.id) return;
    const duplicate = currentBone(next);
    if (!/^[\p{L}\p{N}_.-]+$/u.test(next) || [".", ".."].includes(next) || duplicate) {
      idError.textContent = duplicate ? "此骨骼 ID 已存在。" : "ID 请使用字母、数字、下划线、连字符或点。";
      idError.hidden = false;
      id.setAttribute("aria-invalid", "true");
      return;
    }
    update(() => {
      const previousId = bone.id;
      bone.id = next;
      for (const child of spec.bones) {
        if (child.parent === previousId) child.parent = next;
      }
      for (const layer of spec.layers) {
        if (layer.mainBone === previousId) layer.mainBone = next;
        if (layer.candidates?.includes(previousId)) {
          layer.candidates = layer.candidates.map((candidate) => candidate === previousId ? next : candidate);
        }
      }
      selectedBone = next;
    });
  });
  const parentOptions = boneOptions().filter(([id]) => !ancestors(id).has(bone.id));
  container.append(
    field("名称", name), field("骨骼 ID", id), idError,
    button("添加子骨", () => startBonePlacement(bone), "compact add-child"),
    field("父级", select(bone.parent, [[null, "无父级"], ...parentOptions], (id) => update(() => { bone.parent = id; }, true))),
    field("类型", select(bone.type, Object.entries(types).filter(([id]) => id !== "none"), (type) => update(() => {
      bone.type = type;
      if (type !== "chain") {
        delete bone.chain;
        delete bone.physics;
      }
      if (type !== "joint") delete bone.limits;
    }, true))),
    element("p", "minor-title", "PSD 坐标  /  X · Y"),
  );
  for (const [key, label] of Object.entries(pointNames)) {
    const current = bone[key] ?? bone.head;
    const row = element("div", "coordinate");
    const position = (index, value) => update(() => {
      const next = [...current];
      next[index] = round(value);
      bone[key] = next;
    });
    row.append(element("span", null, label),
      field("", numeric(current[0], (value) => position(0, value), 0, manifest.canvasWidth, label + " X")),
      field("", numeric(current[1], (value) => position(1, value), 0, manifest.canvasHeight, label + " Y")));
    container.append(row);
  }
  if (bone.type === "joint") {
    const limits = element("div", "fields-two");
    function setLimit(key, value) {
      update(() => {
        bone.limits ??= { min: Math.min(0, value), max: Math.max(0, value), unit: "degree" };
        bone.limits[key] = value;
      });
    }
    limits.append(field("限位下限（°）", numeric(bone.limits?.min, (v) => setLimit("min", v), undefined, bone.limits?.max)),
      field("限位上限（°）", numeric(bone.limits?.max, (v) => setLimit("max", v), bone.limits?.min)));
    container.append(limits);
    if (isCurrentSpec()) container.append(note("限位相对原画的 Setup Pose，Spine 中逆时针为正。"));
    if (!bone.limits) container.append(element("p", "note warning", "关节限位待确认"));
    else container.append(button("清除限位", () => update(() => { delete bone.limits; }), "compact"));
  }
  for (const warning of boneWarnings(bone).filter((message) => message !== "缺限位")) {
    container.append(element("p", "note warning", warning));
  }
  if (bone.type === "chain") {
    if (bone.chain) {
      const count = element("input");
      count.type = "number";
      count.value = bone.chain.links;
      count.readOnly = true;
      container.append(field("链节数", count));
    }
    container.append(field("物理档位", select(bone.physics ?? "off", [["off", "关"], ["light", "轻"], ["medium", "中"], ["heavy", "重"]],
        (physics) => update(() => { bone.physics = physics; }))));
  }
  container.append(editableNote(bone.note, (value) => update(() => { bone.note = value; })));
  container.append(button("删除骨骼", () => {
    if (spec.layers.some((layer) => layer.mainBone === bone.id || layer.candidates?.includes(bone.id))) {
      const message = container.querySelector(".delete-message") ?? element("p", "note warning delete-message");
      message.textContent = "请先解除图层对这根骨骼的绑定，再删除。";
      container.append(message);
      return;
    }
    const previous = structuredClone(spec);
    for (const child of spec.bones.filter((entry) => entry.parent === bone.id)) child.parent = bone.parent;
    spec.bones = spec.bones.filter((entry) => entry !== bone);
    selectedBone = bone.parent ?? spec.bones[0]?.id;
    if (!selectedBone) focus = "layer";
    const adjusted = syncChains();
    recordSpecChange(previous, bone.id);
    if (adjusted) $("document-state").textContent = `${adjusted} 层移除了断开的候选骨`;
    renderPanels();
  }, "compact delete"));
}

function mirrorWith(asset, match) {
  const layer = editableLayer(asset);
  const remove = (a) => {
    const other = a.mirrorOf && assetOf(a.mirrorOf);
    if (other) editableLayer(other).mirrorOf = null;
    a.mirrorOf = null;
  };
  remove(layer);
  if (match) {
    const other = editableLayer(layerAssets.get(match));
    remove(other);
    other.mirrorOf = layer.id;
    layer.mirrorOf = other.id;
  }
}

function renderBinding(container, asset, binding) {
  const change = (action) => mutateLayer(asset, action);
  container.append(field("绑定类型", select(binding.bind, Object.entries(types), (bind) => change((layer) => {
    layer.bind = bind;
    if (bind === "none") {
      layer.mainBone = null;
      layer.candidates = [];
      if (isCurrentSpec()) layer.export ??= true;
    } else {
      delete layer.export;
    }
    if (bind === "rigid") layer.candidates = [];
    if (bind === "chain") layer.candidates = chainCandidates(layer.mainBone);
    if (!weighted.has(bind) && tool === "brush") setTool("select");
    queueMicrotask(() => syncLayerHeatmap(asset));
  }))));
  if (binding.bind === "none" && isCurrentSpec()) {
    container.append(field("Spine 导出", select(binding.export === false ? "omit" : "keep",
      [["keep", "保留在原位"], ["omit", "交后期重建"]], (choice) => change((layer) => {
        layer.export = choice === "keep";
      }))));
  }
  if (binding.bind !== "none") {
    container.append(field("主骨", select(binding.mainBone, [[null, "选择主骨"], ...boneOptions()], (id) => change((layer) => {
      layer.mainBone = id;
      layer.candidates = layer.bind === "chain" ? chainCandidates(id) :
        (layer.candidates ?? []).filter((candidate) => candidate !== id);
    }))));
  }
  if (weighted.has(binding.bind)) {
    const candidates = binding.candidates ?? [];
    container.append(element("p", "minor-title", binding.bind === "chain" ? "候选骨（从根到梢）" : "候选骨（灰度 255）"));
    candidates.forEach((id, index) => {
      const row = element("div", "candidate-row");
      const options = boneOptions().filter(([key]) => key === id || key !== binding.mainBone && !candidates.includes(key));
      const picker = select(id, options, (chosen) => change((layer) => { layer.candidates[index] = chosen; }), "候选骨 " + (index + 1));
      const move = button("↑", () => change((layer) => {
        [layer.candidates[index - 1], layer.candidates[index]] = [layer.candidates[index], layer.candidates[index - 1]];
      }));
      move.disabled = index === 0;
      move.setAttribute("aria-label", "上移候选骨 " + (index + 1));
      const remove = button("×", () => change((layer) => { layer.candidates.splice(index, 1); }));
      remove.setAttribute("aria-label", "删除候选骨 " + (index + 1));
      row.append(field("", picker), move, remove);
      container.append(row);
    });
    const add = boneOptions().filter(([id]) => id !== binding.mainBone && !candidates.includes(id));
    if (add.length) container.append(field("", select(null, [[null, "添加候选骨"], ...add], (id) => {
      if (id) change((layer) => { (layer.candidates ??= []).push(id); });
    }, "添加候选骨")));
    if (!candidates.length) container.append(element("p", "note warning", "请选择灰度 255 跟随的骨骼。"));
  }
  const mirror = [...layerAssets.values()]
    .filter((other) => other.id !== asset.id && (!isCurrentSpec() || other.psdBbox))
    .map((other) => [other.id, isCurrentSpec() ? `${other.psdPath} · #${other.psdLayerIndex}` : other.psdPath]);
  container.append(field("镜像对", select(assetOf(binding.mirrorOf)?.id, [[null, "无镜像对"], ...mirror], (id) => {
    change(() => mirrorWith(asset, id));
  })),
  field("绘制顺序（小值先画）", numeric(binding.drawOrder, (drawOrder) => change((layer) => { layer.drawOrder = drawOrder; }))));
  const userNoteControl = element("textarea");
  userNoteControl.rows = 3;
  userNoteControl.placeholder = "写给 agent：这一层怎么动、怎么绑、有什么忌讳（和初稿冲突时以此为准）";
  userNoteControl.value = binding.userNote ?? "";
  userNoteControl.setAttribute("aria-label", "用户说明");
  userNoteControl.addEventListener("change", () => change((layer) => {
    if (userNoteControl.value) layer.userNote = userNoteControl.value;
    else delete layer.userNote;
  }));
  const userNoteField = field("用户说明（执行时以此为准）", userNoteControl);
  userNoteField.classList.add("user-note-field");
  container.append(userNoteField);
  container.append(editableNote(binding.note, (value) => change((layer) => { layer.note = value; })));
  if (binding.attachments?.length) {
    container.append(element("p", "minor-title", `插槽 ${binding.slot}`));
    for (const attachment of binding.attachments) {
      container.append(note(`${attachment.name} · ${assetOf(attachment.layer)?.name ?? attachment.layer}`));
    }
  }
  for (const record of (spec.occlusion ?? []).filter((entry) => binding.occlusionRefs?.includes(entry.id))) {
    const against = record.against.map((id) => assetOf(id)?.name ?? id).join("、");
    container.append(note(`遮挡记录 · ${record.condition}，${record.relation === "behind" ? "位于后方" : "位于前方"} (${against})`));
  }
}

function renderProperties() {
  const target = $("properties");
  target.replaceChildren();
  const bone = focus === "bone" ? currentBone(selectedBone) : undefined;
  const asset = layerAssets.get(selectedLayer);
  if (!bone && !asset) {
    $("context-kind").textContent = "";
    target.append(element("p", "empty", "选中图层或骨骼查看属性。"));
    return;
  }
  $("context-kind").textContent = bone ? "骨骼" : "图层";
  const binding = !bone ? bindings.get(asset.id) ?? bindLayer(asset) : null;
  const title = bone ? bone.name ?? bone.id : asset.name;
  const layerIndex = isCurrentSpec() && !bone ? ` · PSD #${asset.psdLayerIndex}` : "";
  target.append(element("p", "item-name", title),
    element("p", "item-id", bone?.id ?? `${binding.id}${layerIndex} · ${asset.width} × ${asset.height} px`));
  if (bone) renderBoneProperties(target, bone);
  else if (isCurrentSpec() && !asset.psdBbox) {
    target.append(note("此图层在当前 Alpha 阈值下没有像素。"));
  }
  else {
    renderBinding(target, asset, binding);
    if (weighted.has(binding.bind) && asset.image) renderMaskTools(target, asset, binding);
    else if (binding.bind === "rigid" && asset.image) renderRigidHeatmapPanel(target, asset, binding);
  }
  if (!isCurrentSpec()) {
    for (const control of target.querySelectorAll("button:not([data-view-only]),input,select,textarea")) {
      control.disabled = true;
    }
  }
}

function sortedLayers() {
  return [...layerAssets.values()].sort((a, b) => layerOrder(a) - layerOrder(b) || a.drawOrder - b.drawOrder);
}

function layerOrder(asset) {
  const order = bindings.get(asset.id)?.drawOrder;
  return order === undefined ? asset.drawOrder : order + drawOffset(asset);
}

function drawOffset(asset) {
  return workspace.drawOffsets?.[asset.group] ?? 0;
}

function imageFrom(path) {
  const image = new Image();
  image.src = path;
  return image.decode().then(() => image);
}

function newSurface(width, height) {
  const surface = document.createElement("canvas");
  surface.width = width;
  surface.height = height;
  return surface;
}

function imagePixels(image) {
  const surface = newSurface(image.naturalWidth, image.naturalHeight);
  const ctx = surface.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(image, 0, 0);
  return ctx.getImageData(0, 0, surface.width, surface.height).data;
}

async function preciseHits(x, y) {
  const response = await fetch(`/api/hits?x=${Math.floor(x)}&y=${Math.floor(y)}`);
  if (!response.ok) throw new Error("读取叠层像素失败");
  const ids = new Set(await response.json());
  return sortedLayers().reverse().filter((asset) => ids.has(asset.id));
}

function loadSelectedImage() {
  const asset = layerAssets.get(selectedLayer);
  if (!asset?.image || asset.preview === asset.asset || asset.fullImage || asset.loadingFull ||
      view.scale * Math.max(asset.width, asset.height) < 1750) return;
  asset.loadingFull = imageFrom("/" + asset.asset).then((image) => {
    if (asset.id === selectedLayer) {
      asset.fullImage = image;
      refreshCanvas();
    }
  }).catch(() => {}).finally(() => { asset.loadingFull = undefined; });
}

const blends = new Map([
  ["mul ", "multiply"], ["scrn", "screen"], ["over", "overlay"], ["dark", "darken"],
  ["lite", "lighten"], ["div ", "color-dodge"], ["idiv", "color-burn"], ["hLit", "hard-light"],
  ["sLit", "soft-light"], ["diff", "difference"], ["smud", "exclusion"], ["hue ", "hue"],
  ["sat ", "saturation"], ["colr", "color"], ["lum ", "luminosity"], ["lddg", "lighter"],
]);

function refreshCanvas() {
  if (!frame) frame = requestAnimationFrame(drawCanvas);
}

function screenPoint(point) {
  return [point[0] * view.scale + view.x, point[1] * view.scale + view.y];
}

function canvasPoint(x, y) {
  return [(x - view.x) / view.scale, (y - view.y) / view.scale];
}

function boundedPoint(point) {
  return [round(clamp(point[0], 0, manifest.canvasWidth)), round(clamp(point[1], 0, manifest.canvasHeight))];
}

function checkerboard() {
  const cell = newSurface(26, 26);
  const painter = cell.getContext("2d");
  painter.fillStyle = "#dad6d4";
  painter.fillRect(0, 0, 26, 26);
  painter.fillStyle = "#cbc7c9";
  painter.fillRect(0, 0, 13, 13);
  painter.fillRect(13, 13, 13, 13);
  return context.createPattern(cell, "repeat");
}

const board = checkerboard();
let art = document.createElement("canvas");
let artContext = art.getContext("2d");

function drawCanvas() {
  frame = undefined;
  const { clientWidth: width, clientHeight: height } = stage;
  const dpr = window.devicePixelRatio;
  if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    art.width = canvas.width;
    art.height = canvas.height;
  }
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  context.clearRect(0, 0, width, height);
  if (!manifest || !active) return;
  const w = manifest.canvasWidth * view.scale;
  const h = manifest.canvasHeight * view.scale;
  context.save();
  context.shadowColor = "#0007";
  context.shadowBlur = 23;
  context.fillStyle = "#cac7c8";
  context.fillRect(view.x, view.y, w, h);
  context.restore();
  context.save();
  context.translate(view.x, view.y);
  context.fillStyle = board;
  context.fillRect(0, 0, w, h);
  context.restore();

  context.save();
  context.beginPath();
  context.rect(view.x, view.y, w, h);
  context.clip();
  artContext.setTransform(1, 0, 0, 1, 0, 0);
  artContext.clearRect(0, 0, art.width, art.height);
  artContext.setTransform(view.scale * dpr, 0, 0, view.scale * dpr, view.x * dpr, view.y * dpr);
  for (const asset of sortedLayers()) {
    if (!asset.image) continue;
    const selected = asset.id === selectedLayer;
    if (mode === "solo" ? !selected : !asset.visible && !(selected && mode === "reference")) continue;
    artContext.globalAlpha = mode === "reference" && !selected ? .26 : 1;
    artContext.globalCompositeOperation = mode === "solo" ? "source-over" : blends.get(asset.blendMode) ?? "source-over";
    artContext.drawImage(asset.fullImage ?? asset.image, asset.x, asset.y, asset.width, asset.height);
  }
  context.drawImage(art, 0, 0, width, height);
  const asset = layerAssets.get(selectedLayer);
  const selectedBinding = asset ? bindings.get(asset.id) : null;
  if (showMask && asset && tool !== "add") {
    let overlay;
    if (weighted.has(selectedBinding?.bind)) overlay = weights.get(selectedLayer)?.overlay;
    else if (selectedBinding?.bind === "rigid") overlay = rigidOverlays.get(selectedLayer)?.overlay;
    if (overlay) {
      context.save();
      context.imageSmoothingEnabled = false;
      const [x, y] = screenPoint([asset.x, asset.y]);
      context.drawImage(overlay, x, y, asset.width * view.scale, asset.height * view.scale);
      context.restore();
    }
  }
  if (asset && focus === "layer") {
    const [x, y] = screenPoint([asset.x, asset.y]);
    context.strokeStyle = "#7651e4";
    context.lineWidth = 1;
    context.setLineDash([5, 4]);
    context.strokeRect(x, y, asset.width * view.scale, asset.height * view.scale);
    context.setLineDash([]);
  }
  if (showBones || tool === "add") drawBones();
  if (tool === "brush" && cursor) {
    context.beginPath();
    context.arc(cursor[0], cursor[1], brush.size * view.scale / 2, 0, Math.PI * 2);
    context.strokeStyle = "#212023";
    context.lineWidth = 3;
    context.stroke();
    context.strokeStyle = "#fff8f1";
    context.lineWidth = 1;
    context.stroke();
  }
  context.restore();
}

function handlePositions(bone) {
  const a = screenPoint(bone.head);
  const b = screenPoint(bone.tail);
  const pivot = screenPoint(bone.pivot ?? bone.head);
  const overlaps = [a, b].some((point) => Math.hypot(point[0] - pivot[0], point[1] - pivot[1]) < 13);
  return { head: a, tail: b, pivot: overlaps ? [pivot[0] + 13, pivot[1] - 10] : pivot, center: pivot };
}

function drawBones() {
  for (const bone of spec.bones) {
    const parent = currentBone(bone.parent);
    if (!parent) continue;
    context.beginPath();
    context.moveTo(...screenPoint(parent.tail));
    context.lineTo(...screenPoint(bone.head));
    context.setLineDash([2, 4]);
    context.lineWidth = 1;
    context.strokeStyle = "#493d67bd";
    context.stroke();
    context.setLineDash([]);
  }
  for (const bone of spec.bones) {
    if (bone.id !== selectedBone || focus !== "bone") drawBone(bone, false);
  }
  const selected = currentBone(selectedBone);
  if (selected && focus === "bone") drawBone(selected, true);
  if (preview) drawBone(preview, true);
}

function drawBone(bone, selected) {
  const points = handlePositions(bone);
  const [x, y] = isCurrentSpec() ? points.center : points.head;
  const [tx, ty] = points.tail;
  const length = Math.hypot(tx - x, ty - y) || 1;
  const size = Math.min(selected ? 6 : 4, length / 3);
  const dx = (tx - x) / length;
  const dy = (ty - y) / length;
  context.beginPath();
  context.moveTo(x, y);
  context.lineTo(x + dx * size - dy * size, y + dy * size + dx * size);
  context.lineTo(tx, ty);
  context.lineTo(x + dx * size + dy * size, y + dy * size - dx * size);
  context.closePath();
  context.lineWidth = selected ? 2 : 1.4;
  context.fillStyle = selected ? "#7750e5" : "#9e86db";
  context.strokeStyle = "#2d2446";
  context.fill();
  context.stroke();
  for (const point of [points.head, points.tail]) {
    context.beginPath();
    context.arc(...point, selected ? 4.5 : 2.5, 0, Math.PI * 2);
    context.fillStyle = selected ? "#fff1cc" : "#eee1ff";
    context.fill();
    context.stroke();
  }
  if (selected) {
    context.beginPath();
    context.moveTo(...points.center);
    context.lineTo(...points.pivot);
    context.stroke();
    context.save();
    context.translate(...points.pivot);
    context.rotate(Math.PI / 4);
    context.fillStyle = "#ffc479";
    context.fillRect(-3.7, -3.7, 7.4, 7.4);
    context.strokeRect(-3.7, -3.7, 7.4, 7.4);
    context.restore();
  }
}

function setScale(scale, [x, y]) {
  const [px, py] = canvasPoint(x, y);
  view.scale = clamp(scale, .015, 8);
  view.x = x - px * view.scale;
  view.y = y - py * view.scale;
  $("scale").textContent = Math.round(view.scale * 100) + "%";
  refreshCanvas();
  loadSelectedImage();
}

function fitBounds([left, top, right, bottom], minimum = 1) {
  const { clientWidth: width, clientHeight: height } = stage;
  const w = Math.max(right - left, minimum);
  const h = Math.max(bottom - top, minimum);
  view.scale = clamp(Math.min((width - 52) / w, (height - 48) / h), .015, 8);
  view.x = (width - (left + right) * view.scale) / 2;
  view.y = (height - (top + bottom) * view.scale) / 2;
  $("scale").textContent = Math.round(view.scale * 100) + "%";
  refreshCanvas();
  loadSelectedImage();
}

function fitCanvas() {
  if (manifest) fitBounds([0, 0, manifest.canvasWidth, manifest.canvasHeight]);
}

function groupAncestors(group) {
  const ancestors = [];
  while (group) {
    ancestors.push(group);
    group = layerGroups.get(group)?.group;
  }
  return ancestors;
}

function boundsForGroup(group) {
  if (!group) return undefined;
  const members = [...layerAssets.values()].filter((asset) => asset.asset && groupAncestors(asset.group).includes(group));
  const visible = members.filter((asset) => asset.visible);
  const assets = visible.length ? visible : members;
  if (!assets.length) return undefined;
  return [
    Math.max(0, Math.min(...assets.map((asset) => asset.x))),
    Math.max(0, Math.min(...assets.map((asset) => asset.y))),
    Math.min(manifest.canvasWidth, Math.max(...assets.map((asset) => asset.x + asset.width))),
    Math.min(manifest.canvasHeight, Math.max(...assets.map((asset) => asset.y + asset.height))),
  ];
}

function focusBounds(kind) {
  const asset = layerAssets.get(selectedLayer);
  if (kind === "group") {
    const group = groupAncestors(asset?.group).includes(roleGroup) ? roleGroup : (asset?.group ?? roleGroup);
    return boundsForGroup(group);
  }
  if (kind === "layer" && asset?.asset) {
    return [asset.x, asset.y, asset.x + asset.width, asset.y + asset.height];
  }
  const bone = kind === "bone" ? currentBone(selectedBone) : undefined;
  if (bone) {
    const points = [bone.head, bone.pivot ?? bone.head, bone.tail];
    const xs = points.map(([x]) => x);
    const ys = points.map(([, y]) => y);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  }
  return undefined;
}

function zoom(factor) {
  const { clientWidth: w, clientHeight: h } = stage;
  const bounds = focusBounds(focus);
  let anchor = [w / 2, h / 2];
  if (bounds) {
    const [left, top, right, bottom] = bounds;
    const [x, y] = screenPoint([(left + right) / 2, (top + bottom) / 2]);
    if (x >= 20 && x <= w - 20 && y >= 20 && y <= h - 20) anchor = [x, y];
  }
  setScale(view.scale * factor, anchor);
}

function mouse(event) {
  const rect = stage.getBoundingClientRect();
  return [event.clientX - rect.left, event.clientY - rect.top];
}

function boneDescendants(rootId) {
  const result = [];
  const seen = new Set();
  const queue = [rootId];
  while (queue.length) {
    const id = queue.shift();
    if (!id || seen.has(id)) continue;
    const bone = currentBone(id);
    if (!bone) continue;
    seen.add(id);
    result.push(bone);
    for (const child of spec.bones) {
      if (child.parent === id && !seen.has(child.id)) queue.push(child.id);
    }
  }
  return result;
}

function segmentDistance(point, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const t = clamp(((point[0] - a[0]) * dx + (point[1] - a[1]) * dy) / (dx ** 2 + dy ** 2 || 1), 0, 1);
  return Math.hypot(point[0] - (a[0] + dx * t), point[1] - (a[1] + dy * t));
}

function nearbyBone(point) {
  if (!showBones) return undefined;
  const selected = currentBone(selectedBone);
  const ordered = selected ? [selected, ...spec.bones.filter((bone) => bone !== selected)] : spec.bones;
  const distance = ([x, y], [tx, ty]) => Math.hypot(x - tx, y - ty);
  for (const bone of ordered) {
    const handles = handlePositions(bone);
    const keys = selected === bone && focus === "bone" ? ["pivot", "head", "tail"] : ["head", "tail"];
    for (const key of keys) {
      if (distance(point, handles[key]) <= 7) return { bone, key };
    }
    const start = isCurrentSpec() ? handles.center : handles.head;
    if (segmentDistance(point, start, handles.tail) <= 7 ||
        segmentDistance(point, handles.head, handles.tail) <= 7) {
      return { bone, body: true };
    }
  }
  return undefined;
}

function overlapAt(point, layers) {
  const popup = $("overlap");
  popup.replaceChildren(element("h2", null, "这个位置的图层"));
  for (const layer of layers) {
    const row = button("", () => {
      selectLayer(layer);
      if (!layer.visible && mode === "all") changeMode("reference");
      popup.hidden = true;
      stage.focus();
    });
    row.append(element("span", "name", layer.name));
    if (!layer.visible) row.append(element("span", "row-tag", "隐藏"));
    row.title = layer.psdPath;
    popup.append(row);
  }
  if (!layers.length) popup.append(element("p", "empty", "此处没有图层像素。"));
  popup.hidden = false;
  const [x, y] = point;
  popup.style.left = clamp(x + 8, 0, stage.clientWidth - popup.offsetWidth) + "px";
  popup.style.top = clamp(y + 8, 0, stage.clientHeight - popup.offsetHeight) + "px";
  popup.querySelector("button")?.focus();
}

function beginPointer(event) {
  if (event.target !== canvas || !active || pointer || ![0, 1].includes(event.button)) return;
  event.preventDefault();
  stage.focus({ preventScroll: true });
  $("overlap").hidden = true;
  const xy = mouse(event);
  const psd = canvasPoint(...xy);
  const request = ++pointRequest;
  const inspect = async (action) => {
    try {
      const layers = await preciseHits(...psd);
      if (request === pointRequest) action(layers);
    } catch (error) {
      if (request === pointRequest) $("document-state").textContent = error.message;
    }
  };
  if (event.button === 1 || space) {
    pointer = { kind: "pan", start: xy, offset: [view.x, view.y] };
  } else if (event.altKey || event.ctrlKey || event.metaKey) {
    inspect((layers) => overlapAt(xy, layers));
  } else if (tool === "add") {
    const point = boundedPoint(psd);
    preview = { head: point, tail: point, pivot: point };
    pointer = { kind: "add" };
  } else if (tool === "brush") {
    const asset = layerAssets.get(selectedLayer);
    const mask = weights.get(selectedLayer);
    if (mask?.values) {
      pointer = { kind: "paint", asset, mask, old: new Map(), end: psd };
      stamp(pointer, psd);
    }
  } else {
    const hit = nearbyBone(xy);
    if (hit) {
      selectBone(hit.bone);
      if (hit.key && isCurrentSpec()) pointer = {
        kind: "bone", ...hit, start: psd, original: [...(hit.bone[hit.key] ?? hit.bone.head)],
        previous: structuredClone(spec),
      };
      else if (hit.body && isCurrentSpec()) {
        const targets = moveWithChildren ? boneDescendants(hit.bone.id) : [hit.bone];
        const snapshots = targets.map((bone) => ({
          bone,
          head: [...bone.head],
          tail: [...bone.tail],
          pivot: bone.pivot ? [...bone.pivot] : null,
        }));
        let dxMin = -Infinity;
        let dxMax = Infinity;
        let dyMin = -Infinity;
        let dyMax = Infinity;
        for (const snap of snapshots) {
          for (const pt of [snap.head, snap.tail, ...(snap.pivot ? [snap.pivot] : [])]) {
            dxMin = Math.max(dxMin, -pt[0]);
            dxMax = Math.min(dxMax, manifest.canvasWidth - pt[0]);
            dyMin = Math.max(dyMin, -pt[1]);
            dyMax = Math.min(dyMax, manifest.canvasHeight - pt[1]);
          }
        }
        pointer = {
          kind: "bone-move", bone: hit.bone, start: psd, snapshots,
          dxMin, dxMax, dyMin, dyMax, moved: false, previous: structuredClone(spec),
        };
      }
    } else {
      inspect((layers) => {
        const asset = layers.find((layer) => mode === "solo" ? layer.id === selectedLayer :
          layer.visible || mode === "reference" && selectedLayer === layer.id);
        if (asset) selectLayer(asset);
      });
    }
  }
  if (pointer) {
    pointer.id = event.pointerId;
    stage.setPointerCapture(event.pointerId);
    document.body.classList.add("canvas-dragging");
    updateCursor();
    refreshCanvas();
  }
}

function movePointer(event) {
  if (!active) return;
  const xy = mouse(event);
  const psd = canvasPoint(...xy);
  cursor = xy;
  $("position").textContent = psd.map((v) => Math.round(v)).join(" , ");
  if (pointer?.kind === "pan") {
    view.x = pointer.offset[0] + xy[0] - pointer.start[0];
    view.y = pointer.offset[1] + xy[1] - pointer.start[1];
  } else if (pointer?.kind === "bone") {
    pointer.bone[pointer.key] = boundedPoint(pointer.original.map((value, i) => value + psd[i] - pointer.start[i]));
  } else if (pointer?.kind === "bone-move") {
    const dx = clamp(psd[0] - pointer.start[0], pointer.dxMin, pointer.dxMax);
    const dy = clamp(psd[1] - pointer.start[1], pointer.dyMin, pointer.dyMax);
    if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) pointer.moved = true;
    for (const snap of pointer.snapshots) {
      snap.bone.head = [round(snap.head[0] + dx), round(snap.head[1] + dy)];
      snap.bone.tail = [round(snap.tail[0] + dx), round(snap.tail[1] + dy)];
      if (snap.pivot) snap.bone.pivot = [round(snap.pivot[0] + dx), round(snap.pivot[1] + dy)];
    }
  } else if (pointer?.kind === "add") {
    preview.tail = boundedPoint(psd);
  } else if (pointer?.kind === "paint") {
    const [a, b] = pointer.end;
    const distance = Math.hypot(a - psd[0], b - psd[1]);
    const steps = Math.ceil(distance / Math.max(2, brush.size * .18));
    for (let i = 1; i <= steps; i += 1) stamp(pointer, [a + (psd[0] - a) * i / steps, b + (psd[1] - b) * i / steps]);
    pointer.end = psd;
  } else if (tool === "select" && !space && isCurrentSpec()) {
    const hover = nearbyBone(xy);
    if (hover?.key) stage.dataset.hover = "bone-handle";
    else if (hover?.body) stage.dataset.hover = "bone-body";
    else delete stage.dataset.hover;
  }
  refreshCanvas();
}

function endPointer(event) {
  if (!pointer || event.pointerId !== pointer.id) return;
  const canceled = event.type !== "pointerup";
  if (pointer.kind === "add") {
    if (!canceled && Math.hypot(preview.head[0] - preview.tail[0], preview.head[1] - preview.tail[1]) * view.scale > 3) {
      const previous = structuredClone(spec);
      const parent = currentBone(placementParent);
      const bone = { id: nextBoneId(parent), type: parent?.type ?? "rigid", parent: parent?.id ?? null, ...preview };
      if (parent?.physics !== undefined) bone.physics = parent.physics;
      spec.bones.push(bone);
      syncChains();
      selectBone(bone);
      recordSpecChange(previous, parent?.id);
    }
    preview = undefined;
  } else if (pointer.kind === "bone") {
    if (canceled) {
      const originalBone = pointer.previous.bones.find((bone) => bone.id === pointer.bone.id);
      if (originalBone[pointer.key]) pointer.bone[pointer.key] = originalBone[pointer.key];
      else delete pointer.bone[pointer.key];
    } else {
      recordSpecChange(pointer.previous);
    }
    renderBones();
    renderProperties();
  } else if (pointer.kind === "bone-move") {
    if (canceled) {
      for (const snap of pointer.snapshots) {
        snap.bone.head = snap.head;
        snap.bone.tail = snap.tail;
        if (snap.pivot) snap.bone.pivot = snap.pivot;
        else delete snap.bone.pivot;
      }
    } else if (pointer.moved) {
      recordSpecChange(pointer.previous, pointer.bone.id);
    }
    renderBones();
    renderProperties();
  } else if (pointer.kind === "paint" && pointer.old.size) {
    if (canceled) restorePixels(pointer.asset, pointer.mask, pointer.old);
    else recordStroke(pointer.asset, pointer.mask, pointer.old);
  }
  pointer = undefined;
  document.body.classList.remove("canvas-dragging");
  updateCursor();
  refreshCanvas();
}

function changeMode(next) {
  mode = next;
  for (const control of $("modes").querySelectorAll("button")) marked(control, control.dataset.mode === mode);
  refreshCanvas();
}

async function initialize() {
  try {
    const response = await fetch("/api/workspace");
    if (!response.ok) throw new Error("无法读取本机工作区");
    workspace = await response.json();
    ({ manifest, spec } = workspace);
    const name = manifest.psdPath.split(/[\\/]/).pop();
    const groupPath = spec.source.psdGroupPath;
    $("document-name").textContent = groupPath ? `${name} · ${groupPath}` : name;
    $("document-name").title = manifest.psdPath;
    $("canvas-info").textContent = `${manifest.canvasWidth} × ${manifest.canvasHeight} px`;
    $("layer-count").textContent = `${manifest.layers.length} 层`;
    bindings = new Map(spec.layers.filter((binding) => workspace.assetIds[binding.id])
      .map((binding) => [workspace.assetIds[binding.id], binding]));
    for (const layer of manifest.layers) layerAssets.set(layer.id, layer);
    for (const group of manifest.groups) layerGroups.set(group.id, group);
    roleGroup = manifest.groups.find((group) => group.psdPath === groupPath)?.id;
    const inRole = (asset) => asset?.visible && (!roleGroup || groupAncestors(asset.group).includes(roleGroup));
    const initial = spec.layers.find((entry) => weighted.has(entry.bind) && inRole(assetOf(entry.id)));
    selectedLayer = assetOf(initial?.id)?.id ?? sortedLayers().reverse().find((layer) => layer.asset && inRole(layer))?.id;
    if (roleGroup) {
      const expanded = new Set([...groupAncestors(roleGroup), ...groupAncestors(layerAssets.get(selectedLayer)?.group)]);
      for (const group of manifest.groups.filter((entry) => !expanded.has(entry.id))) groupsClosed.add(group.id);
    } else {
      for (const group of manifest.groups.filter((entry) => !entry.visible)) groupsClosed.add(group.id);
    }
    renderPanels();
    const images = manifest.layers.filter((layer) => layer.preview);
    let next = 0;
    await Promise.all(Array.from({ length: 6 }, async () => {
      for (let index = next++; index < images.length; index = next++) {
        const layer = images[index];
        layer.image = await imageFrom("/" + layer.preview);
      }
    }));
    active = true;
    $("loading").hidden = true;
    const current = isCurrentSpec();
    if (current) $("document-state").textContent = spec.bones.length ? "已载入 v1.1 初稿" : "已载入 PSD";
    else {
      const unplaced = spec.layers.length - bindings.size;
      $("document-state").textContent = unplaced ? `v1 初稿 · ${unplaced} 层待补 PSD 索引` : "v1 初稿 · 升级至 v1.1 后可编辑";
      $("document-state").title = "旧版只读预览。升级到 v1.1 后可编辑和保存。";
    }
    $("confirm").disabled = !current;
    $("add-bone").disabled = !current;
    const initialBounds = boundsForGroup(roleGroup);
    if (initialBounds) fitBounds(initialBounds);
    else fitCanvas();
    renderProperties();
    syncLayerHeatmap(layerAssets.get(selectedLayer));
    document.querySelector(".layer-row[aria-pressed='true']")?.scrollIntoView({ block: "nearest" });
  } catch (error) {
    $("document-state").textContent = "加载失败";
    $("loading").textContent = error.message;
  }
}

async function ensureAlpha(asset) {
  if (asset.alphaPixels instanceof Uint8Array && asset.alphaPixels.length === asset.width * asset.height) {
    return asset.alphaPixels;
  }
  if (!asset.alphaLoading) {
    asset.alphaLoading = (async () => {
      const response = await fetch("/api/alpha/" + encodeURIComponent(asset.id));
      if (!response.ok) throw new Error("无法读取图层透明度");
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length !== asset.width * asset.height) throw new Error("图层透明度尺寸与画布不一致");
      asset.alphaPixels = bytes;
      return bytes;
    })().finally(() => { asset.alphaLoading = undefined; });
  }
  return asset.alphaLoading;
}

async function ensureRigidOverlay(asset) {
  if (rigidOverlays.has(asset.id)) return rigidOverlays.get(asset.id).ready;
  const entry = { overlay: newSurface(asset.width, asset.height) };
  const painter = entry.overlay.getContext("2d");
  const rgba = painter.createImageData(asset.width, asset.height);
  entry.ready = (async () => {
    const alpha = await ensureAlpha(asset);
    for (let index = 0; index < alpha.length; index += 1) {
      const pixel = index * 4;
      rgba.data[pixel] = 43;
      rgba.data[pixel + 1] = 89;
      rgba.data[pixel + 2] = 255;
      rgba.data[pixel + 3] = Math.round(alpha[index] * .48);
    }
    painter.putImageData(rgba, 0, 0);
    return entry;
  })().catch((error) => {
    rigidOverlays.delete(asset.id);
    throw error;
  });
  rigidOverlays.set(asset.id, entry);
  return entry.ready;
}

function updateHeatmapLegend() {
  const box = $("heatmap-legend");
  if (!box) return;
  marked($("show-heatmap"), showMask);
  const asset = layerAssets.get(selectedLayer);
  const binding = asset ? bindings.get(asset.id) : null;
  if (!active || !showMask || !asset?.asset || tool === "add" || !binding || binding.bind === "none") {
    box.hidden = true;
    return;
  }
  const mainLabel = currentBone(binding.mainBone)?.name ?? binding.mainBone ?? "主骨";
  box.replaceChildren();
  if (weighted.has(binding.bind)) {
    const endId = binding.candidates?.at(-1);
    const endLabel = currentBone(endId)?.name ?? endId ?? "候选骨";
    const head = element("div", "hl-title");
    head.append(element("span", null, `权重热力图 · ${asset.name}`), element("span", null, types[binding.bind]));
    const ticks = element("div", "hl-ticks");
    ticks.append(element("span", null, `0 ${mainLabel}`), element("span", null, "128"), element("span", null, `255 ${endLabel}`));
    box.append(head, element("div", "hl-bar"), ticks);
    box.hidden = false;
  } else if (binding.bind === "rigid") {
    const head = element("div", "hl-title");
    head.append(element("span", null, `刚性单色 · ${asset.name}`), element("span", null, "100% 跟主骨"));
    const ticks = element("div", "hl-ticks");
    ticks.append(element("span", null, `整层绑定至 ${mainLabel}`), element("span", null, "无渐变权重图"));
    box.append(head, element("div", "hl-bar solid"), ticks);
    box.hidden = false;
  } else {
    box.hidden = true;
  }
}

function syncLayerHeatmap(asset) {
  updateHeatmapLegend();
  if (!showMask || !asset?.asset) {
    refreshCanvas();
    return;
  }
  const binding = bindings.get(asset.id);
  if (weighted.has(binding?.bind)) {
    ensureMask(asset, binding).then(() => {
      if (selectedLayer === asset.id) {
        updateHeatmapLegend();
        refreshCanvas();
      }
    }).catch(() => {});
  } else if (binding?.bind === "rigid") {
    ensureRigidOverlay(asset).then(() => {
      if (selectedLayer === asset.id) {
        updateHeatmapLegend();
        refreshCanvas();
      }
    }).catch(() => {});
  }
  refreshCanvas();
}

function setShowMask(next) {
  showMask = Boolean(next);
  if (!showMask && tool === "brush") setTool("select");
  marked($("show-heatmap"), showMask);
  syncLayerHeatmap(layerAssets.get(selectedLayer));
  renderProperties();
}

async function ensureMask(asset, binding) {
  if (weights.has(asset.id)) return weights.get(asset.id).ready;
  const mask = {
    values: new Uint8Array(asset.width * asset.height),
    overlay: newSurface(asset.width, asset.height),
    historical: [],
    changed: false,
  };
  mask.painter = mask.overlay.getContext("2d");
  mask.rgba = mask.painter.createImageData(asset.width, asset.height);
  mask.ready = (async () => {
    await ensureAlpha(asset);
    if (binding.weightMap) {
      const image = await imageFrom("/" + binding.weightMap.split("/").map(encodeURIComponent).join("/"));
      const pixels = imagePixels(image);
      for (let index = 0; index < mask.values.length; index += 1) mask.values[index] = pixels[index * 4];
    }
    for (let index = 0; index < mask.values.length; index += 1) colorPixel(asset, mask, index);
    mask.painter.putImageData(mask.rgba, 0, 0);
    return mask;
  })().catch((error) => {
    weights.delete(asset.id);
    throw error;
  });
  weights.set(asset.id, mask);
  return mask.ready;
}

function colorPixel(asset, mask, index) {
  const v = mask.values[index] / 255;
  let r, g, b;
  if (v <= 1 / 3) {
    const t = v * 3;
    r = 43 + (0 - 43) * t;
    g = 89 + (196 - 89) * t;
    b = 255 + (212 - 255) * t;
  } else if (v <= 2 / 3) {
    const t = (v - 1 / 3) * 3;
    r = 0 + (255 - 0) * t;
    g = 196 + (208 - 196) * t;
    b = 212 + (43 - 212) * t;
  } else {
    const t = (v - 2 / 3) * 3;
    r = 255 + (255 - 255) * t;
    g = 208 + (59 - 208) * t;
    b = 43 + (48 - 43) * t;
  }
  const pixel = index * 4;
  mask.rgba.data[pixel] = Math.round(r);
  mask.rgba.data[pixel + 1] = Math.round(g);
  mask.rgba.data[pixel + 2] = Math.round(b);
  mask.rgba.data[pixel + 3] = Math.round(asset.alphaPixels[index] * .72);
}

function renderRigidHeatmapPanel(container, asset, binding) {
  const section = element("section", "mask-panel");
  const mainLabel = currentBone(binding.mainBone)?.name ?? binding.mainBone ?? "未指定主骨";
  section.append(element("h3", "minor-title", "权重热力图（刚性）"), element("div", "mask-legend solid"));
  const legend = element("div", "legend-labels");
  legend.append(element("span", null, `单色 · 整层跟随 ${mainLabel}`), element("span", null, "无渐变权重图"));
  section.append(legend);
  const tools = element("div", "mask-tools");
  const show = marked(button("显示权重", () => setShowMask(!showMask)), showMask);
  show.dataset.viewOnly = "";
  tools.append(show);
  section.append(tools);
  section.append(note("刚性层不生成灰度权重图，画布单色覆盖表示整层 100% 跟随主骨。"));
  container.append(section);
}

function renderMaskTools(container, asset, binding) {
  const section = element("section", "mask-panel");
  section.append(element("h3", "minor-title", "摆动权重"), element("div", "mask-legend"));
  const legend = element("div", "legend-labels");
  legend.append(element("span", null, "0 · 钉死"), element("span", null, "255 · 自由"));
  section.append(legend);

  function operation(action) {
    return async () => {
      try {
        const mask = await ensureMask(asset, binding);
        if (selectedLayer !== asset.id || focus !== "layer") return;
        action(mask);
        renderProperties();
        refreshCanvas();
      } catch {
        section.append(element("p", "note warning", "无法加载该图层的初稿权重图。"));
      }
    };
  }

  const tools = element("div", "mask-tools");
  const show = marked(button("显示权重", operation(() => {
    showMask = !showMask;
    if (!showMask && tool === "brush") setTool("select");
    updateHeatmapLegend();
  })), showMask);
  show.dataset.viewOnly = "";
  const paint = marked(button("笔刷", operation(() => {
    setTool(tool === "brush" ? "select" : "brush");
    if (tool === "brush") showMask = true;
    updateHeatmapLegend();
  })), tool === "brush");
  const undo = button("撤销", operation((mask) => undoMask(asset, mask)));
  undo.disabled = !weights.get(asset.id)?.historical.length;
  tools.append(show, paint, undo);
  section.append(tools);

  const sliders = element("div", "fields-two");
  for (const [key, label, minimum, maximum] of [
    ["size", "直径 (px)", 1, 700], ["feather", "羽化 (%)", 0, 100],
    ["strength", "强度 (%)", 1, 100], ["value", "灰度", 0, 255],
  ]) {
    const row = element("div", "brush-setting");
    const slider = element("input");
    const value = element("input");
    slider.type = "range";
    slider.setAttribute("aria-label", label + "滑块");
    value.type = "number";
    for (const input of [slider, value]) {
      input.min = minimum;
      input.max = maximum;
      input.step = "1";
      input.value = brush[key];
    }
    function change(next) {
      brush[key] = Math.round(clamp(next, minimum, maximum));
      slider.value = brush[key];
      refreshCanvas();
    }
    slider.addEventListener("input", () => {
      change(slider.valueAsNumber);
      value.value = brush[key];
    });
    value.addEventListener("input", () => {
      if (value.validity.valid && Number.isFinite(value.valueAsNumber)) change(value.valueAsNumber);
    });
    value.addEventListener("change", () => {
      if (Number.isFinite(value.valueAsNumber)) change(value.valueAsNumber);
      value.value = brush[key];
    });
    row.append(field(label, value), slider);
    sliders.append(row);
  }
  section.append(sliders);
  const presets = element("div", "presets");
  presets.append(...[
    ["rigid", "整体刚性"], ["gradient", "根到梢渐变"], ["joint", "关节混合"],
  ].map(([name, label]) => button(label, operation((mask) => {
    showMask = true;
    preset(asset, binding, mask, name);
  }))));
  section.append(presets);
  section.append(note("笔刷作用于有色像素；确认时将边缘权重向透明区外推。"));
  container.append(section);
}

function stamp(stroke, [x, y]) {
  const { asset, mask, old } = stroke;
  const rx = x - asset.x;
  const ry = y - asset.y;
  const radius = brush.size / 2;
  const left = Math.max(0, Math.floor(rx - radius));
  const top = Math.max(0, Math.floor(ry - radius));
  const right = Math.min(asset.width, Math.ceil(rx + radius));
  const bottom = Math.min(asset.height, Math.ceil(ry + radius));
  if (right <= left || bottom <= top) return;
  const feather = radius * brush.feather / 100;
  const inner = radius - feather;
  for (let row = top; row < bottom; row += 1) {
    for (let col = left; col < right; col += 1) {
      const index = row * asset.width + col;
      if (!asset.alphaPixels?.[index]) continue;
      const distance = Math.hypot(col + .5 - rx, row + .5 - ry);
      if (distance >= radius) continue;
      const edge = distance <= inner ? 1 : (radius - distance) / feather;
      const influence = edge * edge * (3 - 2 * edge) * brush.strength / 100;
      const current = mask.values[index];
      const value = Math.round(current + (brush.value - current) * influence);
      if (value === current) continue;
      if (!old.has(index)) old.set(index, current);
      mask.values[index] = value;
      colorPixel(asset, mask, index);
    }
  }
  mask.painter.putImageData(mask.rgba, 0, 0, left, top, right - left, bottom - top);
}

function chainGradient(binding) {
  const points = [binding.mainBone, ...(binding.candidates ?? [])]
    .map((id) => currentBone(id)).map((bone) => bone?.pivot ?? bone?.head);
  if (points.length < 2 || points.some((point) => !point)) return null;
  const intervals = points.length - 1;
  const segments = points.slice(0, -1).map(([x, y], index) => {
    const [nextX, nextY] = points[index + 1];
    const dx = nextX - x;
    const dy = nextY - y;
    return { x, y, dx, dy, square: dx * dx + dy * dy, index };
  }).filter((segment) => segment.square);
  if (!segments.length) return null;
  return (x, y) => {
    let nearest = Infinity;
    let position = 0;
    for (const segment of segments) {
      const rx = x - segment.x;
      const ry = y - segment.y;
      const t = clamp((rx * segment.dx + ry * segment.dy) / segment.square, 0, 1);
      const distance = (rx - t * segment.dx) ** 2 + (ry - t * segment.dy) ** 2;
      if (distance < nearest) {
        nearest = distance;
        position = (segment.index + t) / intervals;
      }
    }
    return position;
  };
}

function preset(asset, binding, mask, kind) {
  const start = currentBone(binding.mainBone);
  const end = currentBone(binding.candidates?.at(-1));
  if (kind !== "rigid" && (!start || !end)) {
    $("document-state").textContent = "预设需要先设置主骨和候选骨";
    return false;
  }
  const a = start?.pivot ?? start?.head;
  const b = end?.tail;
  const joint = end?.pivot ?? end?.head;
  const dx = a && b ? b[0] - a[0] : 0;
  const dy = a && b ? b[1] - a[1] : 0;
  const length = Math.hypot(dx, dy);
  const useChain = kind === "gradient" && binding.bind === "chain";
  const alongChain = useChain ? chainGradient(binding) : null;
  if (useChain ? !alongChain : kind !== "rigid" && !length) {
    $("document-state").textContent = "预设需要不重合的骨骼节点";
    return false;
  }
  const old = new Map();
  for (let row = 0; row < asset.height; row += 1) {
    for (let col = 0; col < asset.width; col += 1) {
      const index = row * asset.width + col;
      if (!asset.alphaPixels?.[index]) continue;
      let value = 0;
      if (kind !== "rigid") {
        const x = col + asset.x + .5;
        const y = row + asset.y + .5;
        const origin = kind === "joint" ? joint : a;
        const projected = ((x - origin[0]) * dx + (y - origin[1]) * dy) / length;
        const position = alongChain ? alongChain(x, y) :
          kind === "joint" ? .5 + projected / Math.max(15, length * .25) : projected / length;
        value = Math.round(clamp(position, 0, 1) * 255);
      }
      if (value === mask.values[index]) continue;
      old.set(index, mask.values[index]);
      mask.values[index] = value;
      colorPixel(asset, mask, index);
    }
  }
  mask.painter.putImageData(mask.rgba, 0, 0);
  if (old.size) recordStroke(asset, mask, old);
  return true;
}

function recordStroke(asset, mask, previous) {
  const indices = new Uint32Array(previous.size);
  const values = new Uint8Array(previous.size);
  let index = 0;
  for (const [pixel, value] of previous) {
    indices[index] = pixel;
    values[index] = value;
    index += 1;
  }
  const stroke = { indices, values };
  mask.historical.push(stroke);
  if (mask.historical.length > 20) {
    const expired = mask.historical.shift();
    const index = history.findIndex((entry) => entry.stroke === expired);
    if (index >= 0) history.splice(index, 1);
  }
  remember({ kind: "mask", asset, mask, stroke });
  mask.changed = true;
  dirty();
  if (selectedLayer === asset.id) renderProperties();
}

function restorePixels(asset, mask, changes) {
  for (const [pixel, value] of changes) {
    mask.values[pixel] = value;
    colorPixel(asset, mask, pixel);
  }
  mask.painter.putImageData(mask.rgba, 0, 0);
}

function undoMask(asset, mask) {
  const stroke = mask.historical.pop();
  if (!stroke) return;
  const index = history.findIndex((entry) => entry.stroke === stroke);
  if (index >= 0) history.splice(index, 1);
  function* changes() {
    for (let index = 0; index < stroke.indices.length; index += 1) {
      yield [stroke.indices[index], stroke.values[index]];
    }
  }
  restorePixels(asset, mask, changes());
  dirty();
  renderProperties();
}

function maskPNG(asset, mask) {
  const scratch = newSurface(asset.width, asset.height);
  const painter = scratch.getContext("2d");
  const picture = painter.createImageData(asset.width, asset.height);
  for (let index = 0; index < mask.values.length; index += 1) {
    const pixel = index * 4;
    picture.data[pixel] = mask.values[index];
    picture.data[pixel + 1] = mask.values[index];
    picture.data[pixel + 2] = mask.values[index];
    picture.data[pixel + 3] = 255;
  }
  painter.putImageData(picture, 0, 0);
  return scratch.toDataURL("image/png").split(",")[1];
}

function confirmDialog() {
  $("confirm-message").textContent = "将当前校准结果保存到角色目录，同时保留 PSD 对应的初稿和结构化差异。";
  $("confirm-message").classList.remove("warning");
  $("confirm-path").textContent = workspace.output;
  $("save-confirmed").hidden = false;
  $("cancel-confirm").textContent = "返回编辑";
  $("confirmation").showModal();
}

async function saveConfirmed() {
  const control = $("save-confirmed");
  if (control.disabled) return;
  control.disabled = true;
  $("confirm-message").textContent = "正在写入确认版…";
  $("confirm-message").classList.remove("warning");
  try {
    const edited = structuredClone(spec);
    const masks = {};
    for (const layer of edited.layers) {
      layer.weightMap = weighted.has(layer.bind) ? `weights/confirmed/${layer.id}.png` : null;
      const asset = assetOf(layer.id);
      const mask = weights.get(asset.id);
      if (layer.weightMap && mask?.changed) masks[layer.id] = maskPNG(asset, mask);
    }
    const snapshotRevision = revision;
    const response = await fetch("/api/confirm", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ spec: edited, masks }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    $("confirm-message").textContent = "已保存。" + result.diff.summary + "。";
    $("confirm-path").textContent = result.directory;
    $("cancel-confirm").textContent = "关闭";
    control.hidden = true;
    savedRevision = snapshotRevision;
    $("document-state").textContent = revision === savedRevision ? "已保存确认版" : "有待确认的修改";
  } catch (error) {
    $("confirm-message").textContent = error.message;
    $("confirm-message").classList.add("warning");
  } finally {
    control.disabled = false;
  }
}

$("filter").addEventListener("input", () => { if (active) renderLayerList(); });
$("modes").addEventListener("click", (event) => {
  const next = event.target.dataset.mode;
  if (next) changeMode(next);
});
$("show-heatmap").addEventListener("click", () => {
  if (!active) return;
  setShowMask(!showMask);
});
$("show-bones").addEventListener("click", () => {
  showBones = !showBones;
  marked($("show-bones"), showBones);
  refreshCanvas();
});
$("move-children").addEventListener("click", () => {
  moveWithChildren = !moveWithChildren;
  marked($("move-children"), moveWithChildren);
});
$("add-bone").addEventListener("click", () => {
  if (!active) return;
  if (tool === "add") setTool("select");
  else startBonePlacement(focus === "bone" ? currentBone(selectedBone) : undefined);
});
$("fit").addEventListener("click", fitCanvas);
$("focus-target").addEventListener("change", (event) => {
  const target = event.target.value;
  event.target.value = "";
  if (!active) return;
  const bounds = focusBounds(target);
  if (bounds) fitBounds(bounds, target === "bone" ? 100 : 40);
  else $("document-state").textContent = "请先选中对应的图层或骨骼";
});
$("zoom-in").addEventListener("click", () => zoom(1.2));
$("zoom-out").addEventListener("click", () => zoom(1 / 1.2));
$("confirm").addEventListener("click", confirmDialog);
$("close-confirmation").addEventListener("click", () => $("confirmation").close());
$("cancel-confirm").addEventListener("click", () => $("confirmation").close());
$("save-confirmed").addEventListener("click", saveConfirmed);
stage.addEventListener("wheel", (event) => {
  if (!active || event.target.closest(".overlap")) return;
  event.preventDefault();
  const pixels = event.deltaMode ? event.deltaY * 18 : event.deltaY;
  setScale(view.scale * Math.exp(clamp(-pixels * .0016, -1, 1)), mouse(event));
}, { passive: false });
stage.addEventListener("pointerdown", beginPointer);
stage.addEventListener("pointermove", movePointer);
stage.addEventListener("pointerup", endPointer);
stage.addEventListener("pointercancel", endPointer);
stage.addEventListener("lostpointercapture", endPointer);
stage.addEventListener("pointerleave", () => { cursor = undefined; refreshCanvas(); });
document.addEventListener("selectstart", (event) => { if (pointer) event.preventDefault(); });
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    $("overlap").hidden = true;
    if (pointer?.kind === "add") {
      const pointerId = pointer.id;
      endPointer({ pointerId, type: "pointercancel" });
      if (stage.hasPointerCapture(pointerId)) stage.releasePointerCapture(pointerId);
    }
    setTool("select");
    refreshCanvas();
  }
  if (!active || $("confirmation").open) return;
  if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === "z" &&
      !event.target.closest("input:not([readonly]),textarea,[contenteditable]")) {
    const edit = history.pop();
    if (!edit) return;
    event.preventDefault();
    if (edit.kind === "spec") restoreSpec(edit.previous, edit.boneId);
    else undoMask(edit.asset, edit.mask);
    return;
  }
  if (event.target.closest("input,select,textarea,button")) return;
  if (event.code === "Space") {
    event.preventDefault();
    space = true;
    updateCursor();
  }
});
function endSpace() {
  space = false;
  updateCursor();
}
window.addEventListener("keyup", (event) => { if (event.code === "Space") endSpace(); });
window.addEventListener("blur", endSpace);
window.addEventListener("beforeunload", (event) => {
  if (revision !== savedRevision) event.preventDefault();
});
new ResizeObserver(() => { if (active) refreshCanvas(); }).observe(stage);
initialize();
