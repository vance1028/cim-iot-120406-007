import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { EvidenceStore } from '../src/domain/evidence.mjs'
import { analyzeTestLoad, startsIndistinguishable } from '../src/domain/testload.mjs'
import { evaluateBranches } from '../src/domain/branches.mjs'
import { evaluateCapacity, wattsToDeciA } from '../src/domain/capacity.mjs'
import { reconcileBill, settleEscrow } from '../src/domain/billing.mjs'
import { nextEnergization, planTests } from '../src/domain/schedule.mjs'
import { enrichRequests } from '../src/service/cabinet-service.mjs'

const read = async name => JSON.parse(await readFile(new URL(`../data/${name}`, import.meta.url), 'utf8'))
const site = await read('site.json')
const shift = await read('shift.json')

function storeFrom(rows) {
  const store = new EvidenceStore()
  for (const row of rows) store.ingest(row)
  return store
}

test('证据身份键按设备/重启号/序号去重，relay 回送不覆盖原始证据', () => {
  const store = storeFrom(shift.observations)
  assert.equal(store.all().length, shift.observations.length - 1) // 一条 standby 回送被折叠
  const original = store.get('cabinet', 1, 1)
  assert.ok(original && !original.relay)
  assert.equal(original.relayReceipts.length, 1)
  assert.equal(original.relayReceipts[0].relay, 'standby')
  // 同身份非回送按冲突拒收。
  const conflict = store.ingest({ ...original, values: [1, 1, 1, 1] })
  assert.deepEqual(conflict, { stored: false, reason: 'identity-conflict', key: 'cabinet/1/1' })
})

test('cabinet 重启后序号重新计数，两条序号 1 分属不同运行周期', () => {
  const store = storeFrom(shift.observations)
  const runs = store.runs('cabinet')
  assert.equal(runs.length, 2)
  // 第一周期含两条不同序号；序号 1 的 relay 回送折叠到原始证据的 relayReceipts，不另建记录。
  assert.equal(runs[0].length, 2)
  assert.deepEqual(runs[0].map(row => row.sequence), [1, 2])
  assert.equal(runs[0][0].relayReceipts.length, 1)
  assert.equal(runs[0][0].relayReceipts[0].relay, 'standby')
  assert.deepEqual(runs[1].map(row => row.boot), [2, 2])
  assert.ok(store.get('cabinet', 1, 1))
  assert.ok(store.get('cabinet', 2, 2))
  // 同序号在不同重启号下是两条独立证据，身份键不会互相覆盖。
  assert.notEqual(store.get('cabinet', 1, 2), store.get('cabinet', 2, 2))
})

test('试载把检验端 P7 约束到相 1，且相 2/3 变化在噪声带内', () => {
  const store = storeFrom(shift.observations)
  const analysis = analyzeTestLoad(store, site)
  const constraint = analysis.constrainedSockets.find(entry => entry.socket === 7)
  assert.deepEqual(constraint.phases, [1])
  assert.equal(constraint.conclusive, true)
  const attribution = analysis.attributions[0]
  assert.ok(attribution.deltas[1] <= 2 && attribution.deltas[2] <= 2)
  assert.equal(analysis.voltage, 110.5) // 420W / 3.8A
})

test('两处启动时间在时钟误差内不可区分时，只给相别集合不给单一下钻', () => {
  assert.ok(startsIndistinguishable(18, 21, 3, 3))
  assert.ok(!startsIndistinguishable(18, 25, 3, 3))
  // 合成：柜端样本与 pilot 启动相差 2s，且两相同时显著增量。
  const rows = [
    { device: 'pilot', boot: 1, sequence: 1, referenceAt: 10, receivedAt: 10, tick: 1, channel: 'load', values: [7, 1, 420, 18] },
    { device: 'pilot', boot: 1, sequence: 2, referenceAt: 30, receivedAt: 30, tick: 21, channel: 'load', values: [7, 0, 0, 0] },
    { device: 'cabinet', boot: 1, sequence: 1, referenceAt: 9, receivedAt: 9, tick: 0, channel: 'probed', values: [1000, 80, 80, 40] },
    { device: 'cabinet', boot: 1, sequence: 2, referenceAt: 12, receivedAt: 12, tick: 3, channel: 'probed', values: [1400, 118, 118, 40] },
  ]
  const analysis = analyzeTestLoad(storeFrom(rows), site)
  const result = analysis.attributions[0]
  assert.equal(result.conclusive, false)
  assert.deepEqual(result.phases.sort(), [1, 2])
  assert.equal(result.joint.length, 1)
})

