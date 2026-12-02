const {
  app,
  BrowserWindow,
  shell,
  ipcMain,
  session,
  net,
  Tray,
  Menu,
  nativeImage,
  Notification,
  dialog
} = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
// electron-updater は require 時に app へ触れるため、遅延取得（getUpdater）で扱う。
const electronUpdater = require('electron-updater');
// 自動更新トークン（ビルド時に scripts/gen-token.js が src/update-token.js を生成）。
// private リポジトリの Releases を GitHub API 経由で読むための読み取り専用トークン。
// 開発起動やトークン未設定ビルドではファイルが無いため、安全に空文字へフォールバックする。
let UPDATE_TOKEN = '';
try {
  UPDATE_TOKEN = require('./src/update-token').UPDATE_TOKEN || '';
} catch {
  // 未生成（dev 起動など）: トークン無しで続行（更新チェックは失敗するのみ）
}

const RK_PARTITION = 'persist:rkanri';
const RK_ORIGIN = 'https://rkanri.genech.co.jp';

// 自動更新の配信元（package.json の build.publish と一致させること）。
const UPDATE_OWNER = 'ProGTST';
const UPDATE_REPO = 'NippoHokoku';

// ---- ブラウザ表示モード（トレイ常駐＋ローカル proxy。新仕様.md §11） --------
const LOCAL_HOST = 'nippo.local';
// ブラウザ表示用ポート。先頭から順に試し、確保できたものを使う。
// 80 が Docker/WSL 等（Go 製 HTTP サーバー）に奪われている環境では 8090 にフォールバックする。
const LOCAL_PORTS = [80, 8090];
let activePort = null; // 実際に確保できたポート（全滅時は null＝ブラウザ表示は無効）
const ALLOWED_HOSTS = new Set(['nippo.local', '127.0.0.1', 'localhost']);
// ブラウザから中継してよい rkanri エンドポイントの許可リスト（任意 URL 転送は不可）
const API_WHITELIST = new Set([
  'getNippoList',
  'getTotal',
  'gethistory',
  'getTantoList',
  'registData',
  'deleteData'
]);
let httpServer = null;
let serverToken = ''; // 起動ごとのランダムトークン（配信 HTML に httpOnly Cookie で付与し /api で検証）
let tray = null;
let loginWin = null; // ブラウザ起点ログイン時に開く SSO ウィンドウ
let browserLoginInFlight = null; // ブラウザ起点ログインの多重実行防止（二度押しで窓が2枚開くのを防ぐ）

let mainWindow = null;
let autoUpdater = null; // 遅延初期化（app 準備後に一度だけ生成）
// 直近ログインの Microsoft メール（GetCredentialType の username を捕捉。§本人特定）。
// サイレント SSO では捕捉されないため、確定後は identity.json に永続化して補完する。
let capturedEmail = null;

// ---- 本人特定: Microsoft ログインメールの捕捉 -----------------------------
// 認可コードフローのため id_token はクライアントに来ない。メール入力→「次へ」で飛ぶ
// GetCredentialType の POST body（JSON の username）＝ログインメールを捕捉する。
// username のみを持つ GetCredentialType だけを対象とし、パスワードを含む POST には触れない。
function setupSsoEmailCapture() {
  const ses = session.fromPartition(RK_PARTITION);
  ses.webRequest.onBeforeRequest(
    { urls: ['https://login.microsoftonline.com/common/GetCredentialType*'] },
    (details, callback) => {
      try {
        const up = details.uploadData;
        if (details.method === 'POST' && up && up[0] && up[0].bytes) {
          const json = JSON.parse(up[0].bytes.toString('utf8'));
          const u = json && json.username;
          if (typeof u === 'string' && u.includes('@')) capturedEmail = u.trim();
        }
      } catch (e) {
        // 解析失敗は無視（捕捉できないだけ。永続化 identity でフォールバック）
      }
      callback({ cancel: false });
    }
  );
}

// ---- 本人特定: 確定した担当者情報の永続化（userData/identity.json） --------
function identityPath() {
  return path.join(app.getPath('userData'), 'identity.json');
}
// 失敗時は動作継続を優先して null/false を返すが、原因追跡のためログには必ず残す
// （未作成＝ENOENT は正常系なので出さない）。
function readIdentity() {
  try {
    return JSON.parse(fs.readFileSync(identityPath(), 'utf8'));
  } catch (e) {
    if (!(e && /** @type {any} */ (e).code === 'ENOENT'))
      console.error('[nippo] identity read failed:', (e && e.message) || e);
    return null;
  }
}
// 書き込み途中のクラッシュで identity.json が壊れないよう、一時ファイルへ書いてから
// rename で置き換える（同一ディレクトリ内の rename は既存ファイルを置換する）。
function writeIdentity(obj) {
  const dest = identityPath();
  const tmp = dest + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj));
    fs.renameSync(tmp, dest);
    return true;
  } catch (e) {
    console.error('[nippo] identity write failed:', (e && e.message) || e);
    try {
      fs.unlinkSync(tmp);
    } catch (e2) {
      /* 一時ファイルが無ければ何もしない */
    }
    return false;
  }
}
function clearIdentity() {
  try {
    fs.unlinkSync(identityPath());
  } catch (e) {
    // 無ければ何もしない（それ以外の失敗はログに残す）
    if (!(e && /** @type {any} */ (e).code === 'ENOENT'))
      console.error('[nippo] identity clear failed:', (e && e.message) || e);
  }
}

// ---- ブラウザ表示モード: rkanri への proxy（persist:rkanri の Cookie/XSRF 付与）----
// ブラウザは同一オリジンの /api を叩き、main が persist:rkanri セッションで rkanri へ中継する。
// これによりデスクトップ版の webview.executeJavaScript と同じ認証状態で API を呼べる。
function proxyToRkanri(endpoint, bodyStr) {
  return new Promise((resolve) => {
    const ses = session.fromPartition(RK_PARTITION);
    ses.cookies
      .get({ url: RK_ORIGIN })
      .then((cookies) => {
        let xsrf = '';
        const c = cookies.find((x) => x.name === 'XSRF-TOKEN');
        if (c) {
          try {
            xsrf = decodeURIComponent(c.value);
          } catch (e) {
            xsrf = c.value;
          }
        }
        const req = net.request({
          method: 'POST',
          url: RK_ORIGIN + '/kanri/nippo/' + endpoint,
          session: ses,
          useSessionCookies: true
        });
        req.setHeader('accept', 'application/json, text/plain, */*');
        req.setHeader('content-type', 'application/json');
        if (xsrf) req.setHeader('x-xsrf-token', xsrf);
        // チャンク境界で UTF-8 のマルチバイト文字が分断され得るため、Buffer のまま集めて
        // 最後に一括デコードする（チャンクごとの文字列連結は日本語を化けさせる）。
        /** @type {Buffer[]} */
        const chunks = [];
        req.on('response', (resp) => {
          resp.on('data', (ch) => chunks.push(Buffer.from(ch)));
          resp.on('end', () =>
            resolve({
              ok: resp.statusCode >= 200 && resp.statusCode < 300,
              status: resp.statusCode,
              body: Buffer.concat(chunks).toString('utf8')
            })
          );
        });
        req.on('error', (e) =>
          resolve({ ok: false, status: 0, body: '', error: String((e && e.message) || e) })
        );
        req.write(bodyStr);
        req.end();
      })
      .catch((e) =>
        resolve({ ok: false, status: 0, body: '', error: String((e && e.message) || e) })
      );
  });
}

