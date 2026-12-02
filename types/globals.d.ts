// レンダラで preload から公開されるグローバル（preload.js の contextBridge と対応）。
export {};

declare global {
  interface Window {
    // 更新内容のお知らせ（src/release-notes.js。新しいバージョンが先頭）
    RELEASE_NOTES: {
      version: string;
      date: string;
      // type: 'new'＝新機能 / 'improve'＝改善 / 'fix'＝不具合修正
      items: { type: 'new' | 'improve' | 'fix'; text: string }[];
    }[];
    appInfo: {
      name: string;
      targetUrl: string;
    };
    appApi: {
      // 現在のバージョン（main の app.getVersion()）
      getVersion: () => Promise<string>;
      clearSession: () => Promise<boolean>;
      // 保存した担当者（無ければ null）。userId は手動入力で確定したときの入力値（ユーザーID／担当者コード）。
      getIdentity: () => Promise<{ code: string; name?: string; userId?: string } | null>;
      setIdentity: (obj: { code: string; name: string; userId?: string }) => Promise<boolean>;
      checkUpdate: () => Promise<{
        available: boolean;
        current: string;
        version?: string;
        dev?: boolean;
        error?: string;
      }>;
      // 例外は投げない。失敗時は ok=false と error（メッセージ）を返す。
      startUpdate: () => Promise<{ ok: boolean; error?: string }>;
      quitAndInstall: () => Promise<void>;
      onUpdateStatus: (
        cb: (data: {
          state: 'available' | 'none' | 'downloading' | 'downloaded' | 'error';
          // state='error' のときだけ付く: 更新確認中（'check'）／ダウンロード中（'download'）／更新の適用中（'install'）
          phase?: 'check' | 'download' | 'install';
          version?: string;
          percent?: number;
          message?: string;
        }) => void
      ) => () => void;
    };
  }
}
