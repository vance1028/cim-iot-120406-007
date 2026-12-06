// 试载分析：把检验插座（pilot）的起止事件与柜端（cabinet）逐相电流对应起来。
// 两处时钟各有误差，当启动时间落在设备不能区分的范围内时，结论只能约束一组相别，
// 不能把某个相别任选一个归给某层。

const PHASE_COUNT = 3
const NOISE_DECI_A = 2 // 现场噪声带：相电流变化不超过 2 十分安视为该相无显著增量

// pilot 四值：试载插座、起止状态、瓦数、最长秒数
function pilotEvents(store) {
  const events = []
  for (const run of store.runs('pilot')) {
    for (const row of run) {
      const [socket, running, watts, maxSeconds] = row.values
      events.push({
        socket,
        running: running === 1,
        watts,
        maxSeconds,
        at: row.referenceAt,
        receivedAt: row.receivedAt,
        boot: row.boot,
        sequence: row.sequence,
      })
    }
  }
  return events.sort((a, b) => a.at - b.at)
}

function cabinetSamples(store) {
  const samples = []
  for (const run of store.runs('cabinet')) {
    for (const row of run) {
      const [totalW, ...phaseDeciA] = row.values
      samples.push({
        at: row.referenceAt,
        receivedAt: row.receivedAt,
        boot: row.boot,
        sequence: row.sequence,
        totalW,
        phaseDeciA,
      })
    }
  }
  return samples.sort((a, b) => a.at - b.at)
}

// 把 pilot 状态变化归并成“正在运行”的试载区间。
function runningIntervals(events) {
  const intervals = []
  let open = null
  for (const event of events) {
    if (event.running && !open) {
      open = { socket: event.socket, watts: event.watts, maxSeconds: event.maxSeconds, start: event }
    } else if (!event.running && open) {
      intervals.push({ ...open, stop: event, endAt: event.at, startAt: open.start.at })
      open = null
    }
  }
  if (open) intervals.push({ ...open, stop: null, endAt: null, startAt: open.start.at })
  return intervals
}

// 启动时间不可区分判定：两处启动时刻差不超过两端时钟误差之和。
export function startsIndistinguishable(pilotAt, cabinetAt, clockErrorA, clockErrorB) {
  return Math.abs(pilotAt - cabinetAt) <= clockErrorA + clockErrorB
}

// 对一个试载区间，找落在区间内的柜端样本，与区间前最后一条基线逐相比较。
function attribute(interval, samples, clockErrors) {
  const baseline = [...samples].reverse().find(sample => sample.at < interval.startAt) ?? null
  const inside = samples.filter(sample =>
    sample.at >= interval.startAt && (interval.endAt === null || sample.at <= interval.endAt))
  if (!baseline || !inside.length) {
    return { interval, baseline, inside, phases: null, joint: [], reason: '缺少区间前基线或区间内柜端样本' }
  }
  const peak = inside.reduce((a, b) => b)
  const deltas = peak.phaseDeciA.map((current, phase) => current - baseline.phaseDeciA[phase])
  const significant = deltas
    .map((delta, phase) => ({ phase: phase + 1, delta }))
    .filter(entry => entry.delta > NOISE_DECI_A)
  // 与 pilot 启动时刻落在“设备不能区分范围”内的柜端样本：只能形成共同（相别集合）结论。
  const joint = inside
    .filter(sample => startsIndistinguishable(
      interval.startAt, sample.at, clockErrors.pilot ?? 0, clockErrors.cabinet ?? 0))
    .map(sample => ({ at: sample.at, boot: sample.boot, sequence: sample.sequence }))
  if (significant.length === 1) {
    return {
      interval, baseline, inside, peak, deltas, joint,
      phases: [significant[0].phase],
      conclusive: joint.length === 0,
      reason: joint.length === 0 ? '单一相别无噪声增量，相别可确认' : '启动时间不可区分，仅约束相别集合',
    }
  }
  if (significant.length > 1) {
    return {
      interval, baseline, inside, peak, deltas, joint,
      phases: significant.map(entry => entry.phase),
      conclusive: false,
      reason: '多相同时出现显著增量，只能保留共同结论',
    }
  }
  return { interval, baseline, inside, peak, deltas, joint, phases: null, conclusive: false, reason: '未观测到显著相电流增量' }
}

// 由试载功率与确认的相电流增量反推现场参考电压（瓦 / 安），供后续容量换算。
export function inferVoltage(attribution) {
  if (!attribution?.conclusive || attribution.phases?.length !== 1) return null
  const phase = attribution.phases[0] - 1
  const deciA = attribution.deltas[phase]
  if (!deciA || deciA <= 0) return null
  return Math.round((attribution.interval.watts / (deciA / 10)) * 10) / 10
}

export function analyzeTestLoad(store, site) {
  const events = pilotEvents(store)
  const intervals = runningIntervals(events)
  const samples = cabinetSamples(store)
  const clockErrors = {
    pilot: site.devices.find(device => device.id === 'pilot')?.clockErrorSeconds ?? 0,
    cabinet: site.devices.find(device => device.id === 'cabinet')?.clockErrorSeconds ?? 0,
  }
  const attributions = intervals.map(interval => attribute(interval, samples, clockErrors))
  const constrainedSockets = attributions
    .filter(result => result.phases !== null)
    .map(result => ({
      socket: result.interval.socket,
      phases: result.phases,
      conclusive: result.conclusive,
      watts: result.interval.watts,
      startAt: result.startAt ?? result.interval.startAt,
      endAt: result.interval.endAt,
    }))
  return {
    events,
    intervals,
    samples,
    attributions,
    constrainedSockets,
    voltage: inferVoltage(attributions.find(result => result.conclusive) ?? null),
  }
}

export { PHASE_COUNT, NOISE_DECI_A, pilotEvents, cabinetSamples, runningIntervals }
