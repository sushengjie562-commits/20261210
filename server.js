// 引入 Express 框架建立網頁伺服器
const express = require("express");
// 引入 Node.js 內建 http 模組，供 Express 與 Socket.io 共用同一個埠號
const http = require("http");
// 引入 Socket.io 伺服器類別
const { Server } = require("socket.io");
// 引入 Node.js 內建 path 模組處理跨平台檔案路徑
const path = require("path");

// 建立 Express 應用程式實例
const app = express();
// 建立 HTTP 伺服器實例
const server = http.createServer(app);

// 讀取環境變數 PORT，未設定時預設為 3000
const PORT = Number(process.env.PORT) || 3000;
// 讀取環境變數 TEACHER_KEY 作為老師重置關卡的密碼，預設為 "teacher123"
const TEACHER_KEY = process.env.TEACHER_KEY || "teacher123";
// 讀取環境變數 ALLOW_ORIGIN 允許跨網域來源（例如 GitHub Pages 網址），預設 "*"
const ALLOW_ORIGIN = process.env.ALLOW_ORIGIN || "*";

// 解析 ALLOW_ORIGIN 設定，支援 "*"、單一網址或逗號分隔的多個網址
function parseAllowedOrigins() {
  // 若未指定或為 "*"，回傳 "*"
  if (!ALLOW_ORIGIN || ALLOW_ORIGIN.trim() === "*") {
    return "*";
  }
  // 切割逗號並去除多餘空白與空字串
  const list = ALLOW_ORIGIN.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  // 單一網址回傳字串，多個網址回傳陣列
  return list.length === 1 ? list[0] : list;
}

// 設定 Express 跨網域回應標頭（CORS），讓外部前端（如 GitHub Pages）也能連線
app.use((req, res, next) => {
  // 取得請求來源網域
  const origin = req.headers.origin;
  // 取得允許的來源設定
  const allowed = parseAllowedOrigins();

  // 依據允許清單設定 Access-Control-Allow-Origin
  if (allowed === "*") {
    res.setHeader("Access-Control-Allow-Origin", "*");
  } else if (Array.isArray(allowed) && origin && allowed.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  } else if (typeof allowed === "string" && origin === allowed) {
    res.setHeader("Access-Control-Allow-Origin", allowed);
  }

  // 設定允許的 HTTP 方法與標頭
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  // 預檢請求直接回傳 204
  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }

  // 繼續下一個中介軟體
  next();
});

// 提供 public 資料夾底下的靜態網頁與前端腳本
app.use(express.static(path.join(__dirname, "public")));

// 建立 Socket.io 伺服器並設定跨網域規則
const io = new Server(server, {
  // 跨網域連線設定
  cors: {
    // 允許的來源網址
    origin: parseAllowedOrigins(),
    // 允許的請求方法
    methods: ["GET", "POST"]
  }
});

// 遊戲總題數固定為 6 題
const TOTAL_QUESTIONS = 6;
// 合法的面向值集合
const ALLOWED_FACINGS = new Set(["left", "right", "up", "down", "front", "back"]);

// 紀錄目前這一局開始的伺服器時間（毫秒）
let roundStartTime = Date.now();
// 使用 Map 在記憶體中保存所有線上玩家狀態（key 為 socket.id）
const players = new Map();

// 將輸入安全轉為有限數值，失敗時回傳預設值
function toFiniteNumber(val, fallback = 0) {
  // 嘗試轉成數字
  const n = Number(val);
  // 若為有限數字則回傳，否則回傳預設值
  return Number.isFinite(n) ? n : fallback;
}

// 限制浮點數落在 [min, max] 範圍內
function clampRange(val, min, max, fallback = min) {
  // 先取得安全數字
  const n = toFiniteNumber(val, fallback);
  // 限制在上下界之間
  return Math.max(min, Math.min(max, n));
}

// 限制整數落在 [min, max] 範圍內
function clampIntRange(val, min, max, fallback = min) {
  // 先轉為有限數字並取整數
  const n = Math.trunc(toFiniteNumber(val, fallback));
  // 限制在上下界之間
  return Math.max(min, Math.min(max, n));
}

// 驗證與清理暱稱：最多 12 個字元
function sanitizeNickname(raw) {
  // 非字串時使用預設暱稱
  if (typeof raw !== "string") {
    return "小島探險家";
  }
  // 去除前後空白，若空白則用預設值，並裁切最多 12 個字元
  const clean = raw.trim() || "小島探險家";
  return Array.from(clean).slice(0, 12).join("");
}

// 驗證與清理面向：支援方向字串或角度數值（-360 ~ 360）
function sanitizeFacing(raw) {
  // 若為字串，轉小寫後檢查是否在合法方向集合內
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase();
    return ALLOWED_FACINGS.has(lower) ? lower : "front";
  }
  // 若為數值，限制角度在 -360 到 360 之間
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return clampRange(raw, -360, 360, 0);
  }
  // 不合法格式回傳預設面向
  return "front";
}

