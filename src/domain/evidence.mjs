// 证据库：所有结论只能来自这里保存的原始观测。
// 身份键为“设备 / 重启号 / 序号”。序号 16 位归零必须结合重启号判断，
// 重放报文（带 relay）只保留原始那份，网关延迟用 receivedAt 单独留痕。

export class EvidenceStore {
  #rows = new Map()

  constructor() {
    this.ingested = []
  }

  // 注入一条现场观测。重复身份键时：带 relay 的回送折叠到原始证据，不新建记录。
  ingest(row) {
    const key = EvidenceStore.identityKey(row)
    const existing = this.#rows.get(key)
    if (existing) {
      if (row.relay) {
        existing.relayReceipts ??= []
        existing.relayReceipts.push({ referenceAt: row.referenceAt, receivedAt: row.receivedAt, relay: row.relay })
        return { stored: false, reason: 'relay-replay', key }
      }
      // 同设备同重启同序号又不是回送：台架不会产生，按冲突拒收而不是覆盖。
      return { stored: false, reason: 'identity-conflict', key }
    }
    if (row.relay) {
      // 回送可能先于整理后的原始证据到达：建占位记录，原始证据到达时再补全。
      const placeholder = { ...row, relayReceipts: [{ referenceAt: row.referenceAt, receivedAt: row.receivedAt, relay: row.relay }] }
      delete placeholder.relay
      this.#rows.set(key, placeholder)
      this.ingested.push(key)
      return { stored: true, key, awaitingOriginal: true }
    }
    const placeholder = this.#rows.get(key)
    const record = { ...row }
    if (placeholder?.awaitingOriginal || placeholder?.relayReceipts) {
      // 原始证据晚到：补全字段并保留已登记的回送痕迹。
      record.relayReceipts = placeholder.relayReceipts
    }
    this.#rows.set(key, record)
    this.ingested.push(key)
    return { stored: true, key }
  }

  static identityKey(row) {
    return [row.device, row.boot, row.sequence].join('/')
  }

  all(device) {
    const rows = [...this.#rows.values()]
    return device ? rows.filter(row => row.device === device) : rows
  }

  // 按身份键取唯一证据；回送不会制造第二条。
  get(device, boot, sequence) {
    return this.#rows.get([device, boot, sequence].join('/')) ?? null
  }

  // 同一设备按各自运行周期分组，周期切换后序号重新计数也不会混淆。
  runs(device) {
    const runs = new Map()
    for (const row of this.all(device)) {
      const key = `${row.device}/${row.boot}`
      if (!runs.has(key)) runs.set(key, [])
      runs.get(key).push(row)
    }
    return [...runs.values()].map(rows =>
      rows.sort((a, b) => a.referenceAt - b.referenceAt || a.sequence - b.sequence))
  }

  // 设备最近一条证据（按现场对照时间），跨重启时以最新周期为准。
  latest(device) {
    const rows = this.all(device)
    if (!rows.length) return null
    return rows.reduce((newest, row) =>
      row.boot > newest.boot || (row.boot === newest.boot && row.referenceAt > newest.referenceAt) ? row : newest)
  }
}
