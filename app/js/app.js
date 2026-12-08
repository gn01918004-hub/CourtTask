/* 法院囑託略圖編輯系統 — 主程式 */
(function () {
  'use strict';
  var M = Model, R = Render, G = Geom;
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };

  var App = window.App = {
    P: M.newProject(), cad: null,
    sel: null,          // {kind:'el'|'feature'|'flabel'|'seg'|'uline'|'ptext'|'anno', id/idx, mapId}
    selCell: null,      // {r0,c0,r1,c1}
    tool: 'select',
    view: { z: 2, ox: -10, oy: -10 },
    undo: [], redo: [], lastSnap: null,
    draw: null,         // 繪製中的多邊形 / 線
    guides: [], snapPt: null, space: false,
    planCads: [null],   // 各方案的圖資（可共用同一份）
    folds: {}           // 面板裡各收合區塊的開合狀態
  };
  var svg, stage;

  /* ================= 工具 ================= */
  function toast(msg, ms) {
    var t = $('#toast'); t.textContent = msg; t.classList.add('show');
    var lm = $('#lastMsg'); if (lm) { lm.textContent = msg; lm.title = '最近一則訊息：' + msg; }   // 訊息消失後仍留在狀態列
    clearTimeout(toast._t); toast._t = setTimeout(function () { t.classList.remove('show'); }, ms || 2600);
  }
  function round(v, d) { var k = Math.pow(10, d == null ? 2 : d); return Math.round(v * k) / k; }
  function elById(id) { return App.P.elements.filter(function (e) { return e.id === id; })[0]; }
  function featById(id) { return App.P.features.filter(function (f) { return f.id === id; })[0]; }
  function maps() { return App.P.elements.filter(function (e) { return e.type === 'map'; }); }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } }

  /* ================= 復原 / 自動儲存 ================= */
  function snap() { return JSON.stringify(App.P); }
  function changed() {
    clearTimeout(changed._t);
    changed._t = setTimeout(checkpoint, 350);
  }
  /* 復原紀錄每一筆＝{ s: 專案內容, c: 當時的圖資 }。圖資（匯入的 DXF）不在專案 JSON 裡，
     所以要一起記，復原「匯入 DXF」時圖資才會跟著退回，線段樣式不會對到錯的線。 */
  /* 各方案的圖名加註：圖上有分割線 → 甲案、乙案…（依方案順序，分割會提好幾案，要分得出來）；現況圖不加註 */
  var planKindCache = new WeakMap();
  function planKind(i) {
    var P = App.P, cur = i === P.planIdx, src = cur ? P : P.plans[i].data, cad = cur ? App.cad : App.planCads[i];
    if (!src) return '';
    if (!cur && planKindCache.has(src)) { var c0 = planKindCache.get(src); if (c0.cad === cad) return c0.kind; }
    var have = {};
    if (cad) R.eachPiece({ segStyle: src.segStyle || {}, splits: src.splits || {}, layerRoles: src.layerRoles || {}, ovs: src.ovs }, cad, function (pc, role) { if (role === 'case' || role === 'split') have[role] = true; }, { keepMerged: true });
    (src.userLines || []).forEach(function (l) { have[l.role || 'case'] = true; });
    (src.features || []).forEach(function (f) { if (f.ov === 'split') have.split = true; });
    var kind = have.split ? 'split' : have.case ? 'case' : '';
    if (!cur) planKindCache.set(src, { cad: cad, kind: kind });
    return kind;
  }
  function updatePlanTags() {
    var P = App.P, n = 0, STEM = '甲乙丙丁戊己庚辛壬癸';
    var tags = P.plans.map(function (pl, i) {
      var k = planKind(i);
      if (k === 'split') { var t = (STEM[n % 10] || '') + (n >= 10 ? Math.floor(n / 10) : '') + '案'; n++; return t; }
      return '';
    });
    var changedTags = JSON.stringify(tags) !== JSON.stringify(P.planTags || []);
    if (changedTags) { P.planTags = tags; renderPlanSel(); render(); }
    return changedTags;
  }
  function checkpoint() {
    updatePlanTags();
    var cur = snap();
    if (cur === App.lastSnap && App.cad === App.lastCad) return;
    if (App.lastSnap) { App.undo.push({ s: App.lastSnap, c: App.lastCad }); if (App.undo.length > 200) App.undo.shift(); }
    App.redo = []; App.lastSnap = cur; App.lastCad = App.cad;
    setDirty(true); autosave(); updateSteps();
  }
  function resetHistory() { App.undo = []; App.redo = []; App.lastSnap = snap(); App.lastCad = App.cad; }
  function restoreSnap(e) {
    App.lastSnap = e.s; App.lastCad = e.c;
    App.P = JSON.parse(e.s); App.sel = null; App.selCell = null; App.draw = null; App.measure = null; App.tableEdit = null;
    App.cad = e.c || null; App.planCads[App.P.planIdx] = App.cad;
    setDirty(true); refreshAll(); autosave();
  }
  function undo() {
    checkpoint();
    if (!App.undo.length) return toast('沒有可復原的動作');
    App.redo.push({ s: App.lastSnap, c: App.lastCad }); restoreSnap(App.undo.pop());
  }
  function redo() {
    if (!App.redo.length) return;
    App.undo.push({ s: App.lastSnap, c: App.lastCad }); restoreSnap(App.redo.pop());
  }
  /* 尚未儲存的修改：標題列顯示 ●，關閉分頁或開啟其他檔案前提醒 */
  function setDirty(on) {
    App.dirty = !!on; updateTitle();
  }
  function updateTitle() {
    var name = fileHandle && fileHandle.name ? fileHandle.name : defaultName();
    document.title = (App.dirty ? '● ' : '') + name + ' － 法院略圖繪製系統';
    var fn = $('#fileName'); if (fn) { fn.textContent = (App.dirty ? '● ' : '') + name; fn.title = App.dirty ? '有尚未儲存的修改（Ctrl+S 儲存）' : '目前的專案'; fn.classList.toggle('dirty', !!App.dirty); }
  }
  var IDB = {
    db: null,
    open: function () {
      if (IDB.db) return Promise.resolve(IDB.db);
      return new Promise(function (res, rej) {
        try {
          var r = indexedDB.open('courttask', 1);
          r.onupgradeneeded = function () { r.result.createObjectStore('kv'); };
          r.onsuccess = function () { IDB.db = r.result; res(IDB.db); };
          r.onerror = function () { rej(r.error); };
        } catch (e) { rej(e); }
      });
    },
    put: function (k, v) {
      return IDB.open().then(function (db) {
        return new Promise(function (res, rej) { var tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').put(v, k); tx.oncomplete = res; tx.onerror = function () { rej(tx.error); }; });
      });
    },
    get: function (k) {
      return IDB.open().then(function (db) {
        return new Promise(function (res, rej) { var r = db.transaction('kv').objectStore('kv').get(k); r.onsuccess = function () { res(r.result); }; r.onerror = function () { rej(r.error); }; });
      });
    }
  };
  function autosave() {
    clearTimeout(autosave._t);
    autosave._t = setTimeout(function () {
      var text = JSON.stringify(fileData());
      function done(ok) { $('#saveState').textContent = ok ? '已自動暫存 ' + new Date().toLocaleTimeString() : '自動暫存失敗（請手動儲存）'; }
      IDB.put('autosave', text).then(function () { done(true); }, function () { done(lsSet('courttask.autosave', text)); });
    }, 800);
  }

  /* ================= 檔案 ================= */
  function packCad(cad) {
    if (!cad) return null;
    var layers = [], li = {};
    function L(n) { if (li[n] == null) { li[n] = layers.length; layers.push(n); } return li[n]; }
    return {
      name: cad.name, layers: layers,
      lines: cad.lines.map(function (l) { return l.color != null ? [L(l.layer), l.x1, l.y1, l.x2, l.y2, l.color] : [L(l.layer), l.x1, l.y1, l.x2, l.y2]; }),
      texts: cad.texts.map(function (t) { return [L(t.layer), t.x, t.y, t.h, t.rot, t.text, t.h72, t.v73]; }),
      arcs: cad.arcs || []
    };
  }
  function unpackCad(c) {
    if (!c) return null;
    return {
      name: c.name,
      lines: c.lines.map(function (a) { return { layer: c.layers[a[0]], x1: a[1], y1: a[2], x2: a[3], y2: a[4], color: a[5] }; }),
      texts: c.texts.map(function (a) { return { layer: c.layers[a[0]], x: a[1], y: a[2], h: a[3], rot: a[4], text: a[5], h72: a[6], v73: a[7] }; }),
      arcs: c.arcs || []
    };
  }
  function fileData() {
    App.planCads[App.P.planIdx] = App.cad;
    var cads = [], refs = App.P.plans.map(function (pl, i) {
      var c = App.planCads[i]; if (!c) return -1;
      var j = cads.indexOf(c); if (j < 0) { cads.push(c); j = cads.length - 1; }
      return j;
    });
    return { app: 'CourtTask', format: 2, savedAt: new Date().toISOString(), project: App.P, cads: cads.map(packCad), planCad: refs };
  }
  function loadData(d) {
    if (!d || !d.project) throw new Error('不是本系統的專案檔');
    if (d.project.settings && d.project.settings.titleAuto == null) d.project.settings.titleAuto = false;   // 舊專案的圖名維持原樣，不自動加註
    App.P = upgrade(d.project);
    if (d.cads) {
      var cads = d.cads.map(unpackCad);
      App.planCads = App.P.plans.map(function (pl, i) { var r = (d.planCad || [])[i]; return r >= 0 ? cads[r] : null; });
    } else App.planCads = [unpackCad(d.cad)];
    App.cad = App.planCads[App.P.planIdx] || null;
    resetHistory(); App.sel = null; App.selCell = null; App.draw = null; App.measure = null; App.tableEdit = null;
    setDirty(false); refreshAll(); fitView();
  }
  function upgrade(P) {
    var base = M.newProject();
    ['styles', 'sheet', 'output', 'settings', 'fields'].forEach(function (k) { P[k] = Object.assign(base[k], P[k] || {}); });
    P.output.k8 = Object.assign(M.newProject().output.k8, P.output.k8 || {});
    // 8K 紙（紙夾標示 267×388）實際是橫放：寬 388、高 267。舊專案／舊範本存的是直式，開啟時改成橫式
    if (+P.output.k8.w === 267 && +P.output.k8.h === 388) { P.output.k8.w = 388; P.output.k8.h = 267; }
    P.userLines = P.userLines || []; P.annos = P.annos || []; P.features = P.features || [];
    P.segStyle = P.segStyle || {}; P.textOver = P.textOver || {}; P.layerRoles = P.layerRoles || {}; P.splits = P.splits || {};
    if (!P.plans || !P.plans.length) { P.plans = [{ name: '方案1', data: null }]; P.planIdx = 0; }
    P.ovs = P.ovs || clone(base.ovs); P.activeOv = P.activeOv || 'case'; P.merge = P.merge || clone(base.merge);
    if (P.ovs.split && !P.ovs.split.schemeSet) { P.ovs.split.codeScheme = 'stem'; P.ovs.split.schemeSet = true; }
    if (P.settings.codeScheme && !P.ovs.case._mig) { P.ovs.case.codeScheme = P.ovs.case.codeScheme || P.settings.codeScheme; }
    ['parcelLine', 'caseLine', 'splitLine', 'otherLine'].forEach(function (k) { P.styles[k] = Object.assign({}, base.styles[k], P.styles[k] || {}); });
    // 舊專案、舊範本補上套印依據（每個方案的版面都補；使用者自己刪掉的不再補）
    if (!P.noOverNote) [P.elements].concat((P.plans || []).map(function (pl) { return pl.data && pl.data.elements; })).forEach(function (els) {
      if (els && !els.some(function (e) { return e.overOnly; })) els.push(M.overNote());
    });
    P.elements.forEach(function (e) {
      if (e.type === 'ftable' && !e.columns) {
        var keys = ['code', 'area', 'landNo', 'note'];
        e.columns = (e.headers || []).map(function (h, i) { return { key: keys[i] || 'note', header: h, fs: i === 3 ? e.noteFs : undefined }; });
        delete e.headers;
      }
    });
    return P;
  }
  function defaultName() {
    var f = App.P.fields;
    return f.caseName || (f.section || f.landNo ? (f.section || '') + (f.landNo || '') + '略圖' : '未命名');
  }
  function download(name, text, type) {
    var blob = new Blob([text], { type: type || 'application/octet-stream' });
    var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }
  var fileHandle = null;
  function saveProject(saveAs) {
    checkpoint();
    var text = JSON.stringify(fileData());
    var name = defaultName() + '.ctp';
    if (window.showSaveFilePicker) {
      var p = (!saveAs && fileHandle) ? Promise.resolve(fileHandle) :
        window.showSaveFilePicker({ suggestedName: name, types: [{ description: '略圖專案', accept: { 'application/json': ['.ctp'] } }] });
      p.then(function (h) {
        fileHandle = h;
        return h.createWritable().then(function (w) { return w.write(text).then(function () { return w.close(); }); });
      }).then(function () { setDirty(false); toast('已儲存：' + fileHandle.name); })
        .catch(function (e) { if (e && e.name !== 'AbortError') { download(name, text); setDirty(false); toast('已下載專案檔'); } });
    } else { download(name, text); setDirty(false); toast('已下載專案檔 ' + name); }
  }
  function readFile(file, asText) {
    return new Promise(function (res, rej) {
      var r = new FileReader();
      r.onload = function () { res(r.result); }; r.onerror = rej;
      if (asText) r.readAsText(file, 'utf-8'); else r.readAsArrayBuffer(file);
    });
  }
  function pickFiles(accept, multiple) {
    return new Promise(function (res) {
      var inp = document.createElement('input'); inp.type = 'file'; inp.accept = accept; inp.multiple = !!multiple;
      inp.onchange = function () { res(Array.prototype.slice.call(inp.files)); };
      inp.click();
    });
  }
  /* 開啟舊系統 SVMAP 的 .m02 → 轉成新專案（可直接修改） */
  function openM02(file) {
    return readFile(file).then(function (buf) {
      var m = M02.parse(buf), r = M02.toProject(m);
      checkpoint();
      App.P = upgrade(r.project); App.P.settings.titleAuto = false; App.cad = r.cad.lines.length || r.cad.texts.length ? r.cad : null;
      App.planCads = [App.cad]; fileHandle = null;
      App.P.fields.caseName = file.name.replace(/\.m02$/i, '');
      App.P.plans[0].name = '舊檔';
      App.P.elements = App.P.elements.filter(function (e) { return !e.overOnly; });   // 舊檔是已完成的成果，不自動加套印依據
      resetHistory(); App.sel = null; App.selCell = null;
      setDirty(false); refreshAll(); fitView(); autosave();
      var unk = Object.keys(r.report.unknown).length ? '；略過不支援的物件（影像等）' + Object.keys(r.report.unknown).map(function (k) { return r.report.unknown[k]; }).reduce(function (a, b) { return a + b; }, 0) + ' 個' : '';
      toast('已開啟舊檔 ' + file.name + '：圖紙物件 ' + r.report.sheet + '、圖資線 ' + r.cad.lines.length + '、文字 ' + r.cad.texts.length + unk, 6000);
      if (r.report.warnings.length) setTimeout(function () { alert('舊檔轉換說明：\n・' + r.report.warnings.join('\n・') + '\n\n轉換後的文字、表格都可以直接修改；原本的說明表是一般表格，若要改成自動產生，請新增「說明項目表」並用點選成面重建說明項目。'); }, 300);
    }).catch(function (e) { alert('無法讀取 .m02：' + (e && e.message || e)); });
  }
  function openProject() {
    // 用檔案存取 API 開啟時會拿到檔案控制代碼，之後按「儲存」就直接存回原檔，不必再選一次
    var useFS = window.showOpenFilePicker && !navigator.webdriver;
    var picked = useFS
      ? window.showOpenFilePicker({ types: [{ description: '略圖專案／舊系統 .m02', accept: { 'application/json': ['.ctp', '.json'], 'application/octet-stream': ['.m02'] } }] })
        .then(function (hs) { return hs[0].getFile().then(function (f) { return { file: f, handle: hs[0] }; }); })
      : pickFiles('.ctp,.json,.m02,.M02').then(function (fs) { return fs.length ? { file: fs[0], handle: null } : null; });
    picked.then(function (r) {
      if (!r) return;
      if (App.dirty && !confirm('目前的案件有尚未儲存的修改。\n\n按「確定」＝放棄這些修改，開啟「' + r.file.name + '」\n按「取消」＝回到目前的案件（可以先按儲存）')) return;
      if (/\.m02$/i.test(r.file.name)) { fileHandle = null; openM02(r.file); return; }
      return readFile(r.file, true).then(function (t) {
        try { fileHandle = null; loadData(JSON.parse(t)); fileHandle = r.handle; updateTitle(); toast('已開啟 ' + r.file.name); } catch (e) { alert('無法開啟：' + e.message); }
      });
    }).catch(function (e) { if (e && e.name !== 'AbortError') alert('無法開啟：' + (e && e.message || e)); });
  }

  /* ================= DXF 匯入 ================= */
  function importDXF() {
    pickFiles('.dxf,.DXF', true).then(function (files) {
      if (!files.length) return;
      Promise.all(files.map(function (f) { return readFile(f).then(function (b) { return { name: f.name, data: DXF.parse(DXF.decodeBytes(b)) }; }); }))
        .then(function (list) {
          var replace = true;
          if (App.cad && App.cad.lines.length) replace = confirm('目前方案已經有圖資。\n按「確定」= 取代現有圖資\n按「取消」= 合併加入（套疊，例如另加分割方案圖；座標不同時會依地籍線自動對位）');
          var old = replace ? { name: '', lines: [], texts: [], arcs: [] } : App.cad;
          var cad = { name: old.name, lines: old.lines.slice(), texts: old.texts.slice(), arcs: (old.arcs || []).slice() };
          if (replace) { App.P.segStyle = {}; App.P.textOver = {}; App.P.splits = {}; }
          // 重複線段只保留一條（layer 0 與 SPLIT 常重複）
          var seen = {};
          function key(x1, y1, x2, y2) { return [x1, y1, x2, y2].map(function (v) { return Math.round(v * 1000); }).join(','); }
          cad.lines.forEach(function (l, i) { seen[key(l.x1, l.y1, l.x2, l.y2)] = i; seen[key(l.x2, l.y2, l.x1, l.y1)] = i; });
          var dup = 0, alignMsg = [];
          var prev = App.cad && App.cad.lines.length ? App.cad : null;   // 取代時仍以原圖的座標為準
          list.forEach(function (it) {
            alignMsg.push(autoAlign(it, prev, cad, replace));
            it.data.lines.forEach(function (l) {
              var k = key(l.x1, l.y1, l.x2, l.y2), j = seen[k];
              if (j != null) { dup++; if (cad.lines[j].layer === '0' && l.layer !== '0') cad.lines[j] = l; return; }
              cad.lines.push(l); seen[k] = seen[key(l.x2, l.y2, l.x1, l.y1)] = cad.lines.length - 1;
            });
            cad.texts = cad.texts.concat(it.data.texts);
            cad.arcs = cad.arcs.concat(it.data.arcs || []);
            cad.name = (cad.name ? cad.name + ' + ' : '') + it.name;
          });
          App.cad = cad; App.planCads[App.P.planIdx] = cad;
          if (replace) { App.sel = null; App.selCell = null; App.draw = null; App.measure = null; }   // 舊圖資的線段／地號索引已失效
          if (!R.parseParcels(App.P.merge.parcels).length) {
            var det = R.detectMerge(App.P, App.cad);
            if (det.length >= 2) { App.P.merge.parcels = det.join('、'); App.P.merge.mode = App.P.merge.mode || 'x'; toast('偵測到合併記號：' + det.join('、') + '（可在「圖層」頁修改）', 5000); }
          }
          var tgt = App.cad.texts.filter(function (t) { return R.roleOf(App.P, t.layer, 'text') === 'target'; })[0];
          if (tgt && !App.P.fields.landNo) App.P.fields.landNo = tgt.text;
          maps().forEach(function (m) { if (m.cx == null || replace) centerMap(m, 'auto'); });
          var hv = presentOvs();
          if (hv.split && !hv.case) App.P.activeOv = 'split';
          if (hv.case && !hv.split) App.P.activeOv = 'case';
          refreshAll(); changed();
          alignMsg = alignMsg.filter(Boolean);
          toast('已匯入 ' + list.map(function (x) { return x.name; }).join('、') + '（線 ' + App.cad.lines.length + '，文字 ' + App.cad.texts.length + (dup ? '，略過重複線 ' + dup : '') + '）' +
            (alignMsg.length ? '\n' + alignMsg.join('\n') : ''), alignMsg.length ? 9000 : 4000);
          switchTab('layer');
        }).catch(function (e) { console.error(e); alert('匯入失敗：' + (e && e.message || e)); });
    });
  }

  /* 自動套疊：新檔的座標（TWD67、圖紙 mm、任意原點、旋轉）和現有地籍圖不同時，
     依兩邊的地籍線找出縮放、旋轉、平移套上去；再把重複的地籍線、地號去掉，只留一份。
     回傳要顯示給使用者的一句話（同座標時回傳空字串） */
  function autoAlign(it, prev, cad, replace) {
    var P = App.P, d = it.data;
    var isPar = function (l) { return R.roleOf(P, l.layer, 'line', l.color) === 'parcel'; };
    var isNo = function (t) { var r = R.roleOf(P, t.layer, 'text'); return r === 'parcelNo' || r === 'target'; };
    var refLines = cad.lines.concat(replace && prev ? prev.lines : []), refTexts = cad.texts.concat(replace && prev ? prev.texts : []);
    if (!refLines.length) return '';
    var rp = refLines.filter(isPar), ip = d.lines.filter(isPar);
    var ref = { lines: rp.length >= 10 ? rp : refLines, texts: refTexts.filter(isNo) };
    var inc = { lines: ip.length >= 10 ? ip : d.lines, texts: d.texts.filter(isNo) };
    var r = null, msg = '';
    var pts = function (ls) { return G.bbox([].concat.apply([], ls.map(function (l) { return [[l.x1, l.y1], [l.x2, l.y2]]; }))); };
    var a = pts(d.lines.length ? d.lines : [{ x1: 0, y1: 0, x2: 0, y2: 0 }]), b = pts(ref.lines), pad = 1500;
    var apart = a[2] < b[0] - pad || a[0] > b[2] + pad || a[3] < b[1] - pad || a[1] > b[3] + pad;
    var twCoord = a[0] > 140000 && a[2] < 360000 && a[1] > 2380000 && a[3] < 2820000;
    // 「取代」成另一個案件（同樣是台灣坐標、但相距很遠）就不必比對
    if (replace && !cad.lines.length && apart && twCoord) return '';
    try { r = Align.fit(ref, inc); } catch (e) { console.error(e); }
    if (r && r.T) {
      Align.apply(r.T, d);
      msg = '「' + it.name + '」座標和現有地籍圖不同，已依地籍線自動套疊：縮放 ×' + (+r.scale.toPrecision(6)) +
        '、旋轉 ' + r.rotDeg.toFixed(4) + '°，對上 ' + r.matched + ' 個界址點，誤差 ' + (r.rms * 100).toFixed(1) + ' cm';
      it.aligned = { scale: r.scale, rotDeg: r.rotDeg, matched: r.matched, rms: r.rms, T: r.T };
    } else if (!r && !replace) {
      if (a[2] < b[0] || a[0] > b[2] || a[3] < b[1] || a[1] > b[3])
        msg = '⚠「' + it.name + '」和現有地籍圖對不上（可能不是同一個地區，或檔案裡沒有地籍線），照原座標加入';
    }
    // 吸附與去重只對「合併加入」時已在圖上的資料做；取代時舊圖不保留
    // 吸附距離跟著套疊誤差走：資料精確時只吸 3 mm 內（不會把離界址點幾公分的分割點吸走），手繪的最多 5 cm
    var snapTol = r && r.T ? Math.min(0.05, Math.max(0.003, 3 * r.rms)) : 0.001;
    if (cad.lines.length) Align.snap(cad.lines, d, snapTol);
    if (cad.texts.length) d.texts = Align.dedupTexts(cad.texts, d.texts, 2, r ? isNo : null);   // 確定是同一地區才依地號去重
    return msg;
  }

  /* 檔案 → 另存為單純線段 DXF：給內網系統（不支援組合線、圖塊）用 */
  function exportPlain() {
    if (!App.cad || !App.cad.lines.length) return toast('尚未匯入圖資');
    var base = (App.cad.name || 'plain').split(' + ')[0].replace(/\.dxf$/i, '');
    download(base + '_線段.dxf', Printer.plainDXF(App.P, App.cad, true), 'application/dxf');
    toast('已存成單純線段的 DXF（R12、只有線段與文字，中文 Big5），可給內網系統匯入');
  }

  function centerMap(m, how) {
    var P = App.P, cad = App.cad, pt = null;
    if (how === 'features' && P.features.length) {
      var all = []; P.features.forEach(function (f) { all = all.concat(f.pt ? [f.pt] : f.pts); });
      var b = G.bbox(all); pt = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
    }
    if (!pt && cad && (how === 'auto' || how === 'target')) {
      var ts = cad.texts.filter(function (t) { return R.roleOf(P, t.layer, 'text') === 'target'; });
      if (ts.length) { var tb = G.bbox(ts.map(function (t) { return [t.x, t.y]; })); pt = [(tb[0] + tb[2]) / 2, (tb[1] + tb[3]) / 2]; }
    }
    if (!pt && cad && how !== 'target') {
      var cs = cad.lines.filter(function (l) { var r = R.roleOf(P, l.layer, 'line'); return r === 'case' || r === 'split'; });
      if (cs.length) pt = [G.median(cs.map(function (l) { return (l.x1 + l.x2) / 2; })), G.median(cs.map(function (l) { return (l.y1 + l.y2) / 2; }))];
    }
    if (!pt && cad && cad.lines.length) {
      pt = [G.median(cad.lines.map(function (l) { return l.x1; })), G.median(cad.lines.map(function (l) { return l.y1; }))];
    }
    if (!pt) return false;
    m.cx = round(pt[0], 3); m.cy = round(pt[1], 3);
    return true;
  }

  function pieceByKey(key) {
    if (!App.cad) return null;
    var idx = parseInt(String(key), 10), l = App.cad.lines[idx];
    if (!l) return null;
    return R.pieces(App.P, l, idx).filter(function (p) { return p.key === String(key); })[0] || null;
  }
  function layoutOf(m) { return R.lastLayout[m.id] || R.layoutLabels(m, App.P, App.cad); }

  /* ================= 檢視 ================= */
  function fitView() {
    var r = stage.getBoundingClientRect(), W = App.P.sheet.w, H = App.P.sheet.h;
    var z = Math.min((r.width - 30) / W, (r.height - 30) / H);
    App.view.z = z; App.view.ox = -(r.width / z - W) / 2; App.view.oy = -(r.height / z - H) / 2;
    render();
  }
  function applyView() {
    var r = stage.getBoundingClientRect();
    svg.setAttribute('viewBox', [App.view.ox, App.view.oy, r.width / App.view.z, r.height / App.view.z].join(' '));
    $('#zoomLbl').textContent = Math.round(App.view.z / (96 / 25.4) * 100) + '%';
  }
  function toPaper(ev) {
    var r = svg.getBoundingClientRect();
    return [App.view.ox + (ev.clientX - r.left) / App.view.z, App.view.oy + (ev.clientY - r.top) / App.view.z];
  }

  /* ================= 繪製 ================= */
  var rafPending = false;
  function render() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(function () { rafPending = false; renderNow(); });
  }
  /* 第二張說明表自動跟在第一張下方 */
  /* 把套印依據加回來（不小心刪掉或隱藏時用）：已經有就選取並顯示，沒有就新增一個、自動排在說明表下方 */
  function addOverNote() {
    var P = App.P, el = overNoteEl(), was = !!el;
    if (!el) { el = M.overNote(); P.elements.push(el); }
    delete P.noOverNote; el.hidden = false;
    layoutOverNote(); select({ kind: 'el', id: el.id }); changed(); renderLayerList(); if (App.tab === 'out') renderOutTab();
    toast(was ? '「依據…辦理。」已經在版面上（已選取）' : '已加回「依據…辦理。」，自動放在說明表下方');
  }
  /* 套印依據（「依據○○辦理。」）自動放在說明表下方的空白處，寬度同說明表、高度依字數；拖動過就不再自動排 */
  function overNoteEl() { return App.P.elements.filter(function (e) { return e.overOnly; })[0]; }
  function layoutOverNote() {
    var P = App.P, el = overNoteEl(); if (!el || !el.autoPos || el.hidden) return;
    var fts = P.elements.filter(function (e) { return e.type === 'ftable' && !e.hidden; }), mp = maps()[0], x, y, w;
    if (fts.length) {
      var bs = fts.map(function (e) { return R.bounds(e, P); });
      x = Math.min.apply(null, bs.map(function (b) { return b.x; }));
      w = Math.max.apply(null, bs.map(function (b) { return b.x + b.w; })) - x;
      y = Math.max.apply(null, bs.map(function (b) { return b.y + b.h; })) + 4;
    } else if (mp) { x = mp.x; w = Math.min(mp.w, 120); y = mp.y + mp.h + 4; } else return;
    w = Math.max(w, 60);
    var lines = M.wrap(M.fill(el.text, R.fieldsOf(P)), w - 1.6, el.fs || 4.15, el.font || 'kai').length;
    el.x = round(x, 2); el.y = round(y, 2); el.w = round(w, 2); el.h = round(Math.max(7, lines * (el.fs || 4.15) * (el.lh || 1.3) + 1.6), 2);
  }
  function layoutStacked() {
    App.P.elements.forEach(function (e) {
      if (!e.stackBelow) return;
      var up = elById(e.stackBelow); if (!up) { delete e.stackBelow; return; }
      var b = R.bounds(up, App.P);
      e.x = up.x; e.y = Math.round((b.y + b.h + (e.stackGap != null ? e.stackGap : 6)) * 100) / 100;
      if (e.matchWidth && e.cols && e.cols.length) {   // 寬度與上表一致（依比例調整欄寬）
        var tot = e.cols.reduce(function (a, c) { return a + c; }, 0);
        if (tot > 0 && Math.abs(tot - b.w) > 0.05) e.cols = e.cols.map(function (c) { return Math.round(c * b.w / tot * 100) / 100; });
      }
    });
  }
  function renderNow() {
    applyView();
    layoutStacked(); layoutOverNote();
    var P = App.P, s = '';
    s += '<defs><filter id="shadow" x="-5%" y="-5%" width="110%" height="110%"><feDropShadow dx="0.6" dy="0.8" stdDeviation="1.2" flood-opacity="0.25"/></filter></defs>';
    s += '<rect x="0" y="0" width="' + P.sheet.w + '" height="' + P.sheet.h + '" fill="#fff" filter="url(#shadow)"/>';
    // 圖框外預覽
    // 框外的全圖（淡灰）只在「移圖」時顯示，平常不顯示以免畫面雜亂
    var gm = null;
    if (drag && drag.type === 'pan' && drag.moved) gm = drag.m;
    else if (App.hoverMap && App.tool === 'pan') gm = elById(App.hoverMap);
    if (gm && !gm.lockCrop) s += R.renderGhost(gm, P, App.cad);
    s += '<g id="content">' + R.renderSheet(P, App.cad, {}) + '</g>';
    s += renderOverlay();
    svg.innerHTML = s;
  }

  function hs() { return 7 / App.view.z; } // 控制點大小 (mm)
  function rectSVG(b, cls) {
    return '<rect class="' + cls + '" x="' + b.x + '" y="' + b.y + '" width="' + Math.max(b.w, 0.01) + '" height="' + Math.max(b.h, 0.01) + '"/>';
  }
  function handlesOf(b) {
    return [['nw', b.x, b.y], ['n', b.x + b.w / 2, b.y], ['ne', b.x + b.w, b.y], ['e', b.x + b.w, b.y + b.h / 2],
      ['se', b.x + b.w, b.y + b.h], ['s', b.x + b.w / 2, b.y + b.h], ['sw', b.x, b.y + b.h], ['w', b.x, b.y + b.h / 2]];
  }
  function renderOverlay() {
    var P = App.P, s = '<g class="overlay">', h = hs();
    // 8K 輸出範圍
    var rg = P.output.k8.region;
    if (rg && (App.tool === 'region' || App.tab === 'out')) {
      s += '<rect class="ov-region" x="' + rg.x + '" y="' + rg.y + '" width="' + rg.w + '" height="' + rg.h + '"/>';
      s += '<text class="ov-label" x="' + (rg.x + 1) + '" y="' + (rg.y - 1) + '" font-size="' + (11 / App.view.z) + '">8K 套印範圍 ' + round(rg.w, 1) + '×' + round(rg.h, 1) + 'mm</text>';
    }
    var sel = App.sel;
    if (sel && sel.kind === 'el') {
      var el = elById(sel.id);
      if (el) {
        var b = R.bounds(el, P);
        s += rectSVG({ x: b.x - 0.3, y: b.y - 0.3, w: b.w + 0.6, h: b.h + 0.6 }, 'ov-sel');
        if (!el.locked) {
          if (el.type === 'line') {
            s += '<rect class="ov-h" x="' + (el.x - h / 2) + '" y="' + (el.y - h / 2) + '" width="' + h + '" height="' + h + '"/>';
            s += '<rect class="ov-h" x="' + (el.x + el.w - h / 2) + '" y="' + (el.y + el.h - h / 2) + '" width="' + h + '" height="' + h + '"/>';
          } else handlesOf(b).forEach(function (p) { s += '<rect class="ov-h" x="' + (p[1] - h / 2) + '" y="' + (p[2] - h / 2) + '" width="' + h + '" height="' + h + '"/>'; });
        }
        if (App.tableEdit === el.id) s += rectSVG({ x: b.x - 0.8, y: b.y - 0.8, w: b.w + 1.6, h: b.h + 1.6 }, 'ov-tedit');
        if ((el.type === 'table' || el.type === 'ftable') && App.selCell) {
          var tm = R.tableModel(el, P), c = App.selCell;
          var r0 = Math.min(c.r0, c.r1), r1 = Math.max(c.r0, c.r1), c0 = Math.min(c.c0, c.c1), c1 = Math.max(c.c0, c.c1);
          var cr = R.cellRect(el, tm, { r: r0, c: c0, rs: r1 - r0 + 1, cs: c1 - c0 + 1 });
          s += rectSVG(cr, 'ov-cell');
        }
        if (el.type === 'map') {
          var v = R.mapView(el);
          s += '<text class="ov-label" x="' + el.x + '" y="' + (el.y - 1) + '" font-size="' + (11 / App.view.z) + '">1/' + el.scale + '　裁切 ' + round(el.w / 10, 2) + '×' + round(el.h / 10, 2) + 'cm（實地 ' + round(el.w / v.k, 1) + '×' + round(el.h / v.k, 1) + 'm）</text>';
        }
      }
    }
    var m = sel && sel.mapId ? elById(sel.mapId) : null;
    if (m && m.cx != null) {
      var mv = R.mapView(m);
      if (sel.kind === 'feature' || sel.kind === 'flabel') {
        var f = featById(sel.id);
        if (f && f.pt) { var qm = mv.toP(f.pt[0], f.pt[1]); s += '<circle class="ov-pt" cx="' + qm[0] + '" cy="' + qm[1] + '" r="' + h * 0.9 + '"/>'; }
        if (f && f.pts && f.pts.length >= 3) {
          s += '<path class="ov-feat" fill-rule="evenodd" d="' + [f.pts].concat(f.holes || []).map(function (ring) { return ring.map(function (p, i) { var q = mv.toP(p[0], p[1]); return (i ? 'L' : 'M') + q[0] + ' ' + q[1]; }).join('') + 'Z'; }).join('') + '"/>';
          f.pts.forEach(function (p) { var q = mv.toP(p[0], p[1]); s += '<rect class="ov-v" x="' + (q[0] - h / 2.6) + '" y="' + (q[1] - h / 2.6) + '" width="' + h / 1.3 + '" height="' + h / 1.3 + '"/>'; });
        }
      }
      if (sel.kind === 'seg' && App.cad) {
        (sel.idx || []).forEach(function (key) {
          var l = pieceByKey(key); if (!l) return;
          var a = mv.toP(l.x1, l.y1), bq = mv.toP(l.x2, l.y2);
          s += '<line class="ov-seg" x1="' + a[0] + '" y1="' + a[1] + '" x2="' + bq[0] + '" y2="' + bq[1] + '"/>';
        });
      }
      if (sel.kind === 'uline') {
        var ul = P.userLines[sel.idx];
        if (ul) { var a2 = mv.toP(ul.x1, ul.y1), b2 = mv.toP(ul.x2, ul.y2); s += '<line class="ov-seg" x1="' + a2[0] + '" y1="' + a2[1] + '" x2="' + b2[0] + '" y2="' + b2[1] + '"/>'; }
      }
      if (sel.kind === 'ptext' || sel.kind === 'anno') {
        var pos = subPos(sel);
        if (pos) { var q2 = mv.toP(pos[0], pos[1]); s += '<circle class="ov-pt" cx="' + q2[0] + '" cy="' + q2[1] + '" r="' + h * 0.9 + '"/>'; }
      }
    }
    // 繪製中
    if (App.draw && App.draw.pts.length) {
      var dm = elById(App.draw.mapId), dv = R.mapView(dm);
      var pts = App.draw.pts.concat(App.draw.cursor ? [App.draw.cursor] : []);
      s += '<path class="ov-draw" d="' + pts.map(function (p, i) { var q = dv.toP(p[0], p[1]); return (i ? 'L' : 'M') + q[0] + ' ' + q[1]; }).join('') + (App.draw.type === 'poly' ? 'Z' : '') + '"/>';
      if (App.draw.cursor && pts.length >= 2) {   // 目前這一段的長度
        var pa = pts[pts.length - 2], pb = pts[pts.length - 1], qa = dv.toP(pa[0], pa[1]), qb = dv.toP(pb[0], pb[1]);
        s += '<text class="ov-label" x="' + ((qa[0] + qb[0]) / 2 + 1.5) + '" y="' + ((qa[1] + qb[1]) / 2 - 1.5) + '" font-size="' + (11 / App.view.z) + '">' + Math.hypot(pb[0] - pa[0], pb[1] - pa[1]).toFixed(2) + ' m</text>';
      }
      if (App.draw.type === 'poly' && pts.length >= 3) {
        s += '<text class="ov-label" x="' + (dv.toP(pts[pts.length - 1][0], pts[pts.length - 1][1])[0] + 2) + '" y="' + (dv.toP(pts[pts.length - 1][0], pts[pts.length - 1][1])[1] - 2) + '" font-size="' + (11 / App.view.z) + '">' + G.area(pts).toFixed(2) + ' m²</text>';
      }
    }
    if (App.measure && App.tool === 'measure') {
      var mm = elById(App.measure.mapId), me = App.measure.b || App.measure.cursor;
      if (mm && me) {
        var mv2 = R.mapView(mm), q1 = mv2.toP(App.measure.a[0], App.measure.a[1]), q2m = mv2.toP(me[0], me[1]);
        s += '<line class="ov-measure" x1="' + q1[0] + '" y1="' + q1[1] + '" x2="' + q2m[0] + '" y2="' + q2m[1] + '"/>';
        s += '<text class="ov-mlabel" x="' + ((q1[0] + q2m[0]) / 2 + 1.5) + '" y="' + ((q1[1] + q2m[1]) / 2 - 1.5) + '" font-size="' + (13 / App.view.z) + '">' + Math.hypot(me[0] - App.measure.a[0], me[1] - App.measure.a[1]).toFixed(2) + ' m</text>';
      }
    }
    if (App.snapPt) s += '<rect class="ov-snap" x="' + (App.snapPt[0] - h / 1.6) + '" y="' + (App.snapPt[1] - h / 1.6) + '" width="' + h * 1.25 + '" height="' + h * 1.25 + '"/>';
    App.guides.forEach(function (g) {
      if (g.x != null) s += '<line class="ov-guide" x1="' + g.x + '" y1="-50" x2="' + g.x + '" y2="' + (P.sheet.h + 50) + '"/>';
      else s += '<line class="ov-guide" x1="-50" y1="' + g.y + '" x2="' + (P.sheet.w + 50) + '" y2="' + g.y + '"/>';
    });
    if (App.rubber) s += rectSVG(App.rubber, 'ov-region');
    return s + '</g>';
  }
  function subPos(sel) {
    if (sel.kind === 'anno') { var a = App.P.annos.filter(function (x) { return x.id === sel.id; })[0]; return a ? [a.x, a.y] : null; }
    if (sel.kind === 'ptext' && App.cad) {
      var m = elById(sel.mapId), ly = m && layoutOf(m);
      if (ly && ly.text[sel.idx]) return ly.text[sel.idx];
      var t = App.cad.texts[sel.idx], ov = App.P.textOver[sel.idx] || {};
      return t ? [ov.x != null ? ov.x : t.x, ov.y != null ? ov.y : t.y] : null;
    }
    return null;
  }

  /* ================= 點選判斷 ================= */
  function tol() { return 5 / App.view.z; }
  function hitHandle(p) {
    if (!App.sel || App.sel.kind !== 'el') return null;
    var el = elById(App.sel.id); if (!el || el.locked) return null;
    var h = hs() * 0.8;
    if (el.type === 'line') {
      if (Math.abs(p[0] - el.x) < h && Math.abs(p[1] - el.y) < h) return 'p1';
      if (Math.abs(p[0] - el.x - el.w) < h && Math.abs(p[1] - el.y - el.h) < h) return 'p2';
      return null;
    }
    var hit = null;
    handlesOf(R.bounds(el, App.P)).forEach(function (q) { if (Math.abs(p[0] - q[1]) < h && Math.abs(p[1] - q[2]) < h) hit = q[0]; });
    return hit;
  }
  /* 是否在略圖框的框線附近（拖框線＝移動略圖框，框內＝移圖） */
  /* 圖層鎖定：鎖住的圖層不能被點選、斷線、改歸屬（仍可被鎖點） */
  var LOCK_DEFAULT = { parcel: true, case: false, split: false, other: false };
  function isLocked(role) {
    var L = App.P.layerLock || LOCK_DEFAULT;
    return L[role] != null ? !!L[role] : !!LOCK_DEFAULT[role];
  }
  function nearFrame(m, p) {
    var t = Math.max(2.5, 9 / App.view.z);
    return p[0] - m.x < t || m.x + m.w - p[0] < t || p[1] - m.y < t || m.y + m.h - p[1] < t;
  }
  function hitDivider(p) {
    if (!App.sel || App.sel.kind !== 'el') return null;
    var el = elById(App.sel.id);
    if (!el || (el.type !== 'table' && el.type !== 'ftable') || el.locked) return null;
    if (App.tableEdit !== el.id) return null;   // 只有「表格編輯」狀態（雙擊表格）才能拉格線
    var tm = R.tableModel(el, App.P), b = R.bounds(el, App.P), t = tol() * 0.7;
    if (p[0] < b.x - t || p[0] > b.x + b.w + t || p[1] < b.y - t || p[1] > b.y + b.h + t) return null;
    var x = el.x, i;
    for (i = 0; i < tm.cols.length; i++) { x += tm.cols[i]; if (Math.abs(p[0] - x) < t && p[1] > b.y + t && p[1] < b.y + b.h - t) return { dir: 'col', i: i }; }
    var y = el.y;
    for (i = 0; i < tm.rows.length; i++) { y += tm.rows[i]; if (Math.abs(p[1] - y) < t && p[0] > b.x + t && p[0] < b.x + b.w - t) return { dir: 'row', i: i }; }
    return null;
  }
  function hitElement(p) {
    var els = App.P.elements, t = tol();
    for (var i = els.length - 1; i >= 0; i--) {
      var el = els[i]; if (el.hidden) continue;
      var b = R.bounds(el, App.P);
      if (el.type === 'rect') {
        var inX = p[0] > b.x - t && p[0] < b.x + b.w + t, inY = p[1] > b.y - t && p[1] < b.y + b.h + t;
        if (inX && inY && (Math.abs(p[0] - b.x) < t || Math.abs(p[0] - b.x - b.w) < t || Math.abs(p[1] - b.y) < t || Math.abs(p[1] - b.y - b.h) < t)) return el;
      } else if (el.type === 'line') {
        if (G.distToSeg(p, [el.x, el.y], [el.x + el.w, el.y + el.h]) < t) return el;
      } else if (p[0] >= b.x && p[0] <= b.x + b.w && p[1] >= b.y && p[1] <= b.y + b.h) return el;
    }
    return null;
  }
  function mapAt(p) {
    var ms = maps();
    for (var i = ms.length - 1; i >= 0; i--) {
      var m = ms[i];
      if (!m.hidden && m.cx != null && p[0] >= m.x && p[0] <= m.x + m.w && p[1] >= m.y && p[1] <= m.y + m.h) return m;
    }
    return null;
  }
  function hitMapObject(m, p, anyLine) {
    var P = App.P, v = R.mapView(m), w = v.toW(p[0], p[1]), tw = tol() / v.k, best = null, bd, LY = layoutOf(m);
    // 說明項目編號
    for (var i = P.features.length - 1; i >= 0; i--) {
      var f = P.features[i]; if (f.label === false) continue;
      var lp = LY.feat[f.id] || f.labelAt || R.featAnchor(f);
      if (!lp) continue;   // 只在表格的空白列沒有圖上位置
      if (Math.hypot(lp[0] - w[0], lp[1] - w[1]) < (f.labelSize || P.styles.featureLabel.size) * 0.6 / v.k) return { kind: 'flabel', id: f.id, mapId: m.id };
    }
    for (i = P.annos.length - 1; i >= 0; i--) {
      var a = P.annos[i], half = Math.max(1, M.measure(a.text, a.size || P.styles.anno.size, a.font || 'kai') / 2) / v.k;
      if (Math.abs(a.x - w[0]) < half && Math.abs(a.y - w[1]) < (a.size || 4) * 0.6 / v.k) return { kind: 'anno', id: a.id, mapId: m.id };
    }
    if (App.cad) {
      bd = 3.2 / v.k;
      App.cad.texts.forEach(function (t, idx) {
        var pos = LY.text[idx]; if (!pos) return;
        var d = Math.hypot(pos[0] - w[0], pos[1] - w[1]);
        if (d < bd) { bd = d; best = { kind: 'ptext', idx: idx, mapId: m.id }; }
      });
      if (best) return best;
      bd = tw;
      R.eachPiece(P, App.cad, function (pc, role) {
        if (isLocked(role)) return;
        if (Math.max(pc.x1, pc.x2) < w[0] - bd || Math.min(pc.x1, pc.x2) > w[0] + bd || Math.max(pc.y1, pc.y2) < w[1] - bd || Math.min(pc.y1, pc.y2) > w[1] + bd) return;
        var d = G.distToSeg(w, [pc.x1, pc.y1], [pc.x2, pc.y2]);
        if (d < bd) { bd = d; best = { kind: 'seg', idx: [pc.key], mapId: m.id }; }
      });
    }
    (P.userLines || []).forEach(function (l, idx) {
      var d = G.distToSeg(w, [l.x1, l.y1], [l.x2, l.y2]);
      if (d < (bd || tw)) { bd = d; best = { kind: 'uline', idx: idx, mapId: m.id }; }
    });
    if (best) return best;
    for (i = P.features.length - 1; i >= 0; i--) {
      if (G.inPolyNet(w, P.features[i].pts, P.features[i].holes)) return { kind: 'feature', id: P.features[i].id, mapId: m.id };
    }
    return null;
  }

  /* ================= 鎖點 ================= */
  function snapWorld(m, p) {
    var v = R.mapView(m), w = v.toW(p[0], p[1]), tw = 2.2 / App.view.z * 2 / v.k, best = null, bd = tw;
    function test(x, y) { var d = Math.hypot(x - w[0], y - w[1]); if (d < bd) { bd = d; best = [x, y]; } }
    var near = [];
    function consider(x1, y1, x2, y2) {
      test(x1, y1); test(x2, y2);
      if (G.distToSeg(w, [x1, y1], [x2, y2]) < tw * 2) near.push([x1, y1, x2, y2]);
    }
    if (App.cad) App.cad.lines.forEach(function (l) {
      if (Math.max(l.x1, l.x2) < w[0] - 50 || Math.min(l.x1, l.x2) > w[0] + 50 || Math.max(l.y1, l.y2) < w[1] - 50 || Math.min(l.y1, l.y2) > w[1] + 50) return;
      if (R.roleOf(App.P, l.layer, 'line') === 'hide') return;
      consider(l.x1, l.y1, l.x2, l.y2);
    });
    App.P.userLines.forEach(function (l) { consider(l.x1, l.y1, l.x2, l.y2); });
    App.P.features.forEach(function (f) { (f.pts || []).forEach(function (q) { test(q[0], q[1]); }); });
    if (App.draw) App.draw.pts.forEach(function (q) { test(q[0], q[1]); });
    for (var i = 0; i < near.length; i++) for (var j = i + 1; j < near.length; j++) {
      var a = near[i], b = near[j], r = G.segIntersect([a[0], a[1]], [a[2], a[3]], [b[0], b[1]], [b[2], b[3]]);
      if (r && r.t > -0.001 && r.t < 1.001 && r.u > -0.001 && r.u < 1.001) test(r.x, r.y);
    }
    if (!best && near.length) { // 線上最近點
      var s = near[0], dx = s[2] - s[0], dy = s[3] - s[1], l2 = dx * dx + dy * dy;
      var t = l2 ? Math.max(0, Math.min(1, ((w[0] - s[0]) * dx + (w[1] - s[1]) * dy) / l2)) : 0;
      if (G.distToSeg(w, [s[0], s[1]], [s[2], s[3]]) < tw * 0.6) best = [s[0] + t * dx, s[1] + t * dy];
    }
    return best ? { w: best, p: v.toP(best[0], best[1]) } : { w: w, p: null };
  }

  /* 元件邊緣對齊 */
  function snapMove(el, b, dx, dy) {
    App.guides = [];
    if (!App.P.settings.snapEdges) return [dx, dy];
    var t = 6 / App.view.z, xs = [], ys = [];
    App.P.elements.forEach(function (o) {
      if (o === el || o.hidden) return;
      var ob = R.bounds(o, App.P);
      xs.push(ob.x, ob.x + ob.w); ys.push(ob.y, ob.y + ob.h);
    });
    var bx = [b.x + dx, b.x + b.w + dx], by = [b.y + dy, b.y + b.h + dy], bestX = null, bestY = null;
    xs.forEach(function (x) { bx.forEach(function (e) { var d = x - e; if (Math.abs(d) < t && (bestX === null || Math.abs(d) < Math.abs(bestX.d))) bestX = { d: d, x: x }; }); });
    ys.forEach(function (y) { by.forEach(function (e) { var d = y - e; if (Math.abs(d) < t && (bestY === null || Math.abs(d) < Math.abs(bestY.d))) bestY = { d: d, y: y }; }); });
    if (bestX) { dx += bestX.d; App.guides.push({ x: bestX.x }); }
    if (bestY) { dy += bestY.d; App.guides.push({ y: bestY.y }); }
    return [dx, dy];
  }

  /* ================= 滑鼠操作 ================= */
  var drag = null;
  function onDown(ev) {
    if (ev.button === 1 || (ev.button === 0 && App.space)) {
      drag = { type: 'view', sx: ev.clientX, sy: ev.clientY, ox: App.view.ox, oy: App.view.oy };
      svg.setPointerCapture(ev.pointerId); ev.preventDefault(); return;
    }
    if (ev.button !== 0) return;
    closeCtx();
    svg.setPointerCapture(ev.pointerId);
    var p = toPaper(ev), m;
    var tool = App.tool;

    if (tool === 'face') {
      m = mapAt(p); if (!m) return toast('請在略圖框內點選');
      addFaceAt(m, R.mapView(m).toW(p[0], p[1]), ev.shiftKey); return;
    }
    if (tool === 'mark') {
      m = mapAt(p); if (!m) return toast('請在略圖框內點選位置');
      addMarkAt(m, R.mapView(m).toW(p[0], p[1])); return;
    }
    if (tool === 'measure') {
      m = mapAt(p); if (!m) return toast('請在略圖框內點選');
      var mw = snapWorld(m, p).w, ms = App.measure;
      if (!ms || ms.b || ms.mapId !== m.id) App.measure = { mapId: m.id, a: mw, b: null, cursor: mw };
      else { ms.b = mw; toast('距離 ' + Math.hypot(ms.b[0] - ms.a[0], ms.b[1] - ms.a[1]).toFixed(2) + ' 公尺（按 Enter 標註到圖上；再點一下重新量）', 5000); }
      render(); return;
    }
    if (tool === 'assign') {
      m = mapAt(p); if (!m) return toast('請在略圖框內點選線段');
      drag = { type: 'assign', m: m, sx: p[0], sy: p[1], sp: p, shift: ev.shiftKey, moved: false }; App.rubber = null; return;
    }
    if (tool === 'break') {
      m = mapAt(p); if (!m) return toast('請在略圖框內點選線段');
      breakAt(m, p); return;
    }
    if (tool === 'poly' || tool === 'line' || tool === 'sline') {
      m = App.draw ? elById(App.draw.mapId) : mapAt(p);
      if (!m) return toast('請在略圖框內點選');
      var sp = snapWorld(m, p);
      if (!App.draw) App.draw = { type: tool === 'poly' ? 'poly' : 'line', role: tool === 'sline' ? 'split' : 'case', mapId: m.id, pts: [] };
      if (ev.detail >= 2) { finishDraw(); return; }
      App.draw.pts.push(sp.w); render(); return;
    }
    if (tool === 'text') {
      m = mapAt(p);
      if (m) {
        var w = R.mapView(m).toW(p[0], p[1]);
        var a = { id: M.uid(), x: round(w[0], 3), y: round(w[1], 3), text: '註記', size: App.P.styles.anno.size };
        App.P.annos.push(a); select({ kind: 'anno', id: a.id, mapId: m.id });
      } else {
        var el = { id: M.uid(), type: 'text', name: '文字', x: round(p[0], 1), y: round(p[1], 1), w: 40, h: 8, text: '文字', fs: 4.15, align: 'left', valign: 'middle', font: 'kai' };
        App.P.elements.push(el); select({ kind: 'el', id: el.id });
      }
      setTool('select'); changed(); setTimeout(function () { var ta = $('#props textarea'); if (ta) { ta.focus(); ta.select(); } }, 30);
      return;
    }
    if (tool === 'region' || tool === 'lsel') {
      if (tool === 'lsel' && !mapAt(p)) return toast('請在略圖框內拖曳');
      drag = { type: tool === 'lsel' ? 'lsel' : 'region', sx: p[0], sy: p[1], m: mapAt(p) }; App.rubber = { x: p[0], y: p[1], w: 0, h: 0 }; return;
    }
    if (tool === 'pan') {
      m = mapAt(p); if (!m) return;
      if (m.lockCrop) return toast('此略圖框已鎖定裁切（右鍵或屬性面板可解除）');
      drag = { type: 'pan', m: m, sp: p, cx: m.cx, cy: m.cy }; return;
    }

    // ===== 選取工具 =====
    var hh = hitHandle(p);
    if (hh) { var se = elById(App.sel.id); drag = { type: 'resize', el: se, h: hh, sp: p, orig: clone(se), b: R.bounds(se, App.P) }; return; }
    var dv = hitDivider(p);
    if (dv) {
      var te = elById(App.sel.id), upT = te.stackBelow ? elById(te.stackBelow) : null;
      drag = { type: 'divider', el: te, d: dv, sp: p, orig: clone(te), shift: ev.shiftKey, upOrig: upT && upT.cols ? upT.cols.slice() : null }; return;
    }
    // 說明項目頂點
    if (App.sel && (App.sel.kind === 'feature' || App.sel.kind === 'flabel')) {
      var f = featById(App.sel.id), fm = elById(App.sel.mapId);
      if (f && fm) {
        var fv = R.mapView(fm);
        for (var vi = 0; vi < f.pts.length; vi++) {
          var q = fv.toP(f.pts[vi][0], f.pts[vi][1]);
          if (Math.hypot(q[0] - p[0], q[1] - p[1]) < hs() * 0.7) { drag = { type: 'vertex', f: f, i: vi, m: fm }; return; }
        }
      }
    }
    m = mapAt(p);
    var hit = null;
    if (m) hit = hitMapObject(m, p, ev.altKey);
    if (hit) {
      if (hit.kind === 'seg' && ev.shiftKey && App.sel && App.sel.kind === 'seg') {
        var idx = App.sel.idx.slice(), k = idx.indexOf(hit.idx[0]);
        if (k >= 0) idx.splice(k, 1); else idx.push(hit.idx[0]);
        hit.idx = idx;
      }
      select(hit);
      if (hit.kind === 'flabel' || hit.kind === 'anno' || hit.kind === 'ptext') drag = { type: 'sub', sel: hit, m: m, sp: p, moved: false };
      else if (!m.lockCrop) drag = { type: 'pan', m: m, sp: p, cx: m.cx, cy: m.cy, lazy: true };   // 點到線或說明項目後拖曳 → 移圖
      return;
    }
    var el2 = hitElement(p);
    if (App.tableEdit && (!el2 || el2.id !== App.tableEdit)) { App.tableEdit = null; }   // 點到表格外 → 離開表格編輯
    // 雙擊：同一元件、0.45 秒內、位置差不多（自己判斷，不依賴瀏覽器的 dblclick）
    var now = Date.now(), ld = App.lastDown;
    var isDbl = !!(el2 && ld && ld.id === el2.id && now - ld.t < 450 && Math.hypot(ev.clientX - ld.x, ev.clientY - ld.y) < 8);
    App.lastDown = el2 ? { id: el2.id, t: now, x: ev.clientX, y: ev.clientY } : null;
    if (isDbl) {
      App.lastDown = null;
      if (el2.type === 'table' || el2.type === 'ftable') {
        var rc2 = cellAtPoint(el2, p); if (rc2) App.selCell = { r0: rc2.r, c0: rc2.c, r1: rc2.r, c1: rc2.c };
        select({ kind: 'el', id: el2.id }, true); setTableEdit(el2.id);
      } else { select({ kind: 'el', id: el2.id }, true); setTimeout(function () { var t = $('#props textarea'); if (t) { t.focus(); t.select(); } }, 0); }
      return;
    }
    if (el2) {
      var prevSel = App.sel && App.sel.kind === 'el' && App.sel.id === el2.id;
      var isTbl = el2.type === 'table' || el2.type === 'ftable';
      if (isTbl) {
        var rc = cellAtPoint(el2, p);
        if (rc) {
          if (ev.shiftKey && prevSel && App.selCell) { App.selCell.r1 = rc.r; App.selCell.c1 = rc.c; }
          else App.selCell = { r0: rc.r, c0: rc.c, r1: rc.r, c1: rc.c };
        }
      } else App.selCell = null;
      select({ kind: 'el', id: el2.id }, true);
      if (el2.type === 'map' && el2.cx != null && !el2.lockCrop && !nearFrame(el2, p)) { drag = { type: 'pan', m: el2, sp: p, cx: el2.cx, cy: el2.cy, lazy: true }; return; }
      // 表格編輯中只選格子不移動；平常拖曳＝移動整個元件
      if (!el2.locked && !(isTbl && App.tableEdit === el2.id)) drag = { type: 'move', el: el2, sp: p, orig: clone(el2), b: R.bounds(el2, App.P), moved: false };
      return;
    }
    select(null);
  }

  function onMove(ev) {
    var p = toPaper(ev);
    // 狀態列座標
    var m = mapAt(p), st = '紙上 ' + round(p[0], 1) + ', ' + round(p[1], 1) + ' mm';
    if (m) { var w = R.mapView(m).toW(p[0], p[1]); st += '　｜　TWD97 E ' + w[0].toFixed(3) + '　N ' + w[1].toFixed(3) + '　(1/' + m.scale + ')'; }
    $('#coord').textContent = st; $('#coord').title = st;
    var hm = m ? m.id : null;
    if (App.tool === 'pan' && hm !== App.hoverMap) { App.hoverMap = hm; render(); }

    if (!drag) {
      // 游標
      var cur = '';
      if (App.tool === 'select') {
        var h = hitHandle(p), d = !h && hitDivider(p);
        if (h) cur = { n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize', ne: 'nesw-resize', sw: 'nesw-resize', nw: 'nwse-resize', se: 'nwse-resize', p1: 'move', p2: 'move' }[h];
        else if (d) cur = d.dir === 'col' ? 'col-resize' : 'row-resize';
        else if (m && m.cx != null) cur = nearFrame(m, p) ? 'move' : 'grab';
      }
      svg.style.cursor = cur;
      if (App.draw) {
        var dm = elById(App.draw.mapId), sp = snapWorld(dm, p);
        App.draw.cursor = sp.w; App.snapPt = sp.p; render();
      } else if (App.tool === 'poly' || App.tool === 'line' || App.tool === 'sline' || App.tool === 'break' || App.tool === 'measure') {
        if (m) { var s2 = snapWorld(m, p); App.snapPt = s2.p; if (App.tool === 'measure' && App.measure && !App.measure.b && App.measure.mapId === m.id) App.measure.cursor = s2.w; } else App.snapPt = null;
        render();
      }
      return;
    }
    var dx = p[0] - (drag.sp ? drag.sp[0] : 0), dy = p[1] - (drag.sp ? drag.sp[1] : 0), el, o;
    switch (drag.type) {
      case 'view':
        App.view.ox = drag.ox - (ev.clientX - drag.sx) / App.view.z;
        App.view.oy = drag.oy - (ev.clientY - drag.sy) / App.view.z; applyView(); return;
      case 'assign':
        if (!drag.moved && Math.hypot(dx, dy) < 2 / App.view.z) return;
        drag.moved = true;
        App.rubber = { x: Math.min(drag.sx, p[0]), y: Math.min(drag.sy, p[1]), w: Math.abs(p[0] - drag.sx), h: Math.abs(p[1] - drag.sy) }; break;
      case 'region': case 'lsel':
        App.rubber = { x: Math.min(drag.sx, p[0]), y: Math.min(drag.sy, p[1]), w: Math.abs(p[0] - drag.sx), h: Math.abs(p[1] - drag.sy) }; break;
      case 'pan': {
        if (drag.lazy && !drag.moved && Math.hypot(dx, dy) < 2 / App.view.z) return;
        drag.moved = true;
        var k = 1000 / drag.m.scale;
        drag.m.cx = round(drag.cx - dx / k, 3); drag.m.cy = round(drag.cy + dy / k, 3); break;
      }
      case 'move':
        if (!drag.moved && Math.hypot(dx, dy) < 2 / App.view.z) return;
        drag.moved = true; el = drag.el; o = drag.orig; delete el.stackBelow; delete el.matchWidth; delete el.autoPos;
        var sd = ev.altKey ? [dx, dy] : snapMove(el, drag.b, dx, dy);
        el.x = round(o.x + sd[0], 2); el.y = round(o.y + sd[1], 2); break;
      case 'resize': delete drag.el.autoPos; resizeEl(drag, dx, dy, ev); break;
      case 'divider': dragDivider(drag, dx, dy); break;
      case 'vertex': {
        var sv = snapWorld(drag.m, p); App.snapPt = sv.p;
        drag.f.pts[drag.i] = [round(sv.w[0], 6), round(sv.w[1], 6)]; drag.f.arcAdj = arcAdj(drag.f.pts, drag.f.holes); delete drag.f.seeds; refreshFeatures(); break;
      }
      case 'sub': {
        if (!drag.moved && Math.hypot(dx, dy) < 2 / App.view.z) return;
        drag.moved = true;
        var w2 = R.mapView(drag.m).toW(p[0], p[1]), sl = drag.sel;
        if (sl.kind === 'flabel') featById(sl.id).labelAt = [round(w2[0], 3), round(w2[1], 3)];
        else if (sl.kind === 'anno') { var an = App.P.annos.filter(function (x) { return x.id === sl.id; })[0]; an.x = round(w2[0], 3); an.y = round(w2[1], 3); }
        else if (sl.kind === 'ptext') { var ov = App.P.textOver[sl.idx] = App.P.textOver[sl.idx] || {}; ov.x = round(w2[0], 3); ov.y = round(w2[1], 3); }
        break;
      }
    }
    render();
    if (drag.type === 'move' || drag.type === 'resize' || drag.type === 'divider' || drag.type === 'pan') updateGeomFields();
  }

  function onUp(ev) {
    if (!drag) return;
    var d = drag; drag = null; App.guides = []; App.snapPt = null;
    if (d.type === 'assign') {
      var ar = App.rubber; App.rubber = null;
      if (d.moved && ar && ar.w > 1 && ar.h > 1) assignWindow(d.m, ar); else assignAt(d.m, d.sp, d.shift);
      render(); return;
    }
    if (d.type === 'lsel') {
      var rr = App.rubber; App.rubber = null;
      if (rr && rr.w > 1 && rr.h > 1) windowSelect(d.m, rr);
    } else if (d.type === 'region') {
      var r = App.rubber; App.rubber = null;
      if (r && r.w > 2 && r.h > 2) {
        App.P.output.k8.region = { x: round(r.x, 2), y: round(r.y, 2), w: round(r.w, 2), h: round(r.h, 2) };
        changed(); setTool('select'); switchTab('out'); toast('已設定 8K 套印範圍');
      }
    } else if (d.type !== 'view') changed();
    render(); if (d.type !== 'view') refreshPanels();
  }

  function resizeEl(d, dx, dy, ev) {
    var el = d.el, o = d.orig, b = d.b, h = d.h;
    if (h === 'p1') { el.x = round(o.x + dx, 2); el.y = round(o.y + dy, 2); el.w = round(o.w - dx, 2); el.h = round(o.h - dy, 2); if (ev.shiftKey) axisLock(el); return; }
    if (h === 'p2') { el.w = round(o.w + dx, 2); el.h = round(o.h + dy, 2); if (ev.shiftKey) axisLock(el); return; }
    var nx = b.x, ny = b.y, nw = b.w, nh = b.h;
    if (h.indexOf('w') >= 0) { nx = b.x + dx; nw = b.w - dx; }
    if (h.indexOf('e') >= 0) { nw = b.w + dx; }
    if (h.indexOf('n') >= 0) { ny = b.y + dy; nh = b.h - dy; }
    if (h.indexOf('s') >= 0) { nh = b.h + dy; }
    if ((ev.shiftKey || el.type === 'north') && h.length === 2) { // 等比例
      var sc = Math.max(nw / b.w, nh / b.h);
      nw = b.w * sc; nh = b.h * sc;
      if (h.indexOf('w') >= 0) nx = b.x + b.w - nw;
      if (h.indexOf('n') >= 0) ny = b.y + b.h - nh;
    }
    if (nw < 2 || nh < 2) return;
    if (el.type === 'table' || el.type === 'ftable') {
      var sx = nw / b.w, sy = nh / b.h;
      el.x = round(nx, 2); el.y = round(ny, 2);
      el.cols = o.cols.map(function (c) { return round(c * sx, 2); });
      if (el.type === 'table') el.rows = o.rows.map(function (r) { return round(r * sy, 2); });
      else {
        el.titleH = round(o.titleH * sy, 2); el.headerH = round(o.headerH * sy, 2); el.rowH = round(o.rowH * sy, 2); el.notesH = round(o.notesH * sy, 2);
        el.rowHs = {}; for (var k in o.rowHs) el.rowHs[k] = round(o.rowHs[k] * sy, 2);
      }
      return;
    }
    if (el.type === 'map' && el.cx != null) {
      var kk = 1000 / el.scale;
      var X0o = o.cx - o.w / 2 / kk, Y0o = o.cy - o.h / 2 / kk;
      var X0n = X0o + (nx - o.x) / kk, Y0n = Y0o + (o.y + o.h - ny - nh) / kk;
      el.cx = round(X0n + nw / 2 / kk, 3); el.cy = round(Y0n + nh / 2 / kk, 3);
    }
    el.x = round(nx, 2); el.y = round(ny, 2); el.w = round(nw, 2); el.h = round(nh, 2);
  }
  function axisLock(el) { if (Math.abs(el.w) > Math.abs(el.h)) el.h = 0; else el.w = 0; }

  /* 拖拉格線規則（兩種表格一致）：
     欄：中間格線＝左右兩欄互讓（總寬不變）；最右外框＝改總寬（接在一起的說明表一起變）。
     列：說明表只改該列（表格往下長）；左側說明欄等一般表格與下一列互讓（外框高度不變），Shift＝只改該列。
     字高都不變，放不下就換行加高。 */
  function dragDivider(d, dx, dy) {
    var el = d.el, o = d.orig, dir = d.d.dir, i = d.d.i;
    if (dir === 'col') {
      var cols = o.cols.slice(), delta = dx;
      if (i < cols.length - 1 && !d.shift) {
        delta = Math.max(3 - cols[i], Math.min(cols[i + 1] - 3, delta));
        cols[i] += delta; cols[i + 1] -= delta;
      } else {
        cols[i] = Math.max(3, cols[i] + delta);
        // 下表的外框跟著上表：改上表最後一欄
        if (el.matchWidth && el.stackBelow) {
          var up = elById(el.stackBelow);
          if (up && up.cols && d.upOrig) { up.cols = d.upOrig.slice(); up.cols[up.cols.length - 1] = round(Math.max(3, up.cols[up.cols.length - 1] + delta), 2); }
        }
      }
      el.cols = cols.map(function (c) { return round(c, 2); });
      return;
    }
    var tmo = R.tableModel(o, App.P), rows = (el.type === 'table' ? o.rows : tmo.rows).slice(), dl = dy;   // 一般表格以設定列高為準（不含自動撐高）
    if (el.type === 'ftable') { setRowH(el, tmo, i, Math.max(3, rows[i] + dl)); return; }
    if (i < rows.length - 1 && !d.shift) {
      dl = Math.max(1 - rows[i], Math.min(rows[i + 1] - 1, dl));
      rows[i] += dl; rows[i + 1] -= dl;
      setRowH(el, tmo, i, rows[i]); setRowH(el, tmo, i + 1, rows[i + 1]);
    } else setRowH(el, tmo, i, Math.max(1, rows[i] + dl));
  }
  function setRowH(el, tm, i, h) {
    h = round(h, 2);
    if (el.type === 'table') { el.rows[i] = h; return; }
    var kind = tm.kinds[i];
    if (kind === 'title') el.titleH = h; else if (kind === 'header') el.headerH = h; else if (kind === 'notes') el.notesH = h;
    else el.rowHs[kind] = h;
  }
  function setTableEdit(id) {
    App.tableEdit = id;
    if (id) toast('表格編輯：拖拉格線調整欄寬／列高，點格子編輯內容（Shift 多選可合併）。按 Esc 或點表格外結束。', 4000);
    render(); renderProps();
  }
  function cellAtPoint(el, p) {
    var tm = R.tableModel(el, App.P), x = el.x, y = el.y, r = -1, c = -1, i;
    for (i = 0; i < tm.cols.length; i++) { if (p[0] >= x && p[0] < x + tm.cols[i]) { c = i; break; } x += tm.cols[i]; }
    for (i = 0; i < tm.rows.length; i++) { if (p[1] >= y && p[1] < y + tm.rows[i]) { r = i; break; } y += tm.rows[i]; }
    if (r < 0 || c < 0) return null;
    // 合併格 → 回到錨點
    var cell = tm.cells.filter(function (cc) { return r >= cc.r && r < cc.r + (cc.rs || 1) && c >= cc.c && c < cc.c + (cc.cs || 1); })[0];
    return cell ? { r: cell.r, c: cell.c } : { r: r, c: c };
  }

  function onWheel(ev) {
    ev.preventDefault();
    var r = svg.getBoundingClientRect(), p = toPaper(ev);
    var z = App.view.z * (ev.deltaY < 0 ? 1.15 : 1 / 1.15);
    z = Math.max(0.3, Math.min(60, z));
    App.view.z = z;
    App.view.ox = p[0] - (ev.clientX - r.left) / z;
    App.view.oy = p[1] - (ev.clientY - r.top) / z;
    render();
  }

  /* ================= 說明項目 ================= */
  function ovFeatures(ov) { return ov ? App.P.features.filter(function (f) { return (f.ov || 'case') === ov; }) : App.P.features; }
  function ovScheme(ov) { ov = ov || App.P.activeOv || 'case'; var o = App.P.ovs[ov] || {}; return o.codeScheme || (ov === 'split' ? 'stem' : 'alpha'); }
  function nextCodeOv() { var ov = App.P.activeOv || 'case'; return M.nextCode(ovFeatures(ov), ovScheme(ov)); }
  function arcAdj(pts, holes) {
    if (!App.cad) return 0;
    var a = G.arcCorrection(pts, App.cad.arcs);
    (holes || []).forEach(function (h) { a -= G.arcCorrection(h, App.cad.arcs); });
    return round(a, 6);
  }
  function r6(ring) { return ring.map(function (p) { return [round(p[0], 6), round(p[1], 6)]; }); }
  function holeNote(f) { var n = (f.holes || []).length; return n ? '，已扣除內部 ' + n + ' 個封閉區 ' + (G.area(f.pts) - G.areaNet(f.pts, f.holes)).toFixed(2) + ' m²' : ''; }
  function faceSegs(m, pts) {
    var P = App.P, segs = [], R2 = Math.max(m.w, m.h) * m.scale / 1000, bx = G.bbox(pts);
    bx = [bx[0] - R2, bx[1] - R2, bx[2] + R2, bx[3] + R2];
    function add(x1, y1, x2, y2) { var c = G.clipSeg(x1, y1, x2, y2, bx[0], bx[1], bx[2], bx[3]); if (c) segs.push(c); }
    var roles = P.settings.faceRoles || { parcel: true, other: false }, ov = P.activeOv || 'case';
    var MI = R.mergeInfo(P, App.cad), have = presentOvs();
    var useOv = {}; useOv[ov] = true;
    if (!have[ov]) { useOv = have; }   // 目前編輯層在圖上沒有線（例如只有分割線）→ 直接用圖上有的那一層
    R.eachPiece(P, App.cad, function (pc, role) {
      if (MI.internal[pc.key]) return;                 // 假合併的界線不當邊界
      if (useOv[role] || (role === 'parcel' && roles.parcel !== false) || (role === 'other' && roles.other)) add(pc.x1, pc.y1, pc.x2, pc.y2);
    }, { keepMerged: true });
    P.userLines.forEach(function (l) { if (useOv[l.role || 'case']) add(l.x1, l.y1, l.x2, l.y2); });
    return segs;
  }
  /* 圖上實際有哪些疊圖層的線（現況／分割） */
  function presentOvs() {
    var have = {};
    R.eachPiece(App.P, App.cad, function (pc, role) { if (role === 'case' || role === 'split') have[role] = true; });
    App.P.userLines.forEach(function (l) { have[l.role || 'case'] = true; });
    return have;
  }
  /* 標號：只有編號、不需要面（例如聯外道路、物品位置） */
  function addMarkAt(m, w) {
    var P = App.P;
    var f = { id: M.uid(), ov: P.activeOv || 'case', code: nextCodeOv(), pt: [round(w[0], 3), round(w[1], 3)], pts: [], landNo: P.fields.landNo || '', note: '', label: true };
    P.features.push(f); ensureSplitTables(); select({ kind: 'feature', id: f.id, mapId: m.id });
    changed(); toast('新增標號 ' + f.code + '（不計算面積，可在「說明」頁填備註）');
  }
  function addFaceAt(m, w, merge) {
    var P = App.P;
    // Shift+點選：併入目前選取的說明項目
    var target = merge && App.sel && (App.sel.kind === 'feature' || App.sel.kind === 'flabel') ? featById(App.sel.id) : null;
    if (target && target.pt) target = null;
    if (target) {
      var seeds = (target.seeds || [G.labelPoint(target.pts)]).concat([w]);
      var u = G.faceUnionAt(faceSegs(m, seeds), seeds, 0.002);
      if (!u) return toast('找不到可合併的封閉區域');
      target.seeds = seeds; target.pts = r6(u); target.holes = (u.holes || []).map(r6); if (!target.holes.length) delete target.holes; target.arcAdj = arcAdj(target.pts, target.holes);
      delete target.labelAt;
      changed(); render(); refreshFeatures(); renderProps();
      return toast('已併入 ' + target.code + '：' + R.featureArea(target, 2) + ' m²' + holeNote(target));
    }
    var face = G.faceAt(faceSegs(m, [w]), w, 0.002);
    if (!face) return toast('此處找不到封閉區域（請確認線段有閉合）');
    var a = G.area(face), curOv = P.activeOv || 'case';
    // 同一層已有同一塊才算重複；現況和分割可以各自用同一塊範圍
    var dup = P.features.filter(function (f) { return !f.pt && (f.ov || 'case') === curOv && Math.abs(G.area(f.pts) - a) < 0.005 && G.pointInPoly(w, f.pts); })[0];
    if (dup) { select({ kind: 'feature', id: dup.id, mapId: m.id }); return toast('此區域已是說明項目 ' + dup.code); }
    var f = {
      id: M.uid(), ov: P.activeOv || 'case', code: nextCodeOv(), pts: face.map(function (p) { return [round(p[0], 6), round(p[1], 6)]; }),
      landNo: P.fields.landNo || '', note: '', outline: false, dash: false, label: true, seeds: [w]
    };
    if (face.holes && face.holes.length) f.holes = face.holes.map(r6);   // 面內不相連的封閉區（島）要從面積扣掉
    f.arcAdj = arcAdj(f.pts, f.holes);
    P.features.push(f); ensureSplitTables(); select({ kind: 'feature', id: f.id, mapId: m.id });
    changed(); toast('新增說明項目 ' + f.code + '：' + R.featureArea(f, 2) + ' m²' + (holeNote(f) || '（Shift+點選相鄰區塊可併入）'), f.holes ? 5000 : 0);
  }
  function finishDraw() {
    var d = App.draw; if (!d) return;
    var P = App.P;
    if (d.type === 'poly') {
      if (d.pts.length >= 3) {
        var f = { id: M.uid(), ov: P.activeOv || 'case', code: nextCodeOv(), pts: d.pts.map(function (p) { return [round(p[0], 6), round(p[1], 6)]; }), landNo: P.fields.landNo || '', note: '', outline: true, dash: false, label: true };
        f.arcAdj = arcAdj(f.pts);
        P.features.push(f); ensureSplitTables(); App.draw = null; select({ kind: 'feature', id: f.id, mapId: d.mapId }); changed();
        toast('新增說明項目 ' + f.code + '：' + R.featureArea(f, 2) + ' m²');
      } else { App.draw = null; toast('至少需要 3 點'); }
    } else {
      for (var i = 0; i + 1 < d.pts.length; i++) P.userLines.push({ role: d.role || 'case', x1: round(d.pts[i][0], 4), y1: round(d.pts[i][1], 4), x2: round(d.pts[i + 1][0], 4), y2: round(d.pts[i + 1][1], 4) });
      App.draw = null; changed();
    }
    App.snapPt = null; render(); refreshPanels();
  }
  /* 把剛量的距離標註到圖上（邊長標註）：文字放在線段中點旁、順著線的方向 */
  function measureToAnno() {
    var ms = App.measure, m = ms && elById(ms.mapId); if (!ms || !ms.b || !m) return;
    var dx = ms.b[0] - ms.a[0], dy = ms.b[1] - ms.a[1], L = Math.hypot(dx, dy); if (L < 0.005) return;
    var rot = Math.atan2(dy, dx) * 180 / Math.PI;
    if (rot > 90) rot -= 180; else if (rot <= -90) rot += 180;   // 文字不要倒過來
    var size = App.P.styles.anno.size * 0.8, off = size * 0.75 / (1000 / m.scale);   // 往線的一側偏移約一個字高
    var a = { id: M.uid(), x: round((ms.a[0] + ms.b[0]) / 2 - dy / L * off, 3), y: round((ms.a[1] + ms.b[1]) / 2 + dx / L * off, 3), text: L.toFixed(2), size: round(size, 2), rot: round(rot, 1), font: 'sans' };
    App.P.annos.push(a); App.measure = null;
    changed(); render(); toast('已標註 ' + a.text + '（可用選取工具拖曳位置、改字高或刪除）', 3500);
  }
  /* 斷線：在點選位置把線段切成兩段，之後可分別設定線型或隱藏 */
  function breakAt(m, p) {
    var P = App.P, v = R.mapView(m), w = v.toW(p[0], p[1]), bd = tol() / v.k, best = null;
    R.eachPiece(P, App.cad, function (pc, role) {
      if (isLocked(role)) return;
      var d = G.distToSeg(w, [pc.x1, pc.y1], [pc.x2, pc.y2]);
      if (d < bd) { bd = d; best = { cad: pc }; }
    });
    P.userLines.forEach(function (l, i) {
      if (isLocked(l.role || 'case')) return;
      var d = G.distToSeg(w, [l.x1, l.y1], [l.x2, l.y2]);
      if (d < bd) { bd = d; best = { user: i }; }
    });
    if (!best) return toast('請點在線段上（鎖定的圖層不能斷線）');
    var sp = snapWorld(m, p).w;
    function projT(l) {
      var dx = l.x2 - l.x1, dy = l.y2 - l.y1, l2 = dx * dx + dy * dy;
      return l2 ? ((sp[0] - l.x1) * dx + (sp[1] - l.y1) * dy) / l2 : 0;
    }
    if (best.user != null) {
      var ul = P.userLines[best.user], t = projT(ul);
      if (t <= 0.001 || t >= 0.999) return toast('斷點太靠近端點');
      var mx = ul.x1 + (ul.x2 - ul.x1) * t, my = ul.y1 + (ul.y2 - ul.y1) * t;
      var b = Object.assign({}, ul, { x1: mx, y1: my }); ul.x2 = mx; ul.y2 = my;
      P.userLines.splice(best.user + 1, 0, b);
      select({ kind: 'uline', idx: best.user + 1, mapId: m.id });
    } else {
      var idx = best.cad.idx, l = App.cad.lines[idx], tt = projT(l), len = Math.hypot(l.x2 - l.x1, l.y2 - l.y1);
      if (tt * len < 0.005 || (1 - tt) * len < 0.005) return toast('斷點太靠近端點');
      var arr = (P.splits[idx] || []).slice();
      if (arr.some(function (x) { return Math.abs(x - tt) * len < 0.005; })) return toast('這裡已經是斷點');
      var old = R.pieces(P, l, idx), oldSt = old.map(function (o) { var st = P.segStyle[o.key]; delete P.segStyle[o.key]; return st; });
      arr.push(tt); arr.sort(function (a, b) { return a - b; });
      P.splits[idx] = arr;
      var neu = R.pieces(P, l, idx), keys = [];
      neu.forEach(function (np) {
        var mt = ((np.x1 + np.x2) / 2 - l.x1) * (l.x2 - l.x1) + ((np.y1 + np.y2) / 2 - l.y1) * (l.y2 - l.y1);
        mt /= (len * len) || 1;
        old.forEach(function (o, k) {
          var t0 = ((o.x1 - l.x1) * (l.x2 - l.x1) + (o.y1 - l.y1) * (l.y2 - l.y1)) / ((len * len) || 1);
          var t1 = ((o.x2 - l.x1) * (l.x2 - l.x1) + (o.y2 - l.y1) * (l.y2 - l.y1)) / ((len * len) || 1);
          if (mt >= t0 && mt <= t1 && oldSt[k]) P.segStyle[np.key] = clone(oldSt[k]);
        });
        var a0 = (np.x1 - l.x1) * (l.x2 - l.x1) + (np.y1 - l.y1) * (l.y2 - l.y1), a1 = (np.x2 - l.x1) * (l.x2 - l.x1) + (np.y2 - l.y1) * (l.y2 - l.y1);
        if (Math.abs(a0 / (len * len) - tt) < 1e-9 || Math.abs(a1 / (len * len) - tt) < 1e-9) keys.push(np.key);
      });
      select({ kind: 'seg', idx: keys.slice(-1), mapId: m.id });
    }
    changed(); toast('已斷線，可分別設定兩段的線型');
  }
  /* 從已選線段往外找端點相接、歸屬相同的線段（同一張 DXF 分開現況/分割時好用） */
  function connectedPieces(keys) {
    var P = App.P, all = {}, node = {}, roleOf = {};
    var k = function (x, y) { return Math.round(x * 500) + ',' + Math.round(y * 500); };
    R.eachPiece(P, App.cad, function (pc, role) {
      all[pc.key] = pc; roleOf[pc.key] = role;
      [k(pc.x1, pc.y1), k(pc.x2, pc.y2)].forEach(function (q) { (node[q] = node[q] || []).push(pc.key); });
    });
    var want = {}, out = [], stack = keys.slice();
    keys.forEach(function (x) { want[roleOf[x]] = 1; });
    var seen = {}; keys.forEach(function (x) { seen[x] = 1; });
    while (stack.length) {
      var key = stack.pop(), pc = all[key]; if (!pc) continue;
      out.push(key);
      [k(pc.x1, pc.y1), k(pc.x2, pc.y2)].forEach(function (q) {
        (node[q] || []).forEach(function (o) { if (!seen[o] && want[roleOf[o]]) { seen[o] = 1; stack.push(o); } });
      });
    }
    toast('已選取 ' + out.length + ' 段相連線段');
    return out;
  }
  function windowSelect(m, r) {
    var v = R.mapView(m), a = v.toW(r.x, r.y + r.h), b = v.toW(r.x + r.w, r.y), out = [];
    R.eachPiece(App.P, App.cad, function (pc, role) {
      if (role === 'parcel' && !App.P.settings.lselParcel) return;
      if (Math.min(pc.x1, pc.x2) >= a[0] && Math.max(pc.x1, pc.x2) <= b[0] && Math.min(pc.y1, pc.y2) >= a[1] && Math.max(pc.y1, pc.y2) <= b[1]) out.push(pc.key);
    });
    if (!out.length) return toast('框內沒有線段（地籍線不列入）');
    select({ kind: 'seg', idx: out, mapId: m.id });
    toast('框選 ' + out.length + ' 段，可在右側改「歸屬」或線型');
  }
  /* 改歸屬：先在上方工具條選「改成哪一層」，之後點哪條線就改哪條；Shift＋點＝整串相連；拖曳框選＝框內全部 */
  var ROLE_NAMES = { case: '現況', split: '分割', parcel: '地籍線', other: '其他線', hide: '隱藏' };
  function setSegRole(keys, ulIdx, role) {
    var P = App.P;
    keys.forEach(function (k) {
      var o = P.segStyle[k] = P.segStyle[k] || {};
      if (role === 'hide') o.hidden = true; else { delete o.hidden; o.role = role; }
    });
    (ulIdx || []).forEach(function (i) { var L = P.userLines[i]; if (!L) return; if (role === 'hide') P.userLines.splice(i, 1); else L.role = role === 'parcel' ? 'other' : role; });
  }
  function nearestLine(m, p) {
    var P = App.P, v = R.mapView(m), w = v.toW(p[0], p[1]), bd = tol() / v.k * 1.3, best = null;
    R.eachPiece(P, App.cad, function (pc, role) {
      if (isLocked(role)) return;
      if (Math.max(pc.x1, pc.x2) < w[0] - bd || Math.min(pc.x1, pc.x2) > w[0] + bd || Math.max(pc.y1, pc.y2) < w[1] - bd || Math.min(pc.y1, pc.y2) > w[1] + bd) return;
      var d = G.distToSeg(w, [pc.x1, pc.y1], [pc.x2, pc.y2]);
      if (d < bd) { bd = d; best = { key: pc.key, role: role }; }
    });
    P.userLines.forEach(function (l, i) { if (isLocked(l.role || 'case')) return; var d = G.distToSeg(w, [l.x1, l.y1], [l.x2, l.y2]); if (d < bd) { bd = d; best = { ul: i, role: l.role || 'case' }; } });
    return best;
  }
  function assignAt(m, p, chain) {
    var P = App.P, to = App.assignTo || 'split', hit = nearestLine(m, p);
    if (!hit) return toast('這裡沒有線段，請點在線上', 1200);
    if (hit.ul != null) setSegRole([], [hit.ul], to);
    else setSegRole(chain ? connectedPieces([hit.key]) : [hit.key], [], to);
    App.lastAssign = { key: hit.key, ul: hit.ul };
    changed(); render();
    toast('→ ' + ROLE_NAMES[to] + (chain ? '（整串）' : ''), 700);
  }
  function assignWindow(m, r) {
    var v = R.mapView(m), a = v.toW(r.x, r.y + r.h), b = v.toW(r.x + r.w, r.y), keys = [], uls = [];
    R.eachPiece(App.P, App.cad, function (pc, role) {
      if (isLocked(role)) return;
      if (Math.min(pc.x1, pc.x2) >= a[0] && Math.max(pc.x1, pc.x2) <= b[0] && Math.min(pc.y1, pc.y2) >= a[1] && Math.max(pc.y1, pc.y2) <= b[1]) keys.push(pc.key);
    });
    App.P.userLines.forEach(function (l, i) { if (Math.min(l.x1, l.x2) >= a[0] && Math.max(l.x1, l.x2) <= b[0] && Math.min(l.y1, l.y2) >= a[1] && Math.max(l.y1, l.y2) <= b[1]) uls.push(i); });
    if (!keys.length && !uls.length) return toast('框內沒有完整的線段');
    setSegRole(keys, uls.reverse(), App.assignTo || 'split');
    changed(); render(); toast('框內 ' + (keys.length + uls.length) + ' 段 → ' + ROLE_NAMES[App.assignTo || 'split']);
  }
  function setLock(role, on) {
    App.P.layerLock = Object.assign({}, LOCK_DEFAULT, App.P.layerLock || {});
    App.P.layerLock[role] = on;
    changed(); renderAssignBar(); updateLockBar();
    if (App.tab === 'layer') renderLayerTab();
    toast((on ? '已鎖定' : '已解除鎖定') + '：' + ROLE_NAMES[role], 1200);
  }
  /* 畫布右上角的圖層鎖定快速開關（改線時隨手鎖住不想動的圖層） */
  function updateLockBar() {
    var bar = $('#lockBar'); if (!bar) return;
    bar.innerHTML = '<span class="small">鎖定</span>' + ['parcel', 'case', 'split', 'other'].map(function (r) {
      var on = isLocked(r);
      return '<button data-lockq="' + r + '" class="' + (on ? 'on' : '') + '" title="' + (on ? '已鎖定，點一下解除' : '點一下鎖定') + '">' + (on ? '🔒' : '🔓') + ROLE_NAMES[r] + '</button>';
    }).join('');
  }
  function renderAssignBar() {
    var bar = $('#assignBar'); if (!bar) return;
    bar.hidden = App.tool !== 'assign';
    if (bar.hidden) return;
    var to = App.assignTo || 'split';
    bar.innerHTML = '<b>改成：</b>' + ['case', 'split', 'parcel', 'other', 'hide'].map(function (r) {
      return '<button data-assign="' + r + '" class="' + (r === to ? 'on' : '') + '">' + ROLE_NAMES[r] + '</button>';
    }).join('') + '<span class="small">點線＝改一條　Shift＋點＝整串　拖曳框選＝框內全部　Esc 結束</span>';
  }
  /* ---------- 右鍵選單 ---------- */
  var DASH_SHORT = [['solid', '實線'], ['dash', '虛線'], ['dashS', '短虛'], ['dot', '點線'], ['dashDot', '鏈線']];
  var COLORS = [['#ff0000', '紅'], ['#0050ff', '藍'], ['#000000', '黑'], ['#00a000', '綠'], ['#ff66cc', '粉']];
  var WIDTHS = [0.1, 0.15, 0.2, 0.3, 0.5];
  /* 表格右鍵：新增／刪除欄列、合併、解除合併。先點格子（Shift 可多選）再按右鍵 */
  function tableCtxRows(el, p, rows) {
    var rc = cellAtPoint(el, p), g = cellRange();
    if (rc && (!g || rc.r < g.r0 || rc.r > g.r1 || rc.c < g.c0 || rc.c > g.c1)) { App.selCell = { r0: rc.r, c0: rc.c, r1: rc.r, c1: rc.c }; g = cellRange(); }
    if (!g) return;
    var multi = g.r1 > g.r0 || g.c1 > g.c0;
    if (el.type === 'table') {
      rows.push({ label: '列', chips: [['上方插入', function () { TableOps.insertRow(el, g.r0); }], ['下方插入', function () { TableOps.insertRow(el, g.r1 + 1); }], ['刪除', function () { TableOps.deleteRow(el, g.r0); App.selCell = null; }]] });
      rows.push({ label: '欄', chips: [['左側插入', function () { TableOps.insertCol(el, g.c0); }], ['右側插入', function () { TableOps.insertCol(el, g.c1 + 1); }], ['刪除', function () { TableOps.deleteCol(el, g.c0); App.selCell = null; }]] });
      if (multi) rows.push({ item: '合併選取的格子', fn: function () { TableOps.merge(el, g); App.selCell = { r0: g.r0, c0: g.c0, r1: g.r0, c1: g.c0 }; } });
      rows.push({ item: '解除合併', fn: function () { TableOps.split(el, g); } });
    } else {
      var tm = R.tableModel(el, App.P), kinds = tm.kinds;
      var isData = function (r) { var k = kinds[r]; return k && k !== 'title' && k !== 'header' && k !== 'notes'; };
      rows.push({ label: '欄', chips: [['右側新增', function () { el.columns.splice(g.c1 + 1, 0, { key: 'extra', header: '其他' }); el.cols.splice(g.c1 + 1, 0, 15); }], ['刪除此欄', function () { if (el.columns.length > 1) { el.columns.splice(g.c0, 1); el.cols.splice(g.c0, 1); el.merges = []; } }]] });
      rows.push({ item: '新增空白列（只在表格，不在圖上）', fn: function () { var ov = el.ov || App.P.activeOv || 'case'; App.P.features.push({ id: M.uid(), ov: ov, code: M.nextCode(ovFeatures(ov), ovScheme(ov)), pts: [], landNo: App.P.fields.landNo || '', note: '', label: false, tableOnly: true }); } });
      if (multi && isData(g.r0) && isData(g.r1)) rows.push({ item: '合併選取的格子（例如相同所有權人）', fn: function () {
        el.merges = (el.merges || []).filter(function (mg) { var r0 = kinds.indexOf(mg.fid); return !(r0 <= g.r1 && r0 + (mg.n || 1) - 1 >= g.r0 && mg.c <= g.c1 && mg.c + (mg.cs || 1) - 1 >= g.c0); });
        el.merges.push({ fid: kinds[g.r0], n: g.r1 - g.r0 + 1, c: g.c0, cs: g.c1 - g.c0 + 1 });
        App.selCell = { r0: g.r0, c0: g.c0, r1: g.r0, c1: g.c0 };
      } });
      if ((el.merges || []).length) rows.push({ item: '解除合併', fn: function () {
        el.merges = (el.merges || []).filter(function (mg) { var r0 = kinds.indexOf(mg.fid); return !(r0 <= g.r1 && r0 + (mg.n || 1) - 1 >= g.r0 && mg.c <= g.c1 && mg.c + (mg.cs || 1) - 1 >= g.c0); });
      } });
    }
    var pr2 = el.type === 'ftable' ? ftPair() : null;
    if (pr2) rows.push(pr2.joined ? { item: '兩張說明表分開擺放', fn: function () { joinFtables(false); } } : { item: '兩張說明表接在一起（同寬）', fn: function () { joinFtables(true); } });
    rows.push({ item: '編輯表格（拉格線、Shift 多選）', fn: function () { setTableEdit(el.id); } });
  }
  function closeCtx() { var c = $('#ctx'); if (c) { c.hidden = true; c.innerHTML = ''; } }
  function openCtx(ev) {
    var p = toPaper(ev), m = mapAt(p), P = App.P, rows = [], title = '';
    var hit = m ? hitMapObject(m, p, true) : null;
    if (!hit && m) { var nl = nearestLine(m, p); if (nl) hit = nl.ul != null ? { kind: 'uline', idx: nl.ul, mapId: m.id } : { kind: 'seg', idx: [nl.key], mapId: m.id }; }
    function done() { closeCtx(); changed(); render(); renderProps(); if (App.tab) switchTab(App.tab); }
    if (hit && (hit.kind === 'seg' || hit.kind === 'uline')) {
      // 已多選的線段上按右鍵 → 套用到全部
      if (hit.kind === 'seg' && App.sel && App.sel.kind === 'seg' && App.sel.idx.indexOf(hit.idx[0]) >= 0) hit = App.sel;
      else select(hit);
      var keys = hit.kind === 'seg' ? hit.idx : [], uls = hit.kind === 'uline' ? [hit.idx] : [];
      var apply = function (k, v) {
        keys.forEach(function (key) { var o = P.segStyle[key] = P.segStyle[key] || {}; if (v == null) delete o[k]; else o[k] = v; });
        uls.forEach(function (i) { if (v == null) delete P.userLines[i][k]; else P.userLines[i][k] = v; });
      };
      title = '線段' + (keys.length > 1 ? '（' + keys.length + ' 段）' : '');
      rows.push({ label: '改成', chips: ['case', 'split', 'parcel', 'other'].map(function (r) { return [ROLE_NAMES[r], function () { setSegRole(keys, uls, r); }]; }) });
      rows.push({ label: '線型', chips: DASH_SHORT.map(function (d) { return [d[1], function () { apply('dash', d[0]); }]; }) });
      rows.push({ label: '粗細', chips: WIDTHS.map(function (w) { return [String(w), function () { apply('lw', w); }]; }) });
      rows.push({ label: '顏色', chips: COLORS.map(function (c) { return [c[1], function () { apply('color', c[0]); }, c[0]]; }) });
      rows.push({ item: '在這裡斷線', fn: function () { breakAt(m, p); } });
      var hitRole = keys.length ? (P.segStyle[keys[0]] && P.segStyle[keys[0]].role) || R.roleOf(P, App.cad.lines[parseInt(keys[0], 10)].layer, 'line', App.cad.lines[parseInt(keys[0], 10)].color) : null;
      if (hitRole && ROLE_NAMES[hitRole]) rows.push({ item: '鎖定「' + ROLE_NAMES[hitRole] + '」圖層（之後點不到）', fn: function () { setLock(hitRole, true); select(null); } });
      if (keys.length) rows.push({ item: '選取相連線段', fn: function () { select({ kind: 'seg', idx: connectedPieces(keys), mapId: m.id }); } });
      rows.push({ item: '恢復圖層預設樣式', fn: function () { keys.forEach(function (k) { var o = P.segStyle[k]; if (o) { delete o.dash; delete o.lw; delete o.color; delete o.role; } }); } });
      rows.push({ item: uls.length ? '刪除線段' : '隱藏線段', danger: true, fn: function () { deleteSel(); } });
    } else if (hit && (hit.kind === 'feature' || hit.kind === 'flabel')) {
      var f = featById(hit.id); select(hit); title = '說明項目 ' + f.code;
      rows.push({ label: '外框', chips: [['不顯示', function () { f.outline = false; }]].concat(DASH_SHORT.slice(0, 4).map(function (d) { return [d[1], function () { f.outline = true; f.dash = d[0]; }]; })) });
      rows.push({ label: '編號大小', chips: [['小', function () { f.labelSize = P.styles.featureLabel.size * 0.7; }], ['中', function () { delete f.labelSize; }], ['大', function () { f.labelSize = P.styles.featureLabel.size * 1.4; }]] });
      rows.push({ item: f.leader ? '取消編號引線' : '加上編號引線', fn: function () { f.leader = !f.leader; } });
      rows.push({ item: '編號位置重設', fn: function () { delete f.labelAt; } });
      rows.push({ item: '刪除此說明項目', danger: true, fn: function () { deleteSel(); } });
    } else if (hit && (hit.kind === 'ptext' || hit.kind === 'anno')) {
      select(hit); title = hit.kind === 'ptext' ? '地號 ' + App.cad.texts[hit.idx].text : '註記';
      var obj = hit.kind === 'ptext' ? (P.textOver[hit.idx] = P.textOver[hit.idx] || {}) : P.annos.filter(function (a) { return a.id === hit.id; })[0];
      var base = hit.kind === 'ptext' ? (obj.size || P.styles.parcelText.size) : (obj.size || P.styles.anno.size);
      rows.push({ label: '大小', chips: [['縮小', function () { obj.size = Math.round(base * 0.85 * 100) / 100; }], ['放大', function () { obj.size = Math.round(base * 1.15 * 100) / 100; }]] });
      rows.push({ label: '顏色', chips: COLORS.map(function (c) { return [c[1], function () { obj.color = c[0]; }, c[0]]; }) });
      if (hit.kind === 'ptext') rows.push({ item: '恢復原位置', fn: function () { delete obj.x; delete obj.y; } });
      rows.push({ item: hit.kind === 'ptext' ? '隱藏此地號' : '刪除註記', danger: true, fn: function () { deleteSel(); } });
    } else {
      var el = hitElement(p);
      if (el) {
        var same = App.sel && App.sel.kind === 'el' && App.sel.id === el.id;
        select({ kind: 'el', id: el.id }, same); title = el.name || '元件';   // 同一張表保留已選的格子
        if (el.type === 'map') {
          rows.push({ item: el.lockCrop ? '解除鎖定裁切' : '鎖定裁切（不再誤移圖）', fn: function () { el.lockCrop = !el.lockCrop; } });
          rows.push({ item: '在這裡點選成面', fn: function () { addFaceAt(el, R.mapView(el).toW(p[0], p[1]), false); } });
          rows.push({ label: '置中', chips: [['案件線', function () { centerMap(el, 'case'); }], ['本案地號', function () { centerMap(el, 'target'); }], ['說明項目', function () { centerMap(el, 'features'); }]] });
          rows.push({ item: '在這裡加註記文字', fn: function () { var w = R.mapView(el).toW(p[0], p[1]); var a = { id: M.uid(), x: round(w[0], 3), y: round(w[1], 3), text: '註記', size: P.styles.anno.size }; P.annos.push(a); setTimeout(function () { select({ kind: 'anno', id: a.id, mapId: el.id }); var t = $('#props textarea'); if (t) { t.focus(); t.select(); } }, 0); } });
        }
        if (el.type === 'table' || el.type === 'ftable') tableCtxRows(el, p, rows);
        rows.push({ item: '複製', fn: function () { duplicateEl(el.id); } });
        rows.push({ label: '圖層順序', chips: [['最上層', function () { reorder(el.id, 'top'); }], ['最下層', function () { reorder(el.id, 'bottom'); }]] });
        rows.push({ item: el.locked ? '解除鎖定' : '鎖定位置', fn: function () { el.locked = !el.locked; } });
        rows.push({ item: '刪除', danger: true, fn: function () { deleteSel(); } });
      } else {
        title = '版面';
        rows.push({ item: '在這裡加文字', fn: function () { var t = { id: M.uid(), type: 'text', name: '文字', x: round(p[0], 1), y: round(p[1], 1), w: 40, h: 8, text: '文字', fs: 4.15, align: 'left', valign: 'middle', font: 'kai' }; P.elements.push(t); setTimeout(function () { select({ kind: 'el', id: t.id }); var x = $('#props textarea'); if (x) { x.focus(); x.select(); } }, 0); } });
        rows.push({ item: '整頁顯示', fn: function () { fitView(); } });
      }
    }
    var c = $('#ctx'), h = '<div class="ctx-title">' + R.esc(title) + '</div>';
    rows.forEach(function (r, i) {
      if (r.item) h += '<button class="ctx-item' + (r.danger ? ' danger' : '') + '" data-ci="' + i + '">' + r.item + '</button>';
      else h += '<div class="ctx-row"><span>' + r.label + '</span>' + r.chips.map(function (ch, j) { return '<button data-ci="' + i + '" data-cj="' + j + '"' + (ch[2] ? ' style="color:' + ch[2] + '"' : '') + '>' + ch[0] + '</button>'; }).join('') + '</div>';
    });
    c.innerHTML = h; c.hidden = false;
    var W = window.innerWidth, H = window.innerHeight, r0 = c.getBoundingClientRect();
    c.style.left = Math.min(ev.clientX, W - r0.width - 6) + 'px'; c.style.top = Math.min(ev.clientY, H - r0.height - 6) + 'px';
    c.onclick = function (e2) {
      var b = e2.target.closest('[data-ci]'); if (!b) return;
      var r = rows[+b.dataset.ci], fn = r.item ? r.fn : r.chips[+b.dataset.cj][1];
      fn(); done();
    };
  }
  function unsplit(keys) {
    var P = App.P, done = {};
    keys.forEach(function (k) {
      var idx = parseInt(k, 10); if (done[idx] || !P.splits[idx]) return; done[idx] = 1;
      var l = App.cad.lines[idx], ps = R.pieces(P, l, idx), first = P.segStyle[ps[0].key];
      ps.forEach(function (pc) { delete P.segStyle[pc.key]; });
      delete P.splits[idx];
      if (first) P.segStyle[String(idx)] = first;
    });
  }
  /* 面積配賦：最大餘數法 */
  function distributeArea(total) {
    var P = App.P;
    if (!(total > 0)) return toast('請輸入登記總面積');
    // 只配賦一層（現況或分割不能混在一起分），而且只算圖上有面的項目（標號、空白列不算）
    var usable = function (ov) { return P.features.filter(function (f) { return (f.ov || 'case') === ov && !f.hideInTable && !f.pt && f.pts && f.pts.length >= 3; }); };
    var ov = P.activeOv || 'case', fs = usable(ov);
    if (!fs.length) { ov = ov === 'case' ? 'split' : 'case'; fs = usable(ov); }
    if (!fs.length) return toast('沒有可以配賦的說明項目（要先用「點選成面」建立）');
    var comp = fs.map(function (f) { return R.featCalc(f); }), sum = comp.reduce(function (a, b) { return a + b; }, 0);
    if (!(sum > 0)) return toast('計算面積合計為 0，無法配賦');
    var cents = Math.round(total * 100), raw = comp.map(function (a) { return a / sum * cents; });
    var fl = raw.map(Math.floor), rest = cents - fl.reduce(function (a, b) { return a + b; }, 0);
    raw.map(function (r, i) { return [r - fl[i], i]; }).sort(function (a, b) { return b[0] - a[0]; }).slice(0, rest).forEach(function (x) { fl[x[1]]++; });
    fs.forEach(function (f, i) { f.areaOverride = (fl[i] / 100).toFixed(2); });
    changed(); render(); renderFeatTab();
    toast('已配賦「' + P.ovs[ov].name + '」' + fs.length + ' 筆：計算合計 ' + sum.toFixed(4) + ' → 登記 ' + total.toFixed(2) + '（差 ' + (total - sum).toFixed(4) + '）', 4500);
  }
  function refreshFeatures() { if (App.tab === 'feat') renderFeatTab(); }

  /* ================= 選取 / 刪除 / 排序 ================= */
  function select(s, keepCell) {
    App.sel = s;
    if (!keepCell) App.selCell = null;
    render(); renderProps();
    // 點到說明表 → 左側切到「說明」；點到左側說明欄（一般表格）→ 切到「案件資料」
    var want = null;
    if (s && s.kind === 'el') { var se = elById(s.id); if (se && se.type === 'ftable') want = 'feat'; else if (se && se.type === 'table') want = 'case'; }
    if (want && App.tab !== want) { switchTab(want); return; }
    if (App.tab === 'feat') renderFeatTab();
  }
  function deleteSel() {
    var s = App.sel, P = App.P; if (!s) return;
    if (s.kind === 'el') { var el = elById(s.id); if (el && el.locked) return toast('元件已鎖定'); if (el && el.overOnly) P.noOverNote = true; P.elements = P.elements.filter(function (e) { return e.id !== s.id; }); }
    else if (s.kind === 'feature' || s.kind === 'flabel') P.features = P.features.filter(function (f) { return f.id !== s.id; });
    else if (s.kind === 'anno') P.annos = P.annos.filter(function (a) { return a.id !== s.id; });
    else if (s.kind === 'uline') P.userLines.splice(s.idx, 1);
    else if (s.kind === 'seg') s.idx.forEach(function (k) { P.segStyle[k] = Object.assign(P.segStyle[k] || {}, { hidden: true }); });
    else if (s.kind === 'ptext') { P.textOver[s.idx] = Object.assign(P.textOver[s.idx] || {}, { hidden: true }); }
    select(null); changed(); refreshPanels();
  }
  function reorder(id, dir) {
    var els = App.P.elements, i = els.findIndex(function (e) { return e.id === id; });
    var j = dir === 'top' ? els.length - 1 : dir === 'bottom' ? 0 : i + dir;
    if (i < 0 || j < 0 || j >= els.length) return;
    var e = els.splice(i, 1)[0]; els.splice(j, 0, e); changed(); render();
  }
  function duplicateEl(id) {
    var e = elById(id); if (!e) return;
    var c = clone(e); c.id = M.uid(); c.x += 5; c.y += 5; c.name = (c.name || '') + ' 複本';
    App.P.elements.push(c); select({ kind: 'el', id: c.id }); changed();
  }

  /* ================= 表格編輯 ================= */
  function cellRange() {
    var c = App.selCell; if (!c) return null;
    return { r0: Math.min(c.r0, c.r1), r1: Math.max(c.r0, c.r1), c0: Math.min(c.c0, c.c1), c1: Math.max(c.c0, c.c1) };
  }
  function getCell(el, r, c, create) {
    var cell = el.cells.filter(function (x) { return x.r === r && x.c === c; })[0];
    if (!cell && create) { cell = { r: r, c: c, text: '', align: 'left', valign: 'middle', fs: 4.15 }; el.cells.push(cell); }
    return cell;
  }
  var TableOps = {
    insertRow: function (el, at) {
      el.rows.splice(at, 0, 8);
      el.cells.forEach(function (c) { if (c.r >= at) c.r++; else if (c.r + (c.rs || 1) > at) c.rs = (c.rs || 1) + 1; });
    },
    deleteRow: function (el, i) {
      if (el.rows.length <= 1) return;
      el.cells = el.cells.filter(function (c) { return !(c.r === i && (c.rs || 1) === 1); });
      el.cells.forEach(function (c) {
        if (c.r === i) c.rs--; else if (c.r > i) c.r--; else if (c.r + (c.rs || 1) > i) c.rs--;
      });
      el.rows.splice(i, 1);
    },
    insertCol: function (el, at) {
      el.cols.splice(at, 0, 15);
      el.cells.forEach(function (c) { if (c.c >= at) c.c++; else if (c.c + (c.cs || 1) > at) c.cs = (c.cs || 1) + 1; });
    },
    deleteCol: function (el, i) {
      if (el.cols.length <= 1) return;
      el.cells = el.cells.filter(function (c) { return !(c.c === i && (c.cs || 1) === 1); });
      el.cells.forEach(function (c) {
        if (c.c === i) c.cs--; else if (c.c > i) c.c--; else if (c.c + (c.cs || 1) > i) c.cs--;
      });
      el.cols.splice(i, 1);
    },
    merge: function (el, g) {
      // 選取範圍碰到既有合併格時自動擴大（同 Excel）
      for (var grow = true, guard = 0; grow && guard < 50; guard++) {
        grow = false;
        el.cells.forEach(function (c) {
          var cr1 = c.r + (c.rs || 1) - 1, cc1 = c.c + (c.cs || 1) - 1;
          if (cr1 < g.r0 || c.r > g.r1 || cc1 < g.c0 || c.c > g.c1) return;
          if (c.r < g.r0) { g.r0 = c.r; grow = true; } if (cr1 > g.r1) { g.r1 = cr1; grow = true; }
          if (c.c < g.c0) { g.c0 = c.c; grow = true; } if (cc1 > g.c1) { g.c1 = cc1; grow = true; }
        });
      }
      var inside = [], bad = false;
      el.cells.forEach(function (c) {
        var cr1 = c.r + (c.rs || 1) - 1, cc1 = c.c + (c.cs || 1) - 1;
        var overlap = !(cr1 < g.r0 || c.r > g.r1 || cc1 < g.c0 || c.c > g.c1);
        if (!overlap) return;
        if (c.r < g.r0 || cr1 > g.r1 || c.c < g.c0 || cc1 > g.c1) bad = true; else inside.push(c);
      });
      if (bad) return toast('選取範圍與其他合併格部分重疊，無法合併');
      var anchor = getCell(el, g.r0, g.c0, true);
      var texts = inside.filter(function (c) { return c !== anchor && c.text; }).map(function (c) { return c.text; });
      if (texts.length) anchor.text = [anchor.text].concat(texts).filter(Boolean).join('\n');
      el.cells = el.cells.filter(function (c) { return c === anchor || inside.indexOf(c) < 0; });
      anchor.rs = g.r1 - g.r0 + 1; anchor.cs = g.c1 - g.c0 + 1;
    },
    split: function (el, g) {
      var c = getCell(el, g.r0, g.c0, false); if (c) { delete c.rs; delete c.cs; }
    }
  };

  /* ================= 面板 ================= */
  function field(label, html, cls) { return '<label class="fld ' + (cls || '') + '"><span>' + label + '</span>' + html + '</label>'; }
  function inp(k, v, type, extra) {
    return '<input data-k="' + k + '" type="' + (type || 'text') + '" value="' + R.esc(v == null ? '' : v) + '" ' + (extra || '') + '>';
  }
  function chk(k, v) { return '<input data-k="' + k + '" type="checkbox"' + (v ? ' checked' : '') + '>'; }
  function sel(k, v, opts) {
    return '<select data-k="' + k + '">' + opts.map(function (o) { return '<option value="' + o[0] + '"' + (String(o[0]) === String(v) ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select>';
  }
  function dashSel(k, v, withDefault) {
    var opts = (withDefault ? [['', '依圖層預設']] : []).concat(R.DASH_LIST);
    return sel(k, v == null ? (withDefault ? '' : 'solid') : (v === true ? 'dash' : v === false ? (withDefault ? '' : 'solid') : v), opts);
  }
  function arrowSel(k, v) { return sel(k, v || '', [['', '無'], ['end', '終點箭頭 →'], ['start', '起點箭頭 ←'], ['both', '兩端箭頭 ↔']]); }
  function color(k, v) { return '<input data-k="' + k + '" type="color" value="' + (v || '#000000') + '">'; }
  function ta(k, v, rows) { return '<textarea data-k="' + k + '" rows="' + (rows || 3) + '">' + R.esc(v == null ? '' : v) + '</textarea>'; }
  /* 可收合的區塊：開合狀態記在 App.folds，面板重畫後不會彈回去 */
  function fold(key, title, inner, defOpen) {
    var open = App.folds[key] != null ? App.folds[key] : !!defOpen;
    return '<details class="fold" data-fold="' + key + '"' + (open ? ' open' : '') + '><summary>' + title + '</summary><div class="foldbody">' + inner + '</div></details>';
  }
  function btn(act, label, cls) { return '<button data-act="' + act + '" class="' + (cls || '') + '">' + label + '</button>'; }

  /* 通用綁定：data-k 對應 target[k]（支援 a.b） */
  function bind(container, target, after) {
    $$('[data-k]', container).forEach(function (inpEl) {
      var evName = (inpEl.type === 'checkbox' || inpEl.tagName === 'SELECT' || inpEl.type === 'color') ? 'change' : 'input';
      inpEl.addEventListener(evName, function () {
        var path = inpEl.dataset.k.split('.'), o = typeof target === 'function' ? target() : target;
        for (var i = 0; i < path.length - 1; i++) o = o[path[i]] = o[path[i]] || {};
        var key = path[path.length - 1], v;
        if (inpEl.type === 'checkbox') v = inpEl.checked;
        else if (inpEl.type === 'number') {
          v = inpEl.value === '' ? null : parseFloat(inpEl.value); if (v !== null && isNaN(v)) return;
          // 必填的數字欄（沒有「預設」提示的）清空時先不套用，等輸入完再生效；小於下限的值也不套用
          if (v === null && !inpEl.placeholder) return;
          if (v !== null && inpEl.min !== '' && v < parseFloat(inpEl.min)) return;
        }
        else v = inpEl.value;
        if (inpEl.dataset.num === '1' && v !== '' && v != null) { var nv = parseFloat(v); if (!isNaN(nv)) v = nv; }
        o[key] = v;
        if (after) after(key, v, inpEl);
        render(); changed();
      });
    });
  }

  function renderProps() {
    var box = $('#props'), s = App.sel, P = App.P, h = '';
    if (!s) {
      box.innerHTML = '<div class="empty"><div class="emptyico">↖</div><b>尚未選取</b>' +
        '<p>點一下圖上的元件、線段、地號或編號，這裡會顯示可以調整的項目。</p>' +
        '<p class="small">在圖上按<b>右鍵</b>有常用功能；完整的操作說明在右上角「？」。</p></div>';
      return;
    }
    if (s.kind === 'el') {
      var el = elById(s.id); if (!el) { box.innerHTML = ''; return; }
      var TYPE = { text: '文字', rect: '矩形框', line: '線', table: '表格', ftable: '說明表', north: '指北針', map: '略圖框' };
      h += '<div class="ptitle">' + TYPE[el.type] + (el.name && el.name !== TYPE[el.type] ? '<small>' + R.esc(el.name) + '</small>' : '') + '</div>';
      var isTbl = el.type === 'table' || el.type === 'ftable';
      if (el.type === 'text') {
        h += field('內容（可用 {欄位}，如 {landNo}、{scale}）', ta('text', el.text, 3));
        h += '<div class="grid2">' + field('字高 (mm)', inp('fs', el.fs, 'number', 'step="0.1" min="0.5"')) +
          field('水平', sel('align', el.align, [['left', '靠左'], ['center', '置中'], ['right', '靠右']])) + '</div>';
        h += fold('textMore', '更多文字設定', '<div class="grid2">' + field('字距 (mm)', inp('ls', el.ls || 0, 'number', 'step="0.1"')) +
          field('字型', sel('font', el.font || 'kai', [['kai', '標楷體'], ['sans', '黑體/Arial']])) + field('顏色', color('color', el.color || '#000000')) +
          field('垂直', sel('valign', el.valign, [['top', '靠上'], ['middle', '置中'], ['bottom', '靠下']])) +
          field('排版', sel('fit', el.fit || '', [['', '自動換行'], ['shrink', '縮小以符合']])) + field('框線', chk('border', el.border)) + '</div>');
      }
      if (el.type === 'rect' || el.type === 'line') {
        h += '<div class="grid2">' + field('線寬 (mm)', inp('lw', el.lw || 0.24, 'number', 'step="0.01" min="0.01"')) + field('顏色', color('color', el.color || '#000000')) +
          field('線型', dashSel('dash', el.dash)) + (el.type === 'line' ? field('箭頭', arrowSel('arrow', el.arrow)) : '') + '</div>';
      }
      if (el.type === 'north') h += field('文字', inp('label', el.label || '北'));
      if (el.overOnly) h += '<div class="note">這段字<b>只在套印時印出</b>（A3 成果圖左欄已有文號，不會印）。<br>{courtDocBare} 會帶入「囑託法院及文號」。' + (el.autoPos ? '目前自動排在說明表下方；拖動它就會固定在你放的位置。' : '') + '</div>' + (el.autoPos ? '' : '<div class="btnrow">' + btn('overAuto', '放回說明表下方（自動排）') + '</div>');
      if (el.type === 'map') h += mapProps(el);
      if (isTbl) h += '<div class="btnrow">' + (App.tableEdit === el.id ? btn('tedit', '結束表格編輯 (Esc)', 'primary') : btn('tedit', '編輯表格（或雙擊表格）')) + '</div>';
      if (el.type === 'table') h += tableProps(el);
      if (el.type === 'ftable') h += ftableProps(el);
      var geo = field('名稱', inp('name', el.name)) + '<div class="grid2">' + field('X (mm)', inp('x', el.x, 'number', 'step="0.1"')) + field('Y (mm)', inp('y', el.y, 'number', 'step="0.1"'));
      if (!isTbl) geo += field(el.type === 'line' ? 'ΔX' : '寬 (mm)', inp('w', el.w, 'number', 'step="0.1"')) + field(el.type === 'line' ? 'ΔY' : '高 (mm)', inp('h', el.h, 'number', 'step="0.1"'));
      geo += '</div><div class="btnrow">' + btn('front', '移到最上層') + btn('back', '移到最下層') + '</div>';
      h += fold('geo', '位置、大小與圖層順序', geo);
      h += '<div class="btnrow foot">' + '<label class="inline">' + chk('locked', el.locked) + ' 鎖定位置</label>' + btn('dup', '複製') + btn('del', '刪除', 'danger') + '</div>';
      box.innerHTML = h;
      bind(box, el, function (k) { if (k === 'name') renderLayerList(); if (k === 'locked') render(); });
      bindTableCellEditor(box, el);
      box.onclick = function (ev) {
        var a = ev.target.closest('[data-act]'); if (!a) return;
        var act = a.dataset.act;
        if (act === 'front') reorder(el.id, 'top'); else if (act === 'back') reorder(el.id, 'bottom');
        else if (act === 'dup') duplicateEl(el.id); else if (act === 'del') deleteSel();
        else if (act === 'tedit') setTableEdit(App.tableEdit === el.id ? null : el.id);
        else if (act === 'overAuto') { el.autoPos = true; render(); changed(); renderProps(); }
        else elAction(el, act, a);
      };
      return;
    }
    if (s.kind === 'feature' || s.kind === 'flabel') {
      var f = featById(s.id); if (!f) { box.innerHTML = ''; return; }
      h += '<div class="ptitle">' + (f.pt ? '標號 ' : '說明項目 ') + R.esc(f.code) + '<small>' + (f.pt ? '只有編號，不計算面積（面積欄可自行填寫）' : '計算面積 ' + R.featCalc(f).toFixed(4) + ' m²') + '</small></div>';
      h += '<div class="grid2">' + field('編號', inp('code', f.code)) + field('使用地號', inp('landNo', f.landNo)) + '</div>';
      h += field('備註（如門牌、倉庫）', inp('note', f.note));
      h += '<div class="grid2">' + field('所有權人', inp('owner', f.owner)) + field('其他（自訂欄）', inp('extra', f.extra)) + '</div>';
      h += field('面積（空白＝自動計算）', inp('areaOverride', f.areaOverride == null ? '' : f.areaOverride, 'text', 'placeholder="' + R.featCalc(f).toFixed(2) + '"'));
      h += fold('featShow', '圖上的顯示方式（外框、填色、編號）', '<div class="grid2">' + field('顯示外框', chk('outline', f.outline)) + field('外框線型', dashSel('dash', f.dash)) +
        field('外框線寬', inp('lw', f.lw || P.styles.caseLine.width, 'number', 'step="0.01" min="0.01"')) + field('外框顏色', color('color', f.color || P.styles.caseLine.color)) +
        field('填色', '<span class="row">' + chk('fillOn', !!f.fill) + color('fillColor', f.fill || '#ffcccc') + '</span>') +
        field('顯示編號', chk('label', f.label !== false)) + field('編號字高', inp('labelSize', f.labelSize || P.styles.featureLabel.size, 'number', 'step="0.1" min="0.5"')) +
        field('編號引線（小區塊用）', chk('leader', f.leader)) +
        field('不列入說明表', chk('hideInTable', f.hideInTable)) + '</div>');
      h += '<div class="btnrow">' + btn('resetLabel', '編號位置重設') + btn('del', '刪除', 'danger') + '</div>';
      h += '<p class="small">拖曳藍色頂點可修改形狀（會自動鎖點）。用「點選成面」時按住 Shift 點相鄰區塊，可併入此說明項目。' + (f.arcAdj ? '（含圓弧修正 ' + f.arcAdj.toFixed(4) + ' m²）' : '') + '</p>';
      box.innerHTML = h;
      bind(box, f, function (k, v) {
        if (k === 'areaOverride' && v === '') f.areaOverride = null;
        if (k === 'fillOn') { f.fill = v ? ($('[data-k=fillColor]', box).value) : ''; delete f.fillOn; }
        if (k === 'fillColor') { delete f.fillColor; if ($('[data-k=fillOn]', box).checked) f.fill = v; }
        renderFeatTab();
      });
      box.onclick = function (ev) {
        var a = ev.target.closest('[data-act]'); if (!a) return;
        if (a.dataset.act === 'resetLabel') { delete f.labelAt; render(); changed(); }
        if (a.dataset.act === 'del') deleteSel();
      };
      return;
    }
    if (s.kind === 'seg' || s.kind === 'uline') {
      var isU = s.kind === 'uline', ul = isU ? P.userLines[s.idx] : null;
      if (isU ? !ul : !(App.cad && s.idx.length && App.cad.lines[parseInt(s.idx[0], 10)])) { App.sel = null; return renderProps(); }   // 選取的線已不存在
      var first = isU ? ul : (P.segStyle[s.idx[0]] || {});
      var lay = isU ? '自繪線' : App.cad.lines[parseInt(s.idx[0], 10)].layer;
      var anySplit = !isU && s.idx.some(function (k) { return P.splits[parseInt(k, 10)]; });
      h += '<div class="ptitle">線段<small>' + R.esc(lay) + (isU ? '' : '　已選 ' + s.idx.length + ' 段（Shift+點選可多選）') + '</small></div>';
      h += '<div class="grid2">' + field('線型', dashSel('dash', first.dash, true)) + field('線寬 (mm)', inp('lw', first.lw || '', 'number', 'step="0.01" placeholder="依圖層"')) +
        field('顏色', color('color', first.color || R.lineStyle(P, isU ? (ul.role || 'case') : R.roleOf(P, lay, 'line'), null).color));
      if (isU) h += field('歸屬', sel('role', ul.role || 'case', [['case', '現況'], ['split', '分割'], ['other', '其他線']])) + field('箭頭', arrowSel('arrow', ul.arrow));

      h += '</div>';
      h += '<div class="btnrow"><span class="small">快速：</span>' + [['#ff0000', '紅'], ['#0050ff', '藍'], ['#000000', '黑']].map(function (c) { return '<button data-qc="' + c[0] + '" style="color:' + c[0] + '">' + c[1] + '</button>'; }).join('') +
        '<button data-qd="solid">實線</button><button data-qd="dash">虛線</button></div>';
      if (!isU) h += '<div class="btnrow"><span class="small">歸屬：</span><button data-qr="case">→ 現況 (1)</button><button data-qr="split">→ 分割 (2)</button><button data-qr="">依圖層</button></div>';
      h += '<div class="btnrow">' + btn('del', isU ? '刪除' : '隱藏此段', 'danger') + (!isU ? btn('clr', '恢復圖層樣式') : '') + (anySplit ? btn('unsplit', '取消斷線') : '') + (!isU ? btn('conn', '選取相連線段') : '') + '</div>';
      h += '<p class="small">小技巧：在線上按右鍵可直接改圖層、線型、粗細、顏色或斷線。</p>';
      box.innerHTML = h;
      bind(box, function () { return {}; }, function (k, v) {
        if ((k === 'dash' || k === 'role') && v === '') v = null;
        if (k === 'role') setTimeout(function () { renderProps(); if (App.tab === 'layer') renderLayerTab(); }, 0);
        if (k === 'lw' && !v) v = null;
        if (isU) { if (v == null) delete ul[k]; else ul[k] = v; }
        else s.idx.forEach(function (key) { var o = P.segStyle[key] = P.segStyle[key] || {}; if (v == null) delete o[k]; else o[k] = v; });
      });
      box.onclick = function (ev) {
        var qr = ev.target.closest('[data-qr]');
        if (qr) {
          s.idx.forEach(function (key) { var o = P.segStyle[key] = P.segStyle[key] || {}; if (qr.dataset.qr) o.role = qr.dataset.qr; else delete o.role; });
          render(); changed(); renderProps(); return;
        }
        var q = ev.target.closest('[data-qc],[data-qd]');
        if (q) {
          var k = q.dataset.qc ? 'color' : 'dash', v = q.dataset.qc || q.dataset.qd;
          if (isU) ul[k] = v; else s.idx.forEach(function (key) { (P.segStyle[key] = P.segStyle[key] || {})[k] = v; });
          render(); changed(); renderProps(); return;
        }
        var a = ev.target.closest('[data-act]'); if (!a) return;
        if (a.dataset.act === 'del') deleteSel();
        if (a.dataset.act === 'clr') { s.idx.forEach(function (k) { delete P.segStyle[k]; }); render(); changed(); renderProps(); }
        if (a.dataset.act === 'unsplit') { unsplit(s.idx); select(null); changed(); }
        if (a.dataset.act === 'conn') { select({ kind: 'seg', idx: connectedPieces(s.idx), mapId: s.mapId }); }
      };
      return;
    }
    if (s.kind === 'ptext') {
      var t = App.cad && App.cad.texts[s.idx], ov = P.textOver[s.idx] || {};
      if (!t) { App.sel = null; return renderProps(); }
      h += '<div class="ptitle">地號文字 ' + R.esc(t.text) + '<small>圖層 ' + R.esc(t.layer) + '</small></div>';
      h += '<div class="grid2">' + field('字高 (mm)', inp('size', ov.size || '', 'number', 'step="0.1" placeholder="預設"')) + field('顏色', color('color', ov.color || '#000000')) + '</div>';
      h += '<div class="btnrow">' + btn('reset', '恢復原位置/樣式') + btn('del', '隱藏', 'danger') + '</div>';
      box.innerHTML = h;
      bind(box, function () { return (P.textOver[s.idx] = P.textOver[s.idx] || {}); });
      box.onclick = function (ev) {
        var a = ev.target.closest('[data-act]'); if (!a) return;
        if (a.dataset.act === 'reset') { delete P.textOver[s.idx]; render(); changed(); renderProps(); }
        if (a.dataset.act === 'del') deleteSel();
      };
      return;
    }
    if (s.kind === 'anno') {
      var an = P.annos.filter(function (x) { return x.id === s.id; })[0]; if (!an) return;
      h += '<div class="ptitle">圖面註記</div>';
      h += field('文字', ta('text', an.text, 2));
      h += '<div class="grid2">' + field('字高 (mm)', inp('size', an.size || P.styles.anno.size, 'number', 'step="0.1"')) + field('旋轉 (度)', inp('rot', an.rot || 0, 'number', 'step="1"')) +
        field('字型', sel('font', an.font || 'kai', [['kai', '標楷體'], ['sans', '黑體/Arial']])) + field('顏色', color('color', an.color || '#000000')) + '</div>';
      h += '<div class="btnrow">' + btn('del', '刪除', 'danger') + '</div>';
      box.innerHTML = h; bind(box, an);
      box.onclick = function (ev) { var a = ev.target.closest('[data-act]'); if (a && a.dataset.act === 'del') deleteSel(); };
    }
  }

  function mapProps(el) {
    var presets = [100, 200, 250, 300, 500, 600, 1000, 1200, 2000, 2500, 3000, 5000];
    var h = '<div class="grid2">' + field('比例尺 1/', inp('scale', el.scale, 'number', 'step="1" min="1" list="scaleList"')) +
      field('常用比例尺', sel('_preset', '', [['', '選擇…']].concat(presets.map(function (p) { return [p, '1/' + p]; })))) + '</div>';
    h += '<datalist id="scaleList">' + presets.map(function (p) { return '<option value="' + p + '">'; }).join('') + '</datalist>';
    var k = 1000 / el.scale;
    h += '<div class="grid2">' + field('裁切寬 (cm)', '<input data-geo="w" type="number" step="0.1" value="' + round(el.w / 10, 2) + '">') +
      field('裁切高 (cm)', '<input data-geo="h" type="number" step="0.1" value="' + round(el.h / 10, 2) + '">') + '</div>';
    h += '<p class="small">實地範圍：' + round(el.w / k, 2) + ' × ' + round(el.h / k, 2) + ' 公尺</p>';
    h += '<div class="btnrow"><span class="small">置中到</span>' + btn('centerCase', '案件線') + btn('centerTarget', '本案地號') + btn('centerFeat', '說明項目') + '</div>';
    h += '<label class="inline">' + chk('lockCrop', el.lockCrop) + ' 鎖定裁切（裁好後勾選，框內拖曳就不會移圖）</label>';
    var TSc = R.textScales(el);
    h += fold('mapText', '文字大小倍率（此略圖框）', '<div class="grid3">' +
      field('編號', '<input data-k="tsFeat" type="number" step="0.05" min="0.1" value="' + TSc.feat + '">') +
      field('本案地號', '<input data-k="tsTarget" type="number" step="0.05" min="0.1" value="' + TSc.target + '">') +
      field('非本案地號', '<input data-k="tsParcel" type="number" step="0.05" min="0.1" value="' + TSc.parcel + '">') + '</div>' +
      '<p class="small">比例尺小（例如 1/2000）字擠在一起時，把倍率調小，例如 0.4。</p>');
    h += fold('mapMore', '外框、中心座標、匯出 DXF', '<div class="grid2">' + field('中心 E (TWD97)', inp('cx', el.cx, 'number', 'step="0.001"')) + field('中心 N (TWD97)', inp('cy', el.cy, 'number', 'step="0.001"')) +
      field('外框', chk('border', el.border !== false)) + field('框下顯示比例尺', chk('scaleLabel', el.scaleLabel)) + field('外框線寬', inp('lw', el.lw || 0.18, 'number', 'step="0.01" min="0.01"')) + field('白底（遮住下層）', chk('bg', el.bg !== false)) + '</div>' +
      '<div class="btnrow">' + btn('exportDxf', '匯出裁切 DXF') + '</div>');
    return h;
  }
  function tableProps(el) {
    var h = '<div class="sec">表格</div>';
    h += '<div class="grid2">' + field('框線寬 (mm)', inp('lw', el.lw == null ? 0.24 : el.lw, 'number', 'step="0.01"')) + '</div>';
    h += '<div class="small">欄寬 (mm)：</div><div class="sizes">' + el.cols.map(function (c, i) { return '<input data-size="col" data-i="' + i + '" type="number" step="0.1" value="' + c + '">'; }).join('') + '</div>';
    h += '<div class="small">列高 (mm)：</div><div class="sizes">' + el.rows.map(function (r, i) { return '<input data-size="row" data-i="' + i + '" type="number" step="0.1" value="' + r + '">'; }).join('') + '</div>';
    var g = cellRange();
    h += '<div class="sec">儲存格' + (g ? '（第 ' + (g.r0 + 1) + ' 列，第 ' + (g.c0 + 1) + ' 欄' + (g.r1 > g.r0 || g.c1 > g.c0 ? ' ～ 第 ' + (g.r1 + 1) + ' 列，第 ' + (g.c1 + 1) + ' 欄' : '') + '）' : '') + '</div>';
    if (!g) return h + '<p class="small">在表格上點一下格子即可編輯；Shift+點選可選取多格。</p>';
    var c = getCell(el, g.r0, g.c0, false) || { text: '', align: 'left', valign: 'middle', fs: 4.15 };
    h += '<div class="cellEd">' + field('內容（可用 {欄位}）', '<textarea data-cell="text" rows="3">' + R.esc(c.text || '') + '</textarea>');
    h += '<div class="grid2">' + field('字高 (mm)', '<input data-cell="fs" type="number" step="0.05" value="' + (c.fs || 4.15) + '">') +
      field('字型', '<select data-cell="font">' + [['kai', '標楷體'], ['sans', '黑體/Arial']].map(function (o) { return '<option value="' + o[0] + '"' + ((c.font || 'kai') === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select>') +
      field('水平', '<select data-cell="align">' + [['left', '靠左'], ['center', '置中'], ['right', '靠右']].map(function (o) { return '<option value="' + o[0] + '"' + ((c.align || 'left') === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select>') +
      field('垂直', '<select data-cell="valign">' + [['top', '靠上'], ['middle', '置中'], ['bottom', '靠下']].map(function (o) { return '<option value="' + o[0] + '"' + ((c.valign || 'middle') === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select>') +
      field('排版', '<select data-cell="fit">' + [['', '自動換行'], ['shrink', '縮小以符合']].map(function (o) { return '<option value="' + o[0] + '"' + ((c.fit || '') === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select>') +
      field('不畫框線', '<input data-cell="noBorder" type="checkbox"' + (c.noBorder ? ' checked' : '') + '>') + '</div></div>';
    h += '<div class="btnrow">' + btn('rowAbove', '上方插入列') + btn('rowBelow', '下方插入列') + btn('rowDel', '刪除列') + '</div>';
    h += '<div class="btnrow">' + btn('colLeft', '左側插入欄') + btn('colRight', '右側插入欄') + btn('colDel', '刪除欄') + '</div>';
    h += '<div class="btnrow">' + btn('merge', '合併儲存格') + btn('split', '取消合併') + '</div>';
    return h;
  }
  /* 說明表樣式（只換欄位；標題、附註保留）。split 樣式另外把標題換成「分割方案說明」 */
  var TABLE_STYLES = {
    case4: { name: '地上物：編號／面積／使用地號／備註', cols: [[{ key: 'code', header: '編號：' }, { key: 'area', header: '面積\n(平方公尺)' }, { key: 'landNo', header: '使用地號：' }, { key: 'note', header: '備註', fs: 3.94 }], [19, 19, 20, 19.9]], title: '{landNo}地號地上物說明：' },
    owner: { name: '分割：編號／面積／所有權人', cols: [[{ key: 'code', header: '編號：' }, { key: 'area', header: '面積\n(平方公尺)', fs: 4.5 }, { key: 'owner', header: '所有權人', fs: 4.5 }], [17, 17, 35]], title: '{landNo}地號分割方案說明：' },
    name3: { name: '名稱／面積／地號', cols: [[{ key: 'code', header: '名稱' }, { key: 'area', header: '面積\n( 平方公尺 )' }, { key: 'landNo', header: '地號' }], [20, 33, 23]] },
    code2: { name: '編號／坐落面積', cols: [[{ key: 'code', header: '編號' }, { key: 'area', header: '坐落面積\n( 平方公尺 )' }], [20, 33]] }
  };
  function tableStyleOf(el) {
    var k = (el.columns || []).map(function (c) { return c.key; }).join(',');
    return k === 'code,area,landNo,note' ? 'case4' : k === 'code,area,owner' ? 'owner' : k === 'code,area,landNo' ? 'name3' : k === 'code,area' ? 'code2' : '';
  }
  function applyTableStyle(el, key) {
    var st = TABLE_STYLES[key]; if (!st) return;
    el.columns = clone(st.cols[0]); el.cols = st.cols[1].slice();
    if (st.title && /地上物說明|分割方案說明/.test(el.title || '')) el.title = st.title;   // 只替換系統預設的標題
    if (!el.titleH && st.title) el.titleH = 13.3;
  }
  /* 同時有現況與分割的說明項目時，自動分成兩張說明表：地上物說明（現況）、分割方案說明（分割） */
  /* 兩張說明表接在一起（同寬、附註只放下面）或分開擺放 */
  function ftPair() {
    var fts = App.P.elements.filter(function (e) { return e.type === 'ftable'; });
    if (fts.length < 2) return null;
    var lower = fts.filter(function (e) { return e.ov === 'split'; })[0] || fts[1];
    var upper = fts.filter(function (e) { return e !== lower && (e.ov === 'case' || !e.ov); })[0] || fts.filter(function (e) { return e !== lower; })[0];
    return { upper: upper, lower: lower, joined: lower.stackBelow === upper.id };
  }
  function joinFtables(on) {
    var pr = ftPair(); if (!pr) return;
    var up = pr.upper, el = pr.lower;
    if (on) {
      el.stackBelow = up.id; el.stackGap = 0; el.matchWidth = true;
      if (up.notesH > 0) { el.notes = el.notes || up.notes; el.notesH = Math.max(el.notesH || 0, up.notesH); el.notesFs = up.notesFs; up.notesH = 0; }
      layoutStacked();
    } else if (pr.joined) {
      delete el.stackBelow; delete el.matchWidth; el.y = round(el.y + 6, 2);
      if (!up.notesH && el.notesH) { up.notes = el.notes; up.notesH = el.notesH; up.notesFs = el.notesFs; }
    }
    changed(); render(); renderProps(); if (App.tab === 'feat') renderFeatTab();
  }
  function ensureSplitTables() {
    var P = App.P, has = { case: false, split: false };
    P.features.forEach(function (f) { has[f.ov || 'case'] = true; });
    if (!has.case || !has.split) return;
    var fts = P.elements.filter(function (e) { return e.type === 'ftable'; });
    if (!fts.length || fts.some(function (e) { return e.ov === 'split'; })) return;
    var first = fts.filter(function (e) { return !e.ov || e.ov === 'case'; })[0];
    if (!first) return;
    first.ov = 'case';
    if (/分割方案說明/.test(first.title || '')) first.title = '{landNo}地號地上物說明：';
    var b = R.bounds(first, P), t2 = clone(first);
    t2.id = M.uid(); t2.name = '分割方案說明表'; t2.ov = 'split'; t2.rowHs = {};
    applyTableStyle(t2, 'owner'); t2.title = '{landNo}地號分割方案說明：';
    t2.stackBelow = first.id; t2.stackGap = 0; t2.matchWidth = true;   // 直接接在地上物說明表下方、同寬（手動拖動後就不再跟隨）
    t2.notes = first.notes; t2.notesH = first.notesH || 8.5; t2.notesFs = first.notesFs; first.notesH = 0;   // 附註只放在最下面
    t2.y = Math.round((b.y + b.h) * 100) / 100;
    first.name = '地上物說明表';
    P.elements.push(t2);
    renderLayerList();
    toast('現況與分割都有說明項目，已自動分成「地上物說明」與「分割方案說明」兩張表', 4500);
  }
  var FT_KEYS = [['code', '編號／名稱'], ['area', '面積'], ['landNo', '地號'], ['note', '備註'], ['owner', '所有權人'], ['extra', '其他(自訂)']];
  function ftableProps(el) {
    var h = '', cur = tableStyleOf(el);
    h += field('表格樣式', '<select data-act-sel="tstyle">' + (cur ? '' : '<option value="">（自訂欄位）</option>') + Object.keys(TABLE_STYLES).map(function (k) {
      return '<option value="' + k + '"' + (k === cur ? ' selected' : '') + '>' + TABLE_STYLES[k].name + '</option>'; }).join('') + '</select>');
    h += field('標題', inp('title', el.title));
    h += field('附註文字', ta('notes', el.notes, 3));
    var pr3 = ftPair();
    if (pr3) h += '<div class="seg2"><span>兩張說明表</span><button data-act="stackJoin" class="' + (pr3.joined ? 'on' : '') + '">接在一起</button><button data-act="stackSplit" class="' + (pr3.joined ? '' : 'on') + '">分開擺放</button></div>';
    h += '<p class="small">表格內容由左側「說明」頁的清單自動產生。</p>';
    var colsH = '<table class="flist cols"><thead><tr><th>內容</th><th>表頭文字（\\n 換行）</th><th>寬</th><th>字高</th><th></th></tr></thead><tbody>';
    el.columns.forEach(function (c, i) {
      colsH += '<tr data-ci="' + i + '"><td><select data-col="key">' + FT_KEYS.map(function (o) { return '<option value="' + o[0] + '"' + (o[0] === c.key ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select></td>' +
        '<td><input data-col="header" value="' + R.esc((c.header || '').replace(/\n/g, '\\n')) + '"></td>' +
        '<td><input data-col="w" type="number" step="0.1" value="' + el.cols[i] + '"></td>' +
        '<td><input data-col="fs" type="number" step="0.05" placeholder="' + el.dataFs + '" value="' + (c.fs || '') + '"></td>' +
        '<td class="ops"><button data-cop="up">↑</button><button data-cop="down">↓</button><button data-cop="del">✕</button></td></tr>';
    });
    colsH += '</tbody></table><div class="btnrow">' + btn('colAdd', '新增欄位') + '</div>';
    h += fold('ftCols', '欄位（增減、順序、表頭文字）', colsH);
    h += fold('ftSize', '列高與字高', '<div class="grid2">' + field('標題列高（0=不顯示）', inp('titleH', el.titleH, 'number', 'step="0.1" min="0"')) + field('標題字高', inp('titleFs', el.titleFs, 'number', 'step="0.05" min="0.5"')) +
      field('表頭列高（0=不顯示）', inp('headerH', el.headerH, 'number', 'step="0.1" min="0"')) + field('表頭字高', inp('headerFs', el.headerFs, 'number', 'step="0.05" min="0.5"')) +
      field('資料列高(預設)', inp('rowH', el.rowH, 'number', 'step="0.1" min="1"')) + field('內容字高', inp('dataFs', el.dataFs, 'number', 'step="0.05" min="0.5"')) +
      field('附註列高（0=不顯示）', inp('notesH', el.notesH, 'number', 'step="0.1" min="0"')) + field('附註字高', inp('notesFs', el.notesFs, 'number', 'step="0.05" min="0.5"')) + '</div>' +
      '<label class="inline">' + chk('autoRowH', el.autoRowH !== false) + ' 資料列高自動配合文字（文字多時自動換行、列變高；不勾＝字縮小塞進固定列高）</label>' +
      '<div class="btnrow">' + btn('rowsUniform', '資料列高全部一致') + '</div>');
    h += fold('ftMore', '進階（列出哪一層、小數位、框線）', '<div class="grid2">' + field('列出哪一層', sel('ov', el.ov || '', [['', '全部']].concat(Object.keys(App.P.ovs).map(function (k) { return [k, App.P.ovs[k].name]; })))) +
      field('只列此地號（空白＝全部）', inp('landFilter', el.landFilter || '')) +
      field('面積小數位', inp('decimals', el.decimals, 'number', 'step="1" min="0" max="4"')) + field('框線寬', inp('lw', el.lw == null ? 0.24 : el.lw, 'number', 'step="0.01" min="0"')) + '</div>');
    return h;
  }
  function bindTableCellEditor(box, el) {
    $$('[data-size]', box).forEach(function (i) {
      i.addEventListener('input', function () {
        var v = parseFloat(i.value); if (!(v > 0)) return;
        if (i.dataset.size === 'col') el.cols[+i.dataset.i] = v; else el.rows[+i.dataset.i] = v;
        render(); changed();
      });
    });
    $$('[data-col]', box).forEach(function (i) {
      i.addEventListener(i.tagName === 'SELECT' ? 'change' : 'input', function () {
        var ci = +i.closest('tr').dataset.ci, k = i.dataset.col, c = el.columns[ci];
        if (k === 'w') { var v = parseFloat(i.value); if (v > 0) el.cols[ci] = v; }
        else if (k === 'fs') { var f = parseFloat(i.value); if (f > 0) c.fs = f; else delete c.fs; }
        else if (k === 'header') c.header = i.value.replace(/\\n/g, '\n');
        else c[k] = i.value;
        render(); changed();
      });
    });
    $$('[data-act-sel]', box).forEach(function (sl) {
      sl.addEventListener('change', function () { if (!sl.value) return; applyTableStyle(el, sl.value); render(); changed(); renderProps(); });
    });
    $$('[data-cop]', box).forEach(function (b) {
      b.addEventListener('click', function (ev) {
        ev.stopPropagation();
        var ci = +b.closest('tr').dataset.ci, op = b.dataset.cop, j = op === 'up' ? ci - 1 : ci + 1;
        if (op === 'del') { if (el.columns.length <= 1) return; el.columns.splice(ci, 1); el.cols.splice(ci, 1); }
        else if (j >= 0 && j < el.columns.length) {
          el.columns.splice(j, 0, el.columns.splice(ci, 1)[0]); el.cols.splice(j, 0, el.cols.splice(ci, 1)[0]);
        }
        render(); changed(); renderProps();
      });
    });
    $$('[data-geo]', box).forEach(function (i) {
      i.addEventListener('change', function () {
        var v = parseFloat(i.value) * 10; if (!(v > 0)) return;
        el[i.dataset.geo] = round(v, 2); render(); changed(); renderProps();
      });
    });
    var pre = $('[data-k=_preset]', box);
    if (pre) pre.addEventListener('change', function () { delete el._preset; if (pre.value) { el.scale = +pre.value; render(); changed(); renderProps(); } });
    $$('[data-cell]', box).forEach(function (i) {
      var ev = (i.tagName === 'SELECT' || i.type === 'checkbox') ? 'change' : 'input';
      i.addEventListener(ev, function () {
        var g = cellRange(); if (!g) return;
        var c = getCell(el, g.r0, g.c0, true), k = i.dataset.cell;
        c[k] = i.type === 'checkbox' ? i.checked : i.type === 'number' ? parseFloat(i.value) : i.value;
        render(); changed();
      });
    });
  }
  function elAction(el, act) {
    var g = cellRange();
    if (el.type === 'table' && g) {
      if (act === 'rowAbove') TableOps.insertRow(el, g.r0);
      else if (act === 'rowBelow') TableOps.insertRow(el, g.r1 + 1);
      else if (act === 'rowDel') { TableOps.deleteRow(el, g.r0); App.selCell = null; }
      else if (act === 'colLeft') TableOps.insertCol(el, g.c0);
      else if (act === 'colRight') TableOps.insertCol(el, g.c1 + 1);
      else if (act === 'colDel') { TableOps.deleteCol(el, g.c0); App.selCell = null; }
      else if (act === 'merge') { TableOps.merge(el, g); App.selCell = { r0: g.r0, c0: g.c0, r1: g.r0, c1: g.c0 }; }
      else if (act === 'split') TableOps.split(el, g);
    }
    if (el.type === 'ftable') {
      if (act === 'rowsUniform') el.rowHs = {};
      if (act === 'colAdd') { el.columns.push({ key: 'note', header: '備註' }); el.cols.push(18); }
      if (act === 'tstyle') applyTableStyle(el, arguments[2] && arguments[2].value);
      if (act === 'stackJoin') joinFtables(true);
      if (act === 'stackSplit') joinFtables(false);
    }
    if (el.type === 'map') {
      if (act === 'centerCase') centerMap(el, 'case') || toast('沒有案件線');
      if (act === 'centerTarget') centerMap(el, 'target') || toast('找不到本案地號（請在「圖層」設定哪一層為本案地號）');
      if (act === 'centerFeat') centerMap(el, 'features') || toast('尚無說明項目');
      if (act === 'exportDxf') {
        if (el.cx == null) return toast('尚未匯入圖資');
        download((App.P.fields.landNo || 'map') + 'f.dxf', Printer.croppedDXF(App.P, App.cad, el, true), 'application/dxf');
        return;
      }
    }
    render(); changed(); renderProps();
  }
  function updateGeomFields() {
    if (!App.sel || App.sel.kind !== 'el') return;
    var el = elById(App.sel.id), box = $('#props');
    ['x', 'y', 'w', 'h', 'cx', 'cy'].forEach(function (k) { var i = $('[data-k=' + k + ']', box); if (i && document.activeElement !== i) i.value = el[k]; });
  }

  /* ---------- 左側分頁 ---------- */
  function switchTab(t) {
    App.tab = t;
    $$('.tabs button').forEach(function (b) { b.classList.toggle('on', b.dataset.tab === t); });
    $$('.tabpane').forEach(function (p) { p.hidden = p.id !== 'tab-' + t; });
    if (t === 'case') renderCaseTab(); if (t === 'feat') renderFeatTab(); if (t === 'layer') renderLayerTab(); if (t === 'out') renderOutTab();
    render();
  }
  function getPrefs() { try { return JSON.parse(lsGet('courttask.prefs') || '{}'); } catch (e) { return {}; } }
  function applyPrefs(P) {
    var pr = getPrefs();
    M.FIELDS.forEach(function (f) { if (f.pref && pr[f.key]) P.fields[f.key] = pr[f.key]; });
  }
  function savePref(k, v) {
    var f = M.FIELDS.filter(function (x) { return x.key === k; })[0]; if (!f || !f.pref) return;
    var pr = getPrefs(); pr[k] = v;
    if (k === 'town' && v) { pr.towns = (pr.towns || []).filter(function (t) { return t !== v; }); pr.towns.unshift(v); pr.towns = pr.towns.slice(0, 12); }
    lsSet('courttask.prefs', JSON.stringify(pr));
  }
  function renderCaseTab() {
    var box = $('#tab-case'), F = App.P.fields, h = '', pr = getPrefs();
    h += field('專案名稱（存檔檔名）', inp('caseName', F.caseName || '', 'text', 'placeholder="例：1151110城北486法"'));
    var shortBuf = [];
    function flushShort() { if (shortBuf.length) { h += '<div class="grid3">' + shortBuf.join('') + '</div>'; shortBuf = []; } }
    M.FIELDS.forEach(function (f) {
      if (f.group) { flushShort(); h += '<div class="sec">' + f.group + '</div>'; return; }
      var html = f.multi ? ta(f.key, F[f.key], 3) : inp(f.key, F[f.key], 'text', f.list ? 'list="dl-' + f.key + '"' : '');
      if (f.list) {
        var opts = f.list.concat(f.key === 'town' ? (pr.towns || []) : []).filter(function (v, i, a) { return a.indexOf(v) === i; });
        html += '<datalist id="dl-' + f.key + '">' + opts.map(function (o) { return '<option value="' + R.esc(o) + '">'; }).join('') + '</datalist>';
      }
      if (f.short) shortBuf.push(field(f.label, html)); else { flushShort(); h += field(f.label + ' <code>{' + f.key + '}</code>', html); }
    });
    flushShort();
    var tagNow = (App.P.planTags || [])[App.P.planIdx] || '';
    h += '<div class="sec">圖名加註</div><label class="inline"><input type="checkbox" id="titleAuto"' + (App.P.settings.titleAuto ? ' checked' : '') + '> 分割方案的圖名後面自動加「(甲案)」「(乙案)」…（依方案順序；現況圖不加）</label>' +
      '<p class="small">' + (App.P.settings.titleAuto ? (tagNow ? '目前這個方案有分割線，圖名會加上「 (' + tagNow + ')」。' : '目前這個方案沒有分割線，圖名不加註。') : '目前不加註。') + '想自己決定文字時取消勾選，直接把字打在上面的「圖名」裡。</p>';
    h += '<div class="btnrow"><span class="small">填今天：</span>' + btn('todayRecv', '收件日期') + btn('todaySurvey', '鑑測日期') + btn('today', '核定日期') + '</div>';
    box.innerHTML = h;
    bind(box, F);
    $$('[data-k]', box).forEach(function (i) { i.addEventListener('change', function () { savePref(i.dataset.k, i.value); }); });
    $('#titleAuto', box).onchange = function () { App.P.settings.titleAuto = this.checked; changed(); render(); renderPlanSel(); renderCaseTab(); };
    box.onclick = function (ev) {
      var a = ev.target.closest('[data-act]'); if (!a) return;
      var pre = { today: 'ap', todayRecv: 'recv', todaySurvey: 'survey' }[a.dataset.act];
      if (pre) {
        var d = new Date(); F[pre + 'Y'] = String(d.getFullYear() - 1911); F[pre + 'M'] = String(d.getMonth() + 1); F[pre + 'D'] = String(d.getDate());
        renderCaseTab(); render(); changed();
      }
    };
  }
  function renderFeatTab() {
    var box = $('#tab-feat'), P = App.P, h = '', act = P.activeOv || 'case';
    var hv = presentOvs(), blocks = ['case', 'split'].filter(function (k) { return hv[k] || ovFeatures(k).length; });
    if (!blocks.length) blocks = [act];
    var two = blocks.length > 1;
    var LN = { landNo: '地號', note: '備註', owner: '所有權人', extra: '其他' };
    // 每一層的輸入欄位＝該層說明表的欄位（編號、面積以外）
    function blockCols(ov) {
      var ft = P.elements.filter(function (e) { return e.type === 'ftable' && e.ov === ov; })[0] || P.elements.filter(function (e) { return e.type === 'ftable' && !e.ov; })[0];
      var cs = ft ? (ft.columns || []).filter(function (c) { return c.key !== 'code' && c.key !== 'area'; }).map(function (c) {
        return { key: c.key, name: String(c.header || LN[c.key] || c.key).replace(/\n.*$/, '').replace(/[:：\s]/g, '') || LN[c.key] };
      }) : [];
      return cs.length ? cs.slice(0, 3) : [{ key: 'landNo', name: '地號' }, { key: 'note', name: '備註' }];
    }
    h += '<div class="btnrow">' + btn('toolFace', '點選成面 (F)', 'primary') + btn('toolMark', '標號 (M)') + btn('toolPoly', '手繪多邊形 (P)') + '</div>';
    if (two) h += '<p class="small">現況與分割各一張表、編號各自計算。點區塊標題切換「新增到哪一層」（同頂端「編輯」）。</p>';
    var pair = ftPair();
    if (pair) h += '<div class="seg2"><span>兩張說明表</span><button data-join="1" class="' + (pair.joined ? 'on' : '') + '">接在一起（同寬）</button><button data-join="0" class="' + (pair.joined ? '' : 'on') + '">分開擺放</button></div>';
    blocks.forEach(function (ov) {
      var list = ovFeatures(ov), total = 0, on = ov === act;
      if (two) h += '<div class="fblock' + (on ? ' on' : '') + '"><div class="fbhead" data-ov="' + ov + '"><b>' + (ov === 'split' ? '分割（分割方案說明）' : '現況（地上物說明）') + '</b>' +
        (on ? '<span class="tag">新增到這裡</span>' : '<span class="small">點這裡切換</span>') + '</div>';
      var BC = blockCols(ov);
      var regOn = !!((P.settings.regOn || {})[ov]) || list.some(function (f) { return f.inRegister; });
      h += '<table class="flist"><thead><tr><th>編號</th><th>面積 m²</th>' + BC.map(function (c) { return '<th>' + R.esc(c.name) + '</th>'; }).join('') + (regOn ? '<th class="regc">列印成<br>清冊</th>' : '') + '<th></th></tr></thead><tbody>';
      list.forEach(function (f) {
        var a = parseFloat(R.featureArea(f, 2)) || 0; total += a;
        var sel2 = App.sel && App.sel.id === f.id ? ' class="on"' : '';
        var calc = f.pt || !f.pts || f.pts.length < 3 ? '' : R.featCalc(f).toFixed(2);
        h += '<tr data-fid="' + f.id + '"' + sel2 + '><td><input data-f="code" value="' + R.esc(f.code) + '"></td>' +
          '<td><input data-f="areaOverride" class="num" placeholder="' + calc + '" value="' + R.esc(f.areaOverride == null ? '' : f.areaOverride) + '" title="空白＝系統計算值；可直接輸入內網計算系統的面積"></td>' +
          BC.map(function (c) { return '<td><input data-f="' + c.key + '" value="' + R.esc(f[c.key] || '') + '"></td>'; }).join('') +
          (regOn ? '<td class="regc"><input type="checkbox" data-reg="' + f.id + '"' + (f.inRegister ? ' checked' : '') + ' title="列印成清冊（圖上表格不列，改寫「詳如清冊」）"></td>' : '') +
          '<td class="ops"><button data-fop="up" title="上移">↑</button><button data-fop="down" title="下移">↓</button><button data-fop="del" title="刪除">✕</button></td></tr>';
      });
      h += '</tbody></table>';
      var nReg = list.filter(function (f) { return f.inRegister; }).length;
      if (regOn) h += '<div class="btnrow"><span class="small">勾選的項目會列印成清冊' + (nReg ? '（已勾 ' + nReg + ' 筆）' : '') + '</span>' +
        '<button data-regall="' + ov + '">' + (nReg === list.length && list.length ? '全部取消' : '全選') + '</button>' +
        (nReg ? '<button data-regprint="' + ov + '">列印清冊</button><button data-regcsv="' + ov + '">清冊 CSV</button>' : '') + '</div>';
      h += '<div class="btnrow"><span class="small">合計 ' + total.toFixed(2) + ' m²（' + list.length + ' 筆）　編號</span>' +
        '<select data-scheme="' + ov + '">' + [['alpha', 'A、B、C…'], ['stem', '甲、乙、丙…'], ['num', '1、2、3…']].map(function (o) { return '<option value="' + o[0] + '"' + (ovScheme(ov) === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select>' +
        '<button data-recode="' + ov + '">重新編號</button><button data-addrow="' + ov + '" title="只在說明表加一列（不在圖上）">＋空白列</button></div>';
      h += '<label class="inline small"><input type="checkbox" data-regon="' + ov + '"' + (regOn ? ' checked' : '') + '> 啟用清冊（項目太多、一張圖放不下時）</label>';
      if (two) h += '</div>';
    });
    h += '<p class="small">面積欄空白＝系統計算值（灰字），可直接填入內網計算系統的面積。輸入欄位跟著說明表的欄位走（在說明表屬性改「表格樣式」或欄位）。</p>';
    var FR = P.settings.faceRoles || { parcel: true, other: false };
    h += fold('faceSet', '點選成面設定、面積配賦', '<div class="btnrow">' +
      '<label class="inline"><input type="checkbox" data-fr="parcel"' + (FR.parcel !== false ? ' checked' : '') + '>地籍線當邊界</label>' +
      '<label class="inline"><input type="checkbox" data-fr="other"' + (FR.other ? ' checked' : '') + '>其他線當邊界</label></div>' +
      '<p class="small">Shift+點選：把相鄰區塊併入目前選取的說明項目。假合併的界線（打 X 的線）不會當邊界。</p>' +
      '<div class="btnrow"><span class="small">面積配賦：登記總面積</span><input id="regArea" type="number" step="0.01" style="width:100px" value="' + (P.settings.regArea || '') + '">' + btn('distribute', '配賦') + '</div><p class="small">配賦只算目前編輯的那一層；標號、空白列不列入。</p>');
    box.innerHTML = h;
    $$('[data-fr]', box).forEach(function (c) { c.onchange = function () { P.settings.faceRoles = Object.assign({}, FR); P.settings.faceRoles[c.dataset.fr] = c.checked; changed(); }; });
    $$('[data-scheme]', box).forEach(function (c) { c.onchange = function () { P.ovs[c.dataset.scheme].codeScheme = c.value; changed(); }; });
    $('#regArea', box).onchange = function () { P.settings.regArea = this.value; changed(); };
    $$('input[data-f]', box).forEach(function (i) {
      i.addEventListener('input', function () {
        var f = featById(i.closest('tr').dataset.fid), k = i.dataset.f;
        f[k] = (k === 'areaOverride' && i.value.trim() === '') ? null : i.value; render(); changed();
      });
      i.addEventListener('focus', function () { var f = featById(i.closest('tr').dataset.fid); App.sel = { kind: 'feature', id: f.id, mapId: (maps()[0] || {}).id }; renderProps(); render(); });
    });
    $$('[data-reg]', box).forEach(function (c) { c.onchange = function () { featById(c.dataset.reg).inRegister = c.checked; changed(); render(); renderFeatTab(); }; });
    $$('[data-regon]', box).forEach(function (c) { c.onchange = function () {
      var ov3 = c.dataset.regon; P.settings.regOn = Object.assign({}, P.settings.regOn || {}); P.settings.regOn[ov3] = c.checked;
      if (!c.checked) ovFeatures(ov3).forEach(function (f) { delete f.inRegister; });   // 關閉＝全部放回圖上表格
      changed(); render(); renderFeatTab();
    }; });
    box.onclick = function (ev) {
      var jn = ev.target.closest('[data-join]'); if (jn) { joinFtables(jn.dataset.join === '1'); return; }
      var ra = ev.target.closest('[data-regall]');
      if (ra) { var lst = ovFeatures(ra.dataset.regall), allOn = lst.length && lst.every(function (f) { return f.inRegister; }); lst.forEach(function (f) { f.inRegister = !allOn; }); changed(); render(); renderFeatTab(); return; }
      var hd = ev.target.closest('.fbhead[data-ov]'); if (hd) { setActiveOv(hd.dataset.ov); return; }
      var rp = ev.target.closest('[data-regprint],[data-regcsv]');
      if (rp) {
        var rov = rp.dataset.regprint || rp.dataset.regcsv;
        var ft = P.elements.filter(function (e) { return e.type === 'ftable' && (e.ov === rov || !e.ov); })[0] || P.elements.filter(function (e) { return e.type === 'ftable'; })[0];
        if (!ft) return toast('沒有說明表');
        if (rp.dataset.regcsv) download((P.fields.caseName || '清冊') + '_' + (rov === 'split' ? '分割' : '現況') + '清冊.csv', Printer.registerCSV(P, ft), 'text/csv');
        else { checkpoint(); Printer.printRegister(P, ft) || toast('沒有勾選列入清冊的項目'); }
        return;
      }
      var rc = ev.target.closest('[data-recode]');
      if (rc) { ovFeatures(rc.dataset.recode).forEach(function (f, i) { f.code = M.codeAt(i, ovScheme(rc.dataset.recode)); }); changed(); render(); renderFeatTab(); return; }
      var ar = ev.target.closest('[data-addrow]');
      if (ar) { var ov2 = ar.dataset.addrow, nf = { id: M.uid(), ov: ov2, code: M.nextCode(ovFeatures(ov2), ovScheme(ov2)), pts: [], landNo: P.fields.landNo || '', note: '', label: false, tableOnly: true }; P.features.push(nf); ensureSplitTables(); changed(); render(); renderFeatTab(); return; }
      var a = ev.target.closest('[data-act]');
      if (a) {
        if (a.dataset.act === 'toolFace') setTool('face');
        if (a.dataset.act === 'toolPoly') setTool('poly');
        if (a.dataset.act === 'toolMark') setTool('mark');
        if (a.dataset.act === 'distribute') distributeArea(parseFloat($('#regArea', box).value));
        return;
      }
      var b = ev.target.closest('[data-fop]');
      if (b) {
        var id = b.closest('tr').dataset.fid, f = featById(id), list = ovFeatures(f.ov || 'case'), j = list.indexOf(f), gi = P.features.indexOf(f);
        if (b.dataset.fop === 'del') P.features.splice(gi, 1);
        var nb = b.dataset.fop === 'up' ? list[j - 1] : b.dataset.fop === 'down' ? list[j + 1] : null;
        if (nb) { var gj = P.features.indexOf(nb); P.features[gi] = nb; P.features[gj] = f; }
        changed(); render(); renderFeatTab(); return;
      }
      var tr = ev.target.closest('tr[data-fid]');
      if (tr && ev.target.tagName !== 'INPUT') select({ kind: 'feature', id: tr.dataset.fid, mapId: (maps()[0] || {}).id });
    };
  }
  /* 目前編輯的圖層（現況 / 分割），工具列也有切換鈕 */
  function setActiveOv(k) {
    App.P.activeOv = k; changed(); updateOvBadge();
    if (App.tab === 'feat') renderFeatTab();
    toast('目前編輯：' + App.P.ovs[k].name);
  }
  function updateOvBadge() {
    var b = $('#ovBadge'); if (!b) return;
    var P = App.P;
    b.innerHTML = '<span class="lbl">編輯</span>' + Object.keys(P.ovs).map(function (k) { return '<button data-setov="' + k + '" class="' + (k === P.activeOv ? 'on' : '') + '">' + R.esc(P.ovs[k].name) + '</button>'; }).join('');
  }
  function renderLayerTab() {
    var box = $('#tab-layer'), P = App.P, S = P.styles, h = '';
    h += '<div class="btnrow">' + btn('import', '匯入 DXF…', 'primary') + '</div>';
    if (App.cad) {
      h += '<p class="small">圖資：' + R.esc(App.cad.name || '') + '</p>';
      var layers = {}, colors = {};
      App.cad.lines.forEach(function (l) {
        var k = 'line:' + l.layer; layers[k] = (layers[k] || 0) + 1;
        var ck = l.color == null ? '-' : l.color; colors[k] = colors[k] || {}; colors[k][ck] = (colors[k][ck] || 0) + 1;
      });
      App.cad.texts.forEach(function (t) { var k = 'text:' + t.layer; layers[k] = (layers[k] || 0) + 1; });
      h += '<table class="flist"><thead><tr><th>圖層</th><th>數量</th><th>用途</th></tr></thead><tbody>';
      Object.keys(layers).sort().forEach(function (k) {
        var kind = k.split(':')[0], name = k.slice(kind.length + 1), role = R.roleOf(P, name, kind);
        var opts = kind === 'line' ? [['parcel', '地籍線'], ['case', '現況'], ['split', '分割'], ['other', '其他線'], ['hide', '不顯示']] : [['parcelNo', '地號'], ['target', '本案地號(紅)'], ['otherText', '其他文字'], ['hide', '不顯示']];
        h += '<tr><td>' + R.esc(name) + '<small> ' + (kind === 'line' ? '線' : '字') + '</small></td><td class="num">' + layers[k] + '</td><td><select data-role="' + R.esc(k) + '">' +
          opts.map(function (o) { return '<option value="' + o[0] + '"' + (o[0] === role ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select></td></tr>';
        // 同一圖層有多種顏色：可依顏色分別指定（例如紅色＝現況、藍色＝分割）
        var cs = colors[k] && Object.keys(colors[k]);
        if (kind === 'line' && cs && cs.length > 1) cs.forEach(function (c) {
          if (c === '-') return;
          var ck = k + '|' + c, cr = P.layerRoles[ck] || role;
          h += '<tr class="sub"><td>└ <span class="sw" style="background:' + DXF.aciHex(+c) + '"></span>' + DXF.aciName(+c) + '</td><td class="num">' + colors[k][c] + '</td><td><select data-role="' + R.esc(ck) + '">' +
            opts.map(function (o) { return '<option value="' + o[0] + '"' + (o[0] === cr ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select></td></tr>';
        });
      });
      h += '</tbody></table>';
      h += '<p class="small">現況線和分割線在同一張 DXF 時：圖層不同就在上表指定；同圖層不同顏色就依顏色列指定；都一樣就用左側「歸屬」工具一條條點，或在線上按右鍵改。</p>';
      var MG = P.merge, MI = R.mergeInfo(P, App.cad), nInt = Object.keys(MI.internal).length;
      var mh = field('合併的地號（以頓號分隔）', '<input id="mgParcels" value="' + R.esc(MG.parcels || '') + '" placeholder="例：641、643、646">');
      mh += '<div class="grid2">' + field('原地號界線', '<select id="mgMode">' + [['x', '保留並打 X'], ['hide', '整條隱藏'], ['off', '不合併']].map(function (o) { return '<option value="' + o[0] + '"' + (MG.mode === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select>') +
        field('X 大小 (mm)', '<input id="mgX" type="number" step="0.5" value="' + (MG.xSize || 3) + '">') + '</div>';
      mh += '<div class="btnrow">' + btn('mgDetect', '依圖上的 X 記號自動判斷') + '</div>';
      mh += '<p class="small">' + (MG.mode === 'off' ? '目前不合併。' : '找到界線 ' + nInt + ' 段' + (MI.missing.length ? '；找不到地號：' + R.esc(MI.missing.join('、')) : '')) + '　合併界線不會當作點選成面的邊界。</p>';
      h += fold('merge', '假合併（多筆地號合併後展示）' + (nInt ? '<span class="tagc">' + nInt + ' 段</span>' : ''), mh, !!(MG.parcels || nInt));
    } else h += '<div class="empty"><div class="emptyico">⇪</div><b>先匯入圖資</b><p>按上面的「匯入 DXF…」，選內網套疊產出的整段地籍 DXF（例：486.dxf）；可以同時選案件 DXF（例：KC1117.dxf）一起套疊。</p><p class="small">舊系統的 .m02 請用上方「開啟」。</p></div>';
    if (App.cad) h += '<div class="sec">顯示／鎖定</div><table class="flist lockt"><thead><tr><th>圖層</th><th>顯示</th><th>鎖定</th></tr></thead><tbody>';
    if (App.cad) [['parcel', '地籍線'], ['case', '現況'], ['split', '分割'], ['other', '其他線']].forEach(function (r) {
      var vis = P.ovs[r[0]] ? '<input type="checkbox" data-ovvis="' + r[0] + '"' + (P.ovs[r[0]].visible !== false ? ' checked' : '') + '>' : '<span class="small">—</span>';
      h += '<tr><td>' + r[1] + '</td><td>' + vis + '</td><td><input type="checkbox" data-lock="' + r[0] + '"' + (isLocked(r[0]) ? ' checked' : '') + '></td></tr>';
    });
    if (App.cad) h += '</tbody></table><p class="small">鎖定的圖層不會被點選、斷線、改歸屬或右鍵修改（仍可鎖點到它的交點）。</p>';
    var sh = '', hKeep = h; h = '';
    h += '<div class="sec">線條樣式（依用途）</div><table class="flist"><thead><tr><th></th><th>顏色</th><th>線寬</th><th>線型</th></tr></thead><tbody>';
    [['parcelLine', '地籍線'], ['caseLine', '現況'], ['splitLine', '分割'], ['otherLine', '其他線']].forEach(function (r) {
      h += '<tr><td>' + r[1] + '</td><td>' + color(r[0] + '.color', S[r[0]].color) + '</td><td>' + inp(r[0] + '.width', S[r[0]].width, 'number', 'step="0.01"') + '</td><td>' + dashSel(r[0] + '.dash', S[r[0]].dash) + '</td></tr>';
    });
    h += '</tbody></table>';
    h += '<div class="btnrow"><span class="small">同時有現況與分割時，現況改用</span>' + color('caseLine.colorBoth', S.caseLine.colorBoth || '#0050ff') + '<span class="small">（' + (R.updateBoth(P, App.cad) ? '目前套用中' : '目前只有單一圖層，未套用') + '）</span></div>';
    h += '<div class="sec">文字樣式</div><div class="grid2">' +
      field('地號字高', inp('parcelText.size', S.parcelText.size, 'number', 'step="0.1"')) + field('地號顏色', color('parcelText.color', S.parcelText.color)) +
      field('本案地號字高', inp('targetText.size', S.targetText.size, 'number', 'step="0.1"')) + field('本案地號顏色', color('targetText.color', S.targetText.color)) +
      field('編號字高', inp('featureLabel.size', S.featureLabel.size, 'number', 'step="0.1"')) + field('編號顏色', color('featureLabel.color', S.featureLabel.color)) +
      field('註記字高', inp('anno.size', S.anno.size, 'number', 'step="0.1"')) + field('略圖字型', sel('mapFont', S.mapFont, [['sans', 'Arial'], ['kai', '標楷體']])) + '</div>';
    h += '<label class="inline">' + chk('autoAvoid', S.autoAvoid !== false) + ' 地號、編號自動避開線條（小幅移動；避不開就留原位，可再手動拖曳）</label>';
    h += '<label class="inline">' + chk('avoidCase', S.avoidCase !== false) + ' 非本案地號避開本案範圍（說明項目、本案地塊），避不開才壓在上面</label>';
    h += '<label class="inline">' + chk('hideTempNo', S.hideTempNo !== false) + ' 隱藏分割暫編地號（如 641(1)、635(2)）</label>';
    h += '<label class="inline">' + chk('snapEdges', P.settings.snapEdges) + ' 移動元件時自動對齊其他元件邊緣</label>';
    sh = h; h = hKeep + fold('styles', '線條、文字樣式與其他設定', sh);
    var hiddenN = Object.keys(P.segStyle).filter(function (k) { return P.segStyle[k] && P.segStyle[k].hidden; }).length;
    var hiddenT = Object.keys(P.textOver).filter(function (k) { return P.textOver[k] && P.textOver[k].hidden; }).length;
    if (hiddenN || hiddenT) h += '<div class="btnrow">' + (hiddenN ? btn('showSegs', '顯示被隱藏的線段（' + hiddenN + '）') : '') + (hiddenT ? btn('showTexts', '顯示被隱藏的文字（' + hiddenT + '）') : '') + '</div>';
    box.innerHTML = h;
    bind(box, function () { return S; }, null);
    $$('[data-k=snapEdges]', box).forEach(function (i) { i.onchange = function () { P.settings.snapEdges = i.checked; }; });
    $$('[data-role]', box).forEach(function (s) {
      s.addEventListener('change', function () { P.layerRoles[s.dataset.role] = s.value; render(); changed(); });
    });
    $$('[data-ovvis]', box).forEach(function (c) { c.onchange = function () { P.ovs[c.dataset.ovvis].visible = c.checked; changed(); render(); }; });
    $$('[data-lock]', box).forEach(function (c) { c.onchange = function () { setLock(c.dataset.lock, c.checked); }; });
    var mgP = $('#mgParcels', box), mgM = $('#mgMode', box), mgX = $('#mgX', box);
    if (mgP) {
      mgP.onchange = function () { P.merge.parcels = mgP.value; changed(); render(); renderLayerTab(); };
      mgM.onchange = function () { P.merge.mode = mgM.value; changed(); render(); renderLayerTab(); };
      mgX.oninput = function () { P.merge.xSize = parseFloat(mgX.value) || 3; changed(); render(); };
    }
    box.onclick = function (ev) {
      var a = ev.target.closest('[data-act]'); if (!a) return;
      if (a.dataset.act === 'mgDetect') {
        var det = R.detectMerge(P, App.cad);
        if (det.length < 2) toast('圖上找不到合併的 X 記號，請直接輸入地號');
        else { P.merge.parcels = det.join('、'); if (P.merge.mode === 'off') P.merge.mode = 'x'; changed(); render(); renderLayerTab(); toast('判斷為：' + det.join('、')); }
      }
      if (a.dataset.act === 'import') importDXF();
      if (a.dataset.act === 'showSegs') { Object.keys(P.segStyle).forEach(function (k) { if (P.segStyle[k]) delete P.segStyle[k].hidden; }); changed(); render(); renderLayerTab(); }
      if (a.dataset.act === 'showTexts') { Object.keys(P.textOver).forEach(function (k) { if (P.textOver[k]) delete P.textOver[k].hidden; }); changed(); render(); renderLayerTab(); }
    };
  }
  function renderOutTab() {
    var box = $('#tab-out'), P = App.P, o = P.output.k8, h = '';
    h += '<div class="sec">A3 成果圖（1:1）</div>';
    h += '<div class="btnrow">' + btn('printA3', '列印 A3 成果圖', 'primary big') + '</div>';
    var pk = overPaperKey(o);
    h += '<div class="sec">圖紙套印（框選部分 1:1）</div>';
    h += '<div class="seg2"><span>套印用的紙張</span><button data-paper="8k" class="' + (pk === '8k' ? 'on' : '') + '">8K</button><button data-paper="a3" class="' + (pk === 'a3' ? 'on' : '') + '">A3</button>' + (pk ? '' : '<span class="small" style="margin-left:8px">目前是自訂 ' + o.w + '×' + o.h + '</span>') + '</div>';
    h += '<div id="k8Status">' + (o.region ? k8Status() : '<p class="small">尚未框選範圍；直接按列印會自動框選「說明表＋略圖」。</p>') + '</div>';
    h += '<div class="btnrow">' + btn('print8k', pk === 'a3' ? '列印 A3 套印' : pk === '8k' ? '列印 8K 套印' : '列印套印', 'primary big') + '</div>';
    h += '<div class="btnrow"><span class="small">套印範圍</span>' + btn('regionAuto', '自動框選') + btn('region', '滑鼠框選 (R)') + '</div>';
    var onEl = overNoteEl();
    if (!onEl || onEl.hidden) h += '<div class="note">套印的「依據〈囑託法院及文號〉辦理。」那段字目前' + (onEl ? '被隱藏' : '已被刪除') + '，套印時不會印。<div class="btnrow">' + btn('overBack', '加回這段字') + '</div></div>';
    var ph = '<p class="small"><b>A3</b></p><div class="grid2">' + field('紙寬 (mm)', inp('sheet.w', P.sheet.w, 'number', 'min="10"')) + field('紙高 (mm)', inp('sheet.h', P.sheet.h, 'number', 'min="10"')) +
      field('印表位移 X (mm)', inp('sheet.dx', P.sheet.dx, 'number', 'step="0.1"')) + field('印表位移 Y (mm)', inp('sheet.dy', P.sheet.dy, 'number', 'step="0.1"')) + '</div>';
    ph += '<p class="small"><b>套印</b>（印到已經印好格線的圖紙上；紙張用上面的 8K／A3 按鈕切換，其他尺寸在這裡直接填）</p>' +
      '<div class="grid2">' + field('紙寬 (mm)', inp('output.k8.w', o.w, 'number', 'min="10"')) + field('紙高 (mm)', inp('output.k8.h', o.h, 'number', 'min="10"')) +
      field('左下平移 X (mm)', inp('output.k8.offX', o.offX, 'number', 'step="0.1"')) + field('左下平移 Y (mm)', inp('output.k8.offY', o.offY, 'number', 'step="0.1"')) +
      field('印表位移 X', inp('output.k8.dx', o.dx, 'number', 'step="0.1"')) + field('印表位移 Y', inp('output.k8.dy', o.dy, 'number', 'step="0.1"')) + '</div>';
    if (o.region) ph += '<p class="small"><b>套印範圍</b>（mm，可直接改數字）</p><div class="grid2">' + field('範圍 X', inp('output.k8.region.x', o.region.x, 'number', 'step="0.1"')) + field('範圍 Y', inp('output.k8.region.y', o.region.y, 'number', 'step="0.1"')) +
      field('範圍寬', inp('output.k8.region.w', o.region.w, 'number', 'step="0.1" min="1"')) + field('範圍高', inp('output.k8.region.h', o.region.h, 'number', 'step="0.1" min="1"')) + '</div>';
    ph += '<label class="inline">' + chk('output.k8.keepFrame', o.keepFrame) + ' 套印時也印外框和左側說明欄的框線（圖紙上已經印好格線時不要勾）</label>';
    ph += '<p class="small">「左下平移」是範圍的左下角離紙張左下角多遠，換一種圖紙要重新量。印表機若有固定偏移，用「印表位移」校正。</p>';
    h += fold('paper', '紙張、平移與位移設定', ph);
    h += '<div class="note"><b>列印視窗請這樣設定</b><br>紙張＝A3（8K 套印選紙夾的 8K 自訂紙張）、邊界＝<b>無</b>、縮放＝<b>預設 100%</b>，勾選「背景圖形」。<br>送審核定後：到「案件資料」填核定日期，再印一次 A3' + (P.fields.copies ? '（本案 <b>' + R.esc(P.fields.copies) + '</b> 份）' : '') + '。</div>';
    h += fold('tpl', '版面範本', '<p class="small">把目前的版面存成範本，開新案件時選用；匯出成檔案可以帶到別台電腦。</p><div class="btnrow">' + btn('saveTpl', '目前版面存成範本') + btn('exportTpl', '匯出範本檔') + btn('importTpl', '匯入範本檔') + '</div>');
    box.innerHTML = h;
    bind(box, P, function () { render(); updateOverBtn(); var ks = $('#k8Status', box); if (ks && o.region) ks.innerHTML = k8Status(); });
    box.onclick = function (ev) {
      var pb = ev.target.closest('[data-paper]'); if (pb) { setOverPaper(pb.dataset.paper); return; }
      var a = ev.target.closest('[data-act]'); if (!a) return;
      var act = a.dataset.act;
      if (act === 'printA3') { checkpoint(); Printer.printA3(P, App.cad); }
      if (act === 'print8k') { doPrint8K(); renderOutTab(); }
      if (act === 'region') setTool('region');
      if (act === 'overBack') addOverNote();
      if (act === 'regionAuto') { if (autoRegion()) { renderOutTab(); render(); changed(); toast('已自動框選 8K 套印範圍'); } else toast('找不到說明表或略圖'); }
      if (act === 'saveTpl') saveTemplate();
      if (act === 'exportTpl') download('略圖範本.ctt', JSON.stringify(templateData()), 'application/json');
      if (act === 'importTpl') pickFiles('.ctt,.json').then(function (fs) {
        if (!fs.length) return;
        readFile(fs[0], true).then(function (t) {
          try { var d = JSON.parse(t); storeTemplate(d.name || fs[0].name.replace(/\.\w+$/, ''), d); toast('已匯入範本，可於「新案件」選用'); } catch (e) { alert('範本檔格式錯誤'); }
        });
      });
    };
  }

  /* ---------- 方案 ---------- */
  function renderPlanSel() {
    var ps = $('#planSel'); if (!ps) return;
    ps.innerHTML = App.P.plans.map(function (pl, i) { return '<option value="' + i + '"' + (i === App.P.planIdx ? ' selected' : '') + '>' + R.esc(pl.name) + '</option>'; }).join('');
  }
  function stashPlan() {
    var P = App.P, d = {};
    M.PLAN_KEYS.forEach(function (k) { d[k] = P[k]; });
    P.plans[P.planIdx].data = d; App.planCads[P.planIdx] = App.cad;
  }
  function switchPlan(j) {
    var P = App.P; if (j === P.planIdx || !P.plans[j]) return;
    checkpoint(); stashPlan();
    var d = P.plans[j].data;
    M.PLAN_KEYS.forEach(function (k) { if (d && d[k] !== undefined) P[k] = d[k]; });
    P.plans[j].data = null; P.planIdx = j; App.cad = App.planCads[j] || null;
    App.sel = null; App.draw = null; changed(); refreshAll();
    toast('切換到「' + P.plans[j].name + '」');
  }
  function addPlan() {
    var P = App.P, name = prompt('新方案名稱（會複製目前方案的圖資、說明項目與版面）', '方案' + (P.plans.length + 1));
    if (!name) return;
    checkpoint(); stashPlan();
    var copy = clone(P.plans[P.planIdx].data);
    P.plans[P.planIdx].data = null;
    P.plans.push({ name: name, data: copy }); App.planCads.push(App.cad);
    switchPlan(P.plans.length - 1);
  }
  function renamePlan() {
    var pl = App.P.plans[App.P.planIdx], name = prompt('方案名稱', pl.name);
    if (name) { pl.name = name; renderPlanSel(); changed(); }
  }
  function deletePlan() {
    var P = App.P;
    if (P.plans.length <= 1) return toast('至少要保留一個方案');
    if (!confirm('刪除方案「' + P.plans[P.planIdx].name + '」？')) return;
    var i = P.planIdx, j = i === 0 ? 1 : i - 1;
    switchPlan(j);
    P.plans.splice(i, 1); App.planCads.splice(i, 1);
    if (P.planIdx > i) P.planIdx--;
    resetHistory();
    renderPlanSel(); autosave();
  }

  /* 套印用的紙張：8K 或 A3。每種紙各自記住自己的左下平移與印表位移，切回來不用重量 */
  var OVER_PAPERS = { '8k': { name: '8K', w: 388, h: 267 }, a3: { name: 'A3', w: 420, h: 297 } };
  function overPaperKey(o) { o = o || App.P.output.k8; return (+o.w === 388 && +o.h === 267) ? '8k' : (+o.w === 420 && +o.h === 297) ? 'a3' : ''; }
  function setOverPaper(key) {
    var pp = OVER_PAPERS[key]; if (!pp) return;
    var apply = function (o) {
      if (!o) return;
      var old = overPaperKey(o) || 'custom'; if (old === key) return;
      o.papers = o.papers || {};
      o.papers[old] = { w: o.w, h: o.h, offX: o.offX, offY: o.offY, dx: o.dx, dy: o.dy };
      var m = o.papers[key] || {};
      o.w = pp.w; o.h = pp.h;
      ['offX', 'offY', 'dx', 'dy'].forEach(function (k) { if (m[k] != null) o[k] = m[k]; });
    };
    apply(App.P.output.k8);
    App.P.plans.forEach(function (pl) { if (pl.data && pl.data.output) apply(pl.data.output.k8); });   // 所有方案一起換
    changed(); updateOverBtn(); if (App.tab === 'out') renderOutTab();
    var o2 = App.P.output.k8;
    toast('套印紙張改為 ' + pp.name + '（寬 ' + pp.w + ' × 高 ' + pp.h + ' mm）；左下平移目前是 X' + o2.offX + '、Y' + o2.offY + '，請依這種圖紙確認', 6000);
  }
  function updateOverBtn() {
    var b = $('#btnOver'); if (!b) return;
    var k = overPaperKey(); b.textContent = (k ? OVER_PAPERS[k].name + ' ' : '') + '套印';
  }
  /* 8K 列印：範圍比直式紙張寬、橫式放得下時自動改橫式；怎麼放都放不下就先提醒，不會默默裁掉 */
  function doPrint8K() {
    var P = App.P;
    if (!P.output.k8.region) autoRegion();
    checkpoint();
    if (!P.output.k8.region) { toast('請先框選 8K 套印範圍'); switchTab('out'); return; }
    var pg = Printer.k8Page(P);
    if (!pg.fits && !confirm('8K 套印範圍比紙張大，超出的部分會印不出來：\n' +
      (pg.overW > 0 ? '・寬度超出 ' + round(pg.overW, 1) + ' mm\n' : '') + (pg.overH > 0 ? '・高度超出 ' + round(pg.overH, 1) + ' mm\n' : '') +
      '（紙張 ' + pg.w + '×' + pg.h + ' mm，已含左下平移）\n\n按「確定」＝照樣列印\n按「取消」＝回「輸出」頁調整範圍或紙張大小')) { switchTab('out'); return; }
    layoutOverNote();
    var on = overNoteEl(), rg = P.output.k8.region;
    if (on && !on.hidden && R.fieldsOf(P).courtDocBare && (on.x < rg.x - 0.5 || on.y < rg.y - 0.5 || on.x + on.w > rg.x + rg.w + 0.5 || on.y + on.h > rg.y + rg.h + 0.5) &&
      !confirm('「依據…辦理。」那段字有一部分在套印範圍外面，會印不完整。\n\n按「確定」＝照樣列印\n按「取消」＝回去按「自動框選」，或把那段字拖進範圍內')) { switchTab('out'); return; }
    if (pg.swapped) toast('套印範圍比直式紙張寬，已自動改用橫式 ' + pg.w + '×' + pg.h + ' mm 列印（紙張請橫放）', 6000);
    Printer.print8K(P, App.cad);
  }
  function k8Status() {
    var P = App.P, o = P.output.k8; if (!o.region) return '';
    var pg = Printer.k8Page(P);
    if (!pg.fits) return '<p class="small warn">⚠ 範圍比紙張大：' + (pg.overW > 0 ? '寬度超出 ' + round(pg.overW, 1) + ' mm　' : '') + (pg.overH > 0 ? '高度超出 ' + round(pg.overH, 1) + ' mm' : '') + '。超出的部分印不出來，請縮小範圍或修改紙張大小。</p>';
    return '<p class="small">' + (pg.swapped ? '範圍比直式紙張寬，列印時會自動改用<b>橫式 ' + pg.w + '×' + pg.h + ' mm</b>（紙張請橫放）。' : '紙張寬 ' + pg.w + ' × 高 ' + pg.h + ' mm，範圍放得下。') + '</p>';
  }
  /* 8K 套印範圍：左側說明欄右緣 → 外框右緣；外框頂端 → 略圖、說明表、指北針的最底部（不含主任、日期） */
  function autoRegion() {
    var P = App.P, B = function (e) { return R.bounds(e, P); };
    layoutOverNote();
    var hasDoc = !!R.fieldsOf(P).courtDocBare;
    var parts = P.elements.filter(function (e) { return !e.hidden && (e.type === 'map' || e.type === 'ftable' || e.type === 'north' || (e.overOnly && hasDoc)); });
    if (!parts.length) return false;
    var frame = P.elements.filter(function (e) { return e.type === 'rect' && !e.hidden; }).sort(function (a, b) { return b.w * b.h - a.w * a.h; })[0];
    var left = P.elements.filter(function (e) { return e.type === 'table' && !e.hidden; })[0];
    var pb = parts.map(B), minX = Math.min.apply(null, pb.map(function (b) { return b.x; })), minY = Math.min.apply(null, pb.map(function (b) { return b.y; }));
    var maxX = Math.max.apply(null, pb.map(function (b) { return b.x + b.w; })), maxY = Math.max.apply(null, pb.map(function (b) { return b.y + b.h; }));
    var x0 = left ? B(left).x + B(left).w : (frame ? frame.x : minX - 2);
    if (x0 > minX) x0 = minX - 2;
    var x1 = frame ? Math.max(frame.x + frame.w, maxX) : maxX + 2;
    var y0 = frame ? Math.min(frame.y, minY) : minY - 2;
    var y1 = maxY + 2.5;
    P.output.k8.region = { x: round(x0, 2), y: round(y0, 2), w: round(x1 - x0, 2), h: round(y1 - y0, 2) };
    return true;
  }

  /* ---------- 範本 ---------- */
  function templateData(name) {
    var P = App.P;
    var keep = {};
    ['office', 'title', 'county', 'town', 'remark'].forEach(function (k) { keep[k] = P.fields[k]; });
    return { app: 'CourtTask-template', name: name || '我的範本', elements: P.elements, styles: P.styles, sheet: P.sheet, output: { k8: Object.assign({}, P.output.k8, { region: P.output.k8.region }) }, settings: P.settings, fields: keep };
  }
  function getTemplates() { try { return JSON.parse(lsGet('courttask.templates') || '{}'); } catch (e) { return {}; } }
  function storeTemplate(name, d) { var t = getTemplates(); d.name = name; t[name] = d; lsSet('courttask.templates', JSON.stringify(t)); }
  function saveTemplate() {
    var name = prompt('範本名稱（例：法院囑託現況圖、分割略圖）', '我的範本'); if (!name) return;
    storeTemplate(name, templateData(name)); toast('已儲存範本「' + name + '」');
  }
  function newCase() {
    var t = getTemplates(), names = Object.keys(t);
    var dlg = $('#dlgNew'), list = $('#tplList');
    list.innerHTML = '<label class="tpl"><input type="radio" name="tpl" value="__builtin" checked> 內建：法院囑託土地複丈成果圖（A3）</label>' +
      '<label class="tpl"><input type="radio" name="tpl" value="__current"> 沿用目前版面（清空案件資料與圖資）</label>' +
      names.map(function (n) { return '<label class="tpl"><input type="radio" name="tpl" value="' + R.esc(n) + '"> ' + R.esc(n) + ' <button type="button" data-deltpl="' + R.esc(n) + '">刪除</button></label>'; }).join('');
    list.onclick = function (ev) {
      var b = ev.target.closest('[data-deltpl]'); if (!b) return;
      ev.preventDefault();
      if (confirm('刪除範本「' + b.dataset.deltpl + '」？')) { delete t[b.dataset.deltpl]; lsSet('courttask.templates', JSON.stringify(t)); newCase(); }
    };
    dlg.showModal();
    $('#btnNewOk').onclick = function () {
      var v = ($('input[name=tpl]:checked', list) || {}).value;
      var tpl = v === '__builtin' ? null : v === '__current' ? templateData() : t[v];
      checkpoint();
      App.P = upgrade(M.newProject(tpl)); applyPrefs(App.P); App.cad = null; App.planCads = [null]; fileHandle = null;
      resetHistory(); App.sel = null; App.selCell = null; setDirty(false);
      dlg.close(); refreshAll(); fitView(); switchTab('layer'); autosave();
    };
  }

  /* ---------- 新增元件 ---------- */
  function addElement(type) {
    var P = App.P, cx = App.view.ox + stage.clientWidth / App.view.z / 2, cy = App.view.oy + stage.clientHeight / App.view.z / 2, el;
    var base = { id: M.uid(), x: round(cx - 20, 1), y: round(cy - 10, 1) };
    if (type === 'map') {
      el = Object.assign(base, { type: 'map', name: '略圖框' + (maps().length + 1), w: 100, h: 100, scale: 500, cx: null, cy: null, border: true, lw: 0.18, scaleLabel: maps().length > 0 });
      var first = maps()[0];
      if (first && first.cx != null) { el.cx = first.cx; el.cy = first.cy; el.scale = first.scale; } else centerMap(el, 'auto');
    } else if (type === 'text') el = Object.assign(base, { type: 'text', name: '文字', w: 50, h: 8, text: '文字', fs: 4.15, align: 'left', valign: 'middle', font: 'kai' });
    else if (type === 'table') el = Object.assign(base, { type: 'table', name: '表格', cols: [15, 30], rows: [8, 8, 8], cells: [], lw: 0.24 });
    else if (type === 'ftable') { el = Object.assign(M.defaultElements().filter(function (e) { return e.type === 'ftable'; })[0], base); }
    else if (type === 'north') el = Object.assign(base, { type: 'north', name: '指北', w: 9.5, h: 30 });
    else if (type === 'rect') el = Object.assign(base, { type: 'rect', name: '矩形框', w: 40, h: 25, lw: 0.24 });
    else if (type === 'line') el = Object.assign(base, { type: 'line', name: '線', w: 40, h: 0, lw: 0.24 });
    P.elements.push(el); select({ kind: 'el', id: el.id }); changed(); renderLayerList();
  }

  /* ---------- 元件清單 ---------- */
  function renderLayerList() {
    var box = $('#elList'); if (!box) return;
    var TYPE = { text: '字', rect: '框', line: '線', table: '表', ftable: '表', north: '北', map: '圖' };
    box.innerHTML = App.P.elements.slice().reverse().map(function (e) {
      var on = App.sel && App.sel.kind === 'el' && App.sel.id === e.id ? ' on' : '';
      return '<div class="eli' + on + '" data-eid="' + e.id + '"><span class="ty">' + TYPE[e.type] + '</span>' + R.esc(e.name || e.type) +
        '<span class="eops"><button data-eop="vis" title="顯示/隱藏">' + (e.hidden ? '◌' : '●') + '</button><button data-eop="lock" title="鎖定">' + (e.locked ? '🔒' : '🔓') + '</button></span></div>';
    }).join('');
  }

  /* ---------- 工具 ---------- */
  function setTool(t) {
    if (App.draw && t !== App.tool) App.draw = null;
    if (t !== 'measure') App.measure = null;
    App.tool = t; App.snapPt = null;
    $$('[data-tool]').forEach(function (b) { b.classList.toggle('on', b.dataset.tool === t); });
    stage.dataset.tool = t;
    var tips = {
      select: '選取：單擊選取、拖曳移動；略圖框內拖曳＝移圖（拖框線＝移動框）；雙擊表格進入表格編輯', pan: '移動圖面：在略圖框內拖曳以改變裁切位置',
      mark: '標號：在略圖內點一下就放一個編號（不需要面、不算面積），用於聯外道路、物品位置等',
      face: '點選成面：在略圖內點選封閉區域，自動建立說明項目並計算面積', poly: '多邊形：逐點點選（自動鎖點），雙擊或 Enter 完成，Esc 取消，Backspace 退一點',
      line: '畫現況線：逐點點選，雙擊或 Enter 完成（畫好後可在右側改線型、顏色）',
      sline: '畫分割線：逐點點選（自動鎖點），雙擊或 Enter 完成；畫好後可用「點選成面」切出分割範圍', break: '斷線：在線段上點一下，把它切成兩段，之後可分別設定線型（例如一段實線、一段虛線）', text: '文字：在略圖內點選＝圖面註記；在略圖外＝版面文字',
      region: '框選 8K 套印範圍：在版面上拖曳一個矩形',
      measure: '量距離：在略圖內點兩點（自動鎖點）顯示實地距離；量完按 Enter 把距離標註到圖上，Esc 結束',
      assign: '改歸屬：先在畫面上方選「改成」哪一層，再點線段（Shift＝整串、拖曳＝框選）',
      lsel: '框選線段：在略圖內拖曳矩形，選取完全在框內的現況/分割線（不含地籍線），再到右側改歸屬或線型'
    };
    $('#toolTip').textContent = tips[t] || ''; $('#toolTip').title = tips[t] || '';
    renderAssignBar();
    render();
  }
  function refreshPanels() { renderProps(); renderLayerList(); if (App.tab) switchTab(App.tab); }
  function updateSteps() {
    var P = App.P, done = {
      layer: !!App.cad,
      feat: P.features.length > 0,
      case: !!(P.fields.landNo && (P.fields.courtDoc || P.fields.matter)),
      out: false
    };
    $$('.tabs [data-tab]').forEach(function (b) { b.classList.toggle('done', !!done[b.dataset.tab]); });
  }
  function refreshAll() { updatePlanTags(); updateOverBtn(); refreshPanels(); renderPlanSel(); updateOvBadge(); updateSteps(); updateLockBar(); render(); }

  /* ================= 鍵盤 ================= */
  function onKey(ev) {
    var tag = (ev.target.tagName || '').toLowerCase(), typing = tag === 'input' || tag === 'textarea' || tag === 'select';
    var ctrl = ev.ctrlKey || ev.metaKey;
    if (ctrl && ev.key.toLowerCase() === 's') { ev.preventDefault(); saveProject(ev.shiftKey); return; }
    if (ctrl && ev.key.toLowerCase() === 'o') { ev.preventDefault(); openProject(); return; }
    if (ctrl && ev.key.toLowerCase() === 'p') { ev.preventDefault(); checkpoint(); Printer.printA3(App.P, App.cad); return; }
    if (typing) return;
    if (ctrl && ev.key.toLowerCase() === 'z') { ev.preventDefault(); if (ev.shiftKey) redo(); else undo(); return; }
    if (ctrl && ev.key.toLowerCase() === 'y') { ev.preventDefault(); redo(); return; }
    if (ctrl && ev.key.toLowerCase() === 'd') { ev.preventDefault(); if (App.sel && App.sel.kind === 'el') duplicateEl(App.sel.id); return; }
    if (ev.key === ' ') { App.space = true; stage.classList.add('grab'); ev.preventDefault(); return; }
    if (ev.key === 'Escape' && $('#ctx') && !$('#ctx').hidden) { closeCtx(); return; }
    if (ev.key === 'Escape' && App.tableEdit) { setTableEdit(null); return; }
    if (ev.key === 'Escape') { if (App.draw) { App.draw = null; render(); } else if (App.tool !== 'select') setTool('select'); else select(null); return; }
    if (ev.key === 'Enter' && App.draw) { finishDraw(); return; }
    if (ev.key === 'Enter' && App.tool === 'measure' && App.measure && App.measure.b) { measureToAnno(); return; }
    if (ev.key === 'Escape' && App.measure) { App.measure = null; render(); return; }
    if (ctrl && ev.key.toLowerCase() === 'c' && App.sel && App.sel.kind === 'el' && !String(window.getSelection && window.getSelection()).length) {
      var ce = elById(App.sel.id); if (ce) { App.clip = clone(ce); toast('已複製「' + (ce.name || '元件') + '」，按 Ctrl+V 貼上', 1500); } return;
    }
    if (ctrl && ev.key.toLowerCase() === 'v' && App.clip) {
      ev.preventDefault();
      var pe = clone(App.clip); pe.id = M.uid(); pe.x = round((pe.x || 0) + 5, 2); pe.y = round((pe.y || 0) + 5, 2); delete pe.stackBelow; delete pe.matchWidth;
      App.clip.x = pe.x; App.clip.y = pe.y;   // 連續貼上時逐次錯開
      App.P.elements.push(pe); select({ kind: 'el', id: pe.id }); changed(); renderLayerList(); return;
    }
    if (ev.key === 'Backspace' && App.draw) { App.draw.pts.pop(); if (!App.draw.pts.length) App.draw = null; render(); ev.preventDefault(); return; }
    if (ev.key === 'Delete' || ev.key === 'Backspace') { deleteSel(); ev.preventDefault(); return; }
    var map = { v: 'select', h: 'pan', f: 'face', m: 'mark', p: 'poly', l: 'line', s: 'sline', b: 'break', t: 'text', r: 'region', q: 'lsel', a: 'assign', d: 'measure' };
    // 選取線段時：1＝現況、2＝分割
    if (App.sel && App.sel.kind === 'seg' && (ev.key === '1' || ev.key === '2')) {
      var rr = ev.key === '1' ? 'case' : 'split';
      App.sel.idx.forEach(function (k) { (App.P.segStyle[k] = App.P.segStyle[k] || {}).role = rr; });
      changed(); render(); renderProps(); toast('已設為' + App.P.ovs[rr].name); return;
    }
    if (!ctrl && map[ev.key.toLowerCase()]) { setTool(map[ev.key.toLowerCase()]); return; }
    if (ev.key === '0' && !ctrl) { fitView(); return; }
    if (ev.key.indexOf('Arrow') === 0 && App.sel) {
      var st = ev.shiftKey ? 1 : 0.1, dx = ev.key === 'ArrowLeft' ? -st : ev.key === 'ArrowRight' ? st : 0, dy = ev.key === 'ArrowUp' ? -st : ev.key === 'ArrowDown' ? st : 0;
      ev.preventDefault();
      if (App.sel.kind === 'el') { var el = elById(App.sel.id); if (el && !el.locked) { el.x = round(el.x + dx, 2); el.y = round(el.y + dy, 2); } updateGeomFields(); }
      else if (App.sel.mapId) {
        var m = elById(App.sel.mapId), k = 1000 / m.scale, wdx = dx / k, wdy = -dy / k;
        if (App.sel.kind === 'flabel' || App.sel.kind === 'feature') { var f = featById(App.sel.id), lp = f && (f.labelAt || R.featAnchor(f)); if (lp) { if (f.pt && !f.labelAt) f.pt = [f.pt[0] + wdx, f.pt[1] + wdy]; else f.labelAt = [lp[0] + wdx, lp[1] + wdy]; } }
        else if (App.sel.kind === 'anno') { var a = App.P.annos.filter(function (x) { return x.id === App.sel.id; })[0]; a.x += wdx; a.y += wdy; }
        else if (App.sel.kind === 'ptext') { var t = App.cad.texts[App.sel.idx], ov = App.P.textOver[App.sel.idx] = App.P.textOver[App.sel.idx] || {}; ov.x = (ov.x != null ? ov.x : t.x) + wdx; ov.y = (ov.y != null ? ov.y : t.y) + wdy; }
      }
      render(); changed();
    }
  }

  /* ================= 啟動 ================= */
  function init() {
    svg = $('#svg'); stage = $('#stage');
    svg.addEventListener('pointerdown', onDown);
    svg.addEventListener('pointermove', onMove);
    svg.addEventListener('pointerup', onUp);
    svg.addEventListener('pointercancel', onUp);
    svg.addEventListener('wheel', function (ev) { closeCtx(); onWheel(ev); }, { passive: false });
    svg.addEventListener('contextmenu', function (ev) { ev.preventDefault(); if (drag) return; if (App.draw) { finishDraw(); return; } openCtx(ev); });
    document.addEventListener('pointerdown', function (ev) { if (!ev.target.closest('#ctx')) closeCtx(); }, true);
    $('#lockBar').addEventListener('click', function (ev) { var b = ev.target.closest('[data-lockq]'); if (b) setLock(b.dataset.lockq, !isLocked(b.dataset.lockq)); });
    $('#assignBar').addEventListener('click', function (ev) { var b = ev.target.closest('[data-assign]'); if (b) { App.assignTo = b.dataset.assign; renderAssignBar(); } });
    // 雙擊改由 onDown 自行判斷（見上方 isDbl）
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', function (ev) { if (ev.key === ' ') { App.space = false; stage.classList.remove('grab'); } });
    window.addEventListener('resize', render);
    window.addEventListener('beforeprint', checkpoint);
    window.addEventListener('afterprint', function () { $('#printArea').innerHTML = ''; });

    $$('[data-tool]').forEach(function (b) { b.addEventListener('click', function () { setTool(b.dataset.tool); }); });
    $$('.tabs button').forEach(function (b) { b.addEventListener('click', function () { switchTab(b.dataset.tab); }); });
    // 下拉選單：點按鈕開關，點其他地方關閉
    document.addEventListener('click', function (ev) {
      var btnDD = ev.target.closest('.ddbtn'), openDD = btnDD && btnDD.parentNode;
      $$('.dd.open').forEach(function (d) { if (d !== openDD) d.classList.remove('open'); });
      if (openDD) { openDD.classList.toggle('open'); return; }
      if (ev.target.closest('.ddmenu [data-cmd]')) $$('.dd.open').forEach(function (d) { d.classList.remove('open'); });
    });
    // 收合區塊的開合狀態（toggle 不會冒泡，用捕獲階段收）
    document.addEventListener('toggle', function (ev) { var d = ev.target; if (d && d.dataset && d.dataset.fold) App.folds[d.dataset.fold] = d.open; }, true);
    document.addEventListener('click', function (ev) {
      var b = ev.target.closest('[data-cmd]'); if (!b || b.closest('dialog') || b.closest('#props') || b.closest('.tabpane')) return;
      var c = b.dataset.cmd;
      if (c === 'new') newCase(); else if (c === 'open') openProject(); else if (c === 'save') saveProject(false); else if (c === 'saveas') saveProject(true);
      else if (c === 'import') importDXF(); else if (c === 'exportPlain') exportPlain(); else if (c === 'undo') undo(); else if (c === 'redo') redo();
      else if (c === 'fit') fitView(); else if (c === 'zin' || c === 'zout') {   // 以畫面中心為基準縮放
        var zr = stage.getBoundingClientRect(), zx = App.view.ox + zr.width / App.view.z / 2, zy = App.view.oy + zr.height / App.view.z / 2;
        App.view.z = Math.max(0.3, Math.min(60, App.view.z * (c === 'zin' ? 1.25 : 0.8)));
        App.view.ox = zx - zr.width / App.view.z / 2; App.view.oy = zy - zr.height / App.view.z / 2; render();
      }
      else if (c === 'z100') { var r = stage.getBoundingClientRect(), cx = App.view.ox + r.width / App.view.z / 2, cy = App.view.oy + r.height / App.view.z / 2; App.view.z = 96 / 25.4; App.view.ox = cx - r.width / App.view.z / 2; App.view.oy = cy - r.height / App.view.z / 2; render(); }
      else if (c === 'printA3') { checkpoint(); Printer.printA3(App.P, App.cad); }
      else if (c === 'print8k') doPrint8K();
      else if (c === 'add-overnote') addOverNote();
      else if (c.indexOf('add-') === 0) addElement(c.slice(4));
      else if (c === 'help') $('#dlgHelp').showModal();
      else if (c === 'planAdd') addPlan(); else if (c === 'planRen') renamePlan(); else if (c === 'planDel') deletePlan();
    });
    $('#planSel').addEventListener('change', function () { switchPlan(+this.value); });
    $('#ovBadge').addEventListener('click', function (ev) { var b = ev.target.closest('[data-setov]'); if (b) setActiveOv(b.dataset.setov); });
    $('#elList').addEventListener('click', function (ev) {
      var it = ev.target.closest('[data-eid]'); if (!it) return;
      var el = elById(it.dataset.eid), op = ev.target.closest('[data-eop]');
      if (op) { if (op.dataset.eop === 'vis') el.hidden = !el.hidden; else el.locked = !el.locked; changed(); render(); renderLayerList(); if (App.sel && App.sel.id === el.id) renderProps(); return; }
      select({ kind: 'el', id: el.id }); renderLayerList();
    });

    applyPrefs(App.P);
    resetHistory(); setDirty(false);
    Printer.titleFn = defaultName; Printer.titleRestore = updateTitle;   // 另存 PDF 的預設檔名＝專案名稱
    window.addEventListener('beforeunload', function (ev) { if (App.dirty) { ev.preventDefault(); ev.returnValue = ''; } });
    setTool('select');
    switchTab('layer');
    renderLayerList(); renderProps(); renderPlanSel(); updateOvBadge(); updateLockBar();
    fitView();
    // 還原自動暫存
    function restore(saved) {
      if (!saved) return;
      try { loadData(JSON.parse(saved)); toast('已還原上次的工作（自動暫存）'); } catch (e) { /* 忽略 */ }
    }
    IDB.get('autosave').then(function (v) { restore(v || lsGet('courttask.autosave')); }, function () { restore(lsGet('courttask.autosave')); });
  }

  App.api = { checkpoint: function () { checkpoint(); }, loadData: loadData, fileData: fileData, selectFn: select, setTool: setTool, render: renderNow, fitView: fitView, importParsed: function (name, data) {
    App.cad = { name: name, lines: data.lines, texts: data.texts }; maps().forEach(function (m) { centerMap(m, 'auto'); }); refreshAll(); changed();
  }, addFaceAt: addFaceAt, centerMap: centerMap };
  document.addEventListener('DOMContentLoaded', init);
})();
