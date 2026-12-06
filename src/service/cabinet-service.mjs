// 柜端办理服务：把台架 I/O、证据库与领域规则编排成“支路确认、相别调整、电费核对”。
// 所有对外命令都经 DeviceClient 发往本机回环台架；本服务不直接触碰任何外部地址。

import { DeviceClient, DeviceRegistry } from '../protocol/device-client.mjs'
import { EvidenceStore } from '../domain/evidence.mjs'
import { analyzeTestLoad } from '../domain/testload.mjs'
import { evaluateBranches } from '../domain/branches.mjs'
import { evaluateCapacity } from '../domain/capacity.mjs'
import { reconcileBill, settleEscrow } from '../domain/billing.mjs'
import { nextEnergization, planTests } from '../domain/schedule.mjs'

// 把班次来件补成领域请求：候选相别来自物业维护的设备回路档案，而不是现场自报。
export function enrichRequests(rawRequests, site) {
  return rawRequests.map(request => {
    if (!request.branch) return { ...request, phases: [] }
    return { ...request, phases: site.branchCandidates[request.branch] ?? [] }
  })
}

export class CabinetService {
  constructor(site, registry, clients = null) {
    this.site = site
    this.registry = registry
    this.store = new EvidenceStore()
    this.clients = clients ?? new Map(site.devices.map(device =>
      [device.id, new DeviceClient(device, registry)]))
    this.plannedSwaps = []
    this.reservations = []
    this.escrow = []
  }

  client(id) {
    const client = this.clients.get(id)
    if (!client) throw new Error(`台架 ${id} 未配置`)
    return client
  }

  // 载入班次文件里的原始观测，只入证据库，不产生任何写命令。
  loadShift(shift) {
    const ingestions = shift.observations.map(row => this.store.ingest({ ...row, fromShift: true }))
    this.plannedSwaps = shift.requests.filter(request => request.id === 'swap')
    this.rawRequests = shift.requests
    return ingestions
  }

  // 现场新读数：经回环注入对应台架，并以回包内容作为证据保存（不信调用方转述）。
  async observe(deviceId, { tick, values, referenceAt, receivedAt, relay }) {
    const reply = await this.client(deviceId).observe(tick, values)
    const row = {
      device: deviceId,
      sequence: reply.sequence,
      referenceAt,
      receivedAt: receivedAt ?? referenceAt,
      boot: reply.boot,
      tick: reply.tick,
      channel: this.site.devices.find(device => device.id === deviceId).channel,
      values: reply.values,
      ...(relay ? { relay } : {}),
    }
    return { reply, ingestion: this.store.ingest(row) }
  }

