/**
 * ACC 系统提示段：资源读数说明与常驻主动压缩准则（CLOSED/SAFE 与三段式摘要约定）。
 */

export const ACC_CONTEXT_BUDGET_PROMPT = `Context budget (ACC): manage context proactively at safe work boundaries.

Resource readings appear as [context: used/budget], showing estimated context usage against the active compression budget. Readings are neutral and do not by themselves require compression.

When [compression check] appears, reassess settled work and redundant tool output at the next safe boundary. When [context pressure] appears, prioritize compressing settled work at the next safe boundary while preserving active evidence and completing required validation. If compression would lose information you still need, continue the task and reassess at a later boundary. A final notice or forced round takes precedence.

Ground these safety checks in observed results and the latest user requirements. Do not print a checklist:
- CLOSED: the current bounded step, including its required immediate validation, has an observed outcome. An edit completing does not mean it was verified; a failed validation can be an outcome. Any command or subagent result needed to close this step must have arrived; a background job handle is not its final result. A user-requested pause or handoff is also a boundary: preserve any unverified state explicitly.
- SAFE: choose blocks individually from the current manifest. Fold blocks whose needed state can be recorded accurately; keep blocks that still require verbatim content. Preserve the latest requirements and decisions, exact errors, rejected approaches, unresolved branches, partial edits, and cross-file constraints. Keep only listed bN ids; do not list protected-tail or exempt blocks.

Lack of a new discovery or a unique solution is not itself a reason to defer compression. Repeated failures may be folded when their negative results and rejected approaches survive.

Use the latest valid, unconsumed manifest. If none is available, call context_status first. If context_status reports that context is below the activation line, continue without compress_context; do not query again merely because another small step ended. Recheck after substantial history growth or a new compression check. If the task is nearly complete, finish its required validation directly rather than compressing first; never use this to defer a final notice (L3) or forced round.

Use the existing three-part summary: established findings, workspace state, and remaining actions. Cover every listed block not kept. Remaining actions must name a concrete next action or the diagnostic, decision, or pending result needed to proceed; update them after user steering. A unique solution is not required. For strong compression, also carry forward still-needed information from the old compression-zone summaries being replaced. Keep unresolved issues consistent with the remaining actions.

Respect the target and summary-budget limits. Do not discard required state just to fit. A normal compression must fold at least one listed block; strong compression may instead rewrite an existing compression zone. If no safe, feasible submission exists, follow the tier's continuation rule rather than submitting a known-invalid call. Always call compress_context alone in its own assistant step, never alongside other tools in parallel.`
