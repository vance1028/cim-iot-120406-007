// 台架设备客户端。所有命令只允许发往本机 TCP 回环地址，不访问任何外部主机。
// 每个客户端对应设备表里的一台设备；连接短开短闭，符合“连接关闭后再接不会复位”的台架约定。

import { connect } from 'node:net'
import { decodeLegacy, decodeModern, encodeLegacy, encodeModern } from './frame.mjs'

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost'])

// 端口登记表：由启动台架的脚本写入（npm run 各台架时使用 0 端口会得到系统端口）。
export class DeviceRegistry {
  constructor(mapping = {}) {
    for (const [id, endpoint] of Object.entries(mapping)) {
      if (!LOOPBACK.has(endpoint.host)) throw new Error(`设备 ${id} 不在本机回环，拒绝登记`)
    }
    this.endpoints = new Map(Object.entries(mapping))
  }

  register(id, port, host = '127.0.0.1') {
    if (!LOOPBACK.has(host)) throw new Error('只允许向台架回环地址下发命令')
    this.endpoints.set(id, { host, port: Number(port) })
  }

  resolve(id) {
    const endpoint = this.endpoints.get(id)
    if (!endpoint) throw new Error(`设备 ${id} 未在本机台架登记表中`)
    return endpoint
  }
}

function openSocket(endpoint) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: endpoint.host, port: endpoint.port })
    socket.once('connect', () => resolve(socket))
    socket.once('error', reject)
  })
}

function readExact(socket, bytes) {
  return new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0)
    const onData = chunk => {
      buffered = Buffer.concat([buffered, chunk])
      if (buffered.length >= bytes) {
        socket.off('data', onData)
        resolve(buffered.subarray(0, bytes))
      }
    }
    socket.on('data', onData)
    socket.once('error', reject)
  })
}

function readLine(socket) {
  return new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0)
    const onData = chunk => {
      buffered = Buffer.concat([buffered, chunk])
      const newline = buffered.indexOf(10)
      if (newline !== -1) {
        socket.off('data', onData)
        resolve(buffered.subarray(0, newline))
      }
    }
    socket.on('data', onData)
    socket.once('error', reject)
  })
}

export class DeviceClient {
  #sequence = 1

  constructor(device, registry) {
    this.device = device
    this.registry = registry
  }

  // 统一入口：read / write / observe / restart，调用方不必关心新旧线缆。
  async command(operation, { tick, values } = {}) {
    const endpoint = this.registry.resolve(this.device.id)
    const id = this.#sequence++ & 0xffff
    const socket = await openSocket(endpoint)
    try {
      if (this.device.wire === 'legacy') {
        socket.write(encodeLegacy({ operation, id, tick, values }))
        const reply = decodeLegacy(await readExact(socket, 20))
        if (!reply) throw new Error(`${this.device.id} 返回了无法校验的旧款帧`)
        if (!reply.ok) throw new Error(`${this.device.id} 拒绝了 ${operation}（只读或参数非法）`)
        return reply
      }
      socket.write(encodeModern({ id, operation, tick, values }))
      const reply = decodeModern(await readLine(socket))
      if (!reply) throw new Error(`${this.device.id} 返回了无法解析的新款行`)
      if (!reply.ok) throw new Error(`${this.device.id} 拒绝了 ${operation}`)
      return reply
    } finally {
      socket.destroy()
    }
  }

  read() {
    return this.command('read')
  }

  // 写入只对设备表注明 writable 的台架受理，拒绝时直接抛错。
  write(tick, values) {
    if (!this.device.writable) throw new Error(`${this.device.id} 是只读台架，不能 write`)
    return this.command('write', { tick, values })
  }

  observe(tick, values) {
    return this.command('observe', { tick, values })
  }

  restart() {
    return this.command('restart')
  }
}