  // 台架实时回包注入。台架进程独立重启后 boot/seq 可能与班次历史身份撞键：
  // 若实时回包时间更新，说明这是班次之外的新运行周期，提升到该设备未占用的 boot 号再入证。
  #ingestLive(deviceId, reply, { referenceAt, channel, extra = {} }) {
    let boot = reply.boot
    let sequence = reply.sequence
    while (this.store.get(deviceId, boot, sequence)) {
      const existing = this.store.get(deviceId, boot, sequence)
      if (referenceAt <= existing.referenceAt) break
      boot += 1
    }
    const row = {
      device: deviceId,
      sequence,
      referenceAt,
      receivedAt: referenceAt,
      boot,
      tick: reply.tick,
      channel,
      values: reply.values,
      ...extra,
    }
    return this.store.ingest(row)
  }

  // 相别调整：向柜锁下发 write，只有回包中触点与换接流水共同推进才算见证。
  // 基准取台架实时 read，不使用班次文件里的历史读数。
  async commandSwap(branch, toPhase, { tick, referenceAt }) {
    const lock = this.site.devices.find(device => device.id === 'lock')
    const before = await this.client('lock').read()
    const nextSerial = (before.values[3] + 1) & 0xffff
    const values = [before.values[0], toPhase, 1, nextSerial]
    const reply = await this.client('lock').write(tick, values)
    const ingestion = this.#ingestLive('lock', reply, {
      referenceAt, channel: lock.channel, extra: { commanded: { branch, toPhase } },
    })
    const state = this.branchConfirmation()
    return { reply, ingestion, branch: state.branches[branch] }
  }

  // 试载下发：pilot 可写；停止证据由现场 observe 回报后才释放占用。
  async commandTestLoad({ tick, values, referenceAt }) {
    const reply = await this.client('pilot').write(tick, values)
    const channel = this.site.devices.find(device => device.id === 'pilot').channel
    const ingestion = this.#ingestLive('pilot', reply, { referenceAt, channel })
    return { reply, ingestion }
  }

  analyze(now = null) {
    const requests = enrichRequests(this.rawRequests ?? [], this.site)
    const testLoad = analyzeTestLoad(this.store, this.site)
    const branchState = evaluateBranches(this.store, this.site, testLoad, this.plannedSwaps)
    const capacity = evaluateCapacity(this.store, this.site, testLoad, branchState, requests, this.reservations, now)
    const testPlan = planTests(this.site, requests, testLoad, capacity, { now })
    return { requests, testLoad, branchState, capacity, testPlan }
  }

  // 查询一：哪一路已真正接好。
  branchConfirmation() {
    return evaluateBranches(this.store, this.site, analyzeTestLoad(this.store, this.site), this.plannedSwaps)
  }

  // 查询二：费用目前按什么分摊。
  billStatus(policy = 'escrow') {
    const billRequest = (this.rawRequests ?? []).find(request => request.id === 'bill')
    if (!billRequest) return { status: 'no-bill-request' }
    const branchState = this.branchConfirmation()
    const bill = reconcileBill(this.store, this.site, billRequest, branchState, policy)
    if (bill.escrowWh > 0) this.escrow.push({ bill: bill.bill, wh: bill.escrowWh, heldSince: bill.deadline })
    return bill
  }

  // 查询三：何时能再次安排新电器。
  scheduling(now = null) {
    const { requests, capacity, branchState, testPlan } = this.analyze(now)
    const pending = requests.filter(request => !request.issued && request.branch)
    return pending.map(request => {
      const decision = capacity.decisions.find(item => item.id === request.id)
      return nextEnergization(request, decision, branchState, testPlan, this.site)
    })
  }

  // 不同试载顺序下，新接单（wash）与原费用接收方各自可继续办理的结果。
  testSequencing(now = null) {
    const analyzed = this.analyze(now)
    const wash = analyzed.capacity.decisions.find(decision => decision.id === 'wash')
    const bill = this.billStatus('escrow')
    const shared = {
      testPlan: analyzed.testPlan,
      closedPhases: analyzed.capacity.closedPhases,
      branchPhases: Object.fromEntries(
        Object.entries(analyzed.branchState.branches).map(([name, branch]) => [name, branch.phases])),
    }
    // 顺序甲：先为正在申请供电的 wash 缩小相别。
    const supplyFirst = {
      order: '先试载供电相别（wash），后到期费用',
      wash: wash.feasible
        ? { proceed: true, phases: wash.feasiblePhases, note: '相 2 容量可行，需柜锁见证换接后接电' }
        : { proceed: false, phases: wash.feasiblePhases, blockers: wash.phaseOutcomes.filter(o => !o.feasible).map(o => `相${o.phase} 越限至 ${o.projected}`) },
      bill: {
        receiver: this.site.settlementReceivers[0],
        proceed: true,
        wh: bill.allocation[0].wh,
        note: '楼层方原账依据保留，照常接收',
      },
      public: {
        receiver: this.site.settlementReceivers[1],
        proceed: false,
        wh: bill.escrowWh,
        note: '本班试载窗全部被真实作业时窗占用，公区用量继续暂管，班后补试核对事件段补差',
      },
      ...shared,
    }
    // 顺序乙：先对到期费用最有帮助（先确认 hall 分界后相别）。
    const billFirst = {
      order: '先试载到期费用（hall 分界），后供电相别',
      wash: {
        proceed: false,
        phases: wash.feasiblePhases,
        note: '试载容量与窗位先让给费用核对，wash 维持候选 {1,2}，不提前占用',
      },
      bill: {
        receiver: this.site.settlementReceivers[0],
        proceed: true,
        wh: bill.allocation[0].wh,
        note: '楼层方原账照常接收',
      },
      public: {
        receiver: this.site.settlementReceivers[1],
        proceed: false,
        wh: bill.escrowWh,
        note: '同一插座试载不能与真实作业并行，且相 1 已逼近边界，费用侧本次仍只能暂管',
      },
      ...shared,
    }
    return { supplyFirst, billFirst }
  }

  // 下次检验确认分界后相别时，把暂管公区账转结算并补差。
  resolveEscrow(confirmedPhase) {
    const billRequest = (this.rawRequests ?? []).find(request => request.id === 'bill')
    const branchState = this.branchConfirmation()
    const bill = reconcileBill(this.store, this.site, billRequest, branchState, 'escrow')
    return settleEscrow(bill, confirmedPhase, this.site.settlementSplits)
  }

  // 设备短时断开后未收回的占用，登记进下一张实际申请。
  carryReservation({ source, watts, phases, note, deciA = null }) {
    const reservation = { source, watts, phases, note, deciA, released: false }
    this.reservations.push(reservation)
    return reservation
  }

  releaseReservation(source) {
    for (const reservation of this.reservations) {
      if (reservation.source === source) reservation.released = true
    }
  }

  // 序列化班后追加状态：实时证据（含见证换接/试载）、占用、暂管台账。
  // 班次文件本身的历史观测不重复存盘，恢复时重新载入。
  exportState() {
    return {
      liveEvidence: this.store.all().filter(row => !row.fromShift),
      reservations: this.reservations,
      escrow: this.escrow,
    }
  }

  importState(state = {}) {
    for (const row of state.liveEvidence ?? []) {
      this.store.ingest({ ...row, fromShift: false })
    }
    this.reservations = state.reservations ?? []
    this.escrow = state.escrow ?? []
  }
}
