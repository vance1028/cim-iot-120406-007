import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { startDevice } from '../bench/device.mjs'
import { DeviceRegistry } from '../src/protocol/device-client.mjs'
import { CabinetService } from '../src/service/cabinet-service.mjs'

const read = async name => JSON.parse(await readFile(new URL(`../data/${name}`, import.meta.url), 'utf8'))
const site = await read('site.json')
const shift = await read('shift.json')

async function startBench() {
  const servers = []
  const ports = {}
  for (const device of site.devices) {
    const server = await startDevice(device)
    servers.push(server)
    ports[device.id] = { host: '127.0.0.1', port: server.address().port }
  }
  return { servers, ports }
}

async function stopBench(servers) {
  for (const server of servers) {
    server.close()
    await once(server, 'close')
  }
}

async function newService(ports) {
  const service = new CabinetService(site, new DeviceRegistry(ports))
  service.loadShift(shift)
  return service
}

test('服务只连本机回环：非回环地址登记被拒', () => {
  assert.throws(() => new DeviceRegistry({ cabinet: { host: '10.0.0.8', port: 7320 } }), /回环/)
})

test('只读台架拒绝 write，写入路径只对 pilot/lock 开放', async () => {
  const { servers, ports } = await startBench()
  try {
    const service = await newService(ports)
    // meter：客户端在本地即按设备表 writable=false 拦下，不向台架发写帧。
    const meterDevice = site.devices.find(device => device.id === 'meter')
    assert.equal(meterDevice.writable, false)
    let meterBlocked = false
    try {
      await service.client('meter').write(1, [1, 2, 3, 4])
    } catch {
      meterBlocked = true
    }
    assert.equal(meterBlocked, true)

    // cabinet：绕过本地 write 保护直发写命令，台架以 0xff 拒绝，读数不被改变。
    const cabinetDevice = site.devices.find(device => device.id === 'cabinet')
    let cabinetBlocked = false
    try {
      await service.client('cabinet').command('write', { tick: 1, values: [1, 2, 3, 4] })
    } catch {
      cabinetBlocked = true
    }
    assert.equal(cabinetBlocked, true)
    const cabinetRead = await service.client('cabinet').read()
    assert.deepEqual(cabinetRead.values, cabinetDevice.idle)
    // 可写台架 pilot/lock 的 write 正常受理。
    const pilot = await service.client('pilot').write(1, [7, 1, 420, 18])
    assert.equal(pilot.ok, true)
    const lock = await service.client('lock').write(1, [7, 2, 1, 35])
    assert.equal(lock.ok, true)
  } finally {
    await stopBench(servers)
  }
})

test('现场新读数经台架回包入证据库，重放回送不产生新身份', async () => {
  const { servers, ports } = await startBench()
  try {
    const service = await newService(ports)
    const before = service.store.all('cabinet').length
    // 台架是全新进程，先重启推进 boot 号，新读数才不会与班次历史身份撞键。
    await service.client('cabinet').restart()
    const { ingestion, reply } = await service.observe('cabinet', {
      tick: 90, values: [2200, 130, 75, 45], referenceAt: 100, receivedAt: 101,
    })
    assert.equal(reply.ok, true)
    assert.equal(ingestion.stored, true)
    assert.equal(service.store.all('cabinet').length, before + 1)
    // 网关重放：同一身份键折叠，不新增证据，回送痕迹挂到 relayReceipts。
    const replay = service.store.ingest({
      device: 'cabinet', boot: reply.boot, sequence: reply.sequence,
      referenceAt: 100, receivedAt: 120, tick: 90, channel: 'probed',
      values: reply.values, relay: 'standby',
    })
    assert.equal(replay.stored, false)
    assert.equal(replay.reason, 'relay-replay')
    assert.equal(service.store.all('cabinet').length, before + 1)
    const stored = service.store.get('cabinet', reply.boot, reply.sequence)
    assert.equal(stored.relayReceipts.length, 1)
  } finally {
    await stopBench(servers)
  }
})

