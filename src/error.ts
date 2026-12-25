/**
 * ACC 结构化错误类型：校验失败、强制轮拦截与写组损坏均携带可区分错误码。
 */

export type AccErrorCode =
  | 'ACC_CONTEXT_TOO_SMALL'
  | 'ACC_NO_MANIFEST'
  | 'ACC_MANIFEST_CONSUMED'
  | 'ACC_MANIFEST_STALE'
  | 'ACC_COMMIT_PENDING'
  | 'ACC_INVALID_KEEP'
  | 'ACC_OVER_TARGET'
  | 'ACC_EMPTY_SUMMARY'
  | 'ACC_SUMMARY_OVER_BUDGET'
  | 'ACC_NOTHING_TO_COMPRESS'
  | 'ACC_FORCED_ROUND'
  | 'ACC_CONCURRENT_COMPRESS'
  | 'ACC_DEGRADED'

export class AccCompactionError extends Error {
  readonly code: AccErrorCode

  constructor(message: string, code: AccErrorCode, options?: ErrorOptions) {
    super(message, options)
    this.name = 'AccCompactionError'
    this.code = code
  }
}
