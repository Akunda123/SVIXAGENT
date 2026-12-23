--[[ ============================================================================
  write-pitch-curve.lua —— 把音高曲线写进音符组（SV2 / IX）

  依据：skills/sv-scripting/references/05-params.md §音高控制
    · createPitchControlCurve：`SV.create("PitchControlCurve")` → setPosition/setPitch/setPoints
      → `group.addPitchControl(curve)`；点内时间**相对 position**。
    · fixPitch：`getComputedPitchForGroup` 逐帧采样，**按 null/0 空洞分段**，每段一条曲线。
      ⇒ **绝不能跨空洞插值**（阶跃会变成假振幅；本工程 2026-12-10 实测踩过）。
    · 写之前先 `group.getParameter("pitchDelta").removeAll()` 并清掉旧曲线，
      否则 pitchDelta 会和曲线叠加。

  两种用法：

  A. 由桥的 run_script 调（推荐，可传参）
       SV:getProject():newUndoRecord()
       return dofile(".../sv/lua/write-pitch-curve.lua")
     参数字文件：C:/Users/<你>/AKDAgent/ipc/curve-in.txt
       第 1 行: <轨号 1起> <组号 1起> <锚点音高|-1=用音符音高>
       其余行 : <相对 blick> <半音偏移>          -- 直接给点
     或者「烘焙」模式（没有点文件时，从计算音高现场采）：
       第 1 行: <轨号> <组号> -1 B<头部抹平ms> T<尾部抹平ms> S<倍率> A<偏移半音>
       例    : `1 2 -1 B80`  = 第 1 轨第 2 组，头部 80ms 抹平，其余原样

  B. 作为 SV 的脚本直接跑（Scripts 菜单）：对**当前选中的组**执行烘焙，不改动别的组

  ⚠️ 沙箱：桥在自定义 _ENV 里跑 run_script，调用方设的全局变量对 dofile 出来的
     chunk **不可见** ⇒ 参数只能走文件（本工程坑 #20）。
============================================================================ ]]

local CFG_PATH = "C:/Users/wujichao/AKDAgent/ipc/curve-in.txt"

-- ---------- 工具 ----------
local function trim(s) return (s:gsub("^%s+", ""):gsub("%s+$", "")) end

--- getComputedPitchForGroup 在 Lua 侧的空洞是 **0.0**（JS 侧是 null）
local function isGap(v)
  return v == nil or v == 0 or v == 0.0
end

local function samplePitch(groupRef, interval)
  local endb = 0
  local okE, off = pcall(function() return groupRef:getTimeOffset() end)
  if not okE or off == nil then off = 0 end
  local g = groupRef:getTarget()
  local nn = g:getNumNotes()
  if type(nn) == "table" then nn = #nn end
  for i = 1, (nn or 0) do
    local n = g:getNote(i)
    local e = n:getOnset() + n:getDuration()
    if e > endb then endb = e end
  end
  if endb <= 0 then return nil, off end
  local frames = math.floor((endb + off) / interval)
  if frames < 2 then return nil, off end
  local ok, arr = pcall(function()
    return SV:getComputedPitchForGroup(groupRef, 0, interval, frames)
  end)
  if not ok or type(arr) ~= "table" then return nil, off end
  return arr, off, frames
end

