// ── 우리집 약장 ──
// 약 상자의 바코드를 찍어 등록하고 수량·사용기한·보관 장소를 관리한다.
// 저장: 기본은 이 기기(localStorage). 가족과 함께 쓰기를 켜면 Supabase에 저장한다.
// 안드로이드 앱(Capacitor)으로 열면 휴대폰 바코드 스캐너와 사용기한 알림을 쓴다.
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const n = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, '');
  const CFG = window.YAK_CONFIG || {};
  const CLOUD_ON = !!(CFG.supabaseUrl && CFG.supabaseKey);
  const CAP = window.Capacitor;
  const NATIVE = !!(CAP && CAP.isNativePlatform && CAP.isNativePlatform());
  const PLUG = (name) => (NATIVE && CAP.Plugins && CAP.Plugins[name]) || null;
  const KIND_NAME = { drug: '의약품', qd: '의약외품', hf: '건강기능식품', rx: '조제약', etc: '직접 입력' };
  const UNITS = ['정', '캡슐', '포', '병', 'mL', 'g', '개', '통', '매', '장', '앰플', '회분'];
  const PLACES = ['거실 약상자', '주방', '침실', '욕실', '냉장고', '가방', '차량'];
  const OPEN_DAYS = [[0, '정하지 않음'], [7, '1주'], [14, '2주'], [30, '1개월'], [60, '2개월'], [90, '3개월'], [180, '6개월'], [365, '1년']];
  const SOON = 30; // 이 날 수 안에 기한이 끝나면 '임박'

  // ─ 날짜 ─
  const pad = (x) => String(x).padStart(2, '0');
  const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const today = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; };
  const toDate = (s) => { if (!s) return null; const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
  const lastDay = (y, m) => new Date(y, m, 0).getDate();
  const dot = (s) => s ? s.replace(/-/g, '.') : '';
  // "2027.03", "27.3.15", "20270315", "270331", "2027-03" 등을 받아 YYYY-MM-DD로 바꾼다. 일이 없으면 그 달 말일.
  function parseExpiry(raw) {
    const s = String(raw || '').trim(); if (!s) return '';
    let y, m, d;
    const parts = s.split(/[^0-9]+/).filter(Boolean);
    if (parts.length >= 2) { [y, m, d] = parts.map(Number); }
    else if (/^\d{8}$/.test(s)) { y = +s.slice(0, 4); m = +s.slice(4, 6); d = +s.slice(6); }
    else if (/^\d{6}$/.test(s)) {
      if (/^20\d{4}$/.test(s) && +s.slice(4) >= 1 && +s.slice(4) <= 12) { y = +s.slice(0, 4); m = +s.slice(4); }
      else { y = +s.slice(0, 2); m = +s.slice(2, 4); d = +s.slice(4); }
    } else if (/^\d{4}$/.test(s)) { y = +s.slice(0, 2); m = +s.slice(2); }
    else return null;
    if (y < 100) y += 2000;
    if (!(y >= 2000 && y <= 2099 && m >= 1 && m <= 12)) return null;
    if (!d) d = lastDay(y, m);
    if (d < 1 || d > lastDay(y, m)) return null;
    return `${y}-${pad(m)}-${pad(d)}`;
  }
  // 실제 기한: 사용기한과 (개봉일 + 개봉 후 사용 기간) 가운데 빠른 날
  function dueOf(it) {
    let due = it.expiry || '';
    if (it.opened && it.open_days) {
      const o = toDate(it.opened); o.setDate(o.getDate() + Number(it.open_days));
      const od = ymd(o); if (!due || od < due) due = od;
    }
    return due;
  }
  const daysLeft = (due) => due ? Math.round((toDate(due) - today()) / 86400000) : null;
  const stateOf = (it) => { const d = daysLeft(dueOf(it)); return d == null ? 'nodate' : d < 0 ? 'expired' : d <= SOON ? 'soon' : 'ok'; };
  const dueText = (d) => d == null ? '기한 미입력' : d < 0 ? `기한 지남 ${-d}일` : d === 0 ? '오늘까지' : `D-${d}`;

  // ─ 바코드 ─
  const ean13ok = (c) => { if (!/^\d{13}$/.test(c)) return false; let s = 0; for (let i = 0; i < 12; i++) s += +c[i] * (i % 2 ? 3 : 1); return (10 - (s % 10)) % 10 === +c[12]; };
  // GS1(데이터매트릭스·GS1-128): (01)상품코드 (17)사용기한 (10)제조번호 (21)일련번호
  function parseGS1(raw) {
    let s = String(raw || '').replace(/^\][A-Za-z]\d/, '').replace(/^\x1d/, '');
    const out = {};
    if (/\(\d{2}\)/.test(s)) { // 사람이 읽는 형식 (01)0880...(17)270331
      for (const m of s.matchAll(/\((\d{2})\)([^(]*)/g)) { if (m[1] === '01') out.gtin = m[2].trim(); if (m[1] === '17') out.exp = m[2].trim(); if (m[1] === '10') out.lot = m[2].trim(); }
      return out;
    }
    if (!/^(01|17|10|21|11)\d/.test(s)) return out;
    let i = 0, guard = 0;
    while (i < s.length && guard++ < 10) {
      const ai = s.slice(i, i + 2);
      if (ai === '01') { out.gtin = s.slice(i + 2, i + 16); i += 16; }
      else if (ai === '17' || ai === '11' || ai === '15') { if (ai === '17') out.exp = s.slice(i + 2, i + 8); i += 8; }
      else if (ai === '10' || ai === '21') { const j = s.indexOf('\x1d', i + 2); const v = s.slice(i + 2, j < 0 ? undefined : j); if (ai === '10') out.lot = v; i = j < 0 ? s.length : j + 1; }
      else break;
    }
    return out;
  }
  // 읽은 값에서 13자리 상품 바코드와(있으면) 사용기한을 꺼낸다.
  function readCode(raw) {
    raw = String(raw || '').trim();
    const g = parseGS1(raw);
    let code = '', exp = '';
    if (g.gtin && /^\d{14}$/.test(g.gtin)) code = g.gtin.replace(/^0/, '');
    if (g.exp && /^\d{6}$/.test(g.exp)) {
      const y = 2000 + +g.exp.slice(0, 2), m = +g.exp.slice(2, 4); let d = +g.exp.slice(4);
      if (m >= 1 && m <= 12) { if (!d) d = lastDay(y, m); exp = `${y}-${pad(m)}-${pad(d)}`; }
    }
    if (!code) { const digits = raw.replace(/\D/g, ''); code = digits.length === 14 && digits[0] === '0' ? digits.slice(1) : digits; }
    return { code, exp, lot: g.lot || '' };
  }

  // ─ 저장소 ─
  const LS_ITEMS = 'yakcab.items.v1', LS_CODES = 'yakcab.codes.v1';
  const lsGet = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } };
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16); }));
  const FIELDS = ['id', 'barcode', 'kind', 'seq', 'name', 'company', 'qty', 'unit', 'expiry', 'opened', 'open_days', 'place', 'owner', 'memo', 'lot', 'created_at', 'updated_at'];
  const clean = (it) => { const o = {}; FIELDS.forEach((f) => { o[f] = it[f] === undefined || it[f] === '' ? null : it[f]; }); return o; };

  let sb = null, user = null, home = null; // 클라우드
  let items = [], codes = new Map();       // codes: 바코드 → {kind, seq, name, company}
  const cloud = () => !!(sb && user && home);

  const Local = {
    async list() { return lsGet(LS_ITEMS, []); },
    async save(it) { const all = lsGet(LS_ITEMS, []); const i = all.findIndex((x) => x.id === it.id); if (i >= 0) all[i] = it; else all.push(it); if (!lsSet(LS_ITEMS, all)) throw new Error('이 기기에 저장 공간이 부족합니다.'); },
    async remove(id) { lsSet(LS_ITEMS, lsGet(LS_ITEMS, []).filter((x) => x.id !== id)); },
    async codes() { return lsGet(LS_CODES, {}); },
    async learn(code, p) { const o = lsGet(LS_CODES, {}); o[code] = p; lsSet(LS_CODES, o); },
  };
  const Cloud = {
    async list() { const { data, error } = await sb.from('yak_items').select('*').eq('home_id', home.id).order('created_at'); if (error) throw error; return data; },
    async save(it) { const { error } = await sb.from('yak_items').upsert({ ...clean(it), home_id: home.id, created_at: it.created_at || undefined, updated_at: undefined }); if (error) throw error; },
    async remove(id) { const { error } = await sb.from('yak_items').delete().eq('id', id); if (error) throw error; },
    async codes() { const { data, error } = await sb.from('yak_codes').select('barcode,kind,seq,name,company').eq('home_id', home.id); if (error) throw error; const o = {}; data.forEach((r) => { o[r.barcode] = { kind: r.kind, seq: r.seq, name: r.name, company: r.company }; }); return o; },
    async learn(code, p) { await sb.from('yak_codes').upsert({ home_id: home.id, barcode: code, kind: p.kind, seq: p.seq, name: p.name, company: p.company }); },
  };
  const store = () => (cloud() ? Cloud : Local);

  async function refresh(quiet) {
    try {
      items = await store().list();
      const c = await store().codes(); codes = new Map(Object.entries(c));
      if (cloud()) Object.entries(lsGet(LS_CODES, {})).forEach(([k, v]) => { if (!codes.has(k)) codes.set(k, v); });
    } catch (e) { if (!quiet) toast(`불러오지 못했습니다: ${e.message || e}`); }
    render(); schedule();
  }

  // ─ 화면 ─
  const root = document.createElement('section');
  root.id = 'cab'; root.hidden = true; root.setAttribute('aria-label', '우리집 약장');
  root.innerHTML = `
    <div class="cab-sync" id="cabSync"></div>
    <div class="cab-sum" id="cabSum" role="group" aria-label="상태별 보기"></div>
    <div class="cab-actions">
      <button type="button" class="cab-btn primary" id="cabScan">바코드 찍어 등록</button>
      <button type="button" class="cab-btn" id="cabAdd">이름으로 등록</button>
    </div>
    <div class="cab-tools">
      <input id="cabFilter" type="search" placeholder="약장 안에서 찾기 (이름·성분·메모)" aria-label="약장 안에서 찾기">
      <select id="cabPlace" aria-label="보관 장소"></select>
      <select id="cabSort" aria-label="정렬">
        <option value="due">기한 빠른 순</option><option value="name">이름순</option><option value="new">최근 등록순</option><option value="place">장소별</option>
      </select>
    </div>
    <ul class="cab-list" id="cabList"></ul>
    <div id="cabWaste"></div>
    <details class="cab-more">
      <summary>백업·내보내기</summary>
      <div class="btns">
        <button type="button" class="cab-btn small" id="cabCsv">목록 내려받기(CSV)</button>
        <button type="button" class="cab-btn small" id="cabBackup">백업 파일 저장</button>
        <button type="button" class="cab-btn small" id="cabRestore">백업 불러오기</button>
        <input type="file" id="cabRestoreFile" accept="application/json,.json" hidden>
      </div>
      <p class="cab-note">이 기기에만 저장하는 경우 브라우저 기록을 지우면 약장도 지워집니다. 가끔 백업 파일을 저장해 두세요.</p>
    </details>
    <dialog class="cab-dlg" id="cabDlg" aria-labelledby="cabDlgTitle"></dialog>`;
  const anchor = $('#result');
  anchor.after(root);
  const dlg = $('#cabDlg', root);
  let filterState = 'all';

  function toast(msg) {
    const t = document.createElement('div'); t.className = 'cab-toast'; t.setAttribute('role', 'status'); t.textContent = msg;
    document.body.appendChild(t); setTimeout(() => t.remove(), 2600);
  }

  function renderSync() {
    const el = $('#cabSync', root);
    if (cloud()) {
      const mem = home.members || [];
      el.innerHTML = `<span>🏠 <b>${esc(home.name)}</b> · 함께 쓰는 사람 ${mem.length}명</span><span class="sp"></span>
        <button type="button" class="cab-link" data-act="home">가족 초대·설정</button>`;
    } else if (CLOUD_ON) {
      el.innerHTML = `<span>이 기기에만 저장됩니다.</span><span class="sp"></span><button type="button" class="cab-link" data-act="login">가족과 함께 쓰기</button>`;
    } else {
      el.innerHTML = '<span>이 기기에만 저장됩니다. (가족과 함께 쓰기는 설정 후 사용 가능)</span>';
    }
  }

  function filtered() {
    const t = n($('#cabFilter', root).value), place = $('#cabPlace', root).value;
    return items.filter((it) => {
      if (filterState !== 'all' && stateOf(it) !== filterState) return false;
      if (place && (it.place || '') !== place) return false;
      if (t && !n([it.name, it.company, it.owner, it.memo, it.place, ingOf(it)].join(' ')).includes(t)) return false;
      return true;
    });
  }
  function ingOf(it) {
    if (it.kind === 'drug' && it.seq && window.YAK.drugInfo) { const x = window.YAK.drugInfo(it.seq); return x ? x.ing : ''; }
    return '';
  }

  function render() {
    renderSync();
    const cnt = { all: items.length, expired: 0, soon: 0, nodate: 0 };
    items.forEach((it) => { const s = stateOf(it); if (cnt[s] != null) cnt[s]++; });
    $('#cabSum', root).innerHTML = [['all', '전체', ''], ['expired', '기한 지남', 'bad'], ['soon', `${SOON}일 이내`, 'soon'], ['nodate', '기한 미입력', '']]
      .map(([k, l, c]) => `<button type="button" class="${c}" data-st="${k}" aria-pressed="${filterState === k}"><span class="n">${cnt[k]}</span><span class="l">${l}</span></button>`).join('');
    // 장소 선택
    const pl = $('#cabPlace', root), cur = pl.value;
    const places = [...new Set(items.map((x) => x.place).filter(Boolean))].sort();
    pl.innerHTML = `<option value="">모든 장소</option>${places.map((p) => `<option${p === cur ? ' selected' : ''}>${esc(p)}</option>`).join('')}`;
    pl.hidden = places.length < 2 && !cur;
    // 목록
    const sort = $('#cabSort', root).value;
    const list = filtered().slice();
    const dueKey = (it) => dueOf(it) || '9999';
    if (sort === 'due') list.sort((a, b) => dueKey(a).localeCompare(dueKey(b)) || a.name.localeCompare(b.name, 'ko'));
    if (sort === 'name') list.sort((a, b) => a.name.localeCompare(b.name, 'ko'));
    if (sort === 'new') list.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
    if (sort === 'place') list.sort((a, b) => (a.place || '힣').localeCompare(b.place || '힣', 'ko') || dueKey(a).localeCompare(dueKey(b)));
    const ul = $('#cabList', root);
    if (!items.length) {
      ul.innerHTML = `<li class="cab-empty">약장이 비어 있습니다.<br>약 상자의 바코드를 찍거나 이름으로 찾아 등록해 보세요.<br><small>사용기한은 상자 옆면·뒷면의 '사용기한' 또는 'EXP' 날짜를 넣으면 됩니다.</small></li>`;
    } else if (!list.length) {
      ul.innerHTML = '<li class="cab-empty">조건에 맞는 약이 없습니다.</li>';
    } else {
      ul.innerHTML = list.map((it) => {
        const due = dueOf(it), d = daysLeft(due), st = stateOf(it);
        const sub = [it.company, KIND_NAME[it.kind] && it.kind !== 'drug' ? KIND_NAME[it.kind] : '', it.place, it.owner ? `${it.owner} 약` : ''].filter(Boolean).join(' · ');
        const byOpen = due && it.expiry !== due;
        const link = it.seq && ({ drug: `#seq=${encodeURIComponent(it.seq)}`, qd: `#qd=${encodeURIComponent(it.seq)}`, hf: `#hf=${encodeURIComponent(it.seq)}` })[it.kind];
        const q = it.qty == null ? '수량 –' : `${+it.qty}${esc(it.unit || '')}`;
        return `<li class="cab-item ${st}" data-id="${esc(it.id)}">
          <div><div class="nm">${esc(it.name)}</div><div class="sub">${esc(sub)}</div></div>
          <div class="due"><b>${dueText(d)}</b><small>${due ? dot(due) + (byOpen ? ' (개봉 후)' : '') : ''}</small></div>
          ${it.memo ? `<div class="memo">${esc(it.memo)}</div>` : ''}
          <div class="row">
            <span class="cab-qty"><button type="button" data-act="minus" aria-label="${esc(it.name)} 수량 줄이기">−</button><span>${q}</span><button type="button" data-act="plus" aria-label="${esc(it.name)} 수량 늘리기">+</button></span>
            <span class="sp"></span>
            ${link ? `<a class="cab-link" href="${link}">약 정보</a>` : ''}
            <button type="button" class="cab-link" data-act="edit">수정</button>
          </div></li>`;
      }).join('');
    }
    $('#cabWaste', root).innerHTML = cnt.expired ? `<p class="cab-note warn">기한이 지난 약 ${cnt.expired}개가 있습니다. 기한 지난 약은 일반 쓰레기로 버리지 말고 약국·보건소 등의 폐의약품 수거함에 넣어 주세요.</p>` : '';
  }

  // ─ 대화상자 공통 ─
  let scanStop = null;
  function openDlg(title, body, foot) {
    dlg.innerHTML = `<div class="hd"><h2 id="cabDlgTitle">${esc(title)}</h2><button type="button" class="x" data-act="close" aria-label="닫기">×</button></div><div class="bd">${body}</div>${foot ? `<div class="ft">${foot}</div>` : ''}`;
    if (!dlg.open) dlg.showModal();
  }
  function closeDlg() { if (scanStop) { scanStop(); scanStop = null; } if (dlg.open) dlg.close(); }
  dlg.addEventListener('close', () => { if (scanStop) { scanStop(); scanStop = null; } });
  dlg.addEventListener('click', (e) => { if (e.target === dlg || e.target.closest('[data-act="close"]')) closeDlg(); });

  // ─ 바코드 찍기 ─
  async function startScan() {
    if (NATIVE && PLUG('BarcodeScanner')) return nativeScan();
    openDlg('바코드 찍기', `
      <div class="cab-video"><video id="cabVid" playsinline muted></video><div class="frame"></div><div class="msg" id="cabVidMsg">카메라를 켜는 중입니다…</div></div>
      <p class="cab-note">상자의 바코드(줄무늬) 또는 네모난 코드(데이터매트릭스)를 테두리 안에 맞추세요. 데이터매트릭스에는 사용기한도 들어 있어 자동으로 채워집니다.</p>
      <div class="cab-manual"><input id="cabCode" inputmode="numeric" autocomplete="off" placeholder="바코드 숫자 직접 입력 (880…)" aria-label="바코드 숫자"><button type="button" class="cab-btn small" id="cabCodeGo">확인</button></div>
      <div class="cab-manual"><button type="button" class="cab-btn small" id="cabPhoto">사진으로 읽기</button><input type="file" id="cabPhotoFile" accept="image/*" capture="environment" hidden></div>`);
    const go = () => { const v = $('#cabCode', dlg).value; if (v.replace(/\D/g, '').length >= 8) found(v); else toast('바코드 숫자를 끝까지 넣어 주세요.'); };
    $('#cabCodeGo', dlg).onclick = go;
    $('#cabCode', dlg).addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
    $('#cabPhoto', dlg).onclick = () => $('#cabPhotoFile', dlg).click();
    $('#cabPhotoFile', dlg).onchange = async (e) => {
      const f = e.target.files[0]; if (!f) return;
      try { const det = await detector(); const bmp = await createImageBitmap(f); const r = await det.detect(bmp); if (r.length) found(r[0].rawValue); else toast('사진에서 바코드를 찾지 못했습니다. 더 가까이, 밝게 찍어 보세요.'); }
      catch { toast('사진을 읽지 못했습니다.'); }
    };
    const msg = $('#cabVidMsg', dlg), vid = $('#cabVid', dlg);
    let stream, timer, alive = true;
    scanStop = () => { alive = false; clearTimeout(timer); if (stream) stream.getTracks().forEach((t) => t.stop()); };
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('nocam');
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
      if (!alive) { stream.getTracks().forEach((t) => t.stop()); return; }
      vid.srcObject = stream; await vid.play();
      msg.textContent = '바코드를 비춰 주세요';
      const det = await detector();
      const tick = async () => {
        if (!alive) return;
        try { if (vid.readyState >= 2) { const r = await det.detect(vid); const hit = r.find((x) => x.rawValue); if (hit) { if (navigator.vibrate) navigator.vibrate(60); found(hit.rawValue); return; } } } catch {}
        timer = setTimeout(tick, 180);
      };
      tick();
    } catch (e) {
      msg.textContent = '카메라를 쓸 수 없습니다. 아래에 숫자를 넣거나 사진으로 읽어 주세요.';
    }
  }
  let detP = null;
  function detector() {
    if (!detP) detP = (async () => {
      const want = ['ean_13', 'ean_8', 'upc_a', 'code_128', 'data_matrix', 'qr_code'];
      if ('BarcodeDetector' in window) {
        try { const ok = await window.BarcodeDetector.getSupportedFormats(); const f = want.filter((x) => ok.includes(x)); if (f.includes('ean_13')) return new window.BarcodeDetector({ formats: f }); } catch {}
      }
      const m = await import('https://cdn.jsdelivr.net/npm/barcode-detector@3.2.5/dist/es/ponyfill.js/+esm');
      return new m.BarcodeDetector({ formats: want });
    })().catch((e) => { detP = null; throw e; });
    return detP;
  }
  async function nativeScan() {
    const BS = PLUG('BarcodeScanner');
    try {
      if (BS.isGoogleBarcodeScannerModuleAvailable) {
        const { available } = await BS.isGoogleBarcodeScannerModuleAvailable();
        if (!available) { await BS.installGoogleBarcodeScannerModule(); toast('바코드 스캐너를 내려받는 중입니다. 잠시 뒤 다시 눌러 주세요.'); return; }
      }
      const { barcodes } = await BS.scan({ formats: ['EAN_13', 'EAN_8', 'UPC_A', 'CODE_128', 'DATA_MATRIX', 'QR_CODE'] });
      if (barcodes && barcodes[0]) found(barcodes[0].rawValue || barcodes[0].displayValue);
    } catch (e) {
      if (!/cancel/i.test(String(e?.message || e))) toast('바코드를 읽지 못했습니다.');
    }
  }

  // ─ 바코드로 제품 찾기 ─
  let barP = null;
  const barTable = () => barP || (barP = fetch(`data/barcode.json?v=${Date.now() >> 22}`).then((r) => (r.ok ? r.json() : { d: {}, q: {} })).catch(() => ({ d: {}, q: {} })));
  async function productFor(code) {
    if (codes.has(code)) return codes.get(code);
    const own = items.find((x) => x.barcode === code);
    if (own) return { kind: own.kind, seq: own.seq, name: own.name, company: own.company };
    const t = await barTable();
    if (t.d && t.d[code]) { const p = await prodFromSeq('drug', t.d[code]); if (p) return p; }
    if (t.q && t.q[code]) { const p = await prodFromSeq('qd', t.q[code]); if (p) return p; }
    return null;
  }
  async function prodFromSeq(kind, seq) {
    if (kind === 'drug') { await window.YAK.drugLoading; const x = window.YAK.drugInfo?.(seq); return x ? { kind, seq, name: x.name, company: x.company } : null; }
    if (kind === 'qd') { const x = await window.YAK.qdInfo?.(seq); return x ? { kind, seq, name: x.name, company: x.company } : null; }
    return null;
  }

  async function found(raw) {
    if (scanStop) { scanStop(); scanStop = null; }
    const { code, exp, lot } = readCode(raw);
    if (!code) { toast('바코드를 알아보지 못했습니다.'); return; }
    if (!dlg.open) openDlg('제품 확인', '<p class="cab-note">찾는 중입니다…</p>');
    else $('.bd', dlg).innerHTML = '<p class="cab-note">찾는 중입니다…</p>';
    const p = await productFor(code);
    const pre = { barcode: code, expiry: exp, lot };
    if (p) {
      const same = items.filter((x) => x.barcode === code);
      if (same.length) return askSame(p, same, pre);
      return form({ ...p, ...pre }, true);
    }
    pickProduct(pre, `바코드 ${code}${/^880/.test(code) && !ean13ok(code) ? ' (숫자를 다시 확인해 주세요)' : ''}에 해당하는 제품을 자료에서 찾지 못했습니다. 이름으로 찾아 연결해 주시면 다음부터는 바로 알아봅니다.`);
  }
  function askSame(p, same, pre) {
    openDlg('이미 있는 약입니다', `
      <div class="cab-prod"><div><div class="nm">${esc(p.name)}</div><div class="sub">${esc(p.company || '')}</div></div></div>
      <p class="cab-note">약장에 같은 제품이 ${same.length}개 있습니다. 새로 산 약이면 '새로 등록', 갖고 있던 약을 고치려면 아래에서 고르세요.</p>
      <ul class="cab-res">${same.map((x) => `<li><button type="button" data-id="${esc(x.id)}"><div class="nm">${esc(x.place || '장소 미입력')} · ${x.qty == null ? '수량 –' : esc(+x.qty + (x.unit || ''))}</div><div class="sub">${dueOf(x) ? '기한 ' + dot(dueOf(x)) : '기한 미입력'}</div></button></li>`).join('')}</ul>`,
      `<button type="button" class="cab-btn small" data-act="close">닫기</button><button type="button" class="cab-btn small primary" id="cabNew">새로 등록</button>`);
    $('#cabNew', dlg).onclick = () => form({ ...p, ...pre, place: same[0].place, owner: same[0].owner, unit: same[0].unit }, true);
    dlg.querySelectorAll('.cab-res button').forEach((b) => { b.onclick = () => { const x = items.find((y) => y.id === b.dataset.id); form({ ...x, expiry: pre.expiry || x.expiry, lot: pre.lot || x.lot }, false); }; });
  }

  // ─ 이름으로 찾아 고르기 ─
  function pickProduct(pre, note) {
    let kind = 'drug';
    openDlg('제품 고르기', `
      ${note ? `<p class="cab-note">${esc(note)}</p>` : ''}
      <div class="cab-find">
        <div class="cab-kinds" role="group" aria-label="종류">${['drug', 'qd', 'hf', 'rx'].map((k) => `<button type="button" data-k="${k}" aria-pressed="${k === kind}">${KIND_NAME[k]}</button>`).join('')}</div>
        <input id="cabQ" type="search" autocomplete="off" placeholder="제품 이름이나 성분 (예: 타이레놀)" aria-label="제품 이름">
        <ul class="cab-res" id="cabRes"></ul>
        <p class="cab-note">목록에 없거나 병원에서 받은 조제약은 이름만 넣고 <button type="button" class="cab-link" id="cabFree">직접 입력으로 등록</button>할 수 있습니다.</p>
      </div>`);
    const q = $('#cabQ', dlg), res = $('#cabRes', dlg);
    let tm, seqNo = 0;
    const run = async () => {
      const my = ++seqNo, t = q.value.trim();
      if (kind === 'rx') { res.innerHTML = ''; return; }
      if (t.length < 1) { res.innerHTML = ''; return; }
      res.innerHTML = '<li class="cab-note">찾는 중…</li>';
      const finder = { drug: window.YAK.drugFind, qd: window.YAK.qdFind, hf: window.YAK.hfFind }[kind];
      const list = finder ? await finder(t, 30) : [];
      if (my !== seqNo) return;
      res.innerHTML = list.length ? list.map((p, i) => `<li><button type="button" data-i="${i}"><div class="nm">${esc(p.name)}</div><div class="sub">${esc([p.company, p.sub].filter(Boolean).join(' · '))}</div></button></li>`).join('') : '<li class="cab-note">찾은 제품이 없습니다. 이름 일부만 넣어 보세요.</li>';
      res.querySelectorAll('button[data-i]').forEach((b) => { b.onclick = async () => {
        const p = list[+b.dataset.i];
        if (pre.barcode) { const prod = { kind: p.kind, seq: p.seq, name: p.name, company: p.company }; codes.set(pre.barcode, prod); try { await store().learn(pre.barcode, prod); if (cloud()) await Local.learn(pre.barcode, prod); } catch {} }
        form({ ...pre, kind: p.kind, seq: p.seq, name: p.name, company: p.company }, true);
      }; });
    };
    q.addEventListener('input', () => { clearTimeout(tm); tm = setTimeout(run, 160); });
    dlg.querySelectorAll('.cab-kinds button').forEach((b) => { b.onclick = () => {
      kind = b.dataset.k; dlg.querySelectorAll('.cab-kinds button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      if (kind === 'rx') { form({ ...pre, kind: 'rx', name: q.value.trim() }, true); return; }
      run(); q.focus();
    }; });
    $('#cabFree', dlg).onclick = () => form({ ...pre, kind: kind === 'rx' ? 'rx' : 'etc', name: q.value.trim() }, true);
    setTimeout(() => q.focus(), 50);
  }

  // ─ 등록·수정 양식 ─
  const guessUnit = (name, kind) => {
    const s = String(name || '');
    if (/시럽|현탁|드링크|내용액|점안|점이|점비|스프레이|액(?=[\s(]|$)/.test(s)) return '병';
    if (/연고|크림|겔|로션|외용/.test(s)) return '통';
    if (/패치|플라스타|파스|카타플라스마/.test(s)) return '매';
    if (/캡슐/.test(s)) return '캡슐';
    if (/과립|산(?=[\s(]|$)|포/.test(s)) return '포';
    if (/정(?=[\s(\d]|$)|츄어블/.test(s)) return '정';
    return kind === 'drug' ? '정' : '개';
  };
  function form(it, isNew) {
    const freeName = !it.seq; // 자료에 없는 제품은 이름을 직접 고칠 수 있다
    const usedPlaces = [...new Set([...items.map((x) => x.place).filter(Boolean), ...PLACES])];
    const owners = [...new Set(items.map((x) => x.owner).filter(Boolean))];
    const od = Number(it.open_days || 0);
    openDlg(isNew ? '약 등록' : '약 정보 고치기', `
      ${freeName ? '' : `<div class="cab-prod"><div><div class="nm">${esc(it.name)}</div><div class="sub">${esc([it.company, KIND_NAME[it.kind]].filter(Boolean).join(' · '))}${it.barcode ? ` · ${esc(it.barcode)}` : ''}</div></div><button type="button" class="cab-link" id="cabChange">제품 바꾸기</button></div>`}
      <form class="cab-form" id="cabForm" novalidate>
        ${freeName ? `<label class="full">${it.kind === 'rx' ? '약 이름 (예: 감기 처방약, 처방일)' : '제품 이름'}<input name="pname" required value="${esc(it.name || '')}" maxlength="120"></label>` : ''}
        <label class="full">사용기한 <input name="expiry" inputmode="numeric" autocomplete="off" placeholder="예: 2027.03.31 또는 2027.03" value="${esc(dot(it.expiry || ''))}"><span class="hint" id="cabExpHint">상자에 적힌 날짜를 그대로 넣으세요. 월까지만 있으면 그 달 말일로 봅니다.</span></label>
        <label>수량<span class="qty"><input name="qty" type="number" inputmode="decimal" min="0" step="any" value="${it.qty == null ? '' : esc(+it.qty)}" placeholder="예: 10"><select name="unit">${UNITS.map((u) => `<option${u === (it.unit || guessUnit(it.name, it.kind)) ? ' selected' : ''}>${u}</option>`).join('')}</select></span></label>
        <label>보관 장소<input name="place" list="cabPlaces" value="${esc(it.place || '')}" placeholder="예: 거실 약상자" maxlength="40"><datalist id="cabPlaces">${usedPlaces.map((p) => `<option value="${esc(p)}">`).join('')}</datalist></label>
        <label>개봉일 <input name="opened" type="date" value="${esc(it.opened || '')}" max="${ymd(today())}"></label>
        <label>개봉 후 사용 기간<select name="open_days">${OPEN_DAYS.map(([v, l]) => `<option value="${v}"${v === od ? ' selected' : ''}>${l}</option>`).join('')}</select><span class="hint">설명서에 개봉 후 기간이 적혀 있으면 고르세요.</span></label>
        <label>누구 약 (선택)<input name="owner" list="cabOwners" value="${esc(it.owner || '')}" placeholder="예: 아이, 엄마" maxlength="20"><datalist id="cabOwners">${owners.map((p) => `<option value="${esc(p)}">`).join('')}</datalist></label>
        <label>제조번호 (선택)<input name="lot" value="${esc(it.lot || '')}" maxlength="40" placeholder="상자의 Lot·제조번호"></label>
        <label class="full">메모 (선택)<textarea name="memo" rows="2" maxlength="300" placeholder="예: 해열제, 식후 복용">${esc(it.memo || '')}</textarea></label>
      </form>`,
      `${isNew ? '' : '<button type="button" class="cab-btn small warn" id="cabDel">다 씀·버림</button><span style="flex:1"></span>'}
       <button type="button" class="cab-btn small" data-act="close">취소</button>
       <button type="button" class="cab-btn small primary" id="cabSave">${isNew ? '약장에 넣기' : '저장'}</button>`);
    const f = $('#cabForm', dlg), hint = $('#cabExpHint', dlg);
    const check = () => {
      const v = f.expiry.value.trim(); if (!v) { hint.className = 'hint'; hint.textContent = '비워 두면 "기한 미입력"으로 표시됩니다.'; return ''; }
      const p = parseExpiry(v);
      if (!p) { hint.className = 'hint bad'; hint.textContent = '날짜를 알아보지 못했습니다. 예: 2027.03.31'; return null; }
      const d = daysLeft(p); hint.className = d < 0 ? 'hint bad' : 'hint ok';
      const [yy, mm, dd] = p.split('-').map(Number); hint.textContent = `→ ${yy}년 ${mm}월 ${dd}일까지 (${dueText(d)})`;
      return p;
    };
    f.expiry.addEventListener('input', check); if (f.expiry.value) check();
    const ch = $('#cabChange', dlg); if (ch) ch.onclick = () => pickProduct({ barcode: it.barcode, expiry: parseExpiry(f.expiry.value) || it.expiry, lot: f.lot.value }, '');
    const del = $('#cabDel', dlg); if (del) del.onclick = async () => { if (!confirm(`'${it.name}'을(를) 약장에서 뺄까요?`)) return; try { await store().remove(it.id); closeDlg(); toast('약장에서 뺐습니다.'); refresh(true); } catch (e) { toast(`지우지 못했습니다: ${e.message || e}`); } };
    $('#cabSave', dlg).onclick = async () => {
      const exp = check(); if (exp === null) { f.expiry.focus(); return; }
      const name = freeName ? f.elements.pname.value.trim() : it.name;
      if (!name) { f.elements.pname.focus(); toast('이름을 넣어 주세요.'); return; }
      const qty = f.qty.value === '' ? null : Math.max(0, Number(f.qty.value));
      const now = new Date().toISOString();
      const rec = { ...it, id: it.id || uuid(), name, expiry: exp || null, qty, unit: f.unit.value, place: f.place.value.trim() || null,
        opened: f.opened.value || null, open_days: Number(f.open_days.value) || null, owner: f.owner.value.trim() || null,
        lot: f.lot.value.trim() || null, memo: f.memo.value.trim() || null, created_at: it.created_at || now, updated_at: now };
      const btn = $('#cabSave', dlg); btn.disabled = true;
      try { await store().save(clean(rec)); closeDlg(); toast(isNew ? '약장에 넣었습니다.' : '저장했습니다.'); refresh(true); }
      catch (e) { btn.disabled = false; toast(`저장하지 못했습니다: ${e.message || e}`); }
    };
  }

  // ─ 목록 조작 ─
  root.addEventListener('click', async (e) => {
    const st = e.target.closest('[data-st]'); if (st) { filterState = filterState === st.dataset.st ? 'all' : st.dataset.st; render(); return; }
    const a = e.target.closest('[data-act]'); if (!a || dlg.contains(a)) return;
    const act = a.dataset.act;
    if (act === 'login') return loginDlg();
    if (act === 'home') return homeDlg();
    const li = a.closest('.cab-item'); if (!li) return;
    const it = items.find((x) => x.id === li.dataset.id); if (!it) return;
    if (act === 'edit') return form(it, false);
    if (act === 'plus' || act === 'minus') {
      if (it.qty == null && act === 'minus') return form(it, false);
      const q = Math.max(0, Number(it.qty || 0) + (act === 'plus' ? 1 : -1));
      if (act === 'minus' && q === 0 && confirm(`'${it.name}'을(를) 다 쓰셨나요? 약장에서 뺄까요?\n(취소를 누르면 수량만 0으로 둡니다)`)) {
        try { await store().remove(it.id); toast('약장에서 뺐습니다.'); } catch (err) { toast(`실패: ${err.message || err}`); }
        return refresh(true);
      }
      const prev = it.qty; it.qty = q; it.updated_at = new Date().toISOString(); render();
      try { await store().save(clean(it)); } catch (err) { it.qty = prev; render(); toast(`저장하지 못했습니다: ${err.message || err}`); }
    }
  });
  $('#cabScan', root).onclick = startScan;
  $('#cabAdd', root).onclick = () => pickProduct({}, '');
  $('#cabFilter', root).addEventListener('input', render);
  $('#cabPlace', root).addEventListener('change', render);
  $('#cabSort', root).addEventListener('change', () => { try { localStorage.setItem('yakcab.sort', $('#cabSort', root).value); } catch {} render(); });
  try { const s = localStorage.getItem('yakcab.sort'); if (s) $('#cabSort', root).value = s; } catch {}

  // ─ 백업 ─
  const download = (name, text, type) => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000); };
  $('#cabCsv', root).onclick = () => {
    const head = ['이름', '회사', '종류', '사용기한', '개봉일', '개봉 후 기한(일)', '실제 기한', '수량', '단위', '보관 장소', '누구 약', '제조번호', '바코드', '메모'];
    const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = items.map((it) => [it.name, it.company, KIND_NAME[it.kind] || '', it.expiry, it.opened, it.open_days, dueOf(it), it.qty, it.unit, it.place, it.owner, it.lot, it.barcode ? `'${it.barcode}` : '', it.memo].map(cell).join(','));
    download(`우리집약장_${ymd(new Date())}.csv`, '﻿' + [head.map(cell).join(','), ...rows].join('\r\n'), 'text/csv');
  };
  $('#cabBackup', root).onclick = () => download(`우리집약장_백업_${ymd(new Date())}.json`, JSON.stringify({ app: 'yak-cabinet', v: 1, saved: new Date().toISOString(), items, codes: Object.fromEntries(codes) }, null, 1), 'application/json');
  $('#cabRestore', root).onclick = () => $('#cabRestoreFile', root).click();
  $('#cabRestoreFile', root).onchange = async (e) => {
    const f = e.target.files[0]; e.target.value = ''; if (!f) return;
    try {
      const o = JSON.parse(await f.text()); if (o.app !== 'yak-cabinet' || !Array.isArray(o.items)) throw new Error('약장 백업 파일이 아닙니다.');
      const have = new Set(items.map((x) => x.id)); const add = o.items.filter((x) => x && x.id && x.name && !have.has(x.id));
      if (!confirm(`백업에서 ${add.length}개를 추가합니다. (이미 있는 약은 건너뜀)`)) return;
      for (const it of add) await store().save(clean(it));
      for (const [k, v] of Object.entries(o.codes || {})) if (!codes.has(k)) await store().learn(k, v);
      toast(`${add.length}개를 불러왔습니다.`); refresh(true);
    } catch (err) { toast(`불러오지 못했습니다: ${err.message || err}`); }
  };

  // ─ 가족과 함께 쓰기(Supabase) ─
  let sbP = null;
  function supa() {
    if (!CLOUD_ON) return Promise.resolve(null);
    if (!sbP) sbP = import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm').then((m) => {
      sb = m.createClient(CFG.supabaseUrl, CFG.supabaseKey, { auth: { persistSession: true, autoRefreshToken: true, storageKey: 'yakcab-auth', detectSessionInUrl: false } });
      return sb;
    }).catch((e) => { sbP = null; throw e; });
    return sbP;
  }
  async function loadHome() {
    const { data, error } = await sb.rpc('yak_my_home'); if (error) throw error;
    home = data;
  }
  async function initCloud() {
    if (!CLOUD_ON) return;
    try {
      await supa();
      const { data } = await sb.auth.getSession();
      user = data.session?.user || null;
      if (user) { await loadHome(); await refresh(true); }
      sb.auth.onAuthStateChange((ev, s) => { if (ev === 'SIGNED_OUT') { user = null; home = null; refresh(true); } else if (s?.user) user = s.user; });
    } catch (e) { console.warn('약장 연결 실패', e); }
  }
  function loginDlg() {
    openDlg('가족과 함께 쓰기', `
      <p class="cab-note">이메일로 받은 인증번호를 넣으면 이 약장을 여러 기기(가족 휴대폰, 컴퓨터)에서 함께 볼 수 있습니다. 처음 로그인하면 새 약장이 만들어지고, 가족은 초대 코드로 합류합니다.</p>
      <form class="cab-form" id="cabLogin" novalidate>
        <label class="full">이메일<input name="email" type="email" autocomplete="email" required placeholder="name@example.com"></label>
        <label class="full" id="cabOtpRow" hidden>인증번호<input name="otp" inputmode="numeric" autocomplete="one-time-code" maxlength="10" placeholder="메일로 받은 숫자"></label>
      </form>
      <p class="cab-note" id="cabLoginMsg"></p>`,
      `<button type="button" class="cab-btn small" data-act="close">닫기</button><button type="button" class="cab-btn small primary" id="cabLoginGo">인증번호 받기</button>`);
    const f = $('#cabLogin', dlg), go = $('#cabLoginGo', dlg), msg = $('#cabLoginMsg', dlg);
    let sent = false;
    f.addEventListener('submit', (e) => { e.preventDefault(); go.click(); });
    go.onclick = async () => {
      const email = f.email.value.trim();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { msg.textContent = '이메일 주소를 확인해 주세요.'; return; }
      go.disabled = true;
      try {
        await supa();
        if (!sent) {
          const { error } = await sb.auth.signInWithOtp({ email, options: { shouldCreateUser: true } }); if (error) throw error;
          sent = true; $('#cabOtpRow', dlg).hidden = false; f.email.readOnly = true; go.textContent = '확인'; msg.textContent = '메일을 보냈습니다. 받은 인증번호를 넣어 주세요. (스팸함도 확인)';
          f.otp.focus();
        } else {
          const token = f.otp.value.replace(/\D/g, ''); if (token.length < 4) { msg.textContent = '인증번호를 넣어 주세요.'; return; }
          const { data, error } = await sb.auth.verifyOtp({ email, token, type: 'email' }); if (error) throw error;
          user = data.user; await loadHome();
          await moveLocalUp();
          closeDlg(); toast('가족 약장에 연결했습니다.'); refresh(true);
        }
      } catch (e) { msg.textContent = `안 됐습니다: ${e.message || e}`; }
      finally { go.disabled = false; }
    };
    setTimeout(() => f.email.focus(), 50);
  }
  async function moveLocalUp() {
    const local = lsGet(LS_ITEMS, []);
    if (!local.length) return;
    if (!confirm(`이 기기에만 저장돼 있던 약 ${local.length}개를 '${home.name}' 약장으로 옮길까요?`)) return;
    for (const it of local) await Cloud.save(clean(it));
    for (const [k, v] of Object.entries(lsGet(LS_CODES, {}))) await Cloud.learn(k, v);
    lsSet(LS_ITEMS, []);
  }
  function homeDlg() {
    const mem = home.members || [];
    openDlg('가족 초대·설정', `
      <p class="cab-note">가족이 이 주소를 열고 '가족과 함께 쓰기'로 로그인한 뒤, 아래 초대 코드를 넣으면 같은 약장을 봅니다.</p>
      <div class="cab-code" aria-label="초대 코드">${esc(home.invite_code)}</div>
      <div class="btns" style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center">
        <button type="button" class="cab-btn small" id="cabShare">초대 문구 보내기</button>
        <button type="button" class="cab-btn small" id="cabNewCode">코드 새로 만들기</button>
      </div>
      <form class="cab-form" style="margin-top:18px" id="cabHomeForm" novalidate>
        <label class="full">약장 이름<input name="hname" value="${esc(home.name)}" maxlength="30"></label>
        <label class="full">받은 초대 코드로 다른 약장에 합류<input name="code" autocomplete="off" placeholder="예: K7Q2M9XA" maxlength="12" style="text-transform:uppercase"></label>
      </form>
      <p class="cab-note">함께 쓰는 사람: ${mem.map(esc).join(', ') || '-'}</p>
      <p class="cab-note">로그인: ${esc(user?.email || '')}</p>`,
      `<button type="button" class="cab-btn small warn" id="cabLogout">로그아웃</button><span style="flex:1"></span><button type="button" class="cab-btn small primary" id="cabHomeSave">저장</button>`);
    const f = $('#cabHomeForm', dlg);
    $('#cabShare', dlg).onclick = async () => {
      const url = location.origin + location.pathname + '#cab';
      const text = `우리집 약장에 초대합니다.\n1) ${url} 열기\n2) '가족과 함께 쓰기'로 로그인\n3) 가족 초대·설정 → 초대 코드 ${home.invite_code} 입력`;
      try { if (navigator.share) await navigator.share({ title: '우리집 약장 초대', text }); else { await navigator.clipboard.writeText(text); toast('초대 문구를 복사했습니다.'); } } catch {}
    };
    $('#cabNewCode', dlg).onclick = async () => { if (!confirm('지금 코드는 더 이상 쓸 수 없게 됩니다. 새로 만들까요?')) return; const { data, error } = await sb.rpc('yak_new_invite'); if (error) return toast(error.message); home = data; homeDlg(); };
    $('#cabLogout', dlg).onclick = async () => { await sb.auth.signOut(); user = null; home = null; closeDlg(); toast('로그아웃했습니다. 이제 이 기기에만 저장됩니다.'); refresh(true); };
    $('#cabHomeSave', dlg).onclick = async () => {
      try {
        const code = f.code.value.trim().toUpperCase();
        if (code) {
          if (!confirm('다른 약장에 합류할까요? 혼자 쓰던 약장이면 그 안의 약도 함께 옮겨집니다.')) return;
          const { data, error } = await sb.rpc('yak_join', { code }); if (error) throw error; home = data; toast(`'${home.name}' 약장에 합류했습니다.`);
        } else if (f.hname.value.trim() && f.hname.value.trim() !== home.name) {
          const { data, error } = await sb.rpc('yak_rename', { new_name: f.hname.value.trim() }); if (error) throw error; home = data; toast('이름을 바꿨습니다.');
        }
        closeDlg(); refresh(true);
      } catch (e) { toast(`안 됐습니다: ${e.message || e}`); }
    };
  }

  // ─ 앱 알림(안드로이드 앱에서만): 기한 30일 전, 7일 전, 당일 오전 9시 ─
  let schedTimer = null;
  function schedule() {
    const LN = PLUG('LocalNotifications'); if (!LN) return;
    clearTimeout(schedTimer);
    schedTimer = setTimeout(async () => {
      try {
        let perm = await LN.checkPermissions();
        if (perm.display === 'prompt' || perm.display === 'prompt-with-rationale') perm = await LN.requestPermissions();
        if (perm.display !== 'granted') return;
        const pend = await LN.getPending(); if (pend.notifications.length) await LN.cancel({ notifications: pend.notifications.map((x) => ({ id: x.id })) });
        const now = Date.now(), list = []; let id = 1;
        for (const it of items) {
          const due = dueOf(it); if (!due) continue;
          for (const [before, label] of [[30, '30일 남았습니다'], [7, '7일 남았습니다'], [0, '오늘까지입니다']]) {
            const at = toDate(due); at.setDate(at.getDate() - before); at.setHours(9, 0, 0, 0);
            if (at.getTime() > now + 60000) list.push({ id: id++, title: '우리집 약장', body: `${it.name}: 사용기한이 ${label}.`, schedule: { at, allowWhileIdle: true }, extra: { id: it.id } });
          }
        }
        list.sort((a, b) => a.schedule.at - b.schedule.at);
        if (list.length) await LN.schedule({ notifications: list.slice(0, 60) });
      } catch (e) { console.warn('알림 예약 실패', e); }
    }, 800);
  }

  // ─ 모드 전환 연결 ─
  let started = false;
  window.YAK.cabEnter = () => {
    root.hidden = false;
    if (!started) { started = true; refresh(true); initCloud(); }
    else render();
  };
  window.YAK.cabLeave = () => { root.hidden = true; closeDlg(); };
  document.addEventListener('visibilitychange', () => { if (!document.hidden && started && cloud() && window.YAK.mode === 'cab') refresh(true); });
  window.YAK.cabTest = { parseExpiry, readCode, parseGS1, dueOf, ean13ok }; // 점검용
})();
