// 식품안전나라 「식품이력추적관리 등록 현황」(I0320)을 받아
// 이력추적관리번호·상품 바코드 → 제품(품목제조보고번호·제품명·업체) 연결표(data/trace.json)를 만든다.
//
// 실행: FOODSAFETY_KEY=식품안전나라_인증키 node scripts/trace.mjs
//
// 이력추적관리번호는 [이력추적 등록번호(REG_NUM)] + [날짜 8자리(제조일자 또는 소비기한)]로 되어 있어,
// 등록번호를 열쇠로 저장하면 날짜(로트)가 달라도 같은 제품을 찾을 수 있다.
//
// 호출 제한(식품안전나라 안내):
//  - 1회 최대 1,000건, 증분(CHNG_DT) 없이 부를 때 1시간당 100회, 06~19시에는 하루 300회
//  - CHNG_DT(증분)는 호출일 기준 최근 7일까지만 가능, 당일 변경분은 19시 이후 제공
// 그래서 처음 전체 받기(full)는 여러 번에 나눠 이어 받고, 다 받은 뒤에는 매일 증분(inc)만 받는다.
import { readFile, writeFile, mkdir } from 'node:fs/promises';

const KEY = (process.env.FOODSAFETY_KEY || '').trim();
const SVC = 'I0320';
const ROWS = +(process.env.TRACE_ROWS || 1000);
const MAX_CALLS = +(process.env.TRACE_MAX_CALLS || 90);          // 한 번 실행에 부를 최대 횟수(시간당 100회 제한 안쪽)
const FOOD_TYPE = process.env.TRACE_FOOD_TYPE ?? '건강기능식품';   // 비우면 모든 식품
const BASE = process.env.FOODSAFETY_BASE || 'http://openapi.foodsafetykorea.go.kr/api';
const STATE_FILE = 'data/trace-state.json', DATA_FILE = 'data/trace.json';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const kstDate = (offsetDays = 0) => new Date(Date.now() + 9 * 3600e3 - offsetDays * 86400e3).toISOString().slice(0, 10).replace(/-/g, '');

if (!KEY) { console.log('FOODSAFETY_KEY가 없어 이력추적 자료 받기를 건너뜁니다.'); process.exit(0); }

class Stop extends Error {}
async function call(start, end, extra = {}) {
  const params = Object.entries(extra).filter(([, v]) => v).map(([k, v]) => `/${k}=${encodeURIComponent(v)}`).join('');
  const url = `${BASE}/${encodeURIComponent(KEY)}/${SVC}/json/${start}/${end}${params}`;
  for (let a = 1; a <= 4; a++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
      const j = (await res.json())[SVC] || {};
      const code = j.RESULT?.CODE || '', msg = j.RESULT?.MSG || '';
      if (code === 'INFO-000') return { total: +j.total_count || 0, rows: j.row || [] };
      if (code === 'INFO-200') return { total: 0, rows: [] };
      if (code === 'INFO-100') { console.error(`인증키 오류: ${msg} 저장소 Secret(FOODSAFETY_KEY)을 확인해 주세요.`); process.exit(1); }
      // 호출 횟수 제한·시간대 제한 등은 지금까지 받은 것을 저장하고 다음 실행에서 이어 받는다.
      throw new Stop(`${code} ${msg}`);
    } catch (e) {
      if (e instanceof Stop) throw e;
      console.warn(`  ${start}~${end} 실패(${a}/4): ${e.message}`);
      await sleep(2000 * a);
    }
  }
  throw new Stop('응답을 받지 못했습니다.');
}

async function readJson(f, dflt) { try { return JSON.parse(await readFile(f, 'utf8')); } catch { return dflt; } }