// getTantoList 全件を取得し、ログイン切れとサーバー障害を区別して返す。
// 判定基準は API 中継の isLoginBounce と同じ（2xx/3xx かつ JSON でない＝ログイン画面へ弾かれた、
// または 419＝セッション切れで CSRF チェックに弾かれた）。
// 返り値: 成功 { list }／ログイン切れ { error: 'login' }／
//         サーバー障害（4xx/5xx・通信エラー status 0・JSON だが配列でない）{ error: 'server', message }。
async function proxyGetTantoList() {
  const r = await proxyToRkanri('getTantoList', JSON.stringify({ svalue: '' }));
  const parsed = tryParseJson(r.body);
  if (isLoginBounce(r, parsed)) return { error: 'login' };
  if (!r.ok) {
    const message =
      r.status === 0
        ? `日報システムに接続できませんでした（通信エラー: ${r.error || '不明'}）。`
        : `日報システムがエラーを返しました（状態コード ${r.status}）。`;
    return { error: 'server', message };
  }
  if (!parsed.ok || !Array.isArray(parsed.value))
    return {
      error: 'server',
      message: `日報システムの応答が想定外の形式でした（担当者一覧を取得できません。状態コード ${r.status}）。`
    };
  return { list: parsed.value };
}

// ---- サイレント SSO: 非表示ウィンドウでセッションを再確立する ---------------
// rkanri のセッション Cookie は expires を持たない session cookie のため、アプリ終了
// （＝PC 再起動）で失われる。一方 IdP（desknet's NEO ポータル / Microsoft）の永続 Cookie は
// persist:rkanri にディスク保存されて生き残る。
// デスクトップ版が「自動認証」されて見えるのは、webview が rkanri を読み込む際に
// この残った IdP Cookie でリダイレクト連鎖（JS・自動 POST を含む）を完走し、無操作のまま
// rkanri セッションを取り直しているため。
// 一方 proxyToRkanri の net.request は素の HTTP クライアントで連鎖を完走できず、ログイン
// HTML が返るだけなので、ブラウザ表示モードでは毎回の対話ログインが必要になっていた。
// そこで同じことを非表示の BrowserWindow（同一パーティション）で行う。成功すれば以降の
// proxy 呼び出しはそのまま通る。ユーザー操作が必要な状態（IdP 上に留まる）なら諦め、
// 従来どおり /api/login の対話ログインへ委ねる。
// 返り値: 成功＝担当者マスタ全件（成立確認で取得済みのものをそのまま返す）／失敗＝null。
const SSO_WARMUP_TIMEOUT_MS = 20000; // 全体の安全弁
const SSO_WARMUP_SETTLE_MS = 3000; // 遷移が止まり「これ以上進まない」と判断するまでの猶予
let ssoWarmupInFlight = null; // 同時実行防止（起動時ウォームアップと whoami の競合を避ける）

function silentSsoWarmup() {
  if (ssoWarmupInFlight) return ssoWarmupInFlight;
  // 対話ログイン中は同一パーティションを触らない（フローの衝突を避ける）。
  if (loginWin && !loginWin.isDestroyed()) return Promise.resolve(null);
  const p = new Promise((resolve) => {
    let win = null;
    let done = false;
    let settle = null;
    let hardStop = null;
    const finish = (val) => {
      if (done) return;
      done = true;
      clearTimeout(settle);
      clearTimeout(hardStop);
      try {
        if (win && !win.isDestroyed()) win.destroy(); // 見えない窓を残さない
      } catch (e) {
        /* noop */
      }
      win = null;
      // 現地での切り分け用（対話ログインが必要なのか、サイレントで復帰できたのか）。
      console.log('[nippo] silent SSO warmup: ' + (val ? 'ok' : 'give up'));
      resolve(val);
    };
    try {
      win = new BrowserWindow({
        show: false, // 決して表示しない
        webPreferences: {
          partition: RK_PARTITION,
          // 非表示ウィンドウは既定でタイマーが間引かれる。SSO の中継ページが
          // setTimeout で自動 POST する実装だと連鎖が止まり得るため無効化する。
          backgroundThrottling: false
        }
      });
    } catch (e) {
      resolve(null);
      return;
    }
    const wc = win.webContents;
    // SSO は複数回リダイレクトするため、遷移が再開したら「諦めタイマー」を取り消す。
    const giveUpSoon = () => {
      clearTimeout(settle);
      settle = setTimeout(() => finish(null), SSO_WARMUP_SETTLE_MS);
    };
    wc.on('did-start-loading', () => clearTimeout(settle));
    wc.on('did-stop-loading', async () => {
      if (done) return;
      // rkanri に戻ってきていればセッション成立を確認する（取得できた一覧をそのまま返す）。
      // サーバー障害は窓を待っても直らないが、打ち切りは従来どおりタイマーに任せる
      // （呼び出し元 ensureRkanriSession は障害を事前に判定済みで、ここはログイン切れ時のみ通る）。
      if (wc.getURL().startsWith(RK_ORIGIN)) {
        const r = await proxyGetTantoList();
        if (r.list) {
          finish(r.list);
          return;
        }
      }
      // 判定中に次の遷移が始まっていたらタイマーを張らない（連鎖の途中なので待つ）。
      if (done || wc.isDestroyed() || wc.isLoading()) return;
      giveUpSoon(); // まだ IdP 上／ログイン画面 → 次の遷移が来なければ打ち切る
    });
    wc.on('did-fail-load', () => {
      if (!done) giveUpSoon(); // リダイレクト中の ERR_ABORTED は did-start-loading で取り消される
    });
    hardStop = setTimeout(() => finish(null), SSO_WARMUP_TIMEOUT_MS);
    win.loadURL(RK_ORIGIN + '/kanri/nippo').catch((e) => {
      // リダイレクト連鎖による中断は失敗ではない（did-fail-load と同じ扱い）
      if (isLoadAborted(e)) return;
      console.error('[nippo] silent SSO load failed:', (e && e.message) || e);
      finish(null);
    });
  });
  ssoWarmupInFlight = p;
  p.then(() => {
    if (ssoWarmupInFlight === p) ssoWarmupInFlight = null;
  });
  return p;
}

// persist:rkanri を消去する（再認証・ログアウト共通）。進行中のサイレント SSO を待ってから
// 消すことで、非表示ウィンドウが消去直後に古いセッションを書き戻すのを防ぐ。
async function clearRkanriSession() {
  if (ssoWarmupInFlight) await ssoWarmupInFlight;
  await session.fromPartition(RK_PARTITION).clearStorageData();
}

// rkanri セッションを確実にした上で担当者マスタ全件を返す。
// 返り値は proxyGetTantoList と同じ形（{ list }／{ error: 'login' }／{ error: 'server', message }）。
// サイレント SSO はログイン切れのときだけ挟む（成功時はその中で取得した一覧を返す）。
// サーバー障害は SSO をやり直しても直らず、未ログイン扱いにすると利用者を不要な対話ログイン
// （＝セッション消去）へ誘導してしまうため、そのまま障害として返す。
async function ensureRkanriSession() {
  const r = await proxyGetTantoList();
  if (r.error !== 'login') return r;
  const list = await silentSsoWarmup();
  return list ? { list } : { error: 'login' };
}

// loadURL の失敗が「次の遷移による中断（ERR_ABORTED / -3）」か。SSO のリダイレクト連鎖で
// 読み込み完了前に JS で次へ遷移すると、loadURL の Promise はこのエラーで reject する。
// 連鎖の途中であり失敗ではないため、打ち切りの判断はタイマー側（did-stop-loading 等）に任せる。
function isLoadAborted(e) {
  const err = /** @type {any} */ (e);
  return !!err && (err.code === 'ERR_ABORTED' || err.errno === -3);
}

