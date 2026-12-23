/**
 * MCP 工具：**`audio_analyze`** —— 把音频（整首歌 / SV 分轨）**直接**交给原生支持音频输入的模型。
 *
 * 2026-12-17 用户定：DSH 的 seam 还没有 audio content block（dsh-llm 的 ContentBlockMap 只有
 * text/image/file…；pi-ai 的 ModelInputModality 也只有 text|image）⇒ 先走**我们自己的 MCP 工具**，
 * 不动 DSH 内核：工具拿到文件 → 直接调厂商的「原生音频理解」端点 → 返回文字，模型通过 tool 结果"听"到内容。
 *
 * 两家 wire 形状（2026-12 查文档）：
 *   · OpenAI Responses API（gpt-6.3-astra）：
 *       POST /v1/responses  { model, input:[{role:'user', content:[ {type:'input_text',text}, {type:'input_audio', audio_url:'data:audio/mpeg;base64,…'} ]}] }
 *       → 输出 output[].content[].type==='output_text'
 *       限制：单段 ≤20 分钟；data URL ≤ 50 MiB（含前缀）；格式 wav/mp3/m4a/webm/ogg/pcm
 *   · Gemini generateContent：
 *       POST /v1beta/models/<model>:generateContent  { contents:[{role:'user', parts:[ {text}, {inline_data:{mime_type,data}} ]}] }
 *       → candidates[0].content.parts[].text
 *
 * 分轨：`files` 可以是多个文件（SVDaw 的 SV 分轨 WAV）—— 每个文件前面加一条文字标签（`labels`），
 * 模型能看到"【轨 1 · 人声】…【轨 2 · 和声】…"。
 *
 * 凭据：读 `~/.dsh-akdagent/.credentials.yaml` 的 `refs.OPENAI_API_KEY` / `refs.GEMINI_API_KEY`
 * （或 env `OPENAI_API_KEY` / `GEMINI_API_KEY` / `GOOGLE_API_KEY`）。**绝不回显密钥**。
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** 扩展名 → MIME（OpenAI data URL / Gemini inline_data 的 mime_type 都用它） */
const AUDIO_MIME: Record<string, string> = {
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".mp4": "audio/mp4",
  ".webm": "audio/webm",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/ogg",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  ".aif": "audio/aiff",
  ".aiff": "audio/aiff",
  ".pcm": "audio/pcm",
};

const OPENAI_DEFAULT_MODEL = "gpt-6.3-astra";
const GEMINI_DEFAULT_MODEL = "gemini-4-neon";
const OPENAI_INLINE_MAX = 50 * 1024 * 1024; // data URL 总长 ≤ 50 MiB
const GEMINI_INLINE_MAX = 20 * 1024 * 1024; // Gemini 请求内联上限（旧口径 20MB；Gemini 3+ 256MB，保守取 20MB）

/** 从 `.credentials.yaml` 的 `refs:` 区读一个凭据（不引 yaml 依赖：一个极简解析够用） */
function credFromFile(file: string, name: string): string {
  try {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    let inRefs = false;
    for (const line of lines) {
      const t = line.trim();
      if (/^refs:\s*$/.test(t)) { inRefs = true; continue; }
      if (inRefs && /^[A-Za-z_][\w.-]*:\s*$/.test(t)) { inRefs = false; continue; }
      if (!inRefs) continue;
      const m = t.match(/^([A-Za-z_][\w]*):\s*(.*)$/);
      if (m && m[1] === name) {
        let v = m[2]!.trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
        if (v) return v;
      }
    }
  } catch { /* 读不到就算了 */ }
  return "";
}

function readCredential(name: string): string {
  const env = process.env[name];
  if (env && env.trim()) return env.trim();
  const home = process.env.DSH_HOME || process.env.AKDAGENT_DSH_HOME_DIR || path.join(os.homedir(), ".dsh-akdagent");
  for (const p of [path.join(home, ".credentials.yaml"), path.join(os.homedir(), ".dsh-akdagent", ".credentials.yaml"), path.join(os.homedir(), ".dsh", ".credentials.yaml")]) {
    const v = credFromFile(p, name);
    if (v) return v;
  }
  return "";
}

type AudioPart = { name: string; label: string; mime: string; b64: string; bytes: number };

function loadAudio(file: string, label: string): { ok: true; part: AudioPart } | { ok: false; error: string } {
  try {
    const abs = path.resolve(file);
    if (!fs.existsSync(abs)) return { ok: false, error: `文件不存在：${abs}` };
    const st = fs.statSync(abs);
    if (!st.isFile()) return { ok: false, error: `不是文件：${abs}` };
    const ext = path.extname(abs).toLowerCase();
    const mime = AUDIO_MIME[ext];
    if (!mime) return { ok: false, error: `不支持的音频扩展名 ${ext}（支持：${Object.keys(AUDIO_MIME).join(" ")}）` };
    if (st.size === 0) return { ok: false, error: `空文件：${abs}` };
    if (st.size > GEMINI_INLINE_MAX) return { ok: false, error: `文件太大（${(st.size / 1048576).toFixed(1)} MB）——内联上限 20 MB；先转码/截短（或切成 stem 片段）再试：${abs}` };
    const b64 = fs.readFileSync(abs).toString("base64");
    return { ok: true, part: { name: path.basename(abs), label: label || path.basename(abs), mime, b64, bytes: st.size } };
  } catch (e) {
    return { ok: false, error: (e instanceof Error ? e.message : String(e)) };
  }
}

