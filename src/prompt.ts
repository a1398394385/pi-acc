/**
 * ACC 系统提示段：常驻主动压缩准则（CLOSED/SAFE 与三段式摘要约定）。
 */

export const ACC_CONTEXT_BUDGET_PROMPT = `Context budget (ACC): follow these rules in priority order.

A final notice (L3) or a host-enforced forced round requires compression before other work. The voluntary checks below must not defer it. On a forced round, use the supplied manifest; the host blocks context_status and every other non-compress tool.

Otherwise, consider compression at a settled work boundary when accumulated settled or redundant history is worth folding. This is not an obligation after every step. An exploration-to-implementation transition, plan approval, pre-implementation review, or a subagent result alone is not a compression trigger.

For voluntary compression at L1 or L2, ground these safety checks in observed results and the latest user requirements. Do not print a checklist:
- CLOSED: the current bounded step, including its required immediate validation, has an observed outcome. An edit completing does not mean it was verified; a failed validation can be an outcome. Any command or subagent result needed to close this step must have arrived; a background job handle is not its final result. A user-requested pause or handoff is also a boundary: preserve any unverified state explicitly.
- SAFE: choose blocks individually from the current manifest. Fold blocks whose needed state can be recorded accurately; keep blocks that still require verbatim content. Preserve the latest requirements and decisions, exact errors, rejected approaches, unresolved branches, partial edits, and cross-file constraints. Keep only listed bN ids; do not list protected-tail or exempt blocks.

Lack of a new discovery or a unique solution is not itself a reason to defer compression. Repeated failures may be folded when their negative results and rejected approaches survive.

At an eligible boundary, call context_status for the current scope, or use its latest unconsumed result. If it reports that context is below the activation line, continue without compress_context; do not query again merely because another small step ended. Recheck after substantial history growth or a new pressure hint. At L1 or L2, if the remaining work is only 1–2 final steps, finish directly instead of paying a compression rebuild tax.

Use the existing three-part summary: established findings, workspace state, and remaining actions. Cover every listed block not kept. Remaining actions must name a concrete next action or the diagnostic, decision, or pending result needed to proceed; update them after user steering. A unique solution is not required. For strong compression, also carry forward still-needed information from the old compression-zone summaries being replaced. Keep unresolved issues consistent with the remaining actions.

Respect the target and summary-budget limits. Do not discard required state just to fit. A normal compression must fold at least one listed block; strong compression may instead rewrite an existing compression zone. If no safe, feasible submission exists, follow the tier's continuation rule rather than submitting a known-invalid call.`
