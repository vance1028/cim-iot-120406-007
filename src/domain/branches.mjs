// 支路确认与相别调整。
// 规则：
//  - 断开的支路按柜锁实际状态判断；计划换接没有现场见证时，不得画成新路径。
//  - 试载确认的是检验端相别；被回路分界隔开时，分界前结论不能沿用分界后。
//  - 对称的未知支路保留共同结论；确认相别的独立线路照常办理。

// 现场检验链路：检验插座、柜锁支路端与分界分表共同落在 hall 这一公共支路。
// 该对应关系由设备四值中的端号/插座号/分表号一致推导，不把任何计划态当作事实。
export function deriveInspectionLink(site, testLoad) {
  const socketConstraint = testLoad.constrainedSockets.find(entry => entry.socket === Number(site.testSocket.slice(1)))
  const meterChange = site.meterChanges[0] ?? null
  return {
    branch: meterChange?.branch ?? null,
    socket: site.testSocket,
    terminal: socketConstraint ? Number(site.testSocket.slice(1)) : null,
    meter: meterChange?.meter ?? null,
    constrainedPhases: socketConstraint?.phases ?? null,
    conclusive: socketConstraint?.conclusive ?? false,
  }
}

// 只认真正回送到柜锁、且换接命令流水推进的换接；本服务下发并回包成功的写命令同样算见证。
function witnessedSwaps(store) {
  const swaps = []
  for (const run of store.runs('lock')) {
    const ordered = [...run].sort((a, b) => a.referenceAt - b.referenceAt || a.sequence - b.sequence)
    let previous = null
    for (const row of ordered) {
      const [terminal, contact, locked, commandSerial] = row.values
      const serialAdvanced = previous && commandSerial !== previous.values[3]
      if (serialAdvanced || row.commanded) {
        swaps.push({
          at: row.referenceAt,
          terminal,
          fromContact: previous ? previous.values[1] : contact,
          toContact: contact,
          locked: locked === 1,
          commandSerial,
          commanded: Boolean(row.commanded),
          boot: row.boot,
          sequence: row.sequence,
        })
      }
      previous = row
    }
  }
  return swaps
}

export function evaluateBranches(store, site, testLoad, plannedSwaps = []) {
  const link = deriveInspectionLink(site, testLoad)
  const swaps = witnessedSwaps(store)
  const idleLock = site.devices.find(device => device.id === 'lock')
  const result = {}

  for (const [branch, candidates] of Object.entries(site.branchCandidates)) {
    let phases = [...candidates]
    let confirmed = null
    const notes = []
    let preBoundaryPhase = null

    // 检验端相别约束只在“没有回路分界隔开”时才能收窄当前支路。
    // 分界前的试载只确认分界前相别；分界后相别须等新的检验见证。
    const meterChange = site.meterChanges.find(change => change.branch === branch)
    if (link.branch === branch && link.constrainedPhases) {
      const constraintAt = testLoad.constrainedSockets
        .filter(entry => entry.socket === Number(site.testSocket.slice(1)))
        .reduce((latest, entry) => latest === null || entry.startAt > latest ? entry.startAt : latest, null)
      if (!meterChange || constraintAt === null || constraintAt >= meterChange.at) {
        const narrowed = phases.filter(phase => link.constrainedPhases.includes(phase))
        if (narrowed.length >= 1 && narrowed.length < phases.length) {
          phases = narrowed
          notes.push(`检验端相别约束为 {${link.constrainedPhases.join(',')}}，候选收窄为 {${phases.join(',')}}`)
        }
        if (link.conclusive && phases.length === 1) confirmed = phases[0]
      } else {
        preBoundaryPhase = link.constrainedPhases.length === 1 ? link.constrainedPhases[0] : null
        notes.push(`检验端在 ${constraintAt}s 确认分界前相别 ${preBoundaryPhase ?? '集合'}，` +
          `回路分界 ${meterChange.at}s 之后相别回到候选 {${phases.join(',')}}，不沿用分界前结论`)
      }    }

    // 计划换接逐条核对：柜锁换接流水推进、或本服务 write 回包成功，且目标触点等于计划相别。
    const plans = plannedSwaps.filter(swap => swap.line === branch)
    for (const plan of plans) {
      const witness = swaps.find(swap => swap.at >= plan.at && swap.toContact === plan.to)
      if (witness) {
        phases = [plan.to]
        confirmed = plan.to
        notes.push(`换接 ${plan.from}→${plan.to} 已由柜锁流水 ${witness.commandSerial} 见证`)
      } else {
        notes.push(`换接 ${plan.from}→${plan.to} 仅为计划，未见柜锁见证，不画成新路径`)
      }
    }

    // 柜锁实际状态：锁定触点 1 为真正接通；静态读数与班中读数一致说明没有发生过断开/换接。
    const lockRows = store.all('lock')
    const live = lockRows.length ? lockRows[lockRows.length - 1] : null
    const engaged = live ? live.values[1] >= 1 && live.values[2] === 1 : idleLock.idle[2] === 1
    const matchesIdle = live && live.values.every((value, index) => value === idleLock.idle[index])

    result[branch] = {
      branch,
      candidates: [...candidates],
      phases,
      confirmedPhase: confirmed,
      preBoundaryPhase,
      boundaryAt: meterChange?.at ?? null,
      status: !engaged ? 'disconnected' : confirmed !== null ? 'confirmed' : 'constrained',
      witnessedSwap: swaps.some(swap => plans.some(plan => swap.toContact === plan.to)) || null,
      lockEngaged: engaged,
      unchangedFromStatic: matchesIdle,
      notes,
    }
  }
  return { branches: result, inspectionLink: link, witnessedSwaps: swaps }
}