// 重新計算所有已完成六題玩家的完成順序（1, 2, 3...）
function recomputeFinishOrder() {
  // 找出已完成且有伺服器完成時間的玩家，依完成時間由早到晚排序
  const completedList = Array.from(players.values())
    .filter((p) => p.completed && typeof p.completedAtServer === "number")
    .sort((a, b) => a.completedAtServer - b.completedAtServer);

  // 先將所有玩家的完成順序清空
  for (const p of players.values()) {
    p.finishOrder = null;
  }

  // 依序寫入完成順序 1、2、3...
  completedList.forEach((p, idx) => {
    p.finishOrder = idx + 1;
  });
}

// 建構最新排行榜陣列（純記憶體排序）
function buildRanking() {
  // 抽取玩家排行榜欄位
  const rows = Array.from(players.values()).map((p) => ({
    // 玩家 Socket ID
    id: p.id,
    // 暱稱（最多 12 字）
    nickname: p.nickname,
    // 角色編號
    characterId: p.characterId,
    // 答對題數
    correctCount: p.correctCount,
    // 第一次就答對題數
    firstTryCorrect: p.firstTryCorrect,
    // 是否六題全對完成
    completed: p.completed,
    // 完成順序（未完成為 null）
    finishOrder: p.finishOrder,
    // 伺服器計算的總用時（毫秒，未完成為 null）
    elapsedMs: p.elapsedMs,
    // 伺服器記錄的完成時間戳（未完成為 null）
    completedAt: p.completedAtServer
  }));

  // 排序：已完成者在前 -> 完成順序小者在前 -> 答對題數高者在前 -> 第一次答對高者在前 -> 用時短者在前
  rows.sort((a, b) => {
    // 兩位都完成時，先比完成順序，再比用時
    if (a.completed && b.completed) {
      if (a.finishOrder !== b.finishOrder) {
        return a.finishOrder - b.finishOrder;
      }
      return (a.elapsedMs ?? Infinity) - (b.elapsedMs ?? Infinity);
    }
    // 只有 a 完成時 a 在前
    if (a.completed && !b.completed) return -1;
    // 只有 b 完成時 b 在前
    if (!a.completed && b.completed) return 1;
    // 皆未完成時比答對題數
    if (b.correctCount !== a.correctCount) {
      return b.correctCount - a.correctCount;
    }
    // 答對題數相同時比第一次就答對題數
    if (b.firstTryCorrect !== a.firstTryCorrect) {
      return b.firstTryCorrect - a.firstTryCorrect;
    }
    // 最後依暱稱排序
    return a.nickname.localeCompare(b.nickname, "zh-Hant");
  });

  // 加上名次 rank（1 開始）
  return rows.map((row, index) => ({
    rank: index + 1,
    ...row
  }));
}

// 排行榜有變化時廣播 rank 事件給所有玩家
function emitRankUpdate() {
  // 廣播最新排行榜與伺服器時間
  io.emit("rank", {
    ranks: buildRanking(),
    serverTime: Date.now()
  });
}

