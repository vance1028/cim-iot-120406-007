// 容量判断：根据可能的相别、已有负荷和暂未释放的设备占用，判断还能新接什么。
// 已领到时窗但还未开机的工单按“可能开机”计入最坏情形；试载只有收到停止证据才释放。

const DEFAULT_VOLTAGE = 110

function wattsToDeciA(watts, voltage) {
  return Math.ceil((watts / voltage) * 10) // 向上取整，保守占用
}

// 从柜端最新读数取三相电流（四个值的后三个）。
function latestPhaseLoads(store) {
  const latest = store.latest('cabinet')
  if (!latest) return null
  return {
    at: latest.referenceAt,
    boot: latest.boot,
    totalW: latest.values[0],
    phaseDeciA: latest.values.slice(1),
  }
}

// 暂未释放的占用：仍在运行的试载，以及设备短时断开但未收回的保留占用。
function outstandingOccupancy(store, reservations, voltage) {
  const byPhase = [0, 0, 0]
  const detail = []
  for (const reservation of reservations) {
    if (reservation.released) continue
    const deciA = reservation.deciA ?? wattsToDeciA(reservation.watts, voltage)
    for (const phase of reservation.phases) {
      byPhase[phase - 1] += deciA
      detail.push({ source: reservation.source, phase, deciA, note: reservation.note })
    }
  }
  return { byPhase, detail }
}

// 已发时窗工单：即使未开机，也按可能开机计入每个候选相。
function windowContingencies(requests, voltage, now) {
  const byPhase = [0, 0, 0]
  const detail = []
  for (const request of requests) {
    if (!request.issued || !Array.isArray(request.phases)) continue
    const [start, end] = request.window
    if (now !== undefined && end < now) continue
    const deciA = wattsToDeciA(request.powerW, voltage)
    for (const phase of request.phases) {
      byPhase[phase - 1] += deciA
      detail.push({ source: request.id, phase, deciA, window: [start, end], note: '已发时窗，按可能开机计入' })
    }
  }
  return { byPhase, detail }
}

export function evaluateCapacity(store, site, testLoad, branchState, requests = [], reservations = [], now = null) {
  const voltage = testLoad.voltage ?? DEFAULT_VOLTAGE
  // 允许直接传入班次原始来件：无支路来件（换接/账单）不参与容量，补空相别。
  const normalized = requests.map(request =>
    request.branch
      ? { ...request, phases: request.phases ?? site.branchCandidates[request.branch] ?? [] }
      : { ...request, phases: [] })
  const current = latestPhaseLoads(store)
  const limits = site.phaseLimitsDeciAmp
  const occupancy = outstandingOccupancy(store, reservations, voltage)
  const contingencies = windowContingencies(normalized, voltage, now)

  const perPhase = limits.map((limit, index) => {
    const base = current ? current.phaseDeciA[index] : 0
    const reserved = occupancy.byPhase[index]
    const contingent = contingencies.byPhase[index]
    const worst = base + reserved + contingent
    return {
      phase: index + 1,
      limit,
      base,
      reserved,
      contingent,
      worstCase: worst,
      headroom: limit - worst,
    }
  })

  // 对每个待接申请逐相判断：在其每个可能相别上都要留足，含已分配清扫机的时窗。
  const decisions = normalized.filter(request => !request.issued).map(request => {
    const deciA = wattsToDeciA(request.powerW, voltage)
    const phaseOutcomes = request.phases.map(phase => {
      const line = perPhase[phase - 1]
      return {
        phase,
        addedDeciA: deciA,
        projected: line.worstCase + deciA,
        feasible: line.worstCase + deciA <= line.limit,
        headroomBefore: line.headroom,
      }
    })
    const feasiblePhases = phaseOutcomes.filter(outcome => outcome.feasible).map(outcome => outcome.phase)
    return {
      id: request.id,
      branch: request.branch,
      watts: request.powerW,
      deciA,
      window: request.window ?? null,
      candidatePhases: request.phases,
      phaseOutcomes,
      // 对称未知支路：只在全部可能相别上都可行才算“共同结论可办理”。
      feasible: feasiblePhases.length === request.phases.length,
      feasiblePhases,
      requiresWitnessedSwap: feasiblePhases.length > 0 &&
        !request.phases.every(phase => feasiblePhases.includes(phase)) ? feasiblePhases : null,
    }
  })

  return {
    voltage,
    current,
    perPhase,
    occupancy: occupancy.detail,
    contingencies: contingencies.detail,
    decisions,
    closedPhases: perPhase.filter(line => line.headroom <= 0).map(line => line.phase),
  }
}

export { wattsToDeciA, latestPhaseLoads }
