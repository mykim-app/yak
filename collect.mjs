// 식약처 「의약품 제품 허가정보」 API 전체를 받아 검색용 색인(data/drugs.json)을 만든다.
// 주성분 API는 성분명으로 검색하는 기능이 없어서, 전체를 미리 받아 두고 화면에서 찾는 방식을 쓴다.
// 실행: DATA_GO_KR_KEY=발급받은_인증키 node scripts/collect.mjs
import { writeFile, readFile, mkdir, rm } from 'node:fs/promises';
import { ING_DICT } from './ing-dict.mjs';

// 붙여 넣을 때 섞여 들어간 앞뒤 공백·줄바꿈을 없앤다.
const KEY = (process.env.DATA_GO_KR_KEY || '').replace(/\s+/g, '');
const BASE = process.env.API_BASE || 'https://apis.data.go.kr/1471000/DrugPrdtPrmsnInfoService08';
// e약은요: 일반의약품 가운데 실제 공급 실적이 있는 제품 목록 (활용신청을 따로 해야 함, 없으면 건너뜀)
const EASY_BASE = process.env.EASY_BASE || 'https://apis.data.go.kr/1471000/DrbEasyDrugInfoService';
const ROWS = 100;          // 한 번에 받을 수 있는 최대 건수
const PAUSE_MS = 150;      // 초당 호출 제한을 피하기 위한 간격
const KEEP_CANCELLED = process.env.KEEP_CANCELLED === '1';

if (!KEY) {
  console.error('DATA_GO_KR_KEY 환경변수가 없습니다. 공공데이터포털 인증키(Decoding)를 넣어 주세요.');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pick = (o, ...names) => {
  for (const n of names) if (o[n] != null && String(o[n]).trim() !== '') return String(o[n]).trim();
  return '';
};

// 바코드(의약품 표준코드 13자리, 880으로 시작) → 품목번호. 우리집 약장에서 상자 바코드로 제품을 찾는 데 쓴다.
// 항목 이름이 바뀌어도 잡히도록, 바코드 항목이 없으면 문서·사진 항목을 뺀 나머지 값에서 찾는다.
const BAR_FIELDS = ['BAR_CODE', 'BARCODE', 'BAR_CD', 'STD_CD', 'STDR_CODE'];
const BAR = { d: new Map(), q: new Map() }; // d: 의약품, q: 의약외품
function barcodesOf(it) {
  let txt = BAR_FIELDS.map((f) => it[f] ?? '').join(' ');
  if (!/\d{13}/.test(txt)) {
    txt = Object.entries(it)
      .filter(([k, v]) => !/DOC|_DATA$|IMG|URL/i.test(k) && (typeof v === 'string' || typeof v === 'number'))
      .map(([, v]) => v).join(' ');
  }
  return [...new Set((String(txt).match(/(?<!\d)0?880\d{10}(?!\d)/g) || []).map((x) => x.slice(-13)))];
}
const addBar = (map, it, seq) => { if (seq) for (const b of barcodesOf(it)) if (!map.has(b)) map.set(b, seq); };
const QD_SEQS = new Set();

// 인증키가 Encoding 키(%가 들어 있음)이면 그대로, Decoding 키이면 인코딩해서 붙인다.
const keyParam = KEY.includes('%') ? KEY : encodeURIComponent(KEY);

class OptionalSkip extends Error {}

async function fetchPage(op, pageNo, base = BASE, optional = false, rows = ROWS, timeoutMs = 30000, tries = 5) {
  const url = `${base}/${op}?serviceKey=${keyParam}&type=json&numOfRows=${rows}&pageNo=${pageNo}`;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      const text = await res.text();
      let json;
      try { json = JSON.parse(text); } catch { throw new Error(`JSON 아님: ${text.slice(0, 200)}`); }
      const err = json?.OpenAPI_ServiceResponse?.cmmMsgHeader;
      if (err) {
        const fatal = ['SERVICE_KEY_IS_NOT_REGISTERED_ERROR', 'SERVICE_ACCESS_DENIED_ERROR',
          'DEADLINE_HAS_EXPIRED_ERROR', 'LIMITED_NUMBER_OF_SERVICE_REQUESTS_EXCEEDS_ERROR'];
        if (fatal.includes(err.errMsg)) {
          if (optional) throw new OptionalSkip(err.errMsg);
          console.error(`API 오류(재시도하지 않음): ${err.errMsg} ${err.returnAuthMsg || ''}`);
          process.exit(1);
        }
        throw new Error(`${err.errMsg} ${err.returnAuthMsg || ''}`);
      }
      const code = json?.header?.resultCode;
      if (code && code !== '00') throw new Error(`resultCode ${code} ${json?.header?.resultMsg || ''}`);
      const body = json.body || {};
      let items = body.items ?? [];
      if (!Array.isArray(items)) items = items.item ? [].concat(items.item) : [];
      return { total: Number(body.totalCount || 0), items };
    } catch (e) {
      if (e instanceof OptionalSkip) throw e;
      console.warn(`  ${op} ${pageNo}쪽 실패(${attempt}/${tries}): ${e.message}`);
      await sleep(1000 * attempt * attempt);
    }
  }
  throw new Error(`${op} ${pageNo}쪽을 끝내 받지 못했습니다.`);
}