function tryParseJson(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (e) {
    return { ok: false, value: text }; // HTML/login 応答
  }
}

// ログイン画面へ弾かれた応答かどうか。net.request はリダイレクトを追従するため、
// セッション切れは「最終的に 2xx でログイン HTML（JSON でない）」として返る
// （追従されずに 3xx のまま返った場合もログインへのリダイレクトとみなす）。
// 4xx/5xx（504 のゲートウェイ HTML 等）や通信エラー（status 0）は含めない。
// ただし 419（CSRF トークン不一致＝ページの有効期限切れ）はログイン切れとして扱う。PC 再起動などで
// rkanri のセッションと XSRF-TOKEN Cookie（約 2 時間で期限切れ）が失われると、POST はログイン画面へ
// 転送される前に CSRF チェックで 419 になり、419 の応答では XSRF-TOKEN が補充されないため、
// 画面を読み込み直す（サイレント SSO）まで 419 が続く。419 は要求が処理される前に弾かれた応答なので、
// 再ログイン後に送り直しても二重登録にはならない。応答本文は JSON（{"message":"CSRF token mismatch."}）
// のこともあるため、本文の形式に関係なく状態コードで判定する。renderer の isLoginResponse と同じ基準。
function isLoginBounce(pr, parsed) {
  return pr.status === 419 || (!parsed.ok && pr.status >= 200 && pr.status < 400);
}

// ブラウザ表示モードの API 中継。ログイン画面へ弾かれた応答（isLoginBounce）のときだけ
// サイレント SSO を挟んで一度だけ再実行する。ログインへリダイレクトされた要求はサーバー側で
// 未処理なので、registData / deleteData のような非冪等 API でも二重実行にはならない。
// 一方 4xx/5xx・通信エラーは、タイムアウト等の裏でサーバー側の登録が完了している可能性があり、
// 再送すると二重登録になり得るため再実行せずそのまま返す（renderer がエラーとして表示する）。
async function proxyWithWarmup(endpoint, bodyStr) {
  let pr = await proxyToRkanri(endpoint, bodyStr);
  let parsed = tryParseJson(pr.body);
  if (isLoginBounce(pr, parsed) && (await silentSsoWarmup())) {
    pr = await proxyToRkanri(endpoint, bodyStr);
    parsed = tryParseJson(pr.body);
  }
  // 復帰できなければ HTML のまま返す（renderer 側でセッション切れとして認証画面に戻る）。
  return { pr, data: parsed.value };
}

// getTantoList 全件から、指定ローカル値（メールの @ より前 or 手動ユーザーID）＝名称4 の行を探す。
function matchTantoByLocal(list, local) {
  local = String(local || '')
    .trim()
    .toLowerCase();
  if (!local) return null;
  return (
    list.find(
      (r) =>
        String(r['名称4'] || '')
          .trim()
          .toLowerCase() === local
    ) || null
  );
}