async function main() {
  await mkdir('data', { recursive: true });
  const st = await readJson(STATE_FILE, {});
  const old = await readJson(DATA_FILE, { p: [], k: {}, b: {} });
  // 저장 형식: p = [[품목제조보고번호, 제품명, 업체명, 식품구분]], k = {등록번호: p 위치}, b = {바코드: p 위치}
  const prod = old.p || [], byReg = old.k || {}, byBar = old.b || {};
  const prodIdx = new Map(prod.map((x, i) => [x.join('\u0001'), i]));
  const add = (r) => {
    const reg = String(r.REG_NUM || '').trim(); if (!reg) return;
    const row = [String(r.PRDLST_REPORT_NO || '').trim(), String(r.PDT_NM || '').trim(), String(r.BRNCH_NM || '').trim(), String(r.FOOD_TYPE || '').trim()];
    const key = row.join('\u0001');
    let i = prodIdx.get(key); if (i == null) { i = prod.length; prod.push(row); prodIdx.set(key, i); }
    byReg[reg] = i;
    const bar = String(r.PDT_BARCD || '').replace(/\D/g, ''); if (bar.length >= 8) byBar[bar] = i;
  };
  const filter = FOOD_TYPE ? { FOOD_TYPE } : {};
  let calls = 0, got = 0, note = '';

  // 증분을 7일 넘게 못 받았으면 처음부터 다시 받는다.
  if (st.phase === 'inc' && st.lastInc && st.lastInc < kstDate(6)) { st.phase = 'full'; st.next = 1; console.log('증분 기간(7일)이 지나 전체를 다시 받습니다.'); }

  try {
    if (st.phase !== 'inc') {
      // ── 전체 받기(이어 받기) ──
      st.phase = 'full'; st.next = st.next || 1; st.started = st.started || new Date().toISOString();
      while (calls < MAX_CALLS) {
        const { total, rows } = await call(st.next, st.next + ROWS - 1, filter); calls++;
        st.total = total;
        if (calls === 1 && st.next === 1 && total === 0 && FOOD_TYPE) {
          // 식품구분 값이 다를 수 있으므로, 거르지 않고 한 쪽을 받아 어떤 값이 있는지 기록에 남긴다.
          const probe = await call(1, ROWS, {}); calls++;
          const kinds = {}; probe.rows.forEach((r) => { kinds[r.FOOD_TYPE] = (kinds[r.FOOD_TYPE] || 0) + 1; });
          note = `식품구분 '${FOOD_TYPE}'으로 찾은 자료가 없습니다. 전체 ${probe.total.toLocaleString()}건 중 앞 ${probe.rows.length}건의 식품구분: ${JSON.stringify(kinds)}. 이 기록을 알려 주시면 맞춰 드리겠습니다.`;
          break;
        }
        rows.forEach(add); got += rows.length;
        st.next += ROWS;
        if (st.next > total || !rows.length) { st.phase = 'inc'; st.completed = new Date().toISOString(); st.lastInc = kstDate(0); st.next = 1; break; }
        await sleep(300);
      }
    } else if (st.lastInc !== kstDate(0)) {
      // ── 증분 받기: 이틀 전부터 바뀐 자료 ──
      const since = kstDate(2); let s = 1, total = Infinity;
      while (s <= total && calls < MAX_CALLS) {
        const r = await call(s, s + ROWS - 1, { ...filter, CHNG_DT: since }); calls++;
        total = r.total; r.rows.forEach(add); got += r.rows.length; s += ROWS;
        if (!r.rows.length) break;
        await sleep(300);
      }
      if (s > total || total === 0) st.lastInc = kstDate(0);
    } else {
      note = '오늘 증분은 이미 받았습니다.';
    }
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    note = `중간에 멈춤(다음 실행에서 이어 받음): ${e.message}`;
  }

  st.updated = new Date().toISOString(); st.foodType = FOOD_TYPE; st.products = prod.length; st.regNums = Object.keys(byReg).length; st.barcodes = Object.keys(byBar).length;
  await writeFile(DATA_FILE, JSON.stringify({ v: 1, updated: st.updated, p: prod, k: byReg, b: byBar }));
  await writeFile(STATE_FILE, JSON.stringify(st, null, 2));
  const prog = st.phase === 'full' && st.total ? ` · 전체 받기 ${Math.min(st.next - 1, st.total).toLocaleString()}/${st.total.toLocaleString()}건` : '';
  console.log(`이력추적: 호출 ${calls}회, 받은 행 ${got.toLocaleString()}건, 제품 ${prod.length.toLocaleString()}개, 등록번호 ${st.regNums.toLocaleString()}개, 바코드 ${st.barcodes.toLocaleString()}개 (${st.phase === 'inc' ? '증분 단계' : '전체 받기 단계'}${prog})${note ? ' — ' + note : ''}`);
}
main().catch((e) => { console.error(e.message); process.exit(1); });