async function fetchAll(op, label, base = BASE, optional = false) {
  const first = await fetchPage(op, 1, base, optional);
  const pages = Math.ceil(first.total / ROWS);
  console.log(`[${label}] 전체 ${first.total.toLocaleString()}건, ${pages}쪽`);
  if (first.items[0]) console.log(`[${label}] 항목 이름: ${Object.keys(first.items[0]).join(', ')}`);
  const all = [...first.items];
  for (let p = 2; p <= pages; p++) {
    await sleep(PAUSE_MS);
    const { items } = await fetchPage(op, p, base, optional);
    all.push(...items);
    if (p % 100 === 0) console.log(`  ${p}/${pages}쪽`);
  }
  // 누락 확인: 받은 건수가 전체 건수와 1% 넘게 차이 나면 중단한다(기존 자료를 망가뜨리지 않도록).
  if (Math.abs(all.length - first.total) > first.total * 0.01) {
    throw new Error(`[${label}] 받은 건수 ${all.length}건이 전체 ${first.total}건과 맞지 않습니다.`);
  }
  return all;
}

// ── 효능·부작용 요약용 ──
const ENT = { nbsp: ' ', lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", middot: '·' };
const unesc = (t) => t.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) =>
  e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : +e.slice(1)) : (ENT[e.toLowerCase()] ?? m));
const clean = (t) => unesc(String(t || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const cdata = (xml) => [...String(xml || '').matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>/g)].map((m) => clean(m[1])).filter(Boolean);
const articles = (xml) => [...String(xml || '').matchAll(/<ARTICLE title="([^"]*)"[^>]*>([\s\S]*?)<\/ARTICLE>/g)]
  .map((m) => ({ title: clean(m[1]), paras: cdata(m[2]) }));
const squash = (t) => String(t || '').replace(/\s+/g, ' ').trim();
function shorten(t, n) {
  t = squash(t);
  if (t.length <= n) return t;
  const cut = t.slice(0, n);
  const at = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('다.'), cut.lastIndexOf(', '));
  return (at > n * 0.5 ? cut.slice(0, at + 1) : cut).trim() + '…';
}
// ── 짧게 줄이기 ──
// 임상시험 설명·통계 문장은 부작용 목록이 아니므로 뺀다.
const META = /임상\s*시험|명의?\s*환자|환자(의|들|에게|에서)|\bn\s*=|투여하였|투여 ?받|위약|대조군|발생률|발생빈도|빈도의 정의|시판\s*후|조사|분석|평가|인과관계|보고되었|관찰되었|나타내었|%/;
const FREQ = /^(매우\s*드물게|매우\s*흔하게|드물게|때때로|자주|흔하게|흔히|간혹|가끔|빈도\s*불명)\s*[:：]?\s*/;
function listItems(txt) {
  return String(txt).replace(/\([^)]*\)|\[[^\]]*\]/g, '').split(/[,，、ㆍ]|\s및\s|\s또는\s|\s(?=(?:매우\s*)?(?:드물게|때때로|자주|흔하게|간혹)\s)/)
    .map((x) => x.trim().replace(FREQ, '').replace(/\s*등(의|이|과|을)?(\s.*)?$/, '').replace(/\s*이\s*(나타날|있을|보고).*$/, '').replace(/[.。\-–\s]+$/, '').trim())
    .filter((x) => x && x !== '매우' && x.length <= 14 && !/[:：;]/.test(x) && !META.test(x) && !/[0-9]{2,}/.test(x) && !/(며|고|다|음|함|됨|것)$/.test(x));
}
function uniq(a) { return [...new Set(a)]; }
// 부작용 문단들 → "소화기계: 구역, 설사 / 신경계: 두통" 또는 "흔한 부작용: …"
function summarizeSE(paras) {
  const text = squash(paras.join(' '));
  if (!text) return '';
  const common = text.match(/(?:가장\s*)?흔(?:한|하게\s*(?:보고된|나타난|발생한))\s*이상반응\s*(?:\([^)]*\)\s*)?(?:은|으로는|으로)\s*([^.]{4,220}?)(?:이었다|였다|이다|이었으며|였으며|으로|등)/);
  if (common) { const it = uniq(listItems(common[1])); if (it.length >= 2) return `흔한 부작용: ${it.slice(0, 6).join(', ')}`; }
  const groups = [];
  for (const seg of text.split(/\s(?=\d+\)\s)|\s(?=\(\d+\)\s)|\s(?=[•·]\s)|\s(?=(?:[가-힣·]{1,10}계|피부|전신|눈|귀|과민증|감염)\s*[:：])/)) {
    const m = seg.replace(/^(\d+\)|\(\d+\)|[•·])\s*/, '').match(/^([가-힣·\s]{1,12}?)\s*[:：]\s*(.+)$/);
    if (!m) continue;
    const label = m[1].trim();
    if (!/(계|피부|전신|눈|귀|기타|과민증|감각기|감염)$/.test(label) || META.test(label)) continue;
    const it = uniq(listItems(m[2])).slice(0, 4);
    if (it.length) groups.push(`${label}: ${it.join(', ')}`);
    if (groups.length >= 4) break;
  }
  if (groups.length) return groups.join(' / ');
  // "…에서 일어난 다른 이상반응 : 관절통, 천식, …" 형태
  const other = [...text.matchAll(/이상반응\s*[:：]\s*([^:：]{4,200})/g)].flatMap((m) => listItems(m[1]));
  if (other.length >= 2) return `보고된 부작용: ${uniq(other).slice(0, 7).join(', ')}`;
  // 마지막 수단: 증상이 쉼표로 나열된 짧은 문장
  const sent = text.split(/(?<=다\.)\s+/).find((x) => !META.test(x) && x.length <= 160 && (x.match(/,/g) || []).length >= 2 && !/할 것|주의/.test(x));
  return sent || '';
}
// e약은요 문장: "…, …, … 등이 나타나는 경우 복용을 즉각 중지…" → 증상만
function summarizeEasySE(t) {
  t = squash(t);
  const m = t.match(/^(.*?)(?:\s*등(?:의)?\s*(?:이|의\s*증상이)?\s*(?:나타나|나타날|생길|있을)|이\s*나타나는\s*경우)/);
  if (m) { const it = uniq(listItems(m[1])); if (it.length) return it.slice(0, 7).join(', ') + (it.length > 7 ? ' 등' : ''); }
  return shorten(t, 130);
}
const cleanEff = (t) => {
  t = squash(t).replace(/^[\s:：○●·•￮\-–]+/, '').replace(/\s[:：]\s/g, ' ').replace(/\s[￮○●•]\s?/g, ' ');
  const first = t.match(/^(.{8,140}?[^0-9]\.)\s/); // 첫 문장이 짧으면 그것만
  return first ? first[1] : shorten(t, 140);
};