// 楽々販売の日報入力ページの HTML から、ログインした本人の担当者を取り出す。rkanri はログイン中の
// 利用者に合わせて、ページの初期データ（インラインスクリプトの `tanto: 'P-000184', tantoName: '…'`）を
// サーバー側で書き込んで返す（renderer の PAGE_TANTO_PROBE と同じ判定）。取れなければ null。
function extractPageTanto(html) {
  const c = String(html || '').match(/\btanto\s*:\s*['"](P-\d{6})['"]/);
  if (!c) return null;
  const n = String(html).match(/\btantoName\s*:\s*['"]([^'"]*)['"]/);
  return { code: c[1], name: n ? n[1] : '' };
}
// persist:rkanri のセッションで日報入力ページを GET し、本人の担当者を返す（取れなければ null）。
function fetchPageTanto() {
  return new Promise((resolve) => {
    let req;
    try {
      req = net.request({
        method: 'GET',
        url: RK_ORIGIN + '/kanri/nippo',
        session: session.fromPartition(RK_PARTITION),
        useSessionCookies: true
      });
    } catch (e) {
      console.error('[nippo] 日報入力ページの取得に失敗:', (e && e.message) || e);
      resolve(null);
      return;
    }
    /** @type {Buffer[]} */
    const chunks = [];
    req.on('response', (resp) => {
      resp.on('data', (ch) => chunks.push(Buffer.from(ch)));
      resp.on('end', () => {
        const hit =
          resp.statusCode === 200 ? extractPageTanto(Buffer.concat(chunks).toString('utf8')) : null;
        if (!hit)
          console.error(
            `[nippo] 日報入力ページから担当者を読み取れませんでした（状態コード ${resp.statusCode}。名称4 照合で判定します）`
          );
        resolve(hit);
      });
    });
    req.on('error', (e) => {
      console.error('[nippo] 日報入力ページの取得に失敗:', (e && e.message) || e);
      resolve(null);
    });
    req.end();
  });
}

// ブラウザ表示モードの本人特定（renderer の resolveLoginTanto と同一ロジック）。
// ①メール→名称4 照合 → ②永続化 userId で名称4 再照合 → ③手動入力へ誘導。
// 返り値: 成功 { code, name, identitySaved }／未ログイン { error: 'login' }／照合不可 { error: 'manual' }／
//         サーバー障害 { error: 'server', message }（画面でエラー表示する。対話ログインへは進めない）。
// identitySaved=false は identity.json の保存失敗（画面で利用者に知らせる）。
async function resolveWhoami() {
  // セッション切れならサイレント SSO で復帰を試みる（デスクトップ版の自動認証と同等）。
  const r = await ensureRkanriSession();
  if (r.error === 'server') {
    console.error('[nippo] whoami: 担当者一覧を取得できません:', r.message);
    return { error: 'server', message: r.message };
  }
  if (!r.list) return { error: 'login' }; // rkanri 未ログイン（要 対話ログイン）
  // ⓪ 楽々販売が日報入力ページに書き込んだ本人の担当者を最優先で使う（renderer の readPageTanto と同じ）。
  //    名称4 が未登録の人もログインできるようにするため。読み取れなければ名称4 照合（①〜③）へ。
  const page = await fetchPageTanto();
  if (page) return { code: page.code, name: page.name };
  const list = r.list;
  // ① SSO自動照合: 今回ログインのメール（@ より前）＝名称4
  if (capturedEmail) {
    const local = capturedEmail.split('@')[0];
    const hit = matchTantoByLocal(list, local);
    if (hit) {
      const ok = writeIdentity({
        email: capturedEmail,
        code: hit.key,
        name: hit['名称1'] || '',
        userId: local
      });
      return { code: hit.key, name: hit['名称1'] || '', identitySaved: ok };
    }
  }
  // ② 永続化 userId（前回SSO/手動の確定値）で現在のマスタを再照合
  // 使うのは「今回のメールが取れない」「保存済み email が空（どのメールで確定したか不明。
  // メール無しで手動確定した人が毎回手動入力にならないよう許可）」「今回のメールと保存済み email が
  // 同じ（大文字小文字は無視）」のいずれかの場合だけ。今回のメールが保存済みと異なるのは、同じ PC で
  // 別人がログインした場合であり、②を使うと前の人として入ってしまうため③（手動入力）へ回す。
  const saved = readIdentity();
  const sameAccount =
    !capturedEmail ||
    !(saved && saved.email) ||
    capturedEmail.trim().toLowerCase() === String(saved.email).trim().toLowerCase();
  if (saved && saved.userId && sameAccount) {
    const hit = matchTantoByLocal(list, saved.userId);
    if (hit) {
      const ok = writeIdentity({
        email: capturedEmail || saved.email || '',
        code: hit.key,
        name: hit['名称1'] || '',
        userId: saved.userId
      });
      return { code: hit.key, name: hit['名称1'] || '', identitySaved: ok };
    }
  }
  // ③ 自動照合できず → 手動入力へ（rkanri にはログイン済み）
  return { error: 'manual' };
}

// 第2フェーズ: 手動入力したユーザーIDで本人を確定する。
// 成功時は手動ユーザーIDを含めて永続化し（次回以降の自動認証）、{ code, name, identitySaved } を返す。
// 該当なしは { error: 'notfound' }、rkanri 未ログインは { error: 'login' }、
// サーバー障害は { error: 'server', message }。
async function handleManualLogin(userId) {
  const r = await ensureRkanriSession();
  if (r.error === 'server') {
    console.error('[nippo] manual-login: 担当者一覧を取得できません:', r.message);
    return { error: 'server', message: r.message };
  }
  if (!r.list) return { error: 'login' };
  const list = r.list;
  const hit = matchTantoByLocal(list, userId);
  if (!hit) return { error: 'notfound' };
  const id = {
    email: capturedEmail || '',
    code: hit.key,
    name: hit['名称1'] || '',
    userId: String(userId).trim()
  };
  const ok = writeIdentity(id);
  return { code: id.code, name: id.name, identitySaved: ok };
}

// ブラウザ起点ログイン: SSO ログイン用ウィンドウ（persist:rkanri）を開き、ログイン完了を待つ。
// 返り値: 成立 { ok: true }／中断・時間切れ { ok: false, error: 'login' }／
//         rkanri に戻った後のサーバー障害 { ok: false, error: 'server', message }。
function openLoginWindow() {
  return new Promise((resolve) => {
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      try {
        if (loginWin && !loginWin.isDestroyed()) loginWin.close();
      } catch (e) {
        /* noop */
      }
      loginWin = null;
      resolve(val);
    };
    loginWin = new BrowserWindow({
      width: 520,
      height: 540,
      title: '日報入力 ログイン',
      autoHideMenuBar: true,
      webPreferences: { partition: RK_PARTITION }
    });
    loginWin.setMenuBarVisibility(false);
    // 読込失敗はウィンドウにエラーページが出るため利用者は閉じて中断できる。原因はログに残す
    // （リダイレクト連鎖による中断 ERR_ABORTED は失敗ではないので出さない）。
    loginWin.loadURL(RK_ORIGIN + '/kanri/nippo').catch((e) => {
      if (!isLoadAborted(e))
        console.error('[nippo] login window load failed:', (e && e.message) || e);
    });
    // ログイン切れ（IdP 上・ログイン画面）の間は利用者の操作を待つ。サーバー障害の判定は、
    // 窓が rkanri に戻ってきた後だけ行う（IdP 上での一時的な 5xx でログイン途中に打ち切らないため）。
    loginWin.webContents.on('did-stop-loading', async () => {
      if (done || !loginWin || loginWin.isDestroyed()) return;
      const onRkanri = loginWin.webContents.getURL().startsWith(RK_ORIGIN);
      const r = await proxyGetTantoList();
      if (r.list)
        finish({ ok: true }); // rkanri にログイン成立
      else if (r.error === 'server' && onRkanri) {
        console.error('[nippo] login window: ログイン後に担当者一覧を取得できません:', r.message);
        finish({ ok: false, error: 'server', message: r.message });
      }
    });
    loginWin.on('closed', () => {
      if (!done) {
        done = true;
        loginWin = null;
        resolve({ ok: false, error: 'login' }); // ユーザーが閉じた＝ログイン中断
      }
    });
    setTimeout(() => finish({ ok: false, error: 'login' }), 180000); // 安全弁（3分）
  });
}

// POST /api/login: 対話ログインでメールを確実に捕捉するため一旦セッションを消してから開く。
// - 捕捉メール（capturedEmail）は消す: 今回のログインで捕捉できなかった場合に、前回ログインの
//   メールで照合して別人と確定してしまうのを防ぐため（正しさに必要）。
// - 永続化 identity は消さない: 手動ユーザーID 利用者が毎回入力し直しになるのを防ぎ、ログインを
//   中断しても本人情報が失われないようにする。アカウント切替時の破棄は /api/logout（再認証）が担う。
// - 多重実行防止: 二度押しで進行中ログインのセッションを消したり窓を2枚開いたりしないよう、
//   進行中なら既存のログイン窓を前面に出して同じ Promise を返す（silentSsoWarmup と同じ方式）。
// - サーバー障害（4xx/5xx・通信エラー）のときはセッションを消さずに { error: 'server', message } を返す。
function handleBrowserLogin() {
  if (browserLoginInFlight) {
    try {
      if (loginWin && !loginWin.isDestroyed()) {
        if (loginWin.isMinimized()) loginWin.restore();
        loginWin.show();
        loginWin.focus();
      }
    } catch (e) {
      /* noop */
    }
    return browserLoginInFlight;
  }
  const p = (async () => {
    // サーバー障害中はログインし直しても直らない。セッション（IdP の永続 Cookie を含む）を消すと
    // 復旧後のサイレント SSO もできなくなるため、消去の前に障害かどうかを確認して止める。
    const pre = await proxyGetTantoList();
    if (pre.error === 'server') {
      console.error('[nippo] login: サーバー障害のためセッションを消去せずに中止:', pre.message);
      return { error: 'server', message: pre.message };
    }
    await clearRkanriSession();
    capturedEmail = null;
    const r = await openLoginWindow();
    if (r.error === 'server') return { error: 'server', message: r.message };
    if (!r.ok) return { error: 'login' };
    return await resolveWhoami();
  })();
  browserLoginInFlight = p;
  const release = () => {
    if (browserLoginInFlight === p) browserLoginInFlight = null;
  };
  p.then(release, release);
  return p;
}

// POST /api/logout: セッションと本人情報を破棄。
async function handleBrowserLogout() {
  await clearRkanriSession();
  capturedEmail = null;
  clearIdentity();
}

// ---- ブラウザ表示モード: ローカル HTTP サーバー（127.0.0.1 限定） -----------
function localContentType(name) {
  if (name.endsWith('.html')) return 'text/html; charset=utf-8';
  if (name.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (name.endsWith('.css')) return 'text/css; charset=utf-8';
  if (name.endsWith('.png')) return 'image/png';
  return 'application/octet-stream';
}
function hostOf(req) {
  return String(req.headers.host || '')
    .split(':')[0]
    .toLowerCase();
}
function sendLocalJson(res, obj, status) {
  res.writeHead(status || 200, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  });
  res.end(JSON.stringify(obj));
}
function serveLocalFile(res, name) {
  try {
    const buf = fs.readFileSync(path.join(__dirname, 'src', name));
    const headers = { 'content-type': localContentType(name), 'cache-control': 'no-store' };
    // 画面配信時に httpOnly のセッショントークンを渡し、/api で検証する（他プロセス対策）
    if (name === 'index.html')
      headers['set-cookie'] = `nippo_token=${serverToken}; HttpOnly; SameSite=Strict; Path=/`;
    res.writeHead(200, headers);
    res.end(buf);
  } catch (e) {
    res.writeHead(404);
    res.end('not found');
  }
}
// 正当な画面（自サーバーが配信した index.html）のオリジン一覧。
// ブラウザは browserUrl（nippo.local か 127.0.0.1）で開くが、利用者が localhost で直接開く
// こともあるため「ALLOWED_HOSTS の各ホスト × 実際に確保したポート（80 は省略形）」に限る。
function allowedOrigins() {
  if (!activePort) return new Set();
  const suffix = activePort === 80 ? '' : ':' + activePort;
  return new Set([...ALLOWED_HOSTS].map((h) => `http://${h}${suffix}`));
}
// /api 呼び出しの認可（新仕様.md §11.6）:
// - トークン Cookie（httpOnly）がサーバー保持値と一致すること。
// - Origin があれば「http://<許可ホスト>[:<確保ポート>]」と完全一致すること（ポート違いの別サービス等を拒否）。
// - POST は Origin 必須（ブラウザは同一オリジンでも POST には Origin を付ける。GET の同一オリジン
//   fetch は Origin を付けないため、GET（/api/whoami・/api/update-info）は Origin 無しを許容する）。
// - POST は content-type: application/json 必須（他サイトからの「単純リクエスト」では付けられず、
//   付けると CORS プリフライト（OPTIONS）になり本サーバーは許可しないため、クロスオリジン送信を防げる）。
// 注: これらはブラウザ経由の攻撃（他サイト・DNS リバインディング等）への対策であり、同一ユーザー権限で
//     動く他のローカルプロセスはヘッダを自由に偽装でき、トークンも GET / で取得できるため防げない。
function apiAuthorized(req) {
  const m = String(req.headers.cookie || '').match(/nippo_token=([^;]+)/);
  if (!m || m[1] !== serverToken) return false;
  const origin = req.headers.origin;
  if (origin) {
    if (!allowedOrigins().has(String(origin).toLowerCase())) return false;
  } else if (req.method !== 'GET') {
    return false;
  }
  if (req.method === 'POST') {
    const ct = String(req.headers['content-type'] || '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    if (ct !== 'application/json') return false;
  }
  return true;
}
// 要求本文を読み切る。チャンク境界で UTF-8 のマルチバイト文字が分断され得るため、
// Buffer のまま集めて最後に一括デコードする。
function readLocalBody(req) {
  return new Promise((resolve) => {
    /** @type {Buffer[]} */
    const chunks = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}
function startLocalServer() {
  serverToken = crypto.randomBytes(24).toString('hex');
  httpServer = http.createServer(async (req, res) => {
    try {
      if (!ALLOWED_HOSTS.has(hostOf(req))) {
        res.writeHead(403);
        res.end('forbidden');
        return;
      }
      const pathname = new URL(req.url, 'http://nippo.local').pathname;

      // 静的配信（UI）
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html'))
        return serveLocalFile(res, 'index.html');
      if (req.method === 'GET' && pathname === '/renderer.js')
        return serveLocalFile(res, 'renderer.js');
      if (req.method === 'GET' && pathname === '/release-notes.js')
        return serveLocalFile(res, 'release-notes.js');
      if (req.method === 'GET' && pathname === '/styles.css')
        return serveLocalFile(res, 'styles.css');
      if (req.method === 'GET' && pathname === '/icon.png') return serveLocalFile(res, 'icon.png');
      if (req.method === 'GET' && pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }

      // API（rkanri への proxy ＋ 本人特定/ログイン）
      if (pathname.startsWith('/api/')) {
        if (!apiAuthorized(req)) {
          res.writeHead(403);
          res.end('forbidden');
          return;
        }
        const action = pathname.slice('/api/'.length);
        if (req.method === 'GET' && action === 'whoami')
          return sendLocalJson(res, await resolveWhoami());
        // ブラウザ表示版の更新案内用（ブラウザからは更新できないため、有無と版数だけ返す）
        if (req.method === 'GET' && action === 'update-info')
          return sendLocalJson(res, await getUpdateInfoCached());
        if (req.method === 'POST' && action === 'login')
          return sendLocalJson(res, await handleBrowserLogin());
        if (req.method === 'POST' && action === 'manual-login') {
          const body = await readLocalBody(req);
          let uid = '';
          try {
            uid = (JSON.parse(body || '{}').userId || '').toString();
          } catch (e) {
            uid = '';
          }
          return sendLocalJson(res, await handleManualLogin(uid));
        }
        if (req.method === 'POST' && action === 'logout') {
          await handleBrowserLogout();
          return sendLocalJson(res, { ok: true });
        }
        if (req.method === 'POST' && API_WHITELIST.has(action)) {
          const body = await readLocalBody(req);
          const { pr, data } = await proxyWithWarmup(action, body || '{}');
          return sendLocalJson(res, { ok: pr.ok, status: pr.status, data });
        }
        res.writeHead(404);
        res.end('not found');
        return;
      }
      res.writeHead(404);
      res.end('not found');
    } catch (e) {
      // 原因を追えるよう必ずログに残す（ブラウザ側には 500 として返り、エラー表示される）
      console.error(
        '[nippo] local server request failed:',
        req.method,
        req.url,
        (e && e.stack) || e
      );
      try {
        res.writeHead(500);
        res.end('error');
      } catch (e2) {
        console.error('[nippo] local server error response failed:', (e2 && e2.message) || e2);
      }
    }
  });
  // 確保できたポートを記録する（browserUrl はこのポートで URL を生成する）。
  httpServer.on('listening', () => {
    const addr = httpServer.address();
    activePort = addr && typeof addr === 'object' ? addr.port : null;
    console.log('[nippo] local server listening on 127.0.0.1:' + activePort);
  });
  // ポート競合（EADDRINUSE）は次の候補へフォールバックし、全滅したらブラウザ表示を無効化して通知する。
  // listen 失敗は同期例外ではなく 'error' イベントで飛ぶため、ここで一元的に扱う。
  let portIndex = 0;
  httpServer.on('error', (e) => {
    const code = e && /** @type {any} */ (e).code;
    if (code === 'EADDRINUSE' && portIndex < LOCAL_PORTS.length - 1) {
      const busy = LOCAL_PORTS[portIndex];
      portIndex += 1;
      const next = LOCAL_PORTS[portIndex];
      console.error(`[nippo] port ${busy} in use, retrying on ${next}`);
      httpServer.listen(next, '127.0.0.1'); // 同一 server で次候補を再試行
      return;
    }
    // 全候補が使用中 → デスクトップ版は動くが、ブラウザ表示は利用不可。
    activePort = null;
    console.error('[nippo] local server error:', (e && e.message) || e);
    notifyBrowserUnavailable();
  });
  httpServer.listen(LOCAL_PORTS[0], '127.0.0.1');
}
// OS 通知を出す（トレイ常駐中は画面が無いため、結果・失敗は通知で知らせる）。
function notify(title, body) {
  try {
    new Notification({ title, body }).show();
  } catch (e) {
    console.error('[nippo] notify failed:', (e && e.message) || e);
  }
}
// ①: ブラウザ表示が使えないことをユーザーへ通知する（無言失敗を避ける）。
function notifyBrowserUnavailable() {
  notify(
    '日報入力：ブラウザ表示は利用できません',
    `ポート ${LOCAL_PORTS.join(' / ')} が他アプリ（Docker/WSL 等）に使用されているため、` +
      'ブラウザ表示を無効化しました。デスクトップ画面はそのままご利用いただけます。'
  );
}

// ---- トレイ常駐 / 自動起動 / hosts 追記 -----------------------------------
function showDesktop() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  } else {
    createWindow();
  }
}
// ブラウザ表示用 URL。hosts に nippo.local があれば nippo.local、無ければ 127.0.0.1。
// 実際に確保したポート（80 なら省略、8090 等なら :ポートを付与）を反映する。
// ②: 80 が奪われ 8090 で待ち受けている場合、nippo.local も :8090 を付けないと
//     暗黙の 80 番＝競合相手（Docker 等）に繋がってしまうため必ずポートを揃える。
function browserUrl() {
  const port = activePort || LOCAL_PORTS[0];
  const suffix = port === 80 ? '' : ':' + port;
  const host = hostsHasEntry() ? LOCAL_HOST : '127.0.0.1';
  return `http://${host}${suffix}/`;
}
function openInBrowser() {
  // サーバーが確保できていなければ開いても競合相手の 404 に繋がるだけなので通知に留める。
  if (!activePort) {
    notifyBrowserUnavailable();
    return;
  }
  shell.openExternal(browserUrl());
}
function setupTray() {
  try {
    const icon = nativeImage.createFromPath(path.join(__dirname, 'build', 'icon.ico'));
    tray = new Tray(icon);
    tray.setToolTip('日報入力');
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: 'ブラウザで開く', click: () => openInBrowser() },
        { label: 'デスクトップ画面を開く', click: () => showDesktop() },
        {
          label: 'ブラウザ表示を有効化（hosts に nippo.local を追記）',
          click: () => ensureHostsEntry(true)
        },
        { type: 'separator' },
        // デスクトップ画面を開かずに常駐している場合（自動起動・ブラウザ表示のみ利用）でも更新できるようにする
        { label: '更新を確認', click: () => trayCheckUpdate() },
        { type: 'separator' },
        {
          label: '終了',
          click: () => app.quit()
        }
      ])
    );
    tray.on('double-click', () => showDesktop());
  } catch (e) {
    console.error('[nippo] tray setup failed:', (e && e.message) || e);
  }
}
function setupAutostart() {
  try {
    // 開発時は自動起動を登録しない
    if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: true, args: ['--tray'] });
  } catch (e) {
    console.error('[nippo] autostart setup failed:', (e && e.message) || e);
  }
}
// hosts に「127.0.0.1 nippo.local」の“有効な”行があるかを厳密判定する。
// コメント（#）は無効とみなし、IP が 127.0.0.1 で nippo.local をホスト名トークンに
// 含む非コメント行のみ「存在」とする（コメントアウト行は存在扱いにしない）。
function hostsHasEntry() {
  try {
    const hostsPath = (process.env.SystemRoot || 'C:\\Windows') + '\\System32\\drivers\\etc\\hosts';
    const content = fs.readFileSync(hostsPath, 'utf8');
    return content.split(/\r?\n/).some((line) => {
      const active = line.split('#')[0].trim(); // 行内コメントを除去
      if (!active) return false;
      const parts = active.split(/\s+/);
      return (
        parts[0] === '127.0.0.1' && parts.slice(1).some((h) => h.toLowerCase() === 'nippo.local')
      );
    });
  } catch (e) {
    return false;
  }
}
// hosts 追記に失敗した（UAC 拒否・書き込み失敗等）ことを通知する。
function notifyHostsFailed() {
  notify(
    '日報入力：ブラウザ表示（nippo.local）を有効化できませんでした',
    '管理者権限の確認（UAC）が拒否されたか、hosts の書き込みに失敗しました。' +
      'トレイメニューの「ブラウザ表示を有効化」から再実行できます（http://127.0.0.1 では表示できます）。'
  );
}
// hosts に「127.0.0.1 nippo.local」を追記（管理者権限で昇格）。拒否時はブラウザ表示が無効になるだけ。
// 昇格したスクリプトの終了を待って（Start-Process -Wait）hosts を再判定し、失敗は必ず通知・ログする。
// manual=true（トレイメニューから実行）のときは「既に有効」「有効化した」も通知する。
function ensureHostsEntry(manual) {
  if (hostsHasEntry()) {
    if (manual) notify('日報入力：ブラウザ表示は有効です', `${browserUrl()} で開けます。`);
    return true;
  }
  try {
    const ps1 = path.join(app.getPath('userData'), 'add-nippo-hosts.ps1');
    // 昇格側でも厳密判定（非コメントの 127.0.0.1 nippo.local 行のみ存在とみなす）。
    const script =
      '$h = "$env:SystemRoot\\System32\\drivers\\etc\\hosts"\r\n' +
      'if (-not (Select-String -Path $h -Pattern \'^\\s*127\\.0\\.0\\.1\\s+([^#]*\\s)?nippo\\.local(\\s|$|#)\' -Quiet)) { Add-Content -Path $h -Value "`r`n127.0.0.1 nippo.local  # nippo-desktop-app (browser view) - safe to remove" }\r\n';
    // 追記コメントは ASCII のみにする。.ps1 は BOM 無し UTF-8 で書き出すため、
    // 日本語を混ぜると PowerShell 5.1 が ANSI と誤解して文字化けする。
    // 由来が分かるよう nippo-desktop を明記し、不要時に削除してよい旨を添える。
    fs.writeFileSync(ps1, script, 'utf8');
    let settled = false; // 'error' と 'exit' の両方が来ても結果は一度だけ扱う
    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        // PowerShell のシングルクォート文字列に埋め込むため ' を '' でエスケープする。
        // userData パス（＝Windows ユーザー名）に ' が含まれても壊れず、注入もされない。
        // -ArgumentList は配列で渡すと要素を引用符で囲まずに空白でつなぐため、パスに空白が
        // あると -File の値が途中で切れる。1 つの文字列にしてパスを二重引用符で囲む。
        // 注: Windows のパスには " を使えないため、パス中の " のエスケープは考慮しない。
        // -Wait で昇格側の終了を待ち、終了後に hosts を再判定して結果を通知する。
        `Start-Process powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile -ExecutionPolicy Bypass -File "${ps1.replace(/'/g, "''")}"'`
      ],
      { windowsHide: true, detached: true }
    );
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      console.error('[nippo] hosts elevation spawn failed:', (e && e.message) || e);
      notifyHostsFailed();
    });
    child.on('exit', (code) => {
      if (settled) return;
      settled = true;
      if (hostsHasEntry()) {
        console.log('[nippo] hosts entry added');
        if (manual)
          notify('日報入力：ブラウザ表示を有効化しました', `${browserUrl()} で開けます。`);
        return;
      }
      // UAC 拒否時は Start-Process が失敗し、外側の PowerShell が非 0 で終了する
      console.error('[nippo] hosts entry not added (UAC denied or write failed). exit code:', code);
      notifyHostsFailed();
    });
    return true;
  } catch (e) {
    console.error('[nippo] hosts elevation failed:', (e && e.message) || e);
    notifyHostsFailed();
    return false;
  }
}
// インストール／アップデート時に一度だけ hosts 追記を自動試行する。
// マーカーをバージョン単位にすることで「新バージョン起動時に一度」再試行する。
// 既に有効行があれば ensureHostsEntry 内でスキップ（UAC は出ない）。
// 開発（未パッケージ）時は自動昇格しない（トレイの手動メニューから実行可能）。
function ensureHostsEntryOnce() {
  if (!app.isPackaged) return;
  try {
    if (hostsHasEntry()) return; // 既に有効 → 何もしない（UAC も出さない）
    const marker = path.join(app.getPath('userData'), `.hosts-attempted-${app.getVersion()}`);
    if (fs.existsSync(marker)) return; // 同バージョンで試行済み
    fs.writeFileSync(marker, '1');
    ensureHostsEntry(false); // 失敗（UAC 拒否等）は ensureHostsEntry 内で通知・ログする
  } catch (e) {
    console.error('[nippo] hosts auto attempt failed:', (e && e.message) || e);
  }
}

