/**
 * 日语歌词 汉字→假名 的离线自测（跑在编译产物上，**不碰宿主**）
 * 运行：cd server && npm run test:kana
 */
import { toKana, rubyHtmlToKana, hasRubyHtml } from "../dist/lyric/kana.js";

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log("  [ok]   " + name); }
  else { fail++; console.log("  [FAIL] " + name + (extra !== undefined ? "  -> " + JSON.stringify(extra) : "")); }
};

console.log("\n== kuroshiro + kuromoji（纯文本）==");
const r1 = await toKana("白銀の糸を伝い 想い");
ok("白銀 → はくぎん", r1.kana.includes("はくぎんのいとをつたい"), r1.kana);
ok("想い → おもい", r1.kana.includes("おもい"), r1.kana);

const r2 = await toKana("待っているの 太陽から 夜が堕ちてくるのを");
ok("待っている → まっている", r2.kana.startsWith("まっているの"), r2.kana);
ok("太陽 → たいよう / 夜 → よる", r2.kana.includes("たいよう") && r2.kana.includes("よるがおちてくる"), r2.kana);

// readings 覆盖（实测：手繰り→てぐり、妊る 不转换）
const r3 = await toKana("手繰り寄せてた 妊る月", { readings: [["手繰り", "たぐり"], ["妊る", "みごもる"]] });
ok("readings 覆盖 手繰り→たぐり", r3.kana.includes("たぐりよせてた"), r3.kana);
ok("readings 覆盖 妊る→みごもる", r3.kana.includes("みごもる"), r3.kana);

const r4 = await toKana("もつれたまま 踊る Georgette Me, Georgette You まわる");
ok("英文/假名原样保留", r4.kana.includes("Georgette Me, Georgette You"), r4.kana);
ok("踊る → おどる", r4.kana.includes("おどる"), r4.kana);

const r5 = await toKana("白銀の糸を伝い\n想い");
ok("按行返回", r5.lines.length === 2, r5.lines);

console.log("\n== ruby 注音 HTML（最准）==");
const html = `<div class="Lyrics-line"><div class="Lyrics-original" style="color:#6F0000;"><span lang="ja"><span title="Doloris" style="color:#BB9955"><ruby><rb>白銀</rb><rt><span>はくぎん</span></rt></ruby>の<ruby><rb>糸</rb><rt><span>いと</span></rt></ruby>を<ruby><rb>伝</rb><rt><span>つた</span></rt></ruby>い</span></span></div><div class="Lyrics-translated"><span lang="zh">沿着白银色的丝线</span></div></div>
<div class="Lyrics-line"><div class="Lyrics-original" style="color:#6F0000;"><span lang="ja"><span title="Oblivionis" style="color:#7799CC">everlastin' ever.. </span><span title="Doloris" style="color:#BB9955"><ruby><rb>締</rb><rt><span>し</span></rt></ruby>め<ruby><rb>付</rb><rt><span>つ</span></rt></ruby>けて again</span></span></div><div class="Lyrics-translated"><span lang="zh">直到永恒</span></div></div>`;

ok("hasRubyHtml", hasRubyHtml(html) === true);

const rb = rubyHtmlToKana(html, "Doloris");
ok("Doloris：拿到 2 行", rb.lines.length === 2, rb.lines);
ok("Doloris 第 1 行 = はくぎんのいとをつたい", rb.lines[0] === "はくぎんのいとをつたい", rb.lines[0]);
ok("Doloris 第 2 行 不含 everlastin'", !rb.kana.includes("everlastin"), rb.lines[1]);
ok("Doloris 第 2 行 = しめつけて again", rb.lines[1] === "しめつけて again", rb.lines[1]);
ok("不混入中文翻译", !rb.kana.includes("沿着白银色"), rb.kana);

const rbAll = rubyHtmlToKana(html);
ok("不传 singer：和声也进来", rbAll.kana.includes("everlastin"), rbAll.kana);

console.log("\n结果：通过 " + pass + " · 失败 " + fail);
process.exit(fail ? 1 : 0);