// 허가사항 문서에서 효능과 주요 부작용을 짧게 뽑는다.
function fromPermitDoc(it) {
  const eff = cleanEff(cdata(it.EE_DOC_DATA).join(' '));
  const arts = articles(it.NB_DOC_DATA);
  let se = '';
  const adverse = arts.find((a) => /이상반응|부작용/.test(a.title));
  if (adverse) se = summarizeSE(adverse.paras);
  if (!se) {
    const stop = arts.find((a) => /(즉각|즉시)[^.]*중지/.test(a.title));
    if (stop) se = summarizeSE(stop.paras);
  }
  return [eff, shorten(se, 150)];
}
// 조합 번호 → 조각 파일 번호 (화면에서 같은 계산을 한다)
const SHARDS = 128;
const shardOf = (key) => { let h = 5381; for (const ch of key) h = ((h * 33) ^ ch.charCodeAt(0)) >>> 0; return h % SHARDS; };

async function fetchEach(op, label, onItems, conc = 3) {
  const first = await fetchPage(op, 1);
  const pages = Math.ceil(first.total / ROWS);
  console.log(`[${label}] 전체 ${first.total.toLocaleString()}건, ${pages}쪽 (동시 ${conc}개)`);
  onItems(first.items);
  let next = 2, done = 1, skipped = 0;
  await Promise.all(Array.from({ length: conc }, async () => {
    while (next <= pages) {
      const pg = next++;
      await sleep(PAUSE_MS);
      try {
        const { items } = await fetchPage(op, pg, BASE, false, ROWS, 90000, 3);
        onItems(items);
      } catch {
        // 문서가 큰 쪽은 20건씩 나눠 받는다. 그래도 안 되는 부분은 건너뛴다.
        const per = 20, sub = ROWS / per;
        for (let s = 1; s <= sub; s++) {
          try { const { items } = await fetchPage(op, (pg - 1) * sub + s, BASE, false, per, 90000, 3); onItems(items); }
          catch { skipped += per; console.warn(`  ${pg}쪽 일부(${per}건)를 건너뜁니다.`); }
        }
      }
      if (++done % 50 === 0) console.log(`  ${done}/${pages}쪽`);
    }
  }));
  if (skipped) console.warn(`[${label}] 받지 못한 ${skipped}건은 다음 갱신 때 다시 시도합니다.`);
}