// 更新状態をレンダラーへ通知する（日報一覧右下の更新ボタン制御用）。
function sendUpdateStatus(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('update-status', payload);
  }
}

// autoUpdater を初回アクセス時に生成し、イベントを配線して返す。
function getUpdater() {
  if (autoUpdater) return autoUpdater;
  autoUpdater = electronUpdater.autoUpdater;
  // ボタン押下で明示的にダウンロード＆インストールするため自動DLは無効化。
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  // private リポジトリの Releases を読むため、埋め込みトークンを feed 設定の token として渡す。
  //
  // これが肝心: electron-updater は「token が渡っているときだけ」PrivateGitHubProvider
  // （api.github.com/repos/.../releases 経由）を選ぶ。token 無しだと public 用の
  // GitHubProvider にフォールバックし releases.atom フィードを取りに行くが、private では
  // これが 404 になり更新チェックが失敗する（本アプリで発生していた不具合）。
  // クライアント端末には GH_TOKEN 環境変数が無いため、ここで token を明示する必要がある。
  //
  // 注: addAuthHeader は使わない。あれは全リクエストに Authorization を足すだけで
  // プロバイダ選択を変えられず（＝atom フィードのまま）、さらにダウンロード時の
  // GitHub→S3 リダイレクト先にまで GitHub トークンを送ってしまい失敗し得る。
  // PrivateGitHubProvider は redirect を手動処理し、認証を正しく出し分ける。
  if (UPDATE_TOKEN) {
    autoUpdater.setFeedURL({
      provider: 'github',
      owner: UPDATE_OWNER,
      repo: UPDATE_REPO,
      private: true,
      token: UPDATE_TOKEN
    });
  }
  autoUpdater.on('update-available', (info) =>
    sendUpdateStatus({ state: 'available', version: info && info.version })
  );
  autoUpdater.on('update-not-available', (info) =>
    sendUpdateStatus({ state: 'none', version: info && info.version })
  );
  autoUpdater.on('download-progress', (p) =>
    sendUpdateStatus({ state: 'downloading', percent: p && p.percent })
  );
  autoUpdater.on('update-downloaded', (info) =>
    sendUpdateStatus({ state: 'downloaded', version: info && info.version })
  );
  // phase: ダウンロード中のエラーか（'download'）、更新確認のエラーか（'check'）を画面で区別する。
  autoUpdater.on('error', (err) => {
    const message = String((err && err.message) || err);
    // 適用（quitAndInstall）の最中のエラーは 'install'。electron-updater はダウンロード済みの
    // インストーラが無い場合などに例外を投げず、この error イベントを同期で出すだけで終わる。
    if (installing) installFailed = message;
    sendUpdateStatus({
      state: 'error',
      phase: installing ? 'install' : updateDownloading ? 'download' : 'check',
      message
    });
  });
  return autoUpdater;
}

