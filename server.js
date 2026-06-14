'use strict';
// ============================================================
//  server.js — 個人管理ダッシュボード バックエンド
//  ・Google Calendar API で今日の予定を取得
//  ・毎朝 cron で Discord / Slack へ自動通知
//  ・http://localhost:3000 で起動
// ============================================================

require('dotenv').config();

const express  = require('express');
const { google } = require('googleapis');
const cron     = require('node-cron');
const axios    = require('axios');
const fs       = require('fs');
const path     = require('path');

const app  = express();
const cors = require('cors'); app.use(cors({ origin: '*' })); app.use(express.json());
const PORT = process.env.PORT || 3000;

// ============================================================
//  1. Google OAuth2 クライアント設定
// ============================================================
const oauth2Client = new google.auth.OAuth2(
  process.env.GOOGLE_CLIENT_ID,
  process.env.GOOGLE_CLIENT_SECRET,
  process.env.GOOGLE_REDIRECT_URI || `http://localhost:${PORT}/auth/callback`
);

// 読み取り専用スコープ（予定の取得のみ）
const SCOPES = ['https://www.googleapis.com/auth/calendar.readonly'];

// トークン保存ファイルのパス（このフォルダ内に自動生成される）
const TOKEN_PATH = path.join(__dirname, 'tokens.json');

// ── トークン読み込み ──
function loadTokens() {
  if (!fs.existsSync(TOKEN_PATH)) return false;
  try {
    const tokens = JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'));
    oauth2Client.setCredentials(tokens);
    return true;
  } catch {
    return false;
  }
}

// ── トークン保存（自動更新時も含む） ──
function saveTokens(tokens) {
  const existing = fs.existsSync(TOKEN_PATH)
    ? JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'))
    : {};
  fs.writeFileSync(TOKEN_PATH, JSON.stringify({ ...existing, ...tokens }, null, 2));
  console.log('🔑 トークンを保存しました');
}

// アクセストークンが自動更新されたら保存
oauth2Client.on('tokens', (tokens) => {
  saveTokens(tokens);
});

// ============================================================
//  2. Google Calendar から今日の予定を取得
// ============================================================
async function getTodayEvents() {
  const calendar = google.calendar({ version: 'v3', auth: oauth2Client });

  const now   = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0);
  const end   = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59);

  const res = await calendar.events.list({
    calendarId : 'primary',
    timeMin    : start.toISOString(),
    timeMax    : end.toISOString(),
    singleEvents: true,
    orderBy    : 'startTime',
    maxResults : 20,
  });

  return res.data.items || [];
}

// ============================================================
//  3. 通知メッセージを組み立てる
// ============================================================
function buildMessage(events) {
  const now  = new Date();
  const DAYS = ['日', '月', '火', '水', '木', '金', '土'];
  const dateLabel = `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日（${DAYS[now.getDay()]}）`;

  const lines = [`📅 **${dateLabel}のスケジュール**\n`];

  if (events.length === 0) {
    lines.push('今日の予定はありません。良い1日を！ 😊');
    return lines.join('\n');
  }

  for (const ev of events) {
    // 時刻の整形（終日イベントは時刻なし）
    let timeStr = '';
    if (ev.start.dateTime) {
      const t = new Date(ev.start.dateTime);
      const h = String(t.getHours()).padStart(2, '0');
      const m = String(t.getMinutes()).padStart(2, '0');
      timeStr = `${h}:${m} `;
    } else {
      timeStr = '終日 ';
    }

    const location = ev.location ? `  📍 ${ev.location}` : '';
    lines.push(`🕐 ${timeStr}${ev.summary || '（無題）'}${location}`);
  }

  lines.push('');
  lines.push(`合計 **${events.length}件** の予定があります。`);
  lines.push('今日も頑張りましょう！ 💪');

  return lines.join('\n');
}

// ============================================================
//  4. Discord Webhook で送信
// ============================================================
async function sendDiscord(message) {
  const url = process.env.DISCORD_WEBHOOK_URL;
  if (!url) return;

  await axios.post(url, {
    content : message,
    username: 'スケジュール通知',
  });
  console.log('✅ Discord 送信完了');
}