// ── 건강기능식품 ──
const HF_BASE = process.env.HF_BASE || 'https://apis.data.go.kr/1471000/HtfsInfoService03';
// 기준규격 문구에서 "원료 : 표시량(20mg/1캡슐)의 80~120%" 같은 줄만 골라 [원료명, 함량]으로 만든다.
function parseHfStandard(txt) {
  const out = [];
  for (let line of String(txt || '').split(/\r?\n|(?=\s[②-⑳]\s?)|(?=\s\d{1,2}\)\s)/)) {
    line = squash(line).replace(/^(?:[①-⑳]|\(\d{1,2}\)|\d{1,2}\s*[.)]|\d{1,2}\s|[가-하]\.)\s*/, '');
    if (!/표시량/.test(line)) continue;
    const m = line.match(/^([^:：]+?)\s*[:：]\s*(.*)$/);
    if (!m) continue;
    let name = m[1].replace(/\(\s*표시량[^)]*\)?.*$/, '').replace(/\((?:mg|g|㎎|μg|㎍|%|mg\/g|CFU\/g|cfu\/g)[^)]*\)/gi, '').replace(/\([^)]*$/, '').replace(/\s*(?:의\s*)?(?:함량|함유량|총량)$/, '')
      .replace(/^(?:[\d\-]+\)|[⑴-⒇]|[ㆍ·•\-])\s*/, '').replace(/^기능성분\s*/, '').replace(/\s*\([^)]*\)/g, ' ').replace(/\s+/g, ' ').replace(/\s*(?:의\s*)?(?:함량|함유량)$/, '').trim();
    if (!name || name.length > 40 || /성상|대장균|세균|납|카드뮴|수은|비소|붕해|잔류|곰팡이|수분|산가|과산화물/.test(name)) continue;
    const a = line.match(/표시량\s*(?:[(:：]\s*[:：]?)?\s*([\d.,]+\s*(?:\([^)]*\))?\s*[A-Za-z㎎㎍µμα-ω%가-힣]*)\s*(?:이상)?\s*\/\s*([^)]+?)\s*\)/);
    const amt = a ? `${a[1]}/${a[2].split('(')[0]}`.replace(/\s+/g, '').replace(/㎎/g, 'mg').replace(/㎍|ug(?=\/)/g, 'μg') : '';
    out.push([name, amt]);
  }
  return out;
}
const HF_SYN = { 셀레늄: '셀렌', 비타민b3: '나이아신' };
const hfKey = (name) => { const k = name.replace(/\s+/g, '').replace(/수$/, '').replace(/와|과|및|,/g, '').toLowerCase(); return HF_SYN[k] || k; };

// 번호(①, (1), 1. 등)와 줄바꿈으로 항목을 나누고, 같은 문장이 되풀이되면 한 번만 남긴다.
function hfItems(t) {
  const seen = new Set(), out = [];
  const groups = String(t || '').split(/(?=\[[^\]\n]{2,40}\])/);
  for (const g of groups) {
    const head = (g.match(/^\[[^\]]{2,40}\]/) || [''])[0];
    const body = g.slice(head.length);
    const items = body.split(/\r?\n|\(\d{1,2}\)|\([가-하]\)|[①-⑳]|[⑴-⒇]|(?:^|\s)\d{1,2}[.)](?!\d)|[ㆍ•]|(?:^|\s)-\s/)
      .map((x) => squash(x).replace(/^[\s·,.:;)]+|[\s,;(]+$/g, '').replace(/^(?:\d{1,2}|[가-하])\s*[.)]\s*/, '')).filter((x) => x.length >= 2);
    items.forEach((x, k) => {
      const key = x.replace(/[^가-힣A-Za-z0-9]/g, '');
      if (!key || seen.has(key)) return;
      seen.add(key); out.push({ text: (k === 0 && head ? head + ' ' : '') + x, specific: !!head });
    });
    if (!items.length && head && !seen.has(head)) { seen.add(head); }
  }
  return out;
}
// 주의사항: 원료별 문구([원료명] …)를 앞에, 모든 제품에 붙는 일반 문구를 뒤에 둔다.
function hfCaution(t) {
  const it = hfItems(t);
  return shorten([...it.filter((x) => x.specific), ...it.filter((x) => !x.specific)].map((x) => x.text).join(' · '), 1000);
}
const hfFunction = (t) => shorten(hfItems(t).map((x) => x.text).join(' · '), 800);