// 更新のダウンロード中か（'error' イベントのフェーズ判定用）。トレイと画面の両方から使う。
let updateDownloading = false;
// downloadUpdate をダウンロード中フラグ付きで実行する（成否にかかわらず finally で戻す）。
async function downloadUpdateTracked() {
  updateDownloading = true;
  try {
    await getUpdater().downloadUpdate();
  } finally {
    updateDownloading = false;
  }
}

// 更新の適用（インストーラ起動＋再起動）を一度だけ要求する。
// electron-updater の quitAndInstall は 2 回目の呼び出しで install() が false を返すと
// 内部の quitAndInstallCalled を false に戻すため、アプリ終了時の onQuit ハンドラ
// （autoInstallOnAppQuit=true）が install を再実行し、インストーラが 2 回起動してしまう。
// トレイの「更新を確認」と画面の更新ボタンの両方から呼ばれ得るため、2 回目以降は何もしない。
let installRequested = false;
// 適用中（quitAndInstall の呼び出し中）か、その間に出たエラーの内容（'error' イベントのフェーズ判定用）
let installing = false;
let installFailed = '';
function requestInstall() {
  if (installRequested) {
    console.log('[nippo] quitAndInstall は要求済みのため無視しました');
    return;
  }
  installRequested = true;
  installing = true;
  installFailed = '';
  try {
    getUpdater().quitAndInstall();
  } catch (e) {
    // 同期例外で終了処理に進まなかった場合は、やり直せるようにフラグを戻して呼び出し元へ伝える。
    installRequested = false;
    throw e;
  } finally {
    installing = false;
  }
  if (installFailed) {
    // 例外にならない適用失敗（ダウンロードしたインストーラが消えている等）。アプリは終了しないので、
    // 要求済みフラグを戻して再試行できるようにし、画面が無い（トレイ常駐）場合にも分かるよう OS 通知する。
    // 画面へは 'error'（phase:'install'）で通知済み（ボタンを戻してトーストを出す）。
    console.error('[nippo] 更新の適用に失敗:', installFailed);
    installRequested = false;
    notify(
      '日報入力：更新を適用できませんでした',
      'もう一度「更新を確認」または「⬆ 更新」からお試しください。'
    );
  }
}