// ============================================================
//  5. Slack Incoming Webhook で送信
// ============================================================
async function sendSlack(message) {
  const url = process.env.SLACK_WEBHOOK_URL;
  if (!url) return;

  // Slack は Markdown を mrkdwn 形式に変換
  const slackText = message
    .replace(/\*\*(.*?)\*\*/g, '*$1*');   // **太字** → *太字*

  await axios.post(url, { text: slackText });
  console.log('✅ Slack 送信完了');
}

// ============================================================
//  6. 通知のメイン処理（cron と手動テストで共用）
// ============================================================
async function sendNotification() {
  if (!loadTokens()) {
    console.warn('⚠ Googleトークンが未設定です。ブラウザで http://localhost:' + PORT + '/auth/google を開いてください。');
    return;
  }

  if (!process.env.DISCORD_WEBHOOK_URL && !process.env.SLACK_WEBHOOK_URL) {
    console.warn('⚠ 通知先が未設定です。.env の DISCORD_WEBHOOK_URL か SLACK_WEBHOOK_URL を設定してください。');
    return;
  }

  try {
    console.log('📡 Googleカレンダーから予定を取得中...');
    const events  = await getTodayEvents();
    const message = buildMessage(events);

    console.log('─'.repeat(40));
    console.log(message);
    console.log('─'.repeat(40));

    // 設定されている通知先へ並行送信
    await Promise.allSettled([
      sendDiscord(message),
      sendSlack(message),
    ]);
  } catch (err) {
    console.error('❌ 通知エラー:', err.message);
  }
}

// ============================================================
//  7. Express ルート
// ============================================================

// ── Step 1: Google認証ページへリダイレクト ──
app.get('/auth/google', (req, res) => {
  const authUrl = oauth2Client.generateAuthUrl({
    access_type: 'offline',   // refresh_token を取得するために必須
    scope      : SCOPES,
    prompt     : 'consent',   // 必ず同意画面を表示（refresh_token 再取得のため）
  });
  console.log('🔗 Google認証URLへリダイレクト');
  res.redirect(authUrl);
});

// ── Step 2: 認証後コールバック（Googleが自動的にここへ戻す） ──
app.get('/auth/callback', async (req, res) => {
  const { code, error } = req.query;

  if (error) {
    return res.status(400).send(`
      <h2>❌ 認証キャンセルまたはエラー</h2>
      <p>${error}</p>
      <p><a href="/auth/google">もう一度試す</a></p>
    `);
  }

  try {
    const { tokens } = await oauth2Client.getToken(code);
    oauth2Client.setCredentials(tokens);
    saveTokens(tokens);

    res.send(`
      <!DOCTYPE html>
      <html lang="ja"><head><meta charset="UTF-8"><title>認証完了</title>
      <style>body{font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;background:#f0fdf4}
      .card{background:white;border-radius:16px;padding:40px;text-align:center;box-shadow:0 4px 20px rgba(0,0,0,.1)}</style>
      </head><body><div class="card">
      <div style="font-size:3rem">✅</div>
      <h2 style="color:#16a34a;margin:16px 0">Google Calendar 連携完了！</h2>
      <p>このページを閉じて、サーバーのコンソールをご確認ください。</p>
      <p style="color:#6b7280;font-size:.85rem">通知テスト: <a href="/api/notify-now">http://localhost:${PORT}/api/notify-now</a></p>
      </div></body></html>
    `);
    console.log('✅ Google認証完了 — トークンを保存しました');
  } catch (err) {
    console.error('❌ トークン取得エラー:', err.message);
    res.status(500).send(`<h2>❌ エラー</h2><p>${err.message}</p>`);
  }
});