async function collectHealth(stamp) {
  let rows;
  try { rows = await fetchAll('getHtfsItem01', '건강기능식품', HF_BASE, true); }
  catch (e) { console.warn(`건강기능식품 자료를 받지 못해 건너뜁니다(${e.message}). '식품의약품안전처_건강기능식품정보'를 활용신청하면 적용됩니다.`); return null; }
  return buildHealth(rows.map((x) => x.item || x).map((it) => [pick(it, 'STTEMNT_NO'), pick(it, 'PRDUCT'), pick(it, 'ENTRPS'),
    pick(it, 'REGIST_DT'), pick(it, 'SRV_USE'), pick(it, 'MAIN_FNCTN'), pick(it, 'INTAKE_HINT1'), pick(it, 'BASE_STANDARD')]), stamp);
}
async function buildHealth(rows, stamp) {
  const ingIdx = new Map(), ing = [], p = [], info = Array.from({ length: SHARDS }, () => ({}));
  for (const [id, name, company, date, use, fn, hint, std] of rows) {
    if (!id || !name || /원료로\s*사용/.test(use)) continue; // 업체용 원료는 뺀다
    const parts = [];
    for (const [nm, amt] of parseHfStandard(std)) {
      const k = hfKey(nm);
      if (!ingIdx.has(k)) { ingIdx.set(k, ing.length); ing.push(nm); }
      if (!parts.some((x) => x[0] === ingIdx.get(k))) parts.push([ingIdx.get(k), amt]);
    }
    p.push([id, squash(name), squash(company), String(date).slice(0, 8), parts.map((x) => x[0]), parts.map((x) => x[1])]);
    info[shardOf(id)][id] = [hfFunction(fn), shorten(use, 200), hfCaution(hint)];
  }
  await rm('data/hf-info', { recursive: true, force: true });
  await mkdir('data/hf-info', { recursive: true });
  await Promise.all(info.map((o, n) => writeFile(`data/hf-info/${n}.json`, JSON.stringify(o))));
  await writeFile('data/hf.json', JSON.stringify({ v: 1, updated: stamp, ing, p }));
  console.log(`건강기능식품: 제품 ${p.length.toLocaleString()}개, 기능성 원료 ${ing.length.toLocaleString()}종`);
  return p.length;
}

// ── 의약외품 ──
const QD_BASE = process.env.QD_BASE || 'https://apis.data.go.kr/1471000/QdrgPrdtPrmsnInfoService03';
const QD_SHARDS = 64; // 웹 화면 올리기 한도(100개)를 넘지 않게
const qdShard = (k) => shardOf(k) % QD_SHARDS;
// ── 성분 역할: 화면에서 성분에 마우스를 올리거나 누르면 보여 줄 짧은 설명 ──
// 1) 그 성분 하나만 든 의약품의 효능(식약처 e약은요·허가사항)  2) 성분 역할 사전(ing-dict.mjs)
const ROLE_SALT = /(염산염|브롬화수소산염|황산염|말레산염|타르타르산염|인산염|질산염|메실산염|베실산염|푸마르산염|숙신산염|아세트산염|시트르산염|나트륨|칼륨|칼슘|마그네슘|수화물|무수물|\([^)]*\)|\s)+$/;
const roleNorm = (s) => String(s || '').toLowerCase().replace(/\s+/g, '');
const roleBase = (s) => roleNorm(String(s || '').replace(/\([^)]*\)/g, '')).replace(ROLE_SALT, '').replace(ROLE_SALT, '').replace(/^(dl-|l-|d-)/, '');
const DICT_KEYS = Object.keys(ING_DICT).sort((a, b) => b.length - a.length).map((k) => [roleNorm(k), ING_DICT[k]]);
function dictRole(name) { const n = roleNorm(name); const hit = DICT_KEYS.find(([k]) => n.includes(k)); return hit ? hit[1] : ''; }
function roleEff(t) {
  t = squash(t).replace(/^이\s*약은\s*/, '').replace(/에\s*사용합니다\.?$/, '').replace(/^[:：\s]+/, '');
  t = t.replace(/^(?:1\s*[).]|①|가\.)\s*/, '').split(/\s(?:2\s*[).]|②|나\.)\s/)[0]; // 여러 항목이면 첫 항목만
  return shorten(t, 120);
}
async function buildIngRoles(ingList, comboInfo, stamp) {
  const byCode = new Map(), byBase = new Map();
  for (const [key, [eff, , src]] of comboInfo) {
    if (!eff || key.includes(';')) continue;
    const i = +key.split(':')[0], cand = [src, roleEff(eff)];
    const better = (a, b) => !a || b[0] < a[0] || (b[0] === a[0] && b[1].length < a[1].length);
    if (better(byCode.get(i), cand)) byCode.set(i, cand);
    const b = roleBase(ingList[i][1]);
    if (b && better(byBase.get(b), cand)) byBase.set(b, cand);
  }
  const names = new Map(); // 표시 이름 → 코드(없으면 -1)
  ingList.forEach(([, nm], i) => names.set(nm, i));
  try { const q = JSON.parse(await readFile('data/qd.json', 'utf8')); q.ing.forEach((nm) => { if (!names.has(nm)) names.set(nm, -1); }); } catch {}
  const m = {}; let withEff = 0;
  for (const [nm, i] of names) {
    const e = (i >= 0 && byCode.get(i)) || byBase.get(roleBase(nm));
    const eff = e ? e[1] : '';
    const role = dictRole(nm);
    if (!eff && !role) continue;
    if (eff) withEff++;
    m[roleNorm(nm)] = [role, eff];
  }
  await writeFile('data/ing-role.json', JSON.stringify({ v: 1, updated: stamp, m }));
  console.log(`성분 역할: ${Object.keys(m).length.toLocaleString()}종(단일제 효능 ${withEff.toLocaleString()}종)`);
  return Object.keys(m).length;
}

