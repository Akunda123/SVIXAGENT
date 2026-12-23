/**
 * 日语歌词：**汉字 → 假名**（离线；用户 2026-12-15 定）。
 *
 * 两条路：
 *  ① `rubyHtmlToKana(html, singer?)` —— 带 ruby 注音的 HTML（萌娘百科 / VCPedia 等）
 *     直接取 `<ruby><rb>漢字</rb><rt>かな</rt></ruby>` 的 `<rt>` 假名 —— **最准**（注音是人写的）。
 *     · 只取 `class="Lyrics-original"` 块（别把中文翻译也混进来）
 *     · `singer` 给定时只取 `title="声部名"` 的 `<span>`（萌娘百科：`Doloris` 主唱 / `Oblivionis` 和声——
 *       2026-12-11 实测漏掉「締め付けて again」「離れぬように」就是没按声部过滤）
 *     · 保留行结构（按 `Lyrics-line` 分块），行间空行原样跳过
 *  ② `toKana(text, {to, mode, readings})` —— 纯文本 → **kuroshiro + kuromoji**（形态素词典读音）。
 *     · 词典读音个别与歌词不同（2026-12-15 实测：手繰り→てぐり（唱 たぐり）、妊る 不转换（唱 みごもる））
 *       ⇒ 用 `readings: [["手繰り","たぐり"],["妊る","みごもる"]]` 覆盖
 *     · 英文/假名原样保留（kuroshiro 不会动它们）
 *
 * ⚠️ 懒加载：kuroshiro 首次 init 要读 kuromoji 词典（约 20 MB 磁盘，约 1~2 秒），
 *    所以不放在模块顶层 import —— 不用这个工具时不影响服务启动。
 */
export type KanaTarget = "hiragana" | "katakana" | "romaji";
export type KanaMode = "normal" | "spaced" | "okurigana" | "furigana";

export interface KanaOptions {
  to?: KanaTarget;
  mode?: KanaMode;
  readings?: [string, string][];
}

/** 读覆盖对：按词长降序替换（避免短词先吃掉长词的一部分） */
export function applyReadings(text: string, readings?: [string, string][]): string {
  if (!readings || readings.length === 0) return text;
  let out = text;
  for (const [word, kana] of [...readings].filter((p) => p[0] && p[1]).sort((a, b) => b[0].length - a[0].length)) {
    out = out.split(word).join(kana);
  }
  return out;
}

type KuroshiroLike = { convert: (text: string, opts?: Record<string, unknown>) => Promise<string> };
let kuroshiroPromise: Promise<KuroshiroLike> | null = null;

async function getKuroshiro(): Promise<KuroshiroLike> {
  if (!kuroshiroPromise) {
    kuroshiroPromise = (async () => {
      const kMod: any = await import("kuroshiro");
      const Kuroshiro = kMod.default ?? kMod;
      const aMod: any = await import("kuroshiro-analyzer-kuromoji");
      const KuromojiAnalyzer = aMod.default ?? aMod;
      const k = new Kuroshiro();
      await k.init(new KuromojiAnalyzer());
      return k as KuroshiroLike;
    })();
  }
  return kuroshiroPromise;
}

/** 行规范化：去行首尾空白、行内连续空白压成一个空格（不动假名/英文/标点） */
export function normalizeKanaLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.replace(/[ \t\u3000]+/g, " ").trim())
    .filter(Boolean);
}

/** 纯文本 → 假名（kuroshiro + kuromoji） */
export async function toKana(text: string, opts: KanaOptions = {}): Promise<{ kana: string; lines: string[] }> {
  const source = applyReadings(text, opts.readings);
  const k = await getKuroshiro();
  const kana = await k.convert(source, { to: opts.to ?? "hiragana", mode: opts.mode ?? "normal" });
  return { kana, lines: normalizeKanaLines(kana) };
}

/* ───────────────────────── ruby HTML 解析 ───────────────────────── */

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'", nbsp: " " };
function decodeEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, e) => {
    if (e.startsWith("#x") || e.startsWith("#X")) return String.fromCodePoint(parseInt(e.slice(2), 16));
    if (e.startsWith("#")) return String.fromCodePoint(parseInt(e.slice(1), 10));
    return ENTITIES[e] ?? m;
  });
}

/** 从 fragment 里找出 `<span ... title="<value>" ...>…</span>` 的内容（按 span 深度匹配，能处理嵌套的 rt span） */
export function innerSpanBlocks(fragment: string, attr: "title" | "lang" = "title", value?: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<span[^>]*\\b${attr}="([^"]*)"[^>]*>`, "gi");
  let m: RegExpExecArray | null;
  while ((m = re.exec(fragment))) {
    if (value !== undefined && m[1] !== value) continue;
    const start = m.index + m[0].length;
    let depth = 1;
    let i = start;
    while (i < fragment.length && depth > 0) {
      const nextOpen = fragment.indexOf("<span", i);
      const nextClose = fragment.indexOf("</span>", i);
      if (nextClose < 0) break;
      if (nextOpen >= 0 && nextOpen < nextClose) {
        depth++;
        i = nextOpen + 5;
      } else {
        depth--;
        i = nextClose + 7;
      }
    }
    if (depth === 0) out.push(fragment.slice(start, i - 7));
  }
  return out;
}

/** ruby 片段 → 假名文本（<ruby><rb>…</rb><rt>かな</rt></ruby> → かな；无 rt 时退回原文） */
export function rubyToKanaFragment(fragment: string): string {
  let s = fragment.replace(/<ruby[^>]*>([\s\S]*?)<\/ruby>/gi, (_m, inner: string) => {
    const rt = inner.match(/<rt[^>]*>([\s\S]*?)<\/rt>/i);
    return rt ? rt[1].replace(/<[^>]*>/g, "") : inner;
  });
  s = s.replace(/<[^>]*>/g, "");
  s = decodeEntities(s);
  return s;
}

export interface RubyParseResult {
  ok: boolean;
  kana: string;
  lines: string[];
  skippedLines: number;
}

/**
 * ruby 注音 HTML → 假名。
 * @param html  含 `<div class="Lyrics-line">…<div class="Lyrics-original">…` 的片段
 * @param singer 只取 `title="<singer>"` 的 span（可选）
 */
export function rubyHtmlToKana(html: string, singer?: string): RubyParseResult {
  const chunks = html.split(/<div[^>]*class="[^"]*Lyrics-line[^"]*"[^>]*>/i).slice(1);
  const lines: string[] = [];
  let skippedLines = 0;
  for (const chunk of chunks) {
    // 只取原文块（别把中文翻译混进来）
    let fragment = chunk;
    const om = chunk.match(/class="Lyrics-original"[^>]*>([\s\S]*?)<\/div>/i);
    if (om) fragment = om[1];
    else fragment = fragment.replace(/<div[^>]*class="[^"]*Lyrics-translated[^"]*"[^>]*>[\s\S]*$/i, "");
    if (singer) {
      const blocks = innerSpanBlocks(fragment, "title", singer);
      if (blocks.length === 0) {
        // 可能这一行没有该声部（空行/和声行）—— 跳过
        skippedLines++;
        continue;
      }
      fragment = blocks.join("");
    }
    let s = rubyToKanaFragment(fragment);
    s = s.replace(/[ \t\u3000]+/g, " ").trim();
    if (!s) continue;
    lines.push(s);
  }
  return { ok: lines.length > 0, kana: lines.join("\n"), lines, skippedLines };
}

/** 供测试/调用方：判断一段文本是不是带 ruby 的 HTML */
export function hasRubyHtml(text: string): boolean {
  return /<ruby[\s>]/i.test(text);
}
