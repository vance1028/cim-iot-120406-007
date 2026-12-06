// 柜端办理命令行。只连接本机回环台架；端口由登记表给出（台架传 0 启动时先 register）。
// 每条命令是独立进程：班后追加的实时证据/占用写入 var/cli-state.json，下条命令恢复。
// 用法：
//   node src/service/cli.mjs register <device> <port>
//   node src/service/cli.mjs ingest shift            # 载入班次原始观测（纯本地，不发台架命令）
//   node src/service/cli.mjs branches
//   node src/service/cli.mjs capacity [now]
//   node src/service/cli.mjs bill [confirm|escrow]
//   node src/service/cli.mjs schedule [now]
//   node src/service/cli.mjs sequences [now]
//   node src/service/cli.mjs swap <branch> <toPhase> <tick> <referenceAt>
//   node src/service/cli.mjs testload <tick> <referenceAt> <v0> <v1> <v2> <v3>
//   node src/service/cli.mjs resolve-escrow <phase>
//   node src/service/cli.mjs reserve <source> <watts> <phases...>
//   node src/service/cli.mjs read <device>

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { DeviceRegistry } from '../protocol/device-client.mjs'
import { CabinetService } from './cabinet-service.mjs'

const root = new URL('../../', import.meta.url)
const dataUrl = name => new URL(`data/${name}`, root)
const stateUrl = new URL('var/cli-state.json', root)

async function readJson(url, fallback = null) {
  try {
    return JSON.parse(await readFile(url, 'utf8'))
  } catch {
    return fallback
  }
}

async function saveState(state) {
  await mkdir(new URL('./', stateUrl), { recursive: true })
  await writeFile(stateUrl, JSON.stringify(state, null, 2) + '\n')
}

// 重建服务：班次历史每次从数据文件载入，班后实时证据从状态文件恢复。
async function loadContext() {
  const site = await readJson(dataUrl('site.json'))
  const shift = await readJson(dataUrl('shift.json'))
  const state = (await readJson(stateUrl, null)) ?? { ports: {} }
  const registry = new DeviceRegistry(state.ports ?? {})
  const service = new CabinetService(site, registry)
  if (shift) service.loadShift(shift)
  service.importState(state)
  return { site, shift, state, registry, service }
}

// 写操作后把服务的班后状态合并回登记表并落盘。
async function persist(state, service) {
  Object.assign(state, service.exportState())
  await saveState(state)
}

function print(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n')
}

async function main() {
  const [command, ...args] = process.argv.slice(2)
  const state = (await readJson(stateUrl, null)) ?? { ports: {} }

  if (command === 'register') {
    const [device, port, host = '127.0.0.1'] = args
    state.ports[device] = { host, port: Number(port) }
    await saveState(state)
    print({ registered: device, ...state.ports[device] })
    return
  }

  const { service } = await loadContext()
  switch (command) {
    case 'ingest': {
      const shift = await readJson(dataUrl('shift.json'))
      print({ ingested: service.loadShift(shift).filter(result => result.stored).length, total: shift.observations.length })
      break
    }
    case 'branches':
      print(service.branchConfirmation())
      break
    case 'capacity':
      print(service.analyze(args[0] === undefined ? null : Number(args[0])).capacity)
      break
    case 'bill':
      print(service.billStatus(args[0] === 'confirm' ? 'confirm' : 'escrow'))
      break
    case 'schedule':
      print(service.scheduling(args[0] === undefined ? null : Number(args[0])))
      break
    case 'sequences':
      print(service.testSequencing(args[0] === undefined ? null : Number(args[0])))
      break
    case 'swap': {
      const [branch, toPhase, tick, referenceAt] = args
      const result = await service.commandSwap(branch, Number(toPhase), {
        tick: Number(tick), referenceAt: Number(referenceAt),
      })
      await persist(state, service)
      print(result)
      break
    }
    case 'testload': {
      const [tick, referenceAt, ...values] = args.map(Number)
      const result = await service.commandTestLoad({ tick, referenceAt, values })
      await persist(state, service)
      print(result)
      break
    }
    case 'resolve-escrow':
      print(service.resolveEscrow(Number(args[0])))
      break
    case 'reserve': {
      const [source, watts, ...phases] = args
      const reservation = service.carryReservation({
        source, watts: Number(watts), phases: phases.map(Number), note: 'CLI 登记的未收回占用',
      })
      await persist(state, service)
      print(reservation)
      break
    }
    case 'read':
      print(await service.client(args[0]).read())
      break
    default:
      throw new Error(`未知命令：${command}`)
  }
}

main().catch(error => {
  process.stderr.write(error.message + '\n')
  process.exitCode = 1
})
