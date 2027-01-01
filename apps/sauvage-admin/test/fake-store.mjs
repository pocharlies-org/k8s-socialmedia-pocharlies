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
    this.members = new Map(list.map(m => [m.id, { user_id: m.id, display_name: m.displayName, username: m.username, is_bot: m.isBot, is_admin: m.isAdmin, fetched_at: new Date() }]));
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
}