async function collectQuasi(stamp) {
  let rows;
  try { rows = await fetchAll('getQdrgPrdtPrmsnInfoInq03', '의약외품', QD_BASE, true); }
  catch (e) { console.warn(`의약외품 자료를 받지 못해 건너뜁니다(${e.message}). '식품의약품안전처_의약외품 제품 허가정보'를 활용신청하면 적용됩니다.`); return null; }
  return buildQuasi(rows.map((x) => x.item || x), stamp);
}
async function buildQuasi(items, stamp) {
  const ingIdx = new Map(), ing = [], clsIdx = new Map(), cls = [], p = [], info = Array.from({ length: QD_SHARDS }, () => ({}));
  for (const it of items) {
    const seq = pick(it, 'ITEM_SEQ'), name = squash(pick(it, 'ITEM_NAME'));
    const st = pick(it, 'CANCEL_CODE_NAME');
    if (!seq || !name || (st && st !== '정상') || /수출용|삭제요청/.test(name)) continue; // 취소·취하·폐업·수출용·삭제요청 제외
    const c = pick(it, 'CLASS_NO_NAME').replace(/^\[\d+\]\s*/, '') || '기타';
    if (!clsIdx.has(c)) { clsIdx.set(c, cls.length); cls.push(c); }
    const ids = [];
    for (const raw of pick(it, 'MAIN_INGR').split(/,(?![^(]*\))/)) {
      const nm = squash(raw); if (!nm) continue;
      const k = nm.replace(/\([^)]*\)/g, '').replace(/\s+/g, '').toLowerCase(); if (!k) continue;
      if (!ingIdx.has(k)) { ingIdx.set(k, ing.length); ing.push(nm.replace(/\s*\(\d+\)$/, '')); }
      if (!ids.includes(ingIdx.get(k))) ids.push(ingIdx.get(k));
    }
    addBar(BAR.q, it, seq); QD_SEQS.add(seq);
    p.push([seq, name, squash(pick(it, 'ENTP_NAME')), pick(it, 'ITEM_PERMIT_DATE').replace(/\D/g, '').slice(0, 8), clsIdx.get(c), ids]);
    const nb = hfItems(cdata(it.NB_DOC_DATA).join('\n')).map((x) => x.text).filter((x) => x !== '없음');
    info[qdShard(seq)][seq] = [shorten(cdata(it.EE_DOC_DATA).join(' '), 400), shorten(cdata(it.UD_DOC_DATA).join(' '), 300), shorten(nb.join(' · '), 900)];
  }
  await rm('data/qd-info', { recursive: true, force: true });
  await mkdir('data/qd-info', { recursive: true });
  await Promise.all(info.map((o, n) => writeFile(`data/qd-info/${n}.json`, JSON.stringify(o))));
  await writeFile('data/qd.json', JSON.stringify({ v: 1, updated: stamp, cls, ing, p }));
  console.log(`의약외품: 제품 ${p.length.toLocaleString()}개, 성분 ${ing.length.toLocaleString()}종, 분류 ${cls.length}개`);
  return p.length;
}

function normQnt(q) {
  const s = String(q ?? '').trim().replace(/,/g, '');
  if (s === '') return '';
  const n = Number(s);
  return Number.isFinite(n) ? String(Number(n.toPrecision(12))) : s;
}

