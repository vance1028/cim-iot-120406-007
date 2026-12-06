// 台架两代协议的帧编解码。旧款：固定 20 字节小端帧；新款：每行一条 JSON。
// 本模块只做字节与对象之间的转换，不发起任何连接。

export const LEGACY_FRAME_SIZE = 20
const LEGACY_MAGIC = 0x54

// 请求码 1 读取、2 写入、3 注入观测、4 模拟重启
export const LEGACY_REQUEST_CODES = { read: 1, write: 2, observe: 3, restart: 4 }
const LEGACY_ACCEPTED = 0x81
const LEGACY_REJECTED = 0xff
const MODERN_OPERATIONS = ['read', 'write', 'observe', 'restart']

function legacyChecksum(frame) {
  let total = 0
  for (const byte of frame.subarray(0, LEGACY_FRAME_SIZE - 2)) total = (total + byte) & 0xffff
  return total
}

function assertVector(values) {
  if (!Array.isArray(values) || values.length !== 4 ||
      !values.every(value => Number.isInteger(value) && value >= -32768 && value <= 32767)) {
    throw new Error('台架四值向量必须是四个 int16 整数')
  }
}

// 构造旧款请求帧。请求中的重启号与设备序号按协议留零。
export function encodeLegacy({ operation, id, tick = 0, values = [0, 0, 0, 0] }) {
  const code = LEGACY_REQUEST_CODES[operation]
  if (!code) throw new Error(`未知旧款操作：${operation}`)
  if (operation === 'write' || operation === 'observe') assertVector(values)
  const frame = Buffer.alloc(LEGACY_FRAME_SIZE)
  frame[0] = LEGACY_MAGIC
  frame[1] = code
  frame.writeUInt16LE(id, 2)
  frame.writeUInt16LE(tick, 4)
  for (const [index, value] of values.entries()) frame.writeInt16LE(value, 8 + index * 2)
  frame.writeUInt16LE(legacyChecksum(frame), 18)
  return frame
}

// 解析旧款响应帧，校验失败返回 null，由调用方按拒绝处理。
export function decodeLegacy(frame) {
  if (frame.length < LEGACY_FRAME_SIZE || frame[0] !== LEGACY_MAGIC ||
      frame.readUInt16LE(18) !== legacyChecksum(frame)) {
    return null
  }
  const status = frame[1]
  return {
    ok: status === LEGACY_ACCEPTED,
    rejected: status === LEGACY_REJECTED,
    id: frame.readUInt16LE(2),
    tick: frame.readUInt16LE(4),
    boot: frame.readUInt16LE(6),
    values: Array.from({ length: 4 }, (_, index) => frame.readInt16LE(8 + index * 2)),
    sequence: frame.readUInt16LE(16),
  }
}

export function encodeModern({ id, operation, tick, values }) {
  if (!MODERN_OPERATIONS.includes(operation)) throw new Error(`未知新款操作：${operation}`)
  const request = { id, operation }
  if (operation === 'write' || operation === 'observe') {
    assertVector(values)
    request.tick = tick
    request.values = values
  }
  return JSON.stringify(request) + '\n'
}

export function decodeModern(line) {
  try {
    const reply = JSON.parse(line.toString('utf8').trimEnd())
    if (!reply || typeof reply !== 'object') return null
    return reply
  } catch {
    return null
  }
}