// window.open の共通ハンドラ: http/https のみ既定ブラウザで開き、アプリ内には新規窓を作らない
// （file: や独自スキーム等は openExternal に渡さない）。
function denyAndOpenExternal({ url }) {
  try {
    const proto = new URL(url).protocol;
    if (proto === 'http:' || proto === 'https:') shell.openExternal(url);
  } catch (e) {
    /* 不正 URL は開かない */
  }
  return /** @type {{ action: 'deny' }} */ ({ action: 'deny' });
}

// <webview>（rkanri を埋め込むゲスト）は mainWindow とは別の webContents のため、
// mainWindow の setWindowOpenHandler は効かない。ゲスト生成時に同じハンドラを付与する。
// （現状 <webview> は allowpopups 無しのため Electron 既定でポップアップ自体が抑止されるが、
//   将来 allowpopups を付けてもアプリ内に窓が開かず既定ブラウザで開くようにしておく）
app.on('web-contents-created', (_e, contents) => {
  if (contents.getType() === 'webview') contents.setWindowOpenHandler(denyAndOpenExternal);
});

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 940,
    minWidth: 1024,
    minHeight: 700,
    title: '日報入力',
    icon: path.join(__dirname, 'build', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // 自前UIの中に rkanri のページを <webview> で埋め込むため有効化する
      webviewTag: true,
      spellcheck: false
    }
  });

  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));

  // 自前 UI（index.html）から window.open された場合は既定ブラウザで開く（アプリ内遷移を防ぐ）。
  // 注: これは mainWindow 自身にのみ効き、<webview> のゲストには効かない
  // （ゲストには app の 'web-contents-created' で同じハンドラを付与している）。
  mainWindow.webContents.setWindowOpenHandler(denyAndOpenExternal);

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// 再認証: webview パーティションのセッション（Cookie 等）を消去し、
// 再読込で Microsoft SSO のログイン画面から入り直せるようにする。
// あわせて本人特定の捕捉メールと永続化 identity を破棄し、別アカウントへの切替に対応する。
ipcMain.handle('clear-session', async () => {
  await clearRkanriSession();
  capturedEmail = null;
  clearIdentity();
  return true;
});

// 現在のバージョン（フッター表示用。版数は package.json を正とし preload に持たない）。
ipcMain.handle('get-version', () => app.getVersion());

// ---- 本人特定 IPC（renderer から利用） ------------------------------------
// 今回ログインで捕捉したメール（サイレント SSO 時は null）。
ipcMain.handle('get-captured-email', () => capturedEmail);
// 永続化した本人情報 {email, code, name}（無ければ null）。
ipcMain.handle('get-identity', () => readIdentity());
// 本人確定時に永続化。
ipcMain.handle('set-identity', (_e, obj) => writeIdentity(obj));
// 本人情報を破棄。
ipcMain.handle('clear-identity', () => {
  clearIdentity();
  return true;
});

