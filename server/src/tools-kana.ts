/**
 * MCP 工具：**`sv_kanji_to_kana`** —— 日语歌词 汉字 → 假名（完全离线，不依赖宿主）。
 *
 * 用户 2026-12-15 定：用 **kuroshiro + kuromoji**，另支持带 ruby 注音的 HTML（最准）。
 * 背景（2026-12-11 Georgette Me, Georgette You 实测）：
 *   · 带 ruby 的 HTML（萌娘百科）有 `<ruby><rb>白銀</rb><rt>はくぎん</rt></ruby>`，直接取 rt 最准；
 *   · 同一段 HTML 里不同声部用 `title="Doloris"` / `title="Oblivionis"` 区分 —— 只填主唱的行，
 *     和声（everlastin' / darlin'）不填；用 singer 过滤。
 *   · 纯文本走 kuroshiro：个别读音与歌词不同（手繰り→てぐり、妊る 不转换）⇒ readings 覆盖。
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { toKana, rubyHtmlToKana, hasRubyHtml } from "./lyric/kana.js";

export function registerKanaTools(server: McpServer): void {
  const json = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v, null, 2) }] });

  server.tool(
    "sv_kanji_to_kana",
    "**日语歌词 汉字 → 假名**（离线，不需要宿主在线）。两种输入：① 带 ruby 注音的 HTML（萌娘百科/VCPedia 等）" +
      "→ 直接取 `<ruby><rb>漢字</rb><rt>かな</rt></ruby>` 里的假名，**最准**；给 `singer` 时只取 `title=\"…\"` 为该声部的 span" +
      "（萌娘百科：`Doloris` 主唱 / `Oblivionis` 和声——只填主唱，和声不填）。" +
      "② 纯文本 → **kuroshiro + kuromoji** 形态素词典读音；个别读音和歌词不同时用 `readings` 覆盖" +
      "（例：`[[\"手繰り\",\"たぐり\"],[\"妊る\",\"みごもる\"]]`）。" +
      "返回按行拆好的假名文本（`kana` 整段 + `lines` 数组）。",
    {
      text: z.string().min(1).describe("歌词文本，或带 <ruby><rb>漢字</rb><rt>かな</rt></ruby> 的 HTML 片段"),
      singer: z.string().optional().describe("ruby HTML 时只取 title=\"…\" 为该值的 span（萌娘百科：Doloris 主唱 / Oblivionis 和声）"),
      to: z.enum(["hiragana", "katakana", "romaji"]).optional().describe("kuroshiro 输出形式（默认 hiragana）"),
      mode: z.enum(["normal", "spaced", "okurigana", "furigana"]).optional().describe("kuroshiro 模式（默认 normal）"),
      readings: z
        .array(z.array(z.string()).length(2))
        .optional()
        .describe("读音覆盖：[[词, 假名], …] —— 只对纯文本路径生效，按词长降序替换"),
    },
    async (args) => {
      try {
        if (hasRubyHtml(args.text)) {
          const r = rubyHtmlToKana(args.text, args.singer);
          return json({
            ok: r.ok,
            source: "ruby-html",
            kana: r.kana,
            lines: r.lines,
            skippedLines: r.skippedLines,
            ...(r.ok ? {} : { error: "没有找到 ruby 注音（或 singer 过滤后为空）" }),
          });
        }
        // ⚠️ 不能用 z.tuple：zod-to-json-schema 会生成 draft-7 的「元组」`items: [ {...}, {...} ]`，
        //   而 DSH 的 schema 校验器只认 `items` 是 schema 对象（boolean/object）⇒ 整轮报
        //   `Invalid schema for function 'mcp__sv__sv_kanji_to_kana': at '/properties/readings/items/items'`
        //   （2026-12-16 真机）。改用「数组的数组 + length(2)」。
        const readings = args.readings?.map((p) => [p[0] ?? "", p[1] ?? ""] as [string, string]);
        const r = await toKana(args.text, { to: args.to, mode: args.mode, readings });
        return json({ ok: true, source: "kuroshiro", kana: r.kana, lines: r.lines });
      } catch (e) {
        return json({ ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    },
  );
}
