// 生成中秋三件套的音高线笔画数据（归一化 [0,1]²，y 向上）
// 用法：node gen-moonfest.cjs <输出目录>
const fs = require('fs');
const path = require('path');
const outDir = process.argv[2] || '.';

// ‼️ 纯竖线（只有 2 个点、|Δx| 极小）必须给一点水平倾斜：
//    工具的漂移是"逐点累加 + 末点仅挪 1 blick" ⇒ 2 点竖线整条 x 跨度≈0 ⇒ 不渲染（已实测）
function slantVerticals(strokes) {
  return strokes.map((st) => {
    if (st.length === 2 && Math.abs(st[1][0] - st[0][0]) < 0.004) {
      const dy = st[1][1] - st[0][1];
      const dx = 0.0045 * (dy >= 0 ? 1 : -1);
      return [[st[0][0], st[0][1]], [st[1][0] + dx, st[1][1]]];
    }
    return st.map((p) => [p[0], p[1]]);
  });
}

const D2R = Math.PI / 180;

// ---------- 月亮：一弯新月（外弧 + 内凹弧闭合一笔）+ 两颗小星 ----------
function moon() {
  const ox = 0.42, oy = 0.5, R = 0.42;      // 外圆
  const ix = 0.62, iy = 0.5, r = 0.36;      // 内圆（挖掉，形成月牙）
  const d = ix - ox;
  const a = (d * d - r * r + R * R) / (2 * d);
  const h = Math.sqrt(R * R - a * a);
  const aOut = Math.atan2(h, a) / D2R;      // 外圆上交角 ≈ 58.9°
  const aIn = Math.atan2(h, -(d - a)) / D2R; // 内圆上交角 ≈ 87.3°
  const arc = (cx, cy, rad, from, to, n) => {
    const p = [];
    for (let k = 0; k <= n; k++) {
      const ang = (from + (to - from) * (k / n)) * D2R;
      p.push([cx + rad * Math.cos(ang), cy + rad * Math.sin(ang)]);
    }
    return p;
  };
  // 外弧：从上交点逆时针绕过左侧到下交点（180° 一侧）
  const outer = arc(ox, oy, R, aOut, 360 - aOut, 60);
  // 内弧：从下交点绕内圆左侧回到上交点（经过 180°）
  const inner = arc(ix, iy, r, -aIn, aIn - 360, 40);
  const crescent = outer.concat(inner);     // 首尾都在两个尖点 ⇒ 闭合
  // 两颗小星（四角菱形，闭合）
  const spark = (cx, cy, s) => [[cx, cy + s], [cx + s * 0.55, cy], [cx, cy - s], [cx - s * 0.55, cy], [cx, cy + s]];
  return [crescent, spark(0.80, 0.76, 0.055), spark(0.88, 0.34, 0.04)];
}

// ---------- 月饼：花边外圈 + 内圈 + 中心圆 + 四片花瓣线 ----------
function mooncake() {
  const cx = 0.5, cy = 0.5, R = 0.44;
  const ring = (rad, n, wob) => {
    const p = [];
    for (let k = 0; k <= n; k++) {
      const ang = (k / n) * 360;                    // 起笔在 x 极值（a=0）⇒ 只切 2 条
      const rr = rad * (1 + (wob || 0) * Math.sin(8 * ang * D2R));
      p.push([cx + rr * Math.cos(ang * D2R), cy + rr * Math.sin(ang * D2R)]);
    }
    return p;
  };
  const strokes = [ring(R, 96, 0.055), ring(0.30, 64, 0), ring(0.10, 32, 0)];
  for (let k = 0; k < 4; k++) {                     // 四片花瓣（对角线方向，避开纯竖线）
    const ang = (45 + k * 90) * D2R;
    strokes.push([
      [cx + 0.14 * Math.cos(ang), cy + 0.14 * Math.sin(ang)],
      [cx + 0.26 * Math.cos(ang), cy + 0.26 * Math.sin(ang)],
    ]);
  }
  return strokes;
}

// ---------- 中秋快乐：4 个字，每个占 1/4 画布宽 ----------
function zhong() {                                  // 中（4 笔）
  return [
    [[0.075, 0.72], [0.075, 0.38]],
    [[0.075, 0.72], [0.185, 0.72], [0.185, 0.38]],
    [[0.075, 0.38], [0.185, 0.38]],
    [[0.130, 0.90], [0.130, 0.08]],
  ];
}
function qiu() {                                    // 秋（禾 5 笔 + 火 4 笔）
  return [
    [[0.355, 0.90], [0.300, 0.78]],
    [[0.285, 0.72], [0.400, 0.72]],
    [[0.345, 0.78], [0.345, 0.30]],
    [[0.345, 0.60], [0.285, 0.44]],
    [[0.345, 0.60], [0.400, 0.46]],
    [[0.455, 0.86], [0.435, 0.76]],
    [[0.478, 0.78], [0.415, 0.34]],
    [[0.500, 0.68], [0.465, 0.46]],
    [[0.470, 0.62], [0.528, 0.32]],
  ];
}
function kuai() {                                   // 快（忄 3 笔 + 夬 4 笔）
  return [
    [[0.565, 0.82], [0.535, 0.74]],
    [[0.548, 0.68], [0.528, 0.60]],
    [[0.575, 0.84], [0.575, 0.26]],
    [[0.615, 0.76], [0.720, 0.76], [0.720, 0.62]],
    [[0.615, 0.62], [0.720, 0.62]],
    [[0.665, 0.70], [0.612, 0.30]],
    [[0.655, 0.60], [0.722, 0.32]],
  ];
}
function le() {                                     // 乐（5 笔）
  return [
    [[0.800, 0.90], [0.840, 0.83]],
    [[0.780, 0.80], [0.870, 0.80], [0.870, 0.70]],
    [[0.825, 0.80], [0.825, 0.22], [0.790, 0.18]],
    [[0.820, 0.45], [0.760, 0.28]],
    [[0.852, 0.42], [0.895, 0.30]],
  ];
}
function zhongqiukuaile() {
  return [].concat(zhong(), qiu(), kuai(), le());
}

const files = {
  'moon.json': moon(),
  'mooncake.json': mooncake(),
  'zhongqiukuaile.json': zhongqiukuaile(),
};
for (const [name, strokes] of Object.entries(files)) {
  const s = slantVerticals(strokes);
  // 预检：每笔 ≥2 点、点在 [0,1]²
  s.forEach((st, i) => {
    if (st.length < 2) throw new Error(name + ' 第 ' + (i + 1) + ' 笔点数不足');
    st.forEach((p) => {
      if (p[0] < 0 || p[0] > 1 || p[1] < 0 || p[1] > 1) throw new Error(name + ' 第 ' + (i + 1) + ' 笔越界 ' + p);
    });
  });
  const nPts = s.reduce((a, st) => a + st.length, 0);
  fs.writeFileSync(path.join(outDir, name), JSON.stringify(s, null, 0));
  console.log(name + ': ' + s.length + ' 笔 / ' + nPts + ' 点');
}
