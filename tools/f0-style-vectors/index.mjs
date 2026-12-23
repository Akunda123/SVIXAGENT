// ESM entry for f0-style-vectors (re-exports the CommonJS module).
import mod from './index.js';

export const { STYLES, F0_STYLE_DIM, getF0Style, styleMap, dot, norm, cosine, cosineMatrix, nearest } = mod;

export default mod;