// ---- 自動更新（GitHub Releases / electron-updater） -----------------------
// GitHub は稀に一時的な 5xx（503 の "Unicorn" ページ等）やネットワークエラーを返す。
// これらは端末やトークンの問題ではなくサーバー側の一過性障害なので、更新チェックは
// 一時エラーに限り数回リトライしてから諦める（起動時の誤エラー表示を減らす狙い）。
function isTransientUpdateError(e) {
  const msg = String((e && (e.message || e.stack)) || e);
  return (
    /HttpError:\s*(408|425|429|5\d\d)/.test(msg) || // 一時的サーバーエラー / レート超過
    /\b(408|425|429|500|502|503|504)\b/.test(msg) ||
    /(ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|socket hang up|network\s*error)/i.test(
      msg
    )
  );
}

const updateDelay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 更新の有無を確認する（画面の更新ボタン表示判定とトレイの「更新を確認」で共用）。
// 開発（未パッケージ）時は更新チェックできないため available:false を返す。
// 返り値: { available, version, current } / 失敗時は { available:false, current, error }
async function checkUpdateWithRetry() {
  const current = app.getVersion();
  if (!app.isPackaged) return { available: false, current, dev: true };
  const maxAttempts = 3;
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const r = await getUpdater().checkForUpdates();
      const version = r && r.updateInfo && r.updateInfo.version;
      // isUpdateAvailable（electron-updater v6）優先。無ければバージョン相違で判定。
      const available =
        r && typeof r.isUpdateAvailable === 'boolean'
          ? r.isUpdateAvailable
          : !!version && version !== current;
      return { available, version, current };
    } catch (e) {
      lastErr = e;
      // 一時エラーのときだけ待って再試行（1.5s, 3s）。恒久的なエラーは即座に諦める。
      if (attempt < maxAttempts && isTransientUpdateError(e)) {
        await updateDelay(1500 * attempt);
        continue;
      }
      break;
    }
  }
  return {
    available: false,
    current,
    error: String((lastErr && lastErr.message) || lastErr)
  };
}
// ログイン画面の起動時と日報一覧の初期表示時に呼ばれ、結果で更新ボタンの表示を制御する。
ipcMain.handle('check-update', () => checkUpdateWithRetry());

// ブラウザ表示版の更新案内用。ページを開くたびに GitHub へ問い合わせないよう、
// 確認できた結果を 30 分キャッシュする（失敗結果はキャッシュせず次回に再確認する）。
const UPDATE_INFO_TTL_MS = 30 * 60 * 1000;
let updateInfoCache = null; // { at, value }
async function getUpdateInfoCached() {
  if (updateInfoCache && Date.now() - updateInfoCache.at < UPDATE_INFO_TTL_MS)
    return updateInfoCache.value;
  const r = await checkUpdateWithRetry();
  const value = { available: !!r.available, version: r.version || '', current: r.current };
  if (r.error) {
    console.error('[nippo] update-info check failed:', r.error);
    return { ...value, error: true };
  }
  updateInfoCache = { at: Date.now(), value };
  return value;
}

// トレイの「更新を確認」。画面を開いていなくても、確認 → ダウンロード → 再起動して適用まで行う。
// 結果（最新版・失敗・ダウンロード開始）は OS 通知で、更新するかどうかは確認ダイアログで知らせる。
let trayUpdateBusy = false;
async function trayCheckUpdate() {
  if (trayUpdateBusy) {
    notify('日報入力：更新を処理中です', '完了するまでお待ちください。');
    return;
  }
  trayUpdateBusy = true;
  try {
    const r = await checkUpdateWithRetry();
    if (r.dev) {
      notify(
        '日報入力：更新を確認できません',
        '開発環境（未パッケージ）では更新を確認できません。'
      );
      return;
    }
    if (r.error) {
      console.error('[nippo] tray update check failed:', r.error);
      notify(
        '日報入力：更新を確認できませんでした',
        'ネットワーク接続を確認して、しばらくしてから再度お試しください。'
      );
      return;
    }
    if (!r.available) {
      notify('日報入力：最新版です', `現在のバージョン v${r.current} は最新です。`);
      return;
    }
    const { response } = await dialog.showMessageBox({
      type: 'info',
      title: '日報入力',
      message: `新しいバージョン v${r.version} があります（現在 v${r.current}）。`,
      detail:
        '今すぐダウンロードして更新しますか？\n' +
        'ダウンロード後にアプリが再起動します。デスクトップ画面で入力中の内容は保存されません。',
      buttons: ['更新して再起動', '後で'],
      defaultId: 0,
      cancelId: 1,
      noLink: true
    });
    if (response !== 0) return;
    notify('日報入力：更新をダウンロードしています', '完了すると自動で再起動して更新します。');
    // downloadUpdate はダウンロード完了で解決する（進捗は画面が開いていれば更新ボタンにも表示される）
    await downloadUpdateTracked();
    requestInstall();
  } catch (e) {
    const msg = String((e && e.message) || e);
    console.error('[nippo] tray update failed:', msg);
    notify('日報入力：更新に失敗しました', msg.length > 200 ? msg.slice(0, 200) + '…' : msg);
  } finally {
    trayUpdateBusy = false;
  }
}

// 更新ボタン押下 → 最新版をダウンロード（完了は update-downloaded イベントで通知）。
// 例外は投げずに結果を返す（成功 { ok: true }／失敗 { ok: false, error: メッセージ }）。
// IPC の reject は「Error invoking remote method ...」の前置きが付き利用者向けに表示しづらいため。
ipcMain.handle('start-update', async () => {
  try {
    await downloadUpdateTracked();
    return { ok: true };
  } catch (e) {
    const error = String((e && e.message) || e);
    console.error('[nippo] update download failed:', error);
    return { ok: false, error };
  }
});

// ダウンロード済みの更新を適用してアプリを再起動する（二重実行は requestInstall 側で防ぐ）。
ipcMain.handle('quit-and-install', () => {
  requestInstall();
});

// トレイ常駐＋ローカルサーバーは 1 プロセスに限定する。
// 二重起動（exe ダブルクリック等）時は、既存プロセスにデスクトップ画面を出させて終了する。
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => showDesktop());

  app.whenReady().then(() => {
    setupSsoEmailCapture(); // Microsoft ログインからメールを捕捉（本人特定用）
    startLocalServer(); // ブラウザ表示モード用ローカルサーバー（http://nippo.local）
    setupTray(); // トレイ常駐
    setupAutostart(); // ログイン時自動起動（--tray でバックグラウンド起動）
    ensureHostsEntryOnce(); // 初回のみ hosts に nippo.local を追記（昇格）

    // --tray（自動起動）ではウィンドウを出さずバックグラウンド常駐。
    // exe を直接起動した場合は従来どおりデスクトップ画面を表示。
    if (process.argv.includes('--tray')) {
      // バックグラウンド常駐では webview がロードされず rkanri セッションが未確立のため、
      // ここでサイレント SSO を済ませておく（ブラウザ表示を開いた瞬間に使えるようにする）。
      // デスクトップ画面を出す場合は webview が同じことをするので、二重に走らせない。
      // 失敗しても実害は無い（ブラウザ表示時に再試行され、駄目ならログインボタンが出る）。
      silentSsoWarmup();
    } else {
      createWindow();
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) showDesktop();
    });
  });
}

// トレイ常駐のため、ウィンドウを全て閉じても終了しない（終了はトレイの「終了」から）。
app.on('window-all-closed', () => {
  // 常駐維持（何もしない）
});
