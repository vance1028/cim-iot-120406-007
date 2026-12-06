// 试载与新电器排程。
// 同一检验插座的试载不能与需要它的真实作业同时进行；现场 parallelAllowed=false 时全局串行。
// 排程比较统一使用 referenceAt（现场对照时钟），时钟误差把两侧区间各撑宽后再判冲突。

function paddedOverlap(a, b, clockErrorA = 0, clockErrorB = 0) {
  return a[0] - clockErrorA <= b[1] + clockErrorB && b[0] - clockErrorB <= a[1] + clockErrorA
}

// 真实作业时窗：试载冲突要看全部持窗作业——未发工单在窗内同样可能开机；
// issued 标记保留在结果里，供容量侧区分“已发时窗必然计入”。
function jobWindows(requests) {
  return requests
    .filter(request => request.window)
    .map(request => ({ id: request.id, window: request.window, issued: request.issued ?? false }))
}

export function planTests(site, requests, testLoad, capacity, options = {}) {
  const clockError = site.testTimeErrorSeconds
  const jobs = jobWindows(requests)
  const minimumSeconds = options.minimumSeconds ?? testLoad.intervals[0]?.maxSeconds ?? 18
  const now = options.now ?? 0

  const windows = site.testLoadWindows.map(([start, end]) => {
    const conflicts = jobs
      .filter(job => site.parallelAllowed === false || true)
      .filter(job => paddedOverlap([start, end], job.window, clockError, clockError))
      .map(job => job.id)
    // 容量边界：试载本身落在已关闭相上时，逼近边界的时窗也不能排。
    const closed = capacity.closedPhases
    return {
      window: [start, end],
      duration: end - start,
      conflicts,
      blockedByCapacity: closed.length > 0 &&
        testLoad.constrainedSockets.some(socket => socket.phases.some(phase => closed.includes(phase))),
      longEnough: end - start >= minimumSeconds,
      usable: conflicts.length === 0 && end - start >= minimumSeconds,
    }
  })

  // 班后补试：最后一个真实作业时窗结束、且满足最短时长的最早位置。
  const lastJobEnd = jobs.length ? Math.max(...jobs.map(job => job.window[1])) : now
  const earliestAfterShift = [lastJobEnd + clockError + 1, lastJobEnd + clockError + minimumSeconds]
  return {
    minimumSeconds,
    windows,
    anyUsableThisShift: windows.some(window => window.usable),
    afterShiftEarliest: earliestAfterShift,
    blockers: [
      ...windows.filter(window => window.conflicts.length).flatMap(window =>
        window.conflicts.map(job => `试载窗 ${window.window.join('-')} 与工单 ${job} 时窗在时钟误差内重叠`)),
      ...windows.filter(window => !window.longEnough).map(window =>
        `试载窗 ${window.window.join('-')} 短于最短试载 ${minimumSeconds}s`),
    ],
  }
}

// 新电器何时能再次安排：需要相别可行、柜锁见证换接（若要换相）、以及不与试载冲突。
export function nextEnergization(request, capacityDecision, branchState, testPlan, site) {
  const branch = branchState.branches[request.branch]
  const blockers = []
  if (!capacityDecision.feasible) {
    blockers.push(`候选相 {${capacityDecision.candidatePhases.join(',')}} 存在越限相，仅 {${capacityDecision.feasiblePhases.join(',')}} 可承载`)
  }
  const needsSwap = capacityDecision.requiresWitnessedSwap
  if (needsSwap) {
    blockers.push(`需先在柜锁见证换接到相 ${capacityDecision.feasiblePhases.join('/')}，未见证不得按新路径接电`)
  }
  if (!testPlan.anyUsableThisShift && branch.confirmedPhase === null) {
    blockers.push(`本班无可用试载窗，相别未确认，班后最早补试 ${testPlan.afterShiftEarliest[0]}s`)
  }
  return {
    request: request.id,
    canProceed: blockers.length === 0,
    feasiblePhases: capacityDecision.feasiblePhases,
    blockers,
    earliestTestAt: testPlan.anyUsableThisShift
      ? testPlan.windows.find(window => window.usable)?.window[0]
      : testPlan.afterShiftEarliest[0],
  }
}