// ── 今日の予定を JSON で取得（フロントエンド連携用） ──
app.get('/api/today', async (req, res) => {
  if (!loadTokens()) {
    return res.status(401).json({ error: '未認証', hint: '/auth/google で認証してください' });
  }
  try {
    const events = await getTodayEvents();
    res.json({ date: new Date().toISOString().slice(0, 10), count: events.length, events });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── 手動で今すぐ通知を送信（テスト用） ──
app.get('/api/notify-now', async (req, res) => {
  await sendNotification();
  res.json({ message: '通知処理を実行しました。コンソールをご確認ください。' });
});

// ── 設定状態を確認 ──
app.get('/api/status', (req, res) => {
  res.json({
    google     : { authenticated: fs.existsSync(TOKEN_PATH) },
    discord    : { configured: !!process.env.DISCORD_WEBHOOK_URL },
    slack      : { configured: !!process.env.SLACK_WEBHOOK_URL },
    schedule   : { cron: process.env.NOTIFY_CRON || '0 7 * * *', timezone: process.env.TIMEZONE || 'Asia/Tokyo' },
  });
});

// ── ヘルプページ ──
app.get('/', (req, res) => {
  const tokenExists = fs.existsSync(TOKEN_PATH);
  res.send(`
    <!DOCTYPE html>
    <html lang="ja"><head><meta charset="UTF-8"><title>管理ダッシュボード バックエンド</title>
    <style>
      body{font-family:'Segoe UI',sans-serif;max-width:680px;margin:40px auto;padding:0 20px;color:#1e293b}
      h1{color:#1a6cf9}h2{color:#475569;font-size:1rem;margin-top:28px}
      .card{background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:16px 20px;margin:8px 0}
      a{color:#1a6cf9;text-decoration:none;font-weight:600}.tag{display:inline-block;padding:2px 8px;border-radius:6px;font-size:.75rem;font-weight:700}
      .ok{background:#f0fdf4;color:#16a34a}.ng{background:#fef2f2;color:#dc2626}
    </style></head><body>
    <h1>📊 個人管理ダッシュボード バックエンド</h1>
    <div class="card">
      <span class="tag ${tokenExists?'ok':'ng'}">${tokenExists?'✅ Google認証済み':'❌ 未認証'}</span>
      <span class="tag ${process.env.DISCORD_WEBHOOK_URL?'ok':'ng'}" style="margin-left:6px">${process.env.DISCORD_WEBHOOK_URL?'✅ Discord設定済み':'⚠ Discord未設定'}</span>
      <span class="tag ${process.env.SLACK_WEBHOOK_URL?'ok':'ng'}" style="margin-left:6px">${process.env.SLACK_WEBHOOK_URL?'✅ Slack設定済み':'⚠ Slack未設定'}</span>
    </div>
    <h2>利用可能なURL</h2>
    <div class="card"><a href="/auth/google">/auth/google</a> — Google Calendar 認証開始</div>
    <div class="card"><a href="/api/today">/api/today</a> — 今日の予定を JSON で取得</div>
    <div class="card"><a href="/api/notify-now">/api/notify-now</a> — 今すぐ通知を送信（テスト）</div>
    <div class="card"><a href="/api/status">/api/status</a> — 設定状態を確認</div>
    <h2>スケジュール</h2>
    <div class="card">毎日 <strong>${process.env.NOTIFY_CRON || '0 7 * * *'}</strong> (${process.env.TIMEZONE || 'Asia/Tokyo'}) に自動通知</div>
    </body></html>
  `);
});

// ============================================================
//  8. cron スケジュール登録
// ============================================================
const cronExpression = process.env.NOTIFY_CRON || '0 7 * * *';
const timezone       = process.env.TIMEZONE     || 'Asia/Tokyo';

if (cron.validate(cronExpression)) {
  cron.schedule(cronExpression, () => {
    console.log(`\n⏰ [${new Date().toLocaleString('ja-JP')}] 定期通知を実行します`);
    sendNotification();
  }, { timezone });
  console.log(`⏰ 自動通知スケジュール: "${cronExpression}" (${timezone})`);
} else {
  console.error(`❌ cronの書式が不正です: "${cronExpression}"`);
}

// ============================================================
//  9. サーバー起動
// ============================================================
loadTokens();

app.listen(PORT, () => {
  console.log('\n' + '='.repeat(50));
  console.log('  🚀 バックエンドサーバー起動');
  console.log('='.repeat(50));
  console.log(`  URL: http://localhost:${PORT}`);
  console.log(`  Google認証: http://localhost:${PORT}/auth/google`);
  console.log(`  通知テスト: http://localhost:${PORT}/api/notify-now`);
  console.log('='.repeat(50));
  if (!fs.existsSync(TOKEN_PATH)) {
    console.log('\n📌 次のステップ: ブラウザで以下を開いてGoogle認証を完了してください');
    console.log(`   → http://localhost:${PORT}/auth/google\n`);
  }
});
