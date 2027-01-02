// Doble en memoria del Store para las pruebas (INFRA-2497).
export class FakeStore {
  constructor() {
    this.sessions = new Map();
    this.access = [];
    this.audit = [];
    this.settings = new Map();
    this.members = new Map();
    this.verdicts = new Map();
    this.actions = new Map();
    this.presenters = new Set();
    this.exemptions = [];
    this.lastPasada = new Date('2027-01-01T07:00:00Z');
    this.yesterday = { verified: 3, open: 10, total: 13 };
    this.fetchedAt = new Date('2027-01-01T07:05:00Z');
    this.membersFetchedAt = new Date('2027-01-01T07:05:00Z');
    this.bannedSnapshots = [];
    this.moderation = [];
    this.userMessages = [];
    this.decisions = [];
    this.nextDecisionId = 1;
    this.savageActionLog = [];
    this.moderationCalls = [];
    this.advisoryLocks = new Map();
    this.problemMessages = [];
    this.problemRuns = new Map();
    this.problemFindings = new Map();
    this.purgeCalls = [];
    this.bannedFresh = true;
    this.purgeResult = null;
  }

  async getProblemMessages({ start, end }) {
    const a = new Date(start).getTime();
    const b = new Date(end).getTime();
    return this.problemMessages.filter(r => {
      const t = new Date(r.wa_timestamp).getTime();
      return t >= a && t < b;
    });
  }
  async getProblemRun(day) {
    return this.problemRuns.get(String(day)) || null;
  }
  async beginProblemRun({ day, model, promptVersion, totalMessages = 0 }) {
    this.problemRuns.set(String(day), {
      day: String(day), status: 'running', startedAt: new Date().toISOString(), finishedAt: null, model, promptVersion,
      totalMessages, classifiedMessages: 0, findings: 0, error: null, notifiedAt: null,
    });
  }
  async finishProblemRun({ day, status, classifiedMessages = 0, findings = 0, error = null }) {
    const r = this.problemRuns.get(String(day));
    if (r) Object.assign(r, { status, finishedAt: new Date().toISOString(), classifiedMessages, findings, error });
  }
  async replaceProblemFindings({ day, findings = [] }) {
    this.problemFindings.set(String(day), findings.map((f, i) => ({ id: i + 1, day: String(day), ...f })));
  }
  async getProblemDay(day) {
    return { run: this.problemRuns.get(String(day)) || null, findings: this.problemFindings.get(String(day)) || [] };
  }
  async markProblemRunNotified(day) {
    const r = this.problemRuns.get(String(day));
    if (r) r.notifiedAt = new Date().toISOString();
  }

