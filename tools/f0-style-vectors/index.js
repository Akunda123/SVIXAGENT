'use strict';

/**
 * f0-style-vectors — 风格 → F0 的固定风格向量（32 × f32）。
 *
 * 只保留「风格」这一层：数据在 ./f0_style_vectors.json：{ "<风格>": number[32] }。
 * 这张向量是 F0 网络 `style` 通道（32 路）的固定条件。
 */

const data = require('./f0_style_vectors.json');

const STYLES = Object.keys(data); // 10 个风格（键序 = 下拉顺序；2026-12-23 新增「流行抒情」在最后）
const F0_STYLE_DIM = 32;

/** 风格 → 32 维向量（拷贝）。未知风格抛错。 */
function getF0Style(style) {
  if (!Object.prototype.hasOwnProperty.call(data, style)) {
    throw new Error('f0-style-vectors: unknown style: ' + String(style));
  }
  return data[style].slice();
}

/** 全部风格 → number[32]（拷贝）。 */
function styleMap() {
  const out = {};
  for (const s of STYLES) out[s] = data[s].slice();
  return out;
}

function dot(a, b) {
  if (a.length !== b.length) throw new Error('f0-style-vectors: length mismatch');
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function norm(a) {
  return Math.sqrt(dot(a, a));
}

function cosine(a, b) {
  const na = norm(a), nb = norm(b);
  if (na === 0 || nb === 0) return NaN;
  return dot(a, b) / (na * nb);
}

/** 所有风格之间的余弦相似度矩阵。 */
function cosineMatrix() {
  const styles = STYLES.slice();
  const matrix = styles.map((a) => styles.map((b) => cosine(data[a], data[b])));
  return { styles, matrix };
}

/** 与给定风格余弦最近的 k 个其他风格。 */
function nearest(style, k = 3) {
  const target = getF0Style(style);
  return STYLES
    .filter((s) => s !== style)
    .map((s) => ({ style: s, cosine: cosine(target, data[s]) }))
    .sort((x, y) => y.cosine - x.cosine)
    .slice(0, k);
}

module.exports = {
  STYLES,
  F0_STYLE_DIM,
  getF0Style,
  styleMap,
  dot,
  norm,
  cosine,
  cosineMatrix,
  nearest,
};
