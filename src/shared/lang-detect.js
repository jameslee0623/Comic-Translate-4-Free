// Script-based source-language detection for the 'auto' source setting.
//
// Baberu reads Japanese, English, and both Chineses with a single model, so
// detection runs on the OCR'd text — no extra model or download. Heuristics:
//   hiragana/katakana present -> Japanese (kana never appears in Chinese)
//   hangul present -> Korean (Hayai OCR; explicit ko source, or auto text)
//   CJK ideographs -> Chinese; Simplified vs Traditional by a vote over
//     common distinctive characters (国/國, 语/語, …). Short texts with no
//     distinctive chars are genuinely ambiguous -> null.
//   Latin letters only -> English
// detectPageLang takes a majority vote across blocks. Ties break by
// script specificity (Tier 2, audit L6 — a tied Chinese page used to
// fall back to Japanese); only an all-null page returns null (the
// caller falls back to Japanese, the old default).

const KANA_RE = /[぀-ヿㇰ-ㇿ]/;
const HANGUL_RE = /[가-힯]/;
const CJK_RE = /[一-鿿]/;
const LATIN_RE = /[A-Za-z]/;

// Common characters that only exist in one variant. Kept short on purpose —
// this is a vote, not a dictionary; manga dialogue is full of these.
// NOTE: characters that are also standard Japanese shinjitai (国 学 会 …)
// are deliberately excluded — a kanji-only Japanese bubble with no kana
// would otherwise misdetect as zh-CN. Ambiguous -> null -> Japanese fallback.
// Characters valid in BOTH variants are excluded too （只 只有/只是， 于， 占
// 占卜， 郁， 吁 氣喘吁吁， 伙 伙食， 藉）: the translators' wrong-language
// guard condemns on these counts, and one shared character in a short
// correct bubble （只有我一個人） must never read as wrong-variant evidence
// (re-audit 2026-12-14 H1).
// Round 3 (re-audit M1): the highest-frequency Simplified-only chars
// were missing （个没过来给错钱谢请谁吗经变见关样类边处…), so short
// Simplified bubbles scored 0-1 and slipped the guard's margin rule.
// Added chars are all genuinely not Traditional and not standard
// Japanese shinjitai (same exclusions as above: 国/学/会/写/声/点/着/
// 内/楼/静/脚/医/湿/担/旧/画 stay out; 后/干/里/丑/咸 stay out as
// valid Traditional). TRAD_ONLY gained the counterparts of the added
// chars (plus 語, missing entirely): the batch-sum margin compares
// totals, so uncounted Traditional evidence would condemn correct
// Traditional pages carrying minor Simplified signage.
const SIMP_ONLY = '语们汉发对时实让认识这进远运门问间现义为龙龟凤华专业东丝买乱争云产亲计议热爱车丽书卖头坏环还获机鸡积极际继价艰舰阶节洁结紧锦惊镜纠举剧据卷开颗夸块怀汇划娇骄搅轿较秸仅谨么亿从达带单导敌递淀电动斗独读吨夺儿叶忆异阴饮隐应营赢拥优忧邮犹游诱逾鱼渔娱屿愈欲狱预驭鸳渊辕园员圆缘愿约跃钥岳粤悦阅郧匀陨蕴酝晕韵杂灾载攒暂赞赃凿枣责择则泽贼赠扎轧闸栅诈斋债毡粘盏斩辗崭栈战绽张涨帐账胀赵蛰辙锗贞针侦诊镇阵挣睁征狰帧郑证织职执纸志掷致帜制质钟终种肿众轴皱骤猪诸诛烛瞩嘱贮驻砖转赚桩庄装妆壮状锥赘坠缀谆准浊兹咨资渍踪骤综总纵邹诅组钻说话听讲讨论译记个没过来给错钱觉乐欢难该谢请题课试脸伤药馆饭饿饱梦迟长帅强轻软凉脏净闹泪吓顾护帮杀输赶挡拦抢骗骂捡寻决选变续备败简复戏视响报笔词谈诉经刚吗谁样类边处墙桥飞银贵场务队团领军恶聪疯懒胆严细虚贫穷贱闲鲜红蓝绿弯宽浅满双师妈恋婴气风雾阳树鸟猫马鸭汤盐酱苹饼裤袜伞剑枪弹术胜骑险奖励宝传陆岛乡称闻页习练绩数号礼财关见虽并连几确许却宁厌兴无痒侧顶滩码铁钢赛规烧疗葱虾饺围项柜盘锅调灵兽绝击级属毁灭农邻统';
const TRAD_ONLY = '國學們漢發對實讓這義為龍龜鳳華萬與專業東絲買亂爭雲產點麗賣壞環還會獲雞積極繼價艱艦階潔結緊錦盡驚鏡糾舊舉劇據捲顆誇塊懷匯夥劃嬌驕攪轎較稭僅謹麼億從達帶單當黨燈敵遞澱電鬥獨讀噸奪墮兒葉憶異陰隱應營贏擁憂郵猶誘於餘踰魚漁娛嶼鬱籲癒慾獄譽預馭鴛淵轅園圓緣願約躍鑰嶽粵悅閱鄖勻隕蘊醞暈韻雜災攢贊贓鑿棗責擇則澤賊贈紮軋閘柵詐齋債氈黏盞輾嶄棧佔戰綻張漲帳賬脹趙蟄轍鍺貞針偵診陣掙睜徵猙幀鄭證織隻誌擲緻幟製滯鐘終腫眾軸皺晝驟豬誅燭矚囑貯駐磚轉賺樁莊裝妝壯狀錐贅墜綴諄準濁茲諮資漬蹤驟綜總縱鄒詛鑽說話聽講討論譯個沒過來給錯錢覺樂歡難該謝請題課試臉傷藥館飯餓飽夢遲長帥強輕軟涼髒淨鬧淚嚇顧護幫殺輸趕擋攔搶騙罵撿尋決選變續備敗簡複戲視響報筆詞談訴經剛嗎誰樣類邊處牆橋飛銀貴場務隊團領軍惡聰瘋懶膽嚴細虛貧窮賤閒鮮紅藍綠彎寬淺滿雙師媽戀嬰氣風霧陽樹鳥貓馬鴨湯鹽醬蘋餅褲襪傘劍槍彈術勝騎險獎勵寶傳陸島鄉稱聞頁習練績數號禮財關見雖並連幾確許卻寧厭興無癢側頂灘碼鐵鋼賽規燒療蔥蝦餃圍項櫃盤鍋調靈獸絕擊級屬毀滅農鄰統語';