type Result = { ok: boolean; provider?: string; model?: string; text?: string; usage?: unknown; error?: string; files?: number };

async function callOpenAI(model: string, key: string, parts: AudioPart[], question: string): Promise<Result> {
  const base = (process.env.AKDAGENT_AUDIO_OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");
  const content: unknown[] = [];
  if (question) content.push({ type: "input_text", text: question });
  for (const p of parts) {
    const dataUrl = `data:${p.mime};base64,${p.b64}`;
    if (dataUrl.length > OPENAI_INLINE_MAX) return { ok: false, error: `data URL 超过 50 MiB 上限：${p.name}（${(dataUrl.length / 1048576).toFixed(1)} MiB）` };
    if (parts.length > 1) content.push({ type: "input_text", text: `【${p.label}】` });
    content.push({ type: "input_audio", audio_url: dataUrl });
  }
  const res = await fetch(`${base}/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, input: [{ role: "user", content }] }),
  });
  const txt = await res.text();
  let j: any;
  try { j = JSON.parse(txt); } catch { j = null; }
  if (!res.ok) return { ok: false, error: `OpenAI ${res.status}: ${(j && (j.error?.message || j.message)) || txt.slice(0, 400)}` };
  let out = "";
  if (j) {
    if (typeof j.output_text === "string" && j.output_text) out = j.output_text;
    else if (Array.isArray(j.output)) {
      for (const item of j.output) for (const c of (item && item.content) || []) {
        if (c && (c.type === "output_text" || c.type === "text") && typeof c.text === "string") out += (out ? "\n" : "") + c.text;
      }
    }
  }
  return { ok: true, provider: "openai", model, text: out, usage: j?.usage };
}

async function callGemini(model: string, key: string, parts: AudioPart[], question: string): Promise<Result> {
  const base = (process.env.AKDAGENT_AUDIO_GEMINI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
  const geminiParts: unknown[] = [];
  if (question) geminiParts.push({ text: question });
  for (const p of parts) {
    if (parts.length > 1) geminiParts.push({ text: `【${p.label}】` });
    geminiParts.push({ inline_data: { mime_type: p.mime, data: p.b64 } });
  }
  const res = await fetch(`${base}/models/${encodeURIComponent(model)}:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({ contents: [{ role: "user", parts: geminiParts }] }),
  });
  const txt = await res.text();
  let j: any;
  try { j = JSON.parse(txt); } catch { j = null; }
  if (!res.ok) return { ok: false, error: `Gemini ${res.status}: ${(j && (j.error?.message || j.message)) || txt.slice(0, 400)}` };
  let out = "";
  const cand = j && Array.isArray(j.candidates) ? j.candidates[0] : null;
  for (const p of (cand && cand.content && cand.content.parts) || []) if (p && typeof p.text === "string") out += p.text;
  const blocked = cand && cand.finishReason && cand.finishReason !== "STOP" ? ` (finishReason=${cand.finishReason})` : "";
  return { ok: true, provider: "gemini", model, text: out + blocked, usage: j?.usageMetadata };
}

/** WAV 头解析（仅给 mock / 展示用）：时长 = data 字节数 / (sr·ch·bits/8) */
function wavInfo (buf: Buffer): { sampleRate: number; channels: number; bits: number; durationSec: number } | null {
  try {
    if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return null
    let off = 12
    let fmt: any = null
    let dataSize = 0
    while (off + 8 <= buf.length) {
      const id = buf.toString("ascii", off, off + 4)
      const size = buf.readUInt32LE(off + 4)
      if (id === "fmt ") fmt = { channels: buf.readUInt16LE(off + 10), sampleRate: buf.readUInt32LE(off + 12), bits: buf.readUInt16LE(off + 22) }
      else if (id === "data") { dataSize = Math.min(size, buf.length - off - 8); break }
      off += 8 + size + (size % 2)
    }
    if (!fmt) return null
    const bps = fmt.sampleRate * fmt.channels * (fmt.bits / 8)
    return { ...fmt, durationSec: bps ? dataSize / bps : 0 }
  } catch { return null }
}

/** 🆕 2026-12-17 ·「模拟接口」：不联网、不要 key —— 把收到的音频元数据/标签回显成一段文字。
 *  用途：没有 OPENAI/GEMINI key 时测整条链路（JUCE 壳 → audio-requests → session/prompt → audio_analyze）。 */