test('计划换接无柜锁见证时 hall 不画成相 2，维持共同候选 {1,2}', () => {
  const store = storeFrom(shift.observations)
  const testLoad = analyzeTestLoad(store, site)
  const state = evaluateBranches(store, site, testLoad, shift.requests.filter(r => r.id === 'swap'))
  assert.deepEqual(state.branches.hall.phases, [1, 2])
  assert.equal(state.branches.hall.confirmedPhase, null)
  assert.equal(state.branches.hall.status, 'constrained')
  assert.ok(state.branches.hall.notes.some(note => note.includes('未见柜锁见证')))
  assert.equal(state.branches.hall.unchangedFromStatic, true)
  assert.equal(state.branches.hall.preBoundaryPhase, 1)
  assert.equal(state.branches.hall.boundaryAt, 48)
  // 独立线路照常办理：sweep/lift 没有回路分界，候选即工作相别集合；
  // 但没有检验/柜锁证据时不虚构“已确认”，状态为 constrained。
  assert.deepEqual(state.branches.sweep.phases, [1])
  assert.equal(state.branches.sweep.confirmedPhase, null)
  assert.equal(state.branches.sweep.status, 'constrained')
  assert.deepEqual(state.branches.lift.phases, [3])
  assert.equal(state.branches.lift.confirmedPhase, null)
})

test('柜锁流水推进的换接被见证后才确认新相别', () => {
  const rows = [...shift.observations]
  // 新锁读数晚于班中 48s 的静态锁读数，按现场时间插入而不是简单追加。
  rows.push({ device: 'lock', boot: 1, sequence: 2, referenceAt: 70, receivedAt: 70, tick: 72, channel: 'position', values: [7, 2, 1, 35] })
  rows.sort((a, b) => a.referenceAt - b.referenceAt)
  const store = storeFrom(rows)
  const testLoad = analyzeTestLoad(store, site)
  const state = evaluateBranches(store, site, testLoad, shift.requests.filter(r => r.id === 'swap'))
  assert.equal(state.witnessedSwaps.length, 1)
  assert.equal(state.branches.hall.confirmedPhase, 2)
  assert.equal(state.branches.hall.status, 'confirmed')
})

test('容量判断含已发时窗与未释放占用：wash 仅相 2 可行，相 1 越限', () => {
  const store = storeFrom(shift.observations)
  const testLoad = analyzeTestLoad(store, site)
  const branchState = evaluateBranches(store, site, testLoad, shift.requests.filter(r => r.id === 'swap'))
  const requests = enrichRequests(shift.requests, site)
  const capacity = evaluateCapacity(store, site, testLoad, branchState, requests, [], 60)
  const wash = capacity.decisions.find(decision => decision.id === 'wash')
  assert.equal(wash.deciA, 38) // ceil(410/110.5*10)
  assert.equal(wash.feasible, false) // 候选 {1,2} 并非全部可行
  assert.deepEqual(wash.feasiblePhases, [2])
  const phase1 = capacity.perPhase.find(line => line.phase === 1)
  assert.ok(phase1.worstCase + wash.deciA > phase1.limit)
  const phase2 = capacity.perPhase.find(line => line.phase === 2)
  assert.ok(phase2.worstCase + wash.deciA <= phase2.limit)
  // 已发时窗的 sweep 24 十分安计入相 1 最坏情形。
  assert.ok(capacity.contingencies.some(entry => entry.source === 'sweep' && entry.phase === 1 && entry.deciA === 24))
})

test('未收回的试载占用进入下一张申请，已停止证据到达后才释放', () => {
  const store = storeFrom(shift.observations)
  const testLoad = analyzeTestLoad(store, site)
  const branchState = evaluateBranches(store, site, testLoad, [])
  const requests = enrichRequests(shift.requests, site)
  const reservations = [{ source: 'pilot-P7', watts: 420, phases: [1], released: false, note: '短时断开未收回' }]
  const capacity = evaluateCapacity(store, site, testLoad, branchState, requests, reservations, 60)
  assert.ok(capacity.occupancy.some(entry => entry.source === 'pilot-P7' && entry.phase === 1 && entry.deciA === wattsToDeciA(420, testLoad.voltage)))
  assert.deepEqual(capacity.closedPhases, [1])
})