// Distinctive-character counts for one text: how many Simplified-only vs
// Traditional-only characters it carries. Shared with the translators'
// wrong-language guard, which rejects output only on positive evidence:
// at least two distinctive characters of the other variant, outnumbering
// the target variant's. One character — retained name, signage, a list
// imperfection — is never enough to condemn a bubble.
export function chineseVariantCounts(text) {
  let simp = 0, trad = 0;
  for (const ch of String(text || '')) {
    if (SIMP_ONLY.includes(ch)) simp++;
    else if (TRAD_ONLY.includes(ch)) trad++;
  }
  return { simp, trad };
}

// One block of OCR text -> 'ja' | 'en' | 'zh-CN' | 'zh-TW' | 'ko' | null.
export function detectBlockLang(text) {
  if (!text || !text.trim()) return null;
  // Hangul majority wins over stray kana: Hayai garble on Korean
  // system/SFX boxes mixes kana into mostly-Hangul text (2026-12-22
  // real test), and that block is still Korean. Pure kana = Japanese.
  const hangul = (text.match(/[가-힯]/g) || []).length;
  const kana = (text.match(/[぀-ヿㇰ-ㇿ]/g) || []).length;
  if (hangul && hangul >= kana) return 'ko';
  if (kana) return 'ja';
  if (CJK_RE.test(text)) {
    const { simp: s, trad: t } = chineseVariantCounts(text);
    // No distinctive chars: genuinely ambiguous (could be kanji-only
    // Japanese) — let the caller fall back.
    if (!s && !t) return null;
    return s >= t ? 'zh-CN' : 'zh-TW';
  }
  if (LATIN_RE.test(text)) return 'en';
  return null;
}

// Majority vote across a page's blocks. All-null -> null.
// Tie-breaking (Tier 2, audit L6): a tie used to return null and the
// caller treated the page as Japanese — wrong script family for a
// short Chinese page voting 1x zh-CN vs 1x zh-TW, or 1x zh vs 1x en.
// Break ties by script specificity, most specific evidence first:
// kana occurs only in Japanese, distinctive CJK variant characters
// only in Chinese, while Latin (names, SFX, signage) occurs on pages
// of every language. So ja beats zh/en, zh beats en. A zh-CN/zh-TW
// tie goes to the variant with more distinctive characters summed
// over the whole page (the block vote discards the counts); a still-
// equal sum follows detectBlockLang's own s >= t rule (zh-CN).
export function detectPageLang(texts) {
  const votes = { ja: 0, en: 0, 'zh-CN': 0, 'zh-TW': 0, ko: 0 };
  let simpTotal = 0, tradTotal = 0;
  for (const t of texts || []) {
    const l = detectBlockLang(t);
    if (l) votes[l]++;
    const { simp, trad } = chineseVariantCounts(t);
    simpTotal += simp; tradTotal += trad;
  }
  const bestN = Math.max(...Object.values(votes));
  if (!bestN) return null;
  const tied = Object.keys(votes).filter(l => votes[l] === bestN);
  if (tied.length === 1) return tied[0];
  if (tied.includes('ko')) return 'ko'; // hangul only Korean; kana can be Hayai garble
  if (tied.includes('ja')) return 'ja';
  const zhTied = tied.filter(l => l === 'zh-CN' || l === 'zh-TW');
  if (zhTied.length === 2) return simpTotal >= tradTotal ? 'zh-CN' : 'zh-TW';
  if (zhTied.length === 1) return zhTied[0];
  return null;
}
