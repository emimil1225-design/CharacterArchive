(() => {
  "use strict";

  const storage = window.PC_STORAGE;
  if (!storage || typeof storage.readUnifiedStorage !== "function") {
    return;
  }

  const config = {
    url: "https://ezqdlimhsryphcgcoyoo.supabase.co",
    key: "sb_publishable_VyEWgFzcH_n-Zzo5pZyaXQ_HbLS73Wb",
    documentKey: "main"
  };
  const settingsKey = "characterArchiveCloudSyncSettingsV1";
  const sessionKey = "characterArchiveCloudSyncSessionV1";
  const metadataKey = "characterArchiveCloudSyncMetadataV1";
  const uploadDelayMs = 2200;
  let uploadTimer = 0;
  let isUploading = false;
  let isApplyingRemote = false;
  let lastError = "";

  function parseJson(value, fallback) {
    try {
      return value ? JSON.parse(value) : fallback;
    } catch (error) {
      return fallback;
    }
  }

  function cloneJson(value) {
    return JSON.parse(JSON.stringify(value || {}));
  }

  function readSettings() {
    const settings = parseJson(localStorage.getItem(settingsKey), {});
    return {
      enabled: settings.enabled === true
    };
  }

  function writeSettings(nextSettings = {}) {
    const settings = {
      ...readSettings(),
      ...nextSettings
    };
    settings.enabled = settings.enabled === true;
    localStorage.setItem(settingsKey, JSON.stringify(settings));
    emitStatus();
    return settings;
  }

  function readSession() {
    const session = parseJson(localStorage.getItem(sessionKey), null);
    if (!session || !session.access_token || !session.refresh_token || !session.user || !session.user.id) {
      return null;
    }
    return session;
  }

  function writeSession(session) {
    if (!session || !session.access_token || !session.refresh_token || !session.user) {
      localStorage.removeItem(sessionKey);
      emitStatus();
      return null;
    }
    const safeSession = {
      access_token: session.access_token,
      refresh_token: session.refresh_token,
      expires_at: session.expires_at || Math.floor(Date.now() / 1000) + Number(session.expires_in || 3600),
      user: {
        id: session.user.id,
        email: session.user.email || ""
      }
    };
    localStorage.setItem(sessionKey, JSON.stringify(safeSession));
    emitStatus();
    return safeSession;
  }

  function readMetadata() {
    return parseJson(localStorage.getItem(metadataKey), {
      remoteRevision: 0,
      remoteUpdatedAt: "",
      lastSyncAt: ""
    });
  }

  function writeMetadata(metadata = {}) {
    const next = {
      ...readMetadata(),
      ...metadata
    };
    localStorage.setItem(metadataKey, JSON.stringify(next));
    emitStatus();
    return next;
  }

  function authHeaders(session = readSession()) {
    const headers = {
      apikey: config.key,
      "Content-Type": "application/json"
    };
    if (session && session.access_token) {
      headers.Authorization = `Bearer ${session.access_token}`;
    }
    return headers;
  }

  async function request(path, options = {}) {
    const response = await fetch(`${config.url}${path}`, {
      ...options,
      headers: {
        ...authHeaders(options.session),
        ...(options.headers || {})
      }
    });
    const text = await response.text();
    const data = text ? parseJson(text, text) : null;
    if (!response.ok) {
      const message = data && typeof data === "object" ? (data.msg || data.message || data.error_description || data.error) : data;
      throw new Error(message || `Supabase request failed (${response.status})`);
    }
    return data;
  }

  async function refreshSession() {
    const session = readSession();
    if (!session || !session.refresh_token) {
      return null;
    }
    const now = Math.floor(Date.now() / 1000);
    if (session.expires_at && session.expires_at - now > 90) {
      return session;
    }
    const data = await request("/auth/v1/token?grant_type=refresh_token", {
      method: "POST",
      body: JSON.stringify({ refresh_token: session.refresh_token })
    });
    return writeSession(data);
  }

  async function signIn(email, password) {
    const data = await request("/auth/v1/token?grant_type=password", {
      method: "POST",
      body: JSON.stringify({ email, password })
    });
    writeSession(data);
    writeSettings({ enabled: true });
    await pull({ mode: "newer" });
    // Sign-in must not publish the local snapshot automatically.
    // Cross-device publishing happens only via the explicit upload button.
    return data;
  }

  async function signUp(email, password) {
    await request("/auth/v1/signup", {
      method: "POST",
      body: JSON.stringify({ email, password })
    });
    return signIn(email, password);
  }

  function signOut() {
    localStorage.removeItem(sessionKey);
    writeSettings({ enabled: false });
    emitStatus();
  }

  async function getRemoteDocument() {
    const session = await refreshSession();
    if (!session) {
      return null;
    }
    const query = `/rest/v1/archive_sync_documents?document_key=eq.${encodeURIComponent(config.documentKey)}&select=id,document_key,data,revision,updated_at,updated_by&limit=1`;
    const rows = await request(query, {
      method: "GET",
      session
    });
    return Array.isArray(rows) && rows.length ? rows[0] : null;
  }

  function makeUploadPayload(snapshot, remoteDocument, session) {
    const currentRevision = Number(remoteDocument && remoteDocument.revision ? remoteDocument.revision : 0);
    return {
      user_id: session.user.id,
      document_key: config.documentKey,
      data: cloneJson(snapshot.data || {}),
      revision: currentRevision + 1,
      updated_at: new Date().toISOString(),
      updated_by: "character-archive"
    };
  }

  async function upload(snapshot = storage.readUnifiedStorage(), options = {}) {
    const settings = readSettings();
    if (!settings.enabled && options.force !== true) {
      return null;
    }
    if (isApplyingRemote) {
      return null;
    }
    const session = await refreshSession();
    if (!session) {
      lastError = "로그인이 필요합니다.";
      emitStatus();
      return null;
    }
    if (isUploading) {
      scheduleUpload(snapshot, { force: true });
      return null;
    }
    isUploading = true;
    try {
      const remote = await getRemoteDocument();
      const payload = makeUploadPayload(snapshot, remote, session);
      const rows = await request("/rest/v1/archive_sync_documents?on_conflict=user_id,document_key", {
        method: "POST",
        session,
        headers: {
          Prefer: "resolution=merge-duplicates,return=representation"
        },
        body: JSON.stringify(payload)
      });
      const row = Array.isArray(rows) && rows.length ? rows[0] : payload;
      lastError = "";
      writeMetadata({
        remoteRevision: Number(row.revision || payload.revision || 0),
        remoteUpdatedAt: row.updated_at || payload.updated_at,
        lastSyncAt: new Date().toISOString()
      });
      return row;
    } catch (error) {
      lastError = error && error.message ? error.message : "클라우드 업로드에 실패했습니다.";
      emitStatus();
      return null;
    } finally {
      isUploading = false;
    }
  }

  function scheduleUpload(snapshot, options = {}) {
    if (options.force === true) {
      window.clearTimeout(uploadTimer);
      uploadTimer = window.setTimeout(() => upload(snapshot, { force: true }), 0);
      return;
    }
    if (!readSettings().enabled || !readSession()) {
      return;
    }
    window.clearTimeout(uploadTimer);
    uploadTimer = window.setTimeout(() => upload(snapshot), uploadDelayMs);
  }

  function applyRemoteDocument(remote) {
    if (!remote || !remote.data || typeof remote.data !== "object") {
      return false;
    }
    const current = storage.readUnifiedStorage();
    const hasCurrentData = Boolean(current && current.data && Object.keys(current.data).length);

    // The app keeps legacy per-feature keys in addition to the unified state.
    // On mobile browsers this can consume most of the localStorage quota, so
    // temporarily remove those duplicate mirrors before creating the required
    // pre-restore backup. The unified state remains the source of truth.
    storage.knownMirroredStorageKeys.forEach((key) => {
      try {
        localStorage.removeItem(key);
      } catch (error) {
        // Best effort; the backup attempt below will decide whether we can continue.
      }
    });

    const backup = storage.createAutoBackup(current, { force: true, reason: "cloud-before-restore" });
    if (hasCurrentData && !backup) {
      throw new Error("현재 상태 백업을 만들 저장공간이 부족해서 가져오기를 중단했어요. 기존 백업을 몇 개 삭제한 뒤 다시 시도해 주세요.");
    }

    const snapshot = {
      version: current.version || 10,
      updatedAt: remote.updated_at || new Date().toISOString(),
      data: cloneJson(remote.data)
    };
    isApplyingRemote = true;
    try {
      localStorage.setItem(storage.unifiedStorageKey, JSON.stringify(snapshot));

      // Keep legacy mirrors in sync when quota allows. Some older UI paths and
      // downgrade/test builds still read these keys directly. Failure to mirror
      // one key must never undo the unified cloud snapshot.
      storage.knownMirroredStorageKeys.forEach((key) => {
        try {
          if (Object.prototype.hasOwnProperty.call(snapshot.data, key)) {
            localStorage.setItem(key, JSON.stringify(snapshot.data[key]));
          } else {
            localStorage.removeItem(key);
          }
        } catch (error) {
          // Unified storage remains authoritative.
        }
      });

      writeMetadata({
        remoteRevision: Number(remote.revision || 0),
        remoteUpdatedAt: remote.updated_at || "",
        lastSyncAt: new Date().toISOString()
      });
      return true;
    } finally {
      isApplyingRemote = false;
    }
  }

  async function pull(options = {}) {
    const settings = readSettings();
    if (!settings.enabled && options.force !== true) {
      return { applied: false, reason: "disabled" };
    }
    const remote = await getRemoteDocument();
    if (!remote) {
      return { applied: false, reason: "empty" };
    }
    const metadata = readMetadata();
    const remoteRevision = Number(remote.revision || 0);
    const shouldApply = options.mode === "force"
      || !metadata.remoteRevision
      || remoteRevision > Number(metadata.remoteRevision || 0);
    if (!shouldApply) {
      return { applied: false, reason: "current", remote };
    }
    const applied = applyRemoteDocument(remote);
    return { applied, remote };
  }

  async function pullAndReload(options = {}) {
    const result = await pull({ ...options, force: true });
    if (result.applied) {
      // The app normally flushes deferred editor state during page unload. After
      // a cloud import that would write the OLD in-memory state over the freshly
      // imported snapshot, so suppress unload/visibility saves for this reload.
      window.PC_SKIP_DEFERRED_SAVE_ON_RELOAD = true;
      window.setTimeout(() => window.location.reload(), 250);
    }
    return result;
  }

  function getStatus() {
    const session = readSession();
    const settings = readSettings();
    return {
      enabled: settings.enabled,
      signedIn: Boolean(session),
      email: session && session.user ? session.user.email : "",
      metadata: readMetadata(),
      uploading: isUploading,
      lastError
    };
  }

  function emitStatus() {
    window.dispatchEvent(new CustomEvent("pc-cloud-sync-status", {
      detail: getStatus()
    }));
  }

  window.PC_CLOUD_SYNC = {
    config,
    readSettings,
    writeSettings,
    readSession,
    signIn,
    signUp,
    signOut,
    getStatus,
    getRemoteDocument,
    scheduleUpload,
    upload,
    pull,
    pullAndReload
  };

  window.setTimeout(() => {
    emitStatus();
    if (readSettings().enabled && readSession()) {
      pull({ mode: "newer" }).catch((error) => {
        lastError = error && error.message ? error.message : "클라우드 확인에 실패했습니다.";
        emitStatus();
      });
    }
  }, 0);
})();
