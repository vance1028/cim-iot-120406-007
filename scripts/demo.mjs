// 端到端演示：在独立目录之外启动四台回环台架，用柜端服务走一遍
// 支路确认 → 相别调整（见证换接）→ 电费核对 → 班后补试安排。
// 所有命令只发往 127.0.0.1，脚本结束后台架全部关闭。

import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { startDevice } from '../bench/device.mjs'
import { DeviceRegistry } from '../src/protocol/device-client.mjs'
import { CabinetService } from '../src/service/cabinet-service.mjs'

const read = async name => JSON.parse(await readFile(new URL(`../data/${name}`, import.meta.url), 'utf8'))
const site = await read('site.json')
const shift = await read('shift.json')

const heading = text => console.log(`\n=== ${text} ===`)

async function main() {
  const servers = []
  const ports = {}
  for (const device of site.devices) {
    const server = await startDevice(device)
    servers.push(server)
    ports[device.id] = { host: '127.0.0.1', port: server.address().port }
  }
  console.log('台架端口：', JSON.stringify(ports))

  const service = new CabinetService(site, new DeviceRegistry(ports))
  service.loadShift(shift)

  heading('查询一：哪一路已真正接好（计划换接未见证，hall 维持 {1,2}）')
  console.log(JSON.stringify(service.branchConfirmation().branches, null, 2))

  heading('查询二：当前容量与 wash 可接相别（相1越限，仅相2可行）')
  console.log(JSON.stringify(service.analyze(60).capacity.decisions, null, 2))

  heading('查询三：费用目前按什么分摊（公区 40Wh 暂管）')
  console.log(JSON.stringify(service.billStatus('escrow'), null, 2))

  heading('两种试载顺序下各自可继续办理的结果')
  console.log(JSON.stringify(service.testSequencing(60), null, 2))

  heading('现场到场后：向柜锁下发并见证 hall 1→2 换接')
  const swapped = await service.commandSwap('hall', 2, { tick: 120, referenceAt: 120 })
  console.log(JSON.stringify(swapped.branch, null, 2))

  heading('下次检验见证分界相别：暂管电费补差转结算')
  console.log(JSON.stringify(service.resolveEscrow(2), null, 2))

  heading('再次安排新电器的时间')
  console.log(JSON.stringify(service.scheduling(60), null, 2))

  for (const server of servers) {
    server.close()
    await once(server, 'close')
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