test('电费在同周期读数间做差，跨周期归零不拼接，公区份额暂管', () => {
  const store = storeFrom(shift.observations)
  const testLoad = analyzeTestLoad(store, site)
  const branchState = evaluateBranches(store, site, testLoad, shift.requests.filter(r => r.id === 'swap'))
  const bill = reconcileBill(store, site, shift.requests.find(r => r.id === 'bill'), branchState, 'escrow')
  assert.equal(bill.originalBasis.energyWh, 100)
  assert.deepEqual(bill.originalBasis.boundaryAt, [58])
  assert.equal(bill.status, 'partial-escrow')
  assert.deepEqual(bill.allocation.map(entry => [entry.receiver, entry.wh, entry.status]), [
    ['hall-office', 60, 'confirmed'],
    ['property', 40, 'escrow'],
  ])
  // 周期 3 的 53Wh 是归零后的新周期，不能并进本账。
  assert.equal(store.get('meter', 1, 3).values[1], 53)
})

test('暂管账在分界相别见证后补差，原账保留不冲销', () => {
  const store = storeFrom(shift.observations)
  const testLoad = analyzeTestLoad(store, site)
  const branchState = evaluateBranches(store, site, testLoad, [])
  const bill = reconcileBill(store, site, shift.requests.find(r => r.id === 'bill'), branchState, 'escrow')
  const settled = settleEscrow(bill, 2, site.settlementSplits)
  assert.equal(settled.status, 'confirmed')
  assert.equal(settled.escrowWh, 0)
  assert.equal(settled.allocation[1].status, 'confirmed')
  assert.equal(settled.originalBasis.energyWh, 100)
})

test('试载窗与真实作业时窗在时钟误差内重叠则不可排，给出班后补试位置', () => {
  const store = storeFrom(shift.observations)
  const testLoad = analyzeTestLoad(store, site)
  const branchState = evaluateBranches(store, site, testLoad, [])
  const requests = enrichRequests(shift.requests, site)
  const capacity = evaluateCapacity(store, site, testLoad, branchState, requests, [], 60)
  const plan = planTests(site, requests, testLoad, capacity, { now: 60 })
  assert.equal(plan.anyUsableThisShift, false)
  assert.ok(plan.windows.every(window => window.conflicts.length > 0 || !window.longEnough))
  // 18-38 与 sweep 窗 42-86：误差 3s 下 38+3 >= 42-3，冲突成立。
  assert.deepEqual(plan.windows[0].conflicts, ['sweep'])
  assert.ok(plan.windows[2].conflicts.includes('wash'))
  assert.deepEqual(plan.afterShiftEarliest[0], 111) // 107 + 3 + 1
})

test('新电器排程结论：wash 需见证换接到相 2 且本班无试载窗', () => {
  const store = storeFrom(shift.observations)
  const testLoad = analyzeTestLoad(store, site)
  const branchState = evaluateBranches(store, site, testLoad, shift.requests.filter(r => r.id === 'swap'))
  const requests = enrichRequests(shift.requests, site)
  const capacity = evaluateCapacity(store, site, testLoad, branchState, requests, [], 60)
  const plan = planTests(site, requests, testLoad, capacity, { now: 60 })
  const wash = requests.find(request => request.id === 'wash')
  const decision = capacity.decisions.find(item => item.id === 'wash')
  const next = nextEnergization(wash, decision, branchState, plan, site)
  assert.equal(next.canProceed, false)
  assert.deepEqual(next.feasiblePhases, [2])
  assert.ok(next.blockers.some(text => text.includes('柜锁见证换接')))
  assert.ok(next.blockers.some(text => text.includes('班后最早补试')))
})

test('功率到十分安换算向上取整，保守占用', () => {
  assert.equal(wattsToDeciA(260, 110.5), 24)
  assert.equal(wattsToDeciA(410, 110.5), 38)
})