--- 按空洞切段（照抄 fixPitch 的思路）
local function splitSegments(arr)
  local segs, starts = {}, {}
  local cur, curStart = {}, {}
  for i = 1, #arr do
    if not isGap(arr[i]) then
      cur[#cur + 1] = arr[i]
      curStart[#curStart + 1] = i - 1
    elseif #cur > 0 then
      segs[#segs + 1] = cur; starts[#starts + 1] = curStart
      cur, curStart = {}, {}
    end
  end
  if #cur > 0 then segs[#segs + 1] = cur; starts[#starts + 1] = curStart end
  return segs, starts
end

--- 解析配置第一行
local function parseHeader(line)
  local nums = {}
  for tok in line:gmatch("[%d%.%-]+") do
    local i = line:find(tok, 1, true)
    nums[#nums + 1] = tonumber(tok)
  end
  local ti = nums[1] or 1
  local gi = nums[2] or 2
  local anchor = nums[3]
  local headMs, tailMs, scale, add = 0, 0, 1.0, 0.0
  local b = line:match("B([%d%.]+)"); if b then headMs = tonumber(b) end
  local t = line:match("T([%d%.]+)"); if t then tailMs = tonumber(t) end
  local s = line:match("S([%d%.]+)"); if s then scale = tonumber(s) end
  local a = line:match("A(%-?[%d%.]+)"); if a then add = tonumber(a) end
  -- P<位置>：曲线起点（组内局部 blick）。默认 0 = 组起点。
  -- ⚠️ 2026-12-10 实测：音符不在组起点时，pos=0 铺一整段的曲线**可能不被渲染**
  --   （未命名工程：音符在 2,469,600,000，pos=0 的 450 点曲线写进去了但 F0 没跟着走）；
  --   技能里 fixPitch 是 `setPosition(segStart*interval - offset)` ⇒ 起点要跟着内容走。
  local pm = line:match("P(%d+)")
  local pos = pm and tonumber(pm) or 0
  return ti, gi, anchor, headMs, tailMs, scale, add, pos
end

--- 代次探测：SV2 有 getNumPitchControls，SV1 没有
local function isSV2(groupRef)
  local g = groupRef:getTarget()
  if SVH and SVH.has then return SVH.has(g, "getNumPitchControls") end
  local ok = pcall(function() return g:getNumPitchControls() end)
  return ok
end

-- ---------- SV1：把音高写成 pitchDelta（cent，相对音符音高） ----------
-- 依据：2026-12-10 用户定「SV1 写对应位置 pitchDelta，SV2 写 pitchCurve」。
-- pitchDelta 是**相对该音符音高**的 cent 偏移；曲线是绝对半音 ⇒ 要按音符换算。
local function writePitchDelta(groupRef, interval, opts, log)
  local g = groupRef:getTarget()
  local arr, off = samplePitch(groupRef, interval)
  if arr == nil then
    log[#log + 1] = "采样失败或无音符"
    return 0, 0
  end
  local pd = g:getParameter("pitchDelta")
  if pd == nil then
    log[#log + 1] = "该组没有 pitchDelta"
    return 0, 0
  end
  pd:removeAll()
  local total, notes = 0, 0
  local nn = g:getNumNotes()
  if type(nn) == "table" then nn = #nn end
  -- 每 0.25 拍一个点（和量化网格一致），保证曲线形状可辨
  local stepBlick = math.max(interval, math.floor((SV.QUARTER or 705600000) / 4))
  for i = 1, (nn or 0) do
    local n = g:getNote(i)
    local on = n:getOnset()
    local dur = n:getDuration()
    local p = n:getPitch()
    local k = 0
    while k <= dur do
      local blick = on + k
      local idx = math.floor(blick / interval) + 1
      if idx >= 1 and idx <= #arr and not isGap(arr[idx]) then
        local cent = (arr[idx] - p) * 100 * opts.scale + opts.add * 100
        pd:add(blick, cent)
        total = total + 1
      end
      k = k + stepBlick
    end
    notes = notes + 1
  end
  log[#log + 1] = string.format("SV1 pitchDelta: 音符=%d 点数=%d", notes, total)
  return 1, total
end

-- ---------- 组装：把一条组的音高写成曲线 ----------
local function writeCurves(groupRef, interval, opts, log)
  local g = groupRef:getTarget()
  local arr, off = samplePitch(groupRef, interval)
  if arr == nil then
    log[#log + 1] = "采样失败或无音符"
    return 0, 0
  end

  -- 锚点：显式给 > 0 就用它；否则用第一个音符的音高（桥的 write_pit 口径）
  local anchor = opts.anchor
  if anchor == nil or anchor < 0 then
    local n1 = g:getNote(1)
    anchor = n1:getPitch()
  end

  -- 先清场：pitchDelta 会与曲线叠加
  pcall(function()
    local pd = g:getParameter("pitchDelta")
    if pd ~= nil then pd:removeAll() end
  end)
  local removed = 0
  for i = g:getNumPitchControls(), 1, -1 do
    g:removePitchControl(i); removed = removed + 1
  end

  -- 抹平参数换成帧数
  local headN = math.floor(opts.headMs / (interval / (SV.QUARTER or 705600000) * 500 + 0.0001))
  if headN < 0 then headN = 0 end
  local tailN = 0

  local segs, starts = splitSegments(arr)
  local written, ptsTotal = 0, 0
  for k = 1, #segs do
    local seg, startIdx = segs[k], starts[k]
    if #seg >= 2 then
      local pts = {}
      for i = 1, #seg do
        local y = (seg[i] - anchor) * opts.scale + opts.add
        local absIdx = startIdx[i]           -- 全组帧号（0 起）
        if headN > 0 and absIdx < headN then y = opts.add end
        if tailN > 0 and absIdx >= (#arr - tailN) then y = opts.add end
        pts[#pts + 1] = { (absIdx) * interval, y }
      end
      local curve = SV:create("PitchControlCurve")
      if curve ~= nil then
        pcall(function() curve:setPosition(0) end)
        pcall(function() curve:setPitch(anchor) end)
        local okS = pcall(function() curve:setPoints(pts) end)
        local okA = pcall(function() g:addPitchControl(curve) end)
        if okS and okA then
          written = written + 1
          ptsTotal = ptsTotal + #pts
        end
      end
    end
  end
  log[#log + 1] = string.format("段数=%d 写入曲线=%d 点数=%d anchor=%.2f 清除旧曲线=%d 空洞帧=%d",
    #segs, written, ptsTotal, anchor, removed, (function()
      local c = 0
      for i = 1, #arr do if isGap(arr[i]) then c = c + 1 end end
      return c
    end)())
  return written, ptsTotal
end

-- ---------- 主流程 ----------
local interval = math.floor((SV.QUARTER or 705600000) / 100)   -- 7,056,000 = 5 ms @120BPM
local log = {}

local f = io.open(CFG_PATH, "r")
if f ~= nil then
  local hdr = f:read("l")
  local lines = {}
  for line in f:lines() do
    local a, b = line:match("(%-?%d+)%s+(%-?[%d%.]+)")
    if a ~= nil then lines[#lines + 1] = { tonumber(a), tonumber(b) } end
  end
  f:close()

  local ti, gi, anchor, headMs, tailMs, scale, add, pos = parseHeader(hdr or "1 2 -1")
  local proj = SV:getProject()
  local tr = proj:getTrack(ti)
  local groupRef = tr and tr:getGroupReference(gi)
  if groupRef == nil then
    return { ok = false, error = "找不到轨 " .. ti .. " 组 " .. gi }
  end
  local g = groupRef:getTarget()

  if #lines >= 2 then
    -- 直接给点模式
    pcall(function()
      local pd = g:getParameter("pitchDelta")
      if pd ~= nil then pd:removeAll() end
    end)
    for i = g:getNumPitchControls(), 1, -1 do g:removePitchControl(i) end
    local anc = (anchor ~= nil and anchor >= 0) and anchor or g:getNote(1):getPitch()
    local pts = {}
    for i = 1, #lines do pts[#pts + 1] = { lines[i][1], lines[i][2] } end
    local curve = SV:create("PitchControlCurve")
    pcall(function() curve:setPosition(pos or 0) end)
    pcall(function() curve:setPitch(anc) end)
    local okS = pcall(function() curve:setPoints(pts) end)
    local okA = pcall(function() g:addPitchControl(curve) end)
    log[#log + 1] = string.format("直给点：%d 点 anchor=%.2f pos=%s set=%s add=%s",
      #pts, anc, tostring(pos or 0), tostring(okS), tostring(okA))
    return { ok = okS and okA, track = tr:getName(), anchor = anc,
             points = #pts, log = table.concat(log, " | ") }
  end

  local w, n
  if isSV2(groupRef) then
    w, n = writeCurves(groupRef, interval,
      { anchor = anchor, headMs = headMs or 0, tailMs = tailMs or 0, scale = scale or 1, add = add or 0 }, log)
  else
    w, n = writePitchDelta(groupRef, interval,
      { anchor = anchor, headMs = headMs or 0, tailMs = tailMs or 0, scale = scale or 1, add = add or 0 }, log)
  end
  return { ok = w > 0, track = tr:getName(), curves = w, points = n,
           log = table.concat(log, " | ") }
end

-- 没有配置文件 ⇒ 当作 SV 脚本跑：对当前选中的组做烘焙
local ed = SV:getMainEditor()
local ref = ed and ed:getCurrentGroup()
if ref == nil then
  return { ok = false, error = "没有配置文件，也没有选中的组" }
end
local w, n
if isSV2(ref) then
  w, n = writeCurves(ref, interval, { anchor = -1, headMs = 0, tailMs = 0, scale = 1, add = 0 }, log)
else
  w, n = writePitchDelta(ref, interval, { anchor = -1, headMs = 0, tailMs = 0, scale = 1, add = 0 }, log)
end
return { ok = w > 0, curves = w, points = n, log = table.concat(log, " | ") }