// 바코드 연결표 저장. 이번에 못 받은 바코드는 지난번 표에서 이어 받는다(제품이 아직 있을 때만).
async function writeBarcodes(drugSeqs, stamp) {
  let old = {};
  try { old = JSON.parse(await readFile('data/barcode.json', 'utf8')); } catch {}
  const merge = (map, prev, valid) => {
    const o = {};
    for (const [b, seq] of Object.entries(prev || {})) if (valid.has(seq)) o[b] = seq;
    for (const [b, seq] of map) if (valid.has(seq)) o[b] = seq;
    return o;
  };
  const d = merge(BAR.d, old.d, drugSeqs);
  const q = merge(BAR.q, old.q, QD_SEQS.size ? QD_SEQS : new Set(Object.values(old.q || {})));
  const nd = Object.keys(d).length, nq = Object.keys(q).length;
  if (!nd && !nq) { console.warn('바코드를 하나도 찾지 못했습니다. API 응답의 바코드 항목 이름을 확인해 주세요. (약장은 이름 검색으로 등록 가능)'); }
  await writeFile('data/barcode.json', JSON.stringify({ v: 1, updated: stamp, d, q }));
  console.log(`바코드: 의약품 ${nd.toLocaleString()}개, 의약외품 ${nq.toLocaleString()}개 (이번에 받은 것 ${BAR.d.size + BAR.q.size}개)`);
  return { drug: nd, quasi: nq };
}