  async withAdvisoryLock(key, fn) {
    const k = String(key);
    const prev = this.advisoryLocks.get(k) || Promise.resolve();
    let release;
    const gate = new Promise(r => { release = r; });
    this.advisoryLocks.set(k, prev.then(() => gate));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async createSession(s) {
    this.sessions.set(s.idHash, {
      id: s.idHash,
      telegram_user_id: s.userId,
      username: s.username,
      display_name: s.displayName,
      login_method: s.method,
      expires_at: new Date(Date.now() + 3600_000),
      revoked_at: null,
      last_seen_at: new Date(),
    });
  }
  async getSession(idHash) {
    const s = this.sessions.get(idHash);
    if (!s || s.revoked_at || s.expires_at <= new Date()) return null;
    return s;
  }
  async touchSession() {}
  async revokeSession(idHash) {
    const s = this.sessions.get(idHash);
    if (s) s.revoked_at = new Date();
  }
  async logAccess(e) {
    this.access.push(e);
  }
  async logAudit(e) {
    this.audit.push(e);
  }
  async getSetting(key) {
    return this.settings.get(key) || null;
  }
  async setSetting(key, value, by) {
    this.settings.set(key, { value, updated_by: by, updated_at: new Date() });
  }
  async getLastPasada() {
    return this.lastPasada;
  }
  async getMembers() {
    return this.members;
  }
  async getLatestVerdicts() {
    return this.verdicts;
  }
  async getActionsFor(ids) {
    const out = new Map();
    for (const id of ids) if (this.actions.has(id)) out.set(String(id), this.actions.get(String(id)));
    return out;
  }
  async getPresenters() {
    return this.presenters;
  }
  async getExemptions(kind) {
    return this.exemptions.filter(e => e.kind === kind);
  }
  async getYesterdayCounts() {
    return this.yesterday;
  }
  async getMembersFetchedAt() {
    return this.fetchedAt;
  }
  async setPresentationBaseline({ memberIds, actorId, actorUsername, actorName }) {
    let inserted = 0;
    for (const id of memberIds) {
      if (!this.exemptions.some(e => e.user_id === id && e.kind === 'presentacion')) {
        this.exemptions.push({ user_id: id, kind: 'presentacion', reason: 'se quedan los de ahora', created_by: actorId });
        inserted++;
      }
    }
    this.settings.set('presentacion_baseline', {
      value: { at: new Date().toISOString(), by: actorId, by_name: actorName, count: memberIds.length },
    });
    this.audit.push({ actorId, actorUsername, actorName, action: 'presentacion_baseline', detail: { count: memberIds.length, inserted } });
    return { count: memberIds.length, inserted };
  }
  async replaceMembers(list) {
    this.members = new Map(list.map(m => [m.id, { user_id: m.id, display_name: m.displayName, username: m.username, is_bot: m.isBot, is_admin: m.isAdmin, is_deleted: Boolean(m.isDeleted), fetched_at: new Date() }]));
    this.fetchedAt = new Date();
  }

  async saveBannedSnapshot(snapshotAt, rows) {
    for (const r of rows) this.bannedSnapshots.push({ snapshot_at: snapshotAt, ...r });
    return rows.length;
  }
  async getBannedLatest() {
    const latest = new Map();
    for (const r of this.bannedSnapshots) {
      const k = `${r.chatId}:${r.userId}`;
      const prev = latest.get(k);
      if (!prev || String(r.snapshot_at) > String(prev.snapshot_at)) latest.set(k, r);
    }
    const byUser = new Map();
    for (const r of latest.values()) {
      const uid = String(r.userId);
      if (!byUser.has(uid)) byUser.set(uid, { userId: uid, username: r.username || null, displayName: r.displayName || null, chats: [], entries: [] });
      const p = byUser.get(uid);
      if (r.username && !p.username) p.username = r.username;
      if (r.displayName && !p.displayName) p.displayName = r.displayName;
      p.chats.push(String(r.chatId));
      p.entries.push({ chatId: String(r.chatId), kickedById: r.kickedById || null, kickedByName: r.kickedByName || null, kickedByUsername: r.kickedByUsername || null, kickedAt: r.kickedAt || null });
    }
    return [...byUser.values()];
  }
  async getBannedSnapshotAt() {
    const ats = this.bannedSnapshots.map(b => new Date(b.snapshot_at).getTime()).filter(Number.isFinite);
    return ats.length ? new Date(Math.max(...ats)) : null;
  }
  async isBannedUser(userId) {
    const latest = new Map();
    for (const b of this.bannedSnapshots) {
      const at = new Date(b.snapshot_at).getTime();
      if (!latest.has(b.chatId) || at > latest.get(b.chatId)) latest.set(b.chatId, at);
    }
    return this.bannedSnapshots.some(b => String(b.userId) === String(userId) && new Date(b.snapshot_at).getTime() === latest.get(b.chatId));
  }
  async getModerationFor(userIds) {
    return this.moderation.filter(m => userIds.map(String).includes(String(m.userId)));
  }
  async getLastMessagesForUser(userId, limit = 10) {
    return this.userMessages.filter(m => String(m.userId) === String(userId)).slice(0, limit);
  }

  async getDecisionsFor(ids) {
    const out = new Map();
    for (const id of ids.map(String)) {
      out.set(id, this.decisions.filter(d => String(d.target_user_id) === id).slice().sort((a, b) => (Date.parse(a.at) - Date.parse(b.at)) || (a.id - b.id)));
    }
    for (const [id, list] of out) if (!list.length) out.delete(id);
    return out;
  }
  async getDecisionsByAction(actions = []) {
    return this.decisions
      .filter(d => actions.includes(d.action))
      .slice()
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || Number(a.id) - Number(b.id));
  }
  async createDecision({ actorId, actorName = null, actorUsername = null, targetUserId, action, kinds = [], reason = null, text = null, chatIds = [] }) {
    const d = {
      id: this.nextDecisionId++,
      at: new Date().toISOString(),
      actor_id: Number(actorId),
      actor_name: actorName,
      actor_username: actorUsername,
      target_user_id: String(targetUserId),
      action,
      kinds: [...kinds],
      reason,
      text,
      chat_ids: [...chatIds],
      outcome: 'pending',
      error: null,
      detail: {},
    };
    this.decisions.push(d);
    return d;
  }
  async updateDecision(id, { outcome, error = null, detail = {}, chatIds = null }) {
    const d = this.decisions.find(x => x.id === id);
    if (!d) return;
    d.outcome = outcome;
    d.error = error;
    d.detail = detail;
    if (chatIds) d.chat_ids = chatIds;
    d.updated_at = new Date().toISOString();
  }
  async addSavageAction({ userId, action, confirmed = false, motivo = null }) {
    const id = String(userId);
    const row = { user_id: id, action, at: new Date().toISOString(), confirmed: Boolean(confirmed), motivo };
    if (!this.actions.has(id)) this.actions.set(id, []);
    this.actions.get(id).push(row);
    this.savageActionLog.push(row);
  }
  async deletePresentationExemption(userId) {
    const id = String(userId);
    this.exemptions = this.exemptions.filter(e => !(String(e.user_id) === id && e.kind === 'presentacion'));
  }
  async addPresentationExemption({ userId, reason, actorId }) {
    const id = String(userId);
    const i = this.exemptions.findIndex(e => String(e.user_id) === id && e.kind === 'presentacion');
    const row = { user_id: id, kind: 'presentacion', reason, created_by: actorId, created_at: new Date().toISOString() };
    if (i >= 0) this.exemptions[i] = row;
    else this.exemptions.push(row);
  }
  async moderationOpen({ actor, chatId, targetUserId, action, reason = null }) {
    const id = this.moderationCalls.length + 1;
    this.moderationCalls.push({ id, actor, chatId: String(chatId), targetUserId: String(targetUserId), action, reason, outcome: 'pending' });
    return id;
  }
  async moderationClose({ id, outcome, telegramError = null }) {
    const row = this.moderationCalls.find(r => r.id === id);
    if (row) {
      row.outcome = outcome;
      row.telegramError = telegramError;
    }
  }
  // ---- Retención (S6): dobles que apuntan lo pedido ----
  async purgeAccessLog(o = {}) { this.purgeCalls.push(['access', o]); return 3; }
  async purgeExpiredSessions(o = {}) { this.purgeCalls.push(['sessions', o]); return 2; }
  async purgeProblemHistory(o = {}) { this.purgeCalls.push(['problems', o]); return { findings: 1, runs: 1 }; }
  async bannedSnapshotsFresh(o = {}) { this.purgeCalls.push(['fresh', o]); return this.bannedFresh; }
  async purgeBannedSnapshots(o = {}) { this.purgeCalls.push(['banned', o]); return 4; }
}
