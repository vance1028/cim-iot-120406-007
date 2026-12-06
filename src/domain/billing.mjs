// 公共电费核对。
// 电表只报实际用量；同一运行周期内的累计值才能做差，周期切换后归零不可拼接。
// 已确认的原账保留依据；分界后相别未见证时，公区分摊可暂管，等下一次检验再补差。

// 取出某分表在指定运行周期内、按现场时间排序的累计读数。
function meterRunRows(store, meterId, runCycle) {
  return store.all('meter')
    .filter(row => row.values[0] === meterId && row.values[2] === runCycle)
    .sort((a, b) => a.referenceAt - b.referenceAt)
}

// 时间边界标记（第四值）为 1 的读数：分表跨过一段回路分界。
function boundaryRows(rows) {
  return rows.filter(row => row.values[3] === 1)
}

export function reconcileBill(store, site, billRequest, branchState, policy = 'escrow') {
  const { meter: meterId, period, deadline } = billRequest
  const [periodStart, periodEnd] = period
  const rows = meterRunRows(store, meterId, 2).filter(
    row => row.referenceAt >= periodStart && row.referenceAt <= periodEnd)
  if (rows.length < 2) {
    return { bill: billRequest.id, status: 'insufficient-evidence', reason: '结算段内缺少同周期首尾读数', rows: rows.length }
  }

  const first = rows[0]
  const last = rows[rows.length - 1]
  const energyWh = last.values[1] - first.values[1]
  const boundaries = boundaryRows(rows)
  const linkBranch = site.meterChanges.find(change => change.meter === meterId)?.branch ?? null
  const branch = linkBranch ? branchState.branches[linkBranch] : null
  const phaseConfirmed = branch?.confirmedPhase !== null && branch?.confirmedPhase !== undefined

  // 60/40 合同分摊：楼层办公与物业（公区）。
  const splits = site.settlementSplits
  const hallShare = Math.round(energyWh * splits.hall)
  const publicShare = energyWh - hallShare

  const originalBasis = {
    meter: meterId,
    runCycle: 2,
    fromReading: { at: first.referenceAt, totalWh: first.values[1], boot: first.boot, sequence: first.sequence },
    toReading: { at: last.referenceAt, totalWh: last.values[1], boot: last.boot, sequence: last.sequence },
    energyWh,
    boundaryAt: boundaries.map(row => row.referenceAt),
  }

  // 分界后相别未见证：分表只有在检验插座到场时才能确定自己跨过回路分界。
  const postBoundaryUnconfirmed = boundaries.length > 0 && !phaseConfirmed
  const allocation = [
    {
      receiver: site.settlementReceivers[0],
      wh: hallShare,
      status: 'confirmed',
      basis: '分界前相别已见证，按合同比例保留原账依据',
    },
  ]

  let publicEntry
  if (!postBoundaryUnconfirmed && policy !== 'escrow') {
    publicEntry = {
      receiver: site.settlementReceivers[1],
      wh: publicShare,
      status: 'confirmed',
      basis: '分界后相别已确认，按合同比例结算',
    }
  } else {
    publicEntry = {
      receiver: site.settlementReceivers[1],
      wh: publicShare,
      status: 'escrow',
      basis: postBoundaryUnconfirmed
        ? '分表跨过回路分界但分界后相别未见证，公区用量暂管，待下次检验核对事件段补差'
        : '按暂管策略保管公区用量',
    }
  }
  allocation.push(publicEntry)

  return {
    bill: billRequest.id,
    status: postBoundaryUnconfirmed ? 'partial-escrow' : 'confirmed',
    deadline,
    period,
    originalBasis,
    phaseConfirmed,
    allocation,
    escrowWh: publicEntry.status === 'escrow' ? publicShare : 0,
    correctionRule: '需更正时核对分表事件段（运行周期+边界标记）再补差，已确认原账不冲销',
  }
}

// 后续检验拿到分界后相别时，对暂管账补差：原账保留，只补差额，不重复计收。
export function settleEscrow(previousBill, confirmedPhase, splits) {
  if (previousBill.status !== 'partial-escrow') return previousBill
  const publicEntry = previousBill.allocation.find(entry => entry.status === 'escrow')
  return {
    ...previousBill,
    status: 'confirmed',
    phaseConfirmed: true,
    confirmedPhase,
    allocation: previousBill.allocation.map(entry =>
      entry === publicEntry
        ? { ...entry, status: 'confirmed', basis: `分界后相别 ${confirmedPhase} 已见证，暂管转结算` }
        : entry),
    escrowWh: 0,
    correctionRule: `暂管 ${publicEntry.wh}Wh 按合同比例 ${splits.public} 核对事件段后补差，原账保留`,
  }
}