// 監聽 Socket.io 客戶端連線
io.on("connection", (socket) => {
  // 記錄連線資訊
  console.log(`[連線] 玩家已連入：${socket.id}`);

  // 剛連上時立即送出目前排行榜
  socket.emit("rank", {
    ranks: buildRanking(),
    serverTime: Date.now()
  });

  // 監聽 join 事件：玩家送出暱稱與角色編號加入
  socket.on("join", (data = {}) => {
    // 防呆處理非物件輸入
    const payload = data && typeof data === "object" ? data : {};
    // 檢查暱稱長度（最多 12 個字）
    const nickname = sanitizeNickname(payload.nickname);
    // 檢查角色編號範圍（1 ~ 20）
    const characterId = clampIntRange(payload.characterId, 1, 20, 1);

    // 取得既有玩家資料或建立新玩家物件
    const existing = players.get(socket.id);
    const player = existing || {
      id: socket.id,
      nickname,
      characterId,
      x: -10.5,
      z: -7.5,
      facing: "front",
      correctCount: 0,
      firstTryCorrect: 0,
      completed: false,
      completedAtServer: null,
      finishOrder: null,
      elapsedMs: null
    };

    // 更新暱稱與角色編號
    player.nickname = nickname;
    player.characterId = characterId;
    // 存入記憶體 Map
    players.set(socket.id, player);

    // 廣播其他玩家有新玩家加入
    socket.broadcast.emit("playerJoin", {
      id: player.id,
      nickname: player.nickname,
      characterId: player.characterId,
      x: player.x,
      z: player.z,
      facing: player.facing
    });

    // 排行榜有變化，廣播 rank
    emitRankUpdate();
  });

  // 監聽 move 事件：玩家送出 x、z、面向更新位置
  socket.on("move", (data = {}) => {
    // 取得玩家資料
    const player = players.get(socket.id);
    if (!player || !data || typeof data !== "object") {
      return;
    }

    // 檢查 x 座標範圍（限制在 -100 到 100 之間）
    player.x = clampRange(data.x, -100, 100, player.x);
    // 檢查 z 座標範圍（限制在 -100 到 100 之間）
    player.z = clampRange(data.z, -100, 100, player.z);
    // 檢查面向是否合法
    player.facing = sanitizeFacing(data.facing);
  });

  // 監聽 progress 事件：玩家送出答對題數與第一次就答對題數
  socket.on("progress", (data = {}) => {
    // 取得玩家資料
    const player = players.get(socket.id);
    if (!player || !data || typeof data !== "object") {
      return;
    }

    // 檢查答對題數範圍（0 ~ 6）
    const correctCount = clampIntRange(data.correctCount, 0, TOTAL_QUESTIONS, player.correctCount);
    // 檢查第一次就答對題數範圍（0 ~ 答對題數）
    const firstTryCorrect = clampIntRange(
      data.firstTryCorrect,
      0,
      correctCount,
      Math.min(player.firstTryCorrect, correctCount)
    );

    // 更新玩家作答統計
    player.correctCount = correctCount;
    player.firstTryCorrect = firstTryCorrect;

    // 取得伺服器當下時間
    const nowServer = Date.now();

    // 若六題全對且尚未標記完成，用伺服器時間記下完成時間與用時
    if (player.correctCount >= TOTAL_QUESTIONS && !player.completed) {
      player.completed = true;
      player.completedAtServer = nowServer;
      player.elapsedMs = Math.max(0, nowServer - roundStartTime);
      // 重新計算完成順序
      recomputeFinishOrder();
    } else if (player.correctCount < TOTAL_QUESTIONS && player.completed) {
      // 若題數低於 6 題則清除完成紀錄並重算順序
      player.completed = false;
      player.completedAtServer = null;
      player.finishOrder = null;
      player.elapsedMs = null;
      recomputeFinishOrder();
    }

    // 排行榜有變化，立即廣播 rank
    emitRankUpdate();
  });

  // 監聽 reset 事件：老師附上密碼（環境變數 TEACHER_KEY）才能清空開新一局
  socket.on("reset", (data = {}) => {
    // 取得傳入的密碼（支援物件欄位 key / password / teacherKey 或直接字串）
    const key =
      typeof data === "string"
        ? data
        : data && typeof data === "object"
          ? data.key ?? data.password ?? data.teacherKey
          : "";

    // 驗證密碼是否與 TEACHER_KEY 相符
    if (String(key) !== TEACHER_KEY) {
      // 密碼錯誤不重置，回覆錯誤訊息給發送者
      socket.emit("resetStatus", {
        ok: false,
        message: "密碼錯誤，無法重置遊戲"
      });
      return;
    }

    // 重設本局伺服器開始時間
    roundStartTime = Date.now();

    // 清空所有玩家的進度與完成紀錄，開新一局
    for (const player of players.values()) {
      player.correctCount = 0;
      player.firstTryCorrect = 0;
      player.completed = false;
      player.completedAtServer = null;
      player.finishOrder = null;
      player.elapsedMs = null;
    }

    // 通知所有玩家已開新一局
    io.emit("gameReset", {
      serverTime: roundStartTime
    });

    // 回覆重置成功
    socket.emit("resetStatus", {
      ok: true,
      message: "已清空進度並開啟新一局"
    });

    // 廣播最新排行榜
    emitRankUpdate();
  });

  // 監聽玩家斷線事件
  socket.on("disconnect", (reason) => {
    // 印出斷線紀錄
    console.log(`[斷線] 玩家 ${socket.id} 離開（原因：${reason}）`);
    // 若存在於記憶體中則移除並重算完成順序與排行榜
    if (players.delete(socket.id)) {
      recomputeFinishOrder();
      socket.broadcast.emit("playerLeave", { id: socket.id });
      emitRankUpdate();
    }
  });
});

// 每 0.1 秒（100 毫秒）將所有玩家的位置廣播給大家
setInterval(() => {
  // 無線上玩家時不需廣播
  if (players.size === 0) {
    return;
  }

  // 整理所有玩家的位置與面向
  const allPositions = Array.from(players.values()).map((p) => ({
    id: p.id,
    nickname: p.nickname,
    characterId: p.characterId,
    x: p.x,
    z: p.z,
    facing: p.facing
  }));

  // 廣播 playersMove 事件
  io.emit("playersMove", {
    players: allPositions,
    serverTime: Date.now()
  });
}, 100);

// 啟動伺服器監聽指定埠號
server.listen(PORT, () => {
  console.log(`多人遊戲伺服器已啟動：http://localhost:${PORT}`);
});