async function main() {
  const t0 = Date.now();
  const list = await fetchAll('getDrugPrdtPrmsnInq08', '제품 목록');
  const mcpn = await fetchAll('getDrugPrdtMcpnDtlInq08', '주성분');
  let supplied = null; // 공급 실적이 있는 일반의약품 품목번호
  const easyText = new Map(); // 품목번호 → [효능, 부작용] (쉬운 말)
  try {
    const easy = await fetchAll('getDrbEasyDrugList', 'e약은요(공급 실적 있는 일반의약품)', EASY_BASE, true);
    supplied = new Set(easy.map((it) => pick(it, 'itemSeq', 'ITEM_SEQ')).filter(Boolean));
    for (const it of easy) {
      const seq = pick(it, 'itemSeq', 'ITEM_SEQ');
      if (seq) easyText.set(seq, [cleanEff(pick(it, 'efcyQesitm')), summarizeEasySE(pick(it, 'seQesitm'))]);
    }
  } catch (e) {
    console.warn(`e약은요 자료를 받지 못해 일반의약품 유통 여부는 표시하지 않습니다(${e.message}). 공공데이터포털에서 '식품의약품안전처_의약품개요정보(e약은요)'를 활용신청하면 적용됩니다.`);
  }

  // 1) 제품 정보 정리
  const products = new Map(); // ITEM_SEQ → 정보
  let cancelled = 0;
  for (const it of list) {
    const seq = pick(it, 'ITEM_SEQ');
    if (!seq) continue;
    addBar(BAR.d, it, seq);
    const cancelName = pick(it, 'CANCEL_NAME');
    const isCancelled = cancelName !== '' && cancelName !== '정상';
    if (isCancelled) cancelled++;
    const kind = pick(it, 'SPCLTY_PBLC', 'ETC_OTC_CODE', 'ETC_OTC_NAME');
    products.set(seq, {
      name: pick(it, 'ITEM_NAME'),
      company: pick(it, 'ENTP_NAME'),
      date: pick(it, 'ITEM_PERMIT_DATE').replace(/\D/g, '').slice(0, 8),
      kind: kind.includes('전문') ? 1 : kind.includes('일반') ? 2 : 0,
      cancelled: isCancelled,
      // 낱알 사진: 식약처 의약품안전나라 사진 주소의 끝부분만 보관
      img: (pick(it, 'BIG_PRDT_IMG_URL').match(/itemImageDownload\/([^/?#\s]+)/) || [])[1] || '',
    });
  }
  if (products.size === 0) throw new Error('제품 목록이 비어 있습니다. 항목 이름(ITEM_SEQ 등)을 확인해 주세요.');

  // 2) 성분 정리 (같은 성분이 총량 순번 때문에 여러 줄 나오는 경우는 하나로 합친다)
  const ingIndex = new Map(); const ingList = [];
  const unitIndex = new Map(); const unitList = [];
  const comp = new Map(); // ITEM_SEQ → Set("성분번호:함량:단위번호")
  for (const r of mcpn) {
    const seq = pick(r, 'ITEM_SEQ');
    const name = pick(r, 'MTRAL_NM');
    const code = pick(r, 'MTRAL_CODE') || name;
    if (!seq || !code) continue;
    if (!ingIndex.has(code)) { ingIndex.set(code, ingList.length); ingList.push([code, name]); }
    const unit = pick(r, 'INGD_UNIT_CD');
    if (!unitIndex.has(unit)) { unitIndex.set(unit, unitList.length); unitList.push(unit); }
    if (!comp.has(seq)) comp.set(seq, new Set());
    comp.get(seq).add(`${ingIndex.get(code)}:${normQnt(pick(r, 'QNT'))}:${unitIndex.get(unit)}`);
    // 목록에 없는 제품은 주성분 쪽 이름으로 채운다.
    if (!products.has(seq)) {
      products.set(seq, { name: pick(r, 'PRDUCT', 'ITEM_NAME'), company: pick(r, 'ENTRPS', 'ENTP_NAME'),
        date: '', kind: 0, cancelled: false });
    }
  }

  // 같은 성분이 함량 있는 줄과 빈 줄로 두 번 들어간 경우 빈 줄은 뺀다.
  for (const set of comp.values()) {
    const withQty = new Set([...set].filter((x) => x.split(':')[1] !== '').map((x) => x.split(':')[0]));
    for (const x of [...set]) { const [i, q] = x.split(':'); if (q === '' && withQty.has(i)) set.delete(x); }
  }

  // 3) 색인 만들기: 성분 정보가 있는 제품만, 기본은 취소·취하 제품 제외
  const p = []; const c = [];
  for (const [seq, info] of products) {
    const set = comp.get(seq);
    if (!set || set.size === 0) continue;
    if (info.cancelled && !KEEP_CANCELLED) continue;
    if (/삭제요청/.test(info.name)) continue; // 이름에 '삭제요청'이 붙은 품목은 뺀다
    const key = [...set].sort((a, b) => {
      const [ai, aq] = a.split(':'); const [bi, bq] = b.split(':');
      return (+ai - +bi) || aq.localeCompare(bq);
    }).join(';');
    // 표시값: 1 = 수출용(국내 판매 안 함), 2 = 공급 실적 확인(e약은요에 있음)
    const flag = (/수출용/.test(info.name) ? 1 : 0) | (supplied && supplied.has(seq) ? 2 : 0);
    p.push([seq, info.name, info.company, info.date, info.kind, flag, info.img || '']);
    c.push(key);
  }

  // 4) 효능·부작용: 같은 성분 조합끼리 하나로 묶어 조각 파일로 저장
  const keyOf = new Map(p.map((row, k) => [row[0], c[k]]));
  const info = new Map(); // 조합 → [효능, 부작용, 출처(1=e약은요, 2=허가사항)]
  const put = (key, eff, se, src) => {
    if (!eff && !se) return;
    const cur = info.get(key);
    const score = (src === 1 ? 4 : 0) + (eff ? 2 : 0) + (se ? 1 : 0);
    if (!cur || score > cur[3]) info.set(key, [eff, se, src, score]);
  };
  for (const [seq, [eff, se]] of easyText) { const k = keyOf.get(seq); if (k) put(k, eff, se, 1); }
  if (process.env.SKIP_DETAIL !== '1') {
    try {
      await fetchEach('getDrugPrdtPrmsnDtlInq08', '허가사항(효능·주의사항)', (items) => {
        for (const it of items) {
          addBar(BAR.d, it, pick(it, 'ITEM_SEQ'));
          const k = keyOf.get(pick(it, 'ITEM_SEQ'));
          if (!k) continue;
          const [eff, se] = fromPermitDoc(it);
          put(k, eff, se, 2);
        }
      });
    } catch (e) {
      console.warn(`허가사항을 끝까지 받지 못했습니다(${e.message}). 받은 만큼만 저장합니다.`);
    }
  }
  await rm('data/info', { recursive: true, force: true });
  await mkdir('data/info', { recursive: true });
  const shards = Array.from({ length: SHARDS }, () => ({}));
  for (const [k, [eff, se, src]] of info) shards[shardOf(k)][k] = [eff, se, src];
  await Promise.all(shards.map((o, n) => writeFile(`data/info/${n}.json`, JSON.stringify(o))));
  console.log(`효능·부작용: 성분 조합 ${info.size.toLocaleString()}개`);

  const hfCount = await collectHealth(new Date().toISOString());
  const qdCount = await collectQuasi(new Date().toISOString());
  const roleCount = await buildIngRoles(ingList, info, new Date().toISOString());
  const out = { v: 3, updated: new Date().toISOString(), hf: !!hfCount, qd: !!qdCount, otcSupply: !!supplied, ing: ingList, units: unitList, p, c };
  await mkdir('data', { recursive: true });
  await writeFile('data/drugs.json', JSON.stringify(out));
  const bars = await writeBarcodes(new Set(p.map((x) => x[0])), out.updated);
  await writeFile('data/meta.json', JSON.stringify({
    updated: out.updated, products: p.length, ingredients: ingList.length,
    sourceList: list.length, sourceIngredientRows: mcpn.length, cancelledExcluded: KEEP_CANCELLED ? 0 : cancelled, otcSupplied: supplied ? supplied.size : null, infoCombos: info.size, ingRoles: roleCount, barcodes: bars,
  }, null, 2));
  console.log(`완료: 제품 ${p.length.toLocaleString()}개, 성분 ${ingList.length.toLocaleString()}종, ${((Date.now() - t0) / 60000).toFixed(1)}분`);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
