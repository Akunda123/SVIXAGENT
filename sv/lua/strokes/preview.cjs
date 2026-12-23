// 把笔画数据栅格化成字符画，用来自查"画出来到底像不像"（不碰宿主）
// 用法：node preview.cjs <strokes.json> [cols] [rows]
const fs = require('fs');
const f = process.argv[2];
const COLS = Number(process.argv[3] || 64);
const ROWS = Number(process.argv[4] || 26);
const strokes = JSON.parse(fs.readFileSync(f, 'utf8'));
const grid = Array.from({ length: ROWS }, () => new Array(COLS).fill(' '));
const plot = (x, y, ch) => {
  const c = Math.round(x * (COLS - 1));
  const r = Math.round((1 - y) * (ROWS - 1));   // y 向上 ⇒ 行号翻转
  if (c >= 0 && c < COLS && r >= 0 && r < ROWS) grid[r][c] = ch;
};
strokes.forEach((st, si) => {
  const ch = String.fromCharCode(97 + (si % 26));   // 第 n 笔用字母标记（便于看笔画数）
  for (let i = 0; i + 1 < st.length; i++) {
    const [x0, y0] = st[i];
    const [x1, y1] = st[i + 1];
    const steps = Math.max(2, Math.ceil(Math.hypot(x1 - x0, y1 - y0) * 400));
    for (let k = 0; k <= steps; k++) {
      const u = k / steps;
      plot(x0 + (x1 - x0) * u, y0 + (y1 - y0) * u, ch);
    }
  }
});
console.log('== ' + f.split(/[\\/]/).pop() + ' · ' + strokes.length + ' 笔 ==');
console.log('+' + '-'.repeat(COLS) + '+');
grid.forEach((row) => console.log('|' + row.join('') + '|'));
console.log('+' + '-'.repeat(COLS) + '+');