function mockAnalyze (parts: AudioPart[], question: string) {
  const lines = parts.map((p) => {
    const buf = Buffer.from(p.b64, "base64")
    const w = wavInfo(buf)
    const info = w ? `${w.durationSec.toFixed(2)}s · ${w.sampleRate} Hz · ${w.channels}ch · ${w.bits}bit` : `${buf.length} bytes`
    return `- ${p.label}  (${p.name}): ${info}`
  })
  const text = `【模拟音频接口 · mock】"听"到 ${parts.length} 条音频：\n` + lines.join("\n") +
    (question ? `\n问题：${question}` : "") + "\n（mock 回复：没有真的模型在听）"
  return { ok: true, provider: "mock", model: "mock-audio-1", text, usage: { input_audio_parts: parts.length } }
}

export function registerAudioTools(server: McpServer): void {
  const json = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v, null, 2) }] });

  server.tool(
    "audio_analyze",
    "**把音频直接交给能听的原生模型**（GPT-6.3 Astra / Gemini）—— 语音、音乐、环境声都能听（不是转写）。" +
      "**支持多条文件 = SV 分轨**：每个文件前会带一条文字标签（labels），模型能看懂「轨 1 / 轨 2 / …」。" +
      "返回模型对音频的文字回答（`{ok, provider, model, text, usage}`）。" +
      "限制：OpenAI inline data URL ≤ 50 MiB、单段 ≤ 20 分钟；Gemini inline ≤ 20 MB。" +
      "凭据：`OPENAI_API_KEY` / `GEMINI_API_KEY`（读 AKDAgent 的 `.credentials.yaml` 或环境变量）。",
    {
      file: z.string().optional().describe("单个音频文件的绝对路径（wav/mp3/m4a/webm/ogg/flac）"),
      files: z.array(z.string()).optional().describe("多个音频文件（例如 SV 分轨：轨 1、轨 2 …）；与 file 可同时给"),
      labels: z.array(z.string()).optional().describe("与 files 一一对应的文字标签（如 '轨 1 · 人声'、'轨 2 · 和声'）"),
      question: z.string().optional().describe("问模型的问题（默认：描述/转写这段音频）"),
      provider: z.enum(["openai", "gemini", "mock"]).optional().describe("openai=GPT-6.3 Astra Responses API · gemini=generateContent inline_data（省略=有哪个 key 用哪个）"),
      model: z.string().optional().describe("模型 id override（默认 openai→gpt-6.3-astra；gemini→gemini-4-neon）"),
    },
    async (args) => {
      try {
        const list: string[] = [];
        if (args.file) list.push(args.file);
        for (const f of args.files || []) list.push(f);
        if (!list.length) return json({ ok: false, error: "要给 file 或 files（至少一个音频文件）" });
        if (list.length > 16) return json({ ok: false, error: "最多 16 条音频（分轨够用了）" });
        const labels = args.labels || [];
        const loaded: AudioPart[] = [];
        for (let i = 0; i < list.length; i++) {
          const r = loadAudio(list[i]!, labels[i] || "");
          if (!r.ok) return json({ ok: false, error: r.error });
          loaded.push(r.part);
        }
        const question = (args.question || "").trim() || "请听这段音频，描述你听到的内容（说话内容、语气、音乐/背景声）；如果是歌曲，请描述演唱、编曲与结构。";
        /* 🆕 模拟接口：provider=mock（或 env AKDAGENT_AUDIO_MOCK=1）⇒ 不联网、不要 key，回显收到的音频元数据 */
        if (args.provider === "mock" || process.env.AKDAGENT_AUDIO_MOCK === "1") {
          return json({ ...mockAnalyze(loaded, question), files: loaded.length, names: loaded.map((p) => p.name) });
        }
        const hasOpenAI = !!readCredential("OPENAI_API_KEY");
        const hasGemini = !!(readCredential("GEMINI_API_KEY") || readCredential("GOOGLE_API_KEY"));
        const provider = args.provider || (hasOpenAI ? "openai" : hasGemini ? "gemini" : "");
        if (!provider) return json({ ok: false, error: "没有 OPENAI_API_KEY / GEMINI_API_KEY —— 先在「设置 → 模型设置」里配一个提供方的 key（或设环境变量）" });
        let r: Result;
        if (provider === "openai") {
          const key = readCredential("OPENAI_API_KEY");
          if (!key) return json({ ok: false, error: "缺 OPENAI_API_KEY" });
          r = await callOpenAI(args.model || process.env.AKDAGENT_AUDIO_OPENAI_MODEL || OPENAI_DEFAULT_MODEL, key, loaded, question);
        } else {
          const key = readCredential("GEMINI_API_KEY") || readCredential("GOOGLE_API_KEY");
          if (!key) return json({ ok: false, error: "缺 GEMINI_API_KEY（或 GOOGLE_API_KEY）" });
          r = await callGemini(args.model || process.env.AKDAGENT_AUDIO_GEMINI_MODEL || GEMINI_DEFAULT_MODEL, key, loaded, question);
        }
        return json({ ...r, files: loaded.length, names: loaded.map((p) => p.name) });
      } catch (e) {
        return json({ ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    },
  );
}