test('柜锁 write 见证换接后 hall 确认到相 2，未见证时维持候选', async () => {
  const { servers, ports } = await startBench()
  try {
    const before = await newService(ports)
    assert.equal(before.branchConfirmation().branches.hall.confirmedPhase, null)

    const service = await newService(ports)
    const { branch } = await service.commandSwap('hall', 2, { tick: 70, referenceAt: 70 })
    assert.equal(branch.confirmedPhase, 2)
    assert.equal(branch.status, 'confirmed')
    assert.ok(branch.notes.some(note => note.includes('已由柜锁流水')))
    // 回包读数确实落在台架上。
    const readback = await service.client('lock').read()
    assert.deepEqual(readback.values, [7, 2, 1, 35])
  } finally {
    await stopBench(servers)
  }
})

test('三项查询：真正接好的支路、当前费用分摊、再次安排新电器的时间', async () => {
  const { servers, ports } = await startBench()
  try {
    const service = await newService(ports)
    const branches = service.branchConfirmation()
    // sweep 无检验证据，保持候选相别但不虚构确认；hall 分界后为 constrained。
    assert.equal(branches.branches.sweep.status, 'constrained')
    assert.equal(branches.branches.hall.status, 'constrained')

    const bill = service.billStatus('escrow')
    assert.equal(bill.status, 'partial-escrow')
    assert.equal(bill.escrowWh, 40)

    const scheduling = service.scheduling(60)
    const wash = scheduling.find(item => item.request === 'wash')
    assert.equal(wash.canProceed, false)
    assert.deepEqual(wash.feasiblePhases, [2])
  } finally {
    await stopBench(servers)
  }
})

test('两种试载顺序下新接单与原费用接收方各自的可办理结果', async () => {
  const { servers, ports } = await startBench()
  try {
    const service = await newService(ports)
    const { supplyFirst, billFirst } = service.testSequencing(60)
    assert.deepEqual(supplyFirst.wash.phases, [2])
    assert.equal(supplyFirst.bill.receiver, 'hall-office')
    assert.equal(supplyFirst.bill.proceed, true)
    assert.equal(supplyFirst.public.proceed, false)
    assert.equal(supplyFirst.public.wh, 40)
    assert.equal(billFirst.wash.proceed, false)
    assert.equal(billFirst.public.proceed, false)
    // 两种顺序下相 1 都处于逼近/越限边界，窗位结论一致。
    assert.deepEqual(supplyFirst.closedPhases, billFirst.closedPhases)
  } finally {
    await stopBench(servers)
  }
})

test('设备短时断开未收回的占用进入下一张申请，释放后容量恢复', async () => {
  const { servers, ports } = await startBench()
  try {
    const service = await newService(ports)
    service.carryReservation({ source: 'pilot-P7', watts: 420, phases: [1], note: '断开后试载可能仍在运行' })
    const blocked = service.analyze(60).capacity
    assert.deepEqual(blocked.closedPhases, [1])
    service.releaseReservation('pilot-P7')
    const freed = service.analyze(60).capacity
    assert.deepEqual(freed.closedPhases, [])
  } finally {
    await stopBench(servers)
  }
})

test('暂管电费在下次检验见证相别后转结算补差', async () => {
  const { servers, ports } = await startBench()
  try {
    const service = await newService(ports)
    const settled = service.resolveEscrow(2)
    assert.equal(settled.status, 'confirmed')
    assert.equal(settled.confirmedPhase, 2)
    assert.equal(settled.allocation.find(entry => entry.receiver === 'property').status, 'confirmed')
  } finally {
    await stopBench(servers)
  }
})

test('台架重启后 boot 推进、序号归零，证据库仍按运行周期区分', async () => {
  const { servers, ports } = await startBench()
  try {
    const service = await newService(ports)
    const restarted = await service.client('cabinet').restart()
    assert.equal(restarted.boot, 2)
    assert.equal(restarted.sequence, 0)
    await service.observe('cabinet', { tick: 1, values: [1900, 112, 70, 45], referenceAt: 120, receivedAt: 120 })
    assert.ok(service.store.get('cabinet', 2, 1))
    assert.ok(service.store.get('cabinet', 1, 1))
  } finally {
    await stopBench(servers)
  }
})